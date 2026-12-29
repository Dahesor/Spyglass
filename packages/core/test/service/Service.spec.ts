import { describe, it } from 'node:test'
import { TextDocument } from 'vscode-languageserver-textdocument'
import {
	AstNode,
	LocalSymbol,
	Logger,
	Range,
	Service,
	SymbolImport,
	SymbolIsotopeProvider,
	SymbolIsotopeScope,
	SymbolNode,
	SymbolService,
	SymbolStorage,
	SymbolTable,
} from '../../lib/index.js'
import type { FileNode, Symbol, SymbolUsageType } from '../../lib/index.js'
import { mockProjectData, mockResourceLocation } from '../utils.ts'

const uri = 'file:///pack/private/use.mcfunction'
const doc = TextDocument.create(uri, 'mcfunction', 0, 'name')

function setup(t: { after: (fn: () => Promise<unknown>) => void }) {
	const project = mockProjectData({ projectRoots: [], logger: Logger.noop() })
	const service = new Service({
		logger: project.logger,
		project: {
			cacheRoot: project.cacheRoot,
			externals: project.externals,
			projectRoots: [],
		},
	})
	t.after(() => service.project.close())
	new SymbolService(service.project.symbolStorage).query(doc, 'function', 'demo:name').enter({
		data: {},
	})
	const symbol = service.project.symbolStorage.global.function!['demo:name']
	return { service, symbol }
}

function file(symbol: Symbol): FileNode<SymbolNode> {
	const node = SymbolNode.mock(Range.create(0, 4), { category: 'function' })
	node.symbol = symbol
	const ans: FileNode<SymbolNode> = {
		type: 'file',
		range: node.range,
		children: [node],
		locals: LocalSymbol.createTable(),
		parserErrors: [],
	}
	AstNode.setParents(ans)
	return ans
}

function addLocation(
	service: Service,
	type: SymbolUsageType,
	target = 'file:///pack/' + type + '.mcfunction',
) {
	new SymbolService(service.project.symbolStorage).query(target, 'function', 'demo:name')
		.enter({ usage: { type } })
}

