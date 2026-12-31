import {
	LocalSymbol,
	SymbolService,
	SymbolSourceType as Provider,
	SymbolStorage,
	SymbolTable,
	SymbolVisibility as Scope,
} from '@spyglassmc/core'
import { describe, it } from 'node:test'
import { mockResourceLocation } from '../utils.ts'

const inside = 'file:///project/private/use.mcfunction'
const outside = 'file:///project/use.mcfunction'
function dependency() {
	const symbols = new SymbolService(new SymbolStorage())
	symbols.query('file:///dependency/shared.mcfunction', 'function', 'shared')
		.enter({
			usage: { type: 'definition', fromFile: true },
		})
	return symbols.storage
}
function declarePrivate(symbols: SymbolService) {
	symbols.query('file:///project/private/doc.mcfunction', 'function', 'shared').enter({
		contribution: {
			identifier: 'private-doc',
			sourceType: Provider.Explicit,
			access: [{
				visibility: Scope.Private,
				visibleWithin: [{ glob: 'file:///project/private/**' }],
			}],
			desc: 'local private',
		},
		usage: { type: 'declaration' },
	})
}

describe('dependency symbol exports', () => {
	it('retains usage ownership across a portable snapshot and unloads only the requested package', t => {
		const source = new SymbolService(new SymbolStorage())
		source.query(inside, 'test', 'name').enter({
			subcategory: 'dependency',
			contribution: {
				desc: 'dependency',
				access: [{
					visibility: Scope.Protected,
					visibleWithin: [{ glob: 'file:///project/private/**' }],
				}],
			},
			usage: { type: 'declaration' },
		})
		source.query(inside, 'test', 'name').enter({ usage: { type: 'reference' } })
		const snapshot = structuredClone(source.storage.exportDependency('package'))
		const target = new SymbolService(new SymbolStorage())
		const query = target.query(outside, 'test', 'name').enter({
			subcategory: 'project',
			contribution: { desc: 'consumer' },
			usage: { type: 'definition' },
		})
		const original = query.symbol
		target.storage.importDependency(snapshot)
		target.storage.importDependency(snapshot)
		t.assert.equal(query.symbol, original)
		t.assert.equal(query.symbolView?.subcategory, 'project')
		t.assert.equal(query.symbolView?.reference, undefined)
		t.assert.equal(target.query(inside, 'test', 'name').symbolView?.reference?.length, 1)
		target.storage.removeDependencySymbols('package')
		t.assert.equal(query.symbolView?.desc, 'consumer')
		t.assert.equal(query.symbolView?.subcategory, 'project')
		t.assert.equal(target.storage.getPaths(inside).size, 0)
	})

	it('shares existing and newly bound mcdoc names while keeping dependency symbols isolated', t => {
		const project = new SymbolService(new SymbolStorage(undefined, mockResourceLocation))
		const usage = { type: 'definition' } as const
		project.query(inside, 'mcdoc', '::types').enter({ contribution: {}, usage })
		const dependency = new SymbolService(project.storage.createDependencyStorage())
		project.query(inside, 'mcdoc/dispatcher', 'demo:event').enter({ contribution: {}, usage })
		t.assert.equal(dependency.storage.resolveResourceLocation, mockResourceLocation)
		t.assert.equal(dependency.query(inside, 'mcdoc', '::types').symbolView?.definition?.length, 1)
		t.assert.equal(
			dependency.query(inside, 'mcdoc/dispatcher', 'demo:event').symbolView?.definition?.length,
			1,
		)
		t.assert.equal(dependency.getSymbolsInFile(inside).length, 0)
		dependency.query(outside, 'function', 'shared').enter({ contribution: {}, usage })
		t.assert.equal(project.query(inside, 'function', 'shared').symbol, undefined)
		const exported = dependency.storage.exportDependency('package')
		t.assert.deepEqual(Object.keys(exported.symbols), ['function'])
	})

	it('replaces a package at commit and retains consumer references to removed names', t => {
		const project = new SymbolService(new SymbolStorage())
		project.storage.importDependency(dependency().exportDependency('package'))
		const query = project.query(inside, 'function', 'shared').enter({ usage: {} })
		const source = new SymbolService(project.storage.createDependencyStorage())
		source.query(outside, 'function', 'new').enter({
			contribution: {},
			usage: { type: 'definition' },
		})
		const branch = project.cloneDelayed()
		branch.runOrDefer(() => {
			const snapshot = source.storage.exportDependency('package')
			branch.storage.removeDependencySymbols('package', false)
			branch.storage.importDependency(snapshot)
		})
		t.assert.equal(query.symbolView?.definition?.length, 1)
		t.assert.equal(project.query(inside, 'function', 'new').symbol, undefined)
		branch.applyDelayedEdits()
		t.assert.equal(query.symbolView?.definition, undefined)
		t.assert.deepEqual(query.symbolView?.reference?.map(l => l.uri), [inside])
		t.assert.equal(project.query(inside, 'function', 'new').symbolView?.definition?.length, 1)
	})

	it('queues dependency imports and removals in order without publishing speculative writes', t => {
		const symbols = new SymbolService(new SymbolStorage())
		const branch = symbols.cloneDelayed()
		const first = dependency().exportDependency('first')
		const second = dependency().exportDependency('second')
		branch.runOrDefer(() => branch.storage.importDependency(first))
		branch.runOrDefer(() => branch.storage.removeDependencySymbols('first', false))
		branch.runOrDefer(() => branch.storage.importDependency(second))
		t.assert.deepEqual(symbols.storage.global, {})
		branch.applyDelayedEdits()
		branch.applyDelayedEdits()
		const symbol = symbols.storage.lookup('function', ['shared']).symbol!
		t.assert.equal(symbols.viewFromContext(symbol, outside)?.definition?.length, 1)
		symbols.storage.removeDependencySymbols('second')
		t.assert.equal(symbols.storage.lookup('function', ['shared']).symbol, undefined)
	})
	it('does not relocate imported command implementations into a local private doc', t => {
		const source = new SymbolService(new SymbolStorage())
		source.query('file:///dependency/command.mcfunction', 'function', 'shared').enter({
			usage: { type: 'implementation' },
		})
		const symbols = new SymbolService(new SymbolStorage())
		symbols.storage.importDependency(source.storage.exportDependency('package'))
		declarePrivate(symbols)
		const raw = symbols.storage.global.function!['shared']
		t.assert.equal(symbols.viewFromContext(raw, inside)?.implementation, undefined)
		t.assert.equal(
			symbols.viewFromContext(raw, outside)?.implementation?.[0].uri,
			'file:///dependency/command.mcfunction',
		)
	})
	for (const importFirst of [true, false]) {
		it(`keeps foreign file definitions independent of local private docs (import first: ${importFirst})`, t => {
			const symbols = new SymbolService(new SymbolStorage())
			const exported = dependency().exportDependency('package')
			if (importFirst) {
				symbols.storage.importDependency(exported)
				declarePrivate(symbols)
			} else {
				declarePrivate(symbols)
				symbols.storage.importDependency(exported)
			}
			const raw = symbols.storage.global.function!['shared']
			t.assert.equal(symbols.viewFromContext(raw, inside)?.desc, 'local private')
			t.assert.equal(symbols.viewFromContext(raw, inside)?.implementation, undefined)
			t.assert.equal(
				symbols.viewFromContext(raw, outside)?.definition?.[0].uri,
				'file:///dependency/shared.mcfunction',
			)
			symbols.storage.removeDependencySymbols('package')
			t.assert.equal(symbols.viewFromContext(raw, inside)?.desc, 'local private')
			t.assert.equal(symbols.viewFromContext(raw, outside), undefined)
			symbols.storage.importDependency(exported)
			symbols.clear({ uri: 'file:///project/private/doc.mcfunction' })
			t.assert.equal(
				symbols.viewFromContext(raw, inside)?.definition?.[0].uri,
				'file:///dependency/shared.mcfunction',
			)
		})
	}
	it('namespaces imported Global metadata by package and removes only that package usages', t => {
		const symbols = new SymbolService(new SymbolStorage())
		const source = dependency()
		symbols.storage.importDependency(source.exportDependency('first'))
		symbols.storage.importDependency(source.exportDependency('second'))
		const raw = symbols.storage.global.function!['shared']
		t.assert.equal(symbols.viewFromContext(raw, outside)?.definition?.length, 2)
		symbols.storage.removeDependencySymbols('first')
		t.assert.equal(symbols.viewFromContext(raw, outside)?.definition?.length, 1)
		symbols.storage.removeDependencySymbols('second')
		t.assert.equal(symbols.storage.global.function!['shared'], undefined)
	})
	it('exports Public and Protected scopes, excluding Internal, Private, Local and Imported', t => {
		const source = new SymbolService(new SymbolStorage())
		source.queryInTable(
			{ kind: 'local', table: LocalSymbol.createTable() },
			'file:///dependency/doc',
			'function',
			'local',
		)
			.enter({ usage: { type: 'declaration' } })
		for (
			const [name, scope] of [
				['public', Scope.Public],
				['internal', Scope.Internal],
				['private', Scope.Private],
				['namespace', Scope.Protected],
			] as const
		) {
			source.query('file:///dependency/doc', 'function', name).enter({
				contribution: {
					identifier: name,
					sourceType: Provider.Regular,
					access: [
						scope === Scope.Private || scope === Scope.Protected
							? {
								visibility: scope,
								visibleWithin: [{
									glob: '**/data/demo/**',
									namespace: scope === Scope.Protected ? 'demo' : undefined,
								}],
							}
							: { visibility: scope },
					],
				},
				usage: { type: 'declaration' },
			})
		}
		source.storage.importDependency(dependency().exportDependency('foreign'))
		const before = SymbolTable.serialize(source.storage.global)
		const exported = source.storage.exportDependency('package')
		const symbols = new SymbolService(new SymbolStorage(undefined, mockResourceLocation))
		symbols.storage.importDependency(exported)
		t.assert.deepEqual(Object.keys(exported.symbols['function']), ['public', 'namespace'])
		const symbol = symbols.storage.global.function!['namespace']
		t.assert.notEqual(
			symbols.viewFromContext(
				symbol,
				'file:///consumer/data/demo/function/use',
			),
			undefined,
		)
		t.assert.equal(
			symbols.viewFromContext(
				symbol,
				'file:///consumer/data/other/function/use',
			),
			undefined,
		)
		t.assert.equal(SymbolTable.serialize(source.storage.global), before)
	})
	it('keeps Internal ahead of imported Public and does not duplicate usages on reimport', t => {
		const symbols = new SymbolService(new SymbolStorage())
		symbols.query(inside, 'function', 'shared').enter({
			contribution: {
				access: [{ visibility: Scope.Internal }],
				desc: 'local',
				data: 'local data',
			},
			usage: { type: 'declaration' },
		})
		const exported = dependency().exportDependency('package')
		symbols.storage.importDependency(exported)
		symbols.storage.importDependency(exported)
		const raw = symbols.storage.global.function!['shared']
		t.assert.equal(symbols.viewFromContext(raw, outside)?.desc, 'local')
		t.assert.equal(symbols.viewFromContext(raw, outside)?.data, 'local data')
		symbols.storage.removeDependencySymbols('package')
		t.assert.equal(symbols.viewFromContext(raw, outside)?.desc, 'local')
	})
	it('removes metadata-only imports and preserves the remaining package', t => {
		const source = new SymbolService(new SymbolStorage())
		source.query('file:///dependency/doc', 'item', 'metadata').enter({
			contribution: { desc: 'documentation' },
		})
		const symbols = new SymbolService(new SymbolStorage())
		for (const checksum of ['first', 'second']) {
			symbols.storage.importDependency(source.storage.exportDependency(checksum))
		}
		symbols.storage.removeDependencySymbols('first')
		t.assert.notEqual(symbols.storage.global.item!['metadata'], undefined)
		symbols.storage.removeDependencySymbols('second')
		t.assert.equal(symbols.storage.global.item!['metadata'], undefined)
	})
	it('exports only public members of a symbol', t => {
		const source = new SymbolService(new SymbolStorage())
		source.query(inside, 'test', 'parent').enter({ contribution: { desc: 'parent' } })
			.member(
				'public',
				query => query.enter({ contribution: { access: [{ visibility: Scope.Public }] } }),
			)
			.member(
				'internal',
				query => query.enter({ contribution: { access: [{ visibility: Scope.Internal }] } }),
			)
		const exported = source.storage.exportDependency('package')
		const parent = exported.symbols['test']['parent']
		t.assert.deepEqual(Object.keys(parent.members!), ['public'])
	})
})
