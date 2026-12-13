import * as core from '@spyglassmc/core'
import { localeQuote, localize } from '@spyglassmc/locales'
import type { DocAccess, DocDirectiveNode, DocNode } from '../node/index.js'

/**
 * The return type of a documentation directive handler.
 */
export type DocDirectiveReturn = {
	/** The documentation produced. Joined with `\n` */
	desc?: string[]
	/** Additional data produced by the directive handler. */
	data?: Record<string, unknown>
	/** Mark the documented symbol as deprecated. False or absence does not undo another handler's mark. */
	mark_deprecated?: boolean
}

export interface DocCommentInput {
	readonly text: string
	readonly indent: number
	/** The complete comment line, including # and indentation. */
	readonly range: core.Range
	readonly textRange: core.Range
}

export interface DocDirectiveParserContext {
	readonly caller?: core.DeepReadonly<DocDirectiveNode>
	readonly indent: number
	/** Inspect a more deeply indented ordinary comment without consuming it. */
	peekComment(): DocCommentInput | undefined
	/** Read and consume a more deeply indented ordinary comment if accepted. */
	readComment(accepts?: (comment: DocCommentInput) => boolean): DocCommentInput | undefined
	/** Read another directive as the input */
	readDirective(accepts: (identifier: string) => boolean): DocDirectiveNode | undefined
}

export interface DocDirectiveSuggestCtx {
	readonly node: core.DeepReadonly<DocNode>
	readonly occurrence?: core.DeepReadonly<DocDirectiveNode>
	readonly possibleCallers: readonly core.DeepReadonly<DocDirectiveNode>[]
}

export interface DocDirectiveHandlerContext {
	readonly caller?: core.DeepReadonly<DocDirectiveNode>
	handleDirective(child: core.DeepReadonly<DocDirectiveNode>): DocDirectiveReturn | undefined
}

/*
	Represents a documentation target.
*/
export interface DocTargets {
	/** Its identifier, for example, `tag` */
	readonly identifier: string
	/**
	 * Its own parser for fields.
	 * @returns Whether the fields are valid.
	 */
	parser(src: core.Source, ctx: core.ParserContext, node: DocNode): boolean

	binder(node: DocNode, ctx: core.BinderContext): void
	completer(node: core.DeepReadonly<DocNode>, ctx: core.CompleterContext): core.CompletionItem[]
}

/*
	Represents a documentation directive.
*/
export interface DocDirective {
	/** Its identifier, for example, `public` */
	readonly identifier: string
	/** If present, limit doc targets that can use this doc directive*/
	readonly allowedTargets?: readonly string[]
	/** If this directive is an access modifier */
	readonly isAccessModifier: boolean
	/** If it requires one or more arguments */
	readonly hasMandatoryArgument: boolean
	/** If it may appear multiple times */
	readonly allowDuplicates: boolean
	/** Its description. Should be a list of localize key */
	readonly description?: string[]
	completer?(
		directive: core.DeepReadonly<DocDirectiveNode>,
		ctx: core.CompleterContext,
	): core.CompletionItem[]
	parseArguments?(
		src: core.Source,
		directive: DocDirectiveNode,
		ctx: core.ParserContext,
		input: DocDirectiveParserContext,
	): void
	modifyAccess(
		directive: core.DeepReadonly<DocDirectiveNode>,
		node: DocNode,
		ctx: core.BinderContext,
	): DocAccess | undefined
	handleDirective(
		directive: core.DeepReadonly<DocDirectiveNode>,
		node: DocNode,
		ctx: core.BinderContext,
		input: DocDirectiveHandlerContext,
	): DocDirectiveReturn
	/** Whether this directive should be included in suggestion lists.
	 * Note that this does not affect the actual parsing or handling of the directive.
	 */
	includeInSuggestion(ctx: core.CompleterContext, input: DocDirectiveSuggestCtx): boolean
}

