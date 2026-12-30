import { StateProxy } from '../../common/StateProxy.js'
import type {
	GlobalSymbol,
	MutableGlobalSymbol,
	MutableSymbolUsages,
	SymbolLocation,
	SymbolUsages,
	SymbolUsageType,
} from '../Symbol.js'
import { SymbolUsageTypes } from '../Symbol.js'

export function hasUsages(usages: SymbolUsages): boolean {
	for (const type of SymbolUsageTypes) {
		if (usages[type]?.length) {
			return true
		}
	}
	return false
}

export function appendUsage(
	usages: MutableSymbolUsages,
	type: SymbolUsageType,
	location: SymbolLocation,
): void {
	;(usages[type] ??= []).push(location)
}

type InternalUsageMetadata =
	// contribution within this project
	| { contributionId: string; importedFrom?: never; importedTargets?: never }
	// from a dependency
	| { contributionId?: never; importedFrom: string; importedTargets?: readonly string[] }

type StoredSymbolLocation = SymbolLocation & Partial<InternalUsageMetadata>

const internalMetadata = new WeakMap<SymbolLocation, InternalUsageMetadata>()

export function setInternalMetadata(
	location: SymbolLocation,
	binding: InternalUsageMetadata,
): void {
	internalMetadata.set(StateProxy.dereference(location), binding)
}

export function getInternalMetadata(location: SymbolLocation): InternalUsageMetadata | undefined {
	return internalMetadata.get(StateProxy.dereference(location))
}

export function storeLocation(
	location: SymbolLocation,
	binding: InternalUsageMetadata,
): StoredSymbolLocation {
	return { ...location, ...binding }
}

/** Keep the existing cache format without exposing bookkeeping on live locations. */
export function storeUsages(usages: SymbolUsages): SymbolUsages {
	return Object.fromEntries(
		Object.entries(usages).map(([type, locations]) => [
			type,
			locations.map((location): StoredSymbolLocation => {
				const binding = getInternalMetadata(location)
				return binding ? storeLocation(location, binding) : location
			}),
		]),
	)
}

/** Restore bindings on an owned copy, leaving the caller's cache untouched. */
export function restoreUsages(symbol: MutableGlobalSymbol): void {
	const { usages } = symbol
	const hasContribution = contributionLookup(symbol)
	for (const locations of Object.values(usages)) {
		for (let i = 0; i < locations.length; i++) {
			const stored: StoredSymbolLocation = locations[i]
			if (
				!('contributionId' in stored || 'importedFrom' in stored || 'importedTargets' in stored)
			) {
				continue
			}
			const { contributionId, importedFrom, importedTargets, ...location } = stored
			if (contributionId !== undefined) {
				setInternalMetadata(location, { contributionId })
			} else if (importedFrom !== undefined) {
				setInternalMetadata(location, { importedFrom, importedTargets })
			}
			locations[i] = location
		}
	}
}
