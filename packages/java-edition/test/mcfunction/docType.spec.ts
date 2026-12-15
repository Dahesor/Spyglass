import * as core from '@spyglassmc/core'
import { mockProjectData, SimpleProject } from '@spyglassmc/core/test/utils.ts'
import { doc as parseDoc } from '@spyglassmc/imp-doc'
import * as je from '@spyglassmc/java-edition'
import * as mcdoc from '@spyglassmc/mcdoc'
import { describe, it } from 'node:test'
import { TextDocument } from 'vscode-languageserver-textdocument'

function parse(text: string) {
	const project = mockProjectData()
	mcdoc.initialize(project)
	je.mcf.initialize(project, { type: 'root', children: {} }, '1.21.5')
	const doc = TextDocument.create(
		'file:///pack/data/demo/function/self.mcfunction',
		'mcfunction',
		0,
		text,
	)
	const ctx = core.ParserContext.create(project, { doc })
	const node = parseDoc(new core.Source(text), ctx)
	core.AstNode.setParents(node)
	return { project, doc, ctx, node }
}

describe('@type', () => {
	for (const newline of ['\n', '\r\n']) {
		for (
			const value of [
				'int',
				'int @ 19..',
				'struct {\n     number: int\n  }',
				'struct {\nnumber: int\n}',
				'int\n @ 19..',
			]
		) {
			it(
				'parses the longest type and leaves prose outside: ' + JSON.stringify([newline, value]),
				t => {
					const text = [
						'#>function demo:self',
						...('@type ' + value).split('\n').map(line => '# ' + line),
						'# This is not part of the mcdoc',
						'# @returns',
					].join(newline)
					const { node, ctx, doc } = parse(text)
					t.assert.deepEqual(ctx.err.errors, [])
					t.assert.deepEqual(node.docDirectives.map(d => d.identifier), ['type', 'returns'])
					const directive = node.docDirectives[0]
					t.assert.equal(directive.argumentNode?.type, 'mcdoc:type')
					t.assert.equal(directive.argumentNode?.children?.[0].parent, directive.argumentNode)
					t.assert.equal(directive.arguments[0].includes('This is not part'), false)
					t.assert.equal(
						node.commentDescription?.includes('This is not part of the mcdoc'),
						true,
					)
					t.assert.equal(
						doc.getText().slice(directive.range.end).startsWith(newline + '# This is not'),
						true,
					)
				},
			)
		}
	}
	it('reports malformed mcdoc at original comment positions', t => {
		const { node, ctx, doc } = parse('#>function demo:self\n# @type struct {\n# number int\n# }')
		t.assert.equal(ctx.err.errors.length > 0, true)
		t.assert.equal(
			ctx.err.errors.some(error => error.range.start === doc.getText().indexOf('int')),
			true,
		)
		t.assert.equal(node.docDirectives[0].argumentNode?.children?.[0].type, 'mcdoc:struct')
	})
	it('falls back to a complete type before an invalid continuation', t => {
		const { node, ctx } = parse('#>function demo:self\n# @type int\n# <\n# Explanation')
		t.assert.deepEqual(ctx.err.errors, [])
		t.assert.equal(node.docDirectives[0].arguments[0], 'int')
		t.assert.equal(node.commentDescription, ' <\n Explanation')
	})
	it('diagnoses trailing input on the directive line', t => {
		const { ctx, doc } = parse('#>function demo:self\n# @type int invalid')
		t.assert.equal(ctx.err.errors.length, 1)
		t.assert.equal(ctx.err.errors[0].range.start, doc.getText().indexOf('invalid'))
	})
	it('colors nested types at original comment positions', t => {
		const { node, project, doc } = parse(
			'#>function demo:self\n# @type struct {\n# number: int\n# }',
		)
		const tokens = core.colorizer.fallback(
			node,
			core.ColorizerContext.create(project, { doc, range: node.range }),
		)
		const start = doc.getText().indexOf('int')
		t.assert.equal(
			tokens.some(token =>
				token.range.start === start && token.range.end === start + 3 && token.type === 'type'
			),
			true,
		)
	})
})

