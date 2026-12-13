import * as core from '@spyglassmc/core'
import { mockProjectData, mockResourceLocation } from '@spyglassmc/core/test/utils.ts'
import { localeQuote, localize } from '@spyglassmc/locales'
import { describe, it, type TestContext } from 'node:test'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { matchesVisibility } from '../../core/lib/symbol/util/visibility.js'
import { docDirective as colorDirective } from '../lib/colorizer/doc.js'
import { completeDoc } from '../lib/completer/doc.js'
import { entry, initialize } from '../lib/index.js'
import type { DocDirectiveNode, DocNode } from '../lib/node/doc.js'
import type {
	DocDirective,
	DocDirectiveHandlerContext,
	DocDirectiveParserContext,
	DocDirectiveSuggestCtx,
} from '../lib/parser/doc.js'
import {
	bindDoc,
	DefaultDocDirective,
	doc as parseDoc,
	getDirectiveDescription,
	registerDocDirective,
} from '../lib/parser/doc.js'
import { ReturnsDirective } from '../lib/parser/doc/directives.js'

const root = 'file:///pack/data/demo/function/'

describe('score doc target', () => {
	for (
		const [input, expected] of [
			['$ho|', '$holder'],
			['$holder |', 'coins'],
			['$holder\t|', undefined],
			['$holder  |', undefined],
			['$holder |coins', 'coins'],
			['$holder co|ins', 'coins'],
			['$holder coins|', 'coins'],
			['$holder coins |description', undefined],
			['$holder\n# |comment', undefined],
		] as const
	) {
		it(`completes the correct score parameter: ${JSON.stringify(input)}`, t => {
			const project = mockProjectData()
			initialize(project)
			const marked = 'say hi\n#> score ' + input
			const offset = marked.indexOf('|')
			const text = marked.replace('|', '')
			const doc = TextDocument.create(root + 'doc.mcfunction', 'mcfunction', 0, text)
			const node = parseDoc(
				new core.Source(text).skip(text.indexOf('#>')),
				core.ParserContext.create(project, { doc }),
			)
			const ctx = core.CompleterContext.create(project, { doc, offset })
			ctx.symbols.query(doc, 'objective', 'coins').enter({ usage: { type: 'declaration' } })
			ctx.symbols.query(doc, 'score_holder', '$holder').enter({ usage: { type: 'declaration' } })
			const items = completeDoc(node, ctx)
			t.assert.deepEqual(items.map(item => item.label), expected ? [expected] : [])
		})
	}
	for (const suffix of ['', ' coins', '\tcoins', ' coins description']) {
		it(`accepts an optional objective: ${JSON.stringify(suffix)}`, (t: TestContext) => {
			const project = mockProjectData()
			initialize(project)
			const text = 'say hi\n#> score $holder' + suffix + '\n# Description'
			const doc = TextDocument.create(root + 'doc.mcfunction', 'mcfunction', 0, text)
			const ctx = core.ParserContext.create(project, { doc })
			const node = parseDoc(new core.Source(text).skip(text.indexOf('#>')), ctx)
			t.assert.deepEqual(ctx.err.errors, [])
			t.assert.equal(node.valid, true)
			t.assert.deepEqual(
				node.fields.map(field => {
					t.assert.ok(core.SymbolNode.is(field))
					return [field.value, field.options.category]
				}),
				suffix
					? [['$holder', 'score_holder'], ['coins', 'objective']]
					: [['$holder', 'score_holder']],
			)
		})
	}
})

describe('within visibility parameters', () => {
	for (
		const [source, scopes, path] of [
			['foo/bar', [
				'@private',
				'@private within %parent',
				'@private within demo:foo',
				'@protected within %parent',
			], 'foo'],
			['foo/bar', ['@private within %parent/sub', '@private within demo:foo/sub'], 'foo/sub'],
			['foo/bar', [
				'@private within %parent/%parent',
				'@private within %parent/%parent/%parent',
				'@private within demo:',
			], ''],
			['bar', ['@private', '@private within %parent', '@private within demo:'], ''],
		] as const
	) {
		it(`resolves equivalent parent scopes for ${source} to demo:${path}`, (t: TestContext) => {
			let expected: core.IsotopeVisibility[] | undefined
			for (const scope of scopes) {
				const env = setup()
				env.project.meta.resolveResourceLocation = uri => {
					const match = /\/data\/([^/]+)\/[^/]+\/(.+)\.[^.]+$/.exec(uri)
					return match
						? { isTag: false, namespace: match[1], path: match[2].split('/') }
						: undefined
				}
				t.assert.deepEqual(
					env.declaration(
						root + source + '.mcfunction',
						'',
						`say hi\n#> objective coins\n#${scope}`,
					)
						.errors,
					[],
				)
				const rules = env.raw().scopes?.restricted?.[0].visibleWithin
				expected ??= rules
				t.assert.deepEqual(rules, expected, scope)
				for (const pack of ['pack', 'other-pack']) {
					for (const type of ['function', 'predicate', 'loot_table']) {
						for (
							const candidate of [path || 'any', `${path ? path + '/' : ''}nested/child`]
						) {
							t.assert.ok(
								env.view(`file:///${pack}/data/demo/${type}/${candidate}.json`),
								`${scope}: ${type}/${candidate}`,
							)
						}
						t.assert.equal(
							env.view(`file:///${pack}/data/other/${type}/${path || 'any'}.json`),
							undefined,
						)
						if (path) {
							t.assert.equal(
								env.view(`file:///${pack}/data/demo/${type}/${path}suffix.json`),
								undefined,
							)
							t.assert.equal(
								env.view(`file:///${pack}/data/demo/${type}/outside.json`),
								undefined,
							)
						}
					}
				}
			}
		})
	}
	for (const modifier of ['private', 'protected']) {
		for (
			const [scope, allowed, denied] of [
				[
					'other',
					'file:///pack/data/other/function/any.mcfunction',
					root + 'outside.mcfunction',
				],
				['demo:bar', root + 'bar.mcfunction', root + 'barley.mcfunction'],
				[
					'demo:bar/path',
					root + 'bar/path/child.mcfunction',
					root + 'bar/paths/child.mcfunction',
				],
				['"**/allowed/**"', root + 'allowed/child.mcfunction', root + 'outside.mcfunction'],
				['%parent', root + 'folder/child.mcfunction', root + 'outside.mcfunction'],
				[
					'%parent/%parent',
					root + 'outside.mcfunction',
					'file:///pack/data/other/function/a.mcfunction',
				],
				[
					'%parent/sub',
					root + 'folder/sub/child.mcfunction',
					root + 'folder/submarine.mcfunction',
				],
			]
		) {
			it(`${modifier} within ${scope} replaces the default scope and retains self`, (t: TestContext) => {
				const env = setup()
				env.project.meta.resolveResourceLocation = uri =>
					mockResourceLocation(uri.replace(/\.mcfunction$/, ''))
				const self = root + 'folder/self.mcfunction'
				const { errors } = env.declaration(
					self,
					'',
					`say hi\n#> objective coins\n#@${modifier} within ${scope}`,
				)
				t.assert.deepEqual(errors, [])
				t.assert.ok(env.view(self))
				t.assert.ok(env.view(allowed))
				t.assert.equal(env.view(denied), undefined)
			})
		}
		for (
			const scope of [
				'foo:bar/%parent',
				'%parent/foo/%parent',
				'"unterminated',
				'foo bar',
				'**/foo/**',
				'',
			]
		) {
			it(`${modifier} rejects ${JSON.stringify(scope)}`, (t: TestContext) => {
				const env = setup()
				const self = root + 'folder/self.mcfunction'
				const { errors } = env.declaration(
					self,
					'',
					`say hi\n#> objective coins\n#@${modifier} within ${scope}`,
				)
				t.assert.ok(errors.length)
				t.assert.ok(env.view(self))
				t.assert.equal(env.view(root + 'folder/other.mcfunction'), undefined)
			})
		}
		for (const newline of ['\n', '\r\n']) {
			it(`${modifier} completes and colors scopes with ${JSON.stringify(newline)}`, (t: TestContext) => {
				const project = mockProjectData()
				initialize(project)
				project.meta.resolveResourceLocation = mockResourceLocation
				const inspect = (argument: string) => {
					const text = `#>function demo:folder/self${newline}#@${modifier} ${argument}`
					const doc = TextDocument.create(
						root + 'folder/self.mcfunction',
						'mcfunction',
						0,
						text,
					)
					const node = parseDoc(
						new core.Source(text),
						core.ParserContext.create(project, { doc }),
					)
					return {
						items: completeDoc(
							node,
							core.CompleterContext.create(project, { doc, offset: text.length }),
						),
						tokens: colorDirective(
							node.docDirectives[0],
							core.ColorizerContext.create(project, { doc }),
						).map(token => [text.slice(token.range.start, token.range.end), token.type]),
					}
				}
				t.assert.deepEqual(inspect('').items.map(item => item.label), ['within'])
				t.assert.deepEqual(inspect('').tokens, [[`@${modifier}`, 'docDirective']])
				const items = inspect('within ').items
				t.assert.deepEqual(items.map(item => item.label), ['""', '%parent', 'THIS NAMESPACE'])
				t.assert.equal(items[2].insertText, 'demo:')
				project.meta.resolveResourceLocation = undefined
				t.assert.equal(inspect('within ').items[2].insertText, 'minecraft:')
				t.assert.ok(
					inspect('within %parent/%parent').tokens.some(([text, type]) =>
						text === '%parent' && type === 'literal'
					),
				)
				t.assert.ok(
					inspect('within "**/foo/**"').tokens.some(([text, type]) =>
						text === '"**/foo/**"' && type === 'string'
					),
				)
				project.meta.resolveResourceLocation = mockResourceLocation
				new core.SymbolService(project.symbolStorage).query(
					root + 'x.mcfunction',
					'function',
					'demo:folder/child',
				).enter({ usage: { type: 'definition' } })
				t.assert.deepEqual(inspect('within demo:').items.map(item => item.label), ['""'])
				t.assert.deepEqual(inspect('within %parent/').items.map(item => item.label), [
					'""',
					'%parent/%parent',
				])
			})
		}
	}
	for (
		const rules of [[{ namespace: 'demo', path: 'bar' }], [{ namespace: 'demo', path: 'bar' }, {
			glob: 'never',
		}]]
	) {
		it('includes the exact resource path and children in both visibility matcher paths', t => {
			for (const path of ['bar', 'bar/child', 'barley']) {
				t.assert.equal(
					matchesVisibility(rules, root + path + '.mcfunction', {
						namespace: 'demo',
						path: path.split('/'),
					}),
					path !== 'barley',
				)
			}
		})
	}
})

