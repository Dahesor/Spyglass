import * as core from '@spyglassmc/core'
import { localeQuote, localize } from '@spyglassmc/locales'
import type { DocAccess, DocDirectiveNode, DocNode } from '../node/doc.js'
import {
	DefaultDocDirective,
	type DocDirective,
	type DocDirectiveHandlerContext,
	type DocDirectiveParserContext,
	type DocDirectiveReturn,
	type DocDirectiveSuggestCtx,
	registerDocDirective,
} from '../parser/doc.js'

export function registerDocDirectives(meta: core.MetaRegistry): void {
	const directives: DocDirective[] = [
		new PublicDirective(),
		DirectiveAlias('api', new PublicDirective()),
		new InternalDirective(),
		new ProtectedDirective(),
		new PrivateDirective(),
		new LocalDirective(),
		new HandlesDirective(),
		DirectiveAlias('handle', new HandlesDirective()),
		DirectiveAlias('callby', new HandlesDirective()),
		new UserDirective(),
		new ChatOnlyDirective(),
		new DeprecatedDirective(),
		new OverrideDirective(),
		new ReturnsDirective(),
		DirectiveAlias('return', new ReturnsDirective()),
		new ContextDirective(),
		new ReadsDirective(),
		DirectiveAlias('read', new ReadsDirective()),
		new WritesDirective(),
		DirectiveAlias('write', new WritesDirective()),
		new InputDirective(),
		new ResultDirective(),
		new SuccessDirective(),
		new VoidDirective(),
		new TypeDirective(),
		new MacroDirective(),
		new AuthorDirective(),
		new PredicateDirective(),
		new ReadonlyDirective(),
	]
	for (const directive of directives) {
		registerDocDirective(meta, directive)
	}
}

// #region Abstract Directives
/** Reads a greedy string as argument */
abstract class GreedyStringDirective extends DefaultDocDirective {
	override parseArguments(src: core.Source, directive: DocDirectiveNode): void {
		src.skipSpace()
		if (src.canReadInLine()) {
			directive.arguments.push(src.readLine())
		} else {
			directive.arguments.push('')
		}
	}
}

abstract class McdocDirective extends DefaultDocDirective {
	protected parseType(input: core.Source, ctx: core.ParserContext) {
		return ctx.meta.getParser('mcdoc:type')(input, ctx)
	}
	override readonly hasMandatoryArgument: boolean = true
	override parseArguments(
		src: core.Source,
		directive: DocDirectiveNode,
		ctx: core.ParserContext,
	): void {
		src.skipSpace()
		if (!ctx.meta.hasParser('mcdoc:type')) {
			directive.arguments.push(src.readLine())
			return
		}
		const start = src.innerCursor
		const source = src.clone()
		source.readLine()
		const possibleEnds = [source.innerCursor]
		let text = src.string.slice(0, source.innerCursor)
		while (source.canRead()) {
			const newlineStart = source.innerCursor
			source.nextLine().skipSpace()
			if (!source.trySkip('#') || source.tryPeek('>')) {
				break
			}
			const contentStart = source.innerCursor
			if (/^@(?:[a-zA-Z_]|$)/.test(source.clone().skipSpace().peekLine())) {
				break
			}
			source.readLine()
			text += src.string.slice(newlineStart, contentStart - 1) + ' '
				+ src.string.slice(contentStart, source.innerCursor)
			possibleEnds.push(source.innerCursor)
		}
		const parse = (end: number) => {
			const input = new core.Source(text.slice(0, end), src.indexMap)
			input.innerCursor = start
			const err = new core.ErrorReporter(ctx.err.source)
			const node = this.parseType(input, { ...ctx, err })
			return { input, err, node, end }
		}
		let result = parse(possibleEnds.at(-1)!)
		if (result.err.errors.length) {
			// Consume as many lines of valid mcdoc as possible
			for (let idx = possibleEnds.length - 2; idx >= 0; idx--) {
				const candidate = parse(possibleEnds[idx])
				if (candidate.node !== core.Failure && !candidate.err.errors.length) {
					result = candidate
					break
				}
			}
		}
		const consumed = text.slice(start, result.input.innerCursor).trimEnd()
		const end = Math.max(possibleEnds[0], start + consumed.length)
		src.innerCursor = possibleEnds.find(lineEnd => lineEnd >= end) ?? end
		if (result.end !== src.innerCursor) {
			result = parse(src.innerCursor)
		}
		if (result.input.skipSpace().canReadInLine()) {
			const trailing = core.Range.create(result.input.cursor, src)
			result.err.report(
				localize('mcfunction.parser.trailing', localeQuote(result.input.readLine())),
				trailing,
			)
		}
		if (typeof result.node !== 'symbol') {
			result.node.range = core.Range.create(
				core.IndexMap.toOuterOffset(src.indexMap, start),
				src,
			)
			directive.argumentNode = result.node
			directive.children.push(result.node)
		}
		directive.arguments.push(text.slice(start, src.innerCursor).trimEnd())
		ctx.err.absorb(result.err)
	}
}

