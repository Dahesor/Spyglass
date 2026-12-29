import type { SymbolService } from './Service.js'
import type { GlobalSymbolTable, Symbol, SymbolMap, SymbolUsages } from './Symbol.js'
import {
	SymbolIsotopeProvider,
	SymbolIsotopeScope,
	SymbolScopeTypes,
	SymbolUsageTypes,
} from './Symbol.js'
import { SymbolUtil } from './util.js'
import { Isotope } from './util/isotope.js'

export namespace SymbolImport {
	export function getImportedUsageContainer(
		service: SymbolService,
		symbol: Symbol,
		uri: string,
	): SymbolUsages | undefined {
		if (symbol.isLocal || service.storage.owns(symbol)) {
			return undefined
		}
		const source = Isotope.selectIsotope(symbol, uri, service.storage.resolveResourceLocation)
		if (!source?.origin) {
			return undefined
		}
		const scope = source.scope
		if (scope !== SymbolIsotopeScope.Public && scope !== SymbolIsotopeScope.Protected) {
			return undefined
		}
		const imported = service.lookup(symbol.category, symbol.path).symbol
		if (!imported || imported === symbol) {
			return undefined
		}
		const isotope = Isotope.allIsotopesOf(imported).find(candidate =>
			candidate.source === SymbolIsotopeProvider.Imported
			&& candidate.providerName !== undefined
			&& candidate.origin?.uri === source.origin?.uri
			&& candidate.origin?.contributor === source.origin?.contributor
			&& candidate.scope === scope
			&& (source.source === SymbolIsotopeProvider.Imported
				? candidate.providerName === source.providerName
					&& candidate.identifier === source.identifier
				: candidate.identifier
					=== JSON.stringify([candidate.providerName, 'isotope', source.identifier]))
		)
		return isotope && isotope.usages
	}

	/** Merge filtered imports, keeping their metadata identities and shared usages. */
	export function mergeDependencySymbols(
		service: SymbolService,
		table: GlobalSymbolTable,
		preserveExistingLocations: boolean = false,
		pendingUsages?: ReadonlyMap<Symbol, SymbolUsages>,
	): void {
		service.runOrDefer(() =>
			_mergeDependencySymbols(service, table, preserveExistingLocations, pendingUsages)
		)
	}

	function _mergeDependencySymbols(
		service: SymbolService,
		table: GlobalSymbolTable,
		preserveExistingLocations: boolean = false,
		pendingUsages?: ReadonlyMap<Symbol, SymbolUsages>,
	): void {
		const merge = (source: SymbolMap, target: SymbolMap, parent?: Symbol): void => {
			for (const entry of Object.values(source)) {
				let symbol = SymbolUtil.own(target, entry.identifier)
				if (!symbol) {
					symbol = SymbolUtil.put<Symbol>(target, entry.identifier, {
						category: entry.category,
						identifier: entry.identifier,
						path: entry.path,
						parentMap: target,
						parentSymbol: parent,
						subcategory: entry.subcategory,
					})
					service.storage.markForTrim(symbol)
				}
				// Each public pool is shared across providers. A protected pool belongs to one
				// provider, but may also contain local references. Never adopt the export's lists.
				const pools = new Map<SymbolUsages, SymbolUsages>()
				const providers = new Set<unknown>()
				for (const isotope of Isotope.allIsotopesOf(entry)) {
					const { usages, ...metadata } = isotope
					const target = Isotope.upsertMetadata(symbol, isotope.identifier, metadata)
					const retained = target.scope === SymbolIsotopeScope.Public
						&& pendingUsages?.get(symbol)
					if (retained) {
						target.usages = retained
					}
					providers.add(isotope.providerName)
					pools.set(usages, target.usages)
				}
				for (const [sourceUsages, targetUsages] of pools) {
					for (const type of SymbolUsageTypes) {
						if (!preserveExistingLocations && targetUsages[type]?.length) {
							targetUsages[type] = targetUsages[type]?.filter(location => {
								if (
									location.importedFrom === undefined
									|| !providers.has(location.importedFrom)
								) {
									return true
								}
								service.storage.recordLocationRemoved(symbol, location)
								return false
							})
						}
						for (const location of sourceUsages[type] ?? []) {
							const imported = { ...location }
							;(targetUsages[type] ??= []).push(imported)
							service.storage.recordLocationAdded(symbol, imported)
						}
					}
				}
				Isotope.rebindAfterImport(service, symbol)
				if (entry.members) {
					merge(entry.members, symbol.members ??= {}, symbol)
				}
			}
		}
		for (const [category, map] of Object.entries(table)) {
			if (map && category !== 'mcdoc' && category !== 'mcdoc/dispatcher') {
				merge(map, SymbolUtil.ensureCategory(service.storage.global, category))
			}
		}
	}

	export function removeDependencySymbols(
		service: SymbolService,
		checksum: string,
		shouldTrim = true,
	): void {
		service.runOrDefer(() => _removeDependencySymbols(service, checksum, shouldTrim))
	}

	function _removeDependencySymbols(
		service: SymbolService,
		checksum: string,
		shouldTrim = true,
	): void {
		SymbolUtil.forEachSymbol(service.storage.global, symbol => {
			if (!SymbolScopeTypes.some(key => symbol.scopes?.[key]?.length)) {
				if (SymbolUtil.isTrimmable(symbol)) {
					service.storage.markForTrim(symbol)
				}
				return
			}
			let removed: Set<string> | undefined
			for (const key of SymbolScopeTypes) {
				for (const isotope of symbol.scopes?.[key] ?? []) {
					if (
						isotope.source === SymbolIsotopeProvider.Imported
						&& isotope.providerName === checksum
					) {
						;(removed ??= new Set()).add(isotope.identifier)
					}
				}
			}
			if (!removed) {
				return
			}
			const owners = Isotope.allDistinctUsages(symbol)
			service.removeLocationsFromSymbol(
				symbol,
				({ location }) => location.importedFrom === checksum,
			)
			for (const key of SymbolScopeTypes) {
				const isotopes = symbol.scopes?.[key]
				if (isotopes) {
					symbol.scopes![key] = isotopes.filter(isotope => !removed.has(isotope.identifier))
				}
			}
			Isotope.reconcileDocUsages(service, symbol, owners)
			Isotope.rebindMembers(service, symbol)
			service.storage.markForTrim(symbol)
		})
		if (shouldTrim) {
			service.storage.trim()
		}
	}
}