describe('function header placement', () => {
	for (const newline of ['\n', '\r\n']) {
		for (
			const [prefix, expected] of [
				[['', ' \t', '\t# license', '# comment containing #>', ''], true],
				[['help', '', '# comment'], false],
				[['#> function demo:self', '', '# comment'], false],
				[['#> objective coins', '# description'], false],
			] as const
		) {
			it(`checks the header after ${JSON.stringify(prefix.join(newline))}`, (t: TestContext) => {
				const project = mockProjectData()
				initialize(project)
				const text = [...prefix, '  #> demo:self'].join(newline)
				const doc = TextDocument.create(root + 'self.mcfunction', 'mcfunction', 0, text)
				const parser = entry({
					type: 'root',
					children: { help: { type: 'literal', executable: true } },
				}, () => undefined)
				const file = parser(new core.Source(text), core.ParserContext.create(project, { doc }))
				t.assert.ok(file && file !== core.Failure)
				const block = file.children.at(-1)
				t.assert.ok(block?.type === 'mcfunction:doc')
				t.assert.equal(block.isFunctionHeader, expected)
				t.assert.equal(block.isImplicitFunction, expected)
				t.assert.equal(block.valid, expected)
			})
		}
	}
})

describe('function header completion', () => {
	for (const modifier of ['private', 'protected']) {
		it(`matches parent fragments in ${modifier} scopes`, (t: TestContext) => {
			const project = mockProjectData()
			initialize(project)
			const labels = (value: string) => {
				const text = `#>function demo:folder/self\n#@${modifier} within ${value}`
				const doc = TextDocument.create(root + 'folder/self.mcfunction', 'mcfunction', 0, text)
				const node = parseDoc(
					new core.Source(text),
					core.ParserContext.create(project, { doc }),
				)
				return completeDoc(
					node,
					core.CompleterContext.create(project, { doc, offset: text.length }),
				).map(item => item.label)
			}
			for (const fragment of ['p', 'a', 'r', 'e', 'n', 't', 'ar', 'rent', '%pa']) {
				for (const prefix of ['', '%parent/']) {
					t.assert.ok(labels(prefix + fragment).includes(prefix + '%parent'))
				}
			}
			for (const value of ['foo/a', 'demo:a', '%parent/foo/a', 'xyz', '"a"']) {
				t.assert.equal(labels(value).some(label => label.includes('%parent')), false)
			}
		})
	}
	function complete(
		marked: string,
		project = mockProjectData(),
		uri = root + 'folder/self.mcfunction',
		symbols = new core.SymbolService(project.symbolStorage),
	) {
		initialize(project)
		class RequiredDirective extends DefaultDocDirective {
			override readonly identifier = 'required'
			override readonly hasMandatoryArgument = true
		}
		registerDocDirective(project.meta, new RequiredDirective())
		const offset = marked.indexOf('|')
		const text = marked.replace('|', '')
		const doc = TextDocument.create(uri, 'mcfunction', 0, text)
		const node = parseDoc(new core.Source(text), core.ParserContext.create(project, { doc }))
		return completeDoc(node, core.CompleterContext.create(project, { doc, offset, symbols }))
	}
	for (const marked of ['#>|', '#>   |', '#>@private |', '#>@private @chatonly |']) {
		it('puts THIS and function before usable inline directives: ' + marked, t => {
			const items = complete(marked)
			t.assert.deepEqual(items.slice(0, 2).map(item => item.label), ['THIS', 'function'])
			t.assert.equal(items[0].insertText, 'demo:folder/self')
			t.assert.equal(items[0].sortText! < items[1].sortText!, true)
			t.assert.equal(items.some(item => item.label === '@override'), true)
			t.assert.equal(items.some(item => item.label === '@private'), true)
			t.assert.equal(
				items.some(item => item.label === '@chatonly'),
				false,
			)
			t.assert.equal(items.some(item => item.label === '@required'), false)
			t.assert.equal(items.some(item => item.label === '@result'), false)
			t.assert.equal(
				items.filter(item => item.label.startsWith('@')).every(item =>
					item.sortText! > items[1].sortText!
				),
				true,
			)
		})
	}
	for (
		const marked of ['#>function |', '#>function demo:|', '#>demo:|', '#>@private function |']
	) {
		it('only suggests the current function in header arguments: ' + marked, t => {
			const items = complete(marked)
			t.assert.deepEqual(items.map(item => item.label), ['THIS'])
			t.assert.equal(items[0].insertText, 'demo:folder/self')
		})
	}
	for (const marked of ['#>@|', '#>@p|', '#>@private @|']) {
		it('offers directives immediately after @: ' + marked, t => {
			const labels = complete(marked).map(item => item.label)
			t.assert.equal(labels.includes('@protected'), true)
			t.assert.equal(labels.includes('@chatonly'), false)
			t.assert.equal(labels.includes('@private'), true)
		})
	}
	for (const marked of ['#>|', '#>@|', '#>@pr|ivate', '#>@private @|']) {
		it('fills the implicit function header: ' + marked, t => {
			const item = complete(marked).find(item => item.label === '@protected')!
			const text = marked.replace('|', '')
			t.assert.equal(
				text.slice(0, item.range.start) + item.insertText + text.slice(item.range.end),
				(marked.includes('@private @') ? '#>@private ' : '#>')
					+ '@protected demo:folder/self',
			)
		})
	}
	for (
		const marked of [
			'#>@pr|ivate demo:folder/self',
			'#>@pr|ivate function demo:folder/self',
			'#>@pr|ivate @public',
		]
	) {
		it('preserves existing header content: ' + marked, t => {
			const item = complete(marked).find(item => item.label === '@protected')!
			t.assert.equal(item.insertText ?? item.label, '@protected')
		})
	}
	it('does not visit unrelated functions in a large symbol table', t => {
		const project = mockProjectData()
		for (let i = 0; i < 2000; i++) {
			new core.SymbolService(project.symbolStorage).query(
				root + `other${i}.mcfunction`,
				'function',
				`demo:other${i}`,
			).enter({
				usage: { type: 'definition', fromFile: true },
			})
		}
		const currentUri = root + 'folder/self.mcfunction'
		new core.SymbolService(project.symbolStorage).query(
			currentUri,
			'function',
			'demo:custom/self',
		).enter({
			usage: { type: 'definition', fromFile: true },
		})
		for (const symbol of Object.values(project.symbolStorage.global.function!)) {
			if (symbol.identifier !== 'demo:custom/self') {
				Object.defineProperty(symbol, 'scopes', {
					get() {
						throw new Error('Unrelated function visited')
					},
				})
			}
		}
		const symbols = new core.SymbolService(project.symbolStorage)
		symbols.getScopedSymbols = () => {
			throw new Error('Global completion pool requested')
		}
		const items = complete('#>function |', project, currentUri, symbols)
		t.assert.deepEqual(items.map(item => item.label), ['THIS'])
		t.assert.equal(items[0].insertText, 'demo:custom/self')
	})
	it('does not inspect unrelated directive subtrees when completing header arguments', t => {
		const project = mockProjectData()
		initialize(project)
		const text = '#>function \n' + '# @chatonly\n'.repeat(2048)
		const doc = TextDocument.create(root + 'self.mcfunction', 'mcfunction', 0, text)
		const node = parseDoc(new core.Source(text), core.ParserContext.create(project, { doc }))
		let rangesRead = 0
		for (const directive of node.docDirectives) {
			const range = directive.range
			Object.defineProperty(directive, 'range', {
				get() {
					rangesRead++
					return range
				},
			})
			for (const key of ['docDirectives', 'argumentSuggestions']) {
				Object.defineProperty(directive, key, {
					get() {
						throw new Error('Unrelated directive inspected')
					},
				})
			}
		}
		const items = completeDoc(node, core.CompleterContext.create(project, { doc, offset: 11 }))
		t.assert.deepEqual(items.map(item => item.label), ['THIS'])
		t.assert.equal(rangesRead < 50, true)
	})
})
function setup() {
	const project = mockProjectData()
	project.meta.resolveResourceLocation = mockResourceLocation
	initialize(project)
	function declaration(uri: string, modifier = '@private', sourceText?: string) {
		const text = sourceText ?? `say hi\n#> ${modifier} objective coins 金币`
		const doc = TextDocument.create(uri, 'mcfunction', 0, text)
		const src = new core.Source(text).skip(text.indexOf('#>'))
		const parserCtx = core.ParserContext.create(project, { doc })
		const node = parseDoc(src, parserCtx)
		const ctx = core.BinderContext.create(project, { doc })
		ctx.symbols.contributeAs('binder', () => bindDoc(node, ctx))
		return { node, errors: [...parserCtx.err.errors, ...ctx.err.errors] }
	}
	function command(uri: string, type: 'definition' | 'reference' = 'definition') {
		const doc = TextDocument.create(uri, 'mcfunction', 0, 'coins')
		const node = core.SymbolNode.mock(0, { category: 'objective', usageType: type })
		node.value = 'coins'
		const ctx = core.BinderContext.create(project, { doc })
		ctx.symbols.contributeAs('binder', () => core.binder.symbol(node, ctx))
		return node
	}
	const raw = () => project.symbolStorage.global.objective!['coins']
	const view = (uri: string) =>
		core.SymbolUtil.viewFromContext(raw(), uri, project.symbolStorage.resolveResourceLocation)
	return { project, declaration, command, raw, view }
}

