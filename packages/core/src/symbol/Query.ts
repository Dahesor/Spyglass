import type { TextDocument } from 'vscode-languageserver-textdocument'
import type { AstNode } from '../node/index.js'
import type { RangeLike } from '../source/index.js'
import { LocalSymbol } from './local.js'
import type { SymbolService, SymbolTableTarget, SymbolWriteTarget } from './Service.js'
import type {
	IsotopeScope,
	Symbol,
	SymbolIsotopeProvider,
	SymbolLocationMetadata,
	SymbolMap,
	SymbolMetadata,
	SymbolUsageType,
	SymbolView,
} from './Symbol.js'
import { SymbolUtil } from './util.js'
import { Isotope, type SymbolIsotopeAddition } from './util/isotope.js'

export type SymbolQueryScope = SymbolTableTarget | { kind: 'lexical'; node: AstNode }

export namespace SymbolResolver {
	/** Determines the target symbol table to operate on */
	export function target(
		service: SymbolService,
		scope: SymbolQueryScope,
		category: string,
		path: readonly string[],
	): SymbolTableTarget {
		if (scope.kind !== 'lexical') {
			return scope
		}
		if (path.length) {
			for (const table of LocalSymbol.getLocalsToRoot(scope.node)) {
				if (SymbolUtil.own(SymbolUtil.own(table, category), path[0])) {
					return { kind: 'local', table }
				}
			}
		}
		return { kind: 'global', table: service.storage.global }
	}

	/** Find a name without projecting it for a particular reader. */
	export function lookup(
		service: SymbolService,
		scope: SymbolQueryScope,
		category: string,
		path: readonly string[],
	): Symbol | undefined {
		const { table } = target(service, scope, category, path)
		return SymbolUtil.lookupInTable(table, category, path).symbol
	}

	export function visibleMembers(
		service: SymbolService,
		scope: SymbolQueryScope,
		uri: string,
		category: string,
		path: readonly string[],
	): SymbolMap {
		if (path.length) {
			const parent = lookup(service, scope, category, path)
			return parent && service.isVisible(parent, uri)
				? service.filterVisibleSymbolsInMap(uri, parent.members)
				: {}
		}
		const { table } = target(service, scope, category, path)
		const result = service.filterVisibleSymbolsInMap(
			uri,
			SymbolUtil.own<SymbolMap | undefined>(table, category),
		)
		if (scope.kind === 'lexical') {
			for (const local of [...LocalSymbol.getLocalsToRoot(scope.node)].reverse()) {
				for (const [key, symbol] of Object.entries(SymbolUtil.own(local, category) ?? {})) {
					SymbolUtil.put(result, key, symbol)
				}
			}
		}
		return result
	}

	export function writeTarget(
		destination: SymbolTableTarget,
		category: string,
		path: readonly string[],
	): SymbolWriteTarget {
		const { table, kind } = destination
		const { parentMap, parentSymbol } = SymbolUtil.lookupInTable(table, category, path)
		const map = parentMap ?? (path.length === 1
			? SymbolUtil.ensureCategory(table, category)
			: parentSymbol
			? parentSymbol.members ??= {}
			: undefined)
		if (!map || !path.length) {
			throw new Error(`Could not find the map for “${category}.${path.join('/')}”`)
		}
		return { kind, map, parentSymbol, category, path, identifier: path[path.length - 1] }
	}
}

export interface SymbolAddition {
	data?: SymbolMetadata & {
		desc?: string
		deprecated?: boolean
		scope?: IsotopeScope
		source?: SymbolIsotopeProvider
		overrideLevel?: number
	}
	usage?: SymbolAdditionUsage
}
export type SymbolAdditionUsage = SymbolAdditionUsageWithRange | SymbolAdditionUsageWithNode
interface SymbolAdditionUsageBase
	extends Omit<SymbolLocationMetadata, 'isotopeIdentifier' | 'importedFrom'>
{
	/**
	 * The type of this usage.
	 */
	type?: SymbolUsageType
	/**
	 * @see {@link SymbolLocation.fullRange}
	 */
	fullRange?: RangeLike
}
interface SymbolAdditionUsageWithRange extends SymbolAdditionUsageBase {
	/**
	 * The range of this symbol usage. It should contain exactly the symbol identifier itself, with no
	 * whitespaces whatsoever included.
	 *
	 * Prefer `node` when available. The range defaults to `[0, 0)`.
	 * @see {@link SymbolLocation.create} for how the document affects stored ranges.
	 */
	range?: RangeLike
	node?: undefined
}

