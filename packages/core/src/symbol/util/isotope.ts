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

interface PendingDocUsage {
	owner: SymbolUsages
	type: SymbolUsageType
	location: SymbolLocation
}

const providerPriority: Record<SymbolIsotopeProvider, number> = {
	[SymbolIsotopeProvider.Explicit]: 0,
	[SymbolIsotopeProvider.Regular]: 1,
	[SymbolIsotopeProvider.Builtin]: 2,
	[SymbolIsotopeProvider.Imported]: 3,
	[SymbolIsotopeProvider.Implicit]: 4,
}

function fileUsageKey(location: SymbolLocation, type: SymbolUsageType): string {
	return JSON.stringify([location.uri, location.contributor, location.range, type])
}

/** Isotope storage, visibility and doc contribution reconciliation. */
export namespace Isotope {
	/** A blocked path cannot acquire an implicit provider or a queryable reference. */
	function usageTarget(
		service: SymbolService,
		symbol: Symbol,
		uri: string,
	): SymbolUsages | undefined {
		if (!service.areAncestorsVisible(symbol, uri)) {
			return symbol.blockedByParent ??= {}
		}
		return selectIsotope(symbol, uri, service.storage.resolveResourceLocation)?.usages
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
		doc: TextDocument | string,
		contributor: string | undefined,
	): void {
		const uri = typeof doc === 'string' ? doc : doc.uri
		const scope = addition.data?.scope ?? SymbolIsotopeScope.Public
		const usage = addition.usage
		const hasMetadata = addition.data
			&& ('desc' in addition.data || 'data' in addition.data || 'scope' in addition.data
				|| 'source' in addition.data || 'deprecated' in addition.data
				|| 'overrideLevel' in addition.data)

		if (usage && !hasMetadata) {
			const isReference = (usage.type ?? 'reference') === 'reference'
			if (isReference || (usage.type === 'implementation' && !usage.fromFile)) {
				const owner = usageTarget(service, symbol, uri)
				if (owner || isReference) {
					const firstReference = !owner && !symbol.unresolved?.reference?.length
					service.appendSymbolUsage(
						symbol,
						usage,
						doc,
						contributor,
						owner ?? (symbol.unresolved ??= {}),
					)
					if (firstReference && symbol.members && unresolvedOnly(symbol)) {
						rebindMembers(service, symbol)
					}
					return
				}
			}
		}
		const source = addition.data?.source
			?? (contributor?.startsWith('symbol_registrar/')
				? SymbolIsotopeProvider.Builtin
				: !hasMetadata && (usage?.fromFile || usage?.type === 'implementation')
				? SymbolIsotopeProvider.Implicit
				: SymbolIsotopeProvider.Regular)
		const identifier = symbol.category === 'mcdoc' || symbol.category === 'mcdoc/dispatcher'
			? 'regular'
			: JSON.stringify([source, uri, contributor])
		writeIsotope(
			service,
			symbol,
			identifier,
			{
				data: {
					scope,
					source,
					origin: { uri, contributor },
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
		doc: TextDocument | string,
		contributor: string | undefined,
	): SymbolIsotope {
		const wasRestricted = symbol.members && !selectIsotope(symbol, undefined)
		const firstFileDefinition = !symbol.scopes && addition.usage?.fromFile
		const isotope = upsertMetadata(symbol, identifier, addition.data)
		const usage = addition.usage
		const contributes = addition.data !== undefined
			|| (usage?.type ?? 'reference') !== 'reference'
		const owner = usage && !contributes
			? usageTarget(service, symbol, typeof doc === 'string' ? doc : doc.uri)
				?? (symbol.unresolved ??= {})
			: isotope.usages
		service.appendSymbolUsage(
			symbol,
			usage,
			doc,
			contributor,
			owner,
			contributes ? identifier : undefined,
		)
		if (
			(isotope.source === SymbolIsotopeProvider.Explicit
				&& (addition.data || usage?.type === 'declaration'))
			|| (usage?.fromFile && !firstFileDefinition)
		) {
			reconcileDocUsages(service, symbol)
		} else if (addition.data) {
			rebindReferences(service, symbol)
		}
		if (symbol.members && (wasRestricted || !selectIsotope(symbol, undefined))) {
			rebindMembers(service, symbol)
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
			if (needsSorting && isotopeContainer.length > 1) {
				isotopeContainer.sort((a, b) =>
					(b.overrideLevel ?? 0) - (a.overrideLevel ?? 0)
					|| providerPriority[a.source] - providerPriority[b.source]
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

	function trimPendingUsages(symbol: Symbol): void {
		if (!symbol.unresolved?.reference?.length) {
			delete symbol.unresolved
		}
		const blocked = symbol.blockedByParent
		if (blocked && !blocked.reference?.length && !blocked.implementation?.length) {
			delete symbol.blockedByParent
		}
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
			!symbol.parentSymbol && owners.length === 1 && !symbol.scopes?.restricted?.length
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
				const target = usageTarget(service, symbol, location.uri) ?? (symbol.unresolved ??= {})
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
		trimPendingUsages(symbol)
	}

	/** An ancestor's access rules can change without any edits to the member itself. */
	export function rebindMembers(service: SymbolService, symbol: Symbol): void {
		if (symbol.members) {
			for (const member of Object.values(symbol.members)) {
				rebindContextualUsages(service, member)
				rebindMembers(service, member)
			}
		}
	}

	/** An import can affect existing members even if the dependency exports only the parent. */
	export function rebindAfterImport(service: SymbolService, symbol: Symbol): void {
		rebindContextualUsages(service, symbol)
		rebindMembers(service, symbol)
	}

	function rebindContextualUsages(service: SymbolService, symbol: Symbol): void {
		const owners = allDistinctUsages(symbol)
		const commands = collectDocUsages(symbol, owners, false)
		if (!commands.length) {
			rebindReferences(service, symbol, owners)
			return
		}
		reconcileUsages(service, symbol, owners, commands, [])
	}

	/**
	 * Reassign usages after a declaration, file definition, or provider changes.
	 */
	export function reconcileDocUsages(
		service: SymbolService,
		symbol: Symbol,
		usageContainers = allDistinctUsages(symbol),
	): void {
		const declarations = allIsotopesOf(symbol).filter(isotope =>
			isotope.source === SymbolIsotopeProvider.Explicit
		)
		const pending = collectDocUsages(symbol, usageContainers, true)
		reconcileUsages(service, symbol, usageContainers, pending, declarations)
	}

	function reconcileUsages(
		service: SymbolService,
		symbol: Symbol,
		usageContainers: SymbolUsages[],
		pending: PendingDocUsage[],
		declarations: SymbolIsotope[],
	): void {
		if (pending.length) {
			const publicUsages = symbol.scopes?.public?.[0]?.usages
			removeImplicitMetadata(symbol, declarations, pending)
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

	function isReassignableImpl(symbol: Symbol, location: SymbolLocation): boolean {
		const id = location.isotopeIdentifier
		return id === undefined
			|| !!symbol.scopes?.public?.some(isotope =>
				isotope.identifier === id && isotope.source === SymbolIsotopeProvider.Implicit
			)
	}

	function collectDocUsages(
		symbol: Symbol,
		usageContainers: SymbolUsages[],
		includeFiles: boolean,
	): PendingDocUsage[] {
		const pending: PendingDocUsage[] = []
		const types: readonly SymbolUsageType[] = includeFiles ? SymbolUsageTypes : ['implementation']
		for (const usages of usageContainers) {
			for (const type of types) {
				if (type === 'reference' || !usages[type]?.length) {
					continue
				}
				usages[type] = usages[type]?.filter(location => {
					if (location.importedFrom !== undefined) {
						return true
					}
					const shouldMove = location.fromFile
						? includeFiles
						: type === 'implementation' && isReassignableImpl(symbol, location)
					if (!shouldMove) {
						return true
					}
					pending.push({ owner: usages, type, location })
					return false
				})
			}
		}
		return pending
	}

	function removeImplicitMetadata(
		symbol: Symbol,
		declarations: SymbolIsotope[],
		pending: PendingDocUsage[],
	): void {
		const facet = symbol.scopes?.public
		if (!facet?.length) {
			return
		}
		const implicit = new Set<string>()
		for (const { location } of pending) {
			const id = location.isotopeIdentifier
			if (id !== undefined && (!location.fromFile || declarations.length)) {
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
			isotope.source !== SymbolIsotopeProvider.Implicit || !implicit.has(isotope.identifier)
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
			if (!location.fromFile && !service.areAncestorsVisible(symbol, location.uri)) {
				const owner = symbol.blockedByParent ??= {}
				location.isotopeIdentifier = undefined
				;(owner.implementation ??= []).push(location)
				retained.add(location)
				continue
			}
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
							SymbolIsotopeProvider.Implicit,
							location.uri,
							location.contributor,
						]),
						{
							scope: SymbolIsotopeScope.Public,
							source: SymbolIsotopeProvider.Implicit,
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
		const isotopes = allIsotopesOf(symbol)
		const owners = isotopes.length <= 1
			? isotopes.map(isotope => isotope.usages)
			: [...new Set(isotopes.map(isotope => isotope.usages))]
		if (symbol.unresolved) {
			owners.push(symbol.unresolved)
		}
		if (symbol.blockedByParent) {
			owners.push(symbol.blockedByParent)
		}
		return owners
	}

	export function selectIsotope(
		symbol: Symbol,
		uri: string | undefined,
		resolve?: ResourceLocationResolver,
	): SymbolIsotope | undefined {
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
	): void {
		const hadUnresolved = !!symbol.unresolved
		trimPendingUsages(symbol)
		if (!removedIds.size) {
			if (hadUnresolved && !symbol.unresolved && !selectIsotope(symbol, undefined)) {
				rebindMembers(service, symbol)
			}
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
			reconcileDocUsages(service, symbol, previousUsages)
			rebindMembers(service, symbol)
		}
	}
}
