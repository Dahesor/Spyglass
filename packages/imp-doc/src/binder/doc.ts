import * as core from '@spyglassmc/core'
import { localeQuote, localize } from '@spyglassmc/locales'
import type { DocAccess, DocDirectiveNode, DocNode } from '../node/doc.js'
import {
	type DocDirectiveReturn,
	type DocTargets,
	getDocDirective,
	isDocDirectiveAllowed,
} from '../parser/doc.js'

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
	const local = policies[0]?.visibility === 'local'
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
		if (access.visibility === 'local') {
			continue
		}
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
	const { Public, Internal, Private, Protected } = core.SymbolIsotopeScope
	const seenScopes = new Set<core.IsotopeScope | 'local'>()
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
	return policies.length ? policies : [{ visibility: 'local', overrideLevel }]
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