describe('Service.getDefinitionLocations()', () => {
	for (const scope of [SymbolIsotopeScope.Public, SymbolIsotopeScope.Protected]) {
		it(`finds consumer references and implementations from a dependency declaration (scope: ${scope})`, async t => {
			const { service } = setup(t)
			service.project.meta.resolveResourceLocation = mockResourceLocation
			const declarationDoc = TextDocument.create(
				'file:///dependency/data/demo/function/doc.mcfunction',
				'mcfunction',
				0,
				'name',
			)
			const dependency = new SymbolService(new SymbolStorage({}, mockResourceLocation))
			dependency.query(declarationDoc, 'objective', 'aaaaaa').enterIsotope('doc', {
				data: {
					scope,
					source: SymbolIsotopeProvider.DocBlock,
					origin: { uri: declarationDoc.uri },
					...(scope === SymbolIsotopeScope.Protected
						? { visibleWithin: [{ namespace: 'demo' }] }
						: {}),
				},
				usage: { type: 'declaration', fromDocDeclaration: true, range: Range.create(0, 4) },
			})
			dependency.query(declarationDoc, 'objective', 'aaaaaa').enter({
				usage: { type: 'reference', followDocScope: true, range: Range.create(1, 2) },
			})
			const source = dependency.storage.global.objective!['aaaaaa']
			SymbolImport.mergeDependencySymbols(
				new SymbolService(service.project.symbolStorage),
				SymbolTable.getDependencyExports(dependency.storage.global, 'package'),
			)
			const importedView = SymbolTable.link(
				SymbolTable.unlink(service.project.symbolStorage.global),
			).objective!['aaaaaa']
			const consumerDoc = TextDocument.create(
				'file:///pack/data/demo/function/use.mcfunction',
				'mcfunction',
				0,
				'name',
			)
			new SymbolService(service.project.symbolStorage).query(
				consumerDoc,
				'objective',
				'aaaaaa',
			)
				.enter({
					usage: { type: 'reference', followDocScope: true, range: Range.create(0, 4) },
				})
			new SymbolService(service.project.symbolStorage).query(
				consumerDoc,
				'objective',
				'aaaaaa',
			)
				.enter({
					usage: { type: 'implementation', followDocScope: true, range: Range.create(0, 4) },
				})
			const references = await service.getSymbolLocations(file(source), declarationDoc, 1, [
				'reference',
			])
			t.assert.deepEqual(references?.locations?.map(value => value.uri), [
				declarationDoc.uri,
				consumerDoc.uri,
			])
			const implementations = await service.getSymbolLocations(file(source), declarationDoc, 1, [
				'implementation',
			])
			t.assert.deepEqual(implementations?.locations?.map(value => value.uri), [consumerDoc.uri])
			const local = await service.getSymbolLocations(file(source), declarationDoc, 1, [
				'reference',
			], true)
			t.assert.deepEqual(local?.locations?.map(value => value.uri), [declarationDoc.uri])
			const viewedReferences = await service.getSymbolLocations(
				file(importedView),
				declarationDoc,
				1,
				[
					'reference',
				],
			)
			t.assert.deepEqual(
				viewedReferences?.locations?.map(value => value.uri),
				references?.locations?.map(value => value.uri),
			)
		})
	}
	it('does not associate same-named dependency isotopes with a different package', async t => {
		const { service } = setup(t)
		const makeDependency = (uri: string) => {
			const symbols = new SymbolService(new SymbolStorage({}))
			symbols.query(uri, 'objective', 'aaaaaa').enterIsotope('doc', {
				data: {
					scope: SymbolIsotopeScope.Public,
					source: SymbolIsotopeProvider.DocBlock,
					origin: { uri },
				},
				usage: { type: 'declaration', fromDocDeclaration: true },
			})
			return symbols
		}
		const first = makeDependency('file:///dependency/first.mcfunction')
		const second = makeDependency('file:///dependency/second.mcfunction')
		SymbolImport.mergeDependencySymbols(
			new SymbolService(service.project.symbolStorage),
			SymbolTable.getDependencyExports(second.storage.global, 'second'),
		)
		new SymbolService(service.project.symbolStorage).query(doc, 'objective', 'aaaaaa')
			.enter({
				usage: { type: 'reference', followDocScope: true },
			})
		const result = await service.getSymbolLocations(
			file(first.storage.global.objective!['aaaaaa']),
			TextDocument.create('file:///dependency/first.mcfunction', 'mcfunction', 0, 'name'),
			1,
			['reference'],
		)
		t.assert.equal(result?.locations, undefined)
	})
	const cases: {
		usages: SymbolUsageType[]
		expected: SymbolUsageType | undefined
	}[] = [
		{
			usages: ['definition', 'declaration', 'implementation'],
			expected: 'definition',
		},
		{
			usages: ['declaration', 'implementation'],
			expected: 'declaration',
		},
		{ usages: ['implementation'], expected: 'implementation' },
		{ usages: ['declaration'], expected: 'declaration' },
		{ usages: ['typeDefinition'], expected: 'typeDefinition' },
		{ usages: ['declaration', 'typeDefinition'], expected: 'declaration' },
		{ usages: [], expected: undefined },
	]
	for (const { usages, expected } of cases) {
		it(
			'selects the first available target from ' + (usages.join(', ') || 'no locations'),
			async t => {
				const { service, symbol } = setup(t)
				for (const type of usages) {
					addLocation(service, type)
				}
				const result = await service.getDefinitionLocations(file(symbol), doc, 1)
				t.assert.equal(
					result?.locations?.[0].uri,
					expected && 'file:///pack/' + expected + '.mcfunction',
				)
			},
		)
	}
	it('prioritizes the declaration of the resolved alias target', async t => {
		const { service } = setup(t)
		addLocation(service, 'declaration')
		addLocation(service, 'implementation')
		new SymbolService(service.project.symbolStorage).query(doc, 'function', 'demo:alias')
			.enter({
				data: { relations: { aliasOf: { category: 'function', path: ['demo:name'] } } },
			})
		const alias = service.project.symbolStorage.global.function!['demo:alias']
		t.assert.equal(
			(await service.getDefinitionLocations(file(alias), doc, 1))?.locations?.[0].uri,
			'file:///pack/declaration.mcfunction',
		)
	})
	it('falls back when a preferred target cannot be mapped to disk', async t => {
		const { service, symbol } = setup(t)
		addLocation(service, 'definition', 'unmapped://definition')
		addLocation(service, 'declaration')
		addLocation(service, 'implementation')
		service.project.fs.mapToDisk = async () => undefined
		t.assert.equal(
			(await service.getDefinitionLocations(file(symbol), doc, 1))?.locations?.[0].uri,
			'file:///pack/declaration.mcfunction',
		)
	})
	it('preserves combined usages and current-file filtering for other navigation requests', async t => {
		const { service, symbol } = setup(t)
		addLocation(service, 'declaration')
		addLocation(service, 'implementation')
		addLocation(service, 'reference', uri)
		const node = file(symbol)
		const all = await service.getSymbolLocations(node, doc, 1)
		t.assert.equal(all?.locations?.length, 3)
		const references = await service.getSymbolLocations(node, doc, 1, ['reference'], true)
		t.assert.deepEqual(references?.locations?.map(value => value.uri), [uri])
	})
})