abstract class CommandTreeDocDirective extends DefaultDocDirective {
	readonly parser_id: string = 'impdoc:read_write_arguments'
	override readonly hasMandatoryArgument: boolean = true
	override parseArguments(
		src: core.Source,
		directive: DocDirectiveNode,
		ctx: core.ParserContext,
		input: DocDirectiveParserContext,
	): void {
		src.skipSpace()
		const start = src.innerCursor
		const parser = ctx.meta.hasParser(this.parser_id)
			? ctx.meta.getParser(this.parser_id)
			: undefined
		if (parser) {
			const result = parser(src, ctx)
			if (result !== core.Failure) {
				directive.argumentNode = result
				directive.children.push(result)
			}
		} else {
			src.readLine()
		}
		directive.arguments.push(...(src.string.slice(start, src.innerCursor).match(/\S+/g) ?? []))
		const comments: string[] = []
		for (let comment = input.readComment(); comment; comment = input.readComment()) {
			comments.push(comment.text)
		}
		directive.inputComment = comments.length ? comments.join('\n') : undefined
	}
}

/** Access modifier directive */
abstract class AccessModifierDirective extends DefaultDocDirective {
	override readonly isAccessModifier = true
}

abstract class ScopedAccessModifierDirective extends AccessModifierDirective {
	override readonly allowDuplicates = true
	override parseArguments(
		src: core.Source,
		directive: DocDirectiveNode,
		ctx: core.ParserContext,
	): void {
		src.skipSpace()
		if (!src.canReadInLine()) {
			return
		}
		const start = src.cursor
		const keyword = core.LiteralNode.mock(start, { pool: ['within'] })
		keyword.value = src.readUntil(...core.Whitespaces)
		keyword.range.end = src.cursor
		directive.children.push(keyword)
		src.skipSpace()
		const argument = core.string({
			quotes: ['"'],
			unquotable: { allowEmpty: true, blockList: new Set(core.Whitespaces) },
			escapable: false,
			colorTokenType: 'resourceLocation',
		})(src, ctx)
		if (argument.quote) {
			argument.options.colorTokenType = 'string'
		} else {
			argument.children = [...argument.value.matchAll(/%parent|[a-z0-9_.-]+|[:/]/g)].map(
				match => {
					const child = core.LiteralNode.mock(
						core.Range.create(
							argument.range.start + match.index,
							argument.range.start + match.index + match[0].length,
						),
						{
							pool: [match[0]],
							colorTokenType: match[0] === '%parent'
								? 'literal'
								: /[:/]/.test(match[0])
								? 'operator'
								: 'resourceLocation',
						},
					)
					child.value = match[0]
					return child
				},
			)
		}
		directive.argumentNode = argument
		directive.children.push(argument)
		directive.arguments.push(keyword.value, argument.value)
		src.readLine()
		if (!this.isValidWithin(directive, ctx.doc.getText(), src.cursor)) {
			ctx.err.report(
				localize('expected', 'within "glob" | namespace[:path] | %parent[/path]'),
				core.Range.create(start, src),
			)
		}
	}
	private isValidWithin(
		directive: core.DeepReadonly<DocDirectiveNode>,
		text: string,
		end = directive.range.end,
	): boolean {
		const argument = directive.argumentNode
		if (!core.StringNode.is(argument) || directive.arguments[0] !== 'within') {
			return false
		}
		if (text.slice(argument.range.end, end).trim()) {
			return false
		}
		return argument.quote
			? argument.quote === '"'
				&& text.slice(argument.range.start, argument.range.end).endsWith('"')
				&& argument.range.end > argument.range.start + 1
			// a bit unclear, FIX sometime later
			: /^(?:[a-z0-9_.-]+(?::[a-z0-9_./-]*)?|%parent(?:\/%parent)*(?:\/[a-z0-9_.-]+)*\/?)$/.test(
				argument.value,
			)
	}
	private escapeGlob(value: string): string {
		return value.replace(/[\\*?\[\]{}()!+@]/g, '\\$&')
	}
	protected parentRules(value: string, ctx: core.BinderContext): core.IsotopeVisibility[] {
		const location = ctx.meta.resolveResourceLocation?.(ctx.doc.uri, ctx)
		const rules: core.IsotopeVisibility[] = []
		if (location) {
			const path = [...location.path]
			const parts = value.split('/')
			while (parts[0] === '%parent') {
				path.pop()
				parts.shift()
			}
			path.push(...parts.filter(Boolean))
			rules.push({
				namespace: location.namespace ?? core.ResourceLocation.DefaultNamespace,
				...(path.length ? { path: path.join('/') } : {}),
			})
		}
		rules.push({ glob: this.escapeGlob(ctx.doc.uri) })
		return rules
	}
	protected withinRules(
		directive: core.DeepReadonly<DocDirectiveNode>,
		ctx: core.BinderContext,
	): core.IsotopeVisibility[] | undefined {
		const within = directive.argumentNode
		if (!core.StringNode.is(within)) {
			return undefined
		}
		const rules: core.IsotopeVisibility[] = []
		if (this.isValidWithin(directive, ctx.doc.getText())) {
			if (within.quote) {
				rules.push({ glob: within.value })
			} else if (within.value.startsWith('%parent')) {
				return this.parentRules(within.value, ctx)
			} else {
				const [namespace, path] = within.value.split(':')
				rules.push({ namespace, ...(path ? { path } : {}) })
			}
		}
		rules.push({ glob: this.escapeGlob(ctx.doc.uri) })
		return rules
	}
	override completer(
		node: core.DeepReadonly<DocDirectiveNode>,
		ctx: core.CompleterContext,
	): core.CompletionItem[] {
		const keyword = node.children[0]
		const argument = node.argumentNode
		const within = core.StringNode.is(argument) ? argument : undefined
		if (!within || ctx.offset <= keyword.range.end) {
			return [
				core.CompletionItem.create('within', keyword?.range ?? ctx.offset, {
					kind: core.CompletionKind.Keyword,
				}),
			]
		}
		if (within.quote || ctx.offset < within.range.start || ctx.offset > within.range.end) {
			return []
		}
		const range = within.range
		const namespace = ctx.meta.resolveResourceLocation?.(ctx.doc.uri, ctx)?.namespace
			?? core.ResourceLocation.DefaultNamespace
		const items = [
			core.CompletionItem.create('""', range, {
				insertText: '"${1}"',
				kind: core.CompletionKind.Snippet,
			}),
		]
		const parts = within.value.split('/')
		const last = parts.pop()!
		const special_key = '%parent'
		if (parts.every(part => part === special_key) && special_key.includes(last)) {
			const prefix = parts.length ? parts.join('/') + '/' : ''
			const value = prefix
				+ (last === special_key ? `${special_key}/${special_key}` : special_key)
			items.push(core.CompletionItem.create(value, range, { kind: core.CompletionKind.Keyword }))
		}
		if (!within.value) {
			items.push(core.CompletionItem.create('THIS NAMESPACE', range, {
				insertText: namespace + ':',
				filterText: within.value + 'THIS NAMESPACE',
				detail: namespace + ':',
				kind: core.CompletionKind.Snippet,
			}))
		}
		return items
	}
}

