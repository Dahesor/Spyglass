import {
	LocalSymbol,
	SymbolImport,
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
		const exported = dependency.storage.getDependencyExports('package')
		t.assert.deepEqual(Object.keys(exported), ['function'])
	})

	it('replaces a package at commit and retains consumer references to removed names', t => {
		const project = new SymbolService(new SymbolStorage())
		SymbolImport.replaceDependencySymbols(project, dependency(), 'package')
		const query = project.query(inside, 'function', 'shared').enter({ usage: {} })
		const source = new SymbolService(project.storage.createDependencyStorage())
		source.query(outside, 'function', 'new').enter({
			contribution: {},
			usage: { type: 'definition' },
		})
		const branch = project.cloneDelayed()
		SymbolImport.replaceDependencySymbols(branch, source.storage, 'package')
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
		SymbolImport.mergeDependencySymbols(
			branch,
			dependency().getDependencyExports('first'),
		)
		SymbolImport.removeDependencySymbols(branch, 'first', false)
		SymbolImport.mergeDependencySymbols(
			branch,
			dependency().getDependencyExports('second'),
		)
		t.assert.deepEqual(symbols.storage.global, {})
		branch.applyDelayedEdits()
		branch.applyDelayedEdits()
		const symbol = symbols.storage.lookup('function', ['shared']).symbol!
		t.assert.equal(symbols.viewFromContext(symbol, outside)?.definition?.length, 1)
		SymbolImport.removeDependencySymbols(symbols, 'second')
		t.assert.equal(symbols.storage.lookup('function', ['shared']).symbol, undefined)
	})
	it('does not relocate imported command implementations into a local private doc', t => {
		const source = new SymbolService(new SymbolStorage())
		source.query('file:///dependency/command.mcfunction', 'function', 'shared').enter({
			usage: { type: 'implementation' },
		})
		const symbols = new SymbolService(new SymbolStorage())
		SymbolImport.mergeDependencySymbols(
			symbols,
			source.storage.getDependencyExports('package'),
		)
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
			const exported = dependency().getDependencyExports('package')
			if (importFirst) {
				SymbolImport.mergeDependencySymbols(symbols, exported)
				declarePrivate(symbols)
			} else {
				declarePrivate(symbols)
				SymbolImport.mergeDependencySymbols(symbols, exported)
			}
			const raw = symbols.storage.global.function!['shared']
			t.assert.equal(symbols.viewFromContext(raw, inside)?.desc, 'local private')
			t.assert.equal(symbols.viewFromContext(raw, inside)?.implementation, undefined)
			t.assert.equal(
				symbols.viewFromContext(raw, outside)?.definition?.[0].uri,
				'file:///dependency/shared.mcfunction',
			)
			SymbolImport.removeDependencySymbols(symbols, 'package')
			t.assert.equal(symbols.viewFromContext(raw, inside)?.desc, 'local private')
			t.assert.equal(symbols.viewFromContext(raw, outside), undefined)
			SymbolImport.mergeDependencySymbols(symbols, exported)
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
		SymbolImport.mergeDependencySymbols(
			symbols,
			source.getDependencyExports('first'),
		)
		SymbolImport.mergeDependencySymbols(
			symbols,
			source.getDependencyExports('second'),
		)
		const raw = symbols.storage.global.function!['shared']
		t.assert.equal(symbols.viewFromContext(raw, outside)?.definition?.length, 2)
		SymbolImport.removeDependencySymbols(symbols, 'first')
		t.assert.equal(symbols.viewFromContext(raw, outside)?.definition?.length, 1)
		SymbolImport.removeDependencySymbols(symbols, 'second')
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
		SymbolImport.mergeDependencySymbols(
			source,
			dependency().getDependencyExports('foreign'),
		)
		const before = SymbolTable.serialize(source.storage.global)
		const exported = source.storage.getDependencyExports('package')
		const symbols = new SymbolService(new SymbolStorage(exported, mockResourceLocation))
		t.assert.deepEqual(Object.keys(exported.function!), ['public', 'namespace'])
		t.assert.notEqual(
			symbols.viewFromContext(
				exported.function!['namespace'],
				'file:///consumer/data/demo/function/use',
			),
			undefined,
		)
		t.assert.equal(
			symbols.viewFromContext(
				exported.function!['namespace'],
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
		const exported = dependency().getDependencyExports('package')
		SymbolImport.mergeDependencySymbols(symbols, exported)
		SymbolImport.mergeDependencySymbols(symbols, exported)
		const raw = symbols.storage.global.function!['shared']
		t.assert.equal(symbols.viewFromContext(raw, outside)?.desc, 'local')
		t.assert.equal(symbols.viewFromContext(raw, outside)?.data, 'local data')
		SymbolImport.removeDependencySymbols(symbols, 'package')
		t.assert.equal(symbols.viewFromContext(raw, outside)?.desc, 'local')
	})
	it('removes metadata-only imports and preserves the remaining package', t => {
		const source = new SymbolService(new SymbolStorage())
		source.query('file:///dependency/doc', 'item', 'metadata').enter({
			contribution: { desc: 'documentation' },
		})
		const symbols = new SymbolService(new SymbolStorage())
		for (const checksum of ['first', 'second']) {
			SymbolImport.mergeDependencySymbols(
				symbols,
				source.storage.getDependencyExports(checksum),
			)
		}
		SymbolImport.removeDependencySymbols(symbols, 'first')
		t.assert.notEqual(symbols.storage.global.item!['metadata'], undefined)
		SymbolImport.removeDependencySymbols(symbols, 'second')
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
		const exported = source.storage.getDependencyExports('package')
		const parent = exported['test']!['parent']
		t.assert.deepEqual(Object.keys(parent.members!), ['public'])
	})
})
