import rfdc from 'rfdc'
import type { LocalSymbol } from './local.js'
// import { TypedEmitter } from 'tiny-typed-emitter'
import type { TextDocument } from 'vscode-languageserver-textdocument'
import type { DeepReadonly } from '../common/index.js'
import { isIterable } from '../common/index.js'
import { bigintJsonLosslessReplacer, bigintJsonLosslessReviver } from '../common/json.js'
import { Location, type PositionRange, Range, type RangeLike } from '../source/index.js'

// #region Mcdoc Categories
export const McdocCategories = Object.freeze(['mcdoc', 'mcdoc/dispatcher'] as const)
export type McdocCategory = (typeof McdocCategories)[number]
// #endregion

// #region Registry Categories
// Data in `java-edition/src/binder/index.ts` may need to be updated when this section is changed.
export const RegistryCategories = Object.freeze(
	[
		'activity',
		'armor_material', // Removed
		'attribute',
		'attribute_type',
		'block',
		'block_entity_type',
		'block_predicate_type',
		'block_type', // Removed
		'chunk_status',
		'command_argument_type',
		'consume_effect_type',
		'context_float_provider_type',
		'context_int_provider_type',
		'context_key_set',
		'creative_mode_tab',
		'custom_stat',
		'data_component_predicate_type',
		'data_component_type',
		'debug_subscription',
		'decorated_pot_pattern', // Removed as registry
		'decorated_pot_patterns', // Removed
		'dialog_action_type',
		'dialog_body_type',
		'dialog_type',
		'dispense_behavior_type',
		'enchantment_effect_component_type',
		'enchantment_entity_effect_type',
		'enchantment_level_based_value_type',
		'enchantment_location_based_effect_type',
		'enchantment_provider_type',
		'enchantment_value_effect_type',
		'entity_sub_predicate_type',
		'entity_type',
		'environment_attribute',
		'float_provider_type',
		'fluid',
		'game_event',
		'game_rule',
		'height_provider_type',
		'incoming_rpc_methods',
		'input_control_type',
		'instrument',
		'int_provider_type',
		'item',
		'item_sub_predicate_type', // Removed
		'loot_condition_type',
		'loot_function_type',
		'loot_nbt_provider_type',
		'loot_number_provider_type', // Removed
		'loot_pool_entry_type',
		'loot_score_provider_type',
		'map_decoration_type',
		'memory_module_type',
		'menu',
		'mob_effect',
		'motive', // Removed
		'number_format_type',
		'outgoing_rpc_methods',
		'particle_type',
		'permission_check_type',
		'permission_type',
		'point_of_interest_type',
		'pos_rule_test',
		'position_source_type',
		'potion',
		'recipe_book_category',
		'recipe_display',
		'recipe_serializer',
		'recipe_type',
		'rule_block_entity_modifier',
		'rule_test',
		'schedule', // Removed
		'sensor_type',
		'slot_display',
		'slot_source_type',
		'sound_event',
		'spawn_condition_type',
		'stat_type',
		'test_environment_definition_type',
		'test_function',
		'test_instance_type',
		'trigger_type',
		'ticket_type',
		'villager_profession',
		'villager_type',
		'worldgen/biome_source',
		'worldgen/block_placer_type', // Removed
		'worldgen/block_state_provider_type',
		'worldgen/carver', // Removed as registry
		'worldgen/carver_type',
		'worldgen/chunk_generator',
		'worldgen/decorator', // Removed
		'worldgen/density_function_type',
		'worldgen/feature', // Removed as registry
		'worldgen/feature_size_type',
		'worldgen/feature_type',
		'worldgen/foliage_placer_type',
		'worldgen/material_condition', // Removed as registry
		'worldgen/material_condition_type',
		'worldgen/material_rule', // Removed as registry
		'worldgen/material_rule_type',
		'worldgen/placement_modifier_type',
		'worldgen/pool_alias_binding',
		'worldgen/root_placer_type',
		'worldgen/structure_feature', // Removed
		'worldgen/structure_piece',
		'worldgen/structure_placement',
		'worldgen/structure_pool_element',
		'worldgen/structure_processor',
		'worldgen/structure_type',
		'worldgen/surface_builder', // Removed
		'worldgen/tree_decorator_type',
		'worldgen/trunk_placer_type',
	] as const,
)
export type RegistryCategory = (typeof RegistryCategories)[number]
// #endregion

