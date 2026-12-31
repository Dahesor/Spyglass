import { describe, it, type TestContext } from 'node:test'
import { TextDocument } from 'vscode-languageserver-textdocument'
import {
	BinderContext,
	LocalSymbol,
	SymbolService,
	SymbolSourceType,
	SymbolStorage,
	SymbolTable,
	SymbolVisibility,
} from '../../lib/index.js'
import { mockProjectData } from '../utils.ts'

const doc = TextDocument.create('file:///test.mcfunction', 'mcfunction', 0, '')

describe('SymbolStorage ownership', () => {
	it('rejects plain objects as live tables', (t: TestContext) => {
		// @ts-expect-error A plain object inherits names from Object.prototype.
		t.assert.throws(() => new SymbolStorage({}), TypeError)
		const service = new SymbolService(new SymbolStorage())
		t.assert.throws(() => {
			// @ts-expect-error Local tables also require a null prototype.
			service.queryInTable({ kind: 'local', table: {} }, doc, 'test', 'x')
		}, TypeError)
		t.assert.ok(!Object.getPrototypeOf(SymbolTable.create()))
	})

	it('preserves null prototypes across cache, view and dependency boundaries', (t: TestContext) => {
		const storage = new SymbolStorage()
		const usage = { type: 'definition' } as const
		const parent: string = 'constructor'
		const child: string = 'toString'
		storage.enter('__proto__', [parent], { contribution: {}, usage }, doc)
		storage.enter('__proto__', [parent, child], { contribution: {}, usage }, doc)
		const exported = storage.exportDependency('dep')
		const consumer = new SymbolStorage()
		consumer.importDependency(exported)
		for (
			const table of [
				storage.global,
				SymbolTable.deserialize(SymbolTable.serialize(storage.global)),
				storage.createView(doc.uri).global,
				SymbolTable.link(exported.symbols),
				consumer.global,
			]
		) {
			const map = table['__proto__']!
			const members = map[parent].members!
			t.assert.ok(!Object.getPrototypeOf(table))
			t.assert.ok(!Object.getPrototypeOf(map))
			t.assert.ok(!Object.getPrototypeOf(members))
			t.assert.equal(members[child].identifier, child)
			t.assert.equal(members['valueOf'], undefined)
		}
	})

	it('shares delayed global writes and indexes between services using the same storage', t => {
		const owner = new SymbolStorage()
		const reader = new SymbolService(owner)
		const writer = new SymbolService(owner).cloneDelayed()
		const target = { kind: 'global' } as const
		const query = reader.query(doc, 'test', 'x')
		query.enter({
			contribution: {
				identifier: 'private',
				access: [{ visibility: SymbolVisibility.Private, visibleWithin: [{ glob: doc.uri }] }],
				desc: 'old',
			},
			usage: { type: 'declaration' },
		})
		t.assert.equal(query.symbolView?.desc, 'old')
		const other = 'file:///other.mcfunction'
		t.assert.equal(reader.query(other, 'test', 'x').symbol, undefined)
		t.assert.equal(owner.lookup('test', ['x']).symbol, query.symbol)
		writer.queryInTable(target, other, 'test', 'x').enter({
			contribution: { identifier: 'private', desc: 'new', origin: { uri: other } },
			usage: { type: 'implementation' },
		})
		t.assert.equal(query.symbolView?.desc, 'old')
		writer.applyDelayedEdits()
		t.assert.equal(query.symbolView?.desc, 'new')
		t.assert.equal(query.symbolView?.implementation?.length, 1)
		t.assert.equal(owner.getPaths(other).size, 1)
		const unrelated = new SymbolStorage()
		t.assert.equal(unrelated.getPaths(other).size, 0)
		t.assert.throws(() => unrelated.removeLocations(owner.global['test']!['x'], () => true))
		owner.clear({ uri: other })
		t.assert.equal(query.symbolView, undefined)
		t.assert.equal(owner.getPaths(other).size, 0)
		t.assert.equal(owner.getPaths(doc.uri).size, 1)
	})

	it('keeps paths, contribution origins and aliases independent of caller-owned inputs', t => {
		const storage = new SymbolStorage()
		const service = new SymbolService(storage)
		const path = ['x']
		const origin = { uri: doc.uri }
		const aliasOf = { category: 'test', path: ['target'] }
		service.query(doc, 'test', 'target').enter({
			contribution: {},
			usage: { type: 'definition' },
		})
		const symbol = storage.enter('test', path, {
			contribution: { origin, relations: { aliasOf } },
			usage: { type: 'definition' },
		}, doc)
		path[0] = 'changed'
		origin.uri = 'file:///changed'
		aliasOf.path[0] = 'changed'
		t.assert.deepEqual(symbol.path, ['x'])
		t.assert.equal(service.resolveAlias(symbol, doc.uri)?.identifier, 'target')
		storage.clear({ uri: doc.uri })
		t.assert.equal(service.storage.lookup('test', ['x']).symbol, undefined)
	})

	it('clears interleaved file usages across types and contributors in order', t => {
		const storage = new SymbolStorage()
		const other = 'file:///other'
		const add = (uri: string, contributor = 'binder') =>
			storage.enter('test', ['x'], { usage: { type: 'reference' } }, uri, contributor)
		const symbol = add(other)
		add(doc.uri)
		add(doc.uri, 'checker')
		add(doc.uri)
		add(other, 'checker')
		storage.enter('test', ['x'], { usage: { type: 'implementation' } }, doc, 'binder')
		const [first, , checker, , last] = symbol.usages.reference!

		storage.clear({ uri: doc.uri, contributor: 'binder' })
		t.assert.equal(symbol.usages.implementation, undefined)
		t.assert.deepEqual(symbol.usages.reference, [first, checker, last])
		t.assert.equal(storage.getPaths(doc.uri, 'binder').size, 0)

		add(doc.uri)
		storage.clear({ uri: doc.uri })
		t.assert.deepEqual(symbol.usages.reference, [first, last])
		t.assert.equal(storage.getPaths(doc.uri).size, 0)
		t.assert.equal(storage.getPaths(other).size, 1)
	})

	it('preserves the symbol and its indexes if a removal predicate throws', t => {
		const storage = new SymbolStorage()
		const symbol = storage.enter('test', ['x'], {
			contribution: {},
			usage: { type: 'definition' },
		}, doc)
		storage.enter('test', ['x'], { usage: { type: 'reference' } }, 'file:///other')
		t.assert.throws(() =>
			storage.removeLocations(symbol, ({ type }) => {
				if (type === 'reference') {
					throw new Error('cancel')
				}
				return true
			}), /cancel/)
		t.assert.equal(symbol.usages.definition?.length, 1)
		t.assert.equal(storage.getPaths(doc.uri).size, 1)
		t.assert.equal(storage.getPaths('file:///other').size, 1)
	})

	it('clears a view before lookup without losing or changing symbols in the project', t => {
		const project = new SymbolService(new SymbolStorage())
		const other = 'file:///other.mcfunction'
		project.query(other, 'test', 'parent').enter({
			contribution: {},
			usage: { type: 'definition' },
		})
		project.query(doc, 'test', 'parent', 'child').enter({
			contribution: { desc: 'metadata only' },
		})
		project.query(doc, 'test', 'reference').enter({ usage: { type: 'reference' } })
		project.query(other, 'test', 'unrelated').enter({
			contribution: {},
			usage: { type: 'definition' },
		})
		const before = SymbolTable.serialize(project.storage.global)

		const view = new SymbolService(project.storage.createView(doc.uri))
		view.clear({ uri: doc.uri })
		t.assert.equal(view.query(doc, 'test', 'parent', 'child').symbol, undefined)
		t.assert.equal(view.query(doc, 'test', 'reference').symbol, undefined)
		t.assert.deepEqual(Object.keys(view.query(doc, 'test', 'parent').visibleMembers), [])
		t.assert.deepEqual(Object.keys(view.storage.global['test']!), ['parent', 'unrelated'])
		t.assert.deepEqual(view.getSymbolsInFile(other).map(s => s.identifier), ['parent'])

		const unrelated = view.query(doc, 'test', 'unrelated')
		t.assert.notEqual(unrelated.symbol, project.query(doc, 'test', 'unrelated').symbol)
		t.assert.equal(view.getSymbolsInFile(other).length, 2)
		view.query(doc, 'test', 'reference').enter({
			contribution: {},
			usage: { type: 'definition' },
		})
		t.assert.equal(view.getSymbolsInFile(doc.uri).length, 1)
		t.assert.equal(SymbolTable.serialize(project.storage.global), before)
	})

	it('treats inherited object names as ordinary category and member names', t => {
		const service = new SymbolService(new SymbolStorage())
		const query = service.query(doc, 'constructor', 'toString')
		t.assert.equal(query.symbol, undefined)
		query.enter({ contribution: {}, usage: { type: 'definition' } })
		query.member(
			'__proto__',
			child => child.enter({ contribution: {}, usage: { type: 'definition' } }),
		)
		t.assert.deepEqual(Object.keys(query.visibleMembers), ['__proto__'])
		const exported = service.storage.exportDependency('package')
		const imports = new SymbolService(new SymbolStorage())
		imports.storage.importDependency(exported)
		const restored = SymbolTable.deserialize(SymbolTable.serialize(service.storage.global))
		for (const symbols of [service, imports, new SymbolService(new SymbolStorage(restored))]) {
			const child = symbols.storage.lookup('constructor', ['toString', '__proto__']).symbol
			t.assert.equal(child?.identifier, '__proto__')
		}
		const copy = SymbolTable.copyForView(query.symbol!)
		t.assert.deepEqual(Object.keys(Object.values(copy)[0].members!), ['__proto__'])
	})

	it('terminates alias resolution when the chain revisits a symbol', t => {
		const service = new SymbolService(new SymbolStorage())
		for (const [from, to] of [['a', 'b'], ['b', 'a']]) {
			service.query(doc, 'test', from).enter({
				contribution: { relations: { aliasOf: { category: 'test', path: [to] } } },
				usage: { type: 'definition' },
			})
		}
		t.assert.equal(service.resolveAlias(service.storage.lookup('test', ['a']).symbol), undefined)
	})

	it('resolves delayed contribution writes after a parent is created', t => {
		const service = new SymbolService(new SymbolStorage())
		const branch = service.cloneDelayed()
		branch.query(doc, 'test', 'parent').enter({ contribution: {}, usage: { type: 'definition' } })
		branch.query(doc, 'test', 'parent', 'child').enter({
			contribution: {
				identifier: 'doc',
				access: [{ visibility: SymbolVisibility.Public }],
				sourceType: SymbolSourceType.Explicit,
			},
			usage: { type: 'declaration' },
		})
		branch.applyDelayedEdits()
		t.assert.equal(
			service.query(doc, 'test', 'parent', 'child').symbolView?.declaration?.length,
			1,
		)
	})

	it('preserves a local write target when resolveAlias has no alias to follow', t => {
		const service = new SymbolService(new SymbolStorage())
		const target = { kind: 'local', table: LocalSymbol.createTable() } as const
		service.queryInTable(target, doc, 'test', 'local').enter({ usage: { type: 'definition' } })
		service.queryInTable(target, doc, 'test', 'local').resolveAlias().enter({
			usage: { type: 'reference' },
		})
		t.assert.equal(
			service.queryInTable(target, doc, 'test', 'local').symbolView?.reference?.length,
			1,
		)
		t.assert.equal(service.storage.lookup('test', ['local']).symbol, undefined)
	})

	it('refreshes a resolved local alias in the global destination category', t => {
		const service = new SymbolService(new SymbolStorage())
		service.query(doc, 'target', 'value').enter({
			contribution: {},
			usage: { type: 'definition' },
		})
		const target = { kind: 'local', table: LocalSymbol.createTable() } as const
		service.queryInTable(target, doc, 'alias', 'local').enter({
			contribution: { relations: { aliasOf: { category: 'target', path: ['value'] } } },
			usage: { type: 'definition' },
		})
		const query = service.queryInTable(target, doc, 'alias', 'local').resolveAlias()
		query.enter({ usage: { type: 'reference' } })
		t.assert.equal(query.category, 'target')
		t.assert.equal(service.query(doc, 'target', 'value').symbolView?.reference?.length, 1)
		t.assert.equal(target.table['target'], undefined)
	})

	it('commits delayed members into the current parent after clearing and rebuilding it', t => {
		const service = new SymbolService(new SymbolStorage())
		service.query(doc, 'test', 'parent').enter({
			contribution: {},
			usage: { type: 'definition' },
		})
		const oldParent = service.storage.lookup('test', ['parent']).symbol!
		const branch = service.cloneDelayed()
		branch.clear({ uri: doc.uri })
		branch.query(doc, 'test', 'parent').enter({ contribution: {}, usage: { type: 'definition' } })
		branch.query(doc, 'test', 'parent', 'child').enter({
			contribution: {},
			usage: { type: 'definition' },
		})
		branch.applyDelayedEdits()
		const parent = service.storage.lookup('test', ['parent']).symbol!
		const child = service.storage.lookup('test', ['parent', 'child']).symbol
		t.assert.notEqual(parent, oldParent)
		t.assert.notEqual(child, undefined)
		t.assert.equal(child?.parentSymbol, parent)
		service.clear({ uri: doc.uri })
	})

	it('trims unused ancestors while preserving parents with live members', t => {
		const storage = new SymbolStorage()
		const service = new SymbolService(storage)
		service.query(doc, 'test', 'parent').enter({})
		service.query(doc, 'test', 'parent', 'unused').enter({})
		service.query(doc, 'test', 'parent', 'live').enter({
			contribution: {},
			usage: { type: 'definition' },
		})
		storage.trim()
		t.assert.equal(service.storage.lookup('test', ['parent', 'unused']).symbol, undefined)
		t.assert.notEqual(service.storage.lookup('test', ['parent', 'live']).symbol, undefined)
		service.clear({ uri: doc.uri })
		t.assert.equal(service.storage.lookup('test', ['parent']).symbol, undefined)
	})
	it('does not conflate an absent contributor with the string undefined', t => {
		const storage = new SymbolStorage()
		const service = new SymbolService(storage)
		service.query(doc, 'test', 'implicit').enter({ usage: { type: 'reference' } })
		service.contributeAs('undefined', () => {
			service.query(doc, 'test', 'explicit').enter({ usage: { type: 'reference' } })
		})
		service.clear({ contributor: 'undefined' })
		t.assert.deepEqual(service.getSymbolsInFile(doc.uri).map(s => s.identifier), ['implicit'])
	})

	it('restores delay mode after a commit throws', t => {
		const branch = new SymbolService(new SymbolStorage()).cloneDelayed()
		branch.runOrDefer(() => {
			throw new Error('Commit failed')
		})
		t.assert.throws(() => branch.applyDelayedEdits(), /Commit failed/)
		branch.query(doc, 'test', 'next').enter({ contribution: {}, usage: { type: 'definition' } })
		t.assert.equal(branch.storage.lookup('test', ['next']).symbol, undefined)
		branch.applyDelayedEdits()
		t.assert.notEqual(branch.storage.lookup('test', ['next']).symbol, undefined)
		branch.query(doc, 'test', 'later').enter({ contribution: {}, usage: { type: 'definition' } })
		t.assert.equal(branch.storage.lookup('test', ['later']).symbol, undefined)
	})

	it('looks up an empty URI exactly without returning symbols from other files', t => {
		const service = new SymbolService(new SymbolStorage())
		service.query('', 'test', 'empty').enter({ contribution: {}, usage: { type: 'definition' } })
		service.query(doc, 'test', 'file').enter({ contribution: {}, usage: { type: 'definition' } })
		t.assert.deepEqual(
			service.getSymbolsInFile('').map(symbol => symbol.identifier),
			['empty'],
		)
		service.clear({ uri: '' })
		t.assert.equal(service.query('', 'test', 'empty').symbol, undefined)
		t.assert.equal(service.query(doc, 'test', 'file').symbol?.identifier, 'file')
	})

	it('makes delayed writes visible to other contexts only after commit', t => {
		const project = mockProjectData()
		const first = BinderContext.create(project, { doc })
		const second = BinderContext.create(project, { doc })
		const branch = first.symbols.cloneDelayed()
		branch.contributeAs('binder', () => {
			branch.query(doc, 'test', 'accepted').enter({
				contribution: {},
				usage: { type: 'definition' },
			})
		})
		t.assert.deepEqual(second.symbols.getSymbolsInFile(doc.uri), [])
		branch.applyDelayedEdits()
		branch.applyDelayedEdits()
		const symbol = second.symbols.storage.lookup('test', ['accepted']).symbol!
		t.assert.deepEqual(second.symbols.getSymbolsInFile(doc.uri), [symbol])
		second.symbols.clear({ uri: doc.uri, contributor: 'binder' })
		t.assert.equal(first.symbols.query(doc, 'test', 'accepted').symbolView, undefined)
	})

	it('isolates contributors during overlapping asynchronous context work', async t => {
		const project = mockProjectData()
		const first = BinderContext.create(project, { doc }).symbols
		const second = BinderContext.create(project, { doc }).symbols
		let release!: () => void
		const gate = new Promise<void>(resolve => {
			release = resolve
		})
		const pending = first.contributeAsAsync('first', async () => {
			await gate
			first.query(doc, 'test', 'first').enter({
				contribution: {},
				usage: { type: 'definition' },
			})
		})
		await second.contributeAsAsync('second', async () => {
			second.query(doc, 'test', 'second').enter({
				contribution: {},
				usage: { type: 'definition' },
			})
			release()
			await pending
		})
		first.query(doc, 'test', 'outside').enter({ contribution: {}, usage: { type: 'definition' } })
		t.assert.equal(
			first.query(doc, 'test', 'first').symbolView?.definition?.[0].contributor,
			'first',
		)
		t.assert.equal(
			first.query(doc, 'test', 'second').symbolView?.definition?.[0].contributor,
			'second',
		)
		t.assert.equal(
			first.query(doc, 'test', 'outside').symbolView?.definition?.[0].contributor,
			undefined,
		)
	})
})