function DirectiveAlias(alias: string, parent: DefaultDocDirective): DefaultDocDirective {
	return Object.assign(
		Object.create(parent, {
			description: {
				get: () => {
					if (!parent.description) {
						return []
					}
					return [
						italic(code('@' + alias) + space('=>') + code('@' + parent.identifier)),
						...parent.description,
					]
				},
				configurable: true,
				enumerable: true,
			},
		}),
		{
			identifier: alias,
			includeInSuggestion: () => false,
		},
	)
}
// #endregion

export class PublicDirective extends AccessModifierDirective {
	override readonly identifier = 'public'
	override modifyAccess(
		_directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
	): DocAccess {
		return { visibility: core.SymbolIsotopeScope.Public }
	}
}

export class PrivateDirective extends ScopedAccessModifierDirective {
	override readonly identifier = 'private'
	override modifyAccess(
		directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
		ctx: core.BinderContext,
	): DocAccess {
		return {
			visibility: core.SymbolIsotopeScope.Private,
			visibleWithin: this.withinRules(directive, ctx) ?? this.parentRules('%parent', ctx),
		}
	}
}

export class LocalDirective extends AccessModifierDirective {
	override readonly identifier = 'local'
	override modifyAccess(
		_directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
	): DocAccess {
		return { visibility: core.SymbolIsotopeScope.Local }
	}
}

