import type { TextDocument } from 'vscode-languageserver-textdocument'
import { bigintJsonNumberReplacer, type DeepReadonly } from '../common/index.js'
import { LocalSymbol } from './local.js'
import type { SymbolAdditionUsage } from './Query.js'
import { getSymbolResolution } from './Storage.js'
import {
	createSymbolMap,
	SymbolLocation,
	SymbolPath,
	SymbolUsageTypes,
	SymbolVisibility,
} from './Symbol.js'
import type {
	GlobalSymbol,
	MutableSymbolMap,
	MutableSymbolTable,
	Symbol,
	SymbolLookupResult,
	SymbolMap,
	SymbolTable,
	SymbolUsages,
	SymbolUsageType,
	SymbolView,
} from './Symbol.js'
import { activeUsages, storeUsages } from './util/location.js'
import { resolveSymbol } from './util/view.js'

export function createLocation(
	doc: TextDocument | string,
	usage: SymbolAdditionUsage,
	contributor?: string,
): SymbolLocation {
	return SymbolLocation.create(
		doc,
		usage.node ?? usage.range ?? 0,
		usage.fullRange,
		contributor,
		usage,
	)
}

export function getWriteTarget<S extends Symbol & { members?: MutableSymbolMap<S> }>(
	table: MutableSymbolTable<S>,
	category: string,
	path: readonly string[],
) {
	let map = table[category]
	let parentSymbol: S | undefined
	if (path.length === 1) {
		map = table[category] ??= createSymbolMap<S>()
	} else if (path.length) {
		for (let i = 0; i < path.length - 1; i++) {
			parentSymbol = map?.[path[i]]
			map = parentSymbol?.members
		}
		if (parentSymbol) {
			const parent: { members?: MutableSymbolMap<S> } = parentSymbol
			map = parent.members ??= createSymbolMap<S>()
		}
	}
	if (!map || !path.length) {
		throw new Error('Could not find the map for “' + category + '.' + path.join('/') + '”')
	}
	return { map, parentSymbol, identifier: path[path.length - 1] }
}

/** Stateless operations on symbol data. */
export namespace SymbolUtil {
	export function toUri(uri: TextDocument | string): string {
		if (typeof uri === 'string') {
			return uri
		}
		return uri.uri
	}

	/** @returns `true` if the symbol can be safely removed */
	export function isTrimmable(symbol: Symbol): boolean {
		if (LocalSymbol.is(symbol)) {
			return LocalSymbol.isTrimmable(symbol)
		}

		return !symbol.contributions.length
			&& !SymbolUsageTypes.some(type => symbol.usages[type]?.length)
			&& !Object.keys(symbol.members ?? {}).length
	}

	/** @returns All recorded usage locations, ignoring the reader's visibility. */
	export function getUsages(symbol: Symbol): SymbolUsages {
		return symbol.isLocal ? symbol : symbol.usages
	}

	export function getActiveUsages(symbol: Symbol): SymbolUsages {
		return symbol.isLocal ? symbol : activeUsages(symbol)
	}

	export function isFromFile(symbol: Symbol | undefined): boolean {
		if (!symbol) {
			return false
		}
		const usages = getActiveUsages(symbol)
		return !!(usages.definition?.some(l => l.fromFile)
			|| usages.implementation?.some(l => l.fromFile))
	}

	function locationsFor(
		symbol: DeepReadonly<Symbol | SymbolView> | undefined,
	): DeepReadonly<Partial<Record<SymbolUsageType, SymbolLocation[]>>> {
		if (!symbol) {
			return {}
		}
		if ('symbol' in symbol || symbol.isLocal) {
			return symbol
		}
		return resolveSymbol(symbol as Symbol, undefined) ?? {}
	}

	/**
	 * @returns If the symbol has declarations, definitions, or implementations.
	 */
	export function isDeclared(symbol: DeepReadonly<Symbol | SymbolView> | undefined): boolean {
		const view = locationsFor(symbol)
		return !!(view.declaration?.length || view.definition?.length || view.implementation?.length)
	}

	/**
	 * @returns If the symbol has definitions, or declarations and implementations.
	 */
	export function isDefined<T extends DeepReadonly<Symbol | SymbolView>>(
		symbol: T | undefined,
	): symbol is T {
		const view = locationsFor(symbol)
		return !!(view.definition?.length
			|| (view.declaration?.length && view.implementation?.length))
	}

	/**
	 * @returns If the symbol has implementations or definitions.
	 */
	export function isImplemented<T extends DeepReadonly<Symbol | SymbolView>>(
		symbol: T | undefined,
	): symbol is T {
		const view = locationsFor(symbol)
		return !!(view.implementation?.length || view.definition?.length)
	}

	/**
	 * @returns If the symbol has references.
	 */
	export function isReferenced<T extends DeepReadonly<Symbol | SymbolView>>(
		symbol: T | undefined,
	): symbol is T {
		return !!locationsFor(symbol).reference?.length
	}

	/**
	 * @returns If the symbol has type definitions.
	 */
	export function isTypeDefined<T extends DeepReadonly<Symbol | SymbolView>>(
		symbol: T | undefined,
	): symbol is T {
		return !!locationsFor(symbol).typeDefinition?.length
	}

	/**
	 * @throws If the symbol has no declarations, definitions, or implementations.
	 */
	export function getDeclaredLocation(symbol: DeepReadonly<Symbol | SymbolView>): SymbolLocation {
		const view = locationsFor(symbol)
		return (view.declaration?.[0] ?? view.definition?.[0] ?? view.implementation?.[0] ?? (() => {
			throw new Error(
				`Cannot get declared location of ${JSON.stringify(SymbolPath.fromSymbol(symbol))}`,
			)
		})())
	}

