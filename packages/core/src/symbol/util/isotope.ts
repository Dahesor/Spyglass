import type { TextDocument } from 'vscode-languageserver-textdocument'
import type { ResourceLocation } from '../../common/index.js'
import type { SymbolAddition, SymbolAdditionUsage } from '../Query.js'
import type { SymbolService } from '../Service.js'
import type {
	Symbol,
	SymbolIsotope,
	SymbolLocation,
	SymbolUsages,
	SymbolUsageType,
	SymbolView,
} from '../Symbol.js'
import {
	SymbolIsotopeProvider,
	SymbolIsotopeScope,
	SymbolRestrictedScopeTypes,
	SymbolScopeTypes,
	SymbolUsageTypes,
} from '../Symbol.js'
import { matchesVisibility, type ResourceLocationResolver } from './visibility.js'

export interface SymbolIsotopeAddition {
	data?: Partial<Omit<SymbolIsotope, 'usages' | 'identifier'>>
	usage?: SymbolAdditionUsage
}
const contextualSymbols = new WeakMap<Symbol, Symbol>()

interface PendingDocUsage {
	owner: SymbolUsages
	type: SymbolUsageType
	location: SymbolLocation
}

function fileUsageKey(location: SymbolLocation, type: SymbolUsageType): string {
	return JSON.stringify([location.uri, location.contributor, location.range, type])
}

/** Isotope storage, visibility and doc contribution reconciliation. */
export namespace Isotope {
	export function rawSymbol(symbol: Symbol): Symbol {
		return contextualSymbols.get(symbol) ?? symbol
	}
	export function registerContextualView(view: SymbolView, symbol: Symbol): void {
		contextualSymbols.set(view, symbol)
	}
	export function isContextualView(symbol: Symbol): boolean {
		return contextualSymbols.has(symbol)
	}

	/**
	 * Amend the given symbol with the provided addition
	 * @param symbol The symbol to be amended.
	 * @param addition The addition containing new metadata and usage information.
	 * @param doc The document in which the amendment is taking place.
	 * @param contributor The contributor responsible for the amendment.
	 */
	export function amendSymbol(
		service: SymbolService,
		symbol: Symbol,
		addition: SymbolAddition,
		doc: TextDocument,
		contributor: string | undefined,
	): void {
		const scope = addition.data?.scope ?? SymbolIsotopeScope.Public
		const usage = addition.usage
		const hasMetadata = addition.data
			&& ('desc' in addition.data || 'data' in addition.data || 'scope' in addition.data
				|| 'source' in addition.data || 'deprecated' in addition.data
				|| 'overrideLevel' in addition.data)

		if (usage && !hasMetadata) {
			const isReference = (usage.type ?? 'reference') === 'reference'
			if (isReference || usage.followDocScope) {
				const selected = selectIsotope(symbol, doc.uri, service.storage.resolveResourceLocation)
				if (selected || isReference) {
					// A command can supply an implicit implementation. A bare reference never can.
					service.appendSymbolUsage(
						symbol,
						usage,
						doc,
						contributor,
						selected?.usages ?? (symbol.unresolved ??= {}),
					)
					return
				}
			}
		}
		const source = addition.data?.source
			?? (addition.usage?.fromDocDeclaration
				? SymbolIsotopeProvider.DocBlock
				: contributor?.startsWith('symbol_registrar/')
				? SymbolIsotopeProvider.Builtin
				: SymbolIsotopeProvider.Regular)
		const identifier = symbol.category === 'mcdoc' || symbol.category === 'mcdoc/dispatcher'
			? 'regular'
			: JSON.stringify([source, doc.uri, contributor])
		writeIsotope(
			service,
			symbol,
			identifier,
			{
				data: {
					scope,
					source,
					origin: { uri: doc.uri, contributor },
					...(addition.data && 'desc' in addition.data ? { desc: addition.data.desc } : {}),
					...(addition.data && 'deprecated' in addition.data
						? { deprecated: addition.data.deprecated }
						: {}),
					...(addition.data && 'data' in addition.data ? { data: addition.data.data } : {}),
					...(addition.data && 'overrideLevel' in addition.data
						? { overrideLevel: addition.data.overrideLevel }
						: {}),
				},
				usage,
			},
			doc,
			contributor,
		)
	}