export class HandlesDirective extends CommandTreeDocDirective {
	override readonly identifier = 'handles'
	override readonly allowedTargets = ['function']
	override readonly parser_id: string = 'impdoc:callby_arguments'
	override handleDirective(
		directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
		_ctx: core.BinderContext,
	): DocDirectiveReturn {
		let desc: string = italic('@' + this.identifier + ' ' + directive.arguments[0])
			+ space(code(directive.arguments.slice(1).join(' ')))
		desc += dashIfNotEmpty(directive.inputComment)
		return {
			desc: [desc],
		}
	}
}

export class UserDirective extends DefaultDocDirective {
	override readonly identifier = 'user'
	// TODO
}

export class ChatOnlyDirective extends DefaultDocDirective {
	override readonly identifier = 'chatonly'
	override readonly allowedTargets = ['function']
	// TODO
}

export class ProtectedDirective extends ScopedAccessModifierDirective {
	override readonly identifier = 'protected'
	override modifyAccess(
		directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
		ctx: core.BinderContext,
	): DocAccess {
		const namespace = ctx.meta.resolveResourceLocation?.(ctx.doc.uri, ctx)?.namespace
		return {
			visibility: core.SymbolIsotopeScope.Protected,
			visibleWithin: this.withinRules(directive, ctx)
				?? (namespace === undefined ? [] : [{ namespace }]),
		}
	}
}

export class InternalDirective extends AccessModifierDirective {
	override readonly identifier = 'internal'
	override modifyAccess(
		_directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
	): DocAccess {
		return { visibility: core.SymbolIsotopeScope.Internal }
	}
}

export class AuthorDirective extends GreedyStringDirective {
	override readonly identifier = 'author'
	// Not including author as part of the description, so do nothing here
}

export class ReadonlyDirective extends GreedyStringDirective {
	override readonly identifier = 'readonly'
	override readonly allowedTargets? = ['tag', 'score', 'bossbar', 'storage', 'stopwatch']
	override handleDirective(
		directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
		_ctx: core.BinderContext,
		_input: DocDirectiveHandlerContext,
	): DocDirectiveReturn {
		const desc: string = bold('@' + italic(this.identifier))
			+ dashIfNotEmpty(directive.arguments[0])
		return {
			desc: [desc],
		}
	}
}

export class DeprecatedDirective extends GreedyStringDirective {
	override readonly identifier = 'deprecated'
	override handleDirective(
		directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
		_ctx: core.BinderContext,
		_input: DocDirectiveHandlerContext,
	): DocDirectiveReturn {
		const desc: string = bold('@' + italic(this.identifier))
			+ dashIfNotEmpty(directive.arguments[0])
		return {
			mark_deprecated: true,
			desc: [desc],
		}
	}
}

