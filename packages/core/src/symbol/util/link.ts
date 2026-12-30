import rfdc from 'rfdc'
import type { GlobalSymbolTable, Symbol, SymbolMap, UnlinkedSymbolTable } from '../Symbol.js'
import { restoreUsages } from './location.js'

export const cloneMetadata = rfdc({ circles: true })

/** Attach parent links and restore usage metadata */
export function linkOwned(table: UnlinkedSymbolTable): GlobalSymbolTable {
	const ans = table as GlobalSymbolTable
	const linkSymbol = (
		symbol: Symbol,
		parentMap: SymbolMap,
		parentSymbol: Symbol | undefined,
		category: string,
		path: string[],
	) => {
		symbol.category = category
		symbol.identifier = path[path.length - 1]
		symbol.path = path
		symbol.parentMap = parentMap
		if (!symbol.isLocal) {
			restoreUsages(symbol)
		}
		if (parentSymbol) {
			symbol.parentSymbol = parentSymbol
		}
		if (symbol.members) {
			linkSymbolMap(symbol.members, symbol, category, path)
		}
	}

	const linkSymbolMap = (
		map: SymbolMap,
		parentSymbol: Symbol | undefined,
		category: string,
		path: string[],
	) => {
		for (const [identifier, childSymbol] of Object.entries(map)) {
			linkSymbol(childSymbol, map, parentSymbol, category, [...path, identifier])
		}
	}

	for (const [category, map] of Object.entries(ans)) {
		linkSymbolMap(map!, undefined, category, [])
	}

	return ans
}