export class DefaultDocTarget implements DocTargets {
	readonly identifier: string = ''
	parser(_src: core.Source, _ctx: core.ParserContext, _node: DocNode): boolean {
		return true
	}
	binder(_node: DocNode, _ctx: core.BinderContext): void {}
	completer(
		_node: core.DeepReadonly<DocNode>,
		_ctx: core.CompleterContext,
	): core.CompletionItem[] {
		return []
	}
}

export class DefaultDocDirective implements DocDirective {
	readonly identifier: string = ''
	readonly allowedTargets?: readonly string[]
	readonly allowDuplicates: boolean = false
	readonly isAccessModifier: boolean = false
	readonly hasMandatoryArgument: boolean = false
	get description(): string[] | undefined {
		return ['mcfunction.doc.directive.desc.' + this.identifier]
	}
	parseArguments(
		src: core.Source,
		directive: DocDirectiveNode,
		_ctx: core.ParserContext,
		_input: DocDirectiveParserContext,
	): void {
		while (src.skipSpace().canReadInLine()) {
			directive.arguments.push(src.readUntil(...core.Whitespaces))
		}
	}
	modifyAccess(
		_directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
		_ctx: core.BinderContext,
	): DocAccess | undefined {
		return undefined
	}
	handleDirective(
		_directive: core.DeepReadonly<DocDirectiveNode>,
		_node: DocNode,
		_ctx: core.BinderContext,
		_input: DocDirectiveHandlerContext,
	): DocDirectiveReturn {
		return {}
	}
	includeInSuggestion(_ctx: core.CompleterContext, input: DocDirectiveSuggestCtx): boolean {
		return input.possibleCallers.length === 0
	}
	completer(
		directive: core.DeepReadonly<DocDirectiveNode>,
		ctx: core.CompleterContext,
	): core.CompletionItem[] {
		const argument = directive.argumentNode
		return argument && core.Range.contains(argument.range, ctx.offset, true)
			? core.completer.dispatch(argument, ctx)
			: []
	}
}

export function registerDocTarget(meta: core.MetaRegistry, target: DocTargets): void {
	if (target.identifier === '') {
		throw new Error('Doc target must have a non-empty identifier')
	}
	meta.registerCustom<DocTargets>('impdoc:target', target.identifier, target)
}

export function registerDocDirective(meta: core.MetaRegistry, directive: DocDirective): void {
	if (directive.identifier === '') {
		throw new Error('Doc directive must have a non-empty identifier')
	}
	meta.registerCustom<DocDirective>('impdoc:directive', directive.identifier, directive)
}

/** Writes a symbol declaration for a doc block */
export function declareDocSymbol(
	node: DocNode,
	field: core.AstNode,
	category: string,
	identifier: string,
	ctx: core.BinderContext,
): core.SymbolQuery {
	const usage: core.SymbolAdditionUsage = {
		type: 'declaration',
		node: field,
		fromDocDeclaration: true,
	}
	const policies = node.access ?? [{ visibility: core.SymbolIsotopeScope.Public }]
	const local = policies[0]?.visibility === core.SymbolIsotopeScope.Local
	const query = local
		? core.LocalSymbol.queryInsideScope(
			ctx.symbols,
			{ doc: ctx.doc, node: field },
			core.LocalSymbolVisibility.File,
			category,
			identifier,
		)
		: ctx.symbols.query(ctx.doc, category, identifier)
	if (local) {
		return query.enter({
			data: { desc: node.description ?? '', deprecated: node.deprecated, data: node.symbolData },
			usage,
		})
	}
	for (const access of policies) {
		query.enterIsotope(`doc:${ctx.doc.uri}:${node.range.start}:${access.visibility}`, {
			data: {
				scope: access.visibility ?? core.SymbolIsotopeScope.Public,
				...(
					access.visibility === core.SymbolIsotopeScope.Private
						|| access.visibility === core.SymbolIsotopeScope.Protected
						? { visibleWithin: access.visibleWithin }
						: {}
				),
				source: core.SymbolIsotopeProvider.DocBlock,
				...(
					access.overrideLevel !== undefined ? { overrideLevel: access.overrideLevel } : {}
				),
				origin: { uri: ctx.doc.uri, contributor: 'binder' },
				data: node.symbolData,
				desc: node.description ?? '',
				deprecated: node.deprecated,
			},
			usage,
		})
	}
	return query
}