export class OverrideDirective extends AccessModifierDirective {
	override readonly identifier = 'override'

	override parseArguments(
		src: core.Source,
		directive: DocDirectiveNode,
		ctx: core.ParserContext,
	): void {
		if (!src.skipSpace().canReadInLine()) {
			return
		}
		const start = src.cursor
		const raw = src.readUntil(...core.Whitespaces)
		directive.arguments.push(raw)
		const range = core.Range.create(start, src)
		const value = Number(raw)
		if (!/^[+-]?\d+$/.test(raw) || !Number.isInteger(value)) {
			ctx.err.report(localize('expected', localize('integer')), range)
			return
		}
		if (src.skipSpace().canReadInLine()) {
			const extra = src.cursor
			ctx.err.report(
				localize('mcfunction.parser.trailing', src.readLine()),
				core.Range.create(extra, src),
			)
			return
		}
		const level: core.IntegerNode = { type: 'integer', range, value }
		directive.argumentNode = level
		directive.children.push(level)
	}

	override modifyAccess(directive: core.DeepReadonly<DocDirectiveNode>) {
		if (!directive.arguments.length) {
			return { overrideLevel: 1 }
		}
		const level = directive.argumentNode
		return level && core.IntegerNode.is(level) ? { overrideLevel: level.value } : undefined
	}
}

export class ContextDirective extends CommandTreeDocDirective {
	override readonly identifier = 'context'
	override readonly allowedTargets = ['function']
	override readonly parser_id: string = 'impdoc:context_arguments'
	override handleDirective(
		directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
		_ctx: core.BinderContext,
	): DocDirectiveReturn {
		let wellKnownContext: string = ''
		let context_description: string = directive.arguments.slice(1).join(' ')
		if (directive.arguments[0] === '@root') {
			wellKnownContext = space(bold('Server'))
		} else if (directive.arguments[0] === '@any') {
			wellKnownContext = space(bold(localize('mcfunction.context.any')))
		} else if (directive.arguments[0] === '@player') {
			wellKnownContext = space(bold(localize('mcfunction.context.player')))
		} else {
			context_description = directive.arguments.join(' ')
		}
		let desc: string = italic('@' + this.identifier) + ' '
			+ wellKnownContext
			+ dashIfNotEmpty(context_description)
		desc += dashIfNotEmpty(directive.inputComment)
		return {
			desc: [desc],
		}
	}
}

export class ReadsDirective extends CommandTreeDocDirective {
	override readonly identifier = 'reads'
	override readonly allowedTargets = ['function']
	override readonly allowDuplicates: boolean = true
	override readonly parser_id: string = 'impdoc:read_write_arguments'
	override handleDirective(
		directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
		_ctx: core.BinderContext,
	): DocDirectiveReturn {
		let desc: string = italic('@' + this.identifier) + ' '
			+ italic(directive.arguments[0])
			+ ' '
			+ code(directive.arguments.slice(1).join(' '))
		desc += Dash + (directive.inputComment ?? '')
		return {
			desc: [desc],
		}
	}
}

export class WritesDirective extends CommandTreeDocDirective {
	override readonly identifier = 'writes'
	override readonly allowedTargets = ['function']
	override readonly allowDuplicates: boolean = true
	override readonly parser_id: string = 'impdoc:read_write_arguments'
	override handleDirective(
		directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
		_ctx: core.BinderContext,
	): DocDirectiveReturn {
		let desc: string = italic('@' + this.identifier) + ' '
			+ italic(directive.arguments[0])
			+ ' '
			+ code(directive.arguments.slice(1).join(' '))
		desc += dashIfNotEmpty(directive.inputComment)
		return {
			desc: [desc],
		}
	}
}