describe('doc access and command usages', () => {
	for (
		const [modifiers, scope] of [
			['@public @internal @protected @private @local', 'public'],
			['@local @private @protected @internal @public', 'public'],
			['@internal @protected @private @local', 'internal'],
			['@local @private @protected @internal', 'internal'],
		] as const
	) {
		it(`resolves ${modifiers} to one ${scope} isotope`, t => {
			const env = setup()
			t.assert.deepEqual(env.declaration(root + 'doc.mcfunction', modifiers).errors, [])
			const scopes = env.raw().scopes!
			t.assert.equal(scopes[scope]?.length, 1)
			t.assert.equal(scopes[scope === 'public' ? 'internal' : 'public']?.length ?? 0, 0)
			t.assert.equal(scopes.restricted?.length ?? 0, 0)
		})
	}
	const { Private, Protected } = core.SymbolIsotopeScope
	for (
		const [privateScopes, protectedScopes, expected] of [
			[['a', 'b', 'a'], [], [[Private, ['a', 'b']]]],
			[[], ['b', 'a', 'b'], [[Protected, ['b', 'a']]]],
			[['a', 'b', 'a'], ['b', 'a'], [[Protected, ['b', 'a']]]],
			[['a', 'b'], ['b', 'c'], [[Private, ['a', 'b']], [Protected, ['b', 'c']]]],
		] as const
	) {
		it(`merges private [${privateScopes}] and protected [${protectedScopes}]`, t => {
			const env = setup()
			const uri = root + 'doc.mcfunction'
			const text = [
				'say hi',
				'#> @override objective coins Description',
				...privateScopes.map(ns => `# @private within ${ns}`),
				...protectedScopes.map(ns => `# @protected within ${ns}`),
				'# @local',
			].join('\n')
			t.assert.deepEqual(env.declaration(uri, '', text).errors, [])
			const isotopes = env.raw().scopes!.restricted!
			t.assert.equal(isotopes.length, expected.length)
			for (const [scope, namespaces] of expected) {
				const isotope = isotopes.find(isotope => isotope.scope === scope)!
				t.assert.equal(isotope.overrideLevel, 1)
				t.assert.equal(isotope.desc, ' Description')
				t.assert.equal(isotope.visibleWithin?.length, namespaces.length + 1)
				t.assert.deepEqual(
					isotope.visibleWithin?.filter(rule => rule.namespace),
					namespaces.map(namespace => ({ namespace })),
				)
				t.assert.deepEqual(isotope.visibleWithin?.filter(rule => rule.glob), [{ glob: uri }])
			}
		})
	}
	it('binds explicit global declarations independently of a same-named local declaration', async t => {
		const env = setup()
		const text = '#> demo:doc\n#> @local objective coins Local\n#> @public objective coins Public'
		const doc = TextDocument.create(root + 'doc.mcfunction', 'mcfunction', 0, text)
		const node = core.file(entry({ type: 'root' }, () => undefined))(
			new core.Source(text),
			core.ParserContext.create(env.project, { doc }),
		)
		const ctx = core.BinderContext.create(env.project, { doc })
		await env.project.meta.getBinder(node.type)(node, ctx)
		t.assert.deepEqual(ctx.err.errors, [])
		t.assert.equal(
			core.SymbolUtil.viewFromContext(node.locals?.objective?.['coins'], doc.uri)?.desc,
			' Local',
		)
		t.assert.equal(env.view(root)?.desc, ' Public')
	})

	it('shares usages between public doc overrides and restores metadata after deleting the winning doc', t => {
		const env = setup()
		env.declaration(root + 'first.mcfunction', '')
		const second = root + 'second.mcfunction'
		env.declaration(
			second,
			'',
			'say hi\n#> @override objective coins Override documentation',
		)
		t.assert.equal(env.raw().scopes?.public?.[0].overrideLevel, 1)
		env.command(root + 'command.mcfunction')
		t.assert.equal(env.raw().scopes?.public?.length, 2)
		t.assert.equal(env.view(root)?.desc, ' Override documentation')
		t.assert.equal(env.view(root)?.declaration?.length, 2)
		t.assert.equal(env.view(root)?.implementation?.length, 1)
		new core.SymbolService(env.project.symbolStorage).clear({
			uri: second,
			contributor: 'binder',
		})
		t.assert.equal(env.view(root)?.desc, ' 金币')
		t.assert.equal(env.view(root)?.declaration?.length, 1)
		t.assert.equal(env.view(root)?.implementation?.length, 1)
	})
	for (
		const [inline, block, level] of [
			['@private @override', '', 1],
			['', '\n# @override 0\n# @private', 0],
			['@private', '\n# @override', 1],
			['@private', '\n# @override +2', 2],
			['@override', '\n# @private', 1],
			['', '\n# @override -5\n# @private', -5],
		] as const
	) {
		it(`applies the override level alongside private visibility: ${inline}${block}`, t => {
			const env = setup()
			const uri = root + 'folder/doc.mcfunction'
			const { errors } = env.declaration(uri, '', `say hi\n#> ${inline} objective coins${block}`)
			t.assert.deepEqual(errors, [])
			t.assert.equal(env.raw().scopes?.restricted?.[0].overrideLevel, level)
			t.assert.equal(env.view(root + 'outside.mcfunction'), undefined)
		})
	}
	it('leaves the token after inline @override for the doc target parser', t => {
		const env = setup()
		const { node } = env.declaration(root + 'doc.mcfunction', '@override -2')
		t.assert.deepEqual(node.docDirectives[0].arguments, [])
		t.assert.equal(node.directive.value, '-2')
	})
	for (const argument of ['abc', '2 extra', '1e999', '2.5', '2.0', '1e2']) {
		it(`reports an invalid override level: ${argument}`, t => {
			const env = setup()
			const { errors } = env.declaration(
				root + 'doc.mcfunction',
				'',
				`say hi\n#> objective coins\n# @override ${argument}`,
			)
			t.assert.equal(errors.length, 1)
			t.assert.equal(env.raw().scopes?.public?.[0].overrideLevel, undefined)
		})
	}
	it('keeps multiple Internal declarations in one shared facet ahead of Public', t => {
		const env = setup()
		env.declaration(root + 'public.mcfunction', '@public')
		env.declaration(root + 'internal1.mcfunction', '@internal')
		env.declaration(root + 'internal2.mcfunction', '@internal')
		env.command(root + 'command.mcfunction')
		t.assert.equal(env.raw().scopes?.internal?.length, 2)
		t.assert.equal(env.raw().scopes?.public?.length, 1)
		t.assert.equal(env.view(root)?.declaration?.length, 2)
		t.assert.equal(env.view(root)?.implementation?.length, 1)
	})
	for (const docFirst of [false, true]) {
		it(`routes JSON references to their doc facet independent of binding order (doc first: ${docFirst})`, t => {
			const env = setup()
			const doc = TextDocument.create(root + 'private/use.json', 'json', 0, 'demo:value')
			const reference = () => {
				const node = core.ResourceLocationNode.mock(core.Range.create(0, 10), {
					category: 'function',
					usageType: 'reference',
				})
				node.namespace = 'demo'
				node.path = ['value']
				core.binder.resourceLocation(node, core.BinderContext.create(env.project, { doc }))
			}
			const declaration = () =>
				env.declaration(
					root + 'private/doc.mcfunction',
					'@private',
					'say hi\n#> @private function demo:value Documentation',
				)
			if (docFirst) {
				declaration()
				reference()
			} else {
				reference()
				declaration()
			}
			const raw = env.project.symbolStorage.global.function!['demo:value']
			const resolve = env.project.symbolStorage.resolveResourceLocation
			t.assert.equal(
				core.SymbolUtil.viewFromContext(raw, doc.uri, resolve)?.reference?.length,
				1,
			)
			t.assert.equal(
				core.SymbolUtil.viewFromContext(raw, root + 'outside.json', resolve),
				undefined,
			)
		})
	}
	it('uses directive-provided visibility alternatives instead of deriving a folder in the target', t => {
		const env = setup()
		class CustomPrivate extends DefaultDocDirective {
			override readonly identifier = 'private'
			override readonly isAccessModifier = true
			override modifyAccess() {
				return {
					visibility: core.SymbolIsotopeScope.Private,
					overrideLevel: 7,
					visibleWithin: [{ glob: '**/allowed/**' }, { glob: '**/second/**' }],
				}
			}
		}
		registerDocDirective(env.project.meta, new CustomPrivate())
		t.assert.deepEqual(env.declaration(root + 'source/doc.mcfunction').errors, [])
		t.assert.equal(env.raw().scopes?.restricted![0].scope, core.SymbolIsotopeScope.Private)
		t.assert.equal(env.raw().scopes?.restricted![0].overrideLevel, 7)
		t.assert.notEqual(env.view(root + 'allowed/use.mcfunction'), undefined)
		t.assert.notEqual(env.view(root + 'second/use.mcfunction'), undefined)
		t.assert.equal(env.view(root + 'source/use.mcfunction'), undefined)
	})
	it('uses directive-provided namespace access', t => {
		const env = setup()
		class NamespaceAccess extends DefaultDocDirective {
			override readonly identifier = 'private'
			override readonly isAccessModifier = true
			override modifyAccess() {
				return {
					visibility: core.SymbolIsotopeScope.Protected,
					visibleWithin: [{ namespace: 'demo' }],
				}
			}
		}
		registerDocDirective(env.project.meta, new NamespaceAccess())
		t.assert.deepEqual(env.declaration(root + 'doc.mcfunction').errors, [])
		t.assert.deepEqual(env.raw().scopes?.restricted![0].visibleWithin, [{ namespace: 'demo' }])
		t.assert.equal(env.raw().scopes?.restricted![0].scope, core.SymbolIsotopeScope.Protected)
		t.assert.notEqual(env.view(root + 'use.mcfunction'), undefined)
		t.assert.equal(env.view('file:///pack/data/other/function/use.mcfunction'), undefined)
	})
	it('exports protected declarations while restricting consumers to the declaring namespace', t => {
		const env = setup()
		t.assert.deepEqual(env.declaration(root + 'doc.mcfunction', '@protected').errors, [])
		t.assert.deepEqual(env.raw().scopes?.restricted?.[0].visibleWithin, [{ namespace: 'demo' }])
		const exported = core.SymbolTable.getDependencyExports(
			env.project.symbolStorage.global,
			'dependency',
		)
		const symbol = exported.objective!['coins']
		t.assert.notEqual(
			core.Isotope.selectIsotope(
				symbol,
				'file:///consumer/data/demo/function/use.mcfunction',
				mockResourceLocation,
			),
			undefined,
		)
		t.assert.equal(
			core.Isotope.selectIsotope(
				symbol,
				'file:///consumer/data/other/function/use.mcfunction',
				mockResourceLocation,
			),
			undefined,
		)
	})
	for (const commandsFirst of [false, true]) {
		it(`private declaration scopes commands to its folder (commands first: ${commandsFirst})`, t => {
			const env = setup()
			const inside = root + 'private/one.mcfunction'
			const child = root + 'private/sub/two.mcfunction'
			const outside = root + 'private_other/three.mcfunction'
			const commands = () => {
				env.command(inside)
				env.command(child)
				env.command(outside)
			}
			if (commandsFirst) {
				commands()
			}
			t.assert.deepEqual(env.declaration(root + 'private/doc.mcfunction').errors, [])
			if (!commandsFirst) {
				commands()
			}
			t.assert.equal(env.view(inside)?.declaration?.length, 1)
			t.assert.equal(env.view(inside)?.implementation?.length, 2)
			t.assert.equal(env.view(inside)?.definition, undefined)
			t.assert.equal(env.view(outside)?.implementation?.length, 1)
			t.assert.equal(env.view(outside)?.declaration?.length ?? 0, 0)
		})
		for (const modifier of ['@public', '@internal', '']) {
			it(`project-wide doc makes every command an implementation (${modifier}, commands first: ${commandsFirst})`, t => {
				const env = setup()
				const commands = () => {
					env.command(root + 'a.mcfunction')
					env.command(root + 'other/b.mcfunction')
				}
				if (commandsFirst) {
					commands()
				}
				t.assert.deepEqual(env.declaration(root + 'doc.mcfunction', modifier).errors, [])
				if (!commandsFirst) {
					commands()
				}
				t.assert.equal(env.view(root)?.declaration?.length, 1)
				t.assert.equal(env.view(root)?.implementation?.length, 2)
				t.assert.equal(env.view(root)?.definition?.length ?? 0, 0)
				t.assert.equal(
					core.Isotope.selectIsotope(env.raw(), root)!.scope,
					modifier === '@internal'
						? core.SymbolIsotopeScope.Internal
						: core.SymbolIsotopeScope.Public,
				)
			})
		}
	}
	it('hides a private-only declaration outside its folder and binds references inside', t => {
		const env = setup()
		env.declaration(root + 'private/doc.mcfunction')
		env.command(root + 'private/ref.mcfunction', 'reference')
		t.assert.equal(env.view(root + 'private/sub/file.mcfunction')?.reference?.length, 1)
		t.assert.equal(env.view(root + 'outside.mcfunction'), undefined)
		t.assert.equal(
			new core.SymbolService(env.project.symbolStorage).getVisibleSymbols(
				'objective',
				root + 'outside.mcfunction',
			)['coins'],
			undefined,
		)
	})
	it('restores public implementations after deleting the doc source even when references remain', t => {
		const env = setup()
		const source = root + 'private/doc.mcfunction'
		env.declaration(source)
		env.command(root + 'private/command.mcfunction')
		env.command(root + 'private/ref.mcfunction', 'reference')
		new core.SymbolService(env.project.symbolStorage).clear({
			uri: source,
			contributor: 'binder',
		})
		t.assert.equal(env.raw().scopes?.restricted?.length ?? 0, 0)
		t.assert.equal(env.view(root)?.definition?.length ?? 0, 0)
		t.assert.equal(env.view(root)?.reference?.length, 1)
		t.assert.equal(env.view(root)?.implementation?.length, 1)
	})
	it('private function headers declare the name and hide the file definition outside', t => {
		const env = setup()
		const uri = root + 'private/doc.mcfunction'
		const symbols = new core.SymbolService(env.project.symbolStorage)
		symbols.contributeAs('uri_binder', () => {
			symbols.query(uri, 'function', 'demo:private/doc').enter({
				usage: { type: 'definition', fromFile: true },
			})
		})
		t.assert.deepEqual(
			env.declaration(uri, '@private', '#> @private function demo:private/doc description')
				.errors,
			[],
		)
		const symbol = env.project.symbolStorage.global.function!['demo:private/doc']
		t.assert.equal(core.SymbolUtil.viewFromContext(symbol, uri)?.declaration?.length, 1)
		t.assert.equal(core.SymbolUtil.viewFromContext(symbol, uri)?.definition?.length, 1)
		t.assert.equal(
			core.SymbolUtil.viewFromContext(symbol, root + 'outside.mcfunction'),
			undefined,
		)
		new core.SymbolService(env.project.symbolStorage).clear({
			uri,
			contributor: 'binder',
		})
		t.assert.equal(symbol.scopes?.public?.[0]?.usages.definition?.length, 1)
		t.assert.equal(symbol.scopes?.restricted?.length ?? 0, 0)
	})

	it('removing internal documentation restores public command implementations', t => {
		const env = setup()
		const uri = root + 'doc.mcfunction'
		env.declaration(uri, '@internal')
		env.command(root + 'command.mcfunction')
		new core.SymbolService(env.project.symbolStorage).clear({
			uri,
			contributor: 'binder',
		})
		t.assert.equal(env.view(root)?.definition?.length ?? 0, 0)
		t.assert.equal(env.view(root)?.implementation?.length, 1)
		t.assert.equal(env.raw().scopes?.internal?.length, 0)
		t.assert.equal(env.raw().scopes?.public?.length, 1)
	})

	it('private folder matching treats glob punctuation literally', t => {
		const env = setup()
		env.declaration(root + 'part[1]/doc.mcfunction')
		t.assert.notEqual(env.view(root + 'part[1]/sub/command.mcfunction'), undefined)
		t.assert.equal(env.view(root + 'part1/command.mcfunction'), undefined)
	})
	it('parses and binds commands with a following private block directive', async t => {
		const env = setup()
		core.binder.registerBinders(env.project.meta)
		const text = 'scoreboard objectives add coins\n#> objective coins 文档\n# @private'
		const doc = TextDocument.create(root + 'private/main.mcfunction', 'mcfunction', 0, text)
		const parser = entry(
			{
				type: 'root',
				children: {
					scoreboard: {
						type: 'literal',
						children: {
							objectives: {
								type: 'literal',
								children: {
									add: {
										type: 'literal',
										children: {
											name: {
												type: 'argument',
												argument: { type: 'test:objective' },
												executable: true,
											},
										},
									},
								},
							},
						},
					},
				},
			},
			() =>
				core.stopBefore(
					core.symbol({ category: 'objective', usageType: 'definition' }),
					core.Whitespaces,
				),
		)
		const parserCtx = core.ParserContext.create(env.project, { doc })
		const node = parser(new core.Source(text), parserCtx)
		if (!node || node === core.Failure) {
			throw new Error('Expected parsed mcfunction')
		}
		const ctx = core.BinderContext.create(env.project, { doc })
		await ctx.symbols.contributeAsAsync(
			'binder',
			async () => env.project.meta.getBinder(node.type)(node, ctx),
		)
		t.assert.deepEqual([...parserCtx.err.errors, ...ctx.err.errors], [])
		t.assert.equal(env.view(doc.uri)?.declaration?.length, 1)
		t.assert.equal(env.view(doc.uri)?.implementation?.length, 1)
		t.assert.equal(env.view(root + 'outside.mcfunction'), undefined)
	})
	it('completes the private declaration and its documentation only inside the folder', t => {
		const env = setup()
		env.declaration(root + 'private/doc.mcfunction')
		const complete = (uri: string) => {
			const doc = TextDocument.create(uri, 'mcfunction', 0, '')
			return core.completer.symbol(
				core.SymbolNode.mock(0, { category: 'objective' }),
				core.CompleterContext.create(env.project, { doc, offset: 0 }),
			)
		}
		t.assert.equal(
			complete(root + 'private/sub/use.mcfunction').some(item => item.label === 'coins'),
			true,
		)
		t.assert.equal(
			complete(root + 'outside.mcfunction').some(item => item.label === 'coins'),
			false,
		)
	})
})