export function doc(
	src: core.Source,
	ctx: core.ParserContext,
	isFunctionHeader?: boolean,
): DocNode {
	// Only empty line and normal comments may precede the function header.
	isFunctionHeader ??= src.innerCursor
		=== /^(?:[ \t\r\n]|#(?!>)[^\r\n]*)*/.exec(src.string)![0].length
	const start = src.cursor
	src.skip(2).skipSpace()
	const inlineDirectives: DocDirectiveNode[] = []
	while (src.tryPeek('@')) {
		inlineDirectives.push(parseDirective(src, true, ctx))
		src.skipSpace()
	}
	const directiveStart = src.cursor
	const docTargets = ctx.meta.getCustom<DocTargets>('impdoc:target')
	const names = isFunctionHeader ? ['function'] : [...(docTargets?.keys() ?? [])]
	const directive: core.LiteralNode = {
		type: 'literal',
		range: core.Range.create(directiveStart),
		value: src.readUntil(...core.Whitespaces),
		options: { pool: names, colorTokenType: 'type' },
	}
	directive.range.end = src.cursor
	const isImplicitFunction = isFunctionHeader
		&& !directive.value.startsWith('@')
		&& directive.value !== 'function'
		&& !docTargets?.has(directive.value)
	if (isImplicitFunction) {
		src.cursor = directiveStart
		directive.value = 'function'
		directive.range.end = directiveStart
	}
	const ans: DocNode = {
		type: 'mcfunction:doc',
		range: core.Range.create(start),
		children: [...inlineDirectives, directive],
		fields: [],
		docDirectives: inlineDirectives,
		directive,
		valid: false,
		isFunctionHeader,
		isImplicitFunction,
	}
	const docTarget = isFunctionHeader && directive.value !== 'function'
		? undefined
		: docTargets?.get(directive.value)
	const docBlockLines: string[] = []
	if (docTarget) {
		src.skipSpace()
		ans.valid = docTarget.parser(src, ctx, ans)
		const descriptionStart = src.cursor
		src.skipSpace()
		if (src.canReadInLine()) {
			src.cursor = descriptionStart
			const comment = src.readLine()
			docBlockLines.push(comment)
			const commentNode: core.CommentNode = {
				type: 'comment',
				prefix: '',
				comment,
				range: core.Range.create(descriptionStart, src),
			}
			ans.children.push(commentNode)
		}
	} else {
		ctx.err.report(localize('expected', names), directive)
		src.readLine()
	}
	for (const occurrence of inlineDirectives) {
		occurrence.valid = validateDirective(occurrence, docTarget, ctx)
		ans.valid = ans.valid && occurrence.valid
	}

	// Look ahead for block doc and directives
	while (true) {
		const next = src.clone().nextLine().skipSpace()
		if (!next.tryPeek('#') || next.tryPeek('#>')) {
			break
		}
		src.cursor = next.cursor
		const commentStart = src.cursor
		src.skip()
		const contentStart = src.cursor
		src.skipSpace()
		if (src.tryPeek('@')) {
			const indent = src.cursor - contentStart
			const occurrence = parseDirective(src, false, ctx, undefined, indent)
			occurrence.range.start = commentStart
			occurrence.valid = validateDirective(occurrence, docTarget, ctx)
			ans.valid = ans.valid && occurrence.valid
			ans.docDirectives.push(occurrence)
			ans.children.push(occurrence)
			continue
		}
		src.cursor = contentStart
		const comment = src.readLine()
		docBlockLines.push(comment)
		const commentNode: core.CommentNode = {
			type: 'comment',
			prefix: '#',
			comment,
			range: core.Range.create(commentStart, src),
		}
		ans.children.push(commentNode)
	}
	ans.description = docBlockLines.length ? docBlockLines.join('\n') : undefined
	ans.commentDescription = ans.description
	ans.range.end = src.cursor
	return ans
}

export const bindDoc = core.AsyncBinder.create<DocNode>(async (node, ctx) => {
	if (!node.valid) {
		return
	}
	const docTarget = ctx.meta.getCustom<DocTargets>('impdoc:target')?.get(node.directive.value)
	if (!docTarget) {
		return
	}
	// Resolve the access policy before binding the target.
	node.access = undefined
	node.deprecated = undefined
	node.symbolData = undefined
	node.access = resolveDocAccess(node, ctx)
	for (const occurrence of node.docDirectives) {
		if (occurrence.argumentNode?.type.startsWith('mcdoc:')) {
			await core.binder.fallback(occurrence, ctx)
		} else {
			core.binder.fallbackSync(occurrence, ctx)
		}
	}
	const seenDirectives = new Set<string>()
	const descriptions: string[] = []
	for (const occurrence of node.docDirectives) {
		if (occurrence.valid) {
			const result = handleDocDirective(occurrence, docTarget, node, ctx, seenDirectives)
			if (result?.desc?.length) {
				descriptions.push(result.desc.join('\n'))
			}
		}
	}
	node.description = [node.commentDescription, ...descriptions].filter(value =>
		value !== undefined && value !== ''
	)
		.join('\n\n') || undefined
	docTarget.binder(node, ctx)
})

const defaultAccess: DocAccess[] = [{ visibility: core.SymbolIsotopeScope.Public }]

function resolveDocAccess(node: DocNode, ctx: core.BinderContext): DocAccess[] {
	const { Public, Internal, Private, Protected, Local } = core.SymbolIsotopeScope
	const seenScopes = new Set<core.IsotopeScope>()
	const privateRules = new Map<string, core.IsotopeVisibility>()
	const protectedRules = new Map<string, core.IsotopeVisibility>()
	const accessModifierSeen = new Set<string>()
	let overrideLevel: number | undefined
	for (const occurrence of node.docDirectives) {
		const docDirective = getDocDirective(ctx.meta, occurrence.identifier)
		if (
			!occurrence.valid || !docDirective?.isAccessModifier
			|| (!docDirective.allowDuplicates && accessModifierSeen.has(docDirective.identifier))
		) {
			continue
		}
		accessModifierSeen.add(docDirective.identifier)
		const access = docDirective.modifyAccess(occurrence, node, ctx)
		overrideLevel = access?.overrideLevel ?? overrideLevel
		if (access?.visibility === undefined) {
			continue
		}
		seenScopes.add(access.visibility)
		if (access.visibility === Private || access.visibility === Protected) {
			const rules = access.visibility === Private ? privateRules : protectedRules
			for (const rule of access.visibleWithin) {
				rules.set(JSON.stringify([rule.glob, rule.namespace, rule.path]), rule)
			}
		}
	}
	if (seenScopes.size === 0 && overrideLevel === undefined) {
		return defaultAccess
	}
	if (seenScopes.size === 0 || seenScopes.has(Public)) {
		return [{ visibility: Public, overrideLevel }]
	}
	if (seenScopes.has(Internal)) {
		return [{ visibility: Internal, overrideLevel }]
	}
	const policies: DocAccess[] = []
	const sameRules = privateRules.size === protectedRules.size
		&& [...privateRules.keys()].every(key => protectedRules.has(key))
	if (seenScopes.has(Private) && !(seenScopes.has(Protected) && sameRules)) {
		policies.push({
			visibility: Private,
			visibleWithin: [...privateRules.values()],
			overrideLevel,
		})
	}
	if (seenScopes.has(Protected)) {
		policies.push({
			visibility: Protected,
			visibleWithin: [...protectedRules.values()],
			overrideLevel,
		})
	}
	return policies.length ? policies : [{ visibility: Local, overrideLevel }]
}

export function getCurrentFunctionID(ctx: core.ProcessorContext): string | undefined {
	const privateIdentifier = ctx.meta.getCustom<Map<string, string>>('impdoc:private_function')
		?.get('uris')?.get(ctx.doc.uri)
	if (privateIdentifier) {
		return privateIdentifier
	}
	for (const symbol of ctx.symbols.getSymbolsInFile(ctx.doc.uri)) {
		if (symbol.category !== 'function') {
			continue
		}
		for (const owner of core.SymbolUtil.allUsageContainers(symbol)) {
			const isCurrentFile = (location: core.SymbolLocation) =>
				location.uri === ctx.doc.uri
				&& (location.fromFile || location.contributor === 'uri_binder')
			if (owner.definition?.some(isCurrentFile) || owner.implementation?.some(isCurrentFile)) {
				return symbol.identifier
			}
		}
	}
	const match = /\/data\/([^/]+)\/functions?\/(.+)\.mcfunction$/.exec(ctx.doc.uri)
	return match ? `${decodeURIComponent(match[1])}:${decodeURIComponent(match[2])}` : undefined
}

export function getDirectiveDescription(directive: DocDirective): string | undefined {
	return directive.description?.length
		? directive.description.map(key => localize(key)).join('  \n')
		: undefined
}

export function isDocDirectiveAllowed(directive: DocDirective, target: DocTargets): boolean {
	return directive.allowedTargets?.includes(target.identifier) ?? true
}

export function getDocDirective(
	meta: core.MetaRegistry,
	identifier: string,
): DocDirective | undefined {
	return meta.getCustom<DocDirective>('impdoc:directive')?.get(identifier)
}

function handleDocDirective(
	occurrence: core.DeepReadonly<DocDirectiveNode>,
	target: DocTargets,
	node: DocNode,
	ctx: core.BinderContext,
	seenDirectives: Set<string>,
	caller?: core.DeepReadonly<DocDirectiveNode>,
): DocDirectiveReturn | undefined {
	const identifier = occurrence.identifier
	const range = occurrence.range
	const directive = getDocDirective(ctx.meta, identifier)
	if (!directive) {
		// Unknown directives are parsed for compatibility but do not bind.
		return undefined
	}
	if (!caller && !isDocDirectiveAllowed(directive, target)) {
		ctx.err.report(
			localize(
				'mcfunction.doc.directive.diagnostic.disallowed',
				localeQuote(identifier),
				localeQuote(target.identifier),
			),
			range,
		)
		return undefined
	}
	if (!directive.allowDuplicates && seenDirectives.has(identifier)) {
		ctx.err.report(
			localize('mcfunction.doc.directive.diagnostic.duplicate', localeQuote(identifier)),
			occurrence.identifierRange,
			core.ErrorSeverity.Warning,
		)
		return undefined
	}
	seenDirectives.add(identifier)
	const seenChildren = new Set<string>()
	const children = new Set(occurrence.docDirectives)
	const handled = new Set<core.DeepReadonly<DocDirectiveNode>>()
	const result = directive.handleDirective(occurrence, node, ctx, {
		caller,
		handleDirective: child => {
			if (!children.has(child) || !child.valid || handled.has(child)) {
				return undefined
			}
			handled.add(child)
			return handleDocDirective(child, target, node, ctx, seenChildren, occurrence)
		},
	})
	if (result.mark_deprecated) {
		node.deprecated = true
	}
	return result
}

function peekIndentedDocLine(src: core.Source, indent: number) {
	const next = src.clone().nextLine().skipSpace()
	if (!next.trySkip('#') || next.tryPeek('>')) {
		return undefined
	}
	const commentStart = next.cursor - 1
	const contentStart = next.cursor
	next.skipSpace()
	const childIndent = next.cursor - contentStart
	return childIndent > indent ? { next, commentStart, childIndent } : undefined
}

function peekCommentInput(src: core.Source, indent: number): DocCommentInput | undefined {
	const line = peekIndentedDocLine(src, indent)
	if (!line || line.next.tryPeek('@')) {
		return undefined
	}
	const textStart = line.next.cursor
	const text = line.next.readLine()
	return {
		text,
		indent: line.childIndent,
		range: core.Range.create(line.commentStart, line.next),
		textRange: core.Range.create(textStart, line.next),
	}
}

function parseDirective(
	src: core.Source,
	isInline: boolean,
	ctx: core.ParserContext,
	caller?: DocDirectiveNode,
	indent = 0,
): DocDirectiveNode {
	const cursorStart = src.cursor
	// skip initial '@'
	src.skip()
	const identifier = src.readUntil(...core.Whitespaces)
	const identifierRange = core.Range.create(cursorStart, src)
	const node: DocDirectiveNode = {
		type: 'mcfunction:doc_directive',
		range: core.Range.create(cursorStart, src),
		identifier,
		identifierRange,
		arguments: [],
		children: [],
		docDirectives: [],
		isInline,
		valid: false,
	}
	if (!isInline) {
		const directive = getDocDirective(ctx.meta, identifier)
		const input: DocDirectiveParserContext = {
			caller,
			indent,
			peekComment: () => peekCommentInput(src, indent),
			readComment: accepts => {
				const comment = peekCommentInput(src, indent)
				if (!comment || (accepts && !accepts(comment))) {
					return undefined
				}
				src.cursor = comment.range.end
				node.children.push(
					{
						type: 'comment',
						prefix: '#',
						comment: comment.text,
						range: comment.range,
					} as core.CommentNode,
				)
				return comment
			},
			readDirective: accepts => {
				const line = peekIndentedDocLine(src, indent)
				if (!line) {
					return undefined
				}
				const { next, commentStart, childIndent } = line
				const suggestionStart = next.cursor
				if (!next.tryPeek('@')) {
					return undefined
				}
				const identifiers = [
					...(ctx.meta.getCustom<DocDirective>('impdoc:directive')?.keys() ?? []),
				]
					.filter(accepts)
				const suggestionEnd = next.clone().readLine().length + suggestionStart
				node.argumentSuggestions ??= []
				node.argumentSuggestions.push({
					range: core.Range.create(suggestionStart, suggestionEnd),
					identifiers,
				})
				if (!next.trySkip('@')) {
					return undefined
				}
				const childIdentifier = next.readUntil(...core.Whitespaces)
				if (!accepts(childIdentifier)) {
					return undefined
				}
				src.cursor = suggestionStart
				const child = parseDirective(src, false, ctx, node, childIndent)
				child.range.start = commentStart
				child.valid = validateDirective(child, undefined, ctx)
				node.children.push(child)
				node.docDirectives.push(child)
				return child
			},
		}
		if (directive?.parseArguments) {
			directive.parseArguments(src, node, ctx, input)
		} else {
			while (src.skipSpace().canReadInLine()) {
				node.arguments.push(src.readUntil(...core.Whitespaces))
			}
		}
		src.readLine()
	}
	node.range.end = src.cursor
	return node
}

function validateDirective(
	node: DocDirectiveNode,
	target: DocTargets | undefined,
	ctx: core.ParserContext,
): boolean {
	const docDirective = getDocDirective(ctx.meta, node.identifier)
	if (!docDirective) {
		// Do not report an error for unknown directives for compatibility
		return true
	}
	node.hover = getDirectiveDescription(docDirective)
	if (target && !isDocDirectiveAllowed(docDirective, target)) {
		ctx.err.report(
			localize(
				'mcfunction.doc.directive.diagnostic.disallowed',
				localeQuote(node.identifier),
				localeQuote(target.identifier),
			),
			node,
		)
		return false
	}
	if (node.isInline && docDirective.hasMandatoryArgument) {
		ctx.err.report(localize('mcfunction.doc.directive.diagnostic.inline'), node)
		return false
	}
	if (!node.isInline && docDirective.hasMandatoryArgument && !node.arguments.length) {
		ctx.err.report(
			localize('mcfunction.doc.directive.diagnostic.argument', localeQuote(node.identifier)),
			node.identifierRange,
		)
		return false
	}
	return true
}
