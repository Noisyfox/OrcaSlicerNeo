import type { LayerHeightApi } from './layerHeight';
import type { ProfileActivation, SetupWizardMethods } from './setupWizard';
import type { PaintingApi } from './painting';
import type { MeasureApi } from './measure';
import type { UserPresetMethods } from './userPresets';
import type { NozzleMappingMethods } from './nozzleMapping';
// packages/slicer-wasm/src/client/types.ts
// ----------------------------------------------------------------
// Shared types: the OrcaModule shape (structural Emscripten factory
// surface the client needs) and the client's result types. The
// layout of every binary buffer here is the M2 bridge contract
// (Task 1 mock / Task 7 bridge.cpp).
// ----------------------------------------------------------------

export interface OrcaModule {
  ccall: (name: string, ret: string, argTypes: string[], args: unknown[]) => unknown;
  UTF8ToString: (ptr: number) => string;
  _malloc: (size: number) => number;
  _free: (ptr: number) => void;
  HEAPU8: Uint8Array;
  HEAPU32: Uint32Array;
  HEAPF32: Float32Array;
  addFunction: (fn: (...args: unknown[]) => void, sig: string) => number;
  removeFunction?: (idx: number) => void;
  /** Explicitly exported filesystem backend in the shared threaded artifact. */
  NODEFS?: unknown;
  FS: {
    symlink: (target: string, path: string) => void;
    unlink: (path: string) => void;
    writeFile: (path: string, data: Uint8Array) => void;
    readFile: (path: string) => Uint8Array;
    mkdir?: (path: string) => void;
    /** Emscripten FS metadata APIs used by the Worker file manager. */
    readdir?: (path: string) => string[];
    stat?: (path: string) => { mode: number; size: number };
    isDir?: (mode: number) => boolean;
    isFile?: (mode: number) => boolean;
    mount?: (filesystem: unknown, options: { root: string }, mountpoint: string) => unknown;
  };
}

export type OrcaModuleFactory = (opts?: {
  noInitialRun?: boolean;
  print?: (s: string) => void;
  printErr?: (s: string) => void;
}) => Promise<OrcaModule>;

export interface InitResult {
  ok: boolean;
  prints: number;
  filaments: number;
  printers: number;
  setupRequired: boolean;
  error?: string;
}

export interface BuildInfo {
  neoVersion: string;
  coreRevision: string;
}

/** A single headless editing plate owned by the WASM session. */
export interface PlateSessionPlate {
  /** Opaque identity; never derive or persist this value. */
  readonly plateId: string;
  /** Native OrcaSlicer display/order index (zero based). */
  readonly displayIndex: number;
  /** Native world-space origin in millimetres. */
  readonly origin: readonly [number, number, number];
  /** Native-compatible default display name. */
  readonly name: string;
  /** Native Orca lock flag, retained but not acted on in this release. */
  readonly locked?: boolean;
  /** Opaque serialized per-plate setting slot. */
  readonly settings?: Readonly<Record<string, unknown>>;
  /** Ordered unknown native metadata records, retained across save/load. */
  readonly opaqueMetadata?: readonly Readonly<{ key: string; value: string }>[];
  readonly instanceIds?: readonly number[];
  readonly outOfBoundsInstanceIds?: readonly number[];
  readonly valid?: boolean;
}

export interface PlateSessionInstance {
  readonly instanceId: number;
  readonly objectId: number;
  readonly objectIndex: number;
  readonly instanceIndex: number;
  readonly plateId: string;
  readonly member: boolean;
  readonly unprintable: boolean;
  readonly outOfBounds: boolean;
  readonly parked?: boolean;
}

export interface PlateSessionInstanceTransform {
  readonly instanceId: number;
  readonly objectId: number;
  readonly objectIndex: number;
  readonly instanceIndex: number;
  readonly worldTransform: ModelTransform;
}

/** Impact metadata emitted by one committed model/configuration transaction. */
export interface PlateMutationImpact {
  readonly inputRevisions?: Readonly<Record<string, number>>;
  readonly affectedPlateIdsBefore?: readonly string[];
  readonly affectedPlateIdsAfter?: readonly string[];
  readonly affectedPlateIds?: readonly string[];
  readonly dirtyReasons?: readonly string[];
}

/** Atomic read of the WASM-owned plate session. */
export interface PlateSessionSnapshot {
  readonly ok: true;
  readonly version: 1;
  readonly plates: readonly PlateSessionPlate[];
  readonly currentPlateId: string;
  instances: readonly PlateSessionInstance[];
  instanceTransforms?: readonly PlateSessionInstanceTransform[];
  inputRevisions?: Readonly<Record<string, number>>;
  affectedPlateIdsBefore?: readonly string[];
  affectedPlateIdsAfter?: readonly string[];
  affectedPlateIds?: readonly string[];
  dirtyReasons?: readonly string[];
  /** Present on structural plate mutations that normalize native per-plate
   * configuration arrays. Ordinary snapshots and transform mutations omit it. */
  nativeScopedConfig?: NativeScopedConfigTransport;
}

/** Narrow authoritative receipt returned by pure plate navigation. */
export interface PlateSelection {
  readonly ok: true;
  readonly version: 1;
  readonly currentPlateId: string;
}

export interface PlateSessionMutation extends PlateSessionSnapshot {
  readonly instanceTransforms: readonly PlateSessionInstanceTransform[];
}

/** Native printable-area bounds used by the Prime Tower proxy. */
export interface PrimeTowerBuildArea {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly maxZ: number;
}

