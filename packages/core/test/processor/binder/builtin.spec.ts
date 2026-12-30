import type { AsyncBinder, BooleanNode, StateProxy, StringNode, SyncBinder } from '@spyglassmc/core'
import { binder, BinderContext, Range, SymbolNode } from '@spyglassmc/core'
import { it } from 'node:test'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { assertType, mockProjectData, typing } from '../../utils.ts'

declare const stringAsyncBinder: AsyncBinder<StringNode>
declare const stringSyncBinder: SyncBinder<StringNode>
declare const booleanAsyncBinder: AsyncBinder<BooleanNode>
declare const booleanSyncBinder: SyncBinder<BooleanNode>
declare const booleanNode: StateProxy<BooleanNode>
declare const ctx: BinderContext

type AttemptResult = binder.AttemptResult

typing('binder builtin.ts', () => {
	typing('attempt', () => {
		const { attempt } = binder
		assertType<AttemptResult>(attempt(booleanSyncBinder, booleanNode, ctx))
		assertType<Promise<AttemptResult>>(attempt(booleanAsyncBinder, booleanNode, ctx))
	})

	typing('any', () => {
		const { any } = binder
		assertType<SyncBinder<BooleanNode>>(any([booleanSyncBinder]))
		assertType<SyncBinder<BooleanNode>>(any([booleanSyncBinder, booleanSyncBinder]))
		assertType<SyncBinder<BooleanNode | StringNode>>(any([booleanSyncBinder, stringSyncBinder]))
		assertType<AsyncBinder<BooleanNode>>(any([booleanAsyncBinder]))
		assertType<AsyncBinder<BooleanNode>>(any([booleanAsyncBinder, booleanAsyncBinder]))
		assertType<AsyncBinder<BooleanNode>>(any([booleanAsyncBinder, booleanSyncBinder]))
		assertType<AsyncBinder<BooleanNode | StringNode>>(
			any([booleanAsyncBinder, stringAsyncBinder]),
		)
		assertType<AsyncBinder<BooleanNode | StringNode>>(any([booleanAsyncBinder, stringSyncBinder]))
	})
})

it('contributes definitions and declarations while leaving references and implementations unpinned', t => {
	const doc = TextDocument.create('file:///binder', 'test', 0, 'x')
	const context = BinderContext.create(mockProjectData(), { doc })
	for (
		const [usageType, count] of [
			['definition', 1],
			['typeDefinition', 1],
			['declaration', 1],
			['reference', 0],
			['implementation', 0],
			[undefined, 0],
		] as const
	) {
		const node = SymbolNode.mock(Range.create(0, 1), { category: 'test', usageType })
		node.value = usageType ?? 'default'
		binder.symbol(node, context)
		t.assert.equal(node.symbol?.contributions?.length, count)
	}
})
