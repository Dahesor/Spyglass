import { describe, it } from 'node:test'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { LocalSymbol, Range, StateProxy, SymbolService, SymbolStorage } from '../../lib/index.js'
import type { AstNode } from '../../lib/index.js'

describe('GlobalSymbol', () => {
	it('recognizes local tables and newly created maps through different state proxies', t => {
		const util = new SymbolService(new SymbolStorage())
		const doc = TextDocument.create('file:///test.mcfunction', 'mcfunction', 0, '')
		const node: AstNode = { type: 'file', range: Range.create(0) }
		node.locals = LocalSymbol.createTable()
		const proxy = StateProxy.create(node)
		LocalSymbol.queryInsideScope(util, { doc, node: proxy }, 1, 'function', 'demo:test').enter({
			contribution: { data: { target: 'demo:target' } },
			usage: { type: 'declaration' },
		})
		const secondProxy = StateProxy.create(node)
		util.query({ doc, node: secondProxy }, 'function', 'demo:test').enter({
			usage: { type: 'reference' },
		})
		const symbol = node.locals!.function!['demo:test']
		t.assert.deepEqual(symbol.contributions[0].data, { target: 'demo:target' })
		t.assert.equal(util.viewFromContext(symbol, doc.uri)?.reference?.length, 1)
		t.assert.equal(util.storage.global.function, undefined)
	})
})
