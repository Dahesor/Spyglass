import { describe, it, type TestContext } from 'node:test'
import { TextDocument } from 'vscode-languageserver-textdocument'
import {
	LocalSymbol,
	Range,
	StateProxy,
	SymbolService,
	SymbolSourceType,
	SymbolStorage,
	SymbolUtil,
	SymbolVisibility,
} from '../../lib/index.js'
import type { AstNode, SymbolLookupResult } from '../../lib/index.js'
import { lookupSymbolInTable } from '../../lib/symbol/Symbol.js'
import { typing } from '../utils.ts'

function setup() {
	const service = new SymbolService(new SymbolStorage())
	const doc = TextDocument.create('file:///test.mcfunction', 'mcfunction', 0, '')
	const file: AstNode = { type: 'file', range: Range.create(0), locals: LocalSymbol.createTable() }
	const block: AstNode = {
		type: 'block',
		range: Range.create(0),
		parent: file,
		locals: LocalSymbol.createTable(),
	}
	const child: AstNode = { type: 'symbol', range: Range.create(0), parent: block }
	file.children = [block]
	block.children = [child]
	return { util: service, doc, file, block, child }
}

describe('LocalSymbol', () => {
	typing('exposes read-only local symbols through queries and AST tables', () => {
		const { util, doc, child, file } = setup()
		const symbol = util.queryLocal({ doc, node: child }, 1, 'test', 'item').symbol
		if (LocalSymbol.is(symbol)) {
			// @ts-expect-error The identifier is part of the table key.
			symbol.identifier = 'other'
			// @ts-expect-error Metadata is read-only through the query.
			symbol.contributions[0].desc = 'other'
			// @ts-expect-error Usage lists are read-only.
			symbol.usages.reference?.pop()
			// @ts-expect-error Parent links must not expose mutable maps.
			delete symbol.parentMap['item']
		}
		// @ts-expect-error AST tables expose read-only maps.
		delete file.locals!['test']!['item']
	})

	it('accepts a subcategory from a reference and keeps it when omitted', t => {
		const { util, doc, child } = setup()
		const query = util.queryLocal({ doc, node: child }, 0, 'test', 'item')
		query.enter({ subcategory: 'kind', usage: { type: 'reference' } })
		query.enter({ subcategory: undefined, usage: { type: 'definition' } })
		t.assert.equal(query.symbol?.subcategory, 'kind')
		t.assert.equal(query.symbolView?.subcategory, 'kind')
	})

	it('shadows the complete member tree for lookup, completion and writes', t => {
		const { util, doc, child, block } = setup()
		const ctx = { doc, node: child }
		const definition = { usage: { type: 'definition' } } as const
		util.query(doc, 'test', 'A').enter({ contribution: {}, ...definition })
		util.query(doc, 'test', 'A', 'x').enter({ contribution: {}, ...definition })
		util.queryLocal(ctx, 0, 'test', 'A').enter(definition)
		const parent = util.query(ctx, 'test', 'A')
		const childQuery = util.query(ctx, 'test', 'A', 'x')
		t.assert.equal(childQuery.symbol, undefined)
		parent.member('x', member => t.assert.equal(member.symbol, undefined))
		t.assert.deepEqual(Object.keys(parent.visibleMembers), [])
		t.assert.deepEqual(Object.keys(util.getScopedSymbols('test', ctx, ['A'])), [])
		childQuery.enter({ contribution: { desc: 'local member' }, ...definition })
		t.assert.equal(childQuery.symbol, block.locals!['test']!['A'].members?.['x'])
		t.assert.equal(childQuery.symbol?.isLocal, true)
		parent.member('x', member => t.assert.equal(member.symbolView?.desc, 'local member'))
		t.assert.deepEqual(Object.keys(util.getScopedSymbols('test', ctx, ['A'])), ['x'])
		t.assert.equal(util.query(doc, 'test', 'A', 'x').symbolView?.desc, undefined)
	})

	it('creates a missing member under a purely local parent', t => {
		const { util, doc, child } = setup()
		const ctx = { doc, node: child }
		util.queryLocal(ctx, 1, 'test', 'B').enter({
			usage: { type: 'definition' },
		})
		const member = util.query(ctx, 'test', 'B', 'z')
		member.enter({ usage: { type: 'definition' } })
		t.assert.equal(member.symbol?.isLocal, true)
		t.assert.equal(util.storage.global['test'], undefined)
	})

	it('resolves delayed lexical references in commit order and keeps explicit writes pinned', t => {
		const { util, doc, child } = setup()
		const ctx = { doc, node: child }
		const delayed = util.cloneDelayed()
		const query = delayed.query(ctx, 'test', 'Q')
		delayed.queryLocal(ctx, 0, 'test', 'Q').enter({
			usage: { type: 'definition' },
		})
		query.enter({ usage: { type: 'reference' } })
		delayed.query(doc, 'test', 'Q').enter({ contribution: {}, usage: { type: 'definition' } })
		t.assert.equal(query.symbol, undefined)
		delayed.applyDelayedEdits()
		t.assert.equal(query.symbolView?.reference?.length, 1)
		t.assert.equal(query.symbol?.isLocal, true)
		t.assert.equal(util.query(doc, 'test', 'Q').symbolView?.reference, undefined)
	})

	it('applies shared metadata locally when delayed lexical writes are shadowed', t => {
		const { util, doc, child } = setup()
		const ctx = { doc, node: child }
		const delayed = util.cloneDelayed()
		const query = delayed.query(ctx, 'test', 'name')
		delayed.queryLocal(ctx, 0, 'test', 'name').enter({})
		query.enter({
			subcategory: 'kind',
			contribution: { desc: 'local' },
			usage: { type: 'definition' },
		})
		delayed.applyDelayedEdits()
		t.assert.equal(query.symbolView?.desc, 'local')
		t.assert.equal(query.symbolView?.subcategory, 'kind')
		t.assert.equal(query.symbolView?.definition?.length, 1)
		t.assert.equal(util.storage.global['test'], undefined)
	})

	it('keeps local metadata when a partial clear leaves only references', t => {
		const { util, doc, child, file } = setup()
		const ctx = { doc, node: child }
		util.queryLocal(ctx, 0, 'test', 'D').enter({
			contribution: { desc: 'local', data: 'value', deprecated: true },
			usage: { type: 'definition' },
		})
		const query = util.query(ctx, 'test', 'D')
		query.enter({ usage: { type: 'reference' } })
		util.clearLocal(file, { predicate: ({ type }) => type === 'definition' })
		t.assert.equal(SymbolUtil.isDeclared(query.symbolView), false)
		t.assert.equal(query.symbolView?.desc, 'local')
		t.assert.equal(query.symbolView?.deprecated, true)
		t.assert.equal(query.symbolView?.data, 'value')
		t.assert.equal(query.symbolView?.reference?.length, 1)
		util.clearLocal(file, { uri: doc.uri })
		t.assert.equal(query.symbol, undefined)
	})

	it('clears only the nodes whose local usages were removed from the document', t => {
		const { util, doc, file, block, child } = setup()
		const global = util.query(doc, 'test', 'D').enter({ contribution: {} })
		const proxy = StateProxy.create(child)
		util.contributeAs('binder', () => {
			util.queryLocal({ doc, node: block }, 0, 'test', 'D')
				.enter({ usage: { type: 'definition', node: block } })
		})
		util.contributeAs('checker', () => {
			util.query({ doc, node: proxy }, 'test', 'D').enter({ usage: { node: proxy } })
		})
		const local = block.symbol
		t.assert.equal(local?.isLocal, true)
		t.assert.equal(child.symbol, local)
		util.clearDocument(file, { uri: doc.uri, contributor: 'checker' })
		t.assert.equal(child.symbol, undefined)
		t.assert.equal(block.symbol, local)
		util.clearDocument(file, { uri: doc.uri, contributor: 'binder' })
		t.assert.equal(block.symbol, undefined)
		t.assert.equal(util.query({ doc, node: child }, 'test', 'D').symbol, global.symbol)
	})

	it('preserves a newer binding to the same symbol until its own usage is removed', t => {
		const { util, doc, file, child } = setup()
		const query = util.query(doc, 'test', 'D')
		query.enter({ usage: { type: 'definition', node: child } })
		query.enter({ usage: { type: 'reference', node: child } })
		const symbol = query.symbol!
		util.clearDocument(file, { uri: doc.uri, predicate: ({ type }) => type === 'definition' })
		t.assert.equal(child.symbol, symbol)
		const delayed = util.cloneDelayed()
		delayed.clearDocument(file, { uri: doc.uri })
		t.assert.equal(child.symbol, symbol)
		delayed.applyDelayedEdits()
		t.assert.equal(child.symbol, undefined)
	})

	it('restores the owning usage when a provisional binding is undone', t => {
		const { util, doc, file, child } = setup()
		const query = util.query(doc, 'test', 'D')
		query.enter({ usage: { type: 'definition', node: child } })
		const proxy = StateProxy.create(child)
		query.enter({ usage: { type: 'reference', node: proxy } })
		StateProxy.undoChanges(proxy)
		const symbol = query.symbol!
		util.clearDocument(file, { uri: doc.uri, predicate: ({ type }) => type === 'reference' })
		t.assert.equal(child.symbol, symbol)
		util.clearDocument(file, { uri: doc.uri, predicate: ({ type }) => type === 'definition' })
		t.assert.equal(child.symbol, undefined)
	})

	it('only releases bindings in the AST passed to clearDocument', t => {
		const { util, doc, file, child } = setup()
		const other = setup().child
		const query = util.query(doc, 'test', 'D')
		query.enter({ usage: { node: child } }).enter({ usage: { node: other } })
		const symbol = query.symbol!
		util.clearDocument(file, { uri: doc.uri })
		t.assert.equal(child.symbol, undefined)
		t.assert.equal(other.symbol, symbol)
	})

	it('keeps a restricted view meaningful through copying and proxying', t => {
		const { util, doc } = setup()
		const query = util.query(doc, 'test', 'private').enter({
			contribution: {
				identifier: 'private',
				access: [{ visibility: SymbolVisibility.Private, visibleWithin: [{ glob: doc.uri }] }],
				sourceType: SymbolSourceType.Regular,
			},
			usage: { type: 'definition' },
		})
		const view = query.symbolView!
		t.assert.equal(view.symbol, query.symbol)
		t.assert.equal(SymbolUtil.isDefined({ ...view }), true)
		t.assert.equal(SymbolUtil.isDefined(StateProxy.create(view)), true)
		query.member('x', q => q.enter({ contribution: {}, usage: { type: 'definition' } }))
		t.assert.equal(util.query('file:///outside', 'test', 'private', 'x').symbol, undefined)
		t.assert.equal(
			util.viewFromContext(query.symbol!.members!['x'], 'file:///outside'),
			undefined,
		)
	})

	it('merges local and global names without inheriting prototype properties', (t: TestContext) => {
		const { util, doc, child, file } = setup()
		const usage = { type: 'definition' } as const
		const global = util.query(doc, 'constructor', 'toString').enter({ contribution: {}, usage })
		const local = util.queryInTable(
			{ kind: 'local', table: file.locals! },
			doc,
			'constructor',
			'__proto__',
		)
		local.enter({ usage }).member('valueOf', member => member.enter({ usage }))
		const visible = util.query({ doc, node: child }, 'constructor').visibleMembers
		t.assert.ok(!Object.getPrototypeOf(file.locals!))
		t.assert.ok(!Object.getPrototypeOf(file.locals!['constructor']!))
		t.assert.ok(!Object.getPrototypeOf(local.symbol!.members!))
		t.assert.ok(!Object.getPrototypeOf(visible))
		t.assert.equal(visible['__proto__'], local.symbol)
		t.assert.equal(visible['toString'], global.symbol)
		t.assert.equal(visible['valueOf'], undefined)
		t.assert.equal(util.query(doc, 'constructor', '__proto__').symbol, undefined)
	})

	it('distinguishes an empty local table from the service’s global table', t => {
		const { util, doc } = setup()
		const local = util.queryInTable(
			{ kind: 'local', table: LocalSymbol.createTable() },
			doc,
			'test',
			'x',
		)
		const global = util.queryInTable({ kind: 'global' }, doc, 'test', 'x')
		local.enter({ usage: { type: 'definition' } })
		global.enter({ contribution: {}, usage: { type: 'definition' } })
		t.assert.equal(LocalSymbol.is(local.symbol), true)
		t.assert.equal(LocalSymbol.is(global.symbol), false)
		t.assert.equal(global.symbol, util.storage.lookup('test', ['x']).symbol)
		t.assert.equal(local.symbolView?.definition?.length, 1)
		t.assert.equal(global.symbolView?.definition?.length, 1)
	})

	it('keeps same-named global, file and block symbols independent', t => {
		const { util: service, doc, file, block, child } = setup()
		service.query(doc, 'test', 'name').enter({
			contribution: { desc: 'global' },
			usage: { type: 'definition' },
		})
		service.queryLocal({ doc, node: child }, 1, 'test', 'name')
			.enter({ contribution: { desc: 'file' }, usage: { type: 'definition' } })
		service.queryLocal({ doc, node: child }, 0, 'test', 'name')
			.enter({ contribution: { desc: 'block' }, usage: { type: 'definition' } })
		t.assert.equal(service.query(doc, 'test', 'name').symbolView?.desc, 'global')
		t.assert.equal(
			service.query({ doc, node: file }, 'test', 'name').symbolView?.desc,
			'file',
		)
		t.assert.equal(
			service.query({ doc, node: child }, 'test', 'name').symbolView?.desc,
			'block',
		)
		t.assert.notEqual(file.locals!['test']!['name'], block.locals!['test']!['name'])
		t.assert.equal(
			service.getScopedSymbols('test', { doc, node: child })['name'],
			block.locals!['test']!['name'],
		)
	})
	it('falls back to global lookup and does not expose locals from another file', t => {
		const { util: service, doc, child } = setup()
		service.query(doc, 'test', 'global').enter({
			contribution: {},
			usage: { type: 'definition' },
		})
		service.queryLocal({ doc, node: child }, 1, 'test', 'local')
			.enter({ usage: { type: 'definition' } })
		t.assert.equal(
			service.query({ doc, node: child }, 'test', 'global').heyGimmeDaSymbol(),
			service.storage.global['test']!['global'],
		)
		t.assert.equal(service.storage.lookup('test', ['local']).symbol, undefined)
		t.assert.equal(
			service.query({ doc, node: setup().child }, 'test', 'local').symbolView,
			undefined,
		)
	})
	it('clears local contributions separately from global contributions', t => {
		const { util: service, doc, file, child } = setup()
		service.query(doc, 'test', 'name').enter({ contribution: {}, usage: { type: 'definition' } })
		service.queryLocal({ doc, node: child }, 1, 'test', 'name')
			.enter({ usage: { type: 'definition' } })
		service.clear({ uri: doc.uri })
		t.assert.equal(service.storage.lookup('test', ['name']).symbol, undefined)
		t.assert.notEqual(lookup(child, 'test', ['name'])?.symbol, undefined)
		service.query(doc, 'test', 'name').enter({ contribution: {}, usage: { type: 'definition' } })
		service.clearLocal(file, { uri: doc.uri })
		t.assert.equal(lookup(child, 'test', ['name']), undefined)
		t.assert.notEqual(service.storage.lookup('test', ['name']).symbol, undefined)
		service.clear({ uri: doc.uri })
		t.assert.equal(service.storage.lookup('test', ['name']).symbol, undefined)
	})
	it('keeps delayed local and member writes in the selected local table', t => {
		const { util, doc, file, child } = setup()
		const delayed = util.cloneDelayed()
		delayed.queryLocal({ doc, node: child }, 1, 'mcdoc', 'Type')
			.enter({
				contribution: { desc: 'local type' },
				usage: { type: 'definition' },
			})
		t.assert.equal(file.locals!.mcdoc?.['Type'], undefined)
		delayed.applyDelayedEdits()
		util.query({ doc, node: child }, 'mcdoc', 'Type').member(
			'member',
			query =>
				query.enter({
					contribution: { desc: 'local member' },
					usage: { type: 'definition' },
				}),
		)
		t.assert.notEqual(file.locals!.mcdoc!['Type'].members?.['member'], undefined)
		const symbol = file.locals!.mcdoc!['Type']
		t.assert.equal(LocalSymbol.is(symbol), true)
		if (!LocalSymbol.is(symbol)) {
			throw new Error('Expected local symbol')
		}
		t.assert.equal(symbol.contributions[0].desc, 'local type')
		t.assert.equal(symbol.usages.definition?.length, 1)
		t.assert.equal(util.storage.global.mcdoc, undefined)
	})
	it('merges local metadata into one contribution and binds its usage node', t => {
		const { util, doc, child } = setup()
		const query = util.queryLocal({ doc, node: child }, 1, 'test', 'name')
		const metadata = { desc: 'first', data: 0, deprecated: true }
		query.enter({
			contribution: metadata,
			usage: { type: 'declaration', node: child },
		}).enter({ contribution: {} })
		t.assert.equal(child.symbol, query.symbol)
		t.assert.equal(query.symbol?.isLocal, true)
		t.assert.deepEqual(query.symbol?.contributions, [metadata])
		t.assert.equal(query.symbolView?.desc, 'first')
		query.enter({ contribution: { desc: undefined, deprecated: false } })
		t.assert.equal(query.symbol?.contributions.length, 1)
		t.assert.equal(query.symbolView?.desc, undefined)
		t.assert.equal(query.symbolView?.deprecated, false)
		t.assert.equal(query.symbolView?.data, 0)
		t.assert.equal(query.symbolView?.declaration?.length, 1)
		t.assert.equal(util.storage.global['test'], undefined)
	})

	it('delays local clearing without losing queued cleanup', t => {
		const { util, doc, file, child } = setup()
		const local = util.queryLocal({ doc, node: child }, 1, 'test', 'name')
			.enter({ usage: { type: 'definition', node: child } })
		const global = util.query(doc, 'test', 'name').enter({ usage: { node: file } })
		const delayed = util.cloneDelayed()
		delayed.clearLocal(file, { uri: doc.uri })
		t.assert.notEqual(lookup(child, 'test', ['name']), undefined)
		t.assert.equal(child.symbol, local.symbol)
		delayed.applyDelayedEdits()
		t.assert.equal(lookup(child, 'test', ['name']), undefined)
		t.assert.equal(child.symbol, undefined)
		t.assert.equal(file.symbol, global.symbol)
		t.assert.equal(global.symbolView?.reference?.length, 1)
	})
	it('applies local writes and clears in order within a single batch', t => {
		const { util, doc, file, child } = setup()
		const delayed = util.cloneDelayed()
		const local = delayed.queryLocal({ doc, node: child }, 0, 'test', 'name')
		local.enter({ usage: { type: 'definition', node: child } })
		delayed.clearLocal(file, { uri: doc.uri })
		local.enter({ usage: { type: 'declaration', node: child } })
		t.assert.equal(child.symbol, undefined)
		delayed.applyDelayedEdits()
		t.assert.equal(local.symbolView?.definition, undefined)
		t.assert.equal(local.symbolView?.declaration?.length, 1)
		t.assert.equal(child.symbol, local.symbol)
	})
	it('walks local tables to the root and through child scopes', t => {
		const { file, block, child } = setup()
		t.assert.deepEqual([...LocalSymbol.getLocalsToRoot(child)], [block.locals, file.locals])
		t.assert.deepEqual([...LocalSymbol.getLocalsToLeaves(file)], [file.locals, block.locals])
	})
})

function lookup(
	node: AstNode,
	category: string,
	path: readonly string[],
): SymbolLookupResult | undefined {
	for (const table of LocalSymbol.getLocalsToRoot(node)) {
		const result = lookupSymbolInTable(table, category, path)
		if (result.symbol) {
			return result
		}
	}
	return undefined
}
