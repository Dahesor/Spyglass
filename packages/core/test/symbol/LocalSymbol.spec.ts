import { describe, it } from 'node:test'
import { TextDocument } from 'vscode-languageserver-textdocument'
import {
	LocalSymbol,
	Range,
	StateProxy,
	SymbolIsotopeProvider,
	SymbolIsotopeScope,
	SymbolService,
	SymbolStorage,
	SymbolUtil,
} from '../../lib/index.js'
import type { AstNode, LookupResult } from '../../lib/index.js'

function setup() {
	const service = new SymbolService(new SymbolStorage({}))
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
	it('shadows the complete member tree for lookup, completion and writes', t => {
		const { util, doc, child, block } = setup()
		const ctx = { doc, node: child }
		const definition = { usage: { type: 'definition' } } as const
		util.query(doc, 'test', 'A').enter(definition)
		util.query(doc, 'test', 'A', 'x').enter(definition)
		LocalSymbol.queryInsideScope(util, ctx, 0, 'test', 'A').enter(definition)
		const parent = util.query(ctx, 'test', 'A')
		const childQuery = util.query(ctx, 'test', 'A', 'x')
		t.assert.equal(childQuery.symbol, undefined)
		parent.member('x', member => t.assert.equal(member.symbol, undefined))
		t.assert.deepEqual(Object.keys(parent.visibleMembers), [])
		t.assert.deepEqual(Object.keys(util.getScopedSymbols('test', ctx, ['A'])), [])
		childQuery.enter({ data: { desc: 'local member' }, ...definition })
		t.assert.equal(childQuery.symbol, block.locals!['test']!['A'].members?.['x'])
		t.assert.equal(childQuery.symbol?.isLocal, true)
		parent.member('x', member => t.assert.equal(member.symbolView?.desc, 'local member'))
		t.assert.deepEqual(Object.keys(util.getScopedSymbols('test', ctx, ['A'])), ['x'])
		t.assert.equal(util.query(doc, 'test', 'A', 'x').symbolView?.desc, undefined)
	})

	it('creates a missing member under a purely local parent', t => {
		const { util, doc, child } = setup()
		const ctx = { doc, node: child }
		LocalSymbol.queryInsideScope(util, ctx, 1, 'test', 'B').enter({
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
		LocalSymbol.queryInsideScope(delayed, ctx, 0, 'test', 'Q').enter({
			usage: { type: 'definition' },
		})
		query.enter({ usage: { type: 'reference' } })
		delayed.query(doc, 'test', 'Q').enter({ usage: { type: 'definition' } })
		t.assert.equal(query.symbol, undefined)
		delayed.applyDelayedEdits()
		t.assert.equal(query.symbolView?.reference?.length, 1)
		t.assert.equal(query.symbol?.isLocal, true)
		t.assert.equal(util.query(doc, 'test', 'Q').symbolView?.reference, undefined)
	})

	it('keeps local metadata when a partial clear leaves only references', t => {
		const { util, doc, child, file } = setup()
		const ctx = { doc, node: child }
		LocalSymbol.queryInsideScope(util, ctx, 0, 'test', 'D').enter({
			data: { desc: 'local', data: 'value', deprecated: true },
			usage: { type: 'definition' },
		})
		const query = util.query(ctx, 'test', 'D')
		query.enter({ usage: { type: 'reference' } })
		LocalSymbol.clear(util, file, { predicate: ({ type }) => type === 'definition' })
		t.assert.equal(SymbolUtil.isDeclared(query.symbolView), false)
		t.assert.equal(query.symbolView?.desc, 'local')
		t.assert.equal(query.symbolView?.deprecated, true)
		t.assert.equal(query.symbolView?.data, 'value')
		t.assert.equal(query.symbolView?.reference?.length, 1)
		LocalSymbol.clear(util, file, { uri: doc.uri })
		t.assert.equal(query.symbol, undefined)
	})

	it('keeps a restricted view meaningful through copying and proxying', t => {
		const { util, doc } = setup()
		const query = util.query(doc, 'test', 'private').enterIsotope('private', {
			data: {
				scope: SymbolIsotopeScope.Private,
				source: SymbolIsotopeProvider.Regular,
				visibleWithin: [{ glob: doc.uri }],
			},
			usage: { type: 'definition' },
		})
		const view = query.symbolView!
		t.assert.equal(view.symbol, query.symbol)
		t.assert.equal(SymbolUtil.isDefined({ ...view }), true)
		t.assert.equal(SymbolUtil.isDefined(StateProxy.create(view)), true)
		query.member('x', q => q.enter({ usage: { type: 'definition' } }))
		t.assert.equal(util.query('file:///outside', 'test', 'private', 'x').symbol, undefined)
		t.assert.equal(
			util.viewFromContext(query.symbol!.members!['x'], 'file:///outside'),
			undefined,
		)
	})

	it('rejects the former local isotope scope even for untyped callers', t => {
		const { util, doc } = setup()
		t.assert.throws(() =>
			util.query(doc, 'test', 'bad').enterIsotope('local', {
				// @ts-expect-error Local is no longer an isotope scope.
				data: { source: SymbolIsotopeProvider.Regular, scope: -1 },
			}), /Invalid isotope scope/)
		t.assert.equal(util.lookup('test', ['bad']).symbol, undefined)
	})

	it('uses the explicit target kind for empty tables without registration', t => {
		const { util, doc } = setup()
		const local = util.queryInTable({ kind: 'local', table: {} }, doc, 'test', 'x')
		const global = util.queryInTable({ kind: 'global', table: {} }, doc, 'test', 'x')
		local.enter({ usage: { type: 'definition' } })
		global.enter({ usage: { type: 'definition' } })
		t.assert.equal(LocalSymbol.is(local.symbol), true)
		t.assert.equal(LocalSymbol.is(global.symbol), false)
		t.assert.equal(local.symbolView?.definition?.length, 1)
		t.assert.equal(global.symbolView?.definition?.length, 1)
	})

	it('keeps same-named global, file and block symbols independent', t => {
		const { util: service, doc, file, block, child } = setup()
		service.query(doc, 'test', 'name').enter({
			data: { desc: 'global' },
			usage: { type: 'definition' },
		})
		LocalSymbol.queryInsideScope(service, { doc, node: child }, 1, 'test', 'name')
			.enter({ data: { desc: 'file' }, usage: { type: 'definition' } })
		LocalSymbol.queryInsideScope(service, { doc, node: child }, 0, 'test', 'name')
			.enter({ data: { desc: 'block' }, usage: { type: 'definition' } })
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
		service.query(doc, 'test', 'global').enter({ usage: { type: 'definition' } })
		LocalSymbol.queryInsideScope(service, { doc, node: child }, 1, 'test', 'local')
			.enter({ usage: { type: 'definition' } })
		t.assert.equal(
			service.query({ doc, node: child }, 'test', 'global').heyGimmeDaSymbol(),
			service.storage.global['test']!['global'],
		)
		t.assert.equal(service.lookup('test', ['local']).symbol, undefined)
		t.assert.equal(
			service.query({ doc, node: setup().child }, 'test', 'local').symbolView,
			undefined,
		)
	})
	it('clears local contributions separately from global contributions', t => {
		const { util: service, doc, file, child } = setup()
		service.query(doc, 'test', 'name').enter({ usage: { type: 'definition' } })
		LocalSymbol.queryInsideScope(service, { doc, node: child }, 1, 'test', 'name')
			.enter({ usage: { type: 'definition' } })
		service.clear({ uri: doc.uri })
		t.assert.equal(service.lookup('test', ['name']).symbol, undefined)
		t.assert.notEqual(lookup(child, 'test', ['name'])?.symbol, undefined)
		service.query(doc, 'test', 'name').enter({ usage: { type: 'definition' } })
		LocalSymbol.clear(service, file, { uri: doc.uri })
		t.assert.equal(lookup(child, 'test', ['name']), undefined)
		t.assert.notEqual(service.lookup('test', ['name']).symbol, undefined)
		service.clear({ uri: doc.uri })
		t.assert.equal(service.lookup('test', ['name']).symbol, undefined)
	})
	it('keeps delayed local and member writes in the selected local table', t => {
		const { util, doc, file, child } = setup()
		const delayed = util.cloneDelayed()
		LocalSymbol.queryInsideScope(delayed, { doc, node: child }, 1, 'mcdoc', 'Type')
			.enter({
				data: { desc: 'local type' },
				usage: { type: 'definition' },
			})
		t.assert.equal(file.locals!.mcdoc?.['Type'], undefined)
		delayed.applyDelayedEdits()
		util.query({ doc, node: child }, 'mcdoc', 'Type').member(
			'member',
			query =>
				query.enter({
					data: { desc: 'local member' },
					usage: { type: 'definition' },
				}),
		)
		t.assert.notEqual(file.locals!.mcdoc!['Type'].members?.['member'], undefined)
		const symbol = file.locals!.mcdoc!['Type']
		t.assert.equal(LocalSymbol.is(symbol), true)
		if (!LocalSymbol.is(symbol)) {
			throw new Error('Expected local symbol')
		}
		t.assert.equal(symbol.desc, 'local type')
		t.assert.equal(symbol.definition?.length, 1)
		t.assert.equal(util.storage.global.mcdoc, undefined)
	})
	it('rejects isotope writes to a local table', t => {
		const { util, doc, file, child } = setup()
		t.assert.throws(() =>
			LocalSymbol.queryInsideScope(util, { doc, node: child }, 1, 'test', 'name')
				.enterIsotope('regular', { data: { scope: SymbolIsotopeScope.Public, source: 3 } })
		)
		t.assert.equal(file.locals!['test']?.['name'], undefined)
	})
	it('delays local clearing without losing queued cleanup', t => {
		const { util, doc, file, child } = setup()
		LocalSymbol.queryInsideScope(util, { doc, node: child }, 1, 'test', 'name')
			.enter({ usage: { type: 'definition' } })
		const delayed = util.cloneDelayed()
		LocalSymbol.clear(delayed, file, { uri: doc.uri })
		t.assert.notEqual(lookup(child, 'test', ['name']), undefined)
		delayed.applyDelayedEdits()
		t.assert.equal(lookup(child, 'test', ['name']), undefined)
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
): LookupResult | undefined {
	for (const table of LocalSymbol.getLocalsToRoot(node)) {
		const result = SymbolUtil.lookupInTable(table, category, path)
		if (result.symbol) {
			return result
		}
	}
	return undefined
}