describe('doc directive descriptions', () => {
	function setupDescriptions(t: { after: (fn: () => Promise<unknown>) => void }, text: string) {
		const project = mockProjectData({ logger: core.Logger.noop() })
		const service = new core.Service({
			logger: project.logger,
			project: { cacheRoot: project.cacheRoot, externals: project.externals, projectRoots: [] },
		})
		t.after(() => service.project.close())
		initialize(service.project)
		const doc = TextDocument.create(root + 'doc.mcfunction', 'mcfunction', 0, text)
		const parse = () => {
			const ctx = core.ParserContext.create(service.project, { doc })
			const node = parseDoc(new core.Source(text).skip(text.indexOf('#>')), ctx)
			const file: core.FileNode<core.AstNode> = {
				type: 'file',
				range: core.Range.create(0, text.length),
				children: [node],
				locals: {},
				parserErrors: ctx.err.errors,
			}
			core.AstNode.setParents(file)
			return { node, file }
		}
		const complete = (node: core.DeepReadonly<core.AstNode>, offset: number) =>
			service.project.meta.getCompleter('mcfunction:doc')(
				node,
				core.CompleterContext.create(service.project, { doc, offset }),
			)
		return { service, doc, parse, complete }
	}

	for (const inline of [true, false]) {
		const text = inline
			? 'say hi\n#> @private objective coins'
			: 'say hi\n#> objective coins\n# @private'
		it(`shows the actual built-in directive description in completion and hover (inline: ${inline})`, t => {
			const env = setupDescriptions(t, text)
			const { node, file } = env.parse()
			t.assert.deepEqual(file.parserErrors, [])
			const offset = text.indexOf('@private') + 2
			const expected = localize('mcfunction.doc.directive.desc.private')
			t.assert.notEqual(expected, 'mcfunction.doc.directive.desc.private')
			t.assert.equal(
				env.complete(node, offset).find(item => item.label === '@private')?.documentation,
				expected,
			)
			t.assert.equal(env.service.getHover(file, env.doc, offset)?.markdown, expected)
		})
		it(`joins localized descriptions with rendered line breaks (inline: ${inline})`, t => {
			const env = setupDescriptions(t, text)
			class DescribedPrivate extends DefaultDocDirective {
				override readonly identifier = 'private'
				override readonly isAccessModifier = true
				override get description() {
					return [
						'mcfunction.doc.directive.desc.private',
						'mcfunction.doc.directive.desc.local',
					]
				}
			}
			registerDocDirective(env.service.project.meta, new DescribedPrivate())
			const { node, file } = env.parse()
			const offset = text.indexOf('@private') + 2
			const first = localize('mcfunction.doc.directive.desc.private')
			const second = localize('mcfunction.doc.directive.desc.local')
			const expected = `${first}  \n${second}`
			t.assert.equal(
				env.complete(node, offset).find(item => item.label === '@private')?.documentation,
				expected,
			)
			t.assert.equal(env.service.getHover(file, env.doc, offset)?.markdown, expected)
		})
	}
	for (const keys of [undefined, []]) {
		it(`omits completion documentation and hover when the description is absent or empty (${keys})`, t => {
			const text = 'say hi\n#> @private objective coins'
			const env = setupDescriptions(t, text)
			class UndescribedPrivate extends DefaultDocDirective {
				override readonly identifier = 'private'
				override readonly isAccessModifier = true
				override get description() {
					return keys
				}
			}
			registerDocDirective(env.service.project.meta, new UndescribedPrivate())
			const { node, file } = env.parse()
			const offset = text.indexOf('@private') + 2
			t.assert.equal(
				env.complete(node, offset).find(item => item.label === '@private')?.documentation,
				undefined,
			)
			t.assert.equal(env.service.getHover(file, env.doc, offset), undefined)
		})
	}
	it('documents directives suggested after the doc marker', t => {
		const env = setupDescriptions(t, 'say hi\n#> @')
		const { node } = env.parse()
		t.assert.equal(
			env.complete(node, env.doc.getText().length).find(item => item.label === '@public')
				?.documentation,
			localize('mcfunction.doc.directive.desc.public'),
		)
	})
	it('provides localized descriptions for all built-in block directives', (t: TestContext) => {
		const text = 'say hi\n#> function demo:test\n# @'
		const env = setupDescriptions(t, text)
		const { node } = env.parse()
		const completions = env.complete(node, text.length)
		t.assert.equal(completions.some(item => item.label === '@input'), true)
		const directives = env.service.project.meta.getCustom<DocDirective>('impdoc:directive')
		t.assert.ok(directives?.size)
		const aliases: Record<string, string> = {
			api: 'public',
			handle: 'handles',
			callby: 'handles',
			return: 'returns',
			read: 'reads',
			write: 'writes',
		}
		for (const [id, directive] of directives) {
			const key = 'mcfunction.doc.directive.desc.' + (aliases[id] ?? id)
			const expected = localize(key)
			t.assert.notEqual(expected, key, id)
			t.assert.ok(expected.trim(), id)
			const description = getDirectiveDescription(directive)
			t.assert.ok(description, id)
			t.assert.ok(description.split('  \n').includes(expected), id)
			t.assert.ok(!description.includes('mcfunction.doc.directive.desc.'), id)
		}
		for (const { label, documentation } of completions) {
			const directive = directives.get(label.slice(1))
			t.assert.ok(directive, label)
			t.assert.equal(documentation, getDirectiveDescription(directive), label)
		}
	})
})

