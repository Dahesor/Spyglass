import type { TextDocument } from 'vscode-languageserver-textdocument'
import { StateProxy } from '../common/StateProxy.js'
import type { SymbolAddition } from './Query.js'
import type { SymbolClearOptions, SymbolLocationEntry } from './Service.js'
import type {
	GlobalSymbol,
	GlobalSymbolTable,
	MutableGlobalMap,
	MutableGlobalSymbol,
	MutableSymbolTable,
	MutableSymbolUsages,
	Symbol,
	SymbolContribution,
	SymbolLocation,
	SymbolMap,
	SymbolUsageType,
	UnlinkedSymbolMap,
	UnlinkedSymbolTable,
} from './Symbol.js'
import {
	createSymbolMap,
	importedId,
	lookupSymbolInTable,
	McdocCategories,
	SymbolPath,
	SymbolSource,
	SymbolTable,
	SymbolUsageTypes,
	SymbolVisibility,
} from './Symbol.js'
import { createLocation, getWriteTarget, SymbolUtil } from './util.js'
import { prepareContribution } from './util/contribution.js'
import { cloneMetadata, linkOwned } from './util/link.js'
import {
	getInternalMetadata,
	hasDetachedUsages,
	refreshDetachedUsages,
	setInternalMetadata,
	storeLocation,
} from './util/location.js'
import { canUseRawUsages, type SymbolBinding, SymbolResolution } from './util/resolution.js'
import type { ResourceLocationResolver } from './util/visibility.js'

const resolutionCache = new WeakMap<GlobalSymbol, SymbolResolution>()

export function getSymbolResolution(
	raw: GlobalSymbol,
	resolveResourceLocation?: ResourceLocationResolver,
): SymbolResolution {
	const symbol = StateProxy.dereference(raw)
	const parent = symbol.parentSymbol
		? getSymbolResolution(symbol.parentSymbol, resolveResourceLocation)
		: undefined
	let resolution = resolutionCache.get(symbol)
	if (
		!resolution || resolution.parent !== parent
		|| resolution.resolveResourceLocation !== resolveResourceLocation
	) {
		resolution = new SymbolResolution(symbol, parent, resolveResourceLocation)
		resolutionCache.set(symbol, resolution)
	}
	return resolution
}

interface UriSymbolCache {
	uris: Map<string, Map<string, number>>
}

/**
 * Owns a global table, its contribution and usage indexes, and its trim candidates.
 */
export class SymbolStorage {
	readonly #table: MutableSymbolTable<MutableGlobalSymbol>
	readonly #contributionsByUri = new Map<string, Set<MutableGlobalSymbol>>()
	readonly #trimCandidates = new Set<string>()
	readonly #usagesByContributor = new Map<string | undefined, UriSymbolCache>()

	constructor(
		readonly global: GlobalSymbolTable = SymbolTable.create(),
		readonly resolveResourceLocation?: ResourceLocationResolver,
	) {
		if (Object.getPrototypeOf(global)) {
			throw new TypeError(
				'Use SymbolTable.create() to create a global symbol table.',
			)
		}
		this.#table = global as MutableSymbolTable<MutableGlobalSymbol>
		this.rebuildIndex()
	}

	/** @returns true if this storage owns the given symbol. */
	owns(symbol: Symbol): boolean {
		while (symbol.parentSymbol) {
			symbol = symbol.parentSymbol
		}
		return symbol.parentMap === this.global[symbol.category]
	}