// #region Data Pack Categories
export const NormalFileCategories = Object.freeze(
	[
		'advancement',
		'banner_pattern',
		'block_sound_set',
		'block_transformer',
		'cat_sound_variant',
		'cat_variant',
		'chat_type',
		'chicken_sound_variant',
		'chicken_variant',
		'context_float_provider',
		'context_int_provider',
		'cow_sound_variant',
		'cow_variant',
		'damage_type',
		'decorated_pot_pattern',
		'dialog',
		'dimension',
		'dimension_type',
		'dispense_behavior',
		'enchantment',
		'enchantment_provider',
		'frog_variant',
		'function',
		'instrument',
		'item_modifier',
		'jukebox_song',
		'loot_table',
		'painting_variant',
		'pig_sound_variant',
		'pig_variant',
		'predicate',
		'recipe',
		'slot_source',
		'structure',
		'sulfur_cube_archetype',
		'test_environment',
		'test_instance',
		'timeline',
		'trade_set',
		'trial_spawner',
		'trim_material',
		'trim_pattern',
		'villager_trade',
		'wolf_sound_variant',
		'wolf_variant',
		'world_clock',
		'zombie_nautilus_variant',
	] as const,
)
export type NormalFileCategory = (typeof NormalFileCategories)[number]

export const WorldgenFileCategories = Object.freeze(
	[
		'worldgen/biome',
		'worldgen/block_state_provider',
		'worldgen/carver',
		'worldgen/configured_carver', // Removed
		'worldgen/configured_feature', // Removed
		'worldgen/configured_structure_feature', // Removed
		'worldgen/configured_surface_builder', // Removed
		'worldgen/density_function',
		'worldgen/feature',
		'worldgen/flat_level_generator_preset',
		'worldgen/material_condition',
		'worldgen/material_rule',
		'worldgen/multi_noise_biome_source_parameter_list',
		'worldgen/noise',
		'worldgen/noise_settings',
		'worldgen/placed_feature',
		'worldgen/processor_list',
		'worldgen/structure',
		'worldgen/structure_set',
		'worldgen/template_pool',
		'worldgen/world_preset',
	] as const,
)
export type WorldgenFileCategory = (typeof WorldgenFileCategories)[number]

export const TaggableResourceLocationCategories = Object.freeze(
	[...NormalFileCategories, ...RegistryCategories, ...WorldgenFileCategories] as const,
)
export type TaggableResourceLocationCategory = (typeof TaggableResourceLocationCategories)[number]
export namespace TaggableResourceLocationCategory {
	export function is(category: string): category is TaggableResourceLocationCategory {
		return TaggableResourceLocationCategories.includes(
			category as TaggableResourceLocationCategory,
		)
	}
}

export const TagFileCategories = Object.freeze(
	TaggableResourceLocationCategories.map((key) => `tag/${key}` as const),
)
export type TagFileCategory = (typeof TagFileCategories)[number]

export const DataFileCategories = Object.freeze(
	[...NormalFileCategories, ...TagFileCategories, ...WorldgenFileCategories] as const,
)
export type DataFileCategory = (typeof DataFileCategories)[number]

export const DataMiscCategories = Object.freeze(
	[
		'attribute_modifier',
		'bossbar',
		'jigsaw_block_name',
		'random_sequence',
		'storage',
		'stopwatch',
	] as const,
)
export type DataMiscCategory = (typeof DataMiscCategories)[number]