describe('multiple inline doc directives', () => {
	for (const prefix of ['', 'say hi\n']) {
		it(`parses multiple inline directives (prefix: ${JSON.stringify(prefix)})`, t => {
			const env = setup()
			const text = prefix + '#> @private @chatonly @override function demo:test Description'
			const doc = TextDocument.create(root + 'doc.mcfunction', 'mcfunction', 0, text)
			const ctx = core.ParserContext.create(env.project, { doc })
			const node = parseDoc(new core.Source(text).skip(prefix.length), ctx)
			const errors = ctx.err.errors
			t.assert.deepEqual(errors, [])
			t.assert.equal(node.valid, true)
			t.assert.equal(node.directive.value, 'function')
			t.assert.deepEqual(node.docDirectives.map(d => [d.identifier, d.arguments, d.valid]), [
				['private', [], true],
				['chatonly', [], true],
				['override', [], true],
			])
		})
	}
	it('rejects inline directives requiring arguments', t => {
		const env = setup()
		class Required extends DefaultDocDirective {
			override readonly identifier = 'required'
			override readonly hasMandatoryArgument = true
		}
		registerDocDirective(env.project.meta, new Required())
		const { node, errors } = env.declaration(
			root + 'doc.mcfunction',
			'',
			'say hi\n#> @private @required function demo:test',
		)
		t.assert.equal(node.valid, false)
		t.assert.equal(errors.length, 1)
		t.assert.equal(errors[0]?.message, localize('mcfunction.doc.directive.diagnostic.inline'))
	})
	for (
		const text of [
			'say hi\n#> ',
			'say hi\n#> @private ',
			'say hi\n#> @private @ch function demo:test',
		]
	) {
		it('completes targets and non-access directives after earlier directives: ' + text, t => {
			const env = setup()
			const doc = TextDocument.create(root + 'doc.mcfunction', 'mcfunction', 0, text)
			const node = parseDoc(
				new core.Source(text).skip(text.indexOf('#>')),
				core.ParserContext.create(env.project, { doc }),
			)
			const offset = text.includes('@ch') ? text.indexOf('@ch') + 3 : text.length
			const items = completeDoc(node, core.CompleterContext.create(env.project, { doc, offset }))
			t.assert.equal(items.some(item => item.label === '@chatonly'), false)
			t.assert.equal(items.some(item => item.label === '@override'), true)
			if (!text.includes('@ch')) {
				t.assert.equal(items.some(item => item.label === 'function'), true)
			}
		})
	}
})