	/** Create or amend a global symbol*/
	enter(
		category: string,
		path: readonly string[],
		addition: SymbolAddition,
		doc: TextDocument | string,
		contributor?: string,
	): GlobalSymbol {
		const { map, parentSymbol, identifier } = getWriteTarget(this.#table, category, path)
		const existing = map[identifier]
		const symbol: MutableGlobalSymbol = existing ?? {
			category,
			identifier,
			path: [...path],
			parentMap: map,
			contributions: [],
			usages: {},
			...(parentSymbol ? { parentSymbol } : {}),
		}
		const prepared = addition.data || addition.usage
			? prepareContribution(symbol, addition, SymbolUtil.toUri(doc), contributor)
			: undefined
		const location: SymbolLocation | undefined = addition.usage
			&& createLocation(doc, addition.usage, contributor)
		const subcategory = addition.data?.subcategory
		if (subcategory !== undefined && subcategory !== symbol.subcategory) {
			symbol.subcategory = subcategory
			if (!prepared) {
				resolutionCache.delete(symbol)
			}
		}
		if (!existing) {
			map[identifier] = symbol
			if (!location) {
				this.#trimCandidates.add(SymbolPath.toString(symbol))
			}
		}
		if (prepared) {
			const { index, next } = prepared
			const previous = symbol.contributions[index]
			if (previous) {
				symbol.contributions[index] = next
			} else {
				symbol.contributions.push(next)
			}
			if (previous?.origin.uri !== next.origin.uri) {
				if (previous) {
					this.#unindexContribution(symbol, previous.origin.uri)
				}
				this.indexContribution(symbol, next)
			}
			this.#invalidate(symbol)
		}
		if (location) {
			if (prepared) {
				setInternalMetadata(location, { contributionId: prepared.next.identifier })
			}
			this.#append(symbol, addition.usage?.type ?? 'reference', location)
		}
		return symbol
	}

	#append(symbol: MutableGlobalSymbol, type: SymbolUsageType, location: SymbolLocation): void {
		;(symbol.usages[type] ??= []).push(location)
		this.indexLocation(symbol, location)
		if (resolutionCache.get(symbol)?.needsFallbackCheck(type, location)) {
			resolutionCache.delete(symbol)
		}
	}