	/** Create or update metadata */
	export function writeIsotope(
		service: SymbolService,
		symbol: Symbol,
		identifier: string,
		addition: SymbolIsotopeAddition,
		doc: TextDocument,
		contributor: string | undefined,
	): SymbolIsotope {
		const firstFileDefinition = !symbol.scopes && addition.usage?.fromFile
		const isotope = upsertMetadata(symbol, identifier, addition.data)
		const usage = addition.usage
		const contributes = addition.data !== undefined
			|| (usage?.type ?? 'reference') !== 'reference'
		service.appendSymbolUsage(
			symbol,
			usage,
			doc,
			contributor,
			isotope.usages,
			contributes ? identifier : undefined,
		)
		if (usage?.fromDocDeclaration || (usage?.fromFile && !firstFileDefinition)) {
			reconcileDocUsages(service, symbol)
		} else if (addition.data) {
			rebindReferences(service, symbol)
		}
		return isotope
	}

	/** Update a provider without publishing intermediate changes to the usage lists. */
	export function upsertMetadata(
		symbol: Symbol,
		identifier: string,
		data: SymbolIsotopeAddition['data'],
	): SymbolIsotope {
		if (symbol.isLocal) {
			throw new Error('Local symbols do not support isotopes.')
		}
		if (data && 'scope' in data && data.scope === undefined) {
			throw new Error('An isotope scope cannot be undefined.')
		}
		if (data && 'source' in data && data.source === undefined) {
			throw new Error('An isotope source cannot be undefined.')
		}
		const scopes = symbol.scopes ??= {}
		let isotope: SymbolIsotope | undefined
		let container: SymbolIsotope[] | undefined
		for (const key of SymbolScopeTypes) {
			container = scopes[key]
			isotope = container?.find(value => value.identifier === identifier)
			if (isotope) {
				break
			}
		}
		const needsSorting = !isotope
			|| data?.source === SymbolIsotopeProvider.Imported
			|| (data?.source !== undefined && data.source !== isotope.source)
			|| (data && 'overrideLevel' in data
				&& data.overrideLevel !== isotope?.overrideLevel)
		const oldScope = isotope?.scope
		const scope = data?.scope ?? oldScope
		if (scope === undefined || (!isotope && data?.source === undefined)) {
			throw new Error('Creating an isotope requires a scope and source.')
		}
		if (oldScope !== undefined && oldScope !== scope) {
			throw new Error(
				'Cannot change the scope of an existing isotope; remove its contribution first.',
			)
		}
		// An import replaces the entire metadata snapshot, including fields that disappeared.
		if (isotope && container && data?.source === SymbolIsotopeProvider.Imported) {
			const replacement = { identifier, scope, source: data.source, usages: isotope.usages }
			container[container.indexOf(isotope)] = replacement
			isotope = replacement
		}

		// Case: Public or Internal scoped isotopes
		if (scope === SymbolIsotopeScope.Public || scope === SymbolIsotopeScope.Internal) {
			const isotopeContainer = (scope === SymbolIsotopeScope.Internal)
				? scopes.internal ??= []
				: scopes.public ??= []
			if (!isotope) {
				isotope = {
					identifier,
					source: data!.source!,
					scope,
					usages: isotopeContainer[0]?.usages ?? {},
				}
				isotopeContainer.push(isotope)
			}
			const {
				visibleWithin: _visibleWithin,
				...metadata
			} = data ?? {}
			Object.assign(isotope, metadata)
			const priority = (source: SymbolIsotopeProvider) =>
				source === SymbolIsotopeProvider.DocBlock
					? 0
					: source === SymbolIsotopeProvider.Regular
					? 1
					: source === SymbolIsotopeProvider.Builtin
					? 2
					: 3
			if (needsSorting && isotopeContainer.length > 1) {
				isotopeContainer.sort((a, b) =>
					(b.overrideLevel ?? 0) - (a.overrideLevel ?? 0)
					|| priority(a.source) - priority(b.source)
				)
			}
		} // Case: Restricted scoped isotopes
		else {
			if (!isotope) {
				isotope = { identifier, source: data!.source!, scope, usages: {} }
				;(scopes.restricted ??= []).push(isotope)
			}
			Object.assign(isotope, data)
		}
		return isotope
	}

