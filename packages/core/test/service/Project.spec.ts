import { memfs } from 'memfs'
import assert from 'node:assert/strict'
import type fsp from 'node:fs/promises'
import { describe, it } from 'node:test'
import {
	ConfigService,
	EventDispatcher,
	fileUtil,
	literal,
	Logger,
	Project,
	resourceLocation,
	SymbolService,
	SymbolSourceType,
	SymbolTable,
	SymbolUtil,
	UriStore,
	VanillaConfig,
} from '../../lib/index.js'
import type {
	Externals,
	FileWatcher,
	FileWatcherEventMap,
	LiteralNode,
	PosRangeLanguageError,
	ProjectInitializer,
	RootUriString,
} from '../../lib/index.js'
import { getNodeJsExternals } from '../../lib/nodejs.js'
import { mockResourceLocation } from '../utils.ts'

const CacheRoot: RootUriString = 'file:///cache/'
const ProjectRoot: RootUriString = 'file:///root/'
const TestCheckerMessage = 'Test checker error'

/**
 * A {@link FileWatcher} that populates its file store with the files that exist under the watched
 * locations when {@link ready} is called, similarly to the initial scan of the language server's
 * `LspFileWatcher`, and never reports any changes.
 */
class TestFileWatcher extends EventDispatcher<FileWatcherEventMap> implements FileWatcher {
	readonly #externals: Externals
	readonly #locations: readonly RootUriString[]
	readonly #watchedFiles = new UriStore()

	constructor(externals: Externals, locations: readonly RootUriString[]) {
		super()
		this.#externals = externals
		this.#locations = locations
	}

	get watchedFiles(): UriStore {
		return this.#watchedFiles
	}