export const DatapackCategories = Object.freeze(
	[
		'attribute_modifier_uuid',
		'objective',
		'player_uuid',
		'score_holder',
		'tag',
		'team',
		...DataFileCategories,
		...DataMiscCategories,
	] as const,
)
export type DatapackCategory = (typeof DatapackCategories)[number]
// #endregion

// #region Resource Pack Categories
export const AssetsFileCategories = Object.freeze(
	[
		'atlas',
		'block_definition', // blockstates
		'equipment',
		'font',
		'font/ttf',
		'font/otf',
		'font/unihex',
		'gpu_warnlist',
		'item_definition', // items
		'lang',
		'lang/deprecated',
		'model',
		'particle',
		'post_effect',
		'regional_compliancies',
		'shader',
		'shader/fragment',
		'shader/vertex',
		'sound',
		'sounds', // sounds.json
		'texture',
		'texture_meta', // *.png.mcmeta
		'waypoint_style',
	] as const,
)
export type AssetsFileCategory = (typeof AssetsFileCategories)[number]

export const AssetsMiscCategories = Object.freeze(
	[
		'texture_slot',
		'shader_target',
		'translation_key',
	] as const,
)
export type AssetsMiscCategory = (typeof AssetsMiscCategories)[number]

export const ResourcepackCategories = Object.freeze(
	[
		...AssetsMiscCategories,
		...AssetsFileCategories,
	] as const,
)
export type ResourcepackCategory = (typeof ResourcepackCategories)[number]
// #endregion

export const FileCategories = Object.freeze(
	[...DataFileCategories, ...AssetsFileCategories] as const,
)
export type FileCategory = (typeof FileCategories)[number]

export const AllCategories = Object.freeze(
	[
		...DatapackCategories,
		...ResourcepackCategories,
		...McdocCategories,
		...RegistryCategories,
	] as const,
)
export type AllCategory = (typeof AllCategories)[number]

export const ResourceLocationCategories = Object.freeze(
	[
		'mcdoc/dispatcher',
		...DataMiscCategories,
		...AssetsMiscCategories,
		...FileCategories,
		...RegistryCategories,
	] as const,
)
export type ResourceLocationCategory = (typeof ResourceLocationCategories)[number]
export namespace ResourceLocationCategory {
	export function is(category: string): category is ResourceLocationCategory {
		return ResourceLocationCategories.includes(category as ResourceLocationCategory)
	}
}

export const enum SymbolAccessType {
	Read,
	Write,
}

export enum SymbolIsotopeProvider {
	/** Explicit definition */
	Explicit,
	/** From an imported pack */
	Imported,
	/** Built in resources from Spyglass */
	Builtin,
	/** An independent provider */
	Regular,
	/** fallback for those without a matching declaration. */
	Implicit,
}

export const IsotopeScopesGlobal = {
	/** Visible inside project */
	Internal: 2,
	/** Visible globally */
	Public: 3,
} as const

export const SymbolIsotopeScope = {
	/** Visible within this project with constraints; not exported. */
	Private: 0,
	/** Visible with constraints; exported. */
	Protected: 1,
	...IsotopeScopesGlobal,
} as const

export type IsotopeScope = (typeof SymbolIsotopeScope)[keyof typeof SymbolIsotopeScope]
export type IsotopeScopeGlobal = (typeof IsotopeScopesGlobal)[keyof typeof IsotopeScopesGlobal]

export interface SymbolPath {
	category: string
	path: readonly string[]
}
export namespace SymbolPath {
	export function fromSymbol(symbol: DeepReadonly<SymbolPath>): SymbolPath
	export function fromSymbol(symbol: DeepReadonly<SymbolPath> | undefined): SymbolPath | undefined
	export function fromSymbol(
		symbol: DeepReadonly<SymbolPath> | undefined,
	): SymbolPath | undefined {
		return symbol ? { category: symbol.category, path: symbol.path } : undefined
	}