	/** Reference-only names remain queryable, but never make a restricted provider visible. */
	export function unresolvedOnly(symbol: Symbol): SymbolUsages | undefined {
		return symbol.unresolved?.reference?.length
				&& !SymbolScopeTypes.some(key => symbol.scopes?.[key]?.length)
			? symbol.unresolved
			: undefined
	}

	/**
	 * A reference belongs to its document. Its containing usage list is just the current
	 * resolution, so moving it between lists leaves the location index unchanged.
	 */
	export function rebindReferences(
		service: SymbolService,
		symbol: Symbol,
		owners = allDistinctUsages(symbol),
	): void {
		// Reordering providers in a shared global pool cannot move any references.
		if (
			owners.length === 1 && !symbol.scopes?.restricted?.length
			&& owners[0] === selectIsotope(symbol, undefined)?.usages
		) {
			return
		}
		const moved = new Map<SymbolUsages, SymbolLocation[]>()
		for (const owner of owners) {
			if (!owner.reference?.length) {
				continue
			}
			owner.reference = owner.reference.filter(location => {
				// Imported locations and explicit metadata contributions stay with their provider.
				if (location.importedFrom !== undefined || location.isotopeIdentifier !== undefined) {
					return true
				}
				const selected = selectIsotope(
					symbol,
					location.uri,
					service.storage.resolveResourceLocation,
				)
				const target = selected?.usages ?? (symbol.unresolved ??= {})
				if (target === owner) {
					return true
				}
				let references = moved.get(target)
				if (!references) {
					moved.set(target, references = [])
				}
				references.push(location)
				return false
			})
		}
		for (const [target, references] of moved) {
			target.reference = target.reference?.concat(references) ?? references
		}
		if (!symbol.unresolved?.reference?.length) {
			delete symbol.unresolved
		}
	}

	/** Resolve file definitions and command implementations before routing references. */
	export function reconcileDocUsages(
		service: SymbolService,
		symbol: Symbol,
		usageContainers = allDistinctUsages(symbol),
	): void {
		const publicUsages = symbol.scopes?.public?.[0]?.usages
		const declarations = allIsotopesOf(symbol).filter(isotope =>
			isotope.source === SymbolIsotopeProvider.DocBlock
		)
		const pending = collectDocUsages(usageContainers)
		if (pending.length) {
			removeImplicitFileMetadata(service, symbol, declarations, pending)
			reassignDocUsages(service, symbol, declarations, pending, publicUsages)
		}
		rebindReferences(service, symbol, usageContainers)
		removeDetachedUsages(service, symbol, usageContainers)
	}

	function removeDetachedUsages(
		service: SymbolService,
		symbol: Symbol,
		usageContainers: SymbolUsages[],
	): void {
		const retainedUsages = new Set(allDistinctUsages(symbol))
		for (const usages of usageContainers) {
			if (!retainedUsages.has(usages)) {
				for (const type of SymbolUsageTypes) {
					for (const location of usages[type] ?? []) {
						service.storage.recordLocationRemoved(symbol, location)
					}
					if (usages[type]) {
						usages[type] = []
					}
				}
			}
		}
	}

	// #region  reconcileDocUsage process functions

	function collectDocUsages(usageContainers: SymbolUsages[]): PendingDocUsage[] {
		const pending: PendingDocUsage[] = []
		for (const usages of usageContainers) {
			for (const type of SymbolUsageTypes) {
				if (type === 'reference' || !usages[type]?.length) {
					continue
				}
				usages[type] = usages[type]?.filter(location => {
					if (
						location.importedFrom !== undefined
						|| (!location.fromFile && !location.followDocScope)
					) {
						return true
					}
					pending.push({ owner: usages, type, location })
					return false
				})
			}
		}
		return pending
	}

