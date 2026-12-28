import {
	SymbolIsotopeProvider as Provider,
	SymbolIsotopeScope as Scope,
	SymbolService,
	SymbolStorage,
} from '@spyglassmc/core'
import type { IsotopeScope } from '@spyglassmc/core'
import { describe, it } from 'node:test'

const uri = 'file:///pack/data/demo/function/test.mcfunction'
const outside = 'file:///pack/data/other/function/test.mcfunction'
function add(service: SymbolService, identifier: string, scope: IsotopeScope, overrideLevel = 0) {
	service.query(uri, 'tag', 'test').enterIsotope(identifier, {
		data: {
			source: Provider.Regular,
			scope,
			desc: identifier,
			overrideLevel,
			...(scope < Scope.Internal ? { visibleWithin: [{ glob: '**/demo/**' }] } : {}),
		},
		usage: { type: 'declaration' },
	})
	return service.storage.global.tag!['test']
}

describe('symbol scopes', () => {
	for (const scope of [Scope.Public, Scope.Internal]) {
		it(`shares usages across metadata overrides and restores the remaining description (scope ${scope})`, t => {
			const service = new SymbolService(new SymbolStorage({}))
			add(service, 'first', scope, 1)
			const symbol = add(service, 'second', scope, 7)
			t.assert.equal(service.viewFromContext(symbol, uri)?.declaration?.length, 2)
			t.assert.equal(service.viewFromContext(symbol, uri)?.desc, 'second')
			service.clear({
				predicate: ({ location }) => location.isotopeIdentifier === 'second',
			})
			t.assert.equal(service.viewFromContext(symbol, uri)?.desc, 'first')
			t.assert.equal(service.viewFromContext(symbol, uri)?.declaration?.length, 1)
		})
	}
	it('prefers Internal over Public regardless of their override levels', t => {
		const service = new SymbolService(new SymbolStorage({}))
		add(service, 'public', Scope.Public, 100)
		const symbol = add(service, 'internal', Scope.Internal, -1)
		t.assert.equal(service.viewFromContext(symbol, outside)?.desc, 'internal')
		service.clear({
			predicate: ({ location }) => location.isotopeIdentifier === 'internal',
		})
		t.assert.equal(service.viewFromContext(symbol, outside)?.desc, 'public')
	})
	it('prefers scope before override level, and keeps the first equal scoped priority', t => {
		const service = new SymbolService(new SymbolStorage({}))
		add(service, 'namespace', Scope.Protected, 100)
		add(service, 'private', Scope.Private, 1)
		const symbol = add(service, 'tie', Scope.Private, 1)
		t.assert.equal(service.viewFromContext(symbol, uri)?.desc, 'private')
		t.assert.equal(service.viewFromContext(symbol, outside), undefined)
	})
	it('keeps private symbols hidden after an out-of-scope reference', t => {
		const service = new SymbolService(new SymbolStorage({}))
		const symbol = add(service, 'private', Scope.Private)
		service.query(outside, 'tag', 'test').enter({
			usage: { type: 'reference', followDocScope: true },
		})
		t.assert.equal(service.viewFromContext(symbol, outside), undefined)
	})
	it('defers isotope creation and chained updates until delayed edits commit', t => {
		const service = new SymbolService(new SymbolStorage({}))
		const delayed = service.cloneDelayed()
		delayed.query(uri, 'tag', 'test').enterIsotope('doc', {
			data: { source: Provider.Regular, scope: Scope.Public, desc: 'first' },
			usage: { type: 'declaration' },
		}).enterIsotope('doc', { data: { desc: 'updated' }, usage: { type: 'reference' } })
		t.assert.equal(service.storage.global.tag, undefined)
		delayed.applyDelayedEdits()
		t.assert.equal(
			service.viewFromContext(service.storage.global.tag!['test'], uri)?.desc,
			'updated',
		)
		t.assert.equal(
			service.query(uri, 'tag', 'test').symbolView?.reference?.length,
			1,
		)
		delayed.applyDelayedEdits()
		t.assert.equal(
			service.query(uri, 'tag', 'test').symbolView?.reference?.length,
			1,
		)
	})
	it('does not leak abandoned delayed updates', t => {
		const service = new SymbolService(new SymbolStorage({}))
		const symbol = add(service, 'first', Scope.Public)
		service.cloneDelayed().query(uri, 'tag', 'test').enterIsotope('first', {
			data: { desc: 'abandoned' },
			usage: { type: 'reference' },
		})
		t.assert.equal(service.viewFromContext(symbol, uri)?.desc, 'first')
		t.assert.equal(service.query(uri, 'tag', 'test').symbolView?.reference?.length ?? 0, 0)
	})
})
