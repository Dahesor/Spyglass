import picomatch from 'picomatch'
import type { TextDocumentContentChangeEvent } from 'vscode-languageserver-textdocument'
import { TextDocument } from 'vscode-languageserver-textdocument'
import type { Externals, IntervalId } from '../common/index.js'
import {
	bufferToString,
	EventDispatcher,
	getSha1,
	Logger,
	normalizeUri,
	SingletonPromise,
	StateProxy,
	UriStore,
} from '../common/index.js'
import type { AstNode } from '../node/index.js'
import { FileNode } from '../node/index.js'
import { file } from '../parser/index.js'
import { traversePreOrder } from '../processor/index.js'
import type { PosRangeLanguageError } from '../source/index.js'
import { LanguageError, Range, Source } from '../source/index.js'
import { SymbolImport } from '../symbol/imported.js'
import {
	type GlobalSymbolTable,
	LocalSymbol,
	SymbolPath,
	SymbolService,
	SymbolStorage,
	SymbolTable,
	SymbolUtil,
} from '../symbol/index.js'
import { CacheService } from './CacheService.js'
import type { Config, PartialConfig } from './Config.js'
import { ConfigService, LinterConfigValue } from './Config.js'
import {
	BinderContext,
	CheckerContext,
	ContextBase,
	LinterContext,
	ParserContext,
	UriBinderContext,
	UriPredicateContext,
} from './Context.js'
import type { Dependency } from './Dependency.js'
import { DependencyKey } from './Dependency.js'
import { LinterErrorReporter } from './ErrorReporter.js'
import { ArchiveUriSupporter, FileService, FileUriSupporter } from './FileService.js'
import type { RootUriString } from './fileUtil.js'
import { fileUtil } from './fileUtil.js'
import type { FileWatcher } from './FileWatcher.js'
import { MetaRegistry } from './MetaRegistry.js'
import { ProfilerFactory } from './Profiler.js'

const CacheAutoSaveInterval = 600_000 // 10 Minutes.
const DependencyHashConcurrency = 16

export type ProjectInitializerContext = Pick<
	Project,
	| 'cacheRoot'
	| 'config'
	| 'externals'
	| 'isDebugging'
	| 'logger'
	| 'meta'
	| 'projectRoots'
>
export type SyncProjectInitializer = (
	this: void,
	ctx: ProjectInitializerContext,
) => Record<string, string> | void
export type AsyncProjectInitializer = (
	this: void,
	ctx: ProjectInitializerContext,
) => PromiseLike<Record<string, string> | void>
export type ProjectInitializer = SyncProjectInitializer | AsyncProjectInitializer

export interface ProjectOptions {
	cacheRoot: RootUriString
	defaultConfig?: Config
	externals: Externals
	fs?: FileService
	initializers?: readonly ProjectInitializer[]
	isDebugging?: boolean
	logger?: Logger
	profilers?: ProfilerFactory
	/**
	 * File URIs to the roots of this project.
	 */
	projectRoots: RootUriString[]
}

export interface ProjectReadyOptions {
	projectRootsWatcher?: FileWatcher
}

export interface AnalyzeProjectOptions {
	/**
	 * Called after each file has been analyzed.
	 *
	 * @param done The amount of files that have been analyzed so far.
	 * @param total The total amount of files to analyze.
	 */
	onProgress?: (this: void, done: number, total: number) => void
	/**
	 * A signal that can be used to cancel the analysis between two files. Files that have already
	 * been analyzed keep their diagnostics.
	 */
	signal?: AbortSignal
}

export interface AnalyzeProjectResult {
	/**
	 * The amount of files that were analyzed. Equal to `totalFiles` unless the analysis was
	 * cancelled.
	 */
	analyzedFiles: number
	cancelled: boolean
	totalFiles: number
}

export interface DocAndNode {
	doc: TextDocument
	node: FileNode<AstNode>
}

interface DocumentEvent extends DocAndNode {
	isView?: boolean
}
interface DocumentErrorEvent {
	errors: readonly PosRangeLanguageError[]
	uri: string
	version?: number
	isView?: boolean
}
export interface ConfigChangeEvent {
	oldConfig: Config
	newConfig: Config
}
interface FileEvent {
	uri: string
}
interface EmptyEvent {}
interface RootsEvent {
	roots: readonly RootUriString[]
}
interface SymbolRegistrarEvent {
	id: string
	checksum: string | undefined
}

export type ProjectData = Pick<
	Project,
	| 'cacheRoot'
	| 'config'
	| 'ensureBindingStarted'
	| 'externals'
	| 'fs'
	| 'isDebugging'
	| 'logger'
	| 'meta'
	| 'profilers'
	| 'projectRoots'
	| 'roots'
	| 'symbolStorage'
	| 'ctx'
>

/* istanbul ignore next */
/**
 * Manage all tracked documents and errors.
 *
 * The four stages of processing a document:
 * 1. `read` - read the file from the external file system as a `TextDocument`.
 * 2. `parse` - Parse the `TextDocument` into an `AstNode`.
 * 3. `bind` - Bind the `AstNode` and populate both the global symbol table and the local symbol tables on the nodes.
 * 4. `check` (includes `lint`) - Check the `AstNode` with information from the symbol tables.
 *
 * **Caching**
 *
 * The global symbol table along with a list of file URIs and checksums is cached in memory and is periodically saved to disk.
 *
 * The `TextDocument`s and file `AstNode`s (including their local symbol tables) managed by the client are stored in memory until the client sends a `didClose` notification.
 *
 * Some `TextDocument`s may be cached to avoid excessive reading from the file system.
 *
 * **INIT and READY**
 *
 * When a new instance of the {@link Project} class is constructed, its INIT and READY processes are immediately started in serial.
 *
 * During the INIT process of the project, the config and language feature initialization are processed.
 * The Promise returned by the {@link init} function resolves when the INIT process is complete.
 *
 * During the READY process of the project, the whole project is analyzed mainly to populate the global symbol table.
 * The Promise returned by the {@link ready} function resolves when the READY process is complete.
 *
 * The following generally happens during the READY process:
 * 1. A list of file URIs under the project is obtained.
 * 2. The global symbol cache, if available, is loaded and validated against the know list of files.
 *    A list of files that need to be (re)processed is returned in this step.
 * 3. For each files in the new list, the file is read, parsed, bound, and checked.
 *
 * **EDITING**
 *
 * After the READY process is complete, editing text documents as signaled by the client or the file watcher results in the file being re-processed.
 */