describe('embedded mcdoc references', () => {
	for (const newline of ['\n', '\r\n']) {
		it('binds paths from the root ' + JSON.stringify(newline), async t => {
			const project = mockProjectData()
			mcdoc.initialize(project)
			je.mcf.initialize(project, { type: 'root', children: {} }, '1.21.5')
			const uri = 'file:///data/demo/function/self.mcfunction'
			const content = [
				'#>function demo:self',
				'#@type ::java::util::text::Textd',
				'#@type RootType',
				'#@type java::util::text::Text',
				'#@type ::java::util::text::Text',
				'#@type RootType<MissingArg>',
				'#@type missing::Thing',
				'#@macro {',
				'#  valid: ::RootType,',
				'#  nested: [java::util::text::Typo],',
				'#}',
			].join(newline)
			const files = new SimpleProject(project.meta, [
				{ uri, content },
				{ uri: 'file:///java/util/text.mcdoc', content: 'struct Text {}' },
				{ uri: 'file:///mod.mcdoc', content: 'struct RootType {}' },
			])
			files.parse()
			await files.bind()
			const errors = files.dumpState(['nodes']).nodes[uri].binderErrors ?? []
			const diagnostics = errors.map(
				e => [e.severity, content.slice(e.range.start, e.range.end)],
			)
			t.assert.deepEqual(diagnostics, [
				[core.ErrorSeverity.Warning, 'java::util::text::Textd'],
				[core.ErrorSeverity.Warning, 'MissingArg'],
				[core.ErrorSeverity.Warning, 'missing::Thing'],
				[core.ErrorSeverity.Warning, 'java::util::text::Typo'],
			])
		})
	}
})

describe('@macro', () => {
	for (const newline of ['\n', '\r\n']) {
		it(
			'parses an implicit struct at its original comment positions ' + JSON.stringify(newline),
			t => {
				const text = [
					'#>function demo:self',
					'#@macro {',
					'#    value: int',
					'#}',
					'# Description',
					'#@returns',
				].join(newline)
				const { node, ctx, project, doc } = parse(text)
				t.assert.deepEqual(ctx.err.errors, [])
				t.assert.deepEqual(node.docDirectives.map(d => d.identifier), ['macro', 'returns'])
				const argument = node.docDirectives[0].argumentNode
				t.assert.equal(argument?.type, 'mcdoc:struct')
				t.assert.deepEqual(
					argument?.range,
					core.Range.create(text.indexOf('{'), text.indexOf('}') + 1),
				)
				t.assert.equal(node.commentDescription, ' Description')
				const start = text.indexOf('int')
				const tokens = core.colorizer.fallback(
					node,
					core.ColorizerContext.create(project, { doc, range: node.range }),
				)
				t.assert.equal(
					tokens.some(token =>
						token.type === 'type' && token.range.start === start
						&& token.range.end === start + 3
					),
					true,
				)
			},
		)
	}
	it('accepts an explicit struct and nested mcdoc types', t => {
		const { ctx } = parse(
			'#>function demo:self\n#@macro struct { nested: struct { list: [int] } }',
		)
		t.assert.deepEqual(ctx.err.errors, [])
	})
	for (const path of ['::java::world::item::ItemStack', 'example::Unknown', 'LocalType']) {
		it('accepts the mcdoc path ' + path, t => {
			const { node, ctx } = parse('#>function demo:self\n#@macro ' + path)
			t.assert.deepEqual(ctx.err.errors, [])
			t.assert.equal(node.docDirectives[0].argumentNode?.type, 'mcdoc:type/reference')
		})
	}
	for (const value of ['int', '[int]', '{}[key]']) {
		it('rejects a non-struct root ' + value, t => {
			const { ctx } = parse('#>function demo:self\n#@macro ' + value)
			t.assert.equal(ctx.err.errors.length > 0, true)
		})
	}
})
