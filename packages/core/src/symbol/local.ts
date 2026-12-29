import type { TextDocument } from 'vscode-languageserver-textdocument'
import type { AstNode } from '../node/index.js'
import type { SymbolAddition, SymbolQuery } from './Query.js'
import type { SymbolClearOptions, SymbolService } from './Service.js'
import type { Symbol, SymbolBase, SymbolMap, SymbolTable, SymbolUsages } from './Symbol.js'
import { SymbolUsageTypes } from './Symbol.js'
import { SymbolUtil } from './util.js'

export interface LocalSymbolContext {
	doc: TextDocument
	node: AstNode
}

export type LocalSymbolTable = SymbolTable<LocalSymbol>

export interface LocalSymbol extends SymbolBase, SymbolUsages {
	isLocal: true
	scopes?: never
	unresolved?: never
	blockedByParent?: never
	data?: unknown
	desc?: string
	deprecated?: boolean
}

export const enum LocalSymbolVisibility {
	Block,
	File,
}

export namespace LocalSymbol {
	export function is(symbol: Symbol | undefined): symbol is LocalSymbol {
		return symbol?.isLocal === true
	}

	export function amendSymbol(
		service: SymbolService,
		symbol: LocalSymbol,
		addition: SymbolAddition,
		doc: TextDocument | string,
		contributor: string | undefined,
	): void {
		const metadata = addition.data
		if (metadata && 'data' in metadata) {
			symbol.data = metadata.data
		}
		if (metadata?.relations) {
			Object.assign(symbol.relations ??= {}, metadata.relations)
		}
		if (metadata?.subcategory !== undefined) {
			symbol.subcategory = metadata.subcategory
		}
		if (metadata && 'desc' in metadata) {
			symbol.desc = metadata.desc
		}
		if (metadata && 'deprecated' in metadata) {
			symbol.deprecated = metadata.deprecated
		}
		service.appendSymbolUsage(symbol, addition.usage, doc, contributor, symbol)
	}

	export function isTrimmable(symbol: LocalSymbol): boolean {
		return !Object.keys(symbol.members ?? {}).length
			&& !SymbolUsageTypes.some(type => symbol[type]?.length)
	}

	/** Create a new local symbol table.*/
	export function createTable(): LocalSymbolTable {
		return Object.create(null)
	}

	/** Clear local contributions from the local symbol table of a given AST node. */
	export function clear(
		service: SymbolService,
		node: AstNode,
		options: SymbolClearOptions,
	): void {
		service.runOrDefer(() => clearImmediately(service, node, options))
	}

	function clearImmediately(
		service: SymbolService,
		node: AstNode,
		{ uri, contributor, predicate = () => true }: SymbolClearOptions,
	): void {
		for (const table of getLocalsToLeaves(node)) {
			SymbolUtil.forEachSymbol(
				table,
				symbol =>
					service.removeLocationsFromSymbol(
						symbol,
						(entry) =>
							(!uri || entry.location.uri === uri)
							&& (!contributor || entry.location.contributor === contributor)
							&& predicate(entry),
					),
			)
			trim(table)
		}
	}

	/** Remove trimmable symbols from the given local symbol table. */
	export function trim(table: LocalSymbolTable): void {
		const trimMap = (map: SymbolMap) => {
			for (const symbol of Object.values(map)) {
				if (symbol.members) {
					trimMap(symbol.members)
				}
				if (SymbolUtil.isTrimmable(symbol)) {
					delete map[symbol.identifier]
				}
			}
		}
		for (const map of Object.values(table)) {
			if (map) {
				trimMap(map)
			}
		}
	}

	/** Traverse the local symbol tables from the given AST node up to the root. */
	export function* getLocalsToRoot(node: AstNode): Generator<LocalSymbolTable> {
		let current: AstNode | undefined = node
		while (current) {
			if (current.locals) {
				yield current.locals
			}
			current = current.parent
		}
	}

	/** Traverse the local symbol tables from the given AST node down to the leaves. */
	export function* getLocalsToLeaves(node: AstNode): Generator<LocalSymbolTable> {
		if (node.locals) {
			yield node.locals
		}
		for (const child of node.children ?? []) {
			yield* getLocalsToLeaves(child)
		}
	}

	/**
	 * Find the destination for an explicit file or block declaration.
	 * @throws if no suitable symbol table is found.
	 * @param node The AST node
	 * @param visibility
	 * @returns The selected local table.
	 */
	function findTable(node: AstNode, visibility: LocalSymbolVisibility): LocalSymbolTable {
		let current: AstNode | undefined = node
		while (
			current && (visibility === LocalSymbolVisibility.File
				? current.type !== 'file'
				: !current.locals)
		) {
			current = current.parent
		}
		if (!current?.locals) {
			throw new Error('Local symbol requires a node with locals.')
		}
		return current.locals
	}

	/** Return a {@link SymbolQuery} for the symbol.*/
	export function queryInsideScope(
		service: SymbolService,
		doc: LocalSymbolContext,
		scope: LocalSymbolVisibility,
		category: string,
		...path: string[]
	): SymbolQuery {
		const table = findTable(doc.node, scope)
		return service.queryInTable({ kind: 'local', table }, doc.doc, category, ...path)
	}
}