export class Project extends EventDispatcher<{
	documentErrored: DocumentErrorEvent
	documentUpdated: DocumentEvent
	documentRemoved: FileEvent
	fileCreated: FileEvent
	fileModified: FileEvent
	fileDeleted: FileEvent
	ready: EmptyEvent
	rootsUpdated: RootsEvent
	symbolRegistrarExecuted: SymbolRegistrarEvent
	configChanged: ConfigChangeEvent
}> {
	private static readonly RootSuffix = '/pack.mcmeta'

	/** Prevent circular binding. */
	readonly #bindingInProgressUris = new Set<string>()
	readonly #cacheSaverIntervalId: IntervalId
	readonly cacheService: CacheService
	/** URI of files that are currently managed by the language client. */
	readonly #clientManagedUris = new Set<string>()
	readonly #clientManagedDocAndNodes = new Map<string, DocAndNode>()
	readonly #documentAnalysis = new Map<string, Promise<void>>()
	readonly #configService: ConfigService
	readonly #symbolUpToDateUris = new Set<string>()
	readonly #initializers: readonly ProjectInitializer[]
	#watcher: FileWatcher | undefined
	get watchedFiles() {
		return this.#watcher?.watchedFiles ?? new UriStore()
	}

	#initPromise: Promise<this> | undefined
	#readyPromise: Promise<this> | undefined
	#isInitialized = false
	#isReady = false
	get isReady(): boolean {
		return this.#isReady
	}

	config!: Config
	readonly externals: Externals
	readonly fs: FileService
	readonly isDebugging: boolean
	readonly logger: Logger
	readonly meta = new MetaRegistry()
	readonly profilers: ProfilerFactory
	/**
	 * Only contains workspace roots.
	 *
	 * Dependencies and other pack roots identified by `pack.mcmeta` are not included.
	 */
	readonly projectRoots: RootUriString[]
	symbolStorage: SymbolStorage

	#dependencyRoots: Set<RootUriString> | undefined
	readonly #dependencyImports = new Map<string, { checksum: string; storage: SymbolStorage }>()
	readonly #ignoredDependencyRoots = new Set<string>()
	#activeDependencyRoot: string | undefined
	#refreshLocalBindings = false

	private isIgnoredDependency(uri: string): boolean {
		for (const root of this.#ignoredDependencyRoots) {
			if (fileUtil.isSubUriOf(uri, root)) {
				return true
			}
		}
		return false
	}

	private ignoreDependency(root: RootUriString, service: SymbolService): void {
		this.#ignoredDependencyRoots.add(root)
		this.#dependencyRoots?.delete(root)
		for (const uri of this.#dependencyFiles ?? []) {
			if (fileUtil.isSubUriOf(uri, root)) {
				this.#dependencyFiles!.delete(uri)
				this.#symbolUpToDateUris.delete(uri)
				service.clear({ uri })
				delete this.cacheService.checksums.files[uri]
				this.emit('documentErrored', { uri, errors: [] })
			}
		}
	}

	/** Select the appropriate symbol table for a given URI. */
	private selectSymbolStorage(uri: string): SymbolStorage {
		if (uri.endsWith('.mcdoc')) {
			return this.symbolStorage
		}
		for (const [root, entry] of this.#dependencyImports) {
			if (fileUtil.isSubUriOf(uri, root)) {
				for (const category of ['mcdoc', 'mcdoc/dispatcher']) {
					entry.storage.global[category] = this.symbolStorage.global[category] ??= {}
				}
				return entry.storage
			}
		}
		return this.symbolStorage
	}

	private publishDependency(
		root: string,
		symbolService = new SymbolService(this.symbolStorage),
	): void {
		const entry = this.#dependencyImports.get(root)!
		const exported = SymbolTable.getDependencyExports(entry.storage.global, entry.checksum)
		SymbolImport.removeDependencySymbols(symbolService, entry.checksum, false)
		SymbolImport.mergeDependencySymbols(symbolService, exported)
	}
	#dependencyFiles: Set<string> | undefined

	#roots: readonly RootUriString[] = []
	/**
	 * All tracked root URIs. Each URI in this array is guaranteed to end with a slash (`/`).
	 *
	 * Includes the roots of all dependencies, the project root, and all data pack roots identified
	 * by `pack.mcmeta` files.
	 *
	 * Some URIs in the array may overlap with each other. In such cases, the deeper ones are guaranteed to come
	 * before the shallower ones (e.g. `file:///foo/bar/` will come before `file:///foo/`).
	 *
	 * This list is not available during pack initialization.
	 */
	get roots(): readonly RootUriString[] {
		return this.#roots
	}

	#ctx!: Record<string, string>
	/**
	 * Arbitrary information that will be included in the `project` property of all `Context`s.
	 */
	get ctx() {
		return this.#ctx
	}

	readonly #cacheRoot: RootUriString
	/**
	 * File URI to a directory where all cache files of Spyglass should be stored.
	 */
	get cacheRoot(): RootUriString {
		return this.#cacheRoot
	}

	private updateRoots(): void {
		const rawRoots = [...this.#dependencyRoots ?? [], ...this.projectRoots]
		const ans = new Set(rawRoots)
		// Identify roots indicated by `pack.mcmeta`.
		for (const file of this.getTrackedFiles()) {
			if (file.endsWith(Project.RootSuffix) && rawRoots.some((r) => file.startsWith(r))) {
				ans.add(file.slice(0, 1 - Project.RootSuffix.length) as RootUriString)
			}
		}
		this.#roots = [...ans].sort((a, b) => b.length - a.length)
		this.emit('rootsUpdated', { roots: this.#roots })
	}

	/**
	 * Get all files that are tracked and supported.
	 *
	 * Files in cached archives may not show up in the result as those files
	 * are not loaded into the memory.
	 */
	getTrackedFiles(): string[] {
		const supportedFiles = [
			...this.#dependencyFiles ?? [],
			...[...this.watchedFiles].filter(uri => this.isProjectFile(uri)),
		]
			.filter(uri => !this.isIgnoredDependency(uri))
		this.logger.info(
			`[Project#getTrackedFiles] Listed ${supportedFiles.length} supported files`,
		)
		return supportedFiles
	}

	constructor(
		{
			cacheRoot,
			defaultConfig,
			externals,
			fs = FileService.create(externals, cacheRoot),
			initializers = [],
			isDebugging = false,
			logger = Logger.create(),
			profilers = ProfilerFactory.noop(),
			projectRoots,
		}: ProjectOptions,
	) {
		super()
		this.#cacheRoot = cacheRoot
		this.externals = externals
		this.fs = fs
		this.#initializers = initializers
		this.isDebugging = isDebugging
		this.logger = logger
		this.profilers = profilers
		this.projectRoots = projectRoots.map(root => fileUtil.ensureEndingSlash(normalizeUri(root)))

		this.cacheService = new CacheService(cacheRoot, this)
		this.#configService = new ConfigService(this, defaultConfig)
		this.symbolStorage = this.createSymbolStorage({})

		this.#ctx = {}

		this.logger.info(`[Project] [init] cacheRoot = ${cacheRoot}`)
		this.logger.info(`[Project] [init] projectRoots = ${projectRoots.join(' ')}`)

		this.#configService.on('changed', ({ config }) => {
			const oldConfig = this.config
			this.config = config
			this.logger.info('[Project] [Config] Changed')
			this.emit('configChanged', { oldConfig, newConfig: config })
		}).on(
			'error',
			({ error, uri }) => this.logger.error(`[Project] [Config] Failed loading ${uri}`, error),
		)

		this.#cacheSaverIntervalId = setInterval(
			() => this.cacheService.save(),
			CacheAutoSaveInterval,
		)

		this.on('documentUpdated', ({ doc, node, isView }) => {
			// if (!this.#isReady) {
			// 	return
			// }
			this.emit('documentErrored', {
				errors: FileNode.getErrors(node).map((e) => LanguageError.withPosRange(e, doc)),
				uri: doc.uri,
				version: doc.version,
				isView,
			})
		}).on('documentRemoved', ({ uri }) => {
			this.emit('documentErrored', { errors: [], uri })
		}).on('fileCreated', async ({ uri }) => {
			if (uri.endsWith(Project.RootSuffix)) {
				this.updateRoots()
			}
			this.bindUri(uri)
			return this.ensureBindingStarted(uri)
		}).on('fileModified', async ({ uri }) => {
			this.removeCachedTextDocument(uri)
			this.#symbolUpToDateUris.delete(uri)
			if (this.isOnlyWatched(uri)) {
				await this.ensureBindingStarted(uri)
			}
		}).on('fileDeleted', ({ uri }) => {
			if (uri.endsWith(Project.RootSuffix)) {
				this.updateRoots()
			}
			this.#symbolUpToDateUris.delete(uri)
			new SymbolService(this.symbolStorage).clear({ uri })
			this.tryClearingCache(uri)
		}).on('ready', () => {
			this.#refreshLocalBindings = false
			this.#isReady = true
			// Recheck client managed files after the READY process, as they may have incomplete results and are user-facing.
			const promises: Promise<unknown>[] = []
			for (const { doc, node } of this.#clientManagedDocAndNodes.values()) {
				promises.push(this.bindAndCheck(doc, node))
			}
			Promise.all(promises).catch(e =>
				this.logger.error(
					'[Project#ready] Error occurred when rechecking client managed files after READY',
					e,
				)
			)
		})
	}

	/**
	 * Load the config file and initialize parsers and processors.
	 */
	async init(): Promise<this> {
		return (this.#initPromise ??= this.#init())
	}

	async #init(): Promise<this> {
		this.#isInitialized = false

		const callIntializers = async () => {
			const initCtx: ProjectInitializerContext = {
				cacheRoot: this.cacheRoot,
				config: this.config,
				externals: this.externals,
				isDebugging: this.isDebugging,
				logger: this.logger,
				meta: this.meta,
				projectRoots: this.projectRoots,
			}
			const results = await Promise.allSettled(this.#initializers.map((init) => init(initCtx)))
			let ctx: Record<string, string> = {}
			results.forEach(async (r, i) => {
				if (r.status === 'rejected') {
					this.logger.error(
						`[Project] [callInitializers] [${i}] “${this.#initializers[i].name}”`,
						r.reason,
					)
				} else if (r.value) {
					ctx = { ...ctx, ...r.value }
				}
			})
			this.#ctx = ctx
		}

		const __profiler = this.profilers.get('project#init')

		this.config = await this.#configService.load()
		__profiler.task('Load Config')

		const { symbols } = await this.cacheService.load()
		this.symbolStorage = this.createSymbolStorage(symbols)
		__profiler.task('Load Cache')

		await callIntializers()
		__profiler.task('Initialize').finalize()

		this.#isInitialized = true

		return this
	}

	/**
	 * Finish the initial run of parsing, binding, and checking the entire project.
	 */
	async ready(options: ProjectReadyOptions = {}): Promise<this> {
		return (this.#readyPromise ??= this.#ready(options))
	}

	async #ready({ projectRootsWatcher }: ProjectReadyOptions = {}): Promise<this> {
		if (!this.#isInitialized) {
			throw new Error('Project.ready() must be called after Project.init() resolves')
		}

		this.#isReady = false
		this.#ignoredDependencyRoots.clear()

		this.#watcher = projectRootsWatcher

		const getDependencies = async () => {
			const dependencies: Dependency[] = []
			for (const input of this.config.env.dependencies) {
				try {
					if (DependencyKey.is(input)) {
						const provider = this.meta.getDependencyProvider(input)
						if (!provider) {
							throw new Error(`No provider for ${input}`)
						}

						dependencies.push(await provider())
						this.logger.info(
							`[Project] [getDependencies] Executed provider “${input}”`,
						)
					} else {
						const stats = await this.externals.fs.stat(input)
						if (stats.isDirectory()) {
							dependencies.push({ type: 'directory', uri: input })
						} else if (stats.isFile()) {
							dependencies.push({ type: 'tarball-file', uri: input })
						} else {
							throw new Error('Unsupported file entry type')
						}
					}
				} catch (e) {
					this.logger.error(`[Project] [getDependencies] Bad dependency “${input}”`, e)
				}
			}
			return dependencies
		}
		const listDependencyFiles = async () => {
			const dependencies = await getDependencies()
			const fileUriSupporter = await FileUriSupporter.create(
				dependencies,
				this.externals,
				this.logger,
			)
			const archiveUriSupporter = await ArchiveUriSupporter.create(
				dependencies,
				this.externals,
				this.logger,
			)
			this.fs.register('file:', fileUriSupporter, true)
			this.fs.register(ArchiveUriSupporter.Protocol, archiveUriSupporter, true)
		}
		const listProjectFiles = async () => {
			if (!this.#watcher) {
				return
			}

			this.#watcher
				.on('add', (uri) => {
					if (!this.#isReady || !this.isProjectFile(uri) || this.shouldExclude(uri)) {
						return
					}
					this.emit('fileCreated', { uri })
				})
				.on('change', (uri) => {
					if (!this.#isReady || !this.isProjectFile(uri) || this.shouldExclude(uri)) {
						return
					}
					this.emit('fileModified', { uri })
				})
				.on('unlink', (uri) => {
					if (!this.isProjectFile(uri)) {
						return
					}
					// No `this.shouldExclude(uri)` check here as `unlink` events may be sent for
					// hot-reload file exclusions. We want to be able to clean up the symbols for these
					// excluded files.
					this.emit('fileDeleted', { uri })
				})
				.on('error', (e) => {
					this.logger.error('[Project#watcher]', e)
				})

			await this.#watcher.ready()
		}

		const __profiler = this.profilers.get('project#ready')

		await Promise.all([listDependencyFiles(), listProjectFiles()])

		this.#dependencyFiles = new Set([...this.fs.listFiles()]
			.filter((uri) => !this.shouldExclude(uri)))
		this.#dependencyRoots = new Set(this.fs.listRoots())

		this.updateRoots()
		__profiler.task('List URIs')
		const symbolService = new SymbolService(this.symbolStorage)
		for (const [id, { checksum, registrar }] of this.meta.symbolRegistrars) {
			const cacheChecksum = this.cacheService.checksums.symbolRegistrars[id]
			if (cacheChecksum === undefined || checksum !== cacheChecksum) {
				symbolService.clear({ contributor: `symbol_registrar/${id}` })
				symbolService.contributeAs(`symbol_registrar/${id}`, () => {
					registrar(symbolService, { logger: this.logger })
				})
				this.emit('symbolRegistrarExecuted', { id, checksum })
			} else {
				this.logger.info(`[SymbolRegistrar] Skipped “${id}” thanks to cache ${checksum}`)
			}
		}
		__profiler.task('Register Symbols')

		const previousImports = new Map(
			this.cacheService.imports.map(({ uri, checksum }) => [uri, checksum]),
		)
		const obsoleteProviders = new Set<string>()
		this.#dependencyImports.clear()
		const dependencyChecksums = new Map<string, string>()
		// Reuse these hashes during cache validation.
		const dependencyHashes = new Map<string, string>()
		const unreadable = new Set<string>()
		const dependencies = this.#dependencyFiles
		const pendingFiles = dependencies.values()
		const hashFiles = async () => {
			for (const uri of pendingFiles) {
				try {
					dependencyHashes.set(uri, await this.fs.hash(uri))
				} catch (error) {
					if (
						this.externals.error.isKind(error, 'ENOENT')
						|| this.externals.error.isKind(error, 'EISDIR')
					) {
						dependencies.delete(uri)
						delete this.cacheService.checksums.files[uri]
						this.emit('fileDeleted', { uri })
					} else {
						unreadable.add(uri)
						this.logger.error(`[Project#ready] Failed hashing dependency file ${uri}`, error)
					}
				}
			}
		}
		const workerCount = Math.min(DependencyHashConcurrency, dependencies.size)
		await Promise.all(Array.from({ length: workerCount }, hashFiles))
		const packages = []
		for (const root of this.#dependencyRoots) {
			const files = [...dependencies].filter(uri => fileUtil.isSubUriOf(uri, root)).sort()
			if (files.some(uri => unreadable.has(uri))) {
				// A partial fingerprint could identify this as a different, valid package.
				this.ignoreDependency(root, symbolService)
				continue
			}
			const hashes = files.map(uri => [uri.slice(root.length), dependencyHashes.get(uri)!])
			packages.push({ root, files, checksum: await getSha1(JSON.stringify(hashes)) })
		}
		// Keep an unchanged cached package ahead of newly added copies, regardless of config order.
		packages.sort((a, b) =>
			Number(previousImports.get(b.root) === b.checksum)
			- Number(previousImports.get(a.root) === a.checksum)
		)
		const importedChecksums = new Set<string>()
		for (const { root, files, checksum } of packages) {
			if (importedChecksums.has(checksum)) {
				this.ignoreDependency(root, symbolService)
				continue
			}
			importedChecksums.add(checksum)
			dependencyChecksums.set(root, checksum)
			const previous = previousImports.get(root)
			previousImports.delete(root)
			if (previous === checksum) {
				for (const uri of files) {
					if (!uri.endsWith('.mcdoc')) {
						this.#symbolUpToDateUris.add(uri)
					}
				}
			} else {
				if (previous !== undefined) {
					obsoleteProviders.add(previous)
				}
				for (const uri of files) {
					this.removeCachedTextDocument(uri)
				}
				this.#dependencyImports.set(root, { checksum, storage: this.createSymbolStorage({}) })
			}
		}
		for (const checksum of previousImports.values()) {
			obsoleteProviders.add(checksum)
		}
		for (const checksum of importedChecksums) {
			obsoleteProviders.delete(checksum)
		}
		this.updateRoots()
		this.#refreshLocalBindings = obsoleteProviders.size > 0 || this.#dependencyImports.size > 0
		for (const provider of obsoleteProviders) {
			SymbolImport.removeDependencySymbols(symbolService, provider)
		}
		const dependencyFilesToBind = [...this.#dependencyFiles].filter(uri =>
			// It is semantically not very clear to randomly include mcdoc files here
			// Consider refactor this later
			uri.endsWith('.mcdoc')
			|| this.selectSymbolStorage(uri) !== this.symbolStorage
		)

		const cachedErrorUris = Object.keys(this.cacheService.errors)

		const { addedFiles, changedFiles, removedFiles } = await this.cacheService.validate(
			dependencyHashes,
		)
		this.logger.info(
			`[Project#ready] Files added/changed/removed: ${addedFiles.length}/${changedFiles.length}/${removedFiles.length}`,
		)
		for (const uri of removedFiles) {
			this.emit('fileDeleted', { uri })
		}
		__profiler.task('Validate Cache')

		if (addedFiles.length > 0 || dependencyFilesToBind.length > 0) {
			this.bindUri([
				...new Set([
					...addedFiles.filter(
						uri => (!this.#dependencyFiles!.has(uri) || uri.endsWith('.mcdoc')),
					),
					...dependencyFilesToBind,
				]),
			])
		}
		for (const root of this.#dependencyImports.keys()) {
			this.publishDependency(root, symbolService)
		}
		__profiler.task('Bind URIs')

		const localFiles = this.#refreshLocalBindings
			? this.getTrackedFiles().filter(uri => !this.#dependencyFiles!.has(uri))
			: [...addedFiles, ...changedFiles].filter(uri => !this.#dependencyFiles!.has(uri))
		const files = [...new Set([...dependencyFilesToBind, ...localFiles])].sort(
			this.meta.uriSorter,
		)
		__profiler.task('Sort URIs')

		const fileCountByExtension = new Map<string, number>()
		for (const file of files) {
			const ext = fileUtil.extname(file)?.replace(/^\./, '')
			if (ext) {
				fileCountByExtension.set(ext, (fileCountByExtension.get(ext) ?? 0) + 1)
			}
		}
		this.logger.info(`[Project#ready] == Files to bind ==`)
		for (const [ext, count] of fileCountByExtension.entries()) {
			this.logger.info(`[Project#ready] File extension ${ext}: ${count}`)
		}

		const __bindProfiler = this.profilers.get('project#ready#bind', 'top-n', 50)
		// Shared mcdoc dispatchers must be available even when no other module imports them.
		for (
			const uri of files.filter(uri => this.#dependencyFiles!.has(uri) && uri.endsWith('.mcdoc'))
		) {
			await this.ensureBindingStarted(uri)
			__bindProfiler.task(uri)
		}
		for (const root of this.#dependencyImports.keys()) {
			this.#activeDependencyRoot = root
			for (
				const uri of files.filter(uri =>
					!uri.endsWith('.mcdoc') && fileUtil.isSubUriOf(uri, root)
				)
			) {
				await this.ensureBindingStarted(uri)
				__bindProfiler.task(uri)
			}
			this.publishDependency(root, symbolService)
		}
		this.#activeDependencyRoot = undefined
		for (const uri of files.filter(uri => !this.#dependencyFiles!.has(uri))) {
			await this.ensureBindingStarted(uri)
			__bindProfiler.task(uri)
		}
		__bindProfiler.finalize()
		this.#dependencyImports.clear()
		symbolService.trim()
		this.cacheService.imports = [...dependencyChecksums].map(([uri, checksum]) => ({
			uri,
			checksum,
		}))
		__profiler.task('Bind Files')

		await this.refreshCachedErrors(cachedErrorUris)
		for (const uri of new Set([...this.getTrackedFiles(), ...cachedErrorUris])) {
			this.emit('documentErrored', {
				errors: this.isFromDependency(uri) && !this.#clientManagedUris.has(uri)
					? []
					: this.cacheService.getErrors(uri),
				uri,
			})
		}
		if (cachedErrorUris.length) {
			await this.cacheService.save()
		}
		__profiler.task('Refresh Errors')

		__profiler.finalize()
		this.emit('ready', {})

		this.#isReady = true

		return this
	}

	/** Recheck cached project diagnostics against the fully bound symbol table. */
	private async refreshCachedErrors(uris: readonly string[]): Promise<void> {
		for (const uri of uris) {
			if (!this.isProjectFile(uri)) {
				continue
			}
			try {
				const doc = this.shouldExclude(uri) ? undefined : await this.read(uri)
				if (doc) {
					const node = this.parse(doc)
					await this.bindAndCheck(doc, node)
					this.emit('documentUpdated', { doc, node })
				} else {
					this.emit('documentErrored', { uri, errors: [] })
				}
			} catch (e) {
				this.logger.error(`[Project#refreshCachedErrors] ${uri}`, e)
			}
		}
	}

	/**
	 * Behavior of the `Project` instance is undefined after this function has settled.
	 */
	async close(): Promise<void> {
		clearInterval(this.#cacheSaverIntervalId)
		await this.#watcher?.close()
		await this.cacheService.save()
	}

	async restart(): Promise<void> {
		try {
			this.#bindingInProgressUris.clear()
			this.#symbolUpToDateUris.clear()
			this.#readyPromise = undefined
			await this.ready()
		} catch (e) {
			this.logger.error('[Project#reset]', e)
		}
	}

	resetCache(): Promise<void> {
		this.logger.info('[Project#resetCache] Initiated...')

		// Clear existing errors.
		for (const uri of Object.keys(this.cacheService.errors)) {
			this.emit('documentErrored', { errors: [], uri })
		}

		// Reset cache.
		const { symbols } = this.cacheService.reset()
		this.symbolStorage = this.createSymbolStorage(symbols)

		return this.restart()
	}

	normalizeUri(uri: string): string {
		return this.fs.mapFromDisk(normalizeUri(uri))
	}

	private static readonly TextDocumentCacheMaxLength = 268435456
	readonly #textDocumentCache = new Map<string, Promise<TextDocument | undefined> | TextDocument>()
	#textDocumentCacheLength = 0
	private removeCachedTextDocument(uri: string): void {
		const doc = this.#textDocumentCache.get(uri)
		if (doc && !(doc instanceof Promise)) {
			this.#textDocumentCacheLength -= doc.getText().length
		}
		this.#textDocumentCache.delete(uri)
	}
	private async read(uri: string): Promise<TextDocument | undefined> {
		const createTextDocument = async (uri: string): Promise<TextDocument | undefined> => {
			const languageId = this.guessLanguageID(uri)
			if (!this.isSupportedLanguage(uri, languageId)) {
				return undefined
			}

			try {
				const content = bufferToString(await this.fs.readFile(uri))
				return TextDocument.create(uri, languageId, -1, content)
			} catch (e) {
				this.logger.warn(`[Project] [read] Failed creating TextDocument for ${uri}`, e)
				return undefined
			}
		}
		const trimCache = (): void => {
			const iterator = this.#textDocumentCache.keys()
			while (this.#textDocumentCacheLength > Project.TextDocumentCacheMaxLength) {
				const result = iterator.next()
				if (result.done) {
					throw new Error(
						`[Project] [read] Cache is too large with length ${this.#textDocumentCacheLength} even though it's empty; make sure to call 'removeCachedTextDocument()' instead of 'this.#textDocumentCache.delete()'`,
					)
				}
				this.removeCachedTextDocument(result.value)
			}
		}
		const getCacheHandlingPromise = async (uri: string): Promise<TextDocument | undefined> => {
			if (this.#textDocumentCache.has(uri)) {
				const ans = this.#textDocumentCache.get(uri)!
				// Move the entry to the end of the cache.
				// The goal is that more-frequently-used entries are preferably not trimmed.
				this.#textDocumentCache.delete(uri)
				this.#textDocumentCache.set(uri, ans)
				return ans
			} else {
				const promise = createTextDocument(uri)
				this.#textDocumentCache.set(uri, promise)

				// We replace the Promise in the cache with the TextDocument after it resolves,
				// or removes it from the cache if it resolves to undefined.
				const doc = await promise
				if (this.#textDocumentCache.get(uri) === promise) {
					// The Promise in the cache is the same as the one we created earlier.
					// This check is to make sure we don't set a wrong TextDocument to the cache in case the cache was modified elsewhere.
					if (doc) {
						this.#textDocumentCache.set(uri, doc)
						this.#textDocumentCacheLength += doc.getText().length
						trimCache()
					} else {
						this.#textDocumentCache.delete(uri)
					}
				}
				return doc
			}
		}

		uri = this.normalizeUri(uri)
		if (this.isProjectFile(uri) && this.#clientManagedUris.has(uri)) {
			const result = this.#clientManagedDocAndNodes.get(uri)
			if (result) {
				return result.doc
			}
			throw new Error(
				`[Project] [read] Client-managed URI ${uri} does not have a TextDocument in the cache`,
			)
		}
		return getCacheHandlingPromise(uri)
	}

	private parse(doc: TextDocument): FileNode<AstNode> {
		const ctx = ParserContext.create(this, { doc })
		const parser = ctx.meta.getParserForLanguageId<AstNode>(ctx.doc.languageId)
		if (!parser) {
			return {
				type: 'file',
				range: Range.create(0),
				children: [],
				locals: LocalSymbol.createTable(),
				parserErrors: [],
			}
		}
		const src = new Source(doc.getText())
		return file(parser)(src, ctx)
	}

	@SingletonPromise()
	private async bindAndCheck(doc: TextDocument, node: FileNode<AstNode>): Promise<void> {
		const previous = this.#documentAnalysis.get(doc.uri)
		const pending = (async () => {
			await previous?.catch(() => {})
			const current = this.#clientManagedDocAndNodes.get(doc.uri)
			if (current && current.doc !== doc) {
				return
			}
			await this.analyzeDocument(doc, node)
		})()
		this.#documentAnalysis.set(doc.uri, pending)
		try {
			await pending
		} finally {
			if (this.#documentAnalysis.get(doc.uri) === pending) {
				this.#documentAnalysis.delete(doc.uri)
			}
		}
	}

	private async analyzeDocument(doc: TextDocument, node: FileNode<AstNode>): Promise<void> {
		if (this.isIgnoredDependency(doc.uri)) {
			return
		}
		if (this.isProjectFile(doc.uri)) {
			await this.bindDocument(doc, node)
			await this.check(doc, node)
		} else {
			await this.bindView(doc, node)
		}
	}

	/** Analyze a non-project file in a private symbol table. */
	private async bindView(doc: TextDocument, node: FileNode<AstNode>): Promise<void> {
		if (node.binderErrors && node.checkerErrors) {
			return
		}
		const storage = this.createViewStorage(doc.uri)
		await this.bindDocument(doc, node, storage)
		await this.check(doc, node, storage)
	}

	private createViewStorage(uri: string): SymbolStorage {
		const storage = this.createSymbolStorage({})
		for (const [category, source] of Object.entries(this.symbolStorage.global)) {
			if (!source) {
				continue
			}
			const deleted = new Set<string | symbol>()
			const map: typeof source = new Proxy<typeof source>(Object.create(null), {
				get: (target, key, receiver) => {
					if (
						typeof key !== 'string' || Object.hasOwn(target, key) || deleted.has(key)
						|| !Object.hasOwn(source, key)
					) {
						return Reflect.get(target, key, receiver)
					}
					const copied = SymbolTable.copyForView(source[key])
					const symbol = target[key] = copied[key]
					symbol.parentMap = map
					SymbolUtil.forEachSymbolInMap(copied, child => {
						storage.markForTrim(child)
						SymbolUtil.forEachLocationOfSymbol(
							child,
							({ location }) => storage.recordLocationAdded(child, location),
						)
					})
					return symbol
				},
				set: (target, key, value) => Reflect.set(target, key, value),
				has: (target, key) =>
					Reflect.has(target, key) || !deleted.has(key) && Reflect.has(source, key),
				ownKeys: target => [
					...new Set([
						...Reflect.ownKeys(source).filter(key => !deleted.has(key)),
						...Reflect.ownKeys(target),
					]),
				],
				getOwnPropertyDescriptor: (target, key) =>
					Reflect.getOwnPropertyDescriptor(target, key)
						?? (deleted.has(key)
							? undefined
							: Reflect.getOwnPropertyDescriptor(source, key) && {
								configurable: true,
								enumerable: true,
								get: () => Reflect.get(map, key),
								set: (value: unknown) => {
									Reflect.set(map, key, value)
								},
							}),
				deleteProperty: (target, key) => {
					deleted.add(key)
					return Reflect.deleteProperty(target, key)
				},
			})
			SymbolUtil.put(storage.global, category, map)
		}
		const symbols = new SymbolService(storage)
		for (const key of this.symbolStorage.getPaths(uri)) {
			const path = SymbolPath.fromString(key)
			symbols.lookup(path.category, path.path)
		}
		return storage
	}

	private async bindDocument(
		doc: TextDocument,
		node: FileNode<AstNode>,
		viewStorage?: SymbolStorage,
	): Promise<void> {
		if (node.binderErrors) {
			return
		}
		try {
			if (!viewStorage) {
				this.#bindingInProgressUris.add(doc.uri)
			}
			this.bindUri(doc.uri, viewStorage)
			const binder = this.meta.getBinder(node.type)
			const ctx = BinderContext.create(this, {
				doc,
				symbols: new SymbolService(viewStorage ?? this.selectSymbolStorage(doc.uri)),
			})
			if (viewStorage) {
				ctx.ensureBindingStarted = async () => {}
			}
			ctx.symbols.clear({ contributor: 'binder', uri: doc.uri })
			LocalSymbol.clear(ctx.symbols, node, { contributor: 'binder', uri: doc.uri })
			await ctx.symbols.contributeAsAsync('binder', async () => {
				const proxy = StateProxy.create(node)
				await binder(proxy, ctx)
				node.binderErrors = ctx.err.dump()
			})
			if (!viewStorage) {
				this.#symbolUpToDateUris.add(doc.uri)
			}
		} catch (e) {
			this.logger.error(`[Project] [bind] Failed for ${doc.uri} # ${doc.version}`, e)
		} finally {
			if (!viewStorage) {
				this.#bindingInProgressUris.delete(doc.uri)
			}
		}
	}

	@SingletonPromise()
	private async check(
		doc: TextDocument,
		node: FileNode<AstNode>,
		viewStorage?: SymbolStorage,
	): Promise<void> {
		if (node.checkerErrors || this.isIgnoredDependency(doc.uri)) {
			return
		}
		try {
			const checker = this.meta.getChecker(node.type)
			const ctx = CheckerContext.create(this, {
				doc,
				isDependency: this.isFromDependency(doc.uri),
				...(viewStorage ? { symbols: new SymbolService(viewStorage) } : {}),
			})
			if (viewStorage) {
				ctx.ensureBindingStarted = async () => {}
			}
			ctx.symbols.clear({ contributor: 'checker', uri: doc.uri })
			LocalSymbol.clear(ctx.symbols, node, { contributor: 'checker', uri: doc.uri })
			await ctx.symbols.contributeAsAsync('checker', async () => {
				await checker(StateProxy.create(node), ctx)
				node.checkerErrors = ctx.err.dump()
				this.lint(doc, node, ctx.symbols)
			})
		} catch (e) {
			this.logger.error(`[Project] [check] Failed for ${doc.uri} # ${doc.version}`, e)
		}
	}

	private isFromDependency(uri: string): boolean {
		for (const root of this.#dependencyRoots ?? []) {
			if (fileUtil.isSubUriOf(uri, root)) {
				return true
			}
		}
		return false
	}

	private isProjectFile(uri: string): boolean {
		return this.projectRoots.some(root => fileUtil.isSubUriOf(uri, root))
			&& !this.isFromDependency(uri)
	}

	private lint(doc: TextDocument, node: FileNode<AstNode>, symbols: SymbolService): void {
		if (node.linterErrors) {
			return
		}

		node.linterErrors = []
		const isDependency = this.isFromDependency(doc.uri)
		try {
			// Temporary. make sure 'noAccessToSymbol' rule is always on
			const rules = [
				['noAccessToSymbol', true] as const,
				...Object.entries(this.config.lint).filter(([name]) => name !== 'noAccessToSymbol'),
			]
			for (const [ruleName, rawValue] of rules) {
				const result = LinterConfigValue.destruct(rawValue)
				if (!result) {
					// Rule is disabled (i.e. set to `null`) in the config.
					continue
				}

				const { ruleSeverity, ruleValue } = result
				const { configValidator, linter, nodePredicate } = this.meta.getLinter(ruleName)
				if (!configValidator(ruleName, ruleValue, this.logger)) {
					// Config value is invalid.
					continue
				}

				const ctx = LinterContext.create(this, {
					doc,
					symbols,
					isDependency,
					err: new LinterErrorReporter(ruleName, ruleSeverity, this.ctx['errorSource']),
					ruleName,
					ruleValue,
				})

				traversePreOrder(node, () => true, () => true, (node) => {
					if (nodePredicate(node)) {
						const proxy = StateProxy.create(node)
						linter(proxy, ctx)
					}
				})
				;(node.linterErrors as LanguageError[]).push(...ctx.err.dump())
			}
		} catch (e) {
			this.logger.error(`[Project] [lint] Failed for ${doc.uri} # ${doc.version}`, e)
		}
	}

	// @SingletonPromise()
	async ensureBindingStarted(uri: string): Promise<void> {
		uri = this.normalizeUri(uri)
		if (
			this.#symbolUpToDateUris.has(uri)
			|| this.#bindingInProgressUris.has(uri)
			|| this.shouldExclude(uri)
		) {
			return
		}
		const storage = this.selectSymbolStorage(uri)
		if (
			!this.isProjectFile(uri) && !(this.#dependencyFiles?.has(uri)
				&& (uri.endsWith('.mcdoc') || storage !== this.symbolStorage))
		) {
			return
		}

		this.#bindingInProgressUris.add(uri)

		try {
			const doc = await this.read(uri)
			if (
				!doc
				|| (!this.#refreshLocalBindings && storage === this.symbolStorage
					&& !(await this.cacheService.hasFileChangedSinceCache(doc)))
			) {
				return
			}

			const node = this.parse(doc)
			await this.bindDocument(doc, node)
			for (const root of this.#dependencyImports.keys()) {
				if (
					!uri.endsWith('.mcdoc') && root !== this.#activeDependencyRoot
					&& fileUtil.isSubUriOf(uri, root)
				) {
					this.publishDependency(root)
				}
			}
			this.emit('documentUpdated', { doc, node })
		} finally {
			this.#bindingInProgressUris.delete(uri)
		}
	}

	private bindUri(param: string | string[], viewStorage?: SymbolStorage): void {
		const groups = new Map<SymbolStorage, string[]>()
		for (const uri of Array.isArray(param) ? param : [param]) {
			if (this.isIgnoredDependency(uri)) {
				continue
			}
			const storage = viewStorage ?? this.selectSymbolStorage(uri)
			const group = groups.get(storage) ?? []
			group.push(uri)
			groups.set(storage, group)
		}
		for (const [storage, uris] of groups) {
			const symbolService = new SymbolService(storage)
			const ctx = UriBinderContext.create(this, symbolService)
			if (typeof param === 'string') {
				symbolService.clear({ contributor: 'uri_binder', uri: param })
			}
			ctx.symbols.contributeAs('uri_binder', () => {
				for (const binder of this.meta.uriBinders) {
					binder(uris, ctx)
				}
			})
		}
	}

	private static readonly AnalysisYieldInterval = 100

	/**
	 * Run all four stages of document processing (`read`, `parse`, `bind`, and `check`, which
	 * includes `lint`) on every supported file under {@link projectRoots} and emit the results as
	 * `documentUpdated`/`documentErrored` events, regardless of whether the files are currently
	 * managed by the client.
	 *
	 * The analysis only starts after the READY process is complete, which guarantees that the
	 * global symbol table is fully populated before any file is checked.
	 *
	 * Dependency files are not analyzed.
	 *
	 * If an analysis is already in progress, the Promise of that analysis is returned instead and
	 * the passed-in `options` are ignored.
	 */
	@SingletonPromise(() => 'analyzeProject')
	async analyzeProject(options: AnalyzeProjectOptions = {}): Promise<AnalyzeProjectResult> {
		await this.ready()

		const files = [...new Set(this.getTrackedFiles().map((uri) => this.normalizeUri(uri)))]
			.filter((uri) =>
				this.isProjectFile(uri)
				&& !this.shouldExclude(uri)
			)
			.sort(this.meta.uriSorter)
		this.logger.info(`[Project#analyzeProject] Analyzing ${files.length} files`)

		const __profiler = this.profilers.get('project#analyzeProject')
		let done = 0
		let cancelled = false
		for (const uri of files) {
			if (options.signal?.aborted) {
				cancelled = true
				this.logger.info(
					`[Project#analyzeProject] Cancelled after ${done}/${files.length} files`,
				)
				break
			}

			try {
				if (this.#clientManagedUris.has(uri)) {
					await this.ensureClientManagedChecked(uri)
				} else {
					this.removeCachedTextDocument(uri)
					const doc = await this.read(uri)
					if (doc) {
						const node = this.parse(doc)
						await this.bindAndCheck(doc, node)
						this.emit('documentUpdated', { doc, node })
					}
				}
			} catch (e) {
				this.logger.error(`[Project#analyzeProject] Failed for ${uri}`, e)
			}

			done += 1
			options.onProgress?.(done, files.length)
			if (done % Project.AnalysisYieldInterval === 0) {
				await new Promise((resolve) => setTimeout(resolve, 0))
			}
		}
		__profiler.task('Analyze Files')

		await this.cacheService.save()
		__profiler.task('Save Cache').finalize()

		return { analyzedFiles: done, cancelled, totalFiles: files.length }
	}

	/**
	 * Notify that a new document was opened in the editor.
	 */
	async onDidOpen(
		uri: string,
		languageID: string,
		version: number,
		content: string,
	): Promise<void> {
		const editorUri = normalizeUri(uri)
		uri = this.normalizeUri(uri)
		if (uri.startsWith(ArchiveUriSupporter.Protocol)) {
			// A mapped file is only a read-only view of the dependency. Never bind
			// its physical URI or trust the editor copy as new dependency content.
			if (this.fs.mapFromDisk(editorUri) === editorUri) {
				return
			}
			const original = await this.read(uri)
			if (!original) {
				return
			}
			languageID = original.languageId
			content = original.getText()
		}
		if (this.shouldExclude(uri, languageID)) {
			return
		}
		const doc = TextDocument.create(uri, languageID, version, content)
		const node = this.parse(doc)
		this.#clientManagedUris.add(uri)
		this.#clientManagedDocAndNodes.set(uri, { doc, node })
		if (this.#isReady) {
			await this.bindAndCheck(doc, node)
		}
	}

	/**
	 * Notify that an existing document was changed in the editor.
	 * @throws If there is no `TextDocument` corresponding to the URI.
	 */
	async onDidChange(
		uri: string,
		changes: TextDocumentContentChangeEvent[],
		version: number,
	): Promise<void> {
		uri = this.normalizeUri(uri)
		if (uri.startsWith(ArchiveUriSupporter.Protocol)) {
			return // We do not accept `archive:` scheme for client-managed URIs.
		}
		if (this.isProjectFile(uri)) {
			this.#symbolUpToDateUris.delete(uri)
		}
		const previous = this.#clientManagedDocAndNodes.get(uri)?.doc
		if (!previous || this.shouldExclude(uri, previous.languageId)) {
			// If doc is undefined, it means the document was previously excluded by onDidOpen()
			// based on the language ID supplied by the client, in which case we should return early.
			// Otherwise, we perform the shouldExclude() check with the URI and the saved language ID
			// as usual.
			return
		}
		const doc = TextDocument.update(
			TextDocument.create(uri, previous.languageId, previous.version, previous.getText()),
			changes,
			version,
		)
		const node = this.parse(doc)
		this.#clientManagedDocAndNodes.set(uri, { doc, node })
		if (this.#isReady) {
			await this.bindAndCheck(doc, node)
		}
	}

	/**
	 * Notify that an existing document was closed in the editor.
	 */
	onDidClose(uri: string): void {
		uri = this.normalizeUri(uri)
		this.#clientManagedUris.delete(uri)
		this.#clientManagedDocAndNodes.delete(uri)
		this.tryClearingCache(uri)
		if (this.isFromDependency(uri)) {
			this.emit('documentErrored', { uri, errors: [] })
		}
	}

	@SingletonPromise()
	async ensureClientManagedChecked(uri: string): Promise<DocAndNode | undefined> {
		uri = this.normalizeUri(uri)
		const result = this.#clientManagedDocAndNodes.get(uri)
		if (result) {
			const { doc, node } = result
			if (this.#isReady) {
				await this.bindAndCheck(doc, node)
				if (this.#clientManagedDocAndNodes.get(uri) === result) {
					this.emit('documentUpdated', { ...result, isView: !this.isProjectFile(uri) })
				}
			}
			return result
		}
		return undefined
	}

	getClientManaged(uri: string): DocAndNode | undefined {
		uri = this.normalizeUri(uri)
		return this.#clientManagedDocAndNodes.get(uri)
	}

	async showCacheRoot(): Promise<void> {
		if (!this.#cacheRoot) {
			return
		}

		try {
			await fileUtil.ensureDir(this.externals, this.#cacheRoot)
			await this.externals.fs.showFile(this.#cacheRoot)
		} catch (e) {
			this.logger.error('[Service#showCacheRoot]', e)
		}
	}

	/**
	 * Returns true iff the URI should be excluded from all Spyglass language support.
	 *
	 * @param language Optional. If ommitted, a language will be derived from the URI according to
	 *                 its file extension.
	 */
	public shouldExclude(uri: string, language?: string): boolean {
		return this.isIgnoredDependency(uri)
			|| (!this.isSupportedLanguage(uri, language) && !ConfigService.isConfigFile(uri))
			|| Project.isUserExcluded(this.config.env.exclude, uri)
	}

	private isSupportedLanguage(uri: string, language?: string): boolean {
		language ??= this.guessLanguageID(uri)

		const languageOptions = this.meta.getLanguageOptions(language)
		if (!languageOptions) {
			// Unsupported language.
			return false
		}

		const { uriPredicate } = languageOptions
		return uriPredicate?.(uri, UriPredicateContext.create(this)) ?? true
	}

	/**
	 * Guess a language ID from a URI. The guessed language ID may or may not actually be supported.
	 */
	private guessLanguageID(uri: string): string {
		const ext = fileUtil.extname(uri) ?? '.spyglassmc-unknown'
		return this.meta.getLanguageID(ext) ?? ext.slice(1)
	}

	static readonly #excludeMatchers = new WeakMap<
		string[],
		{ patterns: string[]; matches: (uri: string) => boolean }
	>()

	/**
	 * @param exclude An array of file URI glob patterns to exclude
	 */
	public static isUserExcluded(
		exclude: string[],
		uri: string,
	): boolean {
		if (exclude.length === 0) {
			return false
		}
		const cached = Project.#excludeMatchers.get(exclude)
		if (
			cached && cached.patterns.length === exclude.length
			&& exclude.every((pattern, i) => pattern === cached.patterns[i])
		) {
			return cached.matches(uri)
		}
		const matches = picomatch(exclude, { dot: true })
		Project.#excludeMatchers.set(exclude, { patterns: [...exclude], matches })
		return matches(uri)
	}

	private tryClearingCache(uri: string): void {
		if (this.shouldRemove(uri)) {
			this.removeCachedTextDocument(uri)
			this.emit('documentRemoved', { uri })
		}
	}

	private shouldRemove(uri: string): boolean {
		return (!this.#clientManagedUris.has(uri)
			&& !this.#dependencyFiles?.has(uri)
			&& !this.watchedFiles.has(uri))
	}

	private isOnlyWatched(uri: string): boolean {
		return (this.watchedFiles.has(uri)
			&& !this.#clientManagedUris.has(uri)
			&& !this.#dependencyFiles?.has(uri))
	}

	public async onEditorConfigurationUpdate(editorConfiguration: PartialConfig) {
		await this.#configService.onEditorConfigurationUpdate(editorConfiguration)
	}

	private createSymbolStorage(table: GlobalSymbolTable): SymbolStorage {
		let context: ContextBase | undefined
		return new SymbolStorage(table, uri => {
			if (!context || context.roots !== this.roots || context.project !== this.ctx) {
				context = ContextBase.create(this)
			}
			return this.meta.resolveResourceLocation?.(uri, context)
		})
	}
}
