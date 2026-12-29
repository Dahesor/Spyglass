import type { GlobalSymbolTable, Symbol, SymbolLocation } from './Symbol.js'
import { SymbolPath } from './Symbol.js'
import { SymbolUtil } from './util.js'
import type { ResourceLocationResolver } from './util/visibility.js'

interface UriSymbolCache {
	uris: Map<string, Map<string, number>>
}

/**
 * Owns a global table, its location indexes and its trim candidates.
 */
export class SymbolStorage {
	readonly #trimCandidates = new Set<string>()
	readonly #cache = new Map<string | undefined, UriSymbolCache>()

	constructor(
		readonly global: GlobalSymbolTable = {},
		readonly resolveResourceLocation?: ResourceLocationResolver,
	) {
		this.rebuildIndex()
	}

	/** @returns true if this storage owns the given symbol. */
	owns(symbol: Symbol): boolean {
		while (symbol.parentSymbol) {
			symbol = symbol.parentSymbol
		}
		return symbol.parentMap === this.global[symbol.category]
	}

	/**
	 * Find the symbol paths of global symbols with at least one indexed usage matching all
	 * supplied filters.
	 *
	 * This lookup uses the location index. After editing the global table directly,
	 * call {@link rebuildIndex} before querying it.
	 *
	 * @param uri Limit matches to usages in this file. Omit to search all files.
	 * @param contributor Only include usages from this contributor. Defaults to all contributors.
	 * @returns A new set of distinct symbol paths serialized by {@link SymbolPath.toString}.
	 */
	getPaths(uri?: string, contributor?: string): Set<string> {
		const selected = contributor ? this.#cache.get(contributor) : undefined
		const caches = contributor ? selected ? [selected] : [] : this.#cache.values()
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

	private indexLocation(symbol: Symbol, location: SymbolLocation): void {
		let cache = this.#cache.get(location.contributor)
		if (!cache) {
			this.#cache.set(location.contributor, cache = { uris: new Map() })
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
		const cache = this.#cache.get(location.contributor)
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
					this.#cache.delete(location.contributor)
				}
			}
		}
	}

	/** Reconstruct derived indexes */
	rebuildIndex(): void {
		this.#cache.clear()
		this.#trimCandidates.clear()
		SymbolUtil.forEachSymbol(this.global, symbol => {
			this.#trimCandidates.add(SymbolPath.toString(symbol))
			SymbolUtil.forEachLocationOfSymbol(symbol, ({ location }) => {
				this.indexLocation(symbol, location)
			})
		})
	}
}
