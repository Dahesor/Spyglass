import * as core from '@spyglassmc/core'
import { mockProjectData } from '@spyglassmc/core/test/utils.ts'
import { bindDoc, doc as parseDoc } from '@spyglassmc/imp-doc'
import * as mcf from '@spyglassmc/mcfunction'
import { it } from 'node:test'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { argument } from '../../../lib/mcfunction/parser/argument.js'
import { getPatch } from '../../../lib/mcfunction/tree/patch.js'

for (const docFirst of [false, true]) {
	it(`binds tag additions as implementations both inside and outside the doc scope (doc first: ${docFirst})`, async t => {
		const project = mockProjectData()
		mcf.initialize(project)
		const root = 'file:///pack/data/test/function/'
		const home = TextDocument.create(
			root + 'home.mcfunction',
			'mcfunction',
			0,
			'tag @s add myTag',
		)
		const inner = TextDocument.create(
			root + 'folder/inner.mcfunction',
			'mcfunction',
			0,
			'say hi\n#>@private tag myTag balabala',
		)
		const tagTree = getPatch('1.21').children!['tag']!.children!['targets']!.children!
		const add = tagTree['add']!.children!['name']!
		const remove = tagTree['remove']!.children!['name']!
		const bindCommand = (doc: TextDocument, tree = add) => {
			if (!('argument' in tree) || !tree.argument?.type) {
				throw new Error('Expected tag argument patch')
			}
			const parser = argument({
				type: 'argument',
				argument: { ...tree.argument, type: tree.argument.type },
			}, [])!
			const node = parser(new core.Source('myTag'), core.ParserContext.create(project, { doc }))
			if (node === core.Failure || !core.SymbolNode.is(node)) {
				throw new Error('Expected a tag symbol')
			}
			core.binder.symbol(node, core.BinderContext.create(project, { doc }))
			return node
		}
		const declaration = () => {
			const source = new core.Source(inner.getText()).nextLine()
			const node = parseDoc(source, core.ParserContext.create(project, { doc: inner }))
			return bindDoc(node, core.BinderContext.create(project, { doc: inner }))
		}
		if (docFirst) {
			await declaration()
		}
		const homeNode = bindCommand(home)
		if (!docFirst) {
			await declaration()
		}
		bindCommand(inner)
		bindCommand(home, remove)
		const symbols = new core.SymbolService(project.symbolStorage)
		const raw = homeNode.symbol!
		const outside = symbols.viewFromContext(raw, home.uri)!
		t.assert.equal(homeNode.options.usageType, 'implementation')
		t.assert.equal(outside.implementation?.[0].uri, home.uri)
		t.assert.equal(outside.implementation?.length, 1)
		t.assert.equal(outside.definition?.length ?? 0, 0)
		t.assert.equal(outside.declaration?.length ?? 0, 0)
		t.assert.equal(outside.reference?.length, 1)
		t.assert.equal(core.SymbolUtil.getDeclaredLocation(outside), outside.implementation?.[0])
		t.assert.equal(symbols.viewFromContext(raw, inner.uri)?.implementation?.length, 1)
		const completions = core.completer.symbol(
			core.SymbolNode.mock(0, { category: 'tag' }),
			core.CompleterContext.create(project, { doc: home, offset: 0 }),
		)
		t.assert.equal(completions.some(item => item.label === 'myTag'), true)
	})
}