	/**
	 * Equivalent {@link SymbolPath}s will always be serialized into the same string value.
	 */
	export function toString(path: SymbolPath): string {
		return JSON.stringify({ category: path.category, path: path.path })
	}
	export function fromString(value: string): SymbolPath {
		return JSON.parse(value)
	}
}

export class SymbolPathCollector {
	readonly #set = new Set<string>()

	add(path: SymbolPath | undefined): void {
		if (!path) {
			return
		}
		this.#set.add(SymbolPath.toString(path))
	}

	has(path: SymbolPath): boolean {
		return this.#set.has(SymbolPath.toString(path))
	}

	collect(): SymbolPath[] {
		return [...this.#set].map(SymbolPath.fromString)
	}
}

export interface SymbolMetadata {
	/**
	 * Custom information about this symbol that cannot be expressed by other fields.
	 */
	data?: unknown
	/**
	 * A map of related symbols. Only symbols in the global symbol table can be specified here.
	 */
	relations?: { aliasOf?: SymbolPath; [relationship: string]: SymbolPath | undefined }
	/**
	 * An optional subcategory. Symbols under the same category but having different
	 * subcategories may be used interchangeablely in certain context. e.g. both
	 * mcdoc struct and mcdoc enums can be used to describe the type of a field,
	 * but cannot be used in a `/function` command, so they should be put in a category
	 * other than `mcdoc` (like `function`), and with different subcategories.
	 */
	subcategory?: string
}

/**
 * An isotope of a symbol is a different set of metadata associated with the same symbol.\
 * Different isotopes can take effect in different contexts.
 */
export interface SymbolIsotope {
	/**
	 * The scope of this isotope. Smaller scopes always have higher priority over larger scopes.
	 */
	scope: IsotopeScope
	/** Visibility rules. Entries are ORed together.*/
	visibleWithin?: IsotopeVisibility[]
	/**
	 * Usage storage.
	 * Public and Internal scoped isotopes each share one object.
	 * Each restricted isotope own a separate object.
	 */
	usages: SymbolUsages
	/** The originating document and contributor. */
	origin?: { uri: string; contributor?: string }
	identifier: string
	/**
	 * Which source provides this isotope.
	 */
	source: SymbolIsotopeProvider
	/**
	 * The entity that provides this isotope.
	 */
	providerName?: unknown
	/**
	 * The override level of this isotope. Higher levels are priorized.
	 */
	overrideLevel?: number
	/**
	 * The documentation for this Isotope.
	 */
	desc?: string
	/** Whether this isotope marks the symbol as deprecated. */
	deprecated?: boolean
	/** Custom information about this isotope. */
	data?: unknown
}

/** Visibility rules. Different checks are ANDed together within a single rule */
export interface IsotopeVisibility {
	/** Glob pattern to check.*/
	glob?: string
	/** Exact resource namespace. */
	namespace?: string
	/** Resource path excluding namespace. A trailing slash matches children only. */
	path?: string
}

export type SymbolUsages = Partial<Record<SymbolUsageType, SymbolLocation[]>>

export const SymbolUsageTypes = Object.freeze(
	['definition', 'declaration', 'implementation', 'reference', 'typeDefinition'] as const,
)

export const SymbolGlobalScopeTypes = Object.freeze(
	['public', 'internal'] as const,
)

export const SymbolRestrictedScopeTypes = Object.freeze(
	['restricted'] as const,
)

export const SymbolScopeTypes = Object.freeze(
	[...SymbolRestrictedScopeTypes, ...SymbolGlobalScopeTypes] as const,
)
export type SymbolRestrictedScopeType = (typeof SymbolRestrictedScopeTypes)[number]
export type SymbolGlobalScopeType = (typeof SymbolGlobalScopeTypes)[number]
export type SymbolScopeType = SymbolRestrictedScopeType | SymbolGlobalScopeType

/** The usage type of a symbol
 * - `declaration`: The statement of existence of a symbol.
 * - `implementation`: One way that the symbol may exist.
 * - `definition`: Being both a `declaration` and an `implementation`.
 * - `reference`: A usage of the symbol by some other part.
 * - `typeDefinition`: The type definition.
 */
export type SymbolUsageType = (typeof SymbolUsageTypes)[number]
export namespace SymbolUsageType {
	export function is(value: unknown): value is SymbolUsageType {
		return SymbolUsageTypes.includes(value as SymbolUsageType)
	}
}

export type Symbol = LocalSymbol | GlobalSymbol

export interface SymbolBase extends Omit<SymbolMetadata, 'data'> {
	/**
	 * The main category of this {@link Symbol}. Symbols in different categories are definitely
	 * independent with each other. e.g. advancements and functions.
	 */
	category: string
	identifier: string
	members?: SymbolMap
	parentMap: SymbolMap
	/**
	 * The parent symbol of this symbol. Does not exist if the current symbol is not a member of another symbol.
	 */
	parentSymbol?: Symbol
	path: readonly string[]
}

export interface GlobalSymbol extends SymbolBase {
	isLocal?: false
	scopes?: Partial<Record<SymbolScopeType, SymbolIsotope[]>>
	/** References without a matching provider. */
	unresolved?: Pick<SymbolUsages, 'reference'>
	/** Kept for rebinding, but never exposed as a reference-only member. */
	blockedByParent?: Pick<SymbolUsages, 'reference' | 'implementation'>
}

/** A read-only contextual projection of the symbol */
export interface SymbolView
	extends Readonly<SymbolUsages>, Readonly<SymbolMetadata>, Readonly<SymbolPath>
{
	readonly symbol: Symbol
	readonly identifier: string
	readonly deprecated?: boolean
	readonly desc?: string
}

export namespace Symbol {
	export function get(
		table: SymbolTable | Iterable<SymbolTable>,
		category: AllCategory,
		...path: [string, ...string[]]
	): Symbol | undefined {
		if (isIterable(table)) {
			for (const t of table) {
				const result = get(t, category, ...path)
				if (result) {
					return result
				}
			}
			return undefined
		}
		// TODO
		// const map = table[category]
		// for (const p of path) {
		// }
		return undefined
	}
}

export interface SymbolLocationMetadata {
	/** Dependency that contributed this location. */
	importedFrom?: string
	/** Metadata contributed by this location.*/
	isotopeIdentifier?: string
	/** If this symbol is defined by the exsistence of a file. */
	fromFile?: boolean
	/**
	 * @default SymbolAccessType.Read
	 */
	accessType?: SymbolAccessType
	/**
	 * Whether this symbol location should be skipped during renaming.
	 */
	skipRenaming?: boolean
}

/**
 * - `checker`: Contributed by checkers.
 * - `parser`: Contributed by parsers.
 * - `uri_binder`: Contributed by URI binders.
 * - `symbol_registrar/${id}`: Contributed by symbol registrars.
 */
export type SymbolLocationBuiltInContributor =
	| 'checker'
	| 'parser'
	| 'uri_binder'
	| `symbol_registrar/${string}`

export interface SymbolLocation extends SymbolLocationMetadata {
	uri: string
	/**
	 * The range of this symbol usage. It should contain exactly the symbol identifier itself, with no
	 * whitespaces whatsoever included.
	 *
	 * Does not exist for URIs other than file: and archive:.
	 */
	range?: Range
	/**
	 * The same range as `range`, but in `PositionRange` form.
	 *
	 * Does not exist for URIs other than file: and archive:.
	 */
	posRange?: PositionRange
	/**
	 * The range of the full declaration/implementation of this `Symbol`. For example, for the following piece of
	 * mcdoc code,
	 * ```mcdoc
	 * 0123456789012345
	 * struct Foo {}
	 * ```
	 *
	 * The `range` for the Symbol `Foo` is `[7, 10)`, while the `fullRange` for it is `[0, 13)`.
	 *
	 * Does not exist for URIs other than file: and archive:.
	 */
	fullRange?: Range
	/**
	 * The same range as `fullRange`, but in `PositionRange` form.
	 *
	 * Does not exist for URIs other than file: and archive:.
	 */
	fullPosRange?: PositionRange
	/**
	 * What this usage is contributed by.
	 *
	 * For a list of default contributors, see {@link SymbolLocationBuiltInContributor}
	 */
	contributor?: string
}
export namespace SymbolLocation {
	/**
	 * Records ranges for `file:` and `archive:` documents only. With just a URI, each
	 * recorded range is empty at the start of the document.
	 */
	export function create(
		doc: TextDocument | string,
		range: RangeLike,
		fullRange?: RangeLike,
		contributor?: string,
		additional?: SymbolLocationMetadata,
	): SymbolLocation {
		const uri = typeof doc === 'string' ? doc : doc.uri
		const hasRanges = uri.startsWith('file:') || uri.startsWith('archive:')
		const location: SymbolLocation = hasRanges ? locate(doc, range) : { uri }
		if (hasRanges && fullRange !== undefined) {
			const full = locate(doc, fullRange)
			location.fullRange = full.range
			location.fullPosRange = full.posRange
		}
		if (contributor) {
			location.contributor = contributor
		}
		return Object.assign(location, additional)
	}

