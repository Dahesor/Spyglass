import type { SymbolService } from './Service.js'
import { getSymbolResolution, type SymbolStorage } from './Storage.js'
import type { GlobalSymbolTable, Symbol, SymbolUsages } from './Symbol.js'
import { importedId, SymbolVisibility } from './Symbol.js'

export namespace SymbolImport {
	export function getImportedUsageContainer(
		service: SymbolService,
		symbol: Symbol,
		uri: string,
	): SymbolUsages | undefined {
		if (symbol.isLocal || service.storage.owns(symbol)) {
			return undefined
		}
		const resolveResourceLocation = service.storage.resolveResourceLocation
		const sourceResolution = getSymbolResolution(symbol, resolveResourceLocation)
		const source = sourceResolution.selectBinding(uri)
		if (
			!source || (source.access.visibility !== SymbolVisibility.Public
				&& source.access.visibility !== SymbolVisibility.Protected)
		) {
			return undefined
		}
		const imported = service.lookup(symbol.category, symbol.path).symbol
		if (!imported || imported.isLocal || imported === symbol) {
			return undefined
		}
		const contribution = source.contribution
		let origin = contribution?.origin
		if (!origin) {
			const view = sourceResolution.getView(source)
			origin = view.definition?.[0] ?? view.implementation?.[0]
		}
		if (!origin) {
			return undefined
		}
		const candidate = imported.contributions.find(c =>
			c.importedFrom !== undefined && c.origin.uri === origin.uri
			&& c.origin.contributor === origin.contributor
			&& c.identifier === (contribution?.importedFrom !== undefined
					? contribution.identifier
					: importedId(c.importedFrom, contribution?.identifier, source.access.visibility))
		)
		if (!candidate) {
			return undefined
		}
		const resolution = getSymbolResolution(imported, resolveResourceLocation)
		const binding = resolution.getBindingsByContributionId(candidate.identifier).find(b =>
			b.access.visibility === source.access.visibility
		)
		return binding && resolution.getView(binding)
	}

	/** Replace a dependency's entire snapshot. */
	export function replaceDependencySymbols(
		service: SymbolService,
		source: SymbolStorage,
		checksum: string,
	): void {
		service.runOrDefer(() => {
			const exported = source.getDependencyExports(checksum)
			// Keep existing symbol identities until the replacement has been merged.
			removeDependencySymbols(service, checksum, false)
			mergeDependencySymbols(service, exported, true)
		})
	}

	/** Merge the supplied names without taking ownership of the source arrays. */
	export function mergeDependencySymbols(
		service: SymbolService,
		table: GlobalSymbolTable,
		preserveExistingLocations = false,
	): void {
		service.runOrDefer(() =>
			service.storage.mergeDependencySymbols(table, preserveExistingLocations)
		)
	}

	export function removeDependencySymbols(
		service: SymbolService,
		checksum: string,
		shouldTrim = true,
	): void {
		service.runOrDefer(() => service.storage.removeDependencySymbols(checksum, shouldTrim))
	}
}