	/** Do something for each symbol in the given map. */
	export function forEachSymbolInMap<S extends Symbol & { members?: SymbolMap<S> }>(
		map: SymbolMap<S>,
		fn: (symbol: S) => unknown,
	): void {
		for (const symbol of Object.values(map!)) {
			fn(symbol)
			if (symbol.members) {
				SymbolUtil.forEachSymbolInMap<S>(symbol.members, fn)
			}
		}
	}

	/** Do something for each symbol in the given table. */
	export function forEachSymbol<S extends Symbol & { members?: SymbolMap<S> }>(
		table: SymbolTable<S>,
		fn: (symbol: S) => unknown,
	): void {
		for (const map of Object.values(table)) {
			SymbolUtil.forEachSymbolInMap(map!, fn)
		}
	}

	/** Do something for each usage location of the given symbol. */
	export function forEachLocationOfSymbol(
		symbol: Symbol,
		fn: (data: { type: SymbolUsageType; location: SymbolLocation }) => unknown,
	): void {
		const usages = getUsages(symbol)
		for (const type of SymbolUsageTypes) {
			usages[type]?.forEach(location => fn({ type, location }))
		}
	}

	/** Lookup context-independent data */
	export function getCanonicalData(symbol: DeepReadonly<Symbol> | undefined): unknown {
		return canonicalContribution(symbol)?.data
	}

	function canonicalContribution(symbol: DeepReadonly<Symbol> | undefined) {
		if (!symbol || symbol.isLocal) {
			return undefined
		}
		const first = symbol.contributions[0]
		if (symbol.contributions.length <= 1) {
			return first?.access.some(a => a.visibility === SymbolVisibility.Public)
				? first
				: undefined
		}
		return getSymbolResolution(symbol as GlobalSymbol).publicContribution
	}
}

/* istanbul ignore next */
/**
 * A series of methods for converting symbol structures to human-readable outputs. Mostly for debug purposes.
 */
export namespace SymbolFormatter {
	const IndentChar = '+ '

	function assertEqual<T>(a: T, b: T): void {
		if (a !== b) {
			throw new Error(`Assertion error: ${a} !== ${b}`)
		}
	}

	export function stringifySymbolTable(table: SymbolTable, indent = ''): string {
		const ans: [string, string][] = []
		for (const category of Object.keys(table)) {
			const map = table[category]!
			ans.push([category, stringifySymbolMap(map, `${indent}${IndentChar}`)])
		}
		return (ans.map((v) => `CATEGORY ${v[0]}\n${v[1]}`).join(`\n${indent}------------\n`)
			|| 'EMPTY TABLE')
	}

	export function stringifySymbolMap(map: SymbolMap | undefined, indent = ''): string {
		if (!map) {
			return 'undefined'
		}
		const ans: string[] = []
		for (const identifier of Object.keys(map)) {
			const symbol: Symbol = map[identifier]!
			assertEqual(identifier, symbol.identifier)
			ans.push(stringifySymbol(symbol, indent))
		}
		return ans.join(`\n${indent}------------\n`)
	}

	export function stringifySymbol(symbol: Symbol | SymbolView | undefined, indent = ''): string {
		if (!symbol) {
			return 'undefined'
		}
		if ('symbol' in symbol) {
			symbol = symbol.symbol
		}
		const ans: string[] = []
		assertEqual(symbol.path[symbol.path.length - 1], symbol.identifier)
		ans.push(
			`SYMBOL ${symbol.path.join('.')}`
				+ ` {${symbol.category}${symbol.subcategory ? ` (${symbol.subcategory})` : ''}}`,
		)

		if (!symbol.isLocal) {
			for (const key of ['contributions', 'usages'] as const) {
				if (Object.keys(symbol[key]).length) {
					const value = key === 'usages' ? storeUsages(symbol.usages) : symbol.contributions
					ans.push(
						IndentChar + key + ': ' + JSON.stringify(value, bigintJsonNumberReplacer),
					)
				}
			}
		}
		if (LocalSymbol.is(symbol)) {
			if (symbol.data !== undefined) {
				ans.push(`${IndentChar}data: ${JSON.stringify(symbol.data, bigintJsonNumberReplacer)}`)
			}
			if (symbol.desc !== undefined) {
				ans.push(`${IndentChar}desc: ${JSON.stringify(symbol.desc)}`)
			}
			for (const type of SymbolUsageTypes) {
				if (symbol[type]?.length) {
					ans.push(
						`${IndentChar}${type}: ${JSON.stringify(symbol[type], bigintJsonNumberReplacer)}`,
					)
				}
			}
		}
		if (symbol.isLocal && symbol.relations) {
			ans.push(`${IndentChar}relations: ${JSON.stringify(symbol.relations)}`)
		}
		if (symbol.members) {
			ans.push(
				`${IndentChar}members:\n${
					stringifySymbolMap(symbol.members, `${indent}${IndentChar.repeat(2)}`)
				}`,
			)
		}
		return ans.map((v) => `${indent}${v}`).join('\n')
	}

	export function stringifyLookupResult(result: SymbolLookupResult): string {
		return `parentSymbol:
${stringifySymbol(result.parentSymbol, IndentChar)}
parentMap:
${stringifySymbolMap(result.parentMap, IndentChar)}
symbol:
${stringifySymbol(result.symbol, IndentChar)}`
	}
}
