import { describe, it } from 'node:test'
import {
	type GlobalSymbolTable,
	type SymbolContributionInput,
	SymbolImport,
	SymbolService,
	SymbolSourceType as Provider,
	SymbolStorage,
	SymbolTable,
	SymbolUtil,
	SymbolVisibility as Scope,
} from '../../lib/index.js'

const definition = 'file:///src/def.mcfunction'
const consumer = 'file:///src/use.mcfunction'
const outside = 'file:///other/use.mcfunction'

function create(table?: GlobalSymbolTable) {
	return new SymbolService(new SymbolStorage(table))
}

function reference(service: SymbolService, uri = consumer) {
	return service.query(uri, 'function', 'demo:x').enter({ usage: { type: 'reference' } })
}

function define(service: SymbolService) {
	service.query(definition, 'function', 'demo:x').enter({
		contribution: { desc: 'First', data: { value: 1 } },
		usage: { type: 'definition' },
	})
}

function declarePrivateParent(service: SymbolService) {
	return service.query(definition, 'function', 'demo:x').enter({
		contribution: {
			identifier: 'private',
			sourceType: Provider.Explicit,
			access: [{ visibility: Scope.Private, visibleWithin: [{ glob: definition }] }],
		},
		usage: { type: 'declaration' },
	})
}