export interface SymbolAdditionUsageWithNode extends SymbolAdditionUsageBase {
	/**
	 * The node associated with this symbol usage. It should contain exactly the symbol identifier itself, with no
	 * wrapper nodes whatsoever included.
	 *
	 * Supplying a node binds `node.symbol` even when its range cannot be recorded.
	 * @see {@link SymbolLocation.create} for how the document affects stored ranges.
	 */
	node?: AstNode
	range?: undefined
}
export namespace SymbolAdditionUsageWithNode {
	/* istanbul ignore next */
	export function is(
		usage: SymbolAdditionUsage | undefined,
	): usage is SymbolAdditionUsageWithNode {
		return !!usage?.node
	}
}

type QueryCallback<S extends SymbolView | undefined = SymbolView | undefined> = (
	this: SymbolQuery,
	symbol: S,
	query: SymbolQuery,
) => unknown
type QueryMemberCallback = (this: void, query: SymbolQuery) => unknown

/* istanbul ignore next */
/**
 * A handle for interacting with a specific symbol within a given context.
 *
 * Holds a reference to the {@link SymbolService} that created it.
 */
export class SymbolQuery {
	path: readonly string[]
	#category: string
	get category(): string {
		return this.#category
	}
	#scope: SymbolQueryScope
	#hasTriggeredIf = false
	readonly #doc: TextDocument | string
	readonly #currentContributor: string | undefined

	constructor(
		readonly service: SymbolService,
		scope: SymbolQueryScope,
		doc: TextDocument | string,
		category: string,
		path: readonly string[],
		contributor: string | undefined,
	) {
		this.#scope = scope
		this.#category = category
		this.path = path
		this.#doc = doc
		this.#currentContributor = contributor
	}

	get #uri(): string {
		return SymbolUtil.toUri(this.#doc)
	}

