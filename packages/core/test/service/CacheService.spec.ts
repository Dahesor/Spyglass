import { memfs } from 'memfs'
import assert from 'node:assert/strict'
import type fsp from 'node:fs/promises'
import { it } from 'node:test'
import {
	ConfigService,
	fileUtil,
	getSha1,
	LatestCacheVersion,
	Logger,
	Project,
	VanillaConfig,
} from '../../lib/index.js'
import { getNodeJsExternals } from '../../lib/nodejs.js'

it('discards stale symbols when loading a legacy cache without imports', async () => {
	const { fs } = memfs({ '/root/spyglass.json': '{}' }, '/')
	const logger = Logger.noop()
	const externals = getNodeJsExternals({
		cacheRoot: 'file:///cache/',
		logger,
		nodeFsp: fs.promises as unknown as typeof fsp,
	})
	const uri = `file:///cache/symbols/${await getSha1('file:///root/')}.json.gz`
	await fileUtil.writeGzippedJson(externals, uri, {
		version: LatestCacheVersion,
		projectRoots: ['file:///root/'],
		checksums: { files: {}, roots: {}, symbolRegistrars: { stale: 'old-checksum' } },
		symbols: { function: { stale: { definition: [{ uri: 'file:///old.mcfunction' }] } } },
		errors: {},
	})
	const project = new Project({
		cacheRoot: 'file:///cache/',
		projectRoots: ['file:///root/'],
		externals,
		logger,
		defaultConfig: ConfigService.merge(VanillaConfig, {
			env: { enableSymbolCache: true, dependencies: [] },
		}),
	})
	try {
		await project.init()
		assert.deepEqual(project.cacheService.imports, [])
		assert.equal(project.symbolStorage.global.function?.['stale'], undefined)
		await project.ready()
		assert.equal(await project.cacheService.save(), true)
	} finally {
		await project.close()
	}
})

it('restores imports and diagnostics across reloads and clears them on reset', async () => {
	const { fs } = memfs({ '/root/spyglass.json': '{}' }, '/')
	const logger = Logger.noop()
	const externals = getNodeJsExternals({
		cacheRoot: 'file:///cache/',
		logger,
		nodeFsp: fs.promises as unknown as typeof fsp,
	})
	const create = () =>
		new Project({
			cacheRoot: 'file:///cache/',
			projectRoots: ['file:///root/'],
			externals,
			logger,
			defaultConfig: ConfigService.merge(VanillaConfig, {
				env: { enableSymbolCache: true, dependencies: [] },
			}),
		})
	const project = create()
	const reloaded = create()
	try {
		await project.init()
		const imports = [{ uri: 'file:///dependency/', checksum: 'package-checksum' }]
		project.cacheService.imports = imports
		const errors = [{
			message: 'test error',
			severity: 3,
			posRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
		}]
		project.emit('documentErrored', { uri: 'file:///root/bad', errors })
		project.emit('documentErrored', { uri: 'file:///root/fixed', errors })
		project.emit('documentErrored', { uri: 'file:///root/fixed', errors: [] })
		project.emit('documentErrored', { uri: 'file:///root/clean', errors: [] })
		assert.deepEqual(project.cacheService.getErrors('file:///root/fixed'), [])
		assert.equal(await project.cacheService.save(), true)
		await reloaded.init()
		assert.deepEqual(reloaded.cacheService.imports, imports)
		assert.deepEqual(reloaded.cacheService.getErrors('file:///root/bad'), errors)
		assert.deepEqual(reloaded.cacheService.getErrors('file:///root/clean'), [])
		reloaded.cacheService.reset()
		assert.deepEqual(reloaded.cacheService.imports, [])
		assert.deepEqual(reloaded.cacheService.getErrors('file:///root/bad'), [])
	} finally {
		await project.close()
		await reloaded.close()
	}
})