describe('symbol usage ownership', () => {
	for (const type of ['reference', 'implementation'] as const) {
		it(`routes a member ${type} only while its ancestors are visible`, t => {
			const service = create()
			const parent = declarePrivateParent(service)
			const path = ['demo:x', 'child', 'leaf']
			service.query(definition, 'function', 'demo:x', 'child').enter({
				contribution: {},
				usage: { type: 'definition' },
			})
			const owner = service.query(definition, 'function', ...path)
			owner.enter({ contribution: {}, usage: { type: 'definition' } })
			const use = service.query(consumer, 'function', ...path)
			use.enter({ usage: { type } })
			t.assert.equal(use.symbolView, undefined)
			t.assert.equal(owner.symbolView?.[type]?.length ?? 0, 0)
			t.assert.equal(service.storage.getPaths(consumer).size, 1)

			parent.enter({
				contribution: {
					identifier: 'private',
					access: [{ visibility: Scope.Private, visibleWithin: [{ glob: 'file:///src/**' }] }],
				},
			})
			t.assert.deepEqual(use.symbolView?.[type]?.map(l => l.uri), [consumer])
			parent.enter({
				contribution: {
					identifier: 'private',
					access: [{ visibility: Scope.Private, visibleWithin: [{ glob: definition }] }],
				},
			})
			t.assert.equal(owner.symbolView?.[type]?.length ?? 0, 0)
			service.clear({ uri: consumer })
			t.assert.equal(service.storage.getPaths(consumer).size, 0)
			parent.enter({
				contribution: {
					identifier: 'private',
					access: [{ visibility: Scope.Private, visibleWithin: [{ glob: 'file:///src/**' }] }],
				},
			})
			t.assert.equal(use.symbolView?.[type]?.length ?? 0, 0)
		})
	}

	it('keeps a blocked reference out of member listings until its parent becomes visible', t => {
		const service = create()
		declarePrivateParent(service)
		service.query(consumer, 'function', 'demo:x', 'child').enter({ usage: { type: 'reference' } })
		const restored = create(
			SymbolTable.deserialize(SymbolTable.serialize(service.storage.global)),
		)
		const parent = restored.query(definition, 'function', 'demo:x')
		t.assert.deepEqual(Object.keys(parent.visibleMembers), [])

		const dependency = create()
		define(dependency)
		SymbolImport.mergeDependencySymbols(
			restored,
			dependency.storage.getDependencyExports('dep'),
		)
		const child = restored.query(consumer, 'function', 'demo:x', 'child')
		t.assert.deepEqual(child.symbolView?.reference?.map(l => l.uri), [consumer])
		SymbolImport.removeDependencySymbols(restored, 'dep')
		t.assert.deepEqual(Object.keys(parent.visibleMembers), [])
		t.assert.equal(restored.storage.getPaths(consumer).size, 1)
		restored.clear({ uri: consumer })
		t.assert.equal(restored.storage.lookup('function', ['demo:x', 'child']).symbol, undefined)
	})

	for (
		const usage of [
			{ type: 'definition', fromFile: true },
			{ type: 'implementation' },
		] as const
	) {
		it(`restores an implicit ${usage.type} after removing its declaration`, t => {
			const service = create()
			const command = service.query(consumer, 'function', 'demo:x').enter({ usage })
			const other = service.query(outside, 'function', 'demo:x')
			t.assert.equal(other.symbol?.contributions?.length, 0)
			service.query(definition, 'function', 'demo:x').enter({
				contribution: {
					identifier: 'private',
					sourceType: Provider.Explicit,
					access: [{ visibility: Scope.Private, visibleWithin: [{ glob: consumer }] }],
				},
				usage: { type: 'declaration' },
			})
			t.assert.equal(other.symbolView, undefined)
			t.assert.equal(command.symbolView?.[usage.type]?.length, 1)
			service.clear({ uri: definition })
			t.assert.equal(other.symbol?.contributions?.length, 0)
			t.assert.deepEqual(other.symbolView?.[usage.type]?.map(l => l.uri), [consumer])
		})
	}
	it('keeps an implementation bound to its named provider when a private declaration appears', t => {
		const service = create()
		const query = service.query(consumer, 'function', 'demo:x')
		query.enter({
			contribution: {
				identifier: 'public',
				sourceType: Provider.Regular,
				access: [{ visibility: Scope.Public }],
			},
			usage: { type: 'implementation' },
		})
		query.enter({ usage: { type: 'implementation' } })
		const [named, contextual] = query.symbolView!.implementation!
		service.query(definition, 'function', 'demo:x').enter({
			contribution: {
				identifier: 'private',
				sourceType: Provider.Explicit,
				access: [{ visibility: Scope.Private, visibleWithin: [{ glob: consumer }] }],
			},
			usage: { type: 'declaration' },
		})
		const other = service.query(outside, 'function', 'demo:x')
		t.assert.equal(other.symbolView?.implementation?.length, 1)
		t.assert.equal(other.symbolView?.implementation?.[0], named)
		t.assert.equal(query.symbolView?.implementation?.length, 1)
		t.assert.equal(query.symbolView?.implementation?.[0], contextual)
		service.clear({ uri: definition })
		t.assert.equal(query.symbolView?.implementation?.length, 2)
	})

	it('keeps a regular provider even when it has no descriptive metadata', t => {
		const service = create()
		const query = service.query(consumer, 'function', 'demo:x')
		query.enter({
			contribution: { sourceType: Provider.Regular },
			usage: { type: 'implementation' },
		})
		const dependency = create()
		define(dependency)
		SymbolImport.mergeDependencySymbols(
			service,
			dependency.storage.getDependencyExports('dep'),
		)
		const symbol = service.storage.lookup('function', ['demo:x']).symbol!
		t.assert.equal(symbol.contributions[0].source, Provider.Regular)
		t.assert.equal(query.symbolView?.desc, undefined)
		t.assert.equal(query.symbolView?.implementation?.length, 1)
	})

	for (const referenceFirst of [true, false]) {
		it(`keeps a reference through removal and redefinition (reference first: ${referenceFirst})`, t => {
			const service = create()
			if (referenceFirst) {
				reference(service)
			}
			define(service)
			if (!referenceFirst) {
				reference(service)
			}
			const query = service.query(consumer, 'function', 'demo:x')
			const raw = query.symbol!
			t.assert.equal(query.symbolView?.desc, 'First')
			t.assert.deepEqual(query.symbolView?.data, { value: 1 })
			t.assert.equal(query.symbolView?.reference?.length, 1)
			service.clear({ uri: definition })
			t.assert.equal(SymbolUtil.isDeclared(query.symbolView), false)
			t.assert.equal(query.symbolView?.desc, undefined)
			t.assert.equal(SymbolUtil.getCanonicalData(raw), undefined)
			t.assert.equal('data' in raw, false)
			t.assert.deepEqual(service.getSymbolsInFile(consumer), [raw])
			t.assert.equal(SymbolUtil.isReferenced(raw), true)
			service.query(definition, 'function', 'demo:x').enter({
				contribution: { desc: 'Second' },
				usage: { type: 'definition' },
			})
			t.assert.equal(query.symbolView?.desc, 'Second')
			t.assert.equal(query.symbolView?.reference?.length, 1)
			service.clear({ uri: consumer })
			t.assert.equal(query.symbolView?.desc, 'Second')
			t.assert.equal(service.storage.getPaths(consumer).size, 0)
		})
	}

	it('does not retain a deleted mcdoc type through a cached reference', t => {
		const service = create()
		service.query('file:///a.mcdoc', 'mcdoc', '::a::A').enter({
			contribution: { data: { typeDef: { kind: 'int' } } },
			usage: { type: 'definition' },
		})
		const use = 'file:///b.mcdoc'
		service.query(use, 'mcdoc', '::a::A').enter({ usage: {} })
		service.clear({ uri: 'file:///a.mcdoc' })
		const restored = create(
			SymbolTable.deserialize(SymbolTable.serialize(service.storage.global)),
		)
		const query = restored.query(use, 'mcdoc', '::a::A')
		t.assert.equal(SymbolUtil.getCanonicalData(query.symbol), undefined)
		t.assert.equal(query.symbolView?.reference?.length, 1)
		t.assert.equal(restored.storage.getPaths(use).size, 1)
		restored.clear({ uri: use })
		t.assert.equal(restored.storage.lookup('mcdoc', ['::a::A']).symbol, undefined)
	})

	it('does not export a reference or expose an inaccessible file through it', t => {
		const source = create()
		reference(source, outside)
		const table = source.storage.getDependencyExports('dep')
		t.assert.equal(table.function?.['demo:x'], undefined)
		const service = create()
		reference(service, outside)
		service.query(definition, 'function', 'demo:x').enter({
			contribution: {
				identifier: 'private',
				sourceType: Provider.Regular,
				access: [{ visibility: Scope.Private, visibleWithin: [{ glob: definition }] }],
			},
			usage: { type: 'definition', fromFile: true },
		})
		SymbolImport.mergeDependencySymbols(service, table)
		const raw = service.storage.lookup('function', ['demo:x']).symbol!
		t.assert.equal(service.hasNoAccessToFileSymbol(raw, outside), true)
		t.assert.equal(service.viewFromContext(raw, definition)?.reference?.length ?? 0, 0)
		t.assert.equal(service.storage.getPaths(outside).size, 1)
	})

	it('preserves an explicit metadata-only provider when its last reference is removed', t => {
		const service = create()
		service.query(definition, 'function', 'demo:x').enter({
			contribution: { desc: 'Registered' },
		})
		reference(service)
		service.clear({ uri: consumer })
		t.assert.equal(service.query(consumer, 'function', 'demo:x').symbolView?.desc, 'Registered')
	})

	it('rebinds a local reference when an imported definition is replaced', t => {
		const source = create()
		define(source)
		const service = create()
		SymbolImport.mergeDependencySymbols(
			service,
			source.storage.getDependencyExports('first'),
		)
		const raw = reference(service).symbol!
		SymbolImport.removeDependencySymbols(service, 'first')
		t.assert.equal(service.storage.lookup('function', ['demo:x']).symbol, raw)
		t.assert.equal(service.storage.getPaths(consumer).size, 1)
		t.assert.equal(service.viewFromContext(raw, consumer)?.desc, undefined)
		SymbolImport.mergeDependencySymbols(
			service,
			source.storage.getDependencyExports('second'),
		)
		const view = service.viewFromContext(raw, consumer)
		t.assert.equal(view?.definition?.[0].uri, definition)
		t.assert.equal(view?.reference?.length, 1)
		t.assert.equal(view?.reference?.[0].uri, consumer)
		SymbolImport.removeDependencySymbols(service, 'second')
		t.assert.equal(service.viewFromContext(raw, consumer)?.definition, undefined)
		t.assert.equal(service.viewFromContext(raw, consumer)?.reference?.[0], view?.reference?.[0])
	})

	it('moves references between visible scopes without duplicating their index entries', t => {
		const service = create()
		define(service)
		const raw = reference(service).symbol!
		reference(service, outside)
		const doc = 'file:///src/doc.mcfunction'
		service.query(doc, 'function', 'demo:x').enter({
			contribution: {
				identifier: 'private',
				sourceType: Provider.Explicit,
				access: [{ visibility: Scope.Private, visibleWithin: [{ glob: 'file:///src/**' }] }],
			},
			usage: { type: 'declaration' },
		})
		t.assert.deepEqual(service.viewFromContext(raw, consumer)?.reference?.map(l => l.uri), [
			consumer,
		])
		t.assert.deepEqual(service.viewFromContext(raw, outside)?.reference?.map(l => l.uri), [
			outside,
		])
		service.clear({ uri: doc })
		t.assert.equal(service.viewFromContext(raw, consumer)?.reference?.length, 2)
		service.clear({ uri: consumer })
		t.assert.equal(service.storage.getPaths(consumer).size, 0)
		t.assert.equal(service.storage.getPaths(outside).size, 1)
	})

	for (const scope of [Scope.Public, Scope.Protected]) {
		it(`keeps local references across import, refresh and removal (scope ${scope})`, t => {
			const source = create()
			const metadata = {
				sourceType: Provider.Regular,
				access: [
					scope === Scope.Protected
						? { visibility: scope, visibleWithin: [{ glob: 'file:///src/**' }] }
						: { visibility: scope },
				],
			} satisfies SymbolContributionInput
			source.query(definition, 'function', 'demo:x').enter({
				contribution: { identifier: 'source', ...metadata, desc: 'Original' },
				usage: { type: 'definition' },
			})
			reference(source, definition)
			const table = source.storage.getDependencyExports('dep')
			const before = SymbolTable.serialize(table)
			const service = create()
			const raw = reference(service).symbol!
			for (let i = 0; i < 2; i++) {
				SymbolImport.mergeDependencySymbols(service, table)
				const view = service.viewFromContext(raw, consumer)
				t.assert.equal(view?.desc, 'Original')
				t.assert.equal(view?.definition?.length, 1)
				t.assert.equal(view?.reference?.length, 2)
			}
			const updated = create()
			updated.query(definition, 'function', 'demo:x').enter({
				contribution: { ...metadata, identifier: 'source' },
				usage: { type: 'definition' },
			})
			SymbolImport.mergeDependencySymbols(
				service,
				updated.storage.getDependencyExports('dep'),
			)
			t.assert.equal(service.viewFromContext(raw, consumer)?.desc, undefined)
			t.assert.equal(service.viewFromContext(raw, consumer)?.reference?.length, 1)
			SymbolImport.removeDependencySymbols(service, 'dep')
			t.assert.equal(SymbolTable.serialize(table), before)
			t.assert.equal(service.storage.lookup('function', ['demo:x']).symbol, raw)
			t.assert.equal(service.storage.getPaths(definition).size, 0)
			t.assert.equal(service.storage.getPaths(consumer).size, 1)
			t.assert.deepEqual(service.viewFromContext(raw, consumer)?.reference?.map(r => r.uri), [
				consumer,
			])
			SymbolImport.mergeDependencySymbols(service, table)
			t.assert.equal(service.viewFromContext(raw, consumer)?.reference?.length, 2)
			service.clear({ uri: consumer })
			t.assert.equal(service.storage.getPaths(consumer).size, 0)
			t.assert.equal(service.viewFromContext(raw, consumer)?.definition?.length, 1)
		})
	}
})