	function locate(doc: TextDocument | string, range: RangeLike): Location {
		return typeof doc === 'string'
			? Location.get({ uri: doc })
			: Location.create(doc, Range.get(range))
	}
}

export interface SymbolMap<S extends Symbol = Symbol> {
	[identifier: string]: S
}

export interface SymbolTable<S extends Symbol = Symbol>
	extends Partial<Record<AllCategory, SymbolMap<S>>>
{
	[category: string]: SymbolMap<S> | undefined
}

export type GlobalSymbolTable = SymbolTable<GlobalSymbol>

export interface UnlinkedSymbol extends
	Omit<
		GlobalSymbol,
		'category' | 'identifier' | 'members' | 'parentMap' | 'parentSymbol' | 'path' | 'scopes'
	>
{
	category?: undefined
	identifier?: undefined
	members?: UnlinkedSymbolMap
	parentMap?: undefined
	parentSymbol?: undefined
	path?: undefined
	scopes?: Partial<
		& Record<SymbolRestrictedScopeType, SymbolIsotope[]>
		& Record<SymbolGlobalScopeType, UnlinkedSymbolIsotope[]>
	>
}

export interface UnlinkedSymbolIsotope extends Omit<SymbolIsotope, 'usages'> {
	usages?: SymbolUsages
}

export interface UnlinkedSymbolMap {
	[identifier: string]: UnlinkedSymbol
}

export interface UnlinkedSymbolTable extends Partial<Record<AllCategory, UnlinkedSymbolMap>> {
	[category: string]: UnlinkedSymbolMap | undefined
}

export namespace SymbolTable {
	function unlinkIsotopes(isotopes: SymbolIsotope[]): UnlinkedSymbolIsotope[] {
		return isotopes.map(({ usages, ...metadata }, index) =>
			index === 0 ? { ...metadata, usages } : metadata
		)
	}

