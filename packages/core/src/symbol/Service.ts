import type { TextDocument } from 'vscode-languageserver-textdocument'
import { LocalSymbol, type LocalSymbolContext, type LocalSymbolTable } from './local.js'
import { type SymbolAddition, type SymbolAdditionUsage, SymbolQuery } from './Query.js'
import type { SymbolStorage } from './Storage.js'
import type {
	AllCategory,
	GlobalSymbolTable,
	Symbol,
	SymbolLocationBuiltInContributor,
	SymbolMap,
	SymbolUsages,
	SymbolUsageType,
	SymbolView,
} from './Symbol.js'
import { SymbolLocation, SymbolPath, SymbolUsageTypes } from './Symbol.js'
import type { LookupResult } from './util.js'
import { SymbolUtil } from './util.js'
import { Isotope } from './util/isotope.js'

export type SymbolTableTarget =
	| { kind: 'local'; table: LocalSymbolTable }
	| { kind: 'global'; table: GlobalSymbolTable }

/** A resolved write destination. The caller should keep its fields consistent. */
export interface SymbolWriteTarget {
	kind: SymbolTableTarget['kind']
	parentSymbol?: Symbol
	/** The selected table's category map, or the parent symbol's members. */
	map: SymbolMap
	/** The category of the symbol. */
	category: AllCategory | (string & {})
	/** The full path within the category, ending with identifier. */
	path: readonly string[]
	/** The key in map.*/
	identifier: string
}

export interface SymbolLocationEntry {
	symbol: Symbol
	type: SymbolUsageType
	location: SymbolLocation
}

export interface SymbolClearOptions {
	contributor?: string
	uri?: string
	predicate?: (this: void, data: SymbolLocationEntry) => boolean
}

/** A light weighted service for managing symbol contribution and pending edits.
 * Holds a reference to a {@link SymbolStorage}, which has a {@link GlobalSymbolTable} inside.
 * Does not own the symbol table.
 */
export class SymbolService {
	#currentContributor: string | undefined
	#isDelayModeOn: boolean | undefined

	/** A list of pending operations.
	 * Operations in here are only applied when {@link applyDelayedEdits} is called.
	 */
	#pendingEdits: (() => void)[]

	constructor(readonly storage: SymbolStorage) {
		this.#pendingEdits = []
	}

	/**
	 * Clone a SymbolService referencing the same {@link SymbolStorage}.
	 * The clone will not copy the pending edits from the original.
	 * Creating a clone is expected to be cheap and is constant-time.
	 */
	clone(): SymbolService {
		const clone = new SymbolService(this.storage)
		clone.#currentContributor = this.#currentContributor
		clone.#isDelayModeOn = this.#isDelayModeOn
		return clone
	}

	/**
	 * Clone a SymbolService referencing the same {@link SymbolStorage}.
	 * Creating a clone is expected to be cheap and is constant-time.
	 * @returns A clone of this SymbolService that is in delay mode.
	 * In delay mode, operations applied through {@link runOrDefer} will
	 * not take effect until the {@link SymbolService.applyDelayedEdits} method is called on the clone.
	 * The clone owns its pending edits.
	 */
	cloneDelayed(): SymbolService {
		return this.clone().setDelayMode(true)
	}

	/**
	 * Execute the given operation immediately or queue it
	 * depending on whether delay mode is on.
	 * @param operation the operation to execute
	 */
	runOrDefer(operation: () => void): void {
		if (this.#isDelayModeOn) {
			this.#pendingEdits.push(operation)
		} else {
			operation()
		}
	}

	/**
	 * Apply edits done during the delay mode.
	 */
	applyDelayedEdits(): void {
		const edits = this.#pendingEdits
		this.#pendingEdits = []
		const originalDelayMode = this.#isDelayModeOn
		this.#isDelayModeOn = false
		try {
			for (const edit of edits) {
				edit()
			}
		} finally {
			this.#isDelayModeOn = originalDelayMode
		}
	}

	/** Set the delay mode.
	 * @param delayed Whether to enable delay mode.
	 */
	setDelayMode(delayed: boolean): SymbolService {
		this.#isDelayModeOn = delayed
		return this
	}

	/**
	 * All symbol locations added in `fn` will be contributed as `contributor`.
	 *
	 * @param contributor The name of the contributor. See {@link SymbolLocation.contributor}
	 * @param fn The operation
	 */
	contributeAs(contributor: SymbolLocationBuiltInContributor, fn: () => unknown): this
	contributeAs(contributor: string, fn: () => unknown): this
	contributeAs(contributor: string, fn: () => unknown): this {
		const originalValue = this.#currentContributor
		this.#currentContributor = contributor
		try {
			fn()
		} finally {
			this.#currentContributor = originalValue
		}
		return this
	}