describe('doc directive completion duplicates', () => {
	const cases: [string, string, boolean][] = [
		['new inline directive', 'say hi\n#> @internal @|', false],
		['partial inline directive', 'say hi\n#> @internal @in| function demo:test', false],
		['inline to block', 'say hi\n#> @internal function demo:test\n# @|', false],
		['block to inline', 'say hi\n#> @| function demo:test\n# @internal', false],
		['block to block', 'say hi\n#> function demo:test\n# @internal\n# @|', false],
		['editing inline occurrence', 'say hi\n#> @in|ternal function demo:test', true],
		['editing block occurrence', 'say hi\n#> function demo:test\n# @in|ternal', true],
		['editing duplicate occurrence', 'say hi\n#> @internal @in|ternal function demo:test', false],
	]
	for (const [name, markedText, expected] of cases) {
		it(name, t => {
			const env = setup()
			class Repeatable extends DefaultDocDirective {
				override readonly identifier = 'repeatable'
				override readonly allowDuplicates = true
			}
			registerDocDirective(env.project.meta, new Repeatable())
			const offset = markedText.indexOf('|')
			const text = markedText.replace('|', '') + '\n# @repeatable'
			const doc = TextDocument.create(root + 'doc.mcfunction', 'mcfunction', 0, text)
			const node = parseDoc(
				new core.Source(text).skip(text.indexOf('#>')),
				core.ParserContext.create(env.project, { doc }),
			)
			const items = completeDoc(node, core.CompleterContext.create(env.project, { doc, offset }))
			t.assert.equal(items.some(item => item.label === '@internal'), expected)
			t.assert.equal(items.some(item => item.label === '@repeatable'), true)
			t.assert.equal(items.some(item => item.label === '@public'), true)
		})
	}
})