export class InputDirective extends CommandTreeDocDirective {
	override readonly identifier = 'input'
	override readonly allowedTargets = ['function']
	override readonly allowDuplicates: boolean = true
	override readonly parser_id: string = 'impdoc:input_arguments'
	override handleDirective(
		directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
		_ctx: core.BinderContext,
	): DocDirectiveReturn {
		let desc: string = italic('@' + this.identifier) + ' '
			+ italic(directive.arguments[0])
			+ ' '
			+ code(directive.arguments.slice(1).join(' '))
		desc += dashIfNotEmpty(directive.inputComment)
		return {
			desc: [desc],
		}
	}
}

export class ReturnsDirective extends DefaultDocDirective {
	override readonly identifier = 'returns'
	override readonly allowedTargets = ['function']
	override parseArguments(
		src: core.Source,
		directive: DocDirectiveNode,
		_ctx: core.ParserContext,
		input: DocDirectiveParserContext,
	): void {
		src.skipSpace()
		if (src.canReadInLine()) {
			directive.arguments.push(src.readLine())
		} else {
			directive.arguments.push('')
		}
		while (
			input.readDirective(identifier =>
				identifier === 'result' || identifier === 'success' || identifier === 'void'
			)
		) {
		}
	}
	override handleDirective(
		directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
		_ctx: core.BinderContext,
		input: DocDirectiveHandlerContext,
	): DocDirectiveReturn {
		const values = new Map<string, string>()
		for (const child of directive.docDirectives) {
			const result = input.handleDirective(child)
			if (result) {
				values.set(child.identifier, result.desc?.join('\n') ?? '')
			}
		}
		// If void is the only provided information
		if (
			!directive.arguments[0]
			&& !values.has('result') && !values.has('success') && values.has('void')
		) {
			return {
				desc: [italic('@returns') + ' ' + bold('void') + (values.get('void') ?? '')],
				data: Object.fromEntries(values),
			}
		}
		const lines: string[] = [
			directive.arguments[0]
				? italic('@returns') + `${Dash}${directive.arguments[0]}`
				: italic('@returns'),
		]
		lines.push(
			...['result', 'success'].filter(key => values.has(key))
				.map(key => Indent + bold(key) + Dash + values.get(key)),
		)
		lines.push(
			...['void'].filter(key => values.has(key))
				.map(key => Indent + bold(key) + values.get(key)),
		)
		return {
			desc: [lines.join(NewLine)],
			data: Object.fromEntries(values),
		}
	}
}

export class ResultDirective extends GreedyStringDirective {
	override includeInSuggestion(
		_ctx: core.CompleterContext,
		input: DocDirectiveSuggestCtx,
	): boolean {
		return input.possibleCallers.some(caller => caller.identifier === 'returns')
	}
	override readonly identifier = 'result'
	override readonly hasMandatoryArgument: boolean = true
	override handleDirective(
		directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
		ctx: core.BinderContext,
		input: DocDirectiveHandlerContext,
	): DocDirectiveReturn {
		if (input.caller?.identifier !== 'returns') {
			ctx.err.report(
				localize(
					'mcfunction.doc.directive.diagnostic.wrong_context.reason',
					localeQuote(this.identifier),
					localeQuote('@returns'),
				),
				directive.identifierRange,
			)
			return {}
		}
		return { desc: [directive.arguments[0] ?? ''] }
	}
}

export class SuccessDirective extends GreedyStringDirective {
	override includeInSuggestion(
		_ctx: core.CompleterContext,
		input: DocDirectiveSuggestCtx,
	): boolean {
		return input.possibleCallers.some(caller => caller.identifier === 'returns')
	}
	override readonly identifier = 'success'
	override readonly hasMandatoryArgument: boolean = true
	override handleDirective(
		directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
		ctx: core.BinderContext,
		input: DocDirectiveHandlerContext,
	): DocDirectiveReturn {
		if (input.caller?.identifier !== 'returns') {
			ctx.err.report(
				localize(
					'mcfunction.doc.directive.diagnostic.wrong_context.reason',
					localeQuote(this.identifier),
					localeQuote('@returns'),
				),
				directive.identifierRange,
			)
			return {}
		}
		return { desc: [directive.arguments[0] ?? ''] }
	}
}