export interface PrimeTowerFootprint {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

export interface PrimeTowerBand {
  readonly slot: number;
  readonly startDepth: number;
  readonly endDepth: number;
  readonly colour: string;
  readonly opacity: number;
}

/** Read-only Worker projection of the estimated Prepare Prime Tower. */
export interface PrimeTowerPlateProjection {
  readonly plateId: string;
  readonly displayIndex: number;
  readonly eligible: boolean;
  readonly empty: boolean;
  readonly forced: boolean;
  readonly usedSlots: readonly number[];
  readonly width: number;
  readonly depth: number;
  readonly height: number;
  readonly position: Readonly<{ x: number; y: number }>;
  readonly rotation: number;
  readonly brimMargin: number;
  readonly footprint: PrimeTowerFootprint;
  readonly bands: readonly PrimeTowerBand[];
  readonly buildArea: PrimeTowerBuildArea;
  readonly outsideBoundaryWarning?: boolean;
}

export interface PrimeTowerProjection {
  readonly ok: true;
  readonly version: 1;
  readonly currentPlateId: string;
  readonly buildArea: PrimeTowerBuildArea;
  readonly plates: readonly PrimeTowerPlateProjection[];
}

export interface PrimeTowerProjectionError {
  readonly ok?: false;
  readonly version?: 1;
  readonly error: string;
}

export type PrimeTowerProjectionResult = PrimeTowerProjection | PrimeTowerProjectionError;

export interface PrimeTowerMoveRequest {
  readonly version: 1;
  readonly plateId: string;
  readonly revision: number;
  readonly x: number;
  readonly y: number;
}

export interface PrimeTowerMoveMutation {
  readonly kind: 'move';
  readonly plateId: string;
  readonly historyEntryDelta: 0 | 1;
  readonly revisionBefore: number;
  readonly revisionAfter: number;
  readonly dirty: boolean;
  readonly affectedPlateIds: readonly string[];
  readonly clamped?: boolean;
  readonly outsideBoundaryWarning?: boolean;
  readonly warning?: string;
  /** Authoritative, clamped coordinates for the moved plate. */
  readonly position: Readonly<{ x: number; y: number }>;
  /** Authoritative footprint at the returned coordinates. */
  readonly footprint: PrimeTowerFootprint;
}

export interface PrimeTowerMoveResult {
  readonly mutation: PrimeTowerMoveMutation;
  /** Native history status captured after the atomic move commit. */
  readonly historyStatus: import('./history').HistoryStatus;
}

export type PrimeTowerMoveResultOrError = AtomicCommandResult<PrimeTowerMoveResult>;

/** Disposable Worker projection of native project/plate/object/part configs.
 * Keys are native option names;
 * values are their native serialized representations. IDs are stable object /
 * part IDs, never renderer indices. Prime Tower X/Y are intentionally absent:
 * their native project-level arrays are edited only by the typed scene move
 * command, never through a second state root. */
export interface NativeScopedConfigSnapshot {
  readonly project: Readonly<Record<string, string>>;
  readonly objects: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly parts: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly plates: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export type NativeScopedConfigScope = 'project' | 'object' | 'part' | 'plate';

/** Stable identity of a native target removed by a committed transaction. */
export interface NativeScopedConfigTargetIdentity {
  readonly scope: NativeScopedConfigScope;
  /** Project has no id; every entity target uses its stable native id. */
  readonly id?: string;
}

/** One complete local map replacement in an incremental configuration receipt. */
export interface NativeScopedConfigTargetReplacement {
  readonly scope: NativeScopedConfigScope;
  /** Project has no id; every entity target uses its stable native id. */
  readonly id?: string;
  /** The complete local map after the committed mutation. An empty map is
   * meaningful and clears the previous target map. */
  readonly values: Readonly<Record<string, string>>;
}

/** Versioned full projection published at load/history/explicit refresh. */
export interface NativeScopedConfigFullTransport {
  readonly version: 1;
  readonly revision: number;
  readonly kind: 'full';
  readonly snapshot: NativeScopedConfigSnapshot;
  readonly removedTargets: readonly NativeScopedConfigTargetIdentity[];
}

/** Versioned replacement receipt published by an ordinary scoped mutation. */
export interface NativeScopedConfigAffectedTransport {
  readonly version: 1;
  readonly revision: number;
  readonly kind: 'affected';
  readonly replacements: readonly NativeScopedConfigTargetReplacement[];
  /** Stable targets deleted by the same native transaction. */
  readonly removedTargets: readonly NativeScopedConfigTargetIdentity[];
}

export type NativeScopedConfigTransport =
  | NativeScopedConfigFullTransport
  | NativeScopedConfigAffectedTransport;

export interface NativeScopedConfigTarget {
  readonly scope: NativeScopedConfigScope;
  readonly id?: number | string;
}

export type NativeScopedConfigMutationOperation =
  | 'set' | 'reset' | 'reset-category' | 'reset-all' | 'set-element' | 'reset-fields';

/** One atomic native scoped-configuration transaction request. */
export interface NativeScopedConfigWholeMutationRequest {
  readonly version: 1;
  readonly operation: Exclude<NativeScopedConfigMutationOperation, 'set-element' | 'reset-fields'>;
  readonly targets: readonly NativeScopedConfigTarget[];
  readonly key?: string;
  readonly value?: string;
  readonly category?: string;
}

export interface ScopedConfigEditorTarget {
  readonly scope: 'object' | 'part';
  readonly id: number | string;
}
export interface ScopedConfigEditorRequest {
  readonly version: 1;
  readonly targets: readonly ScopedConfigEditorTarget[];
}

/** Indexed commands retain the existing native Project/Object/Part owners. */
export type NativeScopedConfigMutationRequest = NativeScopedConfigWholeMutationRequest | ({
  readonly version: 1;
  readonly targets: readonly [{ readonly scope: 'project'; readonly id?: never }] | readonly ScopedConfigEditorTarget[];
  readonly expectedRevision: number;
} & (({ readonly operation: 'set-element' } & ConfigElementMutation)
   | { readonly operation: 'reset-fields'; readonly fields: readonly ConfigResetField[] }));

export interface ConfigurationCorrection {
  readonly key: string;
  readonly requested: string;
  readonly effective: string;
}

export interface ConfigurationReadyStatus {
  readonly state: 'ready';
  readonly corrections: readonly ConfigurationCorrection[];
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
}

export interface ConfigurationErrorStatus {
  readonly state: 'error';
  readonly error: string;
}

export type ConfigurationStatus = ConfigurationReadyStatus | ConfigurationErrorStatus;

export interface NativeScopedConfigResult {
  readonly ok: true;
  readonly nativeScopedConfig: NativeScopedConfigTransport;
  readonly plateSession?: PlateSessionMutation;
  /** Present when a Project mutation changes its effective preset projection. */
  readonly profileSnapshot?: ProfileSnapshot;
  /** Native option parse/normalization feedback for configuration commands. */
  readonly configurationStatus?: ConfigurationReadyStatus;
}

export interface NativeScopedConfigError {
  readonly version: 1;
  readonly ok?: false;
  readonly error: string;
  readonly errorCode?: string;
  readonly status?: ConfigurationErrorStatus;
}

export type NativeScopedConfigResultOrError = NativeScopedConfigResult | NativeScopedConfigError;

/** A malformed or rejected plate-session command has no partial state. */
export interface PlateSessionSnapshotError {
  readonly ok?: false;
  readonly error: string;
}

export type PlateSessionSnapshotResult = PlateSessionSnapshot | PlateSessionSnapshotError;
export type PlateSessionMutationResult = PlateSessionMutation | PlateSessionSnapshotError;
export type PlateSelectionResult = PlateSelection | PlateSessionSnapshotError;

/** Common identity and visibility fields for entries in the engine catalogue. */
export interface FilamentCatalogItem {
  name: string;
  /** Orca's alias-aware display label; canonical name remains the identity. */
  label: string;
  /** Normalized filament_vendor; distinct from the profile resource vendor_id. */
  vendor: string;
  /** Real preset visibility result from the bundled profile state. */
  is_visible: boolean;
  is_default: boolean;
  /** Native picker classification, including snapshot/embedded source resolution. */
  is_user: boolean;
  is_project_embedded: boolean;
  /** vendor id, empty when the preset has no vendor profile */
  vendor_id: string;
  model: string;
  variant: string;
}

/** A printer/process entry whose collection selection is meaningful. */
export interface PresetInfo extends FilamentCatalogItem {
  /** Process picker source name; name remains the project child's identity. */
  source_name?: string;
  /** true when this entry is the collection's current selection (the
   *  picker's value source at boot; updated by selectProfile responses) */
  selected: boolean;
}

export interface PresetSelection {
  name: string;
  /** Index in the engine's complete collection, not the filtered candidate list. */
  idx: number;
}

/**
 * One coherent, picker-ready FFF preset state from the C++ profile engine.
 * The candidate arrays are already filtered by the engine: printers are
 * visible, while prints and the multi-filament catalogue are visible and
 * compatible with the final selection context. Preserve their order; do not
 * re-filter or sort in JavaScript.
 */
export interface BedTypeCapabilities {
  /** Orca enables selection for Bambu vendors or support_multi_bed_types. */
  supportsSelection: boolean;
  /** Native Preset::get_default_bed_type result, in serialized config form. */
  defaultValue: string;
  /** Native order, with printer-model exclusions already applied. */
  choices: Array<{ value: string; label: string }>;
}

/** Native presentation projection; all targets remain canonical profile names. */
export interface PrinterPicker {
  /** Canonical native base preset identity, for flow preference storage. */
  basePrinter: string;
  /** Physical-extruder order. Missing actual slots stay null; reads never repair. */
  flows: Array<{ actual: number | null; choices: Array<{ value: number; label: string }> }>;
  /** Physical diameters from installed profiles of the selected vendor/model. */
  nozzleDiameters: number[];
  items: Array<{ id: string; label: string; preset: string }>;
  selectedId: string;
  variants: Array<{ value: string; preset: string }>;
  selectedVariant: string;
}

export interface ProfileSnapshot {
  ok: true;
  /** Canonical sources with nonempty native Printer/Filament runtime overlays. */
  modifiedPresets: { printer: string[]; filament: string[] };
  printerPicker: PrinterPicker;
  printers: PresetInfo[];
  prints: PresetInfo[];
  /** Engine-filtered filament catalogue consumed by the multi-filament rack. */
  /** Engine-filtered rack catalogue. Items intentionally have no selected flag. */
  filamentCatalog: FilamentCatalogItem[];
  printer: PresetSelection;
  print: PresetSelection;
  bedType: BedTypeCapabilities;
  /** Selected printer's build-plate polygon in slicer XY coordinates (mm). */
  printable_area?: Array<[number, number]>;
  /** Native-resolved STL path in the Worker filesystem; empty means generic bed. */
  bed_model?: string;
  /** Native-resolved SVG/PNG artwork path in the Worker filesystem. */
  bed_texture?: string;
  /**
   * Effective native project/process configuration before local scoped values.
   * The settings UI uses this as its base value source; slicing remains
   * Worker-owned and composes the native project and plate configs.
   */
  project_config?: Record<string, string>;
  /** Serialized defaults from the selected Process preset's native parent. */
  tooltip_defaults?: Record<string, string>;
}

/** Values refreshed by an ordinary Filament edit; catalogue arrays are retained by the application. */
export type ProfileOrdinaryEdit = Omit<ProfileSnapshot, 'printers' | 'prints' | 'filamentCatalog'>;

/** A bridge rejection has no partial snapshot and leaves engine state unchanged. */
export interface ProfileSnapshotError {
  ok?: false;
  error: string;
}

export type ProfileSnapshotResult = ProfileSnapshot | ProfileSnapshotError;

export type OptionMetaType =
  | 'float' | 'int' | 'string' | 'bool' | 'percent' | 'floats' | 'ints'
  | 'strings' | 'bools' | 'enum' | 'float_or_percent' | 'percents'
  | 'enums' | 'floats_or_percents' | 'point' | 'points' | 'point3' | 'unknown';

export interface OptionMeta {
  type: OptionMetaType;
  /** Native capability lock for a shared editor field. */
  readonly?: boolean;
  label?: string;
  full_label?: string;
  tooltip?: string;
  /** Native unit suffix used by Orca option tooltips. */
  sidetext?: string;
  /** Serialized native parent-preset value; absent when no parent value exists. */
  tooltip_default?: string;
  category?: string;
  mode?: number;
  enum_values?: string[];
  enum_labels?: string[];
  min?: number;
  max?: number;
  default?: string;
  /** Native config classes in which this option has local override meaning. */
  scopes?: readonly NativeScopedConfigScope[];
}

export type OptionMetadata = Record<string, OptionMeta>;

export type PresetDraftKind = 'printer' | 'filament';

export interface PresetDraftTarget {
  readonly kind: PresetDraftKind;
  /** Native canonical preset name (not a display alias or positional index). */
  readonly canonicalName: string;
}

export type PresetDraftEditorScalarType =
  | 'float' | 'int' | 'bool' | 'string' | 'percent' | 'float_or_percent' | 'enum';

export type PresetDraftEditorValue =
  | number
  | boolean
  | string
  | { readonly value: number; readonly percent: boolean }
  | null;

export type PresetDraftEditorGuiType =
  | 'undefined' | 'i_enum_open' | 'f_enum_open' | 'color' | 'select_open'
  | 'slider' | 'legend' | 'one_string' | 'plugin_picker' | 'plugin_config'
  | 'printer_agent_select';

export interface PresetDraftEditorEnumOption {
  readonly value: number;
  readonly name: string;
  readonly label: string;
}

/** Native typed element projection; raw full-option values remain on the snapshot. */
export interface PresetDraftEditorBinding {
  readonly scalarType: PresetDraftEditorScalarType;
  readonly index: number;
  readonly elementCount: number;
  readonly nullable: boolean;
  readonly guiType: PresetDraftEditorGuiType;
  readonly guiFlags: string;
  readonly multiline: boolean;
  readonly isCode: boolean;
  readonly readOnly: boolean;
  readonly sourceValue: PresetDraftEditorValue;
  readonly effectiveValue: PresetDraftEditorValue;
  readonly enumOptions?: readonly PresetDraftEditorEnumOption[];
}

export interface PresetDraftEditorPoint { readonly x: number; readonly y: number }
export type PresetDraftVectorValue = PresetDraftEditorValue | PresetDraftEditorPoint | readonly PresetDraftEditorPoint[];
export type ConfigVectorOverride = null | { readonly value: PresetDraftVectorValue };
export interface PresetDraftEditorVector extends Omit<PresetDraftEditorBinding,
  'index' | 'elementCount' | 'sourceValue' | 'effectiveValue' | 'scalarType'> {
  readonly scalarType: PresetDraftEditorScalarType | 'point' | 'points';
  /** Native valid element range; independent of a short serialized vector. */
  readonly indexCount: number;
  readonly sourceValues: readonly PresetDraftVectorValue[];
  readonly effectiveValues: readonly PresetDraftVectorValue[];
  readonly overrideValues: readonly ConfigVectorOverride[];
}

export interface ConfigEditorChoice {
  readonly id: string;
  readonly label: string;
  /** Zero-based physical nozzle; null for a Filament variant. */
  readonly extruderIndex: number | null;
  readonly variant: string;
  /** Native enum values; null when a Filament variant name is unknown. */
  readonly extruderType: number | null;
  readonly flowType: number | null;
}
export type ConfigEditorElementBinding =
  | { readonly kind: 'indexed'; readonly index: number }
  | { readonly kind: 'unavailable' };
export type ConfigEditorFieldBinding =
  | { readonly kind: 'shared' }
  | { readonly kind: 'per_selection'; readonly bindings: readonly ConfigEditorElementBinding[] };
export interface ConfigEditorSelection {
  readonly kind: 'printer' | 'filament' | 'print';
  /** Project flow initializes Printer editing flows only when entering its active source. */
  readonly activeSource: boolean;
  readonly choices: readonly ConfigEditorChoice[];
  readonly firstChoiceId: string | null;
  readonly nozzles: readonly {
    readonly extruderIndex: number;
    readonly defaultChoiceId: string | null;
    readonly initialChoiceId: string | null;
  }[];
  /** Bindings reference editorVectors; no values are repeated per choice. */
  readonly fieldBindings: Readonly<Record<string, ConfigEditorFieldBinding>>;
}

/** Disposable typed vector projection shared by preset drafts and Print configuration. */
export interface ConfigEditorSnapshot {
  readonly ok: true;
  readonly canonicalName: string;
  readonly sourceValues: Readonly<Record<string, string>>;
  readonly effectiveValues: Readonly<Record<string, string>>;
  readonly optionMetadata: OptionMetadata;
  /** Client-derived first-element views; native sends only full vectors. */
  readonly editorBindings: Readonly<Record<string, PresetDraftEditorBinding>>;
  readonly editorVectors: Readonly<Record<string, PresetDraftEditorVector>>;
  readonly editorSelection: ConfigEditorSelection;
  readonly revision: number;
}
export type ConfigEditorSnapshotResult = ConfigEditorSnapshot | PresetDraftError;

export type ScopedConfigInheritedScope = 'preset' | 'project' | 'object';
export interface ScopedConfigEditorTargetValues extends Pick<ConfigEditorSnapshot,
  'sourceValues' | 'effectiveValues' | 'editorVectors' | 'editorBindings'> {
  readonly target: ScopedConfigEditorTarget;
  /** Local non-nil ownership only; a raw all-nil vector is unowned. */
  readonly localKeys: readonly string[];
  readonly sourceScopes: {
    readonly shared: Readonly<Record<string, ScopedConfigInheritedScope>>;
    readonly indexed: Readonly<Record<string, readonly ScopedConfigInheritedScope[]>>;
  };
}
export interface ScopedConfigEditorSnapshot {
  readonly ok: true;
  readonly revision: number;
  readonly editorSelection: ConfigEditorSelection;
  readonly optionMetadata: OptionMetadata;
  readonly targets: readonly ScopedConfigEditorTargetValues[];
}
export type ScopedConfigEditorSnapshotResult = ScopedConfigEditorSnapshot | PresetDraftError;

export interface PresetEditorCandidate {
  readonly isUser: boolean;
  readonly isProjectEmbedded: boolean;
  readonly canonicalName: string;
  readonly label: string;
  /** Compatibility with the project's effective Printer, independent of editor target. */
  readonly compatible: boolean;
  /** Nonempty native overrides; empty retained drafts are unmodified. */
  readonly modified: boolean;
}

export interface FilamentOverrideContext {
  readonly referenceValue: PresetDraftEditorValue;
  readonly visible: boolean;
  /** Dependency permission, independent of whether the Filament value is nil. */
  readonly enabled: boolean;
}

export interface PresetDraftValues extends PresetDraftTarget, ConfigEditorSnapshot {
  readonly filamentOverrideContext: Readonly<Record<string, readonly FilamentOverrideContext[]>>;
  readonly draftExists: boolean;
  readonly modified: boolean;
  readonly overrides: Readonly<Record<string, string | readonly ConfigVectorOverride[]>>;
}

export interface PresetDraftSnapshot extends PresetDraftValues {
  /** Native order: compatible section first, modified presets first within each section. */
  readonly editorCandidates: readonly PresetEditorCandidate[];
}

export type PresetEditorCandidateUpdate =
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'replace'; readonly items: readonly PresetEditorCandidate[] };

export interface PresetDraftError {
  readonly ok: false;
  readonly error: string;
  readonly errorCode?: string;
  readonly revision?: number;
}

export type PresetDraftSnapshotResult = PresetDraftSnapshot | PresetDraftError;

interface PresetDraftMutationBase extends PresetDraftTarget {
  readonly expectedRevision: number;
}

/** Explicit category batch: one current binding per unique option key. */
export type ConfigResetField =
  | { readonly key: string; readonly kind: 'indexed'; readonly index: number }
  | { readonly key: string; readonly kind: 'shared' };

export type PresetDraftMutationRequest =
  | (PresetDraftMutationBase & { readonly action: 'set'; readonly key: string; readonly value: string })
  | (PresetDraftMutationBase & { readonly action: 'set-element'; readonly key: string;
      readonly index: number; readonly scalarType: 'float' | 'percent'; readonly value: number | null })
  | (PresetDraftMutationBase & { readonly action: 'set-element'; readonly key: string;
      readonly index: number; readonly scalarType: 'int' | 'enum'; readonly value: number | null })
  | (PresetDraftMutationBase & { readonly action: 'set-element'; readonly key: string;
      readonly index: number; readonly scalarType: 'bool'; readonly value: boolean | null })
  | (PresetDraftMutationBase & { readonly action: 'set-element'; readonly key: string;
      readonly index: number; readonly scalarType: 'string'; readonly value: string | null })
  | (PresetDraftMutationBase & { readonly action: 'set-element'; readonly key: string;
      readonly index: number; readonly scalarType: 'float_or_percent';
      readonly value: { readonly value: number; readonly percent: boolean } | null })
  | (PresetDraftMutationBase & { readonly action: 'set-element'; readonly key: string;
      readonly index: number; readonly scalarType: 'point'; readonly value: PresetDraftEditorPoint })
  | (PresetDraftMutationBase & { readonly action: 'set-element'; readonly key: string;
      readonly index: number; readonly scalarType: 'points'; readonly value: readonly PresetDraftEditorPoint[] })
  | (PresetDraftMutationBase & { readonly action: 'reset-field'; readonly key: string; readonly index?: number })
  | (PresetDraftMutationBase & { readonly action: 'reset-category'; readonly fields: readonly ConfigResetField[] })
  | (PresetDraftMutationBase & { readonly action: 'reset-preset' });

/** Correlate the native element type with its single typed value. */
type ElementPayload<T> = T extends { readonly action: 'set-element' }
  ? Omit<T, keyof PresetDraftMutationBase | 'action'> : never;
export type ConfigElementMutation = ElementPayload<Extract<PresetDraftMutationRequest, { readonly action: 'set-element' }>>;

interface PresetDraftMutationCommit extends PresetDraftValues {
  readonly editorCandidates: PresetEditorCandidateUpdate;
  readonly historyEntryDelta: 1;
  readonly revisionBefore: number;
  readonly revisionAfter: number;
  readonly dirty: boolean;
  readonly affectedPlateIds: readonly string[];
  readonly allPlateResultsInvalidated: true;
  readonly plateSession: PlateSessionMutation;
  readonly historyStatus: import('./history').HistoryStatus;
  readonly nativeScopedConfig: NativeScopedConfigFullTransport;
}

export type PresetDraftMutationSuccess = PresetDraftMutationCommit & (
  | { readonly projectionKind: 'full'; readonly profileSnapshot: ProfileSnapshot;
      readonly filamentSession: FilamentSessionSnapshot }
  | { readonly projectionKind: 'ordinary-edit'; readonly profileSnapshot: ProfileOrdinaryEdit;
      readonly filamentSession: FilamentSessionOrdinaryEdit }
);

export type PresetDraftMutationResult = PresetDraftMutationSuccess | PresetDraftError;

/** Complete native receipt for model edits, including successful no-op edits. */
export type ModelPlateSessionMutation = PlateSessionMutation & Required<PlateMutationImpact> & {
  nativeScopedConfig: NativeScopedConfigFullTransport;
};

export type ModelMutationResult<T extends object = object> =
  | ({ ok: true; error?: never; plateSession: ModelPlateSessionMutation } & T)
  | ({ ok: false; error: string; plateSession?: never } & { [K in keyof T]?: never });

export type LoadModelResult = ModelMutationResult<{ objects: number; instances: number }>;
export type ClearModelResult = ModelMutationResult;

export type ProjectLoadMode = 'project' | 'geometry-only';

export type ProjectProgressCallback = (percent: number, text: string) => void;
export type ProjectClosedCallback = (plateSession: PlateSessionMutation) => void;

export interface ProjectCloseResult {
  ok: boolean;
  error?: string;
  plateSession?: PlateSessionMutation;
}

export interface EmbeddedPresetEvidence {
  type: 'printer' | 'filament';
  name: string;
  inherits: string;
  hasMatchingSystemPreset: boolean;
  modifiedGcodeKeys: string[];
}

export interface FilamentSlotChange {
  slot: number;
  before: string;
  after: string;
  reason: 'native-compatibility';
}

/** Result metadata from the native BBS 3MF reader. */
export interface ProjectLoadResult {
  ok: boolean;
  objects: number;
  instances: number;
  mode?: ProjectLoadMode;
  displayName?: string;
  compatibility?: 'orca' | 'bambu' | 'generic' | 'unsupported';
  projectSettingsAvailable?: boolean;
  isBbl3mf?: boolean;
  isOrca3mf?: boolean;
  fileVersion?: string;
  multiPlate?: boolean;
  plateCount?: number;
  bedTypeNormalization: { globalChanged: boolean; removedPlateOverrideIds: string[] } | null;
  embeddedPresetWarnings?: {
    present: boolean;
    count: number;
    printerCount: number;
    processCount: number;
    filamentCount: number;
    modifiedPrinterGcode: boolean;
    modifiedFilamentGcode: boolean;
    missingSystemPreset: boolean;
    requiresConfirmation: boolean;
    modifiedGcodeKeys?: string[];
    missingSystemPresetTypes?: Array<'printer' | 'filament'>;
    presetEvidence?: EmbeddedPresetEvidence[];
    filamentSlotChanges?: FilamentSlotChange[];
  };
  /** Candidate picker state captured in the same native load response. */
  presetSnapshot?: ProfileSnapshot;
  /** Authoritative plate membership returned by the native model transaction. */
  plateSession?: PlateSessionMutation;
  /** Full native scoped configuration receipt published with the load. */
  nativeScopedConfig?: NativeScopedConfigFullTransport;
  /** History baseline published with the same load revision. */
  historyStatus?: import('./history').HistoryStatus;
  error?: string;
}

export interface ModelObjectBuffer {
  /** Stable native identities used for React/Three reconciliation. */
  objectId: number;
  volumeId: number;
  instanceId: number;
  objectIdx: number;
  volumeIdx: number;
  instanceIdx: number;
  /** Float32Array xyz per vertex, copied out of the wasm heap */
  positions: Float32Array;
  vertexCount: number;
  /** Uint32Array triangle index triples */
  indices: Uint32Array;
  indexCount: number;
  offset: [number, number, number];
  instanceTransform: ModelTransform;
  volumeTransform: ModelTransform;
}

export interface ModelTransform {
  offset: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
  mirror: [number, number, number];
  /**
   * Optional full affine matrix (16 values, column-major, three.js layout).
   * Authoritative when present — it can carry shear (e.g. a non-uniform world
   * scale of a rotated object) that T·R·S cannot represent. The TRS fields
   * above remain the closest decomposition for clean transforms and for the
   * gizmo/panel display.
   */
  matrix?: [
    number, number, number, number,
    number, number, number, number,
    number, number, number, number,
    number, number, number, number,
  ];
}

/** Original native mesh resource; identity is client session plus ModelVolume ID. */
export interface ModelGeometry {
  geometryKey: string;
  volumeId: number;
  positions: Float32Array;
  indices: Uint32Array;
  vertexCount: number;
  indexCount: number;
}
export interface ModelPaintDrawGroup {
  stateId: number;
  startIndex: number;
  indexCount: number;
}
/** Split MMU facet geometry; its version is independent of the source mesh key. */
export interface ModelPaintGeometry {
  paintGeometryKey: string;
  volumeId: number;
  positions: Float32Array;
  indices: Uint32Array;
  vertexCount: number;
  indexCount: number;
  drawGroups: ModelPaintDrawGroup[];
}
export interface ModelRenderable extends Omit<ModelObjectBuffer, 'positions' | 'indices' | 'vertexCount' | 'indexCount'> {
  geometryKey: string;
  /** Null means that this model volume has no MMU facet painting. */
  paintGeometryKey: string | null;
}
export interface NativeModelObjectBuffer extends ModelObjectBuffer {
  geometryKey: string;
  paintGeometryKey: string | null;
}

export interface ModelMeshResult {
  ok: boolean;
  objects: NativeModelObjectBuffer[];
  paintGeometries: ModelPaintGeometry[];
  error?: string;
}

/** Targeted projection for the stable object IDs in one history SceneDelta. */
export interface ModelScenePatchResult {
  ok: boolean;
  objectOrder: number[];
  objects: ModelObjectStructure[];
  meshes: ModelRenderable[];
  geometries: ModelGeometry[];
  paintGeometries: ModelPaintGeometry[];
  error?: string;
}

/** Remaining object count and number of objects actually removed. */
export type DeleteObjectsResult = ModelMutationResult<{ objects: number; deleted: number }>;
/** Remaining object count and number of volumes actually removed. */
export type DeleteVolumesResult = ModelMutationResult<{ objects: number; deleted: number }>;
/** Fresh stable IDs and total object count after cloning. */
export type CloneObjectsResult = ModelMutationResult<{ newObjectIds: number[]; objects: number }>;
/** Current structure, including for a reorder that leaves the order unchanged. */
export type ReorderStructureResult = ModelMutationResult<{ objects: ModelObjectStructure[] }>;
/** A successful unsplit volume reports one part and no generated IDs. */
export type SplitVolumeResult = ModelMutationResult<{
  parts: number; newVolumeIds: number[]; objects: ModelObjectStructure[];
}>;
export type SplitObjectResult = ModelMutationResult<{ newObjectIds: number[]; objects: number }>;
export type SplitObjectPreview =
  | { ok: true; autoDrop: boolean; floating: boolean; revision: number }
  | { ok: false; error: string };
export interface SplitObjectOptions { readonly disableAutoDrop: boolean; readonly revision: number }
/** Complete selected instances, grouped by their current owning object. */
export interface AssemblyTarget {
  objectId: number;
  instanceIds: number[];
}
export type MergeObjectsResult = ModelMutationResult<{ objectId: number; objects: number }>;
export type CutSideAction = 'discard' | 'keep' | 'place' | 'flip';
export interface CutGroove {
  depth: number;
  width: number;
  flankAngle: number;
  angle: number;
  depthTolerance: number;
  widthTolerance: number;
  count: number;
  gap: number;
}
export interface CutConnector {
  position: [number, number, number];
  type: 'plug' | 'dowel' | 'snap';
  style: 'prism' | 'frustum';
  shape: 'triangle' | 'square' | 'hexagon' | 'circle';
  depth: number;
  diameter: number;
  depthTolerance: number;
  diameterTolerance: number;
  angle: number;
}
export interface CutRequest {
  snapProfile?: { space: number; bulge: number };
  groove?: CutGroove;
  connectors?: CutConnector[];
  objectId: number;
  instanceId: number;
  revision: number;
  center: [number, number, number];
  /** Column-major world rotation. The third column is the positive normal. */
  rotation: [number, number, number, number, number, number, number, number, number];
  grouping?: { center: CutRequest['center']; rotation: CutRequest['rotation']; toggled: number[] };
  upper: CutSideAction;
  lower: CutSideAction;
  asParts: boolean;
  keepPainting: boolean;
  openEdges: 'ask' | 'repair' | 'apply';
}
export type CutSectionRequest = Pick<CutRequest, 'objectId' | 'instanceId' | 'revision' | 'center' | 'rotation' | 'grouping' | 'connectors' | 'groove' | 'snapProfile'>;
export type CutPiecesResult = { ok: true; positions: Float32Array; pieces: Array<{ id: number; upper: boolean; triangles: number }> }
  | { ok: false; error: string };
export type CutSectionResult = { ok: true; snapPositions?: Float32Array; invalidConnectors: number[]; xy: Float32Array; loops: Array<{ count: number; hole: boolean }> }
  | { ok: false; error: string };
export type CutResult = ModelMutationResult<{ changed: true; newObjectIds: number[]; objects: ModelObjectStructure[] }>
  | { ok: true; changed: false; warning: 'open_edges' };

export type PrepareModelRepairResult =
  | { ok: true; outcome: 'unchanged' }
  | { ok: true; outcome: 'repaired'; volumeId: number; paintingRemoved: boolean }
  | { ok: true; outcome: 'failed'; reason: string }
  | { ok: false; error: string };
/** Both UI entries operate on one shared object's native, object-local geometry. */
export type MeshBooleanRequest = {
  entry: 'gizmo';
  objectId: number;
  instanceId: number;
  sourceVolumeId: number;
  toolVolumeId: number;
  operation: 'union' | 'difference' | 'intersection';
  deleteInput: boolean;
  keepPainting: boolean;
} | {
  entry: 'object';
  objectId: number;
  keepPainting: boolean;
};
/** Empty results preserve every input and carry no plate invalidation receipt. */
export type MeshBooleanResult = ModelMutationResult<{
  changed: true;
  objectId: number;
  volumeId: number;
  objects: ModelObjectStructure[];
  warning: 'positive_parts_only' | null;
}> | { ok: true; changed: false; warning: 'empty_result' };
export type SeparateInstancesResult = ModelMutationResult<{ newObjectIds: number[]; objects: number }>;
export type AddInstanceResult = ModelMutationResult<{ objectId: number; instanceId: number }>;
export type RemoveInstanceResult = ModelMutationResult;

/** Simple success/error payload returned by non-destructive metadata mutations. */
export interface MutationResult {
  ok: boolean;
  /** Native plate input/revision receipt for slice-affecting mutations. */
  plateSession?: PlateSessionMutation;
  error?: string;
}

/** Add geometry to a stable object, anchored to a full instance. */
export type AddVolumeRequest = {
  objectId: number;
  instanceId: number;
  volumeType: VolumeType;
} & ({ shape: string } | { ext: string; name: string });
export type AddVolumeResult = ModelMutationResult<{ volumeId: number }>;

/** Volume kinds as reported by the bridge structure read (spec §9.1). */
export type VolumeType =
  | 'model_part'
  | 'negative_volume'
  | 'parameter_modifier'
  | 'support_blocker'
  | 'support_enforcer';

export interface ModelVolumeStructure {
  /** Stable ObjectID for React keys and selection restoration. */
  id: number;
  /** Current positional index within the object (for operation dispatch). */
  index: number;
  name: string;
  type: VolumeType;
  /** Whether this volume can be split into multiple parts. */
  isSplittable: boolean;
  cutConnector?: true;
  meshWarning?: { openEdges: number; repairedErrors: number };
}

export interface ModelInstanceStructure {
  id: number;
  index: number;
  printable: boolean;
}

export interface HeightRangeBounds { min: number; max: number }
export interface HeightRangeTarget extends HeightRangeBounds { revision: number }
export interface HeightRangeRow extends HeightRangeTarget { values: Record<string, string> }

export type HeightRangeCommand = { objectId: number } & (
  | { operation: 'initialize' }
  | { operation: 'append' | 'remove'; targets: HeightRangeTarget[] }
  | { operation: 'min' | 'max'; targets: HeightRangeTarget[]; value: number }
  | { operation: 'set'; targets: HeightRangeTarget[]; key: string; value: number | string }
  | { operation: 'reset'; targets: HeightRangeTarget[]; keys: string[] }
  | { operation: 'paste'; rows: Pick<HeightRangeRow, 'min' | 'max' | 'values'>[] }
);
export type HeightRangeEditResult = ModelMutationResult<{ changed: true; selection: HeightRangeBounds[] }>
  | { ok: true; changed: false; selection: HeightRangeBounds[]; error?: never; plateSession?: never };

export interface ModelObjectStructure {
  id: number;
  index: number;
  name: string;
  /** Native cut identity; cut objects cannot participate in Assemble. */
  isCut: boolean;
  standaloneDowel?: true;
  /** Object-level flag; distinct from per-instance `printable`. */
  printable: boolean;
  /** Automatic bed placement is shared by every instance of the object. */
  autoDrop: boolean;
  instanceCount: number;
  /** Orca's mixed-sublayer warning checks the stored profile for more than two knots. */
  hasVariableLayerHeight?: true;
  /** Present when the object owns native height ranges. */
  heightRanges?: HeightRangeRow[];
  volumes: ModelVolumeStructure[];
  instances: ModelInstanceStructure[];
}

export interface ModelStructureResult {
  ok: boolean;
  objects: ModelObjectStructure[];
  error?: string;
}

/** Durable native diagnostics, independent of coalesced progress samples. */
export interface SliceDiagnostic {
  readonly key: string;
  readonly severity: 'warning' | 'error';
  readonly message: string;
  /** Stable model object identities, scoped to the current project session. */
  readonly objectIds: readonly string[];
}

export interface SliceDiagnosticEvent {
  readonly taskId: string;
  readonly plateId: string;
  readonly inputRevision: number;
  /** Validation and slicing replace their source set; processing clears old slicing diagnostics. */
  readonly phase: 'validation' | 'processing' | 'slicing';
  readonly diagnostics: readonly SliceDiagnostic[];
}

interface SliceResultFields {
  /** Only a native cancelled terminal establishes successful user cancellation. */
  cancelled?: boolean;
  unrecognized_keys: string[];
  /** Native slice-time advisory warnings; these never replace hard errors. */
  warnings?: SliceDiagnostic[];
  /** Runtime-only identity of the retained core result produced by this Slice. */
  receipt?: SliceResultReceipt;
  error?: string;
}

export type SliceResultStatus = SliceResultFields & (
  | {
      ok: true;
      /** Lightweight plate totals; individual metrics may be unavailable. */
      summary: PreviewAnalysisSummary;
    }
  | { ok: false; summary?: never }
);

/** One renderer CompositeID transform in an atomic Worker transform command. */
export type ModelTransformOperation = 'direct' | 'move' | 'rotate' | 'scale';

export interface ModelTransformMutation {
  readonly objectIdx: number;
  readonly volumeIdx: number;
  readonly instanceIdx: number;
  readonly instanceTransform: ModelTransform;
  readonly volumeTransform: ModelTransform;
}

/** Immutable identity captured when a current-plate operation starts. */
export interface PlateOperationTarget {
  readonly plateId: string;
  readonly inputRevision: number;
}

/**
 * Immutable address of one retained native result generation.
 *
 * `sliceTaskId` stays a decimal string across JSON so the eventual global
 * uint64 task generator cannot lose precision in JavaScript.
 */
export interface SliceResultReceipt {
  readonly plateId: string;
  readonly inputStamp: number;
  /** Plate-local successful generation, carried as decimal text. */
  readonly resultGeneration: string;
  readonly sliceTaskId: string;
}

export type ResultReadStatus = 'ok' | 'stale' | 'unavailable' | 'failed';

export interface ToolpathFeature {
  id: number;
  name: string;
  color: [number, number, number];
  role?: number;
}

export interface PreviewLayerRange {
  id: number;
  z: number;
  firstSegment: number;
  segmentCount: number;
}

export interface PreviewPaletteEntry extends ToolpathFeature {
  filamentLengthMeters?: number;
  filamentWeightGrams?: number;
  tool?: number;
}

export type PreviewMetricKey = keyof PreviewToolpathMetrics;

export interface PreviewMetricRange {
  min: number;
  max: number;
}

export interface PreviewAnalysisSummary {
  estimatedTimeSeconds?: number;
  filamentLengthMeters?: number;
  filamentWeightGrams?: number;
  filamentCost?: number;
}

export interface PreviewFeatureStatistics {
  featureId: number;
  timeSeconds?: number;
  filamentLengthMeters?: number;
  filamentWeightGrams?: number;
}

export interface PreviewMoveStatistics {
  moveType: number;
  timeSeconds: number;
  distanceMm: number;
  count: number;
}

export interface PreviewAnalysis {
  summary: PreviewAnalysisSummary;
  featureStatistics: PreviewFeatureStatistics[];
  moveStatistics: PreviewMoveStatistics[];
  metricRanges: Partial<Record<PreviewMetricKey, PreviewMetricRange>>;
}

export type PreviewSourceKind = 'slice-result' | 'external-gcode';

export interface PreviewTextChunkRequest {
  /** Completed preview result identity; stale results are rejected by bridge. */
  resultId: number;
  receipt: SliceResultReceipt;
  offset: number;
  length: number;
}

export interface PreviewTextChunk {
  ok?: boolean;
  status?: ResultReadStatus;
  error?: string;
  offset: number;
  text: string;
  eof: boolean;
}

/** Bounded, seekable source-text page addressed by 1-based source lines. */
export interface PreviewTextLinesRequest {
  resultId: number;
  receipt: SliceResultReceipt;
  startLine: number;
  lineCount: number;
}

export interface PreviewTextLines {
  ok?: boolean;
  status?: ResultReadStatus;
  error?: string;
  startLine: number;
  lineCount: number;
  text: string;
  eof: boolean;
}

/** Maximum source bytes returned by one lazy preview text request. */
export const PREVIEW_TEXT_CHUNK_MAX_BYTES = 64 * 1024;
/** At most three UTF-8 continuation bytes may be included at either edge. */
export const PREVIEW_TEXT_CHUNK_MAX_ALIGNMENT_BYTES = 3;
/** Explicit upper bound after both UTF-8 edge alignments. */
export const PREVIEW_TEXT_CHUNK_MAX_RESPONSE_BYTES = PREVIEW_TEXT_CHUNK_MAX_BYTES + PREVIEW_TEXT_CHUNK_MAX_ALIGNMENT_BYTES * 2;
export const PREVIEW_TEXT_LINES_MAX = 128;

/** Source-neutral read-only preview input; external G-code is future work. */
export interface PreviewSource {
  kind: PreviewSourceKind;
  getPreviewResult(): Promise<ClientSliceResult>;
  readTextChunk?: (request: PreviewTextChunkRequest) => Promise<PreviewTextChunk>;
}

export interface PreviewMetadata {
  resultId: number;
  sourceFilename?: string;
  layerRanges: PreviewLayerRange[];
  featurePalette: ToolpathFeature[];
  extruderPalette?: PreviewPaletteEntry[];
  sourceLineMapping?: { available: boolean; lineCount: number };
  sourceText?: { available: boolean; byteLength?: number };
  analysis?: PreviewAnalysis;
}

export interface PreviewToolpathMetrics {
  feedrate?: Float32Array;
  actualFeedrate?: Float32Array;
  volumetricFlow?: Float32Array;
  actualVolumetricFlow?: Float32Array;
  fanSpeed?: Float32Array;
  temperature?: Float32Array;
  pressureAdvance?: Float32Array;
  acceleration?: Float32Array;
  jerk?: Float32Array;
  time?: Float32Array;
  layerDuration?: Float32Array;
}

export interface ClientToolpath {
  /** Uint32Array local palette index derived from extrusionRoles and metadata.featurePalette */
  features: Uint32Array;
  /** Canonical v2 feature palette published in preview metadata. */
  palette: ToolpathFeature[];
  /** Explicit continuous segment arrays. Every array has segmentCount entries. */
  segmentCount: number;
  starts: Float32Array;
  ends: Float32Array;
  layerIds: Uint32Array;
  moveOrders: Uint32Array;
  gcodeIds: Uint32Array;
  /** True when processor source ids are non-decreasing in move order. */
  sourceLineOrderValid?: boolean;
  moveTypes: Uint8Array;
  extrusionRoles: Uint16Array;
  extruderIds: Uint8Array;
  colorPrintIds: Uint8Array;
  widths: Float32Array;
  heights: Float32Array;
  metrics: PreviewToolpathMetrics;
}

export interface ClientSliceResult {
  ok: boolean;
  /** Projection reads use typed terminals; stale/unavailable are normal races. */
  status?: ResultReadStatus;
  /** Address echoed by the Worker-side payload. */
  receipt?: SliceResultReceipt;
  objects: number;
  layers: number;
  toolpath: ClientToolpath;
  metadata: PreviewMetadata;
  error?: string;
}

export interface ExportGcodeRequest {
  receipt: SliceResultReceipt;
  /** Empty delegates the input basename to Orca's printable object logic. */
  filenameBase: string;
}
export type ExportGcodeResult =
  | { ok: true; fileName: string; bytes: Uint8Array }
  | { ok: false; status: Exclude<ResultReadStatus, 'ok'>; error: string };

/** Immutable requirements of a completed slice, before device material binding. */
export interface PrintManifest {
  plateId: string;
  printerModel: string;
  printerModelId: string;
  materials: Array<{
    key: string;
    /** Original zero-based slice filament index, including gaps in the used set. */
    index: number;
    type: string;
    color: string;
    presetId: string;
    presetName: string;
    brand: string;
    toolIndex: number;
    nozzleDiameter: number;
    nozzleFlowType: string;
    nozzleTemperature: number | null;
    initialLayerNozzleTemperature: number | null;
    chamberTemperature: number;
    softeningTemperature: number;
    requiredNozzleHardness: number;
    usedGrams: number;
    usedMeters: number;
  }>;
  nozzleDiameters: number[];
  nozzleFlowTypes: string[];
  /** Native one-based tool assignments, indexed by original filament index. */
  filamentMap: number[];
  requiresDynamicMapping: boolean;
  bedType: string;
  durationSeconds: number;
  layerCount: number;
  weightGrams: number;
  timelapseWarningCode: number;
  toolpathOutside: boolean;
  warnings: Array<{ message: string; code: string }>;
}
export type PrintManifestResult =
  | { ok: true; receipt: SliceResultReceipt; manifest: PrintManifest }
  | { ok: false; status: Exclude<ResultReadStatus, 'ok'>; error: string };
export interface ExportPrintRequest extends ExportGcodeRequest {
  materialCatalogIds?: readonly { materialKey: string; catalogId: string }[];
}
export type ExportPrintResult =
  | { ok: true; receipt: SliceResultReceipt; manifest: PrintManifest; fileName: string;
      bytes: Uint8Array; configBytes: Uint8Array; plateIndex: number; gcodePath: string }
  | { ok: false; status: Exclude<ResultReadStatus, 'ok'>; error: string };

/** Fresh ordinary plate images, with WebGL bottom-up RGBA rows. */
export interface RgbaThumbnail {
  /** Positive integer dimensions, within the native PNG encoder's limits. */
  width: number;
  height: number;
  /** Worker transports may take ownership and detach this buffer. */
  rgba: Uint8Array;
}
export interface ProjectPlateThumbnail extends RgbaThumbnail {
  plateId: string;
}
export interface ExportProjectRequest {
  expectedRevision: number;
  /** Exactly one image for every authoritative plate, including empty plates. */
  thumbnails: ProjectPlateThumbnail[];
}

export interface ExportProjectResult {
  ok: boolean;
  /** Native temporary path, for diagnostics only; never a host path. */
  path: string;
  bytes: Uint8Array;
  objects?: number;
  plateCount?: number;
  error?: string;
}

export interface CancelResult {
  ok: boolean;
  error?: string;
}

/** The bridge's boost::log file sink output (/tmp/orca.log in the session filesystem). */
export interface ReadLogResult {
  ok: boolean;
  path: string;
  /** File bytes; empty when no log file exists yet (error set then). */
  bytes: Uint8Array;
  error?: string;
}

/**
 * Provenance for the colour currently shown for a material slot. This is
 * native effective-equivalence provenance: an explicit colour equal to the
 * selected preset is reported as preset because the read-only bridge cannot
 * recover edit history.
 */
export type FilamentColourProvenance = 'preset' | 'user';

/** Exact per-slot project array entries. Null means the native entry is absent. */
export interface FilamentNativeColour {
  readonly representative: string | null;
  readonly multiColour: string | null;
  readonly type: string | null;
}

/** Native display interpretation, separate from the unmodified project values. */
export interface FilamentColourDisplay {
  readonly mode: 'solid' | 'multicolor' | 'gradient';
  readonly colors: readonly string[];
}

export interface MixedFilamentPoint {
  x: number;
  y: number;
  in: number | null;
  out: number | null;
}

/** Lossless Orca project fields, including imported curves and missing components. */
export interface StoredMixedFilament {
  filament_mixed_components: string;
  filament_mixed_sublayer_ratios: string;
  filament_mixed_gradient_range: string;
  filament_mixed_gradient_curve: string;
  filament_mixed_gradient: boolean;
  filament_mixed_gradient_per_part: boolean;
}

export interface MixedFilamentRecipe {
  components: number[];
  ratios: number[];
  gradient: boolean;
  reverse: boolean;
  perPart: boolean;
  points: MixedFilamentPoint[];
}

export interface MixedFilamentPreview {
  samples: number[];
  colour: string;
  ramp: string[];
}

export interface MixedFilamentTrianglePalette {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
}

export interface MixedFilamentRecommendation {
  components: number[];
  ratios: number[];
  colour: string;
}

export interface ColorDecomposeQuery {
  source: number;
  material: string;
  method: 'project' | 'CMYW' | 'RYBW';
}
export interface ColorDecomposeProposal {
  target: string;
  matched: string;
  error: string;
  recipe: MixedFilamentRecipe;
  additions: { name: string; colour: string; preset: string }[];
}

export type MixedFilamentRequest = FilamentCommandRequest & (
  { recipe: MixedFilamentRecipe; slot?: number } | { operation: 'delete-all' } | { decompose: ColorDecomposeQuery }
);

/** One ordered, one-based material slot owned by the native session. */
export interface FilamentSessionSlot {
  /** Opaque runtime identity restored with native history, never persisted to 3MF. */
  readonly logicalId: string;
  readonly slot: number;
  readonly materialType: string;
  readonly mix: (MixedFilamentRecipe & { error: string; ramp: string[]; storage: StoredMixedFilament }) | null;
  readonly preset: { readonly isUser: boolean; readonly isProjectEmbedded: boolean; readonly id: string; readonly name: string; readonly label: string; readonly vendor: string };
  readonly colour: {
    readonly effective: string;
    readonly provenance: FilamentColourProvenance;
    readonly native: FilamentNativeColour;
    readonly display: FilamentColourDisplay;
  };
}

export interface FilamentNativeMapping {
  readonly filament: readonly number[];
  readonly volume: readonly number[];
  readonly nozzle: readonly number[];
  readonly filament2: readonly number[];
  readonly physicalExtruder: readonly number[];
}

export interface FilamentFlushingState {
  readonly matrix: readonly number[];
  readonly vector: readonly number[];
  readonly matrixDimension: number;
  /** Number of native nozzle planes stored in matrix (matrix is not truncated). */
  readonly planeCount: number;
  readonly source: 'native' | 'default';
}

export interface FilamentSessionCapabilities {
  readonly minSlots: number;
  readonly maxSlots: number;
  readonly nozzleCount: number;
  /** Native SEMM/Bambu flexible-slot capability, not inferred from counts. */
  readonly flexible: boolean;
  readonly canAdd: boolean;
  readonly canDelete: boolean;
  readonly canMerge: boolean;
}

export type FilamentAssignmentTarget = 'object' | 'model-part' | 'parameter-modifier';

export type FilamentRoutingTarget = 'project' | 'object' | 'model-part';

export interface FilamentRoutingProjection {
  readonly target: FilamentRoutingTarget;
  readonly id: number;
  readonly objectId: number;
  readonly selector: 'support-base' | 'support-interface' | 'outer-wall' | 'inner-wall' |
    'sparse-infill' | 'internal-solid-infill' | 'top-surface' | 'bottom-surface';
  /** Zero means native Default; positive values are one-based slot IDs. */
  readonly explicitSlot: number;
  /** Zero for project Default or support's active tool; otherwise the effective slot. */
  readonly effectiveSlot: number;
  /** A feature route has no local entry. Support uses zero to inherit. */
  readonly inherited: boolean;
  /** A local feature route explicitly selects Default, or support uses the active tool. */
  readonly defaulted: boolean;
}

export interface FilamentAssignmentProjection {
  readonly target: FilamentAssignmentTarget;
  readonly id: number;
  readonly objectId: number;
  readonly explicitSlot: number;
  readonly effectiveSlot: number;
  readonly inherited: boolean;
}

export interface FilamentAssignmentProjectionSet {
  readonly objects: readonly FilamentAssignmentProjection[];
  readonly parts: readonly FilamentAssignmentProjection[];
  readonly modifiers: readonly FilamentAssignmentProjection[];
}

export interface FilamentSessionRevisions {
  readonly session: number;
  readonly project: number;
  readonly result: number;
  readonly plates: Readonly<Record<string, number>>;
}

export interface FilamentSessionStatus {
  readonly state: 'ready';
  readonly error: null;
}

/** Versioned, read-only authoritative projection of the native filament session. */
export interface FilamentSessionSnapshot {
  readonly ok: true;
  readonly version: 1;
  readonly slots: readonly FilamentSessionSlot[];
  readonly mappings: FilamentNativeMapping;
  readonly flushing: FilamentFlushingState;
  readonly capabilities: FilamentSessionCapabilities;
  readonly routing?: readonly FilamentRoutingProjection[];
  readonly assignments: FilamentAssignmentProjectionSet;
  readonly revisions: FilamentSessionRevisions;
  readonly status: FilamentSessionStatus;
}

/** Slot/configuration receipt with unchanged model routing and assignments omitted. */
export type FilamentSessionOrdinaryEdit = Omit<FilamentSessionSnapshot, 'routing' | 'assignments'>;

export interface FilamentSessionSnapshotError {
  readonly ok?: false;
  readonly error: string;
  readonly errorCode?: string;
  readonly status?: { readonly state: 'error'; readonly error: string };
}

export type FilamentSessionSnapshotResult = FilamentSessionSnapshot | FilamentSessionSnapshotError;

export interface FilamentMutationSummary {
  readonly kind: 'select-preset' | 'set-colour' | 'add' | 'save-mix' | 'delete-mixes' | 'delete' | 'merge' | 'assign' | 'routing' | 'flushing' | 'synchronize';
  readonly slot?: number;
  readonly source?: number;
  readonly destination?: number | null;
  readonly preset?: string;
  readonly colour?: FilamentSlotColourValue;
  readonly slotCount?: number;
  readonly historyEntryDelta: 0 | 1;
  readonly revisionBefore: number;
  readonly revisionAfter: number;
  readonly dirty: boolean;
  readonly allPlateResultsInvalidated: boolean;
  /** Authoritative per-plate result invalidation scope for this receipt. */
  readonly affectedPlateIds: readonly string[];
  readonly acceptedTargets?: readonly { readonly kind: FilamentAssignmentTarget | FilamentRoutingTarget; readonly id: number; readonly objectId: number }[];
  readonly selector?: string;
}

export interface FilamentMutationResult {
  readonly snapshot: FilamentSessionSnapshot;
  readonly mutation: FilamentMutationSummary;
  /** Native history status captured after the same successful commit. */
  readonly historyStatus: import('./history').HistoryStatus;
}

export type AutoFlushPolicy = 'all' | 'color change' | 'disabled';
export interface FlushingVolumesSnapshot {
  readonly ok: true;
  readonly revision: number;
  readonly dimension: number;
  readonly planes: number;
  readonly matrix: readonly number[];
  readonly defaults: readonly number[];
  readonly multipliers: readonly number[];
  readonly minimums: readonly number[];
  readonly maximum: number;
}
export type FlushingVolumesSnapshotResult = FlushingVolumesSnapshot | { readonly ok: false; readonly error: string };
export interface FlushingVolumesRequest extends FilamentCommandRequest {
  readonly matrix: readonly number[];
  readonly multipliers: readonly number[];
}

export interface FilamentCommandRequest {
  readonly revision: number;
  readonly version: 1;
}

export interface FilamentSlotPresetRequest extends FilamentCommandRequest {
  readonly slot: number;
  readonly preset: string;
  readonly deviceSource?: { readonly identity: PrinterSynchronizationRequest['identity']; readonly material: MaterialImportSource };
}

export type FilamentSlotColourValue =
  | { readonly kind: 'solid'; readonly color: string }
  | { readonly kind: 'linear-gradient' | 'parallel'; readonly colors: readonly string[] };

export interface FilamentSlotColourRequest extends FilamentCommandRequest {
  readonly slot: number;
  readonly colour: FilamentSlotColourValue;
}

export interface FilamentSlotDeleteRequest extends FilamentCommandRequest {
  readonly slot: number;
}

export interface FilamentSlotMergeRequest extends FilamentCommandRequest {
  readonly source: number;
  readonly destination: number;
}

export interface RememberedFilamentRackRequest extends FilamentCommandRequest {
  readonly slots: readonly RememberedFilamentSlot[];
}

export interface RememberedFilamentSlot {
  readonly mix?: StoredMixedFilament;
  readonly preset: string;
  readonly colour: string;
  readonly native: { readonly representative: string | null; readonly multiColour: string | null; readonly type: string | null };
}

/** Durable rack preference supplied to an explicit Printer selection. */
export interface RememberedFilamentRackPreference {
  readonly version: 1;
  readonly slots: readonly RememberedFilamentSlot[];
}

export interface MaterialImportSource {
  readonly slotId: string;
  readonly catalogRefs: readonly { readonly namespace: string; readonly value: string }[];
  readonly materialType: string;
  readonly colour: FilamentSlotColourValue | null;
  readonly toolIndices: readonly number[];
}
export interface MaterialImportRequest extends FilamentCommandRequest {
  readonly identity: PrinterSynchronizationRequest['identity'];
  readonly sources: readonly MaterialImportSource[];
}
export interface MaterialImportPreparationRequest extends MaterialImportRequest {
  /** Null for initial matching; otherwise the complete mapping to plan unused additions. */
  readonly mapping: readonly (string | null)[] | null;
}
export type DeviceFilamentOptions = { readonly ok: true; readonly revision: number; readonly options: readonly { readonly slotId: string; readonly preset: string; readonly label: string }[] }
  | { readonly ok: false; readonly error: string; readonly errorCode: string };
export interface MaterialImportMatch {
  readonly preset: string | null;
  readonly warning: string | null;
}
export type MaterialImportPreparation = {
  readonly ok: true;
  readonly revision: number;
  /** Native all-plate occupancy and active Filament draft guard, following Orca. */
  readonly requiresReview: boolean;
  /** Native-eligible sources in request order; unidentified supplies are omitted. */
  readonly sources: readonly (MaterialImportMatch & { readonly slotId: string; readonly matches: readonly MaterialImportMatch[] })[];
  /** Ordered unused sources from the same native append planner used by Apply. */
  readonly additions: readonly string[];
  readonly projectTypes: readonly string[];
  readonly references: readonly { readonly slot: number; readonly kinds: readonly string[] }[];
} | { readonly ok: false; readonly error: string; readonly errorCode: string };
export interface MaterialImportApplication extends MaterialImportRequest {
  readonly mode: 'mapping' | 'rebuild';
  readonly colourOnly: boolean;
  readonly appendUnused: boolean;
  /** One source or null for each project slot, including unused project slots. */
  readonly mapping: readonly (string | null)[];
  /** One-based surviving destinations for removed slots; null leaves unreferenced slots without a replacement. */
  readonly replacements: readonly (number | null)[];
}

export interface PrinterSynchronizationRequest {
  readonly revision: number;
  readonly identity: { readonly manufacturer: string | null; readonly model: string | null; readonly externalRefs: readonly { namespace: string; value: string }[] };
  readonly tools: readonly { readonly diameterMm: number | null; readonly flowType: string | null; readonly flowReporting: 'supported' | 'unsupported' | 'unknown'; readonly capacity: number }[];
  readonly confirmModelChange: boolean;
  readonly rackMemory: Readonly<Record<string, RememberedFilamentRackPreference>>;
  readonly bedMemory: Readonly<Record<string, string>>;
  readonly context: import('./history').HistoryContext;
}

export interface PrinterTransitionMutationReceipt {
  readonly kind: 'select-printer-with-remembered-rack' | 'set-toolhead-diameter' | 'set-project-flow' | 'synchronize-printer';
  readonly historyEntryDelta: 1;
  readonly revisionBefore: number;
  readonly revisionAfter: number;
  readonly dirty: boolean;
  readonly allPlateResultsInvalidated: true;
  readonly affectedPlateIds: readonly string[];
}

/** One committed native Printer configuration or project-flow transition. */
export interface PrinterTransitionSuccess {
  readonly ok: true;
  readonly profileSnapshot: ProfileSnapshot;
  readonly filamentSession: FilamentSessionSnapshot;
  readonly plateSession: PlateSessionMutation;
  readonly historyStatus: import('./history').HistoryStatus;
  readonly nativeScopedConfig: NativeScopedConfigFullTransport;
  readonly mutation: PrinterTransitionMutationReceipt;
}

export interface PrinterTransitionError {
  readonly ok: false;
  readonly error: string;
  readonly errorCode?: string;
  readonly revision?: number;
}

export type PrinterTransitionResult = PrinterTransitionSuccess | PrinterTransitionError;

export interface FilamentAssignmentTargetRequest {
  readonly kind: 'object' | 'instance' | 'instance-as-object' | 'model-part' | 'parameter-modifier';
  readonly id: number;
}

export interface FilamentAssignmentRequest extends FilamentCommandRequest {
  readonly slot: number;
  readonly targets: readonly FilamentAssignmentTargetRequest[];
}

export interface FilamentRoutingTargetRequest {
  readonly kind: FilamentRoutingTarget;
  readonly id?: number;
}

export type FilamentRoutingSelector = FilamentRoutingProjection['selector'];

export interface FilamentRoutingRequest extends FilamentCommandRequest {
  readonly selector: FilamentRoutingSelector;
  /** Object/part feature routing uses null to inherit. Zero selects native Default. */
  readonly slot: number | null;
  readonly targets: readonly FilamentRoutingTargetRequest[];
}

export type FilamentMutationResultOrError = AtomicCommandResult<FilamentMutationResult>;

/** Reusable versioned envelope reserved for Step 2 atomic commands. */
export interface AtomicCommandSuccessEnvelope<T> {
  readonly ok: true;
  readonly version: 1;
  readonly result: T;
}

/** Reusable versioned envelope reserved for Step 2 atomic command failures. */
export interface AtomicCommandErrorEnvelope {
  readonly ok: false;
  readonly version: 1;
  readonly error: string;
  readonly errorCode: string;
  readonly status?: { readonly state: 'error'; readonly error: string };
}

export type AtomicCommandResult<T> = AtomicCommandSuccessEnvelope<T> | AtomicCommandErrorEnvelope;

/** Bounded native timing sample used only by local performance diagnostics. */
export type NativePrimeTowerProjectionStage =
  | 'session_preparation'
  | 'bounds_scan'
  | 'effective_config_construction'
  | 'plate_local_model_construction'
  | 'used_slot_summary_hit'
  | 'used_slot_summary_delta'
  | 'used_slot_full_scan_fallback'
  | 'used_slot_scan'
  | 'printable_height_bounds_scan'
  | 'direct_wipe_tower_estimate'
  | 'print_apply_wipe_tower_data_fallback'
  | 'footprint_bands_projection_json'
  | 'final_json_serialization'
  | 'final_json_copy'
  | 'total';

export interface NativePerformanceSample {
  readonly operation: string;
  readonly stagesMs: Readonly<Record<string, number>>;
  /** Present only for the prime-tower projection sample; array index is the native plate index. */
  readonly perPlateStagesMs?: readonly Readonly<Record<string, number>>[];
}

/** Drains the bounded native diagnostic ring without retaining model data. */
export interface NativePerformanceProfile {
  readonly version: 1;
  readonly samples: readonly NativePerformanceSample[];
}

/** Worker-local execution state used to gate serial-only UI interactions. */
export interface RuntimeExecutionState {
  /** Null only before the WASM artifact has reported its threading mode. */
  readonly threaded: boolean | null;
  /** True from slice request admission until its public terminal response. */
  readonly sliceActive: boolean;
  readonly serialSliceActive: boolean;
  readonly serialTerminalEpoch: string;
}

/** Worker-local measurements available without C++ profiling instrumentation. */
export interface RuntimeMemorySnapshot {
  /** Chromium's non-standard, currently used Worker JavaScript heap. */
  readonly jsHeapUsedBytes?: number;
  /** Current capacity of the Emscripten/WASM linear-memory buffer. */
  readonly wasmLinearMemoryBytes: number;
}

/** One immediate child returned from an Emscripten filesystem directory. */
export interface FilesystemEntry {
  readonly name: string;
  readonly isDirectory: boolean;
  /** Byte size for files; directories have no displayed size. */
  readonly sizeBytes: number | null;
}

export interface SlicerClient extends LayerHeightApi, PaintingApi, MeasureApi, SetupWizardMethods, UserPresetMethods, NozzleMappingMethods {
  getBuildInfo(): Promise<BuildInfo>;
  /** Initialize after the host has installed profile packages into MEMFS. */
  init(activation: ProfileActivation | null): Promise<InitResult>;
  /** Read the complete native filament session; no renderer-side fallback is allowed. */
  getFilamentSessionSnapshot(): Promise<FilamentSessionSnapshotResult>;
  getFlushingVolumes(request: FilamentCommandRequest): Promise<FlushingVolumesSnapshotResult>;
  setFlushingVolumes(request: FlushingVolumesRequest): Promise<FilamentMutationResultOrError>;
  setAutoFlushPolicy(policy: AutoFlushPolicy): Promise<{ ok: boolean; error?: string }>;
  /** Open/read native source+effective values and metadata for one canonical preset identity. */
  getPresetDraft(kind: PresetDraftKind, canonicalName: string): Promise<PresetDraftSnapshotResult>;
  /** Apply one history-backed draft operation; category reset carries explicit per-field bindings. */
  mutatePresetDraft(request: PresetDraftMutationRequest, context: import('./history').HistoryContext): Promise<PresetDraftMutationResult>;
  selectFilamentSlotPreset(request: FilamentSlotPresetRequest): Promise<FilamentMutationResultOrError>;
  setFilamentSlotColour(request: FilamentSlotColourRequest): Promise<FilamentMutationResultOrError>;
  editMixedFilament(request: MixedFilamentRequest): Promise<FilamentMutationResultOrError>;
  previewMixedFilament(request: MixedFilamentRecipe, componentColours?: readonly string[]): Promise<MixedFilamentPreview | { error: string }>;
  getMixTrianglePalette(colours: readonly [string, string, string]): Promise<MixedFilamentTrianglePalette>;
  previewColorDecomposition(query: ColorDecomposeQuery): Promise<ColorDecomposeProposal | { error: string }>;
  getMixRecommendations(size: 2 | 3): Promise<MixedFilamentRecommendation[]>;
  addFilamentSlot(request: FilamentCommandRequest): Promise<FilamentMutationResultOrError>;
  deleteFilamentSlot(request: FilamentSlotDeleteRequest): Promise<FilamentMutationResultOrError>;
  mergeFilamentSlots(request: FilamentSlotMergeRequest): Promise<FilamentMutationResultOrError>;
  applyRememberedFilamentRack(request: RememberedFilamentRackRequest): Promise<FilamentSessionSnapshotResult>;
  assignFilament(request: FilamentAssignmentRequest): Promise<FilamentMutationResultOrError>;
  setFilamentRouting(request: FilamentRoutingRequest): Promise<FilamentMutationResultOrError>;
  /** Begin/commit/abort are serialized by the Worker; transaction IDs are opaque. */
  beginHistory(label: import('./history').HistoryLabel, category: import('./history').HistoryCategory,
               beforeContext: import('./history').HistoryContext,
               options?: import('./history').HistoryTransactionOptions): Promise<import('./history').HistoryTransactionId>;
  commitHistory(transactionId: import('./history').HistoryTransactionId,
                afterContext: import('./history').HistoryContext): Promise<import('./history').HistoryCommitResult>;
  abortHistory(transactionId: import('./history').HistoryTransactionId): Promise<import('./history').RestoreResult>;
  undoHistory(): Promise<import('./history').RestoreResult>;
  redoHistory(): Promise<import('./history').RestoreResult>;
  jumpHistory(entryId: import('./history').HistoryEntryId, direction: import('./history').HistoryJumpDirection): Promise<import('./history').RestoreResult>;
  openHistorySession(): Promise<import('./history').HistorySessionOpenResult>;
  closeHistorySession(sessionId: import('./history').HistoryEditingSessionId, label?: string): Promise<import('./history').HistoryStatus>;
  getHistoryStatus(): Promise<import('./history').HistoryStatus>;
  /** Advance the saved checkpoint without clearing retained history. */
  markHistorySaved(context?: import('./history').HistoryContext): Promise<import('./history').HistoryStatus>;
  /** Clear the prior project session and establish a clean baseline. */
  resetHistory(context: import('./history').HistoryContext): Promise<import('./history').HistoryStatus>;
  /** Compact Worker/client timing counters for smoke and E2E diagnostics. */
  getHistoryDiagnostics(): import('./history').HistoryTransportDiagnostics;
  /** Read the already-known Worker execution state without another RPC. */
  getRuntimeExecutionState(): RuntimeExecutionState;
  /** Read current Worker JS heap and WASM linear-memory capacity. */
  getRuntimeMemory(): Promise<RuntimeMemorySnapshot>;
  /** Diagnostic-only native timing samples. Present in real WASM builds. */
  takeNativePerformanceProfile?(): Promise<NativePerformanceProfile>;
  /** Existing native history archive/reuse counters for acceptance diagnostics. */
  getNativeHistoryDiagnostics?(): Promise<Record<string, unknown>>;
  /** Reserve this Worker through mesh editing, history/scene publication.
   * Foreign requests fail before postMessage; use only the scoped client. */
  runExclusiveMeshOperation<T>(operation: (owner: SlicerClient) => Promise<T>): Promise<T>;
  runProjectHistoryTransaction<T>(
    label: import('./history').HistoryLabel,
    category: import('./history').HistoryCategory,
    beforeContext: import('./history').HistoryContext,
    mutation: import('./history').HistoryMutation<T>,
    afterContext: import('./history').HistoryContext | (() => import('./history').HistoryContext | Promise<import('./history').HistoryContext>),
  ): Promise<{ result: T } & import('./history').HistoryCommitResult>;
  /** Read the authoritative headless plate session snapshot. */
  getPlateSessionSnapshot(): Promise<PlateSessionSnapshotResult>;
  /** Read the native estimated Prepare Prime Tower for every plate. */
  getPrimeTowerProjection(): Promise<PrimeTowerProjectionResult>;
  /** Move one plate-local Prime Tower position through one atomic history command. */
  movePrimeTower(request: PrimeTowerMoveRequest): Promise<PrimeTowerMoveResultOrError>;
  /** Reset to one fresh default Plate 1 and return its new runtime identity. */
  resetPlateSession(): Promise<PlateSessionSnapshotResult>;
  /** Select an existing plate by its opaque runtime identity. */
  selectPlate(plateId: string): Promise<PlateSelectionResult>;
  addPlate(): Promise<PlateSessionMutationResult>;
  reorderPlates(plateIds: string[]): Promise<PlateSessionMutationResult>;
  deletePlate(plateId: string): Promise<PlateSessionMutationResult>;
  recomputePlateMembership(): Promise<ModelPlateSessionMutation | PlateSessionSnapshotError>;
  /** Advance every existing plate for a committed shared configuration edit. */
  markSharedConfigurationMutation(): Promise<PlateSessionMutationResult>;
  /** Read a disposable projection of native project/object/part/plate config. */
  getNativeScopedConfig(): Promise<NativeScopedConfigResultOrError>;
  getPrintConfigEditor(): Promise<ConfigEditorSnapshotResult>;
  getScopedConfigEditor(request: ScopedConfigEditorRequest): Promise<ScopedConfigEditorSnapshotResult>;
  /** Set one native scoped value and return the affected plate projection. */
  setNativeScopedConfig(target: NativeScopedConfigTarget, optionKey: string, value: string): Promise<NativeScopedConfigResultOrError>;
  /** Apply one atomic set/reset operation to one or more native targets. */
  mutateNativeScopedConfig(request: NativeScopedConfigMutationRequest): Promise<NativeScopedConfigResultOrError>;
  /** Refresh the native scoped configuration projection after a preset transition. */
  revalidateNativeScopedConfig(): Promise<NativeScopedConfigResultOrError>;
  /** Read the engine-resolved, atomic picker state for initial loading. */
  getProfileSnapshot(): Promise<ProfileSnapshotResult>;
  getOptionMetadata(): Promise<OptionMetadata>;
  /** Add a model file to the current scene without replacing existing objects. */
  addModel(bytes: Uint8Array, ext: string, displayName?: string): Promise<LoadModelResult>;
  /** Close the current project/session and construct one fresh empty session. */
  closeProject(): Promise<ProjectCloseResult>;
  /** Load a BBS 3MF as a project (replace) or geometry-only append. */
  loadProject(bytes: Uint8Array, mode?: ProjectLoadMode, displayName?: string, onProgress?: ProjectProgressCallback, onProjectClosed?: ProjectClosedCallback): Promise<ProjectLoadResult>;
  /** Explicit geometry-only alias used by Add Model/project fallback callers. */
  importProjectGeometry(bytes: Uint8Array, displayName?: string, onProgress?: ProjectProgressCallback): Promise<ProjectLoadResult>;
  /** Add an OrcaSlicer primitive to the current scene, exactly like its
   *  Add Cube: the bridge mirrors ObjectList::load_shape_object →
   *  create_mesh → load_mesh_object, building the mesh in the engine
   *  (its_make_cube) and naming the object and its part after the primitive
   *  — no staging file involved. `name` defaults to `type`. */
  addShape(type: string, name?: string): Promise<LoadModelResult>;
  addVolume(request: AddVolumeRequest, bytes?: Uint8Array): Promise<AddVolumeResult>;
  /** Reset the complete scene in the WASM model and invalidate its Print. */
  clearModel(): Promise<ClearModelResult>;
  setInstanceOffset(objIdx: number, instIdx: number, x: number, y: number, z: number): Promise<{ ok: boolean; error?: string }>;
  setModelTransform(
    objIdx: number, volumeIdx: number, instIdx: number,
    instanceTransform: ModelTransform, volumeTransform: ModelTransform,
  ): Promise<{ ok: boolean; error?: string }>;
  /** Apply every transform from one gesture atomically inside its history transaction. */
  setModelTransforms(
    transactionId: import('./history').HistoryTransactionId,
    transforms: readonly ModelTransformMutation[],
    operation: ModelTransformOperation,
  ): Promise<ModelMutationResult>;
  getModelMesh(): Promise<ModelMeshResult>;
  /** Materialize only objects touched by a native history SceneDelta. */
  getModelScenePatch(objectIds: readonly number[], knownGeometryKeys: readonly string[],
                     knownPaintGeometryKeys?: readonly string[]): Promise<ModelScenePatchResult>;
  /** Read the complete object/part/instance tree with stable IDs. */
  editHeightRanges(command: HeightRangeCommand): Promise<HeightRangeEditResult>;
  getModelStructure(): Promise<ModelStructureResult>;
  /** Delete whole objects by their stable ObjectIDs. */
  deleteObjects(objectIds: number[]): Promise<DeleteObjectsResult>;
  /** Delete specific parts (volumes) by their stable ObjectIDs. */
  deleteVolumes(volumeIds: number[]): Promise<DeleteVolumesResult>;
  /** Clone whole objects; returns the new stable ObjectIDs. */
  cloneObjects(objectIds: number[]): Promise<CloneObjectsResult>;
  /** Move an object to a destination index (0-based; index == count appends last); returns current structure. */
  reorderObjects(fromObjectId: number, toIndex: number): Promise<ReorderStructureResult>;
  /** Move a part to a destination index within its object (0-based; index == count appends last); returns current structure. */
  reorderVolumes(objectId: number, fromVolumeId: number, toIndex: number): Promise<ReorderStructureResult>;
  /** Split a volume into its disconnected parts; returns the generated volume IDs. */
  splitVolumeToParts(volumeId: number, maxExtruders?: number, remapPaint?: boolean): Promise<SplitVolumeResult>;
  /** Inspect split outputs without modifying the live model; revision guards the later choice. */
  previewSplitObject(objectId: number): Promise<SplitObjectPreview>;
  /** Split an object into one object per connected shell at the previewed revision. */
  splitObjectToObjects(objectId: number, options: SplitObjectOptions): Promise<SplitObjectResult>;
  /** Assemble objects into one multipart object; returns the new object's stable ID. */
  mergeObjectsToMultipart(targets: AssemblyTarget[], name: string): Promise<MergeObjectsResult>;
  releaseCutPieces(): Promise<void>;
  getCutPieces(request: CutSectionRequest): Promise<CutPiecesResult>;
  getCutSection(request: CutSectionRequest): Promise<CutSectionResult>;
  applyCut(request: CutRequest): Promise<CutResult>;
  prepareModelRepair(objectId: number, volumeId: number, keepPainting: boolean): Promise<PrepareModelRepairResult>;
  applyModelRepairs(volumeIds: number[]): Promise<ReorderStructureResult>;
  meshBoolean(request: MeshBooleanRequest): Promise<MeshBooleanResult>;
  /** Separate selected instances into their own objects; returns the new object IDs. */
  separateInstances(objectId: number, instanceIds: number[]): Promise<SeparateInstancesResult>;
  /** Add a new default instance to an object; returns the new instance ID. */
  addInstance(objectId: number): Promise<AddInstanceResult>;
  /** Remove a specific instance from an object by stable ID. */
  removeInstance(objectId: number, instanceId: number): Promise<RemoveInstanceResult>;
  /** Rename an object by its stable ObjectID. */
  invalidateCutInfo(objectId: number): Promise<MutationResult>;
  renameObject(objectId: number, name: string): Promise<MutationResult>;
  /** Rename a specific part (volume) by its stable ObjectID. */
  renameVolume(volumeId: number, name: string): Promise<MutationResult>;
  /** Change a part's type among the spec's VolumeType strings. */
  setVolumeType(volumeId: number, type: VolumeType): Promise<ModelMutationResult>;
  /** Toggle the object-level printable gate and every one of its instances. */
  setObjectPrintable(objectId: number, printable: boolean): Promise<ModelMutationResult>;
  /** Set Auto Drop on the selected objects; enabling also places them on the bed. */
  setObjectsAutoDrop(objectIds: number[], enabled: boolean): Promise<ModelMutationResult>;
  /** Toggle a single instance's printable state by its stable ObjectID. */
  setInstancePrintable(instanceId: number, printable: boolean): Promise<ModelMutationResult>;
  /** Select a printer or process profile and return the final atomic
   * compatibility state. Filament selection is owned by the multi-filament
   * session/rack commands. */
  selectProfile(kind: 'printer' | 'print', name: string): Promise<ProfileSnapshotResult>;
  /** Atomically select one Printer, restore its remembered rack, publish one
   * committed Worker snapshot, history entry and all-plate invalidation. */
  selectPrinterWithRememberedRack(
    printer: string, rememberedRack: RememberedFilamentRackPreference | null,
    rememberedBedType: string | null,
    context: import('./history').HistoryContext,
  ): Promise<PrinterTransitionResult>;
  /** Read installed material choices without changing project or preset visibility. */
  getDeviceFilamentOptions(request: MaterialImportRequest): Promise<DeviceFilamentOptions>;
  matchFilamentPresets(materials: readonly import('./deviceMaterials').FilamentPresetMatchInput[]): Promise<readonly (string | null)[]>;
  getDeviceMaterialCatalogue(request: import('./deviceMaterials').DeviceMaterialCatalogueRequest): Promise<import('./deviceMaterials').DeviceMaterialCatalogue>;
  prepareMaterialImport(request: MaterialImportPreparationRequest): Promise<MaterialImportPreparation>;
  applyMaterialImport(request: MaterialImportApplication): Promise<FilamentMutationResultOrError>;
  /** Match the complete ordered nozzle vector, or edit only this toolhead's
   * Printer draft. Commits exactly one history entry with an atomic receipt. */
  synchronizePrinter(request: PrinterSynchronizationRequest): Promise<PrinterTransitionResult>;
  /** Read-only, exact model/vendor match using the same native predicate as Printer sync. */
  getPrinterDeviceMatch(identity: PrinterSynchronizationRequest['identity']): Promise<{ ok: true; printer: string; matches: boolean } | { ok: false; error: string }>;
  setToolheadDiameter(index: number, diameter: number, expectedRevision: number, context: import('./history').HistoryContext): Promise<PrinterTransitionResult>;
  /** Configure host-owned base-Printer flow memory. Fresh-project seeding is
   * explicit and runs before the host establishes its new clean baseline. */
  configureProjectFlowMemory(memory: Record<string, number[]>, initializeNewProject: boolean): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Native Sidebar flow choice, independent of Printer editor browsing. */
  setProjectFlow(index: number, flow: number, expectedRevision: number, context: import('./history').HistoryContext): Promise<PrinterTransitionResult>;
  arrange(request: ArrangementRequest, onProgress?: (percent: number, text: string) => void): Promise<ArrangementResult>;
  cancelArrangement(): Promise<{ ok: true } | { ok: false; error: string }>;
  slice(config: Record<string, string>, onProgress?: (percent: number, text: string) => void): Promise<SliceResultStatus>;
  /** Slice only the captured current plate; stale/non-current targets reject. */
  slicePlate(target: PlateOperationTarget, config: Record<string, string>, onProgress?: (percent: number, text: string) => void,
    onDiagnostics?: (event: SliceDiagnosticEvent) => void, thumbnail?: RgbaThumbnail): Promise<SliceResultStatus>;
  /** Materialize a renderer projection for exactly one retained native result. */
  getSliceResult(receipt: SliceResultReceipt): Promise<ClientSliceResult>;
  /** Read a bounded UTF-8 chunk from the current completed slice result. */
  readTextChunk(request: PreviewTextChunkRequest): Promise<PreviewTextChunk>;
  /** Read a bounded, seekable source-text page from the current result. */
  readTextLines(request: PreviewTextLinesRequest): Promise<PreviewTextLines>;
  /** Export only the captured current plate's completed result. */
  exportGcodePlate(request: ExportGcodeRequest): Promise<ExportGcodeResult>;
  describePrintPlate(receipt: SliceResultReceipt): Promise<PrintManifestResult>;
  exportPrintPlate(request: ExportPrintRequest): Promise<ExportPrintResult>;
  /** Export the complete active plate session as a native-compatible BBS 3MF archive. */
  exportProject(request?: ExportProjectRequest): Promise<ExportProjectResult>;
  cancel(): Promise<CancelResult>;
  /** Read the C++ boost::log file sink output from MEMFS. */
  readLog(): Promise<ReadLogResult>;
  /** List immediate children of an absolute MEMFS directory in stable name order. */
  listFilesystemDirectory(path: string): Promise<FilesystemEntry[]>;
  /** Read an absolute regular MEMFS file into an owned byte buffer. */
  readFilesystemFile(path: string): Promise<Uint8Array>;
}

export interface ArrangementRequest {
  scope: 'all' | 'current';
  distance: number;
  rotate: boolean;
  alignY: boolean;
  multipleMaterials: boolean;
  avoidCalibration: boolean;
  context: import('./history').HistoryContext;
}
export type ArrangementParkingReason = 'non-printable' | 'degenerate' | 'too-tall' | 'unfit' | 'plate-limit' | 'current-plate-overflow';
/** Every changed arrangement publishes the full affected-plate and configuration receipt. */
export type ArrangementPlateSessionMutation = PlateSessionMutation & Required<PlateMutationImpact> & {
  nativeScopedConfig: NativeScopedConfigTransport;
};
export type ArrangementResult = { ok: false; error: string } | {
  ok: true;
  placed: number;
  unplaced: { instanceId: number; reason: ArrangementParkingReason }[];
  plateLimitReached: boolean;
} & (
  | { cancelled: false; changed: true; plateSession: ArrangementPlateSessionMutation }
  | { cancelled: boolean; changed: false }
);