describe('directive controlled input', () => {
	function parseAndBind(
		text: string,
		configure?: (project: ReturnType<typeof mockProjectData>) => void,
	) {
		const project = mockProjectData()
		initialize(project)
		configure?.(project)
		const doc = TextDocument.create(root + 'doc.mcfunction', 'mcfunction', 0, text)
		const parserCtx = core.ParserContext.create(project, { doc })
		const node = parseDoc(new core.Source(text).skip(text.indexOf('#>')), parserCtx)
		const ctx = core.BinderContext.create(project, { doc })
		const bind = () => ctx.symbols.contributeAs('binder', () => bindDoc(node, ctx))
		bind()
		return { project, node, ctx, bind, errors: [...parserCtx.err.errors, ...ctx.err.errors] }
	}
	for (const newline of ['\n', '\r\n']) {
		for (const identifier of ['input', 'reads', 'writes', 'context']) {
			it(`reads consecutive indented ${identifier} comments: ${JSON.stringify(newline)}`, t => {
				const env = parseAndBind([
					'say hi',
					'#> function demo:test',
					`# @${identifier} score @s foo.bar`,
					'#  First line',
					'#    Deeper line',
					'#  ',
					'#\t\tLast line',
					'# Outside',
					'#  Still outside',
				].join(newline))
				t.assert.equal(
					env.node.docDirectives[0].inputComment,
					'First line\nDeeper line\n\nLast line',
				)
				t.assert.equal(env.node.commentDescription?.includes('Outside'), true)
				t.assert.equal(env.node.commentDescription?.includes('Still outside'), true)
			})
		}
		for (const indentation of ['  ', '\t\t']) {
			it(
				'consumes an indented comment and then a directive: '
					+ JSON.stringify([newline, indentation]),
				t => {
					let read = 0
					const text = [
						'say hi',
						'#> function demo:test',
						'# @reads score @s foo.bar',
						`#${indentation}How many bar to do`,
						`#${indentation}@type int @ 0..10`,
					].join(newline)
					const env = parseAndBind(text, project => {
						class Reads extends DefaultDocDirective {
							override readonly identifier = 'reads'
							override parseArguments(
								src: core.Source,
								directive: DocDirectiveNode,
								ctx: core.ParserContext,
								input: DocDirectiveParserContext,
							) {
								super.parseArguments(src, directive, ctx, input)
								const cursor = src.cursor
								const peeked = input.peekComment()
								const again = input.peekComment()
								t.assert.deepEqual(again, peeked)
								t.assert.equal(src.cursor, cursor)
								t.assert.equal(input.indent, 1)
								t.assert.equal(peeked?.indent, 2)
								const comment = input.readComment(value => value.indent > input.indent)
								t.assert.deepEqual(comment, peeked)
								t.assert.equal(
									text.slice(comment!.textRange.start, comment!.textRange.end),
									'How many bar to do',
								)
								t.assert.equal(
									text.slice(comment!.range.start, comment!.range.end),
									`#${indentation}How many bar to do`,
								)
								directive.arguments.push(comment!.text)
								read++
								const beforeChild = src.cursor
								t.assert.equal(input.readComment(), undefined)
								t.assert.equal(src.cursor, beforeChild)
								input.readDirective(identifier => identifier === 'type')
							}
							override handleDirective(directive: core.DeepReadonly<DocDirectiveNode>) {
								return { desc: ['reads: ' + directive.arguments[3]] }
							}
						}
						class Type extends DefaultDocDirective {
							override readonly identifier = 'type'
						}
						registerDocDirective(project.meta, new Reads())
						registerDocDirective(project.meta, new Type())
					})
					t.assert.deepEqual(env.errors, [])
					t.assert.equal(read, 1)
					t.assert.deepEqual(env.node.docDirectives.map(d => d.identifier), ['reads'])
					t.assert.deepEqual(env.node.docDirectives[0].docDirectives[0].arguments, [
						'int',
						'@',
						'0..10',
					])
					t.assert.equal(
						env.node.commentDescription?.includes('How many bar to do') ?? false,
						false,
					)
					t.assert.equal(env.node.description, 'reads: How many bar to do')
				},
			)
		}
	}
	for (
		const suffix of [
			'# How many bar to do',
			'#How many bar to do',
			'#> function demo:other',
			'say hello',
		]
	) {
		it('leaves same-level comments, declarations and commands unconsumed: ' + suffix, t => {
			const env = parseAndBind(
				'say hi\n#> function demo:test\n# @reads score @s foo.bar\n' + suffix,
				project => {
					class Reads extends DefaultDocDirective {
						override readonly identifier = 'reads'
						override parseArguments(
							src: core.Source,
							directive: DocDirectiveNode,
							ctx: core.ParserContext,
							input: DocDirectiveParserContext,
						) {
							super.parseArguments(src, directive, ctx, input)
							const cursor = src.cursor
							t.assert.equal(input.peekComment(), undefined)
							t.assert.equal(input.readComment(), undefined)
							t.assert.equal(src.cursor, cursor)
						}
					}
					registerDocDirective(project.meta, new Reads())
				},
			)
			t.assert.deepEqual(env.errors, [])
			if (suffix.includes('How many')) {
				t.assert.equal(env.node.commentDescription?.includes('How many bar to do'), true)
			}
		})
	}
	it('allows a directive to reject an indented comment without consuming it', t => {
		const env = parseAndBind(
			'say hi\n#> function demo:test\n# @reads score @s foo.bar\n#  Keep outside',
			project => {
				class Reads extends DefaultDocDirective {
					override readonly identifier = 'reads'
					override parseArguments(
						src: core.Source,
						directive: DocDirectiveNode,
						ctx: core.ParserContext,
						input: DocDirectiveParserContext,
					) {
						super.parseArguments(src, directive, ctx, input)
						const cursor = src.cursor
						t.assert.equal(
							input.readComment(comment => comment.text.startsWith('Accept')),
							undefined,
						)
						t.assert.equal(src.cursor, cursor)
						t.assert.equal(input.peekComment()?.text, 'Keep outside')
					}
				}
				registerDocDirective(project.meta, new Reads())
			},
		)
		t.assert.equal(env.node.commentDescription?.includes('Keep outside'), true)
	})
	for (const newline of ['\n', '\r\n']) {
		it(
			'reads greedy strings once and appends only the parent result ' + JSON.stringify(newline),
			t => {
				const env = parseAndBind([
					'say hi',
					'#> function demo:test Intro',
					'# Continued',
					'# @returns score sometparam',
					'#    @success some   param',
					'#    @result other param',
				].join(newline))
				t.assert.deepEqual(env.errors, [])
				t.assert.deepEqual(env.node.docDirectives.map(d => d.identifier), ['returns'])
				const parent = env.node.docDirectives[0]!
				t.assert.deepEqual(parent.arguments, ['score sometparam'])
				t.assert.deepEqual(parent.docDirectives.map(d => d.arguments), [['some   param'], [
					'other param',
				]])
				const expected = ' Intro\n Continued\n\n*@returns* — score sometparam\\\n'
					+ '\u00a0\u00a0\u00a0\u00a0**result** — other param\\\n'
					+ '\u00a0\u00a0\u00a0\u00a0**success** — some   param'
				t.assert.equal(env.node.description, expected)
				const raw = env.project.symbolStorage.global.function!['demo:test']
				t.assert.equal(core.SymbolUtil.viewFromContext(raw, root)?.desc, expected)
				env.bind()
				t.assert.equal(env.node.description, expected)
			},
		)
	}
	it('separates documentation blocks while preserving lines within each block', t => {
		const env = parseAndBind(
			'say hi\n#> function demo:test Intro\n# Continued\n# @first\n# @second',
			project => {
				class First extends DefaultDocDirective {
					override readonly identifier = 'first'
					override handleDirective() {
						return { desc: ['First line', 'Second line'] }
					}
				}
				class Second extends DefaultDocDirective {
					override readonly identifier = 'second'
					override handleDirective() {
						return { desc: ['Last block'] }
					}
				}
				registerDocDirective(project.meta, new First())
				registerDocDirective(project.meta, new Second())
			},
		)
		t.assert.equal(
			env.node.description,
			' Intro\n Continued\n\nFirst line\nSecond line\n\nLast block',
		)
		env.bind()
		t.assert.equal(
			env.node.description,
			' Intro\n Continued\n\nFirst line\nSecond line\n\nLast block',
		)
	})
	for (
		const [children, expected] of [
			['', '*@returns*'],
			['\n#  @void', '*@returns* **void**'],
			['\n#  @void no value', '*@returns* **void** — no value'],
			['\n#  @result value', '*@returns*\\\n\u00a0\u00a0\u00a0\u00a0**result** — value'],
			['\n#  @success yes', '*@returns*\\\n\u00a0\u00a0\u00a0\u00a0**success** — yes'],
			[
				'\n#  @result value\n#  @void otherwise',
				'*@returns*\\\n\u00a0\u00a0\u00a0\u00a0**result** — value\\\n'
				+ '\u00a0\u00a0\u00a0\u00a0**void** — otherwise',
			],
		]
	) {
		it('renders returns without losing child information: ' + JSON.stringify(children), t => {
			const env = parseAndBind('say hi\n#> function demo:test\n# @returns' + children)
			t.assert.deepEqual(env.errors, [])
			t.assert.equal(env.node.description, expected)
			env.bind()
			t.assert.equal(env.node.description, expected)
		})
	}
	it('preserves actual trailing comment blank lines before directive documentation', t => {
		const env = parseAndBind(
			'say hi\n#> function demo:test Intro\n#\n# @returns\n#  @result value',
		)
		t.assert.equal(env.node.commentDescription, ' Intro\n')
		t.assert.equal(
			env.node.description,
			' Intro\n\n\n*@returns*\\\n\u00a0\u00a0\u00a0\u00a0**result** — value',
		)
	})
	it('leaves a rejected indented directive for the outer parser', t => {
		let calls = 0
		const env = parseAndBind(
			'say hi\n#> function demo:test\n# @returns\n#    @result hello\n#    @returnsdoesnottakeme',
			project => {
				class Rejected extends DefaultDocDirective {
					override readonly identifier = 'returnsdoesnottakeme'
					override handleDirective() {
						calls++
						return { desc: ['Separate docs'] }
					}
				}
				registerDocDirective(project.meta, new Rejected())
			},
		)
		t.assert.deepEqual(env.errors, [])
		t.assert.deepEqual(env.node.docDirectives.map(d => d.identifier), [
			'returns',
			'returnsdoesnottakeme',
		])
		t.assert.equal(calls, 1)
		t.assert.equal(
			env.node.description,
			'*@returns*\\\n\u00a0\u00a0\u00a0\u00a0**result** — hello\n\nSeparate docs',
		)
	})
	it('warns and skips duplicate child execution', t => {
		const env = parseAndBind(
			'say hi\n#> function demo:test\n# @returns\n#    @result first\n#    @result second\n#    @success yes',
		)
		t.assert.equal(env.errors.length, 1)
		t.assert.equal(env.errors[0]?.severity, core.ErrorSeverity.Warning)
		t.assert.equal(env.node.description?.includes('**result** — first'), true)
		t.assert.equal(env.node.description?.includes('second'), false)
	})
	for (const identifier of ['result', 'success']) {
		it('reports a missing returns caller for ' + identifier, t => {
			const env = parseAndBind('say hi\n#> function demo:test\n# @' + identifier + ' some param')
			t.assert.equal(env.errors.length, 1)
			t.assert.equal(
				env.errors[0]?.message,
				localize(
					'mcfunction.doc.directive.diagnostic.wrong_context.reason',
					localeQuote(identifier),
					localeQuote('@returns'),
				),
			)
		})
	}
	it('lets each directive choose consumption and invoke nested handlers recursively', t => {
		const calls: string[] = []
		const env = parseAndBind(
			'say hi\n#> function demo:test\n# @returns score sometparam\n#    @success some param\n#       @more some param\n#    @result result text',
			project => {
				class RecursiveSuccess extends DefaultDocDirective {
					override readonly identifier = 'success'
					override parseArguments(
						src: core.Source,
						directive: DocDirectiveNode,
						_ctx: core.ParserContext,
						input: DocDirectiveParserContext,
					) {
						t.assert.equal(input.caller?.identifier, 'returns')
						directive.arguments.push(src.skipSpace().readLine())
						input.readDirective(identifier => identifier === 'more')
					}
					override handleDirective(
						directive: core.DeepReadonly<DocDirectiveNode>,
						_node: DocNode,
						_ctx: core.BinderContext,
						input: DocDirectiveHandlerContext,
					) {
						t.assert.equal(input.caller?.identifier, 'returns')
						const child = input.handleDirective(directive.docDirectives[0]!)
						t.assert.deepEqual(child?.data, { value: 'some param' })
						calls.push('success')
						return { desc: [directive.arguments[0]! + ' / ' + child?.desc?.join('')] }
					}
				}
				class More extends DefaultDocDirective {
					override readonly identifier = 'more'
					override parseArguments(src: core.Source, directive: DocDirectiveNode) {
						directive.arguments.push(src.skipSpace().readLine())
					}
					override handleDirective(
						directive: core.DeepReadonly<DocDirectiveNode>,
						_node: DocNode,
						_ctx: core.BinderContext,
						input: DocDirectiveHandlerContext,
					) {
						t.assert.equal(input.caller?.identifier, 'success')
						calls.push('more')
						return {
							desc: [directive.arguments[0]!],
							data: { value: directive.arguments[0] },
						}
					}
				}
				registerDocDirective(project.meta, new RecursiveSuccess())
				registerDocDirective(project.meta, new More())
			},
		)
		t.assert.deepEqual(env.errors, [])
		t.assert.deepEqual(calls, ['more', 'success'])
		t.assert.equal(env.node.description?.includes('**success** — some param / some param'), true)
	})
	it('does not execute parsed children automatically', t => {
		let childCalls = 0
		class NoChildExecution extends ReturnsDirective {
			override handleDirective() {
				return { desc: ['Parent only'] }
			}
		}
		class Child extends DefaultDocDirective {
			override readonly identifier = 'result'
			override handleDirective() {
				childCalls++
				return { desc: ['Child'] }
			}
		}
		const env = parseAndBind(
			'say hi\n#> function demo:test\n# @returns\n#    @result hello',
			project => {
				registerDocDirective(project.meta, new NoChildExecution())
				registerDocDirective(project.meta, new Child())
			},
		)
		t.assert.deepEqual(env.errors, [])
		t.assert.equal(env.node.docDirectives[0]?.children?.length, 1)
		t.assert.equal(childCalls, 0)
		t.assert.equal(env.node.description, 'Parent only')
	})
	it('does not look ahead or execute children unless the directive asks', t => {
		class NoLookahead extends ReturnsDirective {
			override parseArguments(
				src: core.Source,
				directive: DocDirectiveNode,
				ctx: core.ParserContext,
				input: DocDirectiveParserContext,
			) {
				DefaultDocDirective.prototype.parseArguments.call(this, src, directive, ctx, input)
			}
		}
		const env = parseAndBind(
			'say hi\n#> function demo:test\n# @returns\n#    @result hello',
			project => {
				registerDocDirective(project.meta, new NoLookahead())
			},
		)
		t.assert.deepEqual(env.node.docDirectives.map(d => d.identifier), ['returns', 'result'])
		t.assert.equal(
			env.errors[0]?.message,
			localize(
				'mcfunction.doc.directive.diagnostic.wrong_context.reason',
				localeQuote('result'),
				localeQuote('@returns'),
			),
		)
	})
})