	async ready(): Promise<void> {
		for (const location of this.#locations) {
			for (const uri of await fileUtil.getAllFiles(this.#externals, location)) {
				this.#watchedFiles.add(uri)
			}
		}
		this.emit('ready', undefined)
	}

	async close(): Promise<void> {}
}

/**
 * Registers a language `spyglasstest` for `.spyglasstest` files, the content of which must be the
 * literal `foo`, along with a checker that always reports {@link TestCheckerMessage}.
 */
const testLanguageInitializer: ProjectInitializer = ({ meta }) => {
	meta.registerLanguage('spyglasstest', {
		extensions: ['.spyglasstest'],
		parser: literal('foo'),
	})
	meta.registerChecker<LiteralNode>('literal', (node, ctx) => {
		ctx.err.report(TestCheckerMessage, node)
	})
}

interface SetupResult {
	errors: Map<string, readonly PosRangeLanguageError[]>
	reportedErrorUris: Set<string>
	project: Project
}

async function setup(
	files: Record<string, string>,
	initializers: ProjectInitializer[] = [],
): Promise<SetupResult> {
	const { fs } = memfs(files, '/')
	const externals = getNodeJsExternals({
		cacheRoot: CacheRoot,
		logger: Logger.noop(),
		nodeFsp: fs.promises as unknown as typeof fsp,
	})

	const project = new Project({
		cacheRoot: CacheRoot,
		defaultConfig: ConfigService.merge(VanillaConfig, { env: { dependencies: [] } }),
		externals,
		initializers: [testLanguageInitializer, ...initializers],
		logger: Logger.noop(),
		projectRoots: [ProjectRoot],
	})
	const errors = new Map<string, readonly PosRangeLanguageError[]>()
	const reportedErrorUris = new Set<string>()
	project.on('documentErrored', ({ uri, errors: documentErrors }) => {
		errors.set(uri, documentErrors)
		if (documentErrors.length) {
			reportedErrorUris.add(uri)
		}
	})

	await project.init()
	await project.ready({
		projectRootsWatcher: new TestFileWatcher(externals, [ProjectRoot]),
	})

	return { errors, reportedErrorUris, project }
}

describe('Project', () => {
	it('replaces older asynchronous analysis when edits overlap', async () => {
		const uri = `${ProjectRoot}edit.spyglasstest`
		let release!: () => void
		let started!: () => void
		const gate = new Promise<void>(resolve => {
			release = resolve
		})
		const binding = new Promise<void>(resolve => {
			started = resolve
		})
		const { project } = await setup({ '/root/edit.spyglasstest': 'foo' }, [({ meta }) => {
			meta.registerLanguage('spyglasstest', {
				extensions: ['.spyglasstest'],
				parser: literal('foo', 'bar'),
			})
			meta.registerBinder<LiteralNode>('literal', async (node, ctx) => {
				if (ctx.doc.version === 1) {
					started()
					await gate
				}
				ctx.symbols.query(ctx.doc, 'test', node.value).enter({
					contribution: {},
					usage: { type: 'definition', node },
				})
			})
		}])
		try {
			await project.onDidOpen(uri, 'spyglasstest', 0, 'foo')
			const older = project.onDidChange(uri, [{ text: 'foo' }], 1)
			await binding
			const newer = project.onDidChange(uri, [{ text: 'bar' }], 2)
			release()
			await Promise.all([older, newer])
			assert.deepEqual(Object.keys(project.symbolStorage.global['test']!), ['bar'])
			assert.equal(project.getClientManaged(uri)?.doc.version, 2)
		} finally {
			release()
			await project.close()
		}
	})

	it('keeps view-specific metadata when a project symbol has the same name', async () => {
		const uri = 'file:///external/view.spyglasstest'
		const { project } = await setup({ '/root/local.spyglasstest': 'foo' }, [({ meta }) => {
			meta.registerBinder<LiteralNode>('literal', (node, ctx) => {
				ctx.symbols.query(ctx.doc, 'test', 'shared').enter({
					contribution: { desc: ctx.doc.uri },
					usage: { type: 'definition', node },
				})
			})
			meta.registerChecker<LiteralNode>('literal', () => {})
		}])
		try {
			const before = SymbolTable.serialize(project.symbolStorage.global)
			await project.onDidOpen(uri, 'spyglasstest', 0, 'foo')
			const viewed = await project.ensureClientManagedChecked(uri)
			assert.ok(viewed)
			const symbol = viewed.node.children[0].symbol
			assert.ok(
				new SymbolService(project.symbolStorage).resolve(symbol, uri)?.definition?.some(
					l => l.uri === uri,
				),
			)
			assert.equal(SymbolTable.serialize(project.symbolStorage.global), before)
		} finally {
			await project.close()
		}
	})

	it('replaces binder and checker contributions on repeated edits', async () => {
		const uri = `${ProjectRoot}edit.spyglasstest`
		const { project } = await setup({ '/root/edit.spyglasstest': 'foo' }, [({ meta }) => {
			meta.registerBinder<LiteralNode>('literal', async (node, ctx) => {
				await Promise.resolve()
				ctx.symbols.query(ctx.doc, 'test', 'bound').enter({
					usage: { type: 'reference', node },
				})
			})
			meta.registerChecker<LiteralNode>('literal', async (node, ctx) => {
				await Promise.resolve()
				ctx.symbols.query(ctx.doc, 'test', 'checked').enter({
					usage: { type: 'reference', node },
				})
			})
		}])
		try {
			await project.onDidOpen(uri, 'spyglasstest', 0, 'foo')
			for (let version = 1; version <= 3; version++) {
				await project.onDidChange(uri, [{ text: 'foo' }], version)
				await project.ensureClientManagedChecked(uri)
				for (const [identifier, contributor] of [['bound', 'binder'], ['checked', 'checker']]) {
					const usages = new SymbolService(project.symbolStorage).query(
						uri,
						'test',
						identifier,
					).symbolView?.reference
					assert.equal(usages?.length, 1)
					assert.equal(usages?.[0].contributor, contributor)
				}
			}
		} finally {
			await project.close()
		}
	})
	it('watches project configs but only imports language files from dependencies', async () => {
		const { project } = await setup({
			'/root/spyglass.json': JSON.stringify({ env: { dependencies: ['file:///dependency/'] } }),
			'/dependency/spyglass.json': '{}',
			'/dependency/.spyglassrc': '{}',
			'/dependency/.spyglassrc.json': '{}',
			'/dependency/data/demo/recipe/spyglass.json': 'foo',
		}, [({ meta }) => {
			meta.registerLanguage('json', {
				extensions: ['.json'],
				uriPredicate: uri => uri.includes('/data/'),
				parser: literal('foo'),
			})
			meta.registerBinder<LiteralNode>('literal', (node, ctx) => {
				ctx.symbols.query(ctx.doc, 'recipe', 'demo:spyglass').enter({
					contribution: {},
					usage: { type: 'definition', node },
				})
			})
		}])
		try {
			for (const name of ConfigService.ConfigFileNames) {
				assert.equal(project.shouldExclude(ProjectRoot + name), false)
			}
			const uri = 'file:///dependency/data/demo/recipe/spyglass.json'
			assert.deepEqual([...project.dependencyManager.files], [uri])
			const recipe = project.symbolStorage.global.recipe!['demo:spyglass']
			const view = new SymbolService(project.symbolStorage).resolve(recipe, ProjectRoot)
			assert.equal(view?.definition?.[0].uri, uri)
		} finally {
			await project.close()
		}
	})
	it('keeps archive dependency views separate from project files', async t => {
		const { project } = await setup({
			'/root/spyglass.json': JSON.stringify({ env: { dependencies: ['@first', '@second'] } }),
			'/root/local.spyglasstest': 'foo',
		}, [({ meta, externals }) => {
			externals.archive.decompressBall = async bytes => [{
				path: 'spyglass.json',
				type: 'file',
				mode: 0o644,
				mtime: '',
				data: new TextEncoder().encode('{}'),
			}, {
				path: 'value.spyglasstest',
				type: 'file',
				mode: 0o644,
				mtime: '',
				data: new TextEncoder().encode(bytes[0] === 1 ? 'foo' : 'bar'),
			}]
			for (const [name, id] of [['first', 1], ['second', 2]] as const) {
				meta.registerDependencyProvider(
					`@${name}`,
					() => ({ type: 'tarball-ram', name, data: new Uint8Array([id]) }),
				)
			}
			meta.registerLanguage('spyglasstest', {
				extensions: ['.spyglasstest'],
				parser: literal('foo', 'bar'),
			})
			meta.registerBinder<LiteralNode>('literal', (node, ctx) => {
				ctx.symbols.query(ctx.doc, 'function', ctx.doc.uri).enter({
					contribution: {},
					usage: { type: 'definition' },
				})
				node.symbol = ctx.symbols.storage.global.function![ctx.doc.uri]
			})
			meta.registerChecker<LiteralNode>('literal', (node, ctx) => {
				ctx.symbols.query(ctx.doc, 'random_sequence', 'demo:checked').enter({
					contribution: {},
					usage: { type: 'definition', range: node.range },
				})
			})
		}])
		try {
			assert.equal(project.cacheService.imports.length, 2)
			const originalUri = 'archive://first/value.spyglasstest'
			// memfs refuses creation with a read-only mode before writing the data.
			const writeFile = project.externals.fs.writeFile.bind(project.externals.fs)
			t.mock.method(
				project.externals.fs,
				'writeFile',
				(...[uri, data, options]: Parameters<typeof writeFile>) =>
					writeFile(uri, data, { ...options, mode: 0o666 }),
			)
			const mappedUri = (await project.fs.mapToDisk(originalUri))!
			assert.equal(project.fs.mapFromDisk(mappedUri), originalUri)
			const symbolsBefore = SymbolTable.serialize(project.symbolStorage.global)
			const importsBefore = JSON.stringify(project.cacheService.imports)
			await project.onDidOpen(originalUri, 'spyglasstest', 0, 'bar')
			assert.equal(project.getClientManaged(originalUri), undefined)
			for (let i = 0; i < 2; i++) {
				await project.onDidOpen(mappedUri, 'plaintext', i, 'bar')
				const opened = await project.ensureClientManagedChecked(mappedUri)
				assert.equal(project.symbolStorage.global.random_sequence?.['demo:checked'], undefined)
				assert.equal(opened?.doc.uri, originalUri)
				assert.equal(opened?.doc.getText(), 'foo')
				assert.equal(opened?.node.children[0]?.type, 'literal')
				await project.onDidChange(mappedUri, [{ text: 'bar' }], i + 1)
				assert.equal(project.getClientManaged(mappedUri)?.doc.getText(), 'foo')
				assert.equal(SymbolTable.serialize(project.symbolStorage.global), symbolsBefore)
				assert.equal(JSON.stringify(project.cacheService.imports), importsBefore)
				project.onDidClose(mappedUri)
				assert.equal(await project.ensureClientManagedChecked(mappedUri), undefined)
			}
		} finally {
			await project.close()
		}
	})
	for (const drive of ['C:', 'C%3A']) {
		it(`separates project and dependency symbols with a noncanonical Windows drive ${drive}`, async () => {
			const { fs } = memfs({
				'/dependency/public.spyglasstest': 'public',
				'/dependency/internal.spyglasstest': 'internal',
				'/dependency/private.spyglasstest': 'private',
			}, '/')
			const originalExternals = getNodeJsExternals({
				cacheRoot: CacheRoot,
				logger: Logger.noop(),
				nodeFsp: fs.promises as unknown as typeof fsp,
			})
			// Model Windows drive aliases while keeping the fixture portable.
			const originalFs = originalExternals.fs
			const path = (uri: { toString(): string }) =>
				uri.toString().replace(/^file:\/\/\/[cC](?::|%3[aA])\//, 'file:///')
			const externals: Externals = {
				...originalExternals,
				fs: {
					...originalFs,
					stat: uri => originalFs.stat(path(uri)),
					readdir: uri => originalFs.readdir(path(uri)),
					readFile: uri => originalFs.readFile(path(uri)),
				},
			}
			const initializer: ProjectInitializer = ({ meta }) => {
				meta.registerLanguage('spyglasstest', {
					extensions: ['.spyglasstest'],
					parser: literal('public', 'internal', 'private'),
				})
				meta.registerUriBinder((uris, ctx) => {
					for (const uri of uris) {
						ctx.symbols.query(uri, 'function', fileUtil.basename(uri)!)
							.enter({ usage: { type: 'definition', fromFile: true } })
					}
				})
				meta.registerBinder<LiteralNode>('literal', (node, ctx) => {
					const query = ctx.symbols.query(
						ctx.doc,
						'function',
						`${node.value}.spyglasstest`,
					)
					const usage = { type: 'declaration' as const }
					if (node.value === 'private') {
						query.enter({
							contribution: {
								identifier: 'private',
								sourceType: 0,
								access: [{ visibility: 0, visibleWithin: [{ glob: '**/dependency/**' }] }],
							},
							usage,
						})
					} else {
						query.enter({
							contribution: {
								sourceType: SymbolSourceType.Explicit,
								access: [{ visibility: node.value === 'public' ? 3 : 2 }],
							},
							usage,
						})
					}
				})
			}
			const project = new Project({
				cacheRoot: CacheRoot,
				externals,
				logger: Logger.noop(),
				initializers: [initializer],
				projectRoots: [`file:///${drive}/root/`],
				defaultConfig: ConfigService.merge(VanillaConfig, {
					env: { dependencies: [`file:///${drive}/dependency/`] },
				}),
			})
			try {
				await project.init()
				await project.ready()
				const symbols = project.symbolStorage.global.function!
				assert.equal(symbols['internal.spyglasstest'], undefined)
				assert.equal(symbols['private.spyglasstest'], undefined)
				assert.ok(symbols['public.spyglasstest'])
				assert.equal(project.cacheService.imports[0].uri, 'file:///c:/dependency/')
			} finally {
				await project.close()
			}
		})
	}
	it('chooses the first configured copy of a dependency even after a cache reload', async () => {
		const initializer: ProjectInitializer = ({ meta }) => {
			meta.registerLanguage('spyglasstest', {
				extensions: ['.spyglasstest'],
				parser: literal('foo', 'bar'),
			})
			meta.registerBinder<LiteralNode>('literal', (node, ctx) => {
				ctx.symbols.query(ctx.doc, 'function', 'demo:duplicate').enter({
					contribution: { desc: node.value },
					usage: { type: 'definition' },
				})
			})
		}
		const first = 'file:///first/'
		const copy = 'file:///copy/'
		const other = 'file:///other/'
		const { project } = await setup({
			'/root/spyglass.json': JSON.stringify({
				env: { enableSymbolCache: true, dependencies: [first, copy] },
			}),
			'/first/value.spyglasstest': 'foo',
			'/copy/value.spyglasstest': 'foo',
			'/other/value.spyglasstest': 'bar',
		}, [initializer])
		let reloaded: Project | undefined
		try {
			assert.deepEqual(project.cacheService.imports.map(value => value.uri), [first])
			assert.equal(project.getTrackedFiles().includes(`${copy}value.spyglasstest`), false)
			assert.equal(project.roots.includes(copy), false)
			await project.onDidOpen(`${copy}value.spyglasstest`, 'spyglasstest', 0, 'foo')
			await project.close()
			await fileUtil.writeFile(
				project.externals,
				`${ProjectRoot}spyglass.json`,
				JSON.stringify({ env: { enableSymbolCache: true, dependencies: [copy, first] } }),
			)
			reloaded = new Project({
				cacheRoot: CacheRoot,
				externals: project.externals,
				projectRoots: [ProjectRoot],
				logger: Logger.noop(),
				initializers: [initializer],
				defaultConfig: ConfigService.merge(VanillaConfig, { env: { dependencies: [] } }),
			})
			await reloaded.init()
			await reloaded.ready()
			assert.deepEqual(reloaded.cacheService.imports.map(value => value.uri), [copy])
			reloaded.config = ConfigService.merge(reloaded.config, { env: { dependencies: [first] } })
			await reloaded.restart()
			reloaded.config = ConfigService.merge(reloaded.config, {
				env: { dependencies: [copy, other] },
			})
			await reloaded.restart()
			assert.deepEqual(reloaded.cacheService.imports.map(value => value.uri), [copy, other])
			const symbolsBefore = SymbolTable.serialize(reloaded.symbolStorage.global)
			await reloaded.onDidOpen(`${other}value.spyglasstest`, 'spyglasstest', 0, 'foo')
			assert.deepEqual(reloaded.cacheService.imports.map(value => value.uri), [copy, other])
			assert.equal(reloaded.shouldExclude(`${other}value.spyglasstest`), false)
			assert.equal(SymbolTable.serialize(reloaded.symbolStorage.global), symbolsBefore)
		} finally {
			await project.close()
			await reloaded?.close()
		}
	})
	it('loads changed dependency content at the same URI', async () => {
		const initializer: ProjectInitializer = ({ meta }) => {
			meta.registerLanguage('spyglasstest', {
				extensions: ['.spyglasstest'],
				parser: literal('foo', 'bar'),
			})
			meta.registerBinder<LiteralNode>('literal', (node, ctx) => {
				ctx.symbols.query(ctx.doc, 'function', 'demo:cached').enter({
					contribution: { desc: node.value },
					usage: { type: 'definition' },
				})
			})
		}
		const { project } = await setup({
			'/root/spyglass.json': JSON.stringify({ env: { dependencies: ['file:///dependency/'] } }),
			'/dependency/value.spyglasstest': 'foo',
		}, [initializer])
		let reloaded: Project | undefined
		try {
			await project.close()
			const previous = project.cacheService.imports[0]
			await fileUtil.writeFile(project.externals, 'file:///dependency/value.spyglasstest', 'bar')
			reloaded = new Project({
				cacheRoot: CacheRoot,
				externals: project.externals,
				projectRoots: [ProjectRoot],
				logger: Logger.noop(),
				initializers: [initializer],
				defaultConfig: ConfigService.merge(VanillaConfig, { env: { dependencies: [] } }),
			})
			await reloaded.init()
			await reloaded.ready()
			const current = reloaded.cacheService.imports[0]
			assert.equal(current.uri, previous.uri)
			assert.notEqual(current.checksum, previous.checksum)
			const symbol = reloaded.symbolStorage.global.function!['demo:cached']
			assert.equal(
				new SymbolService(reloaded.symbolStorage).resolve(symbol, ProjectRoot)?.desc,
				'bar',
			)
		} finally {
			await project.close()
			await reloaded?.close()
		}
	})
	it('isolates directory dependency edits from the project until restart', async () => {
		const uri = 'file:///dependency/value.spyglasstest'
		const files: Record<string, string> = {
			'/root/spyglass.json': JSON.stringify({ env: { dependencies: ['file:///dependency/'] } }),
			'/dependency/value.spyglasstest': 'foo',
		}
		const { project } = await setup(files, [({ meta }) => {
			meta.registerLanguage('spyglasstest', {
				extensions: ['.spyglasstest'],
				parser: literal('foo', 'bar'),
			})
			meta.registerBinder<LiteralNode>('literal', (node, ctx) => {
				ctx.symbols.query(ctx.doc, 'test', fileUtil.basename(ctx.doc.uri)).enter({
					contribution: { access: [{ visibility: 3 }], desc: node.value },
					usage: { type: 'declaration', node },
				})
			})
			meta.registerChecker<LiteralNode>('literal', (node, ctx) => {
				ctx.symbols.query({ doc: ctx.doc, node }, 'objective', 'calc.dnt').enter({
					contribution: {},
					usage: { type: 'definition', node },
				})
			})
		}])
		const description = () =>
			new SymbolService(project.symbolStorage).resolve(
				project.symbolStorage.global['test']!['value.spyglasstest'],
				ProjectRoot,
			)?.desc
		try {
			assert.equal(description(), 'foo')
			const symbolsBefore = SymbolTable.serialize(project.symbolStorage.global)
			await project.onDidOpen(uri, 'spyglasstest', 0, 'foo')
			const opened = await project.ensureClientManagedChecked(uri)
			assert.equal(opened?.node.children[0]?.symbol?.identifier, 'calc.dnt')
			assert.equal(SymbolTable.serialize(project.symbolStorage.global), symbolsBefore)
			await project.onDidChange(uri, [{ text: 'bar' }], 1)
			assert.equal((await project.ensureClientManagedChecked(uri))?.doc.getText(), 'bar')
			assert.equal(SymbolTable.serialize(project.symbolStorage.global), symbolsBefore)
			await project.onDidOpen(uri, 'spyglasstest', 3, 'foo')
			await fileUtil.writeFile(project.externals, uri, 'bar')
			await project.restart()
			assert.equal(description(), 'bar')
			assert.equal(project.getClientManaged(uri)?.doc.getText(), 'foo')
		} finally {
			await project.close()
		}
	})
	it('keeps symbols and checksums from workspace-external documents out of the project', async () => {
		const uri = 'file:///external/file.spyglasstest'
		const { project } = await setup({
			'/root/spyglass.json': '{}',
			'/external/file.spyglasstest': 'foo',
		}, [({ meta }) => {
			meta.registerUriBinder((uris, ctx) => {
				for (const uri of uris) {
					ctx.symbols.query(uri, 'function', 'demo:external').enter({
						usage: { type: 'definition', fromFile: true },
					})
				}
			})
			meta.registerBinder<LiteralNode>('literal', (node, ctx) => {
				ctx.symbols.query({ doc: ctx.doc, node }, 'objective', 'external').enter({
					contribution: {},
					usage: { type: 'definition', node },
				})
			})
		}])
		try {
			const symbolsBefore = SymbolTable.serialize(project.symbolStorage.global)
			await project.onDidOpen(uri, 'spyglasstest', 0, 'foo')
			const opened = await project.ensureClientManagedChecked(uri)
			assert.equal(opened?.node.children[0]?.symbol?.identifier, 'external')
			assert.equal(project.cacheService.checksums.files[uri], undefined)
			assert.equal(project.cacheService.errors[uri], undefined)
			await project.ensureBindingStarted(uri)
			assert.equal(SymbolTable.serialize(project.symbolStorage.global), symbolsBefore)
		} finally {
			await project.close()
		}
	})
	it('restores project symbols and binds dependencies again after cache reload', async () => {
		const names = [
			'public',
			'internal',
			'private',
			'namespace_internal',
			'namespace_restricted',
			'own_internal',
			'shared',
			'internal_shadow',
			'use_dependency',
			'external',
		]
		const dependencyReads: boolean[] = []
		const initializer: ProjectInitializer = ({ meta }) => {
			meta.resolveResourceLocation = mockResourceLocation
			meta.registerLanguage('spyglasstest', {
				extensions: ['.spyglasstest'],
				parser: literal(...names),
			})
			meta.registerUriBinder((uris, ctx) => {
				for (const uri of uris.filter(uri => uri.endsWith('.spyglasstest'))) {
					const name = fileUtil.basename(uri).replace('.spyglasstest', '')
					ctx.symbols.query(uri, 'function', `demo:${name}`).enter({
						usage: { type: 'definition', fromFile: true },
					})
				}
			})
			meta.registerBinder<LiteralNode>('literal', async (node, ctx) => {
				const name = node.value
				const identifier = name === 'internal_shadow' ? 'public' : name
				const query = ctx.symbols.query(
					ctx.doc,
					'function',
					`demo:${identifier}`,
				)
				if (name === 'use_dependency') {
					await ctx.ensureBindingStarted(
						'file:///second_dependency/data/demo/function/external.spyglasstest',
					)
					dependencyReads.push(
						SymbolUtil.isDeclared(
							ctx.symbols.query(ctx.doc, 'function', 'demo:external').symbolView,
						),
					)
				}
				if (
					name.includes('internal')
					|| (name === 'shared' && ctx.doc.uri.startsWith(ProjectRoot))
				) {
					query.enter({
						contribution: {
							sourceType: SymbolSourceType.Explicit,
							access: [{ visibility: 2 }],
							desc: 'internal base',
							data: 'internal data',
						},
						usage: { type: 'declaration', node },
					})
				} else if (name === 'public' || name === 'shared') {
					query.enter({
						contribution: {
							sourceType: SymbolSourceType.Explicit,
							access: [{ visibility: 3 }],
							desc: 'public base',
						},
						usage: { type: 'declaration', node },
					})
				}
				if (name.startsWith('namespace_') || name === 'private') {
					query.enter({
						contribution: {
							identifier: `private:${ctx.doc.uri}`,
							access: [{
								visibility: 0,
								visibleWithin: [{ glob: 'file:///dependency/**' }],
							}],
							sourceType: 0,
						},
						usage: { type: 'declaration', node },
					})
				}
				if (name.startsWith('namespace_')) {
					query.enter({
						contribution: {
							identifier: `namespace:${ctx.doc.uri}`,
							access: [{
								visibility: 1,
								visibleWithin: [{ namespace: 'demo', glob: '**/data/demo/**' }],
							}],
							desc: 'namespace documentation',
							sourceType: 0,
						},
						usage: { type: 'declaration', node },
					})
				}
			})
		}
		const files: Record<string, string> = {
			'/root/spyglass.json': JSON.stringify({
				env: {
					enableSymbolCache: true,
					dependencies: [
						'file:///dependency/',
						'file:///second_dependency/',
						'file:///hidden_dependency/',
					],
				},
			}),
			'/hidden_dependency/data/demo/function/internal.spyglasstest': 'internal',
			'/root/data/demo/function/own_internal.spyglasstest': 'own_internal',
			'/root/data/demo/function/shared.spyglasstest': 'shared',
			'/second_dependency/data/demo/function/public.spyglasstest': 'internal_shadow',
			'/second_dependency/data/demo/function/external.spyglasstest': 'external',
		}
		for (
			const name of names.filter(name =>
				!['own_internal', 'internal_shadow', 'external'].includes(name)
			)
		) {
			files[`/dependency/data/demo/function/${name}.spyglasstest`] = name
		}
		const { project } = await setup(files, [initializer])
		const assertExports = (project: Project) => {
			const service = new SymbolService(project.symbolStorage)
			const symbols = project.symbolStorage.global.function!
			assert.equal(
				service.resolve(symbols['demo:public'], ProjectRoot)?.desc,
				'public base',
			)
			assert.equal(
				service.resolve(symbols['demo:public'], ProjectRoot)?.definition?.length,
				1,
			)
			assert.equal(symbols['demo:internal'], undefined)
			assert.equal(symbols['demo:private'], undefined)
			assert.equal(
				service.resolve(symbols['demo:shared'], ProjectRoot)?.desc,
				'internal base',
			)
			for (const name of ['namespace_internal', 'namespace_restricted']) {
				const symbol = symbols[`demo:${name}`]
				const view = service.resolve(
					symbol,
					`${ProjectRoot}data/demo/function/use.spyglasstest`,
				)
				assert.equal(view?.desc, 'namespace documentation')
				assert.equal(view?.definition?.length, 1)
				assert.equal(
					service.resolve(
						symbol,
						`${ProjectRoot}data/other/function/use.spyglasstest`,
					),
					undefined,
				)
			}
		}
		try {
			assertExports(project)
			assert.deepEqual(dependencyReads, [false])
			assert.equal(
				SymbolUtil.isDeclared(new SymbolService(project.symbolStorage).resolve(
					project.symbolStorage.global.function!['demo:external'],
					ProjectRoot,
				)),
				true,
			)
			await project.close()
			assert.deepEqual(project.cacheService.imports.map(value => value.uri).sort(), [
				'file:///dependency/',
				'file:///hidden_dependency/',
				'file:///second_dependency/',
			])
			const reloaded = new Project({
				cacheRoot: CacheRoot,
				externals: project.externals,
				projectRoots: [ProjectRoot],
				logger: Logger.noop(),
				initializers: [initializer],
				defaultConfig: ConfigService.merge(VanillaConfig, { env: { dependencies: [] } }),
			})
			try {
				await reloaded.init()
				assert.deepEqual(reloaded.cacheService.imports, project.cacheService.imports)
				const cached = reloaded.symbolStorage.global.function!
				assert.equal(cached['demo:public'], undefined)
				assert.equal(cached['demo:external'], undefined)
				assert.equal(cached['demo:shared'].contributions.length, 1)
				assert.equal(cached['demo:shared'].contributions[0].desc, 'internal base')
				assert.equal(cached['demo:shared'].usages.definition?.length, 1)
				await reloaded.ready({
					projectRootsWatcher: new TestFileWatcher(project.externals, [ProjectRoot]),
				})
				assertExports(reloaded)
				await reloaded.onDidOpen(
					'file:///dependency/data/demo/function/internal.spyglasstest',
					'spyglasstest',
					0,
					'internal',
				)
				assertExports(reloaded)
				assert.deepEqual(dependencyReads, [false, false])
				const service = new SymbolService(reloaded.symbolStorage)
				service.query(
					`${ProjectRoot}private/doc.mcfunction`,
					'function',
					'demo:public',
				)
					.enter({
						contribution: {
							identifier: 'local-doc',
							sourceType: 0,
							access: [{
								visibility: 0,
								visibleWithin: [{ glob: `${ProjectRoot}private/**` }],
							}],
							desc: 'local private',
						},
						usage: { type: 'declaration' },
					})
				const raw = reloaded.symbolStorage.global.function!['demo:public']
				assert.equal(
					service.resolve(raw, `${ProjectRoot}outside.mcfunction`)?.desc,
					'public base',
				)
				reloaded.config = ConfigService.merge(reloaded.config, {
					env: { dependencies: ['file:///second_dependency/'] },
				})
				await reloaded.restart()
				assert.deepEqual(reloaded.cacheService.imports.map(value => value.uri), [
					'file:///second_dependency/',
				])
				const restored = new SymbolService(reloaded.symbolStorage)
				const remaining = reloaded.symbolStorage.global.function!['demo:public']
				assert.equal(
					restored.resolve(remaining, `${ProjectRoot}outside.mcfunction`),
					undefined,
				)
				assert.equal(
					restored.resolve(remaining, `${ProjectRoot}private/use.mcfunction`)?.desc,
					'local private',
				)
			} finally {
				await reloaded.close()
			}
		} finally {
			await project.close()
		}
	})
	it('suppresses undeclared symbol diagnostics in dependency files', async () => {
		const dependencyFile = 'file:///dependency/reference.spyglasstest'
		const projectFile = `${ProjectRoot}reference.spyglasstest`
		const reference = 'demo:missing'
		const { project, errors } = await setup({
			'/root/spyglass.json': JSON.stringify({ env: { dependencies: ['file:///dependency/'] } }),
			'/dependency/reference.spyglasstest': reference,
		}, [({ meta }) => {
			meta.registerLanguage('spyglasstest', {
				extensions: ['.spyglasstest'],
				parser: resourceLocation({ category: 'function', usageType: 'reference' }),
			})
		}])
		try {
			await project.onDidOpen(dependencyFile, 'spyglasstest', 0, reference)
			await project.ensureClientManagedChecked(dependencyFile)
			assert.deepEqual(errors.get(dependencyFile), [])

			await project.onDidOpen(projectFile, 'spyglasstest', 0, reference)
			await project.ensureClientManagedChecked(projectFile)
			assert.equal(errors.get(projectFile)?.length, 1)
			assert.ok(errors.get(projectFile)?.[0].message.includes('undeclaredSymbol'))
		} finally {
			await project.close()
		}
	})
	it('reports access errors through the project lint pipeline and keeps missing names undeclared', async () => {
		const source = `${ProjectRoot}source.spyglasstest`
		const outside = `${ProjectRoot}outside.spyglasstest`
		const { project, errors } = await setup({ '/root/source.spyglasstest': 'demo:example' }, [
			({ meta }) => {
				meta.registerLanguage('spyglasstest', {
					extensions: ['.spyglasstest'],
					parser: resourceLocation({ category: 'function', usageType: 'reference' }),
				})
				meta.registerUriBinder((uris, ctx) => {
					if (uris.includes(source)) {
						ctx.symbols.query(source, 'function', 'demo:example').enter({
							usage: { type: 'definition', fromFile: true },
						})
					}
				})
			},
		])
		try {
			project.config = ConfigService.merge(project.config, { lint: { noAccessToSymbol: false } })
			const symbols = new SymbolService(project.symbolStorage)
			symbols.contributeAs('binder', () => {
				symbols.query(
					`${ProjectRoot}private/doc.spyglasstest`,
					'function',
					'demo:example',
				)
					.enter({
						contribution: {
							identifier: 'private',
							access: [{ visibility: 0, visibleWithin: [{ glob: '**/private/**' }] }],
							sourceType: 0,
						},
						usage: { type: 'declaration' },
					})
			})
			await project.onDidOpen(outside, 'spyglasstest', 0, 'demo:example')
			await project.ensureClientManagedChecked(outside)
			assert.equal(errors.get(outside)?.length, 1)
			assert.ok(errors.get(outside)?.[0].message.includes('noAccessToSymbol'))
			assert.equal(errors.get(outside)?.[0].info?.codeAction, undefined)
			const inside = `${ProjectRoot}private/use.spyglasstest`
			await project.onDidOpen(inside, 'spyglasstest', 0, 'demo:example')
			await project.ensureClientManagedChecked(inside)
			assert.deepEqual(errors.get(inside), [])
			await project.onDidChange(outside, [{ text: 'demo:missing' }], 1)
			await project.ensureClientManagedChecked(outside)
			assert.equal(errors.get(outside)?.length, 1)
			assert.ok(errors.get(outside)?.[0].message.includes('undeclaredSymbol'))
		} finally {
			await project.close()
		}
	})
	describe('analyzeProject()', () => {
		it('Should check all files and emit their errors', async () => {
			const uriA = `${ProjectRoot}a.spyglasstest`
			const uriB = `${ProjectRoot}b.spyglasstest`
			const { errors, project } = await setup({
				'/root/a.spyglasstest': 'foo',
				'/root/b.spyglasstest': 'foo',
			})
			try {
				assert.deepEqual(errors.get(uriA), [])
				assert.deepEqual(errors.get(uriB), [])
				const result = await project.analyzeProject()

				assert.deepEqual(result, { analyzedFiles: 2, cancelled: false, totalFiles: 2 })
				for (const uri of [uriA, uriB]) {
					assert.deepEqual(
						errors.get(uri)?.map((e) => e.message),
						[TestCheckerMessage],
					)
				}
			} finally {
				await project.close()
			}
		})

		it('Should report progress and support cancellation', async () => {
			const { project } = await setup({
				'/root/a.spyglasstest': 'foo',
				'/root/b.spyglasstest': 'foo',
			})
			try {
				const controller = new AbortController()
				const progress: [number, number][] = []
				const result = await project.analyzeProject({
					onProgress: (done, total) => {
						progress.push([done, total])
						if (done === 1) {
							controller.abort()
						}
					},
					signal: controller.signal,
				})

				assert.deepEqual(result, { analyzedFiles: 1, cancelled: true, totalFiles: 2 })
				assert.deepEqual(progress, [[1, 2]])
			} finally {
				await project.close()
			}
		})
	})

	describe('isUserExcluded()', () => {
		const cases: readonly {
			name: string
			exclude: string[]
			uri: string
			shouldExclude: boolean
		}[] = [
			{
				name: 'Should exclude if the glob pattern matches the file URI',
				exclude: ['file:///root/.gitignore/**'],
				uri: 'file:///root/.gitignore/foo',
				shouldExclude: true,
			},
			{
				name:
					'Should not exclude if the glob pattern is only a partial prefix match of the file URI',
				exclude: ['file:///root/.gitignore'],
				uri: 'file:///root/.gitignore/foo',
				shouldExclude: false,
			},
			{
				name:
					'Should not exclude if the glob pattern is only a partial suffix match of the file URI',
				exclude: ['file:///pack1/.gitignore/**'],
				uri: 'file:///root/pack1/.gitignore/foo',
				shouldExclude: false,
			},
			{
				name: 'Should exclude paths with special characters',
				exclude: ['file:///root/测试'],
				uri: 'file:///root/测试',
				shouldExclude: true,
			},
		]
		for (const { name, exclude, uri, shouldExclude } of cases) {
			it(name, () => {
				const actualResult = Project.isUserExcluded(exclude, uri)
				assert.equal(actualResult, shouldExclude)
			})
		}
	})
})