	/** Get the symbols from the provided Symbol table that should be exported as dependencies */
	export function getDependencyExports(
		table: GlobalSymbolTable,
		checksum: string,
	): GlobalSymbolTable {
		const copyMetadata = rfdc()
		const projectMap = (map: SymbolMap): UnlinkedSymbolMap => {
			const result: UnlinkedSymbolMap = Object.create(null)
			for (const [name, symbol] of Object.entries(map)) {
				const exported = symbol.scopes?.public?.filter(isotope =>
					isotope.source !== SymbolIsotopeProvider.Imported
				) ?? []
				const ids = new Map(exported.map(isotope => [
					isotope.identifier,
					JSON.stringify([checksum, 'isotope', isotope.identifier]),
				]))
				const usages: SymbolUsages = {}
				for (const type of SymbolUsageTypes) {
					usages[type] = exported[0]?.usages[type]?.filter(location =>
						location.importedFrom === undefined
						&& (location.isotopeIdentifier === undefined
							|| ids.has(location.isotopeIdentifier))
					).map(location => ({
						...location,
						importedFrom: checksum,
						isotopeIdentifier: location.isotopeIdentifier !== undefined
							? ids.get(location.isotopeIdentifier)
							: undefined,
					}))
				}
				const publicIsotopes = exported.map(isotope => ({
					...isotope,
					identifier: ids.get(isotope.identifier)!,
					source: SymbolIsotopeProvider.Imported,
					providerName: checksum,
					usages,
				}))
				const scopes: NonNullable<UnlinkedSymbol['scopes']> = {}
				if (publicIsotopes.length) {
					scopes.public = unlinkIsotopes(publicIsotopes)
				}
				for (const key of SymbolRestrictedScopeTypes) {
					const isotopes = (symbol.scopes?.[key] ?? []).filter(isotope =>
						isotope.source !== SymbolIsotopeProvider.Imported
						&& isotope.scope === SymbolIsotopeScope.Protected
					).map(isotope => {
						const identifier = JSON.stringify([checksum, 'isotope', isotope.identifier])
						const usages: SymbolUsages = {}
						for (const type of SymbolUsageTypes) {
							usages[type] = isotope.usages[type]?.map(location => ({
								...location,
								importedFrom: checksum,
								isotopeIdentifier: location.isotopeIdentifier === undefined
									? undefined
									: identifier,
							}))
						}
						return {
							...isotope,
							identifier,
							source: SymbolIsotopeProvider.Imported,
							providerName: checksum,
							usages,
						}
					})
					if (isotopes.length) {
						scopes[key] = isotopes
					}
				}
				if (
					!SymbolScopeTypes.some(key =>
						scopes[key]?.length
					)
				) {
					continue
				}
				result[name] = {
					subcategory: symbol.subcategory,
					relations: copyMetadata(symbol.relations),
					scopes: copyMetadata(scopes),
					...(symbol.members ? { members: projectMap(symbol.members) } : {}),
				}
			}
			return result
		}
		const exported: UnlinkedSymbolTable = Object.create(null)
		for (const [category, map] of Object.entries(table)) {
			// Shared mcdoc tables can be large and are never part of these exports. They also always have public scopes.
			if (map && category !== 'mcdoc' && category !== 'mcdoc/dispatcher') {
				exported[category] = projectMap(map)
			}
		}
		return linkOwned(exported)
	}