	function removeImplicitFileMetadata(
		service: SymbolService,
		symbol: Symbol,
		declarations: SymbolIsotope[],
		pending: PendingDocUsage[],
	): void {
		// Only retire implicit providers whose files or commands are moving into a doc.
		const facet = symbol.scopes?.public
		if (!declarations.length || !facet?.length) {
			return
		}
		const implicit = new Set<string>()
		for (const { location } of pending) {
			const id = location.isotopeIdentifier
			if (id === undefined) {
				continue
			}
			if (
				location.fromFile
				|| selectIsotope(symbol, location.uri, service.storage.resolveResourceLocation)?.source
					=== SymbolIsotopeProvider.DocBlock
			) {
				implicit.add(id)
			}
		}
		for (const type of SymbolUsageTypes) {
			for (const location of facet[0].usages[type] ?? []) {
				if (location.isotopeIdentifier !== undefined) {
					implicit.delete(location.isotopeIdentifier)
				}
			}
		}
		symbol.scopes!.public = facet.filter(isotope =>
			isotope.source !== SymbolIsotopeProvider.Regular || !implicit.has(isotope.identifier)
		)
	}

	function reassignDocUsages(
		service: SymbolService,
		symbol: Symbol,
		declarations: SymbolIsotope[],
		pending: PendingDocUsage[],
		publicUsages: SymbolUsages | undefined,
	): void {
		const existingByOwner = new Map<SymbolUsages, Map<string, SymbolLocation>>()
		for (const { owner, type, location } of pending) {
			if (!location.fromFile) {
				continue
			}
			let index = existingByOwner.get(owner)
			if (!index) {
				existingByOwner.set(owner, index = new Map())
			}
			const key = fileUsageKey(location, type)
			if (!index.has(key)) {
				index.set(key, location)
			}
		}
		const fileLocations = new Map<SymbolUsages, Set<string>>()
		const retained = new Set<SymbolLocation>()
		const created: SymbolLocation[] = []
		const selectedByUri = new Map<string, SymbolIsotope | undefined>()
		const providers = new Set(allIsotopesOf(symbol).map(isotope => isotope.identifier))
		for (const previous of pending) {
			const { location, type } = previous
			// Moving a usage does not transfer ownership of the destination's metadata.
			let contribution = location.isotopeIdentifier
			if (contribution !== undefined && !providers.has(contribution)) {
				contribution = undefined
			}
			let targets: SymbolIsotope[]
			if (location.fromFile && declarations.length) {
				targets = declarations
			} else {
				if (!selectedByUri.has(location.uri)) {
					selectedByUri.set(
						location.uri,
						selectIsotope(symbol, location.uri, service.storage.resolveResourceLocation),
					)
				}
				let selected = selectedByUri.get(location.uri)
				if (!selected) {
					selected = upsertMetadata(
						symbol,
						JSON.stringify([
							SymbolIsotopeProvider.Regular,
							location.uri,
							location.contributor,
						]),
						{
							scope: SymbolIsotopeScope.Public,
							source: SymbolIsotopeProvider.Regular,
							origin: { uri: location.uri, contributor: location.contributor },
						},
					)
					if (publicUsages && symbol.scopes?.public?.length === 1) {
						selected.usages = publicUsages
					}
					contribution = selected.identifier
					// Creating metadata can change the fallback for every URI.
					selectedByUri.clear()
				}
				targets = [selected]
			}
			for (const target of targets) {
				const owner = target.usages
				let existing = previous.owner === owner ? location : undefined
				if (location.fromFile) {
					const key = fileUsageKey(location, type)
					let seen = fileLocations.get(owner)
					if (!seen) {
						fileLocations.set(owner, seen = new Set())
					}
					if (seen.has(key)) {
						continue
					}
					seen.add(key)
					existing = existingByOwner.get(owner)?.get(key)
				}
				const relocated = existing ?? { ...location }
				relocated.isotopeIdentifier = contribution
				if (existing) {
					retained.add(existing)
				} else {
					created.push(relocated)
				}
				;(owner[type] ??= []).push(relocated)
			}
		}
		for (const { location } of pending) {
			if (!retained.has(location)) {
				service.storage.recordLocationRemoved(symbol, location)
			}
		}
		for (const location of created) {
			service.storage.recordLocationAdded(symbol, location)
		}
	}