	/**
	 * An asynchronous version of {@link contributeAs}.
	 * Should use separate service instances for overlapping callbacks .
	 */
	async contributeAsAsync(
		contributor: SymbolLocationBuiltInContributor,
		fn: () => PromiseLike<unknown>,
	): Promise<this>
	async contributeAsAsync(contributor: string, fn: () => PromiseLike<unknown>): Promise<this>
	async contributeAsAsync(contributor: string, fn: () => PromiseLike<unknown>): Promise<this> {
		const originalValue = this.#currentContributor
		this.#currentContributor = contributor
		try {
			await fn()
		} finally {
			this.#currentContributor = originalValue
		}
		return this
	}

	/**
	 * Query from the nearest AST scope when given a node, or from the global table otherwise.
	 *
	 * @param doc A {@link TextDocument}, a {@link LocalSymbolContext}, or a string URI.
	 * It is used to both check the visibility of symbols and serve as the location of future entered symbol usages.
	 * With only a URI, file and archive usages have zero-width ranges at the start of the document.
	 */
	query(
		doc: LocalSymbolContext | TextDocument | string,
		category: AllCategory,
		...path: string[]
	): SymbolQuery
	query(
		doc: LocalSymbolContext | TextDocument | string,
		category: string,
		...path: string[]
	): SymbolQuery
	query(
		doc: LocalSymbolContext | TextDocument | string,
		category: string,
		...path: string[]
	): SymbolQuery {
		if (typeof doc !== 'string' && 'doc' in doc) {
			return new SymbolQuery(
				this,
				{ kind: 'lexical', node: doc.node },
				doc.doc,
				category,
				path,
				this.#currentContributor,
			)
		}
		return this.queryInTable(
			{ kind: 'global', table: this.storage.global },
			doc,
			category,
			...path,
		)
	}