	/**
	 * The passed-in parameter `table` won't be mutated.
	 *
	 * @returns A copied table with parent links and shared usage references restored.
	 */
	export function link(table: UnlinkedSymbolTable): GlobalSymbolTable {
		const clone = rfdc()
		const copyMap = (map: UnlinkedSymbolMap): UnlinkedSymbolMap =>
			Object.fromEntries(
				Object.entries(map).map(([key, { members, ...metadata }]) => {
					const copy = clone(metadata)
					return [key, members ? { ...copy, members: copyMap(members) } : copy]
				}),
			)
		return linkOwned(Object.fromEntries(
			Object.entries(table).map(([category, map]) => [category, copyMap(map!)]),
		))
	}

	const cloneMetadata = rfdc({ circles: true })

	function unlinkSymbol(symbol: Symbol): UnlinkedSymbol {
		if (symbol.isLocal) {
			throw new Error('Cannot persist an AST-local symbol in a global table.')
		}
		const {
			category: _category,
			identifier: _identifier,
			parentMap: _parentMap,
			parentSymbol: _parentSymbol,
			path: _path,
			members: _members,
			scopes,
			...metadata
		} = symbol
		const unlinkedScopes: UnlinkedSymbol['scopes'] = scopes ? {} : undefined
		if (scopes && unlinkedScopes) {
			for (const key of SymbolRestrictedScopeTypes) {
				if (scopes[key]) {
					unlinkedScopes[key] = scopes[key]
				}
			}
			for (const key of SymbolGlobalScopeTypes) {
				if (scopes[key]) {
					unlinkedScopes[key] = unlinkIsotopes(scopes[key])
				}
			}
		}
		return {
			...cloneMetadata(metadata),
			...(symbol.members ? { members: unlinkSymbolMap(symbol.members) } : {}),
			...(unlinkedScopes ? { scopes: cloneMetadata(unlinkedScopes) } : {}),
		}
	}

