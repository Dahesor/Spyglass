import * as core from '@spyglassmc/core'
import { mockProjectData } from '@spyglassmc/core/test/utils.ts'
import * as je from '@spyglassmc/java-edition'
import * as mcdoc from '@spyglassmc/mcdoc'
import * as nbt from '@spyglassmc/nbt'
import { describe, it } from 'node:test'
import { TextDocument } from 'vscode-languageserver-textdocument'

async function checkCalls(body: string, calls: string[]) {
	const root = 'file:///pack/'
	const project = mockProjectData({ roots: [root], ctx: { loadedVersion: '1.21.5' } })
	mcdoc.initialize(project)
	nbt.initialize(project)
	je.mcf.initialize(project, {
		type: 'root',
		children: {
			function: {
				type: 'literal',
				children: {
					name: {
						type: 'argument',
						argument: { type: 'minecraft:function' },
						executable: true,
						children: {
							arguments: {
								type: 'argument',
								argument: { type: 'minecraft:nbt_compound_tag' },
								executable: true,
							},
						},
					},
				},
			},
		},
	}, '1.21.5')
	const { meta } = project
	async function bind(name: string, text: string) {
		const uri = root + 'data/demo/function/' + name + '.mcfunction'
		const doc = TextDocument.create(uri, 'mcfunction', 0, text)
		const ctx = core.BinderContext.create(project, { doc })
		ctx.symbols.contributeAs(
			'uri_binder',
			() => je.binder.uriBinder([uri], core.UriBinderContext.create(project, ctx.symbols)),
		)
		const node = core.file(meta.getParserForLanguageId('mcfunction')!)(
			new core.Source(text),
			core.ParserContext.create(project, { doc }),
		)
		await ctx.symbols.contributeAsAsync('binder', async () => {
			await meta.getBinder(node.type)(core.StateProxy.create(node), ctx)
		})
		return { node, doc }
	}
	await bind('target', body)
	const { node, doc } = await bind('caller', calls.join('\n'))
	const ctx = core.CheckerContext.create(project, { doc })
	await meta.getChecker(node.type)(core.StateProxy.create(node), ctx)
	return ctx.err.dump().map(error => [doc.positionAt(error.range.start).line, error.message])
}

describe('macro function calls', () => {
	it('infers required keys with unrestricted values without @macro', async t => {
		const errors = await checkCalls('$say $(x) $(x) $(y)', [
			'function demo:target {x:1,y:"ok"}',
			'function demo:target {x:1}',
			'function demo:target',
			'function #demo:target',
		])
		t.assert.deepEqual(errors, [
			[1, 'Missing key “y”'],
			[2, 'Function demo:target requires macro arguments'],
		])
	})
	it('uses only the @macro declaration when the body uses other keys', async t => {
		const errors = await checkCalls('#>function demo:target\n# @macro { x: int }\n$say $(y)', [
			'function demo:target {x:1}',
			'function demo:target {x:"wrong"}',
			'function demo:target {x:1,y:1}',
		])
		t.assert.deepEqual(errors, [
			[1, 'Expected an int'],
			[2, 'Unknown key “y”'],
		])
	})
	it('does not infer keys for an explicit empty @macro', async t => {
		const errors = await checkCalls('#>function demo:target\n# @macro {}\n$say $(y)', [
			'function demo:target',
			'function demo:target {}',
		])
		t.assert.deepEqual(errors, [])
	})
})