	/** Query an explicit declaration destination without lexical fallback. */
	queryInTable(
		target: SymbolTableTarget,
		doc: TextDocument | string,
		category: string,
		...path: string[]
	): SymbolQuery {
		return new SymbolQuery(this, target, doc, category, path, this.#currentContributor)
	}

	/** Look up a symbol in the storage. */
	lookup(
		category: string,
		path: readonly string[],
	): LookupResult {
		return SymbolUtil.lookupInTable(this.storage.global, category, path)
	}

	/**
	 * @param contributor clear symbol locations contributed by this contributor. Omit to select all contributors.
	 * @param uri clear symbol locations associated with this URI.
	 * @param predicate clear symbol locations matching this predicate
	 */
	clear(
		{ uri, contributor, predicate = () => true }: SymbolClearOptions,
	): void {
		this.runOrDefer(() => {
			const paths = this.storage.getPaths(uri || undefined, contributor)
			for (const key of paths) {
				const path = SymbolPath.fromString(key)
				const { symbol } = this.lookup(path.category, path.path)
				if (!symbol) {
					continue
				}
				const removedIds = new Set<string>()
				let removed = false
				let removedDocDeclaration = false
				this.removeLocationsFromSymbol(
					symbol,
					(data) => {
						const remove = (!uri || data.location.uri === uri)
							&& (!contributor || data.location.contributor === contributor)
							&& predicate(data)
						if (remove && data.location.isotopeIdentifier !== undefined) {
							removedIds.add(data.location.isotopeIdentifier)
						}
						removed ||= remove
						removedDocDeclaration ||= remove && !!data.location.fromDocDeclaration
						return remove
					},
				)
				if (removed) {
					Isotope.cleanupAfterLocationRemoval(
						this,
						symbol,
						removedIds,
						removedDocDeclaration,
					)
				}
			}
			this.trim()
		})
	}

	/** Get all symbols visible in the current position
	 * Symbol from a nearer scope has higher precedence
	 * @param category the category of symbols to retrieve
	 * @param doc the local symbol context to start the search from
	 * @param path *Optional*. the path within the category to retrieve symbols from
	 */
	getScopedSymbols(
		category: string,
		doc: LocalSymbolContext,
		path: readonly string[] = [],
	): SymbolMap {
		return this.query(doc, category, ...path).visibleMembers
	}

	/**
	 * Remove usages from a symbol based on a predicate.
	 *
	 * @param symbol The symbol to process
	 * @param predicate The predicate being checked
	 */
	removeLocationsFromSymbol(
		symbol: Symbol,
		predicate: (this: void, data: SymbolLocationEntry) => boolean,
	): void {
		this.runOrDefer(() => {
			for (const container of SymbolUtil.allUsageContainers(symbol)) {
				for (const type of SymbolUsageTypes) {
					const locations = container[type]
					const retained = locations?.filter(location => {
						if (!predicate({ location, symbol, type })) {
							return true
						}
						if (!LocalSymbol.is(symbol)) {
							this.storage.recordLocationRemoved(symbol, location)
						}
						return false
					})
					if (retained?.length !== locations?.length) {
						container[type] = retained
					}
				}
			}
		})
	}

	/** @returns The symbols visible from the uri. */
	getVisibleSymbols(
		category: string,
		uri?: string,
	): SymbolMap {
		const map = this.lookup(category, []).parentMap ?? undefined
		return this.filterVisibleSymbolsInMap(uri, map)
	}

	/**
	 * Get existing global symbols whose paths are indexed for the given URI,
	 * @param uri The URI to look up for.
	 * @returns A new array of raw symbols, deduplicated by path.
	 */
	getSymbolsInFile(uri: string): Symbol[] {
		const paths = this.storage.getPaths(uri)
		const symbols: Symbol[] = []
		for (const key of paths) {
			const path = SymbolPath.fromString(key)
			const symbol = this.lookup(path.category, path.path).symbol
			if (symbol) {
				symbols.push(symbol)
			}
		}
		return symbols
	}

	/**
	 * Enters a symbol into a symbol map. If there is already a symbol with the specified identifier under the map,
	 * it will be amended with the information provided in `addition`. Otherwise, a new symbol with that identifier
	 * will be created.
	 *
	 * @param target The resolved destination. No scope lookup is performed here.
	 * @param addition The metadata and usage to add to the existing or newly created symbol.
	 * @param doc The document used for contributed symbol usages.
	 * @param contributor The contributor responsible for the addition, if specified.
	 * @returns The created or amended symbol.
	 */
	enterMap(
		target: SymbolWriteTarget,
		addition: SymbolAddition,
		doc: TextDocument | string,
		contributor: string | undefined,
	): Symbol {
		const { map, identifier } = target
		let ans = SymbolUtil.own(map, identifier)
		if (ans) {
			if (addition.data || addition.usage) {
				this.amendSymbol(ans, addition, doc, contributor)
			}
		} else {
			ans = this.createSymbol(target, addition, doc, contributor)
		}
		return ans
	}

	/**
	 * Creates and inserts a symbol at the resolved destination.
	 * The caller must ensure that the destination does not already contain the symbol.
	 * @param target The resolved destination. The new symbol's parentMap references `target.map`.
	 * @param addition The initial metadata and usage information.
	 * @param doc The document used for contributed symbol usages.
	 * @param contributor The contributor responsible for the addition, if specified.
	 * @returns The created symbol.
	 */
	createSymbol(
		target: SymbolWriteTarget,
		addition: SymbolAddition,
		doc: TextDocument | string,
		contributor: string | undefined,
	): Symbol {
		const { category, parentSymbol, map: parentMap, path, identifier } = target
		const ans = SymbolUtil.put<Symbol>(parentMap, identifier, {
			...(target.kind === 'local'
				? { isLocal: true as const }
				: {}),
			category,
			identifier,
			...(parentSymbol ? { parentSymbol } : {}),
			parentMap,
			path,
		})
		if (!addition.usage && !LocalSymbol.is(ans)) {
			this.storage.markForTrim(ans)
		}
		if (addition.data || addition.usage) {
			this.amendSymbol(ans, addition, doc, contributor)
		}
		return ans
	}

	/**
	 * Amend the given symbol with the provided addition
	 * @param symbol The symbol to be amended.
	 * @param addition The addition containing new metadata and usage information.
	 * @param doc The document in which the amendment is taking place.
	 * @param contributor The contributor responsible for the amendment.
	 */
	amendSymbol(
		symbol: Symbol,
		addition: SymbolAddition,
		doc: TextDocument | string,
		contributor: string | undefined,
	): void {
		if (LocalSymbol.is(symbol)) {
			LocalSymbol.amendSymbol(this, symbol, addition, doc, contributor)
		} else {
			this.amendSymbolMetadata(symbol, addition.data)
			Isotope.amendSymbol(this, symbol, addition, doc, contributor)
		}
	}

	/**
	 * Creates a symbol location from the supplied usage and appends it to the owner.
	 *
	 * Does nothing if `addition` is undefined. The usage type defaults to `reference`.
	 * For URIs other than file: and archive:, the location is stored without range information.
	 *
	 * @param symbol The symbol associated with the location.
	 * @param addition The usage to record, including its node or range and metadata.
	 * @param doc The document used to create the location.
	 * @param contributor The contributor responsible for the usage, if specified.
	 * @param usages The current destination of this usage.
	 * @param isotopeIdentifier The provider contributed by this location, if any.
	 */
	appendSymbolUsage(
		symbol: Symbol,
		addition: SymbolAdditionUsage | undefined,
		doc: TextDocument | string,
		contributor: string | undefined,
		usages: SymbolUsages,
		isotopeIdentifier?: string,
	): void {
		if (addition) {
			const type = addition.type ?? 'reference'
			const arr = (usages[type] ??= [])
			const range = addition.node ?? addition.range ?? 0
			const location = SymbolLocation.create(doc, range, addition.fullRange, contributor, {
				isotopeIdentifier,
				accessType: addition.accessType,
				skipRenaming: addition.skipRenaming,
				...(addition.fromDocDeclaration ? { fromDocDeclaration: true } : {}),
				...(addition.fromFile ? { fromFile: true } : {}),
				...(addition.followDocScope ? { followDocScope: true } : {}),
			})
			arr.push(location)
			if (addition.node) {
				addition.node.symbol = symbol
			}
			if (!LocalSymbol.is(symbol)) {
				this.storage.recordLocationAdded(symbol, location)
			}
		}
	}

	/**
	 * @returns The ultimate symbol being pointed by the passed-in `symbol`'s alias.
	 */
	resolveAlias(symbol: Symbol | undefined): Symbol | undefined {
		if (!symbol?.relations?.aliasOf) {
			return symbol
		}
		const visited = new Set<Symbol>()
		while (symbol?.relations?.aliasOf) {
			if (visited.has(symbol)) {
				return undefined
			}
			visited.add(symbol)
			const alias: SymbolPath = symbol.relations.aliasOf
			symbol = this.lookup(alias.category, alias.path).symbol
		}
		return symbol
	}

	/** Remove unused global symbols recorded by the global cache. */
	trim(): void {
		this.runOrDefer(() => this.storage.trim())
	}

	/** @returns A {@link SymbolMap} that contains symbols visible from the given URI. */
	filterVisibleSymbolsInMap(uri: string | undefined, map: SymbolMap = {}): SymbolMap {
		const ans: SymbolMap = {}
		for (const identifier of Object.keys(map)) {
			const symbol = map[identifier]
			if (this.isVisible(symbol, uri)) {
				SymbolUtil.put(ans, identifier, symbol)
			}
		}
		return ans
	}

	/** @returns A {@link SymbolView} from the given URI context. */
	viewFromContext(symbol: Symbol | undefined, uri: string | undefined): SymbolView | undefined {
		if (!symbol || (symbol.parentSymbol && !this.isVisible(symbol.parentSymbol, uri))) {
			return undefined
		}
		const isLocal = LocalSymbol.is(symbol)
		const isotope = isLocal
			? undefined
			: Isotope.selectIsotope(symbol, uri, this.storage.resolveResourceLocation)
		const usages = isLocal ? symbol : isotope?.usages ?? Isotope.unresolvedOnly(symbol)
		if (!usages) {
			return undefined
		}
		const metadata = isLocal ? symbol : isotope
		return {
			symbol,
			category: symbol.category,
			path: symbol.path,
			identifier: symbol.identifier,
			subcategory: symbol.subcategory,
			relations: symbol.relations,
			desc: metadata?.desc,
			data: metadata?.data,
			deprecated: metadata?.deprecated,
			declaration: usages.declaration,
			definition: usages.definition,
			implementation: usages.implementation,
			reference: usages.reference,
			typeDefinition: usages.typeDefinition,
		}
	}

	/** @returns Whether the symbol is visible from the given URI. */
	isVisible(symbol: Symbol, uri: string | undefined): boolean {
		for (let current: Symbol | undefined = symbol; current; current = current.parentSymbol) {
			if (
				!current.isLocal && !Isotope.unresolvedOnly(current)
				&& !Isotope.selectIsotope(current, uri, this.storage.resolveResourceLocation)
			) {
				return false
			}
		}
		return true
	}

	/** @returns Whether the file symbol exists but is inaccessible from the given URI. */
	hasNoAccessToFileSymbol(symbol: Symbol | undefined, uri: string): boolean {
		return !!symbol && !this.isVisible(symbol, uri) && SymbolUtil.isFromFile(symbol)
	}

	private amendSymbolMetadata(symbol: Symbol, addition: SymbolAddition['data']): void {
		if (!addition) {
			return
		}
		if ('data' in addition) {
			symbol.data = addition.data
		}
		if (addition.relations) {
			Object.assign(symbol.relations ??= {}, addition.relations)
		}
		if ('subcategory' in addition) {
			symbol.subcategory = addition.subcategory
		}
	}
}