	/** Copy one subtree for a document view without following its parent links. */
	export function copyForView(source: Symbol): SymbolMap<GlobalSymbol> {
		const map = { [source.identifier]: unlinkSymbol(source) }
		return linkOwned({ [source.category]: map })[source.category]!
	}

	function unlinkSymbolMap(map: SymbolMap): UnlinkedSymbolMap {
		return Object.fromEntries(
			Object.entries(map).map(([key, symbol]) => [key, unlinkSymbol(symbol)]),
		)
	}

	function linkOwned(table: UnlinkedSymbolTable): GlobalSymbolTable {
		const ans = table as GlobalSymbolTable
		const linkSymbol = (
			symbol: Symbol,
			parentMap: SymbolMap,
			parentSymbol: Symbol | undefined,
			category: string,
			path: string[],
		) => {
			symbol.category = category
			symbol.identifier = path[path.length - 1]
			symbol.path = path
			symbol.parentMap = parentMap
			if (parentSymbol) {
				symbol.parentSymbol = parentSymbol
			}
			for (const key of SymbolGlobalScopeTypes) {
				const scope = symbol.scopes?.[key]
				if (scope?.length) {
					const usages = scope[0].usages ?? {}
					for (const isotope of scope) {
						isotope.usages = usages
					}
				}
			}
			if (symbol.members) {
				linkSymbolMap(symbol.members, symbol, category, path)
			}
		}

		const linkSymbolMap = (
			map: SymbolMap,
			parentSymbol: Symbol | undefined,
			category: string,
			path: string[],
		) => {
			for (const [identifier, childSymbol] of Object.entries(map)) {
				linkSymbol(childSymbol, map, parentSymbol, category, [...path, identifier])
			}
		}

		for (const [category, map] of Object.entries(ans)) {
			linkSymbolMap(map!, undefined, category, [])
		}

		return ans
	}

	/**
	 * The passed-in parameter `table` won't be mutated.
	 *
	 * @returns A copied table without parent links.
	 * All Public/Internal isotopes share the same usage objects, so this also makes
	 * sure that the usage object are only present on the first isotope.
	 */
	export function unlink(table: GlobalSymbolTable): UnlinkedSymbolTable {
		const entries: [string, UnlinkedSymbolMap][] = []
		for (const [category, map] of Object.entries(table)) {
			if (map) {
				entries.push([category, unlinkSymbolMap(map)])
			}
		}
		return Object.fromEntries(entries)
	}

	/**
	 * @returns A serialized string representation of this symbol table. It can be turned back into
	 * a symbol table through the {@link deserialize} method.
	 */
	export function serialize(table: GlobalSymbolTable): string {
		return JSON.stringify(unlink(table), bigintJsonLosslessReplacer)
	}

	/**
	 * @returns The symbol table represented by the string returned by the {@link serialize} method.
	 */
	export function deserialize(json: string): GlobalSymbolTable {
		return link(JSON.parse(json, bigintJsonLosslessReviver))
	}
}
