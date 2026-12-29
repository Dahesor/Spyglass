import { describe, it } from 'node:test'
import {
	type GlobalSymbolTable,
	SymbolImport,
	SymbolIsotopeProvider as Provider,
	SymbolIsotopeScope as Scope,
	SymbolService,
	SymbolStorage,
	SymbolTable,
	SymbolUtil,
} from '../../lib/index.js'

const definition = 'file:///src/def.mcfunction'
const consumer = 'file:///src/use.mcfunction'
const outside = 'file:///other/use.mcfunction'

function create(table: GlobalSymbolTable = {}) {
	return new SymbolService(new SymbolStorage(table))
}

function reference(service: SymbolService, uri = consumer) {
	return service.query(uri, 'function', 'demo:x').enter({ usage: { type: 'reference' } })
}

function define(service: SymbolService) {
	service.query(definition, 'function', 'demo:x').enter({
		data: { desc: 'First', data: { value: 1 } },
		usage: { type: 'definition' },
	})
}

describe('symbol usage ownership', () => {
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
			t.assert.equal(raw.data, undefined)
			t.assert.deepEqual(service.getSymbolsInFile(consumer), [raw])
			t.assert.equal(SymbolUtil.isReferenced(raw), true)
			service.query(definition, 'function', 'demo:x').enter({
				data: { desc: 'Second' },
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
			data: { data: { typeDef: { kind: 'int' } } },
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
		t.assert.equal(restored.lookup('mcdoc', ['::a::A']).symbol, undefined)
	})

	it('does not export a reference or expose an inaccessible file through it', t => {
		const source = create()
		reference(source, outside)
		const table = SymbolTable.getDependencyExports(source.storage.global, 'dep')
		t.assert.equal(table.function?.['demo:x'], undefined)
		const service = create()
		reference(service, outside)
		service.query(definition, 'function', 'demo:x').enterIsotope('private', {
			data: {
				source: Provider.Regular,
				scope: Scope.Private,
				visibleWithin: [{ glob: definition }],
			},
			usage: { type: 'definition', fromFile: true },
		})
		SymbolImport.mergeDependencySymbols(service, table)
		const raw = service.lookup('function', ['demo:x']).symbol!
		t.assert.equal(service.hasNoAccessToFileSymbol(raw, outside), true)
		t.assert.equal(service.viewFromContext(raw, definition)?.reference?.length ?? 0, 0)
		t.assert.equal(service.storage.getPaths(outside).size, 1)
	})

	it('preserves an explicit metadata-only provider when its last reference is removed', t => {
		const service = create()
		service.query(definition, 'function', 'demo:x').enter({ data: { desc: 'Registered' } })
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
			SymbolTable.getDependencyExports(source.storage.global, 'first'),
		)
		const raw = reference(service).symbol!
		SymbolImport.removeDependencySymbols(service, 'first')
		t.assert.equal(service.lookup('function', ['demo:x']).symbol, raw)
		t.assert.equal(service.storage.getPaths(consumer).size, 1)
		t.assert.equal(service.viewFromContext(raw, consumer)?.desc, undefined)
		SymbolImport.mergeDependencySymbols(
			service,
			SymbolTable.getDependencyExports(source.storage.global, 'second'),
		)
		const view = service.viewFromContext(raw, consumer)
		t.assert.equal(view?.definition?.[0].importedFrom, 'second')
		t.assert.equal(view?.reference?.length, 1)
		t.assert.equal(view?.reference?.[0].importedFrom, undefined)
		t.assert.equal(view?.reference?.[0].uri, consumer)
	})

	it('moves references between visible scopes without duplicating their index entries', t => {
		const service = create()
		define(service)
		const raw = reference(service).symbol!
		reference(service, outside)
		const doc = 'file:///src/doc.mcfunction'
		service.query(doc, 'function', 'demo:x').enterIsotope('private', {
			data: {
				source: Provider.DocBlock,
				scope: Scope.Private,
				visibleWithin: [{ glob: 'file:///src/**' }],
			},
			usage: { type: 'declaration', fromDocDeclaration: true },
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
				source: Provider.Regular,
				scope,
				visibleWithin: [{ glob: 'file:///src/**' }],
			}
			source.query(definition, 'function', 'demo:x').enterIsotope('source', {
				data: { ...metadata, desc: 'Original' },
				usage: { type: 'definition' },
			})
			reference(source, definition)
			const table = SymbolTable.getDependencyExports(source.storage.global, 'dep')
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
			updated.query(definition, 'function', 'demo:x').enterIsotope('source', {
				data: metadata,
				usage: { type: 'definition' },
			})
			SymbolImport.mergeDependencySymbols(
				service,
				SymbolTable.getDependencyExports(updated.storage.global, 'dep'),
			)
			t.assert.equal(service.viewFromContext(raw, consumer)?.desc, undefined)
			t.assert.equal(service.viewFromContext(raw, consumer)?.reference?.length, 1)
			SymbolImport.removeDependencySymbols(service, 'dep')
			t.assert.equal(SymbolTable.serialize(table), before)
			t.assert.equal(service.lookup('function', ['demo:x']).symbol, raw)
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