	#invalidate(symbol: MutableGlobalSymbol, contributionsRemoved = false): void {
		if (contributionsRemoved || hasDetachedUsages(symbol)) {
			refreshDetachedUsages(symbol)
		}
		resolutionCache.delete(symbol)
	}

	#lookup(category: string, path: readonly string[]): MutableGlobalSymbol | undefined {
		return lookupSymbolInTable(this.#table, category, path).symbol as
			| MutableGlobalSymbol
			| undefined
	}

	clear({ uri, contributor, predicate }: SymbolClearOptions): void {
		for (const key of this.getPaths(uri, contributor)) {
			const { category, path } = SymbolPath.fromString(key)
			const symbol = this.#lookup(category, path)
			if (symbol) {
				this.#removeLocations(symbol, entry =>
					(uri === undefined || entry.location.uri === uri)
					&& (contributor === undefined || entry.location.contributor === contributor)
					&& (!predicate || predicate(entry)), predicate !== undefined)
			}
		}
		if (!predicate) {
			this.#clearContributions(uri, contributor)
		}
		this.trim()
	}

	removeLocations(raw: GlobalSymbol, predicate: (entry: SymbolLocationEntry) => boolean): void {
		const symbol = this.#lookup(raw.category, raw.path)
		if (!symbol || symbol !== StateProxy.dereference(raw)) {
			throw new Error('Cannot remove locations from a symbol outside this storage.')
		}
		this.#removeLocations(symbol, predicate, true)
	}

	#removeLocations(
		symbol: MutableGlobalSymbol,
		predicate: (entry: SymbolLocationEntry) => boolean,
		removeLinked: boolean,
	): void {

		const removedLocations: SymbolLocation[] = []
		const replacements: MutableSymbolUsages = {}
		for (const type of SymbolUsageTypes) {
			const locations = symbol.usages[type]
			if (!locations) {
				continue
			}
			const retained = locations.filter(location => {
				if (!predicate({ location, symbol, type })) {
					return true
				}
				removedLocations.push(location)
				return false
			})
			if (retained.length !== locations.length) {
				replacements[type] = retained
			}
		}
		if (!removedLocations.length) {
			return
		}
		const removed = removeLinked ? new Set<string>() : undefined
		for (const location of removedLocations) {
			this.unindexLocation(symbol, location)
			const id = removed && getInternalMetadata(location)?.contributionId
			if (id !== undefined) {
				removed?.add(id)
			}
		}
		for (const type of SymbolUsageTypes) {
			const retained = replacements[type]
			if (retained?.length) {
				symbol.usages[type] = retained
			} else if (retained) {
				delete symbol.usages[type]
			}
		}
		if (removed?.size) {
			// A predicate only removes a contribution with its last linked usage.
			for (const locations of Object.values(symbol.usages)) {
				for (const location of locations) {
					const id = getInternalMetadata(location)?.contributionId
					if (id !== undefined) {
						removed.delete(id)
					}
				}
			}
			if (removed.size) {
				this.#removeContributions(
					symbol,
					c => c.importedFrom === undefined && removed.has(c.identifier),
				)
			}
		}
		this.#trimCandidates.add(SymbolPath.toString(symbol))
		this.#invalidate(symbol)
	}

	/**
	 * Find the symbol paths of global symbols with at least one indexed usage matching all
	 * supplied filters.
	 *
	 * @param uri Limit matches to usages in this file. Omit to search all files.
	 * @param contributor Only include usages from this contributor. Defaults to all contributors.
	 * @returns A new set of distinct symbol paths serialized by {@link SymbolPath.toString}.
	 */
	getPaths(uri?: string, contributor?: string): Set<string> {
		const selected = this.#usagesByContributor.get(contributor)
		const caches = contributor === undefined
			? this.#usagesByContributor.values()
			: selected
			? [selected]
			: []
		const paths = new Set<string>()
		for (const cache of caches) {
			for (const set of uri !== undefined ? [cache.uris.get(uri)] : cache.uris.values()) {
				for (const path of set?.keys() ?? []) {
					paths.add(path)
				}
			}
		}
		return paths
	}

	getContributedSymbols(uri: string): Iterable<GlobalSymbol> {
		return this.#contributionsByUri.get(uri) ?? []
	}

	private indexContribution(symbol: MutableGlobalSymbol, contribution: SymbolContribution): void {
		if (contribution.importedFrom !== undefined) {
			return
		}
		const { uri } = contribution.origin
		let set = this.#contributionsByUri.get(uri)
		if (!set) {
			this.#contributionsByUri.set(uri, set = new Set())
		}
		set.add(symbol)
	}

	#unindexContribution(symbol: MutableGlobalSymbol, uri: string): void {
		if (symbol.contributions.some(c => c.importedFrom === undefined && c.origin.uri === uri)) {
			return
		}
		const set = this.#contributionsByUri.get(uri)
		if (set && set.delete(symbol) && !set.size) {
			this.#contributionsByUri.delete(uri)
		}
	}

	#removeContributions(
		symbol: MutableGlobalSymbol,
		matches: (c: SymbolContribution) => boolean,
	): void {
		const removed: SymbolContribution[] = []
		const retained = symbol.contributions.filter(c => {
			if (!matches(c)) {
				return true
			}
			removed.push(c)
			return false
		})
		if (!removed.length) {
			return
		}
		symbol.contributions = retained
		for (const c of removed) {
			if (c.importedFrom === undefined) {
				this.#unindexContribution(symbol, c.origin.uri)
			}
		}
		this.#trimCandidates.add(SymbolPath.toString(symbol))
		this.#invalidate(symbol, true)
	}

	#clearContributions(uri?: string, contributor?: string): void {
		for (const key of uri === undefined ? this.#contributionsByUri.keys() : [uri]) {
			const set = this.#contributionsByUri.get(key)
			if (!set) {
				continue
			}
			for (const symbol of set) {
				const matches = (c: SymbolContribution) =>
					c.importedFrom === undefined && c.origin.uri === key
					&& (contributor === undefined || c.origin.contributor === contributor)
				if (!symbol.contributions.some(matches)) {
					continue
				}
				symbol.contributions = symbol.contributions.filter(c => !matches(c))
				this.recordContributionRemoved(symbol, key)
				onSymbolChanged(symbol, 'contributionsRemoved')
				this.markForTrim(symbol)
			}
		}
	}

	/** Mark a symbol as a candidate for trimming. */
	markForTrim(symbol: Symbol): void {
		if (this.owns(symbol)) {
			this.#trimCandidates.add(SymbolPath.toString(symbol))
		}
	}

	/** Remove unused candidates in #trimCandidates */
	trim(): void {
		const trimSymbol = (symbol: Symbol | undefined): void => {
			if (symbol && SymbolUtil.isTrimmable(symbol)) {
				delete symbol.parentMap[symbol.identifier]
				this.#trimCandidates.delete(SymbolPath.toString(symbol))
				trimSymbol(symbol.parentSymbol)
			}
		}
		for (const key of this.#trimCandidates) {
			this.#trimCandidates.delete(key)
			const path = SymbolPath.fromString(key)
			trimSymbol(SymbolUtil.lookupInTable(this.global, path.category, path.path).symbol)
		}
	}

	/** Record an added global usage location.*/
	recordLocationAdded(symbol: Symbol, location: SymbolLocation): void {
		if (this.owns(symbol)) {
			this.indexLocation(symbol, location)
		}
	}

	/** Remove a global usage location and schedule its symbol for trimming. */
	recordLocationRemoved(symbol: Symbol, location: SymbolLocation): void {
		if (this.owns(symbol)) {
			this.unindexLocation(symbol, location)
			this.#trimCandidates.add(SymbolPath.toString(symbol))
		}
	}

	/** Reconstruct derived indexes */
	rebuildIndex(): void {
		this.#usagesByContributor.clear()
		this.#contributionsByUri.clear()
		this.#trimCandidates.clear()
		SymbolUtil.forEachSymbol(this.global, symbol => this.indexSymbol(symbol))
	}

	createView(uri: string): SymbolStorage {
		const view = new SymbolStorage({}, this.resolveResourceLocation)
		for (const [category, source] of Object.entries(this.global)) {
			if (source) {
				const map = createViewMap(source, symbol => view.indexSymbol(symbol))
				put(view.#table, category, map)
			}
		}
		for (const symbol of this.getContributedSymbols(uri)) {
			lookupSymbolInTable(view.global, symbol.category, symbol.path)
		}
		for (const key of this.getPaths(uri)) {
			const { category, path } = SymbolPath.fromString(key)
			lookupSymbolInTable(view.global, category, path)
		}
		return view
	}

	createDependencyStorage(): SymbolStorage {
		const dependency = new SymbolStorage({}, this.resolveResourceLocation)
		for (const category of McdocCategories) {
			dependency.global[category] = this.global[category] ??= {}
		}
		return dependency
	}

	getDependencyExports(checksum: string): GlobalSymbolTable {
		const projectMap = (map: SymbolMap): UnlinkedSymbolMap => {
			const result: UnlinkedSymbolMap = Object.create(null)
			for (const [name, symbol] of Object.entries(map)) {
				if (symbol.isLocal) {
					continue
				}
				const exported = this.dependencyExport(symbol, checksum)
				if (!exported) {
					continue
				}
				result[name] = cloneMetadata(exported)
				if (symbol.members) {
					result[name].members = projectMap(symbol.members)
				}
			}
			return result
		}
		const exported: UnlinkedSymbolTable = Object.create(null)
		for (const [category, map] of Object.entries(this.global)) {
			// Projects share the mcdoc tables directly.
			if (map && category !== 'mcdoc' && category !== 'mcdoc/dispatcher') {
				exported[category] = projectMap(map)
			}
		}
		return linkOwned(exported)
	}

	private dependencyExport(
		symbol: GlobalSymbol,
		checksum: string,
	): Pick<GlobalSymbol, 'subcategory' | 'contributions' | 'usages'> | undefined {
		const resolution = canUseRawUsages(symbol)
			? undefined
			: getSymbolResolution(symbol, this.resolveResourceLocation)
		const contributions: SymbolContribution[] = []
		const targets = new Map<SymbolBinding, string>()
		function add(
			contribution: SymbolContribution | undefined,
			binding?: SymbolBinding,
			origin?: SymbolLocation,
		): void {
			const access = binding?.access ?? { visibility: SymbolVisibility.Public }
			const { visibility } = access
			if (visibility !== SymbolVisibility.Public && visibility !== SymbolVisibility.Protected) {
				return
			}
			const identifier = importedId(checksum, contribution?.identifier, visibility)
			const source = contribution?.origin ?? origin
			if (!source) {
				return
			}
			contributions.push({
				...contribution,
				identifier,
				importedFrom: checksum,
				source: contribution?.source ?? SymbolSource.Regular,
				origin: { uri: source.uri, contributor: source.contributor },
				access: [contribution?.access.find(a => a.visibility === visibility) ?? access],
			})
			if (binding && !targets.has(binding)) {
				targets.set(binding, identifier)
			}
		}
		for (const contribution of symbol.contributions) {
			if (contribution.importedFrom !== undefined) {
				continue
			}
			if (!resolution) {
				add(contribution)
			} else {
				for (const binding of resolution.getBindingsByContributionId(contribution.identifier)) {
					add(contribution, binding)
				}
			}
		}
		// The dependency needs a public provider even if it was implicit in its source project.
		const publicBinding = resolution?.publicBinding
		if (resolution && publicBinding && !publicBinding.contribution) {
			const view = resolution.getView(publicBinding)
			add(undefined, publicBinding, view.definition?.[0] ?? view.implementation?.[0])
		} else if (!resolution && !symbol.contributions.length) {
			const { definition, implementation } = symbol.usages
			add(undefined, undefined, definition?.[0] ?? implementation?.[0])
		}
		if (!contributions.length) {
			return undefined
		}
		const usages: MutableSymbolUsages = {}
		const selected = new Map<string, SymbolBinding | undefined>()
		for (const type of SymbolUsageTypes) {
			for (const location of symbol.usages[type] ?? []) {
				if (getInternalMetadata(location)?.importedFrom !== undefined) {
					continue
				}
				const importedTargets: string[] = []
				if (resolution) {
					resolution.forEachUsageBinding(location, binding => {
						const id = targets.get(binding)
						if (id !== undefined) {
							importedTargets.push(id)
						}
					}, selected)
				} else {
					importedTargets.push(contributions[0].identifier)
				}
				if (!importedTargets.length) {
					continue
				}
				const publicOnly = !resolution
					|| (importedTargets.length === 1 && publicBinding
						&& targets.get(publicBinding) === importedTargets[0])
				;(usages[type] ??= []).push(storeLocation(location, {
					importedFrom: checksum,
					...(publicOnly ? {} : { importedTargets }),
				}))
			}
		}
		return { subcategory: symbol.subcategory, contributions, usages }
	}

	private indexLocation(symbol: Symbol, location: SymbolLocation): void {
		let cache = this.#usagesByContributor.get(location.contributor)
		if (!cache) {
			this.#usagesByContributor.set(location.contributor, cache = { uris: new Map() })
		}
		let paths = cache.uris.get(location.uri)
		if (!paths) {
			cache.uris.set(location.uri, paths = new Map())
		}
		const path = SymbolPath.toString(symbol)
		paths.set(path, (paths.get(path) ?? 0) + 1)
		this.#trimCandidates.delete(path)
	}

	private unindexLocation(symbol: Symbol, location: SymbolLocation): void {
		const cache = this.#usagesByContributor.get(location.contributor)
		const paths = cache?.uris.get(location.uri)
		const path = SymbolPath.toString(symbol)
		const count = paths?.get(path)
		if (count === undefined) {
			return
		}
		if (count > 1) {
			paths!.set(path, count - 1)
		} else {
			paths!.delete(path)
			if (!paths!.size) {
				cache!.uris.delete(location.uri)
				if (!cache!.uris.size) {
					this.#usagesByContributor.delete(location.contributor)
				}
			}
		}
	}

	private indexSymbol(symbol: MutableGlobalSymbol): void {
		this.#invalidate(symbol)
		for (const contribution of symbol.contributions) {
			this.#indexContribution(symbol, contribution)
		}
		this.#trimCandidates.add(SymbolPath.toString(symbol))
		SymbolUtil.forEachLocationOfSymbol(symbol, ({ location }) => {
			this.indexLocation(symbol, location)
		})
	}
}