	// #endregion

	/** @returns List of all isotopes of the given symbol */
	export function allIsotopesOf(symbol: Symbol): SymbolIsotope[] {
		symbol = contextualSymbols.get(symbol) ?? symbol
		const result: SymbolIsotope[] = []
		for (const key of SymbolScopeTypes) {
			for (const isotope of symbol.scopes?.[key] ?? []) {
				result.push(isotope)
			}
		}
		return result
	}

	/** Returns each usage storage object once, even when multiple isotopes share it. */
	export function allDistinctUsages(symbol: Symbol): SymbolUsages[] {
		symbol = rawSymbol(symbol)
		const isotopes = allIsotopesOf(symbol)
		const owners = isotopes.length <= 1
			? isotopes.map(isotope => isotope.usages)
			: [...new Set(isotopes.map(isotope => isotope.usages))]
		if (symbol.unresolved) {
			owners.push(symbol.unresolved)
		}
		return owners
	}

	export function selectIsotope(
		symbol: Symbol,
		uri: string | undefined,
		resolve?: ResourceLocationResolver,
	): SymbolIsotope | undefined {
		symbol = contextualSymbols.get(symbol) ?? symbol
		const scopes = symbol.scopes
		if (symbol.category === 'mcdoc' || symbol.category === 'mcdoc/dispatcher') {
			return scopes?.public?.[0]
		}
		if (!uri || !SymbolRestrictedScopeTypes.some(key => scopes?.[key]?.length)) {
			return scopes?.internal?.[0] ?? scopes?.public?.[0]
		}
		let selected: SymbolIsotope | undefined
		let location: ResourceLocation | undefined
		let resolved = false
		for (const key of SymbolRestrictedScopeTypes) {
			for (const isotope of scopes?.[key] ?? []) {
				const visibility = isotope.visibleWithin
				if (!visibility?.length) {
					continue
				}
				if (
					!resolved
					&& visibility.some(rule => rule.namespace !== undefined || rule.path !== undefined)
				) {
					location = resolve?.(uri)
					resolved = true
				}
				if (!matchesVisibility(visibility, uri, location)) {
					continue
				}
				if (
					!selected || isotope.scope < selected.scope
					|| (isotope.scope === selected.scope
						&& (isotope.overrideLevel ?? 0) > (selected.overrideLevel ?? 0))
				) {
					selected = isotope
				}
			}
		}
		return selected ?? scopes?.internal?.[0] ?? scopes?.public?.[0]
	}

	/** Prune metadata affected by removed locations and reconcile remaining doc usages. */
	export function cleanupAfterLocationRemoval(
		service: SymbolService,
		symbol: Symbol,
		removedIds: ReadonlySet<string>,
		needsReconciliation = true,
	): void {
		if (!symbol.unresolved?.reference?.length) {
			delete symbol.unresolved
		}
		if (!removedIds.size && !needsReconciliation) {
			return
		}
		const previousUsages = allDistinctUsages(symbol)
		const unused = new Set(removedIds)
		for (const owner of previousUsages) {
			for (const type of SymbolUsageTypes) {
				for (const location of owner[type] ?? []) {
					if (location.isotopeIdentifier !== undefined) {
						unused.delete(location.isotopeIdentifier)
					}
				}
			}
		}
		if (unused.size) {
			for (const key of SymbolScopeTypes) {
				const isotopes = symbol.scopes?.[key]
				if (isotopes) {
					symbol.scopes![key] = isotopes.filter(isotope => !unused.has(isotope.identifier))
				}
			}
			if ('data' in symbol) {
				symbol.data = selectIsotope(symbol, undefined)?.data
			}
		}
		if (unused.size || needsReconciliation) {
			reconcileDocUsages(service, symbol, previousUsages)
		}
	}
}