describe('directive suggestion policy', () => {
	it('dispatches argument completion to the directive instance', t => {
		const { labels } = complete('say hi\n#> function demo:test\n#@custom |', project => {
			class CustomDirective extends DefaultDocDirective {
				override readonly identifier = 'custom'
				override completer(
					_node: core.DeepReadonly<DocDirectiveNode>,
					ctx: core.CompleterContext,
				) {
					return [core.CompletionItem.create(this.identifier + '-argument', ctx.offset)]
				}
			}
			registerDocDirective(project.meta, new CustomDirective())
		})
		t.assert.deepEqual(labels, ['custom-argument'])
	})
	function complete(
		marked: string,
		configure?: (project: ReturnType<typeof mockProjectData>) => void,
	) {
		const project = mockProjectData()
		initialize(project)
		configure?.(project)
		const offset = marked.indexOf('|')
		const text = marked.replace('|', '')
		const doc = TextDocument.create(root + 'doc.mcfunction', 'mcfunction', 0, text)
		const node = parseDoc(
			new core.Source(text).skip(text.indexOf('#>')),
			core.ParserContext.create(project, { doc }),
		)
		return {
			node,
			labels: completeDoc(node, core.CompleterContext.create(project, { doc, offset })).map(
				item => item.label,
			),
		}
	}
	it('validates and suggests directives using their declared targets', t => {
		class CustomDirective extends DefaultDocDirective {
			override readonly identifier = 'custom'
			override readonly allowedTargets = ['function', 'objective']
		}
		const configure = (project: ReturnType<typeof mockProjectData>) =>
			registerDocDirective(project.meta, new CustomDirective())
		for (
			const [target, allowed] of [
				['function demo:test', true],
				['objective coins', true],
				['team red', false],
			] as const
		) {
			const { node, labels } = complete(`say hi\n#> ${target}\n# @custom|`, configure)
			t.assert.equal(node.docDirectives[0]?.valid, allowed, target)
			t.assert.equal(labels.includes('@custom'), allowed, target)
			const inline = complete(`say hi\n#> @custom| ${target}`, configure)
			t.assert.equal(inline.node.docDirectives[0]?.valid, allowed, target)
		}
	})
	for (const newline of ['\n', '\r\n']) {
		for (const suffix of ['#  @|', '#  @v|']) {
			it(
				'only suggests void inside returns after result and success: '
					+ JSON.stringify([newline, suffix]),
				t => {
					const { labels } = complete(
						[
							'',
							'#> @private function demo:test',
							'#@returns',
							'#  @result 123231dddsa',
							'#  @success true',
							suffix,
						].join(newline),
					)
					t.assert.deepEqual(labels, ['@void'])
				},
			)
		}
	}
	for (const suffix of ['#@|']) {
		it('hides returns arguments at top level: ' + suffix, t => {
			const { labels } = complete(
				'say hi\n#> @private function demo:test\n#@returns\n#  @result 123231dddsa\n#  @success true\n'
					+ suffix,
			)
			t.assert.equal(labels.includes('@void'), false)
			t.assert.equal(labels.includes('@result'), false)
			t.assert.equal(labels.includes('@success'), false)
			t.assert.equal(labels.includes('@chatonly'), true)
		})
	}
	for (const suffix of ['#|', '#  |']) {
		it('provides no directive completion without @: ' + suffix, t => {
			t.assert.deepEqual(
				complete('say hi\n#> function demo:test\n#@returns\n#  @result value\n' + suffix)
					.labels,
				[],
			)
		})
	}
	it('retains the child being edited and filters its used siblings', t => {
		const { labels } = complete(
			'say hi\n#> function demo:test\n# @returns\n#  @res|ult hello\n#  @success yes',
		)
		t.assert.deepEqual(labels, ['@result', '@void'])
	})
	it('suggests all returns argument directives in an empty parameter position', t => {
		t.assert.deepEqual(complete('say hi\n#> function demo:test\n#@returns\n#  @|').labels, [
			'@result',
			'@success',
			'@void',
		])
	})
	it('does not infer parameter ownership from indentation alone', t => {
		const { labels } = complete('say hi\n#> function demo:test\n#@chatonly\n#  @|')
		t.assert.equal(labels.includes('@void'), false)
		t.assert.equal(labels.includes('@public'), true)
	})
	it('does not alter validity for a directive hidden from suggestions', t => {
		let checks = 0
		const { node, labels } = complete('say hi\n#> @hidden function demo:test\n#@|', project => {
			class Hidden extends DefaultDocDirective {
				override readonly identifier = 'hidden'
				override includeInSuggestion(
					ctx: core.CompleterContext,
					input: DocDirectiveSuggestCtx,
				) {
					checks++
					t.assert.equal(input.node.directive.value, 'function')
					t.assert.equal(ctx.offset > 0, true)
					return false
				}
			}
			registerDocDirective(project.meta, new Hidden())
		})
		t.assert.equal(node.docDirectives[0]?.valid, true)
		t.assert.equal(labels.includes('@hidden'), false)
		t.assert.equal(checks > 0, true)
	})
})