function createViewMap(
	source: SymbolMap<GlobalSymbol>,
	indexSymbol: (symbol: MutableGlobalSymbol) => void,
): MutableGlobalMap {
	const deleted = new Set<string | symbol>()
	const map: MutableGlobalMap = new Proxy<MutableGlobalMap>(Object.create(null), {
		get(target, key, receiver) {
			if (
				typeof key !== 'string' || Object.hasOwn(target, key) || deleted.has(key)
				|| !Object.hasOwn(source, key)
			) {
				return Reflect.get(target, key, receiver)
			}
			const copied = SymbolTable.copyForView(source[key]) as MutableGlobalMap
			const symbol = target[key] = copied[key]
			symbol.parentMap = map
			SymbolUtil.forEachSymbolInMap(copied, indexSymbol)
			return symbol
		},
		set: (target, key, value) => Reflect.set(target, key, value),
		has: (target, key) =>
			Reflect.has(target, key) || !deleted.has(key) && Reflect.has(source, key),
		ownKeys: target => [
			...new Set([
				...Reflect.ownKeys(source).filter(key => !deleted.has(key)),
				...Reflect.ownKeys(target),
			]),
		],
		getOwnPropertyDescriptor(target, key) {
			const own = Reflect.getOwnPropertyDescriptor(target, key)
			if (own || deleted.has(key) || !Object.hasOwn(source, key)) {
				return own
			}
			return {
				configurable: true,
				enumerable: true,
				get: () => Reflect.get(map, key),
				set: (value: unknown) => {
					Reflect.set(map, key, value)
				},
			}
		},
		deleteProperty(target, key) {
			deleted.add(key)
			return Reflect.deleteProperty(target, key)
		},
	})
	return map
}
