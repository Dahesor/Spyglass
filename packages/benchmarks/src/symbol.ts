import { Range, SymbolService, SymbolStorage, SymbolVisibility } from '@spyglassmc/core'
import type { BenchContext } from './index.js'

export function register(bench: BenchContext): void {
	const service = new SymbolService(new SymbolStorage())
	for (let i = 0; i < 20_000; i++) {
		service.query(`file:///symbol${i}`, 'test', `symbol${i}`).enter({
			contribution: {},
			usage: { type: 'definition' },
		})
	}

	const scoped = service.query('file:///src/doc', 'test', 'scoped').declare({
		node: { type: 'symbol', range: Range.create(0, 6) },
		access: [{
			visibility: SymbolVisibility.Private,
			visibleWithin: [{ glob: 'file:///src/**' }],
		}],
	})
	for (let i = 0; i < 20_000; i++) {
		service.query('file:///src/' + (i % 100), 'test', 'scoped').enter({ usage: {} })
	}
	bench.add('resolve a scoped declaration with 20000 references', () => {
		if (!scoped.symbolView?.declaration?.length) {
			throw new Error('Missing declaration')
		}
	})
	bench.add('read cached references of a scoped declaration', () => {
		if (scoped.symbolView?.reference?.length !== 20_000) {
			throw new Error('Missing references')
		}
	})
	let index = 0
	const branches: SymbolService[] = []
	bench.add('symbol lookup in 20000 symbols', () => {
		const id = index++ % 20_000
		service.query(`file:///symbol${id}`, 'test', `symbol${id}`).symbol
	})
	bench.add('symbol clone with shared storage', () => {
		// Retain branches so the optimizer cannot eliminate the allocation.
		branches[index++ % 128] = service.cloneDelayed()
	})
	bench.add('symbol indexed file lookup in 20000 symbols', () => {
		const id = index++ % 20_000
		service.getSymbolsInFile(`file:///symbol${id}`)
	})
	bench.add('symbol indexed file cleanup in 20000 symbols', () => {
		service.query('file:///temporary', 'test', 'temporary').enter({
			contribution: {},
			usage: { type: 'definition' },
		})
		service.clear({ uri: 'file:///temporary' })
	})
}