export class VoidDirective extends GreedyStringDirective {
	override includeInSuggestion(
		_ctx: core.CompleterContext,
		input: DocDirectiveSuggestCtx,
	): boolean {
		return input.possibleCallers.some(caller => caller.identifier === 'returns')
	}
	override readonly identifier = 'void'
	override handleDirective(
		directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
		ctx: core.BinderContext,
		input: DocDirectiveHandlerContext,
	): DocDirectiveReturn {
		if (input.caller?.identifier !== 'returns') {
			ctx.err.report(
				localize(
					'mcfunction.doc.directive.diagnostic.wrong_context.reason',
					localeQuote(this.identifier),
					localeQuote('@returns'),
				),
				directive.identifierRange,
			)
			return {}
		}
		const desc: string = directive.arguments[0] ?? ''
		return (desc === '') ? { desc: [''] } : { desc: [Dash + desc] }
	}
}

export class PredicateDirective extends GreedyStringDirective {
	override readonly identifier = 'predicate'
	override readonly allowedTargets = ['function', 'predicate']
	override handleDirective(
		directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
		_ctx: core.BinderContext,
		_input: DocDirectiveHandlerContext,
	): DocDirectiveReturn {
		const desc: string = '@' + italic(this.identifier) + dashIfNotEmpty(directive.arguments[0])
		return { desc: [desc] }
	}
}

export class TypeDirective extends McdocDirective {
	override readonly identifier = 'type'
	override readonly allowDuplicates: boolean = true
}

export class MacroDirective extends McdocDirective {
	override readonly identifier = 'macro'
	override readonly allowedTargets = ['function']
	override readonly allowDuplicates: boolean = false
	override handleDirective(
		directive: core.DeepReadonly<DocDirectiveNode>,
		node: DocNode,
		ctx: core.BinderContext,
	): DocDirectiveReturn {
		const convertEmbeddedType = ctx.meta.getCustom<
			(type: core.DeepReadonly<core.AstNode>, ctx: core.BinderContext) => unknown
		>('mcdoc:type_converter')?.get('embedded')
		const typeDef = directive.argumentNode && convertEmbeddedType?.(directive.argumentNode, ctx)
		if (typeDef) {
			node.symbolData = { typeDef }
		}
		return {}
	}
	protected override parseType(input: core.Source, ctx: core.ParserContext) {
		input.skipWhitespace()
		let source = input
		const structLiteral = 'struct'
		if (input.tryPeek('{')) {
			const shift = structLiteral.length - input.innerCursor
			source = new core.Source(structLiteral + input.string.slice(input.innerCursor), [
				{
					inner: core.Range.create(0, structLiteral.length),
					outer: core.Range.create(input.cursor),
				},
				...input.indexMap.filter(pair => pair.inner.end > input.innerCursor).map(pair => ({
					inner: core.Range.create(
						Math.max(structLiteral.length, pair.inner.start + shift),
						pair.inner.end + shift,
					),
					outer: pair.outer,
				})),
			])
		}
		const type = super.parseType(source, ctx)
		if (source !== input) {
			input.innerCursor += source.innerCursor - structLiteral.length
		}
		const root = type !== core.Failure ? type.children?.[0] : undefined
		if (root?.type === 'mcdoc:struct' || root?.type === 'mcdoc:type/reference') {
			return root
		}
		ctx.err.report(localize('expected', localize('mcdoc.type.struct')), root ?? input)
		return core.Failure
	}
}

const Indent: string = '\u00A0\u00A0\u00A0\u00A0'
const NewLine: string = '\\\n'
const Dash: string = ' — '

function code(str: string | undefined): string {
	return str ? '`' + str + '`' : ''
}

function space(str: string | undefined): string {
	return str ? ' ' + str + ' ' : ''
}

function dashIfNotEmpty(str: string | undefined): string {
	if (!str || str === '') {
		return ''
	}
	return Dash + str
}

function bold(str: string | undefined): string {
	if (!str) {
		return ''
	}
	return `**${str}**`
}

function italic(str: string | undefined): string {
	if (!str) {
		return ''
	}
	return `*${str}*`
}
