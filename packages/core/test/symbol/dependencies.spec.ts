import {
	LocalSymbol,
	SymbolImport,
	SymbolIsotopeProvider as Provider,
	SymbolIsotopeScope as Scope,
	SymbolService,
	SymbolStorage,
	SymbolTable,
} from '@spyglassmc/core'
import { describe, it } from 'node:test'
import { mockResourceLocation } from '../utils.ts'

const inside = 'file:///project/private/use.mcfunction'
const outside = 'file:///project/use.mcfunction'
function dependency() {
	const symbols = new SymbolService(new SymbolStorage({}))
	symbols.query('file:///dependency/shared.mcfunction', 'function', 'shared')
		.enter({
			usage: { type: 'definition', fromFile: true },
		})
	return symbols.storage.global
}
function declarePrivate(symbols: SymbolService) {
	symbols.query('file:///project/private/doc.mcfunction', 'function', 'shared').enterIsotope(
		'private-doc',
		{
			data: {
				source: Provider.DocBlock,
				scope: Scope.Private,
				visibleWithin: [{ glob: 'file:///project/private/**' }],
				desc: 'local private',
			},
			usage: { type: 'declaration', fromDocDeclaration: true },
		},
	)
}

describe('dependency symbol exports', () => {
	it('queues dependency imports and removals in order without publishing speculative writes', t => {
		const symbols = new SymbolService(new SymbolStorage({}))
		const branch = symbols.cloneDelayed()
		SymbolImport.mergeDependencySymbols(
			branch,
			SymbolTable.getDependencyExports(dependency(), 'first'),
		)
		SymbolImport.removeDependencySymbols(branch, 'first', false)
		SymbolImport.mergeDependencySymbols(
			branch,
			SymbolTable.getDependencyExports(dependency(), 'second'),
		)
		t.assert.deepEqual(symbols.storage.global, {})
		branch.applyDelayedEdits()
		branch.applyDelayedEdits()
		const symbol = symbols.lookup('function', ['shared']).symbol!
		t.assert.equal(symbols.viewFromContext(symbol, outside)?.definition?.length, 1)
		SymbolImport.removeDependencySymbols(symbols, 'second')
		t.assert.equal(symbols.lookup('function', ['shared']).symbol, undefined)
	})
	it('does not relocate imported command implementations into a local private doc', t => {
		const source = new SymbolService(new SymbolStorage({}))
		source.query('file:///dependency/command.mcfunction', 'function', 'shared').enter({
			usage: { type: 'implementation', followDocScope: true },
		})
		const symbols = new SymbolService(new SymbolStorage({}))
		SymbolImport.mergeDependencySymbols(
			symbols,
			SymbolTable.getDependencyExports(source.storage.global, 'package'),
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
			const symbols = new SymbolService(new SymbolStorage({}))
			const exported = SymbolTable.getDependencyExports(dependency(), 'package')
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
		const symbols = new SymbolService(new SymbolStorage({}))
		const source = dependency()
		SymbolImport.mergeDependencySymbols(
			symbols,
			SymbolTable.getDependencyExports(source, 'first'),
		)
		SymbolImport.mergeDependencySymbols(
			symbols,
			SymbolTable.getDependencyExports(source, 'second'),
		)
		const raw = symbols.storage.global.function!['shared']
		t.assert.equal(symbols.viewFromContext(raw, outside)?.definition?.length, 2)
		SymbolImport.removeDependencySymbols(symbols, 'first')
		t.assert.equal(symbols.viewFromContext(raw, outside)?.definition?.length, 1)
		SymbolImport.removeDependencySymbols(symbols, 'second')
		t.assert.equal(symbols.storage.global.function!['shared'], undefined)
	})
	it('exports Public and Protected scopes, excluding Internal, Private, Local and Imported', t => {
		const source = new SymbolService(new SymbolStorage({}))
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
			source.query('file:///dependency/doc', 'function', name).enterIsotope(name, {
				data: {
					source: Provider.Regular,
					scope,
					visibleWithin: [{
						glob: '**/data/demo/**',
						namespace: scope === Scope.Protected ? 'demo' : undefined,
					}],
				},
				usage: { type: 'declaration' },
			})
		}
		SymbolImport.mergeDependencySymbols(
			source,
			SymbolTable.getDependencyExports(dependency(), 'foreign'),
		)
		const before = SymbolTable.serialize(source.storage.global)
		const exported = SymbolTable.getDependencyExports(source.storage.global, 'package')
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
		const symbols = new SymbolService(new SymbolStorage({}))
		symbols.query(inside, 'function', 'shared').enter({
			data: { scope: Scope.Internal, desc: 'local', data: 'local data' },
			usage: { type: 'declaration' },
		})
		const exported = SymbolTable.getDependencyExports(dependency(), 'package')
		SymbolImport.mergeDependencySymbols(symbols, exported)
		SymbolImport.mergeDependencySymbols(symbols, exported)
		const raw = symbols.storage.global.function!['shared']
		t.assert.equal(symbols.viewFromContext(raw, outside)?.desc, 'local')
		t.assert.equal(symbols.viewFromContext(raw, outside)?.data, 'local data')
		SymbolImport.removeDependencySymbols(symbols, 'package')
		t.assert.equal(symbols.viewFromContext(raw, outside)?.desc, 'local')
	})
	it('removes metadata-only imports and preserves the remaining package', t => {
		const source = new SymbolService(new SymbolStorage({}))
		source.query('file:///dependency/doc', 'item', 'metadata').enter({
			data: { desc: 'documentation' },
		})
		const symbols = new SymbolService(new SymbolStorage({}))
		for (const checksum of ['first', 'second']) {
			SymbolImport.mergeDependencySymbols(
				symbols,
				SymbolTable.getDependencyExports(source.storage.global, checksum),
			)
		}
		SymbolImport.removeDependencySymbols(symbols, 'first')
		t.assert.notEqual(symbols.storage.global.item!['metadata'], undefined)
		SymbolImport.removeDependencySymbols(symbols, 'second')
		t.assert.equal(symbols.storage.global.item!['metadata'], undefined)
	})
	it('exports only public members of a symbol', t => {
		const source = new SymbolService(new SymbolStorage({}))
		source.query(inside, 'test', 'parent').enter({ data: { desc: 'parent' } })
			.member('public', query => query.enter({ data: { scope: Scope.Public } }))
			.member('internal', query => query.enter({ data: { scope: Scope.Internal } }))
		const exported = SymbolTable.getDependencyExports(source.storage.global, 'package')
		const parent = exported['test']!['parent']
		t.assert.deepEqual(Object.keys(parent.members!), ['public'])
	})
})
