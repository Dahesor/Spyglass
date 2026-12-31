import { describe, it } from 'node:test'
import {
	Range,
	SymbolService,
	SymbolStorage,
	SymbolTable,
	SymbolUtil,
	SymbolVisibility as Visibility,
} from '../../lib/index.js'
import { mockResourceLocation } from '../utils.ts'

const root = 'file:///pack/data/demo/function/'
const doc = root + 'doc.mcfunction'
const file = root + 'run.mcfunction'
const other = 'file:///pack/data/other/function/use.mcfunction'
const node = () => ({ type: 'symbol', range: Range.create(0, 3) })

describe('contextual symbol resolution', () => {
	it('visits visible member views in key order and stops when requested', t => {
		const service = new SymbolService(new SymbolStorage())
		for (const key of ['first', 'hidden', 'second', 'last']) {
			service.query(doc, 'objective', key).declare({
				node: node(),
				desc: key,
				access: key === 'hidden'
					? [{ visibility: Visibility.Private, visibleWithin: [{ uri: doc }] }]
					: [{ visibility: Visibility.Public }],
			})
		}
		const query = service.query(file, 'objective')
		const visited: string[] = []
		query.forEachVisibleMemberView((key, view) => {
			t.assert.equal(view.desc, key)
			visited.push(key)
			return key !== 'second'
		})
		t.assert.deepEqual(visited, ['first', 'second'])
		t.assert.deepEqual(Object.keys(query.visibleMemberViews), ['first', 'second', 'last'])
	})

	it('shares the last supplied subcategory across usages, views and dependency imports', t => {
		const service = new SymbolService(new SymbolStorage())
		const query = service.query(file, 'test', 'item')
		query.enter({ subcategory: 'first', usage: { type: 'reference' } })
		t.assert.equal(query.symbol?.subcategory, 'first')
		t.assert.equal(query.symbolView?.subcategory, 'first')

		service.query(doc, 'test', 'item').enter({
			subcategory: 'second',
			contribution: {
				access: [{ visibility: Visibility.Protected, visibleWithin: [{ glob: root + '**' }] }],
			},
			usage: { type: 'definition' },
		})
		t.assert.equal(query.symbolView?.subcategory, 'second')
		query.enter({ subcategory: 'third', usage: { type: 'reference' } })
		query.enter({ subcategory: undefined, usage: { type: 'reference' } })
		t.assert.equal(query.symbolView?.subcategory, 'third')

		const consumer = new SymbolService(new SymbolStorage())
		consumer.storage.importDependency(service.storage.exportDependency('dep'))
		t.assert.equal(consumer.query(file, 'test', 'item').symbolView?.subcategory, 'third')
		service.clear({ uri: doc })
		t.assert.equal(query.symbolView?.subcategory, 'third')
	})

	it('keeps ownership private across views, cache reloads and dependency imports', t => {
		const source = new SymbolService(new SymbolStorage())
		source.query(doc, 'objective', 'coins').declare({
			node: node(),
			desc: 'protected',
			access: [{ visibility: Visibility.Protected, visibleWithin: [{ glob: root + '**' }] }],
		})
		const restored = new SymbolService(
			new SymbolStorage(
				SymbolTable.deserialize(SymbolTable.serialize(source.storage.global)),
			),
		)
		const consumer = new SymbolService(new SymbolStorage())
		consumer.storage.importDependency(restored.storage.exportDependency('dep'))
		for (const service of [source, restored, consumer]) {
			const view = service.query(file, 'objective', 'coins').symbolView!
			const location = view.declaration![0]
			t.assert.equal(location, view.symbol.usages.declaration?.[0])
			t.assert.equal(location.uri, doc)
			t.assert.equal('contributionId' in location, false)
			t.assert.equal('importedFrom' in location, false)
			t.assert.equal('importedTargets' in location, false)
		}
		restored.clear({ uri: doc })
		t.assert.equal(restored.query(file, 'objective', 'coins').symbolView, undefined)
		consumer.storage.removeDependencySymbols('dep')
		t.assert.equal(consumer.query(file, 'objective', 'coins').symbolView, undefined)
		t.assert.equal(source.query(file, 'objective', 'coins').symbolView?.desc, 'protected')
	})

	it('stores one declaration with multiple policies and exports only the protected usages', t => {
		const service = new SymbolService(new SymbolStorage(undefined, mockResourceLocation))
		const query = (uri: string) => service.query(uri, 'function', 'demo:run')
		query(file).enter({ usage: { type: 'definition', fromFile: true } })
		query(doc).declare({
			node: node(),
			desc: 'scoped',
			access: [
				{ visibility: Visibility.Private, visibleWithin: [{ glob: doc }] },
				{ visibility: Visibility.Protected, visibleWithin: [{ namespace: 'demo' }] },
			],
		})
		query(doc).enter({ usage: { type: 'reference' } })
		query(file).enter({ usage: { type: 'reference' } })
		const raw = query(doc).symbol!
		const { usages } = raw
		t.assert.equal(raw.contributions.length, 1)
		t.assert.equal(usages.declaration?.length, 1)
		t.assert.equal(usages.definition?.length, 1)
		t.assert.equal(query(doc).symbolView?.definition?.[0], usages.definition?.[0])
		t.assert.equal(query(file).symbolView?.definition?.[0], usages.definition?.[0])
		t.assert.deepEqual(query(doc).symbolView?.reference?.map(l => l.uri), [doc])
		t.assert.deepEqual(query(file).symbolView?.reference?.map(l => l.uri), [file])
		t.assert.equal(query(other).symbolView, undefined)

		const consumer = new SymbolService(new SymbolStorage(undefined, mockResourceLocation))
		consumer.storage.importDependency(service.storage.exportDependency('dep'))
		const view = consumer.query(file, 'function', 'demo:run').symbolView!
		t.assert.equal(view.definition?.length, 1)
		t.assert.deepEqual(view.reference?.map(l => l.uri), [file])
		t.assert.equal(consumer.query(other, 'function', 'demo:run').symbolView, undefined)

		service.clear({ uri: doc })
		t.assert.equal(query(other).symbolView?.definition?.[0], usages.definition?.[0])
		t.assert.deepEqual(query(other).symbolView?.reference?.map(l => l.uri), [file])
	})

	it('resolves metadata without visiting references and indexes appended locations once per URI', t => {
		const reads: string[] = []
		const storage = new SymbolStorage(undefined, uri => {
			reads.push(uri)
			return mockResourceLocation(uri)
		})
		const service = new SymbolService(storage)
		const query = service.query(doc, 'objective', 'coins')
		query.declare({
			node: node(),
			desc: 'restricted',
			access: [{ visibility: Visibility.Private, visibleWithin: [{ namespace: 'demo' }] }],
		})
		const use = service.query(file, 'objective', 'coins')
		for (let i = 0; i < 500; i++) {
			use.enter({ usage: {} })
			use.enter({ usage: { type: 'implementation' } })
		}
		reads.length = 0
		const view = query.symbolView!
		t.assert.equal(view.desc, 'restricted')
		t.assert.equal(SymbolUtil.isDeclared(view), true)
		const objectives = service.query(doc, 'objective')
		const members = objectives.visibleMemberViews
		t.assert.equal(members['coins'].symbol, objectives.visibleMembers['coins'])
		t.assert.equal(members['coins'].desc, 'restricted')
		t.assert.equal(reads.includes(file), false)
		const refs = view.reference
		t.assert.equal(refs?.length, 500)
		t.assert.equal(reads.filter(uri => uri === file).length, 1)
		reads.length = 0
		t.assert.equal(query.symbolView?.reference, refs)
		t.assert.equal(reads.includes(file), false)
		use.enter({ usage: {} })
		t.assert.equal(query.symbolView?.reference?.length, 501)
		t.assert.equal(reads.filter(uri => uri === file).length, 1)
		service.clear({ uri: file })
		t.assert.equal(query.symbolView?.reference?.length ?? 0, 0)
	})

	it('keeps public overrides and restricted files distinct across dependency reloads', t => {
		const source = new SymbolService(new SymbolStorage(undefined, mockResourceLocation))
		source.query(file, 'function', 'demo:run').enter({
			usage: { type: 'definition', fromFile: true },
		})
		for (const [index, desc] of ['first', 'second'].entries()) {
			source.query(doc + index, 'function', 'demo:run').declare({
				node: node(),
				desc,
				overrideLevel: index,
			})
		}
		source.query(doc, 'function', 'demo:run').declare({
			node: node(),
			desc: 'protected',
			access: [{ visibility: Visibility.Protected, visibleWithin: [{ namespace: 'demo' }] }],
		})
		source.query(other, 'function', 'demo:run').enter({ usage: {} })
		const imported = new SymbolStorage()
		imported.importDependency(source.storage.exportDependency('dep'))
		const service = new SymbolService(
			new SymbolStorage(
				SymbolTable.deserialize(SymbolTable.serialize(imported.global)),
				mockResourceLocation,
			),
		)
		const outside = service.query(other, 'function', 'demo:run').symbolView!
		const inside = service.query(file, 'function', 'demo:run').symbolView!
		t.assert.equal(outside.desc, 'second')
		t.assert.equal(inside.desc, 'protected')
		t.assert.equal(outside.declaration?.length, 2)
		t.assert.equal(outside.reference?.length, 1)
		t.assert.equal(inside.reference, undefined)
		t.assert.equal(outside.definition?.length, 1)
		t.assert.equal(inside.definition?.[0], outside.definition?.[0])
		t.assert.equal(outside.symbol.usages.definition?.length, 1)
	})

	it('creates and removes a public fallback without moving scoped implementations', t => {
		const service = new SymbolService(new SymbolStorage())
		const inside = service.query(file, 'objective', 'coins')
		const outside = service.query(other, 'objective', 'coins')
		inside.declare({
			node: node(),
			access: [{ visibility: Visibility.Private, visibleWithin: [{ glob: file }] }],
		})
		inside.enter({ usage: { type: 'implementation' } })
		const first = inside.symbolView?.implementation?.[0]
		t.assert.equal(first?.uri, file)
		t.assert.equal(outside.symbolView, undefined)
		outside.enter({ usage: { type: 'implementation' } })
		t.assert.deepEqual(outside.symbolView?.implementation?.map(l => l.uri), [other])
		t.assert.equal(inside.symbolView?.implementation?.[0], first)
		service.clear({ uri: other })
		t.assert.equal(outside.symbolView, undefined)
		t.assert.equal(inside.symbolView?.implementation?.[0], first)
	})

	it('clears metadata registered without a usage by origin after reload', t => {
		const source = new SymbolService(new SymbolStorage())
		source.contributeAs('registrar', () => {
			source.query(doc, 'objective', 'coins').enter({ contribution: { desc: 'info' } })
		})
		source.query(file, 'objective', 'coins').enter({ usage: {} })
		const restored = new SymbolService(
			new SymbolStorage(
				SymbolTable.deserialize(SymbolTable.serialize(source.storage.global)),
			),
		)
		const query = restored.query(file, 'objective', 'coins')
		t.assert.equal(restored.storage.getPaths(doc).size, 0)
		t.assert.deepEqual([...restored.storage.getContributedSymbols(doc)], [query.symbol])
		restored.clear({ uri: doc, predicate: () => true })
		t.assert.equal(query.symbolView?.desc, 'info')
		restored.clear({ uri: doc, contributor: 'checker' })
		t.assert.equal(query.symbolView?.desc, 'info')
		restored.clear({ uri: doc, contributor: 'registrar' })
		t.assert.deepEqual([...restored.storage.getContributedSymbols(doc)], [])
		t.assert.equal(query.symbolView?.desc, undefined)
		t.assert.equal(query.symbolView?.reference?.length, 1)
		restored.clear({ uri: file })
		t.assert.equal(query.symbol, undefined)
	})

	it('indexes a contribution by its current origin independently of the usage URI', t => {
		const service = new SymbolService(new SymbolStorage())
		const query = service.query(file, 'objective', 'coins')
		query.enter({
			contribution: { identifier: 'doc', desc: 'info', origin: { uri: doc } },
			usage: { type: 'declaration' },
		})
		query.enter({ contribution: { identifier: 'doc', origin: { uri: other } } })
		t.assert.deepEqual([...service.storage.getContributedSymbols(doc)], [])
		t.assert.deepEqual([...service.storage.getContributedSymbols(other)], [query.symbol])
		service.clear({ uri: file })
		t.assert.equal(query.symbolView?.desc, 'info')
		t.assert.equal(query.symbolView?.declaration, undefined)
		service.clear({ uri: other })
		t.assert.equal(query.symbol, undefined)
	})

	it('keeps shared metadata until a predicate removes its last linked usage', t => {
		const service = new SymbolService(new SymbolStorage())
		const query = service.query(doc, 'objective', 'coins')
		query.enter({
			contribution: { identifier: 'doc', desc: 'info' },
			usage: { type: 'declaration' },
		}).enter({ contribution: { identifier: 'doc' }, usage: { type: 'implementation' } })
		service.clear({ uri: doc, predicate: ({ type }) => type === 'declaration' })
		t.assert.equal(query.symbolView?.desc, 'info')
		t.assert.deepEqual([...service.storage.getContributedSymbols(doc)], [query.symbol])
		service.clear({ uri: doc, predicate: ({ type }) => type === 'implementation' })
		t.assert.deepEqual([...service.storage.getContributedSymbols(doc)], [])
		t.assert.equal(query.symbol, undefined)
	})
})