	// Looks up the symbol visible to the current document on every access.
	get symbol(): Symbol | undefined {
		const raw = SymbolResolver.lookup(this.service, this.#scope, this.category, this.path)
		return raw && this.service.isVisible(raw, this.#uri) ? raw : undefined
	}
	heyGimmeDaSymbol() {
		return this.symbol
	}

	get symbolView(): SymbolView | undefined {
		const raw = SymbolResolver.lookup(this.service, this.#scope, this.category, this.path)
		return this.service.viewFromContext(raw, this.#uri)
	}

	get visibleMembers(): SymbolMap {
		return SymbolResolver.visibleMembers(
			this.service,
			this.#scope,
			this.#uri,
			this.category,
			this.path,
		)
	}

	/**
	 * @returns the data of the target symbol from the query's context.
	 * Returns `undefined` if the symbol does not exist or the data does not match the predicate.
	 */
	getData<T>(predicate: (this: void, value: unknown) => value is T): T | undefined {
		const data = this.symbolView?.data
		return predicate(data) ? data : undefined
	}

	with(fn: QueryMemberCallback): this {
		fn(this)
		return this
	}

	if(
		predicate: (this: void, symbol: SymbolView | undefined) => symbol is undefined,
		fn: QueryCallback<undefined>,
	): this
	if(
		predicate: (this: void, symbol: SymbolView | undefined) => symbol is SymbolView,
		fn: QueryCallback<SymbolView>,
	): this
	if(predicate: QueryCallback, fn: QueryCallback): this
	if(predicate: QueryCallback, fn: QueryCallback<any>): this {
		const view = this.symbolView
		if (predicate.call(this, view, this)) {
			fn.call(this, view, this)
			this.#hasTriggeredIf = true
		}
		return this
	}

	/**
	 * Calls `fn` if the queried symbol does not exist.
	 */
	ifUnknown(fn: QueryCallback<undefined>): this {
		return this.if((s) => s === undefined, fn as QueryCallback)
	}

	/**
	 * Calls `fn` if the queried symbol exists (i.e. has any of declarations/definitions/implementations/references/typeDefinitions).
	 */
	ifKnown(fn: QueryCallback<SymbolView>): this {
		return this.if((s) => s !== undefined, fn as QueryCallback)
	}

	/**
	 * Calls `fn` if the queried symbol has declarations, definitions, or implementations.
	 */
	ifDeclared(fn: QueryCallback<SymbolView>): this {
		return this.if((s): s is SymbolView => SymbolUtil.isDeclared(s), fn)
	}

	/**
	 * Calls `fn` if the queried symbol has definitions, or both declarations and implementations.
	 */
	ifDefined(fn: QueryCallback<SymbolView>): this {
		return this.if(SymbolUtil.isDefined, fn)
	}

	/**
	 * Calls `fn` if the queried symbol has implementations or definitions.
	 */
	ifImplemented(fn: QueryCallback<SymbolView>): this {
		return this.if(SymbolUtil.isImplemented, fn)
	}

	/**
	 * Calls `fn` if the queried symbol has references.
	 */
	ifReferenced(fn: QueryCallback<SymbolView>): this {
		return this.if(SymbolUtil.isReferenced, fn)
	}

	/**
	 * Calls `fn` if the queried symbol has type definitions.
	 */
	ifTypeDefined(fn: QueryCallback<SymbolView>): this {
		return this.if(SymbolUtil.isTypeDefined, fn)
	}

	/**
	 * Calls `fn` if none of the former `if` conditions are met.
	 */
	else(fn: QueryCallback): this {
		if (!this.#hasTriggeredIf) {
			fn.call(this, this.symbolView, this)
		}
		return this
	}

	/**
	 * Enters the target symbol if none of the former `if` conditions are met.
	 */
	elseEnter(symbol: SymbolAddition): this {
		return this.else(() => this.enter(symbol))
	}

	/**
	 * Resolves the queried symbol if it is an alias and if none of the former `if` conditions are met.
	 *
	 * @throws If the current symbol points to an non-existent symbol.
	 */
	elseResolveAlias(): this {
		return this.else(() => this.resolveAlias())
	}

	/**
	 * Enters the target symbol.
	 *
	 * @throws If the parent of this symbol doesn't exist either.
	 */
	@delayModeSupport
	enter(addition: SymbolAddition): this {
		const target = SymbolResolver.target(this.service, this.#scope, this.category, this.path)
		if (
			target.kind === 'local' && addition.data && (addition.data.scope !== undefined
				|| addition.data.source !== undefined || addition.data.overrideLevel !== undefined)
		) {
			throw new Error('Local symbols do not support isotope metadata.')
		}
		this.service.enterMap(
			SymbolResolver.writeTarget(target, this.category, this.path),
			addition,
			this.#doc,
			this.#currentContributor,
		)
		return this
	}

	/**
	 * Create or amend the specified isotope of the target symbol.
	 * Creates the target symbol if it does not exist.
	 *
	 * @param identifier The isotope identifier, should be unique within the target symbol.
	 * @param addition The metadata to merge and usage to append.
	 * @returns This query.
	 * @throws If the target is local, the parent is missing, or the isotope
	 * metadata is invalid.
	 */
	@delayModeSupport
	enterIsotope(identifier: string, addition: SymbolIsotopeAddition): this {
		const target = SymbolResolver.target(this.service, this.#scope, this.category, this.path)
		if (target.kind === 'local') {
			throw new Error('Local symbols do not support isotopes.')
		}
		const write = SymbolResolver.writeTarget(target, this.category, this.path)
		let symbol = SymbolUtil.own(write.map, write.identifier)
		if (!symbol) {
			if (addition.data?.scope === undefined || addition.data.source === undefined) {
				throw new Error('Creating an isotope requires a scope and source.')
			}
			symbol = this.service.createSymbol(write, {}, this.#doc, this.#currentContributor)
		}
		Isotope.writeIsotope(
			this.service,
			symbol,
			identifier,
			addition,
			this.#doc,
			this.#currentContributor,
		)
		return this
	}

	/**
	 * Amends the queried symbol if the queried symbol exists
	 * (i.e. has any of declarations/definitions/implementations/references/typeDefinitions) and is visible at the current scope.
	 *
	 * This is equivalent to calling
	 * ```typescript
	 * query.ifKnown(function () {
	 * 	this.enter(symbol)
	 * })
	 * ```
	 *
	 * Therefore, if the symbol is successfully amended, `elseX` methods afterwards will **not** be executed.
	 */
	amend(symbol: SymbolAddition): this {
		return this.ifKnown(() => this.enter(symbol))
	}

	/**
	 * Resolves this symbol if it exists and is an alias.
	 *
	 * @throws If the current symbol points to an non-existent symbol. The state of this object will not be changed
	 * after the error is thrown.
	 */
	resolveAlias(): this {
		const symbol = this.symbol
		if (symbol?.relations?.aliasOf) {
			const result = this.service.resolveAlias(symbol)
			if (!result) {
				throw new Error('Cannot resolve alias.')
			}
			this.#scope = { kind: 'global', table: this.service.storage.global }
			this.path = result.path
			this.#category = result.category
		}
		return this
	}

	/**
	 * Creates a query for a member of the current symbol and passes it to the callback.
	 * The member query inherits the current document context unless another document is provided.
	 * The member does not need to exist.
	 *
	 * @param identifier The member's identifier.
	 * @param fn The callback that receives the member query.
	 * @returns The current query.
	 * @throws If the current path is non-empty and the parent symbol does not exist or is not visible.
	 */
	member(identifier: string, fn: QueryMemberCallback): this
	member(doc: TextDocument | string, identifier: string, fn: QueryMemberCallback): this
	member(): this {
		let doc: TextDocument | string
		let identifier: string
		let fn: QueryMemberCallback
		if (arguments.length === 2) {
			doc = this.#doc
			identifier = arguments[0]
			fn = arguments[1]
		} else {
			doc = arguments[0]
			identifier = arguments[1]
			fn = arguments[2]
		}
		if (this.path.length && this.symbol === undefined) {
			throw new Error(
				`Tried to query member symbol “${identifier}” from an undefined symbol (path “${
					this.path.join('.')
				}”)`,
			)
		}
		const memberDoc = doc === this.#uri ? this.#doc : doc
		fn(
			new SymbolQuery(
				this.service,
				this.#scope,
				memberDoc,
				this.category,
				[...this.path, identifier],
				this.#currentContributor,
			),
		)
		return this
	}

	/**
	 * Do something with this query on each value in a given iterable. The query itself will be included
	 * in the callback function as the second parameter.
	 */
	onEach<T>(values: Iterable<T>, fn: (this: this, value: T, query: this) => unknown): this {
		for (const value of values) {
			fn.call(this, value, this)
		}
		return this
	}

	/** Do something with each visible member of the current symbol. */
	forEachVisibleMember(fn: (this: void, identifier: string, query: SymbolQuery) => unknown): this {
		return this.onEach(
			Object.keys(this.visibleMembers),
			identifier => this.member(identifier, query => fn(identifier, query)),
		)
	}

	get representation() {
		return `${this.category}.${this.path.join('/')}`
	}
}

function delayModeSupport<This extends { readonly service: SymbolService }, Args extends unknown[]>(
	_target: { readonly service: SymbolService },
	_name: string,
	descriptor: TypedPropertyDescriptor<(this: This, ...args: Args) => This>,
): void {
	const method = descriptor.value!
	descriptor.value = function(...args: Args): This {
		this.service.runOrDefer(() => method.apply(this, args))
		return this
	}
}
