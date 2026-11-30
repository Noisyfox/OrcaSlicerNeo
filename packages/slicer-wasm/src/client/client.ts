import { isLayerHeightProfile, layerHeightRequest, layerHeightFrame } from './layerHeight';
import { normalizeDeviceMaterialCatalogue } from './deviceMaterials';
import { linkProfileVendors } from './profileFilesystem';
import type { FilamentOverrideContext } from './types';
import { installUserPresets, validateUserPresetPath } from './userPresets';
import type { UserPresetStorage, UserPresetKind, UserPresetRequest, UserPresetMutation } from './userPresets';
import type { ProfileActivation, SetupWizardCatalogueResult, SetupWizardCloseResult, ProfileActivationPreparationResult, ProfileActivationPreparationRequest, ProfileActivationApplicationResult } from './setupWizard';
import { createPaintingApi } from './paintingClient';
import { createMeasureApi } from './measureClient';
import { decodeModelGeometry } from './modelGeometry';
import type { DeviceMaterialContext, NozzleMappingMutationResult, NozzleMappingRequest } from './nozzleMapping';
import { decodeNozzleMapping } from './nozzleMapping';
// packages/slicer-wasm/src/client/client.ts
// ----------------------------------------------------------------
// The typed promise-based bridge client — the ONLY JS that talks to
// the WASM module (design §Bridge API). Synchronous bridge calls run
// inside the worker; every function returns a promise so the API is
// uniform when wrapped by worker messaging (Task 3).
// ----------------------------------------------------------------
import type {
  OrcaModule, OrcaModuleFactory, SlicerClient,
  ArrangementResult, ArrangementParkingReason,
  InitResult, ProfileSnapshot, ProfileSnapshotResult, ProfileSnapshotError, ProfileOrdinaryEdit,
  FilamentSessionOrdinaryEdit, FilamentSessionSnapshotError,
  PlateSessionPlate, PlateSessionSnapshot, PlateSessionSnapshotResult, PlateSessionMutation, PlateSessionMutationResult, PlateSelectionResult,
  PrimeTowerBuildArea, PrimeTowerFootprint, PrimeTowerBand, PrimeTowerPlateProjection,
  PrimeTowerProjection, PrimeTowerProjectionResult, PrimeTowerMoveRequest,
  PrimeTowerMoveResultOrError,
  NativeScopedConfigTarget, NativeScopedConfigTargetIdentity, NativeScopedConfigResultOrError,
  NativeScopedConfigMutationRequest,
  ScopedConfigEditorRequest, ScopedConfigEditorSnapshotResult, ScopedConfigEditorTargetValues, ScopedConfigInheritedScope,
  ConfigEditorSnapshot,
  NativeScopedConfigTransport, NativeScopedConfigFullTransport, NativeScopedConfigTargetReplacement,
  ConfigurationStatus,
  HeightRangeBounds, HeightRangeCommand, HeightRangeEditResult,
  ModelMutationResult, ModelPlateSessionMutation, ClearModelResult, ProjectCloseResult, ProjectClosedCallback,
  OptionMetadata, LoadModelResult, ProjectLoadMode, ProjectLoadResult, ProjectProgressCallback,
  ModelMeshResult, ModelScenePatchResult, SliceResultStatus, SliceDiagnostic, SliceDiagnosticEvent, ClientSliceResult, PlateOperationTarget, SliceResultReceipt, ResultReadStatus,
  ExportGcodeRequest, ExportGcodeResult, PrintManifest, PrintManifestResult, ExportPrintResult, ExportPrintRequest,
  ExportProjectRequest, ExportProjectResult, RgbaThumbnail, CancelResult, ModelObjectBuffer, DeleteObjectsResult,
  DeleteVolumesResult, CloneObjectsResult, ReorderStructureResult,
  AddVolumeRequest, AddVolumeResult, ModelStructureResult, ModelObjectStructure, MutationResult, SplitVolumeResult, SplitObjectResult,
  AssemblyTarget, MergeObjectsResult, PrepareModelRepairResult, CutResult, CutSectionResult, CutPiecesResult, MeshBooleanRequest, MeshBooleanResult, SeparateInstancesResult, AddInstanceResult, RemoveInstanceResult, VolumeType,
  ClientToolpath, ToolpathFeature, ModelTransform,
  ReadLogResult, PreviewMetadata, PreviewToolpathMetrics,
  PreviewAnalysis, PreviewMetricKey,
  PreviewTextChunk, PreviewTextChunkRequest,
  PreviewTextLines, PreviewTextLinesRequest,
  ColorDecomposeQuery, ColorDecomposeProposal, MixedFilamentRecipe, MixedFilamentRequest, MixedFilamentRecommendation,
  FilamentSessionSnapshotResult, FilamentSessionSnapshot, FilamentSessionSlot,
  FilamentAssignmentProjection, FilamentRoutingProjection,
  FilamentMutationResultOrError, FilamentMutationResult,
  FilamentSlotPresetRequest, FilamentSlotColourRequest, FilamentSlotColourValue, DeviceFilamentOptions,
  FilamentCommandRequest, FilamentSlotDeleteRequest, FilamentSlotMergeRequest,
  RememberedFilamentRackRequest,
  RememberedFilamentRackPreference, PrinterTransitionResult,
  FilamentAssignmentRequest, FilamentRoutingRequest,
  NativePerformanceProfile,
  PresetDraftKind, PresetDraftMutationRequest, PresetDraftMutationResult,
  PresetDraftSnapshotResult, PresetDraftValues, PresetDraftError, PresetEditorCandidate, PresetDraftEditorBinding, PresetDraftEditorEnumOption,
  PresetDraftEditorGuiType, PresetDraftEditorScalarType, PresetDraftEditorValue,
  PresetDraftEditorVector, PresetDraftVectorValue, ConfigVectorOverride, ConfigEditorSnapshotResult,
  ConfigEditorSelection, ConfigEditorChoice, ConfigEditorFieldBinding, ConfigEditorElementBinding,
} from './types';
import type {
  HistoryContext, HistoryStatus, HistoryTransactionId, HistoryEntryId, HistoryLabel, HistoryJumpDirection,
  HistoryCategory, HistoryDiagnosticLayer, HistoryTimingDiagnostic, HistoryTransactionOptions, RestoreResult,
} from './history';
import { PREVIEW_TEXT_CHUNK_MAX_BYTES, PREVIEW_TEXT_CHUNK_MAX_RESPONSE_BYTES, PREVIEW_TEXT_LINES_MAX } from './types';
import { writeBytes, callJson, readBytes } from './heap';
import { NEO_VERSION } from './version';

const REAL_PROJECT_PROFILE_BUILD = import.meta.env.VITE_REAL_PROJECT_PROFILE === '1';
const REAL_PROJECT_PROFILE_JS_SENTINEL = 'ORCA_REAL_PROJECT_PROFILE_JS_V1';

function validateRgbaThumbnail(image: RgbaThumbnail): void {
  const length = image.width * image.height * 4;
  if (!Number.isInteger(image.width) || image.width <= 0 || image.width > 0xffff ||
      !Number.isInteger(image.height) || image.height <= 0 || image.height > 0xffff ||
      length + image.height > 0x7fffffff - 57 ||
      !(image.rgba instanceof Uint8Array) || image.rgba.byteLength !== length)
    throw new RangeError('invalid RGBA thumbnail');
}

function emptyHistoryTiming(): HistoryTimingDiagnostic {
  return { count: 0, totalMs: 0, maxMs: 0, lastMs: 0 };
}

function emptyHistoryDiagnosticLayer(): HistoryDiagnosticLayer {
  return { mutation: emptyHistoryTiming(), restore: emptyHistoryTiming(),
    directRestore: emptyHistoryTiming(), fullRestore: emptyHistoryTiming() };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeSliceDiagnostics(raw: unknown): SliceDiagnostic[] {
  if (!Array.isArray(raw)) throw new Error('slice bridge returned invalid diagnostics');
  return raw.map(value => {
    if (!isRecord(value) || typeof value.key !== 'string' ||
        (value.severity !== 'warning' && value.severity !== 'error') || typeof value.message !== 'string' ||
        !Array.isArray(value.objectIds) || !value.objectIds.every(id => typeof id === 'string' && /^[1-9]\d*$/.test(id)))
      throw new Error('slice bridge returned invalid diagnostic');
    return { key: value.key, severity: value.severity, message: value.message, objectIds: value.objectIds as string[] };
  });
}

function normalizeSliceResultStatus(raw: unknown): SliceResultStatus {
  if (!isRecord(raw)) throw new Error('slice bridge returned an invalid result');
  const receipt = raw.receipt;
  let normalizedReceipt: SliceResultReceipt | undefined;
  if (receipt !== undefined) {
    if (!isRecord(receipt) || typeof receipt.plate_id !== 'string' ||
        !Number.isSafeInteger(receipt.input_stamp) || Number(receipt.input_stamp) < 0 ||
        typeof receipt.result_generation !== 'string' || !/^[1-9]\d*$/.test(receipt.result_generation) ||
        typeof receipt.slice_task_id !== 'string' || !/^\d+$/.test(receipt.slice_task_id))
      throw new Error('slice bridge returned an invalid result receipt');
    normalizedReceipt = {
      plateId: receipt.plate_id,
      inputStamp: Number(receipt.input_stamp),
      resultGeneration: receipt.result_generation,
      sliceTaskId: receipt.slice_task_id,
    };
  }
  const fields = {
    unrecognized_keys: Array.isArray(raw.unrecognized_keys)
      ? raw.unrecognized_keys.filter((key): key is string => typeof key === 'string') : [],
    ...(Array.isArray(raw.warnings)
      ? { warnings: normalizeSliceDiagnostics(raw.warnings) } : {}),
    ...(normalizedReceipt ? { receipt: normalizedReceipt } : {}),
    ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
  };
  if (raw.ok !== true) return { ...fields, ok: false };
  if (!isRecord(raw.summary)) throw new Error('slice bridge returned an invalid result summary');
  const summary = Object.fromEntries([
    ['estimatedTimeSeconds', raw.summary.estimated_time_seconds],
    ['filamentLengthMeters', raw.summary.filament_length_meters],
    ['filamentWeightGrams', raw.summary.filament_weight_grams],
    ['filamentCost', raw.summary.filament_cost],
  ].filter(([, value]) => typeof value === 'number' && Number.isFinite(value) && value >= 0));
  return { ...fields, ok: true, summary };
}

function normalizeModelTransform(raw: unknown): ModelTransform | undefined {
  if (!isRecord(raw)) return undefined;
  const tuple = (value: unknown, length: number): value is number[] =>
    Array.isArray(value) && value.length === length && value.every((item) => typeof item === 'number' && Number.isFinite(item));
  if (!tuple(raw.offset, 3) || !tuple(raw.rotation, 3) || !tuple(raw.scale, 3) || !tuple(raw.mirror, 3) ||
      (raw.matrix !== undefined && !tuple(raw.matrix, 16))) return undefined;
  return {
    offset: [...raw.offset] as [number, number, number], rotation: [...raw.rotation] as [number, number, number],
    scale: [...raw.scale] as [number, number, number], mirror: [...raw.mirror] as [number, number, number],
    ...(raw.matrix !== undefined ? { matrix: [...raw.matrix] as ModelTransform['matrix'] } : {}),
  };
}

function normalizeNativePerformanceProfile(raw: unknown): NativePerformanceProfile {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.samples))
    throw new Error('invalid native performance profile');
  if (raw.samples.length > 16) throw new Error('invalid native performance profile sample count');
  const aggregateStages = [
    'session_preparation', 'bounds_scan', 'effective_config_construction',
    'plate_local_model_construction', 'used_slot_summary_hit', 'used_slot_summary_delta',
    'used_slot_full_scan_fallback', 'used_slot_scan', 'printable_height_bounds_scan',
    'direct_wipe_tower_estimate', 'print_apply_wipe_tower_data_fallback',
    'footprint_bands_projection_json',
    'final_json_serialization', 'final_json_copy', 'total',
  ];
  const plateStages = [
    'effective_config_construction', 'plate_local_model_construction', 'used_slot_summary_hit',
    'used_slot_summary_delta', 'used_slot_full_scan_fallback', 'used_slot_scan',
    'printable_height_bounds_scan', 'direct_wipe_tower_estimate',
    'print_apply_wipe_tower_data_fallback',
    'footprint_bands_projection_json', 'total',
  ];
  const samples = raw.samples.map((sample): NativePerformanceProfile['samples'][number] => {
    if (!isRecord(sample) || typeof sample.operation !== 'string' || !isRecord(sample.stages_ms))
      throw new Error('invalid native performance sample');
    const stagesMs: Record<string, number> = {};
    for (const [stage, value] of Object.entries(sample.stages_ms)) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
        throw new Error('invalid native performance stage');
      stagesMs[stage] = value;
    }
    if (sample.operation === 'prime_tower_projection') {
      if (!sameKeys(stagesMs, aggregateStages) || !Array.isArray(sample.per_plate_stages_ms))
        throw new Error('invalid prime tower performance stages');
      const perPlateStagesMs = sample.per_plate_stages_ms.map((plate) => {
        if (!isRecord(plate)) throw new Error('invalid prime tower performance plate stages');
        const normalized: Record<string, number> = {};
        for (const [stage, value] of Object.entries(plate)) {
          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
            throw new Error('invalid prime tower performance plate stage');
          normalized[stage] = value;
        }
        if (!sameKeys(normalized, plateStages)) throw new Error('invalid prime tower performance plate stages');
        return normalized;
      });
      return { operation: sample.operation, stagesMs, perPlateStagesMs };
    }
    if (sample.per_plate_stages_ms !== undefined)
      throw new Error('invalid native performance sample');
    return { operation: sample.operation, stagesMs };
  });
  return { version: 1, samples };
}

function sameKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(record).sort();
  return actual.length === expected.length && actual.every((key, index) => key === [...expected].sort()[index]);
}

function normalizeConfigurationStatus(raw: unknown, allowReady: boolean): ConfigurationStatus | null {
  if (!isRecord(raw) || (raw.state !== 'ready' && raw.state !== 'error')) return null;
  if (raw.state === 'error') {
    return typeof raw.error === 'string' ? { state: 'error', error: raw.error } : null;
  }
  if (!allowReady || !Array.isArray(raw.corrections) || !Array.isArray(raw.warnings) || !Array.isArray(raw.errors) ||
      !raw.warnings.every((value) => typeof value === 'string') || !raw.errors.every((value) => typeof value === 'string'))
    return null;
  const corrections = raw.corrections.map((value) => {
    if (!isRecord(value) || typeof value.key !== 'string' || typeof value.requested !== 'string' || typeof value.effective !== 'string') return null;
    return { key: value.key, requested: value.requested, effective: value.effective };
  });
  if (corrections.some((value) => value === null)) return null;
  return { state: 'ready', corrections: corrections as { key: string; requested: string; effective: string }[],
    warnings: raw.warnings as string[], errors: raw.errors as string[] };
}

function normalizeNativeScopedConfigTargetIdentity(raw: unknown): NativeScopedConfigTargetIdentity | null {
  if (!isRecord(raw) || typeof raw.scope !== 'string' ||
      !['project', 'object', 'part', 'plate'].includes(raw.scope)) return null;
  const scope = raw.scope as NativeScopedConfigTargetIdentity['scope'];
  if (scope === 'project') {
    if (raw.id !== undefined) return null;
  } else if (typeof raw.id !== 'string' || raw.id.length === 0) return null;
  return { scope, ...(scope === 'project' ? {} : { id: raw.id as string }) };
}

function normalizeNativeScopedConfigTargetReplacement(raw: unknown): NativeScopedConfigTargetReplacement | null {
  if (!isRecord(raw) || typeof raw.scope !== 'string' ||
      !['project', 'object', 'part', 'plate'].includes(raw.scope) || !isRecord(raw.values)) return null;
  const scope = raw.scope as NativeScopedConfigTargetReplacement['scope'];
  if (scope === 'project') {
    if (raw.id !== undefined) return null;
  } else if (typeof raw.id !== 'string' || raw.id.length === 0) return null;
  const normalizeBucket = (value: unknown): Record<string, string> | null => {
    if (!isRecord(value)) return null;
    const entries: Record<string, string> = {};
    for (const [key, item] of Object.entries(value)) {
      if (typeof item !== 'string') return null;
      entries[key] = item;
    }
    return entries;
  };
  const values = normalizeBucket(raw.values);
  if (!values) return null;
  return {
    scope,
    ...(scope === 'project' ? {} : { id: raw.id as string }),
    values,
  };
}

function normalizeNativeScopedConfigTransport(raw: unknown): NativeScopedConfigTransport | null {
  if (!isRecord(raw) || raw.version !== 1 || !Number.isSafeInteger(raw.revision) ||
      (raw.revision as number) < 0 || (raw.kind !== 'full' && raw.kind !== 'affected') ||
      !Array.isArray(raw.removed_targets)) return null;
  const removedTargets = raw.removed_targets.map(normalizeNativeScopedConfigTargetIdentity);
  if (removedTargets.some((target) => target === null)) return null;
  if (raw.kind === 'affected') {
    if (!Array.isArray(raw.replacements)) return null;
    const replacements = raw.replacements.map(normalizeNativeScopedConfigTargetReplacement);
    if (replacements.some((target) => target === null)) return null;
    return {
      version: 1, revision: raw.revision as number, kind: 'affected',
      replacements: replacements as NativeScopedConfigTargetReplacement[],
      removedTargets: removedTargets as NativeScopedConfigTargetIdentity[],
    };
  }
  if (!isRecord(raw.snapshot) || Object.keys(raw.snapshot).length !== 4 ||
      !Object.hasOwn(raw.snapshot, 'project') || !Object.hasOwn(raw.snapshot, 'objects') ||
      !Object.hasOwn(raw.snapshot, 'parts') || !Object.hasOwn(raw.snapshot, 'plates')) return null;
  const snapshot = raw.snapshot as Record<string, unknown>;
  const normalizeBucket = (value: unknown): Record<string, string> | null => {
    if (!isRecord(value)) return null;
    const entries: Record<string, string> = {};
    for (const [key, item] of Object.entries(value)) {
      if (typeof item !== 'string') return null;
      entries[key] = item;
    }
    return entries;
  };
  const project = normalizeBucket(snapshot.project);
  const normalizeScopedBucket = (value: unknown): Record<string, Record<string, string>> | null => {
    if (!isRecord(value)) return null;
    const result: Record<string, Record<string, string>> = {};
    for (const [id, item] of Object.entries(value)) {
      const bucket = normalizeBucket(item);
      if (!bucket) return null;
      result[id] = bucket;
    }
    return result;
  };
  const objects = normalizeScopedBucket(snapshot.objects);
  const parts = normalizeScopedBucket(snapshot.parts);
  const plates = normalizeScopedBucket(snapshot.plates);
  if (!project || !objects || !parts || !plates) return null;
  return {
    version: 1, revision: raw.revision as number, kind: 'full',
    snapshot: { project, objects, parts, plates },
    removedTargets: removedTargets as NativeScopedConfigTargetIdentity[],
  };
}

function normalizeNativeScopedConfig(raw: unknown): NativeScopedConfigResultOrError {
  if (!isRecord(raw)) return { ok: false, version: 1, error: 'invalid native scoped configuration response' };
  if (raw.ok !== true) {
    if (raw.version !== 1 || raw.ok !== false || typeof raw.error !== 'string') return { ok: false, version: 1, error: 'invalid native scoped configuration error envelope' };
    const result: { ok: false; version: 1; error: string; errorCode?: string; status?: { state: 'error'; error: string } } = { ok: false, version: 1, error: raw.error };
    if (raw.error_code !== undefined) {
      if (typeof raw.error_code !== 'string') return { ok: false, version: 1, error: 'invalid native scoped configuration error code' };
      result.errorCode = raw.error_code;
    }
    if (raw.status !== undefined) {
      const status = normalizeConfigurationStatus(raw.status, false);
      if (!status || status.state !== 'error') return { ok: false, version: 1, error: 'invalid native scoped configuration error status' };
      result.status = status;
    }
    return result;
  }
  const nativeScopedConfig = normalizeNativeScopedConfigTransport(raw.native_scoped_config);
  if (!nativeScopedConfig) return { ok: false, version: 1, error: 'invalid native scoped configuration transport' };
  const result: { ok: true; nativeScopedConfig: NativeScopedConfigTransport; plateSession?: unknown; configurationStatus?: unknown; profileSnapshot?: ProfileSnapshot } = {
    ok: true, nativeScopedConfig,
  };
  if (raw.profile_snapshot !== undefined) {
    if (!isRecord(raw.profile_snapshot)) return { ok: false, version: 1, error: 'invalid scoped profile snapshot' };
    const profile = normalizeProfileSnapshot(raw.profile_snapshot);
    if (!profile.ok) return { ok: false, version: 1, error: 'invalid scoped profile snapshot' };
    result.profileSnapshot = profile;
  }
  if (raw.plate_session !== undefined) {
    const plateSession = normalizePlateMutationResult(raw.plate_session);
    if (!plateSession.ok) return { ok: false, version: 1, error: plateSession.error };
    result.plateSession = plateSession;
  }
  const rawStatus = raw.configuration_status;
  if (rawStatus !== undefined) {
    const status = normalizeConfigurationStatus(rawStatus, true);
    if (!status || status.state !== 'ready') return { ok: false, version: 1, error: 'invalid native scoped configuration status' };
    result.configurationStatus = status;
  }
  return result as NativeScopedConfigResultOrError;
}

function encodeRememberedSlot({ preset, colour, native, mix }: import('./types').RememberedFilamentSlot) {
  return { preset, colour, mix, native: {
    representative: native.representative, multi_colour: native.multiColour, type: native.type,
  } };
}

const filamentRoutingSelectors = new Set(['support-base', 'support-interface', 'outer-wall', 'inner-wall',
  'sparse-infill', 'internal-solid-infill', 'top-surface', 'bottom-surface']);

function normalizeFilamentSessionResult(raw: unknown): FilamentSessionSnapshotResult;
function normalizeFilamentSessionResult(raw: unknown, includeReferences: false): FilamentSessionOrdinaryEdit | FilamentSessionSnapshotError;
function normalizeFilamentSessionResult(raw: unknown, includeReferences = true): FilamentSessionSnapshotResult | FilamentSessionOrdinaryEdit {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'invalid filament session response' };
  const value = raw as Record<string, unknown>;
  if (value.ok !== true) {
    if (value.version !== 1) return { ok: false, error: 'unsupported filament session version' };
    if (value.ok !== false || typeof value.error !== 'string' || typeof value.error_code !== 'string')
      return { ok: false, error: 'invalid filament session error envelope' };
    const error = typeof value.error === 'string' ? value.error : 'filament session request failed';
    const status = value.status;
    const errorStatus = status && typeof status === 'object' &&
      (status as Record<string, unknown>).state === 'error' &&
      typeof (status as Record<string, unknown>).error === 'string'
      ? { state: 'error' as const, error: (status as Record<string, unknown>).error as string }
      : undefined;
    if (!errorStatus) return { ok: false, error: 'invalid filament session error envelope' };
    return { ok: false, error,
      ...(typeof value.error_code === 'string' ? { errorCode: value.error_code } : {}),
      ...(errorStatus ? { status: errorStatus } : {}),
    };
  }
  if (value.version !== 1) return { ok: false, error: 'unsupported filament session version' };
  const integer = (entry: unknown, min = 0): entry is number =>
    typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= min;
  const numberArray = (entry: unknown): number[] | null =>
    Array.isArray(entry) && entry.every((item) => typeof item === 'number' && Number.isFinite(item))
      ? entry as number[] : null;
  const integerArray = (entry: unknown): number[] | null =>
    Array.isArray(entry) && entry.every((item) => integer(item)) ? entry as number[] : null;
  if (!Array.isArray(value.slots)) return { ok: false, error: 'invalid filament session slots' };
  const slots = value.slots.map((entry): FilamentSessionSlot | null => {
    if (!entry || typeof entry !== 'object') return null;
    const item = entry as Record<string, unknown>;
    const preset = item.preset;
    const colour = item.colour;
    if (typeof item.logical_id !== 'string' || !item.logical_id || !integer(item.slot, 1) || !preset || typeof preset !== 'object' ||
        !colour || typeof colour !== 'object') return null;
    const p = preset as Record<string, unknown>;
    const c = colour as Record<string, unknown>;
    const native = c.native;
    const display = c.display;
    if (!native || typeof native !== 'object' || !display || typeof display !== 'object') return null;
    const n = native as Record<string, unknown>;
    const d = display as Record<string, unknown>;
    const rawString = (key: string) => Object.hasOwn(n, key) && (n[key] === null || typeof n[key] === 'string');
    const validHex = (value: unknown): value is string =>
      typeof value === 'string' && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(value);
    if (!rawString('representative') || !rawString('multi_colour') || !rawString('type') ||
        (d.mode !== 'solid' && d.mode !== 'multicolor' && d.mode !== 'gradient') ||
        !Array.isArray(d.colors) || !d.colors.every(validHex) ||
        d.colors.length < (d.mode === 'solid' ? 1 : 2) ||
        (d.mode === 'solid' && d.colors.length !== 1)) return null;
    if (typeof p.is_project_embedded !== 'boolean' || typeof p.is_user !== 'boolean' || typeof p.id !== 'string' || typeof p.name !== 'string' || typeof p.label !== 'string' || typeof p.vendor !== 'string' || typeof c.effective !== 'string' ||
        (c.provenance !== 'preset' && c.provenance !== 'user')) return null;
    if (typeof item.material_type !== 'string') return null;
    const mix = item.mix;
    const storage = isRecord(mix) && isRecord(mix.storage) ? mix.storage : null;
    if (mix !== null && (!isRecord(mix) || !storage ||
        !['filament_mixed_components', 'filament_mixed_sublayer_ratios', 'filament_mixed_gradient_curve',
          'filament_mixed_gradient_range'].every(key => typeof storage[key] === 'string') ||
        typeof storage.filament_mixed_gradient !== 'boolean' || typeof storage.filament_mixed_gradient_per_part !== 'boolean' ||
        !integerArray(mix.components) || !integerArray(mix.ratios) ||
        typeof mix.gradient !== 'boolean' || typeof mix.reverse !== 'boolean' || typeof mix.perPart !== 'boolean' ||
        typeof mix.error !== 'string' || !Array.isArray(mix.ramp) || !mix.ramp.every(validHex) ||
        !Array.isArray(mix.points) || !mix.points.every(p => isRecord(p) && Number.isFinite(p.x) &&
          Number.isFinite(p.y) && (p.in === null || Number.isFinite(p.in)) && (p.out === null || Number.isFinite(p.out)))))
      return null;
    return { logicalId: item.logical_id as string, slot: item.slot as number,
      mix: mix as FilamentSessionSlot['mix'], materialType: item.material_type,
      preset: { isProjectEmbedded: p.is_project_embedded, isUser: p.is_user, id: p.id, name: p.name, label: p.label, vendor: p.vendor },
      colour: { effective: c.effective, provenance: c.provenance,
        native: { representative: n.representative as string | null,
          multiColour: n.multi_colour as string | null, type: n.type as string | null },
        display: { mode: d.mode, colors: d.colors as string[] } } };
  });
  if (slots.some((slot) => slot === null)) return { ok: false, error: 'invalid filament session slots' };
  const orderedSlots = slots as FilamentSessionSlot[];
  if (new Set(orderedSlots.map((slot) => slot.logicalId)).size !== orderedSlots.length) return { ok: false, error: 'duplicate filament identity' };
  if (orderedSlots.length === 0) return { ok: false, error: 'invalid filament session slots' };
  if (orderedSlots.some((slot, index) => slot.slot !== index + 1))
    return { ok: false, error: 'invalid filament session slot ordering' };

  const mappings = value.mappings;
  if (!mappings || typeof mappings !== 'object') return { ok: false, error: 'invalid filament session mappings' };
  const m = mappings as Record<string, unknown>;
  const filament = integerArray(m.filament);
  const volume = integerArray(m.volume);
  const nozzle = integerArray(m.nozzle);
  const filament2 = integerArray(m.filament2);
  const physicalExtruder = integerArray(m.physical_extruder);
  if (!filament || !volume || !nozzle || !filament2 || !physicalExtruder ||
      filament.length !== orderedSlots.length || volume.length !== orderedSlots.length ||
      nozzle.length !== orderedSlots.length || filament2.length !== orderedSlots.length)
    return { ok: false, error: 'invalid filament session mappings' };

  const flushing = value.flushing;
  if (!flushing || typeof flushing !== 'object') return { ok: false, error: 'invalid filament session flushing state' };
  const f = flushing as Record<string, unknown>;
  const matrix = numberArray(f.matrix);
  const vector = numberArray(f.vector);
  if (!matrix || !vector || !integer(f.matrix_dimension, 1) || !integer(f.plane_count, 1) ||
      (f.source !== 'native' && f.source !== 'default') ||
      f.matrix_dimension !== orderedSlots.length ||
      matrix.length !== f.matrix_dimension * f.matrix_dimension * f.plane_count)
    return { ok: false, error: 'invalid filament session flushing state' };

  const capabilities = value.capabilities;
  if (!capabilities || typeof capabilities !== 'object') return { ok: false, error: 'invalid filament session capabilities' };
  const cap = capabilities as Record<string, unknown>;
  if (!integer(cap.min_slots, 1) || !integer(cap.max_slots, cap.min_slots) ||
      !integer(cap.nozzle_count, 1) || typeof cap.can_add !== 'boolean' ||
      typeof cap.can_delete !== 'boolean' || typeof cap.can_merge !== 'boolean' ||
      typeof cap.flexible !== 'boolean')
    return { ok: false, error: 'invalid filament session capabilities' };
  const slotCount = orderedSlots.length;
  const minSlots = cap.min_slots as number;
  const maxSlots = cap.max_slots as number;
  const nozzleCount = cap.nozzle_count as number;
  const flexible = cap.flexible as boolean;
  if (maxSlots !== 64 || slotCount < minSlots || slotCount > maxSlots ||
      (flexible
        ? (minSlots !== 1 || cap.can_add !== (slotCount < maxSlots) ||
           cap.can_delete !== (orderedSlots.filter(slot => !slot.mix).length > 1) || cap.can_merge !== (slotCount > 1))
        : (minSlots !== nozzleCount || slotCount < nozzleCount ||
           cap.can_add !== false || cap.can_delete !== false || cap.can_merge !== false)))
    return { ok: false, error: 'inconsistent filament session capabilities' };
  if (physicalExtruder.length !== nozzleCount)
    return { ok: false, error: 'invalid filament session mappings' };
  if (f.plane_count !== nozzleCount)
    return { ok: false, error: 'inconsistent filament session flushing planes' };

  let references: Pick<FilamentSessionSnapshot, 'routing' | 'assignments'> | undefined;
  if (includeReferences) {
    const routing: FilamentRoutingProjection[] = [];
    if (value.routing !== undefined) {
      if (!Array.isArray(value.routing)) return { ok: false, error: 'invalid filament session routing' };
      for (const candidate of value.routing) {
        if (!candidate || typeof candidate !== 'object') return { ok: false, error: 'invalid filament session routing' };
        const item = candidate as Record<string, unknown>;
        const support = item.selector === 'support-base' || item.selector === 'support-interface';
        if ((item.target !== 'project' && item.target !== 'object' && item.target !== 'model-part') ||
            !integer(item.id) || !integer(item.object_id) || typeof item.selector !== 'string' ||
            !filamentRoutingSelectors.has(item.selector) || !integer(item.explicit_slot) ||
            !integer(item.effective_slot) || typeof item.inherited !== 'boolean' || typeof item.defaulted !== 'boolean' ||
            (item.target === 'project' && (item.id !== 0 || item.object_id !== 0 ||
              item.inherited || item.explicit_slot !== item.effective_slot)) ||
            (item.target === 'object' && (item.id === 0 || item.object_id !== item.id)) ||
            (item.target === 'model-part' && (item.id === 0 || item.object_id === 0 ||
              support)) ||
            (support || item.target === 'project' ? item.defaulted !== (item.effective_slot === 0)
              : item.effective_slot === 0 ||
                (item.inherited && item.explicit_slot !== 0) ||
                item.defaulted !== (item.explicit_slot === 0 && !item.inherited)))
          return { ok: false, error: 'invalid filament session routing' };
        if ((item.effective_slot as number) > slotCount || (item.explicit_slot as number) > slotCount)
          return { ok: false, error: 'invalid filament session routing' };
        routing.push({ target: item.target as FilamentRoutingProjection['target'], id: item.id as number,
          objectId: item.object_id as number, selector: item.selector as FilamentRoutingProjection['selector'],
          explicitSlot: item.explicit_slot as number, effectiveSlot: item.effective_slot as number,
          inherited: item.inherited as boolean, defaulted: item.defaulted as boolean });
      }
    }

    const assignments = value.assignments;
    if (!assignments || typeof assignments !== 'object') return { ok: false, error: 'invalid filament session assignments' };
    const assignmentSet = assignments as Record<string, unknown>;
    const assignmentArray = (entry: unknown, target: FilamentAssignmentProjection['target']): FilamentAssignmentProjection[] | null => {
      if (!Array.isArray(entry)) return null;
      const result = entry.map((candidate): FilamentAssignmentProjection | null => {
        if (!candidate || typeof candidate !== 'object') return null;
        const item = candidate as Record<string, unknown>;
        if (item.target !== target || !integer(item.id) || !integer(item.object_id) ||
            !integer(item.explicit_slot) || !integer(item.effective_slot, 1) || typeof item.inherited !== 'boolean') return null;
        const explicitSlot = item.explicit_slot as number;
        const effectiveSlot = item.effective_slot as number;
        if (effectiveSlot > slotCount || (target === 'object' && (item.inherited !== false || explicitSlot < 1)) ||
            (target !== 'object' && explicitSlot > slotCount) ||
            (target !== 'object' && item.inherited !== (explicitSlot === 0)) ||
            (target === 'object' && effectiveSlot !== explicitSlot) ||
            (target !== 'object' && explicitSlot > 0 && effectiveSlot !== explicitSlot)) return null;
        return { target, id: item.id as number, objectId: item.object_id as number,
          explicitSlot, effectiveSlot,
          inherited: item.inherited as boolean };
      });
      return result.some((item) => item === null) ? null : (result as FilamentAssignmentProjection[]);
    };
    const objects = assignmentArray(assignmentSet.objects, 'object');
    const parts = assignmentArray(assignmentSet.parts, 'model-part');
    const modifiers = assignmentArray(assignmentSet.modifiers, 'parameter-modifier');
    if (!objects || !parts || !modifiers) return { ok: false, error: 'invalid filament session assignments' };
    for (const entries of [objects, parts, modifiers]) {
      const ids = new Set(entries.map((entry) => `${entry.objectId}:${entry.id}`));
      if (ids.size !== entries.length) return { ok: false, error: 'invalid filament session assignments' };
    }

    references = { ...(value.routing !== undefined ? { routing } : {}), assignments: { objects, parts, modifiers } };
  } else if (Object.hasOwn(value, 'routing') || Object.hasOwn(value, 'assignments')) {
    return { ok: false, error: 'ordinary filament receipt must omit routing and assignments' };
  }

  const revisions = value.revisions;
  if (!revisions || typeof revisions !== 'object') return { ok: false, error: 'invalid filament session revisions' };
  const rev = revisions as Record<string, unknown>;
  if (!integer(rev.session) || !integer(rev.project) || !integer(rev.result) ||
      !rev.plates || typeof rev.plates !== 'object' || Array.isArray(rev.plates))
    return { ok: false, error: 'invalid filament session revisions' };
  const plates: Record<string, number> = {};
  for (const [id, revision] of Object.entries(rev.plates as Record<string, unknown>)) {
    if (!integer(revision)) return { ok: false, error: 'invalid filament session revisions' };
    plates[id] = revision;
  }
  const status = value.status;
  if (!status || typeof status !== 'object') return { ok: false, error: 'invalid filament session status' };
  const s = status as Record<string, unknown>;
  if (s.state !== 'ready' || s.error !== null) return { ok: false, error: 'invalid filament session status' };
  const result: FilamentSessionOrdinaryEdit = {
    ok: true, version: 1, slots: orderedSlots,
    mappings: { filament, volume, nozzle, filament2, physicalExtruder },
    flushing: { matrix, vector, matrixDimension: f.matrix_dimension as number,
      planeCount: f.plane_count as number, source: f.source as 'native' | 'default' },
    capabilities: { minSlots, maxSlots, nozzleCount, flexible,
      canAdd: cap.can_add as boolean,
      canDelete: cap.can_delete as boolean, canMerge: cap.can_merge as boolean },
    revisions: { session: rev.session as number, project: rev.project as number,
      result: rev.result as number, plates },
    status: { state: 'ready', error: null },
  };
  return references ? { ...result, ...references } : result;
}

function normalizeFilamentMutationResult(raw: unknown): FilamentMutationResultOrError {
  if (!raw || typeof raw !== 'object') return { ok: false, version: 1, error: 'invalid filament mutation response', errorCode: 'invalid_response' };
  const value = raw as Record<string, unknown>;
  if (value.ok !== true) {
    if (value.version !== 1 || value.ok !== false || typeof value.error !== 'string' || typeof value.error_code !== 'string')
      return { ok: false, version: 1, error: 'invalid filament mutation error envelope', errorCode: 'invalid_response' };
    if (!value.status || typeof value.status !== 'object' ||
        (value.status as Record<string, unknown>).state !== 'error' ||
        typeof (value.status as Record<string, unknown>).error !== 'string')
      return { ok: false, version: 1, error: 'invalid filament mutation error status', errorCode: 'invalid_response' };
    return { ok: false, version: 1, error: value.error, errorCode: value.error_code,
      ...(value.status && typeof value.status === 'object' ? {
        status: { state: 'error' as const, error: String((value.status as Record<string, unknown>).error ?? value.error) },
      } : {}) };
  }
  if (value.version !== 1 || !value.result || typeof value.result !== 'object')
    return { ok: false, version: 1, error: 'invalid filament mutation result envelope', errorCode: 'invalid_response' };
  const result = value.result as Record<string, unknown>;
  const snapshot = normalizeFilamentSessionResult(result.snapshot);
  if (!snapshot.ok || !result.mutation || typeof result.mutation !== 'object')
    return { ok: false, version: 1, error: snapshot.ok ? 'invalid filament mutation summary' : snapshot.error,
      errorCode: 'invalid_response' };
  if (!isRecord(result.history_status))
    return { ok: false, version: 1, error: 'missing filament mutation history status', errorCode: 'invalid_response' };
  let historyStatus: import('./history').HistoryStatus;
  try { historyStatus = normalizeHistoryStatus(result.history_status); }
  catch { return { ok: false, version: 1, error: 'invalid filament history status', errorCode: 'invalid_response' }; }
  const mutation = result.mutation as Record<string, unknown>;
  const noChange = mutation.kind === 'flushing' && mutation.history_entry_delta === 0;
  if (typeof mutation.kind !== 'string' || (!noChange && mutation.history_entry_delta !== 1) ||
      !Number.isSafeInteger(mutation.revision_before) || !Number.isSafeInteger(mutation.revision_after) ||
      Number(mutation.revision_after) !== Number(mutation.revision_before) + (noChange ? 0 : 1) ||
      Number(mutation.revision_after) !== snapshot.revisions.session ||
      (noChange ? typeof mutation.dirty !== 'boolean' : mutation.dirty !== true) || typeof mutation.all_plate_results_invalidated !== 'boolean')
    return { ok: false, version: 1, error: 'invalid filament mutation summary', errorCode: 'invalid_response' };
  if (historyStatus.revision !== mutation.revision_after || historyStatus.dirty !== mutation.dirty)
    return { ok: false, version: 1, error: 'filament mutation history status does not match receipt', errorCode: 'invalid_response' };
  const validMutationKinds = new Set(['select-preset', 'set-colour', 'add', 'delete', 'merge', 'assign', 'routing', 'flushing', 'synchronize', 'save-mix', 'delete-mixes']);
  if (!validMutationKinds.has(String(mutation.kind)))
    return { ok: false, version: 1, error: 'invalid filament mutation kind', errorCode: 'invalid_response' };
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(mutation, key);
  const baseKeys = ['kind', 'history_entry_delta', 'revision_before', 'revision_after', 'dirty', 'all_plate_results_invalidated', 'affected_plate_ids'];
  const kindKeys: Record<string, string[]> = {
    'select-preset': [...baseKeys, 'slot', 'preset'],
    'set-colour': [...baseKeys, 'slot', 'colour'],
    add: [...baseKeys, 'slot'],
    'save-mix': [...baseKeys, 'slot'],
    'delete-mixes': baseKeys,
    delete: [...baseKeys, 'source', 'destination', 'slot_count'],
    merge: [...baseKeys, 'source', 'destination', 'slot_count'],
    flushing: baseKeys,
    synchronize: baseKeys,
    assign: [...baseKeys, 'slot', 'accepted_targets'],
    routing: [...baseKeys, 'selector', 'slot', 'accepted_targets'],
  };
  const allowedKeys = new Set(kindKeys[String(mutation.kind)] ?? []);
  if (Object.keys(mutation).some((key) => !allowedKeys.has(key)))
    return { ok: false, version: 1, error: 'extraneous filament mutation field', errorCode: 'invalid_response' };
  if (Object.keys(mutation).length !== allowedKeys.size || [...allowedKeys].some((key) => !has(key)))
    return { ok: false, version: 1, error: 'missing filament mutation field', errorCode: 'invalid_response' };
  if (mutation.kind !== 'assign' && mutation.kind !== 'routing' && mutation.all_plate_results_invalidated !== !noChange)
    return { ok: false, version: 1, error: 'invalid filament invalidation scope', errorCode: 'invalid_response' };
  const requireSlot = mutation.kind === 'save-mix' || mutation.kind === 'select-preset' || mutation.kind === 'set-colour' || mutation.kind === 'add' ||
    mutation.kind === 'assign' || mutation.kind === 'routing';
  const minimumSlot = mutation.kind === 'assign' || mutation.kind === 'routing' ? 0 : 1;
  const inheritRoute = mutation.kind === 'routing' && mutation.slot === null &&
    mutation.selector !== 'support-base' && mutation.selector !== 'support-interface';
  if (requireSlot && !inheritRoute && (!Number.isSafeInteger(mutation.slot) || Number(mutation.slot) < minimumSlot))
    return { ok: false, version: 1, error: 'invalid filament mutation slot', errorCode: 'invalid_response' };
  if (requireSlot && Number(mutation.slot) > snapshot.slots.length)
    return { ok: false, version: 1, error: 'invalid filament mutation slot range', errorCode: 'invalid_response' };
  if (mutation.kind === 'save-mix' && !snapshot.slots[Number(mutation.slot) - 1].mix)
    return { ok: false, version: 1, error: 'missing saved recipe', errorCode: 'invalid_response' };
  if (mutation.kind === 'delete-mixes' && snapshot.slots.some(slot => slot.mix))
    return { ok: false, version: 1, error: 'incomplete mixed filament deletion', errorCode: 'invalid_response' };
  if (mutation.kind === 'add' && Number(mutation.slot) !== snapshot.slots.filter(s => !s.mix).length)
    return { ok: false, version: 1, error: 'invalid filament add slot', errorCode: 'invalid_response' };
  if (mutation.kind === 'select-preset' && (!has('preset') || typeof mutation.preset !== 'string' || mutation.preset.length === 0))
    return { ok: false, version: 1, error: 'invalid filament mutation preset', errorCode: 'invalid_response' };
  if (mutation.kind === 'set-colour') {
    const colour = mutation.colour as Record<string, unknown> | null;
    const validColour = (value: unknown) => typeof value === 'string' && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(value);
    const valid = colour && typeof colour === 'object' && !Array.isArray(colour) &&
      ((colour.kind === 'solid' && Object.keys(colour).length === 2 && validColour(colour.color)) ||
       ((colour.kind === 'linear-gradient' || colour.kind === 'parallel') && Object.keys(colour).length === 2 && Array.isArray(colour.colors) &&
        colour.colors.length >= 2 && colour.colors.length <= 7 && colour.colors.every(validColour)));
    if (!valid) return { ok: false, version: 1, error: 'invalid filament mutation colour', errorCode: 'invalid_response' };
    const native = snapshot.slots[Number(mutation.slot) - 1].colour.native;
    const first = colour.kind === 'solid' ? colour.color : (colour.colors as string[])[0];
    const multi = colour.kind === 'solid' ? first : (colour.colors as string[]).join(' ');
    if (native.representative !== first || native.multiColour !== multi ||
        native.type !== (colour.kind === 'linear-gradient' ? '0' : '1'))
      return { ok: false, version: 1, error: 'filament mutation colour does not match snapshot', errorCode: 'invalid_response' };
  }
  if (mutation.kind === 'delete' || mutation.kind === 'merge') {
    if (!has('slot_count') || !Number.isSafeInteger(mutation.slot_count) ||
        Number(mutation.slot_count) !== snapshot.slots.length)
      return { ok: false, version: 1, error: 'invalid filament mutation slot count', errorCode: 'invalid_response' };
    if (!has('source') || !Number.isSafeInteger(mutation.source) || Number(mutation.source) < 1 ||
        Number(mutation.source) > snapshot.slots.length + 1)
      return { ok: false, version: 1, error: 'invalid filament mutation source range', errorCode: 'invalid_response' };
    if (mutation.kind === 'delete') {
      if (!has('destination') || mutation.destination !== null)
        return { ok: false, version: 1, error: 'invalid filament delete destination', errorCode: 'invalid_response' };
    } else if (!has('destination') || !Number.isSafeInteger(mutation.destination) ||
        Number(mutation.destination) < 1 || Number(mutation.destination) > snapshot.slots.length)
      return { ok: false, version: 1, error: 'invalid filament merge destination range', errorCode: 'invalid_response' };
  }
  if (!Array.isArray(mutation.affected_plate_ids) ||
      !mutation.affected_plate_ids.every((id) => typeof id === 'string' && id.length > 0) ||
      new Set(mutation.affected_plate_ids as string[]).size !== mutation.affected_plate_ids.length ||
      (noChange && mutation.affected_plate_ids.length !== 0))
    return { ok: false, version: 1, error: 'invalid filament affected plate ids', errorCode: 'invalid_response' };
  if (mutation.kind === 'assign' || mutation.kind === 'routing') {
    if (!Array.isArray(mutation.accepted_targets) || mutation.accepted_targets.length === 0)
      return { ok: false, version: 1, error: 'invalid filament accepted targets', errorCode: 'invalid_response' };
    const selector = mutation.kind === 'routing' ? mutation.selector : undefined;
    if (mutation.kind === 'routing' && (typeof selector !== 'string' || !filamentRoutingSelectors.has(selector)))
      return { ok: false, version: 1, error: 'invalid filament routing selector', errorCode: 'invalid_response' };
    let projectAccepted = false;
    for (const candidate of mutation.accepted_targets) {
      if (!candidate || typeof candidate !== 'object')
        return { ok: false, version: 1, error: 'invalid filament accepted targets', errorCode: 'invalid_response' };
      const target = candidate as Record<string, unknown>;
      if (Object.keys(target).sort().join(',') !== ['kind', 'id', 'object_id'].sort().join(',') ||
          typeof target.kind !== 'string' || !Number.isSafeInteger(target.id) ||
          !Number.isSafeInteger(target.object_id))
        return { ok: false, version: 1, error: 'invalid filament accepted targets', errorCode: 'invalid_response' };
      const kind = target.kind;
      const id = target.id as number;
      const objectId = target.object_id as number;
      if (mutation.kind === 'assign') {
        if (!new Set(['object', 'model-part', 'parameter-modifier']).has(kind) || id < 1 || objectId < 1 ||
            (kind === 'object' && id !== objectId))
          return { ok: false, version: 1, error: 'invalid filament accepted targets', errorCode: 'invalid_response' };
      } else {
        const feature = selector !== 'support-base' && selector !== 'support-interface';
        if ((kind === 'project' && (id !== 0 || objectId !== 0 || inheritRoute)) ||
            (kind === 'object' && (id < 1 || objectId !== id)) ||
            (kind === 'model-part' && (id < 1 || objectId < 1 || !feature)) ||
            !new Set(['project', 'object', 'model-part']).has(kind))
          return { ok: false, version: 1, error: 'invalid filament accepted targets', errorCode: 'invalid_response' };
        projectAccepted = projectAccepted || kind === 'project';
      }
    }
    if ((mutation.kind === 'assign' && mutation.all_plate_results_invalidated !== false) ||
        (mutation.kind === 'routing' && mutation.all_plate_results_invalidated !== projectAccepted))
      return { ok: false, version: 1, error: 'invalid filament invalidation scope', errorCode: 'invalid_response' };
  }
  const summary = {
    kind: mutation.kind as FilamentMutationResult['mutation']['kind'],
    ...(Number.isSafeInteger(mutation.slot) ? { slot: mutation.slot as number } : {}),
    ...(Number.isSafeInteger(mutation.source) ? { source: mutation.source as number } : {}),
    ...(mutation.destination === null || Number.isSafeInteger(mutation.destination)
      ? { destination: mutation.destination as number | null } : {}),
    ...(typeof mutation.preset === 'string' ? { preset: mutation.preset } : {}),
    ...(mutation.kind === 'set-colour' ? { colour: mutation.colour as FilamentSlotColourValue } : {}),
    ...(Number.isSafeInteger(mutation.slot_count) ? { slotCount: mutation.slot_count as number } : {}),
    historyEntryDelta: mutation.history_entry_delta as 0 | 1,
    revisionBefore: mutation.revision_before as number,
    revisionAfter: mutation.revision_after as number,
    dirty: mutation.dirty as boolean,
    allPlateResultsInvalidated: mutation.all_plate_results_invalidated as boolean,
    affectedPlateIds: mutation.affected_plate_ids as string[],
    ...(Array.isArray(mutation.accepted_targets) ? { acceptedTargets: mutation.accepted_targets.map((target) => {
      const item = target as Record<string, unknown>;
      return { kind: item.kind as string, id: item.id as number, objectId: item.object_id as number };
    }) as FilamentMutationResult['mutation']['acceptedTargets'] } : {}),
    ...(typeof mutation.selector === 'string' ? { selector: mutation.selector } : {}),
  };
  return { ok: true, version: 1, result: { snapshot, mutation: summary, historyStatus } };
}

function normalizePlateSessionResult(raw: unknown): PlateSessionSnapshotResult {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'invalid plate session response' };
  const value = raw as Record<string, unknown>;
  if (value.ok !== true) return { ok: false, error: typeof value.error === 'string' ? value.error : 'plate session request failed' };
  if (value.version !== 1 || typeof value.current_plate_id !== 'string' || !Array.isArray(value.plates) || !Array.isArray(value.instances)) {
    return { ok: false, error: 'invalid plate session response' };
  }
  const plates = value.plates.map((entry): PlateSessionPlate | null => {
    if (!entry || typeof entry !== 'object') return null;
    const plate = entry as Record<string, unknown>;
    const origin = plate.origin;
    if (typeof plate.plate_id !== 'string' || typeof plate.name !== 'string' ||
        !Number.isInteger(plate.display_index) || !Array.isArray(origin) || origin.length !== 3 ||
        !origin.every((coordinate) => typeof coordinate === 'number' && Number.isFinite(coordinate))) return null;
    const coordinates = origin as [number, number, number];
    const normalized = {
      plateId: plate.plate_id,
      displayIndex: plate.display_index as number,
      origin: [coordinates[0], coordinates[1], coordinates[2]] as [number, number, number],
      name: plate.name,
    };
    const hasSettings = plate.settings !== undefined;
    const settings = hasSettings && plate.settings && typeof plate.settings === 'object' && !Array.isArray(plate.settings)
      ? plate.settings as Readonly<Record<string, unknown>> : undefined;
    if (hasSettings && !settings) return null;
    const hasOpaqueMetadata = plate.opaque_metadata !== undefined;
    const opaqueMetadata = hasOpaqueMetadata && Array.isArray(plate.opaque_metadata)
      ? plate.opaque_metadata.map((entry) => {
        if (!entry || typeof entry !== 'object') return null;
        const item = entry as Record<string, unknown>;
        return typeof item.key === 'string' && typeof item.value === 'string'
          ? { key: item.key, value: item.value } : null;
      }) : undefined;
    if (hasOpaqueMetadata && (!opaqueMetadata || opaqueMetadata.some((entry) => entry === null))) return null;
    return {
      ...normalized,
      ...(typeof plate.locked === 'boolean' ? { locked: plate.locked } : {}),
      ...(settings ? { settings } : {}),
      ...(opaqueMetadata ? { opaqueMetadata: opaqueMetadata as { key: string; value: string }[] } : {}),
      ...(Array.isArray(plate.instance_ids) && plate.instance_ids.every((id) => Number.isSafeInteger(id))
        ? { instanceIds: plate.instance_ids as number[] } : {}),
      ...(Array.isArray(plate.out_of_bounds_instance_ids) && plate.out_of_bounds_instance_ids.every((id) => Number.isSafeInteger(id))
        ? { outOfBoundsInstanceIds: plate.out_of_bounds_instance_ids as number[] } : {}),
      ...(typeof plate.valid === 'boolean' ? { valid: plate.valid } : {}),
    };
  });
  if (plates.some((plate): plate is null => plate === null) || plates.length === 0) {
    return { ok: false, error: 'invalid plate session response' };
  }
  if (!plates.some((plate) => plate!.plateId === value.current_plate_id)) {
    return { ok: false, error: 'invalid plate session current identity' };
  }
  const instances = value.instances.map((entry) => {
    if (!entry || typeof entry !== 'object') return null;
    const item = entry as Record<string, unknown>;
    if (![item.instance_id, item.object_id, item.object_index, item.instance_index]
      .every((id) => Number.isSafeInteger(id)) || typeof item.plate_id !== 'string' ||
        typeof item.member !== 'boolean' || typeof item.unprintable !== 'boolean' ||
        typeof item.out_of_bounds !== 'boolean') return null;
    return { instanceId: item.instance_id as number, objectId: item.object_id as number,
      objectIndex: item.object_index as number, instanceIndex: item.instance_index as number,
      plateId: item.plate_id, member: item.member, unprintable: item.unprintable,
      outOfBounds: item.out_of_bounds,
      ...(typeof item.parked === 'boolean' ? { parked: item.parked } : {}),
    };
  });
  if (instances.some((instance) => instance === null)) return { ok: false, error: 'invalid plate session instances' };
  const result: PlateSessionSnapshot = {
    ok: true,
    version: 1,
    currentPlateId: value.current_plate_id,
    plates: plates as PlateSessionPlate[],
    instances: instances as NonNullable<typeof instances[number]>[],
  };
  if (Array.isArray(value.instance_transforms)) {
    const transforms = value.instance_transforms.map((entry) => {
      if (!entry || typeof entry !== 'object') return null;
      const item = entry as Record<string, unknown>;
      if (![item.instance_id, item.object_id, item.object_index, item.instance_index]
        .every((id) => Number.isSafeInteger(id)) || !item.world_transform || typeof item.world_transform !== 'object') return null;
      const worldTransform = normalizeModelTransform(item.world_transform);
      if (!worldTransform) return null;
      return { instanceId: item.instance_id as number, objectId: item.object_id as number,
        objectIndex: item.object_index as number, instanceIndex: item.instance_index as number,
        worldTransform };
    });
    if (transforms.some((transform) => transform === null)) return { ok: false, error: 'invalid plate session transforms' };
    result.instanceTransforms = transforms as NonNullable<typeof transforms[number]>[];
  }
  if (value.input_revisions && typeof value.input_revisions === 'object' && !Array.isArray(value.input_revisions)) {
    const revisions: Record<string, number> = {};
    for (const [id, revision] of Object.entries(value.input_revisions as Record<string, unknown>))
      if (typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0) revisions[id] = revision;
    result.inputRevisions = revisions;
  }
  const ids = (key: string): string[] | undefined => Array.isArray(value[key])
    && (value[key] as unknown[]).every((id) => typeof id === 'string')
    ? value[key] as string[] : undefined;
  const before = ids('affected_plate_ids_before');
  const after = ids('affected_plate_ids_after');
  const affected = ids('affected_plate_ids');
  const reasons = Array.isArray(value.dirty_reasons) && (value.dirty_reasons as unknown[]).every((reason) => typeof reason === 'string')
    ? value.dirty_reasons as string[] : undefined;
  if (before) result.affectedPlateIdsBefore = before;
  if (after) result.affectedPlateIdsAfter = after;
  if (affected) result.affectedPlateIds = affected;
  if (reasons) result.dirtyReasons = reasons;
  if (value.native_scoped_config !== undefined) {
    const transport = normalizeNativeScopedConfigTransport(value.native_scoped_config);
    if (!transport) return { ok: false, error: 'invalid plate session native scoped configuration' };
    result.nativeScopedConfig = transport;
  }
  return result;
}

/** Normalize the native-canonical session embedded in every history context.
 * A malformed optional session is omitted so an adjacent receipt cannot use
 * it as proof; the restore itself remains eligible for the full projection. */
export function normalizeHistoryContext(raw: unknown): HistoryContext | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.plateSession === undefined) return raw as unknown as HistoryContext;
  const session = normalizePlateSessionResult(raw.plateSession);
  if (!session.ok) {
    const { plateSession: _invalid, ...withoutSession } = raw;
    return withoutSession as unknown as HistoryContext;
  }
  return { ...raw, plateSession: session } as unknown as HistoryContext;
}

function normalizePlateSelectionResult(raw: unknown): PlateSelectionResult {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'invalid plate selection response' };
  const value = raw as Record<string, unknown>;
  if (value.ok !== true) return { ok: false, error: typeof value.error === 'string' ? value.error : 'plate selection request failed' };
  if (value.version !== 1 || typeof value.current_plate_id !== 'string' || value.current_plate_id.length === 0)
    return { ok: false, error: 'invalid plate selection response' };
  return { ok: true, version: 1, currentPlateId: value.current_plate_id };
}

function normalizePlateMutationResult(raw: unknown): PlateSessionMutationResult {
  const result = normalizePlateSessionResult(raw);
  if (!result.ok) return result;
  if (!result.instanceTransforms) return { ok: false, error: 'plate mutation omitted instance transforms' };
  return result as PlateSessionMutationResult;
}

function normalizeArrangementResult(raw: unknown): ArrangementResult {
  if (!isRecord(raw) || raw.ok !== true)
    return { ok: false, error: isRecord(raw) && raw.ok === false && typeof raw.error === 'string' ? raw.error : 'Invalid arrangement response' };
  const reasons = new Set(['non-printable', 'degenerate', 'too-tall', 'unfit', 'plate-limit', 'current-plate-overflow']);
  if (typeof raw.cancelled !== 'boolean' || typeof raw.changed !== 'boolean' || typeof raw.plate_limit_reached !== 'boolean' ||
      normalizeCount(raw.placed) === null || !Array.isArray(raw.unplaced) ||
      !raw.unplaced.every(item => isRecord(item) && normalizeCount(item.instance_id) !== null && typeof item.reason === 'string' && reasons.has(item.reason)) ||
      (raw.cancelled && (raw.changed || raw.placed !== 0 || raw.unplaced.length !== 0 || raw.plate_limit_reached)) ||
      (!raw.changed && 'plate_session' in raw))
    return { ok: false, error: 'Invalid arrangement diagnostics' };
  const diagnostics = { ok: true as const, placed: raw.placed as number,
    unplaced: raw.unplaced.map(item => ({ instanceId: item.instance_id, reason: item.reason as ArrangementParkingReason })),
    plateLimitReached: raw.plate_limit_reached };
  if (!raw.changed) return { ...diagnostics, cancelled: raw.cancelled, changed: false };
  const plateSession = normalizePlateMutationResult(raw.plate_session);
  if (!plateSession.ok) return { ok: false, error: plateSession.error ?? 'Invalid arrangement plate receipt' };
  const { inputRevisions, affectedPlateIdsBefore, affectedPlateIdsAfter, affectedPlateIds, dirtyReasons, nativeScopedConfig } = plateSession;
  if (!inputRevisions || !affectedPlateIdsBefore || !affectedPlateIdsAfter || !affectedPlateIds || !dirtyReasons || !nativeScopedConfig ||
      !isRecord(raw.plate_session) || !isRecord(raw.plate_session.input_revisions) ||
      Object.values(raw.plate_session.input_revisions).some(revision => normalizeCount(revision) === null) ||
      plateSession.plates.some(plate => !(plate.plateId in inputRevisions)))
    return { ok: false, error: 'Incomplete arrangement plate receipt' };
  return { ...diagnostics, cancelled: false, changed: true, plateSession: {
    ...plateSession, inputRevisions, affectedPlateIdsBefore, affectedPlateIdsAfter, affectedPlateIds, dirtyReasons, nativeScopedConfig,
  } };
}

function normalizeCount(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
}

function normalizePrimeTowerProjection(raw: unknown): PrimeTowerProjectionResult {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'invalid prime tower projection response' };
  const value = raw as Record<string, unknown>;
  if (value.ok !== true) {
    if (value.version !== 1 || typeof value.error !== 'string')
      return { ok: false, error: 'invalid prime tower projection error envelope' };
    return { ok: false, version: 1, error: value.error };
  }
  if (value.version !== 1 || typeof value.current_plate_id !== 'string' || !Array.isArray(value.plates))
    return { ok: false, error: 'invalid prime tower projection response' };
  const finite = (entry: unknown): entry is number => typeof entry === 'number' && Number.isFinite(entry);
  const nonNegative = (entry: unknown): entry is number => finite(entry) && entry >= 0;
  const same = (left: number, right: number): boolean =>
    Math.abs(left - right) <= 1e-9 * Math.max(1, Math.abs(left), Math.abs(right));
  const area = (entry: unknown): PrimeTowerBuildArea | null => {
    if (!entry || typeof entry !== 'object') return null;
    const item = entry as Record<string, unknown>;
    if (![item.min_x, item.max_x, item.min_y, item.max_y, item.max_z].every(finite) ||
        (item.max_x as number) < (item.min_x as number) || (item.max_y as number) < (item.min_y as number) ||
        (item.max_z as number) < 0) return null;
    return { minX: item.min_x as number, maxX: item.max_x as number,
      minY: item.min_y as number, maxY: item.max_y as number, maxZ: item.max_z as number };
  };
  const buildArea = area(value.build_area);
  if (!buildArea) return { ok: false, error: 'invalid prime tower projection build area' };
  const ids = new Set<string>();
  const plates = value.plates.map((entry): PrimeTowerPlateProjection | null => {
    if (!entry || typeof entry !== 'object') return null;
    const item = entry as Record<string, unknown>;
    const plateArea = area(item.build_area);
    const position = item.position;
    const footprint = item.footprint;
    if (typeof item.plate_id !== 'string' || item.plate_id.length === 0 || ids.has(item.plate_id) ||
        !Number.isSafeInteger(item.display_index) || (item.display_index as number) < 0 ||
        typeof item.eligible !== 'boolean' ||
        typeof item.empty !== 'boolean' || typeof item.forced !== 'boolean' || !Array.isArray(item.used_slots) ||
        !item.used_slots.every((slot) => Number.isSafeInteger(slot) && (slot as number) >= 1) ||
        new Set(item.used_slots as number[]).size !== item.used_slots.length ||
        ![item.width, item.depth, item.height, item.rotation, item.brim_margin].every(finite) ||
        !position || typeof position !== 'object' || !finite((position as Record<string, unknown>).x) ||
        !finite((position as Record<string, unknown>).y) || !footprint || typeof footprint !== 'object' ||
        ![ 'min_x', 'max_x', 'min_y', 'max_y' ].every((key) => finite((footprint as Record<string, unknown>)[key])) ||
        !plateArea || !Array.isArray(item.bands)) return null;
    if ([item.width, item.depth, item.height, item.brim_margin].some((entry) => !nonNegative(entry)) ||
        (item.eligible !== ((item.width as number) > 0)) ||
        (item.eligible && (item.depth as number) <= 0) ||
        (item.eligible && (item.height as number) < 0.1) ||
        (item.eligible && (item.empty || (item.used_slots as unknown[]).length === 0))) return null;
    const bands = item.bands.map((entry): PrimeTowerBand | null => {
      if (!entry || typeof entry !== 'object') return null;
      const band = entry as Record<string, unknown>;
      if (!Number.isSafeInteger(band.slot) || (band.slot as number) < 1 || !finite(band.start_depth) ||
          !finite(band.end_depth) || !nonNegative(band.start_depth) || !nonNegative(band.end_depth) ||
          (band.end_depth as number) < (band.start_depth as number) ||
          typeof band.colour !== 'string' || !/^#[0-9a-f]{6}$/i.test(band.colour) ||
          !finite(band.opacity) || (band.opacity as number) < 0 || (band.opacity as number) > 1) return null;
      return { slot: band.slot as number, startDepth: band.start_depth as number,
        endDepth: band.end_depth as number, colour: band.colour, opacity: band.opacity as number };
    });
    const typedBands = bands as PrimeTowerBand[];
    if (bands.some((band) => band === null) || bands.length !== (item.eligible ? (item.used_slots as unknown[]).length : 0) ||
        bands.some((band, index) => band!.slot !== (item.used_slots as number[])[index]) ||
        (typedBands.length > 0 && !same(typedBands[0].startDepth, 0)) ||
        typedBands.some((band, index) => index > 0 && !same(band.startDepth, typedBands[index - 1].endDepth)) ||
        (typedBands.length > 0 && !same(typedBands[typedBands.length - 1].endDepth, item.depth as number))) return null;
    ids.add(item.plate_id);
    const fp = footprint as Record<string, unknown>;
    if ((fp.max_x as number) < (fp.min_x as number) || (fp.max_y as number) < (fp.min_y as number)) return null;
    return { plateId: item.plate_id, displayIndex: item.display_index as number,
      eligible: item.eligible, empty: item.empty, forced: item.forced,
      usedSlots: item.used_slots as number[], width: item.width as number, depth: item.depth as number,
      height: item.height as number,
      position: { x: (position as Record<string, unknown>).x as number, y: (position as Record<string, unknown>).y as number },
        rotation: item.rotation as number, brimMargin: item.brim_margin as number,
      footprint: { minX: fp.min_x as number, maxX: fp.max_x as number,
        minY: fp.min_y as number, maxY: fp.max_y as number }, bands: typedBands,
      buildArea: plateArea,
      ...(typeof item.outside_boundary_warning === 'boolean'
        ? { outsideBoundaryWarning: item.outside_boundary_warning } : {}) };
  });
  if (plates.some((plate) => plate === null) || plates.length === 0 || !ids.has(value.current_plate_id))
    return { ok: false, error: 'invalid prime tower projection plates' };
  return { ok: true, version: 1, currentPlateId: value.current_plate_id,
    buildArea, plates: plates as PrimeTowerPlateProjection[] };
}

function normalizePrimeTowerMoveResult(raw: unknown): PrimeTowerMoveResultOrError {
  if (!isRecord(raw)) return { ok: false, version: 1, error: 'invalid prime tower move response', errorCode: 'invalid_response' };
  if (raw.ok !== true) {
    if (raw.version !== 1 || typeof raw.error !== 'string' || typeof raw.error_code !== 'string')
      return { ok: false, version: 1, error: 'invalid prime tower move error envelope', errorCode: 'invalid_response' };
    return { ok: false, version: 1, error: raw.error, errorCode: raw.error_code,
      ...(isRecord(raw.status) && raw.status.state === 'error' && typeof raw.status.error === 'string'
        ? { status: { state: 'error', error: raw.status.error } } : {}) };
  }
  if (raw.version !== 1 || !isRecord(raw.result))
    return { ok: false, version: 1, error: 'invalid prime tower move result envelope', errorCode: 'invalid_response' };
  const result = raw.result;
  const mutation = result.mutation;
  if (!isRecord(mutation))
    return { ok: false, version: 1, error: 'invalid prime tower move result', errorCode: 'invalid_response' };
  if (mutation.kind !== 'move' || typeof mutation.plate_id !== 'string' ||
      ![mutation.history_entry_delta, mutation.revision_before, mutation.revision_after].every((value) => typeof value === 'number' && Number.isSafeInteger(value)) ||
      (mutation.history_entry_delta !== 0 && mutation.history_entry_delta !== 1) ||
      typeof mutation.dirty !== 'boolean' || !Array.isArray(mutation.affected_plate_ids) ||
      !mutation.affected_plate_ids.every((value) => typeof value === 'string'))
    return { ok: false, version: 1, error: 'invalid prime tower move mutation', errorCode: 'invalid_response' };
  const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  const position = mutation.position;
  if (!isRecord(position) || !finite(position.x) || !finite(position.y))
    return { ok: false, version: 1, error: 'invalid prime tower move position', errorCode: 'invalid_response' };
  const footprint = mutation.footprint;
  if (!isRecord(footprint) || ![footprint.min_x, footprint.max_x, footprint.min_y, footprint.max_y].every(finite))
    return { ok: false, version: 1, error: 'invalid prime tower move footprint', errorCode: 'invalid_response' };
  const typedMutation = {
    kind: 'move' as const, plateId: mutation.plate_id,
    historyEntryDelta: mutation.history_entry_delta as 0 | 1,
    revisionBefore: mutation.revision_before as number, revisionAfter: mutation.revision_after as number,
    dirty: mutation.dirty, affectedPlateIds: mutation.affected_plate_ids as string[],
    ...(typeof mutation.clamped === 'boolean' ? { clamped: mutation.clamped } : {}),
    ...(typeof mutation.outside_boundary_warning === 'boolean' ? { outsideBoundaryWarning: mutation.outside_boundary_warning } : {}),
    ...(typeof mutation.warning === 'string' && mutation.warning.length > 0 ? { warning: mutation.warning } : {}),
    position: { x: position.x as number, y: position.y as number },
    footprint: { minX: footprint.min_x as number, maxX: footprint.max_x as number,
      minY: footprint.min_y as number, maxY: footprint.max_y as number },
  };
  if (!isRecord(result.history_status))
    return { ok: false, version: 1, error: 'invalid prime tower history status', errorCode: 'invalid_response' };
  let historyStatus: import('./history').HistoryStatus;
  try { historyStatus = normalizeHistoryStatus(result.history_status); }
  catch { return { ok: false, version: 1, error: 'invalid prime tower history status', errorCode: 'invalid_response' }; }
  return { ok: true, version: 1, result: { mutation: typedMutation, historyStatus } };
}

/** Internal load receipts always report null or complete normalization diagnostics. */
function normalizeBedTypeNormalization(raw: unknown): ProjectLoadResult['bedTypeNormalization'] | undefined {
  if (raw === null) return null;
  if (!isRecord(raw) || typeof raw.global_changed !== 'boolean' ||
      !Array.isArray(raw.removed_plate_override_ids) ||
      raw.removed_plate_override_ids.some(id => typeof id !== 'string' || id.length === 0) ||
      new Set(raw.removed_plate_override_ids).size !== raw.removed_plate_override_ids.length ||
      (!raw.global_changed && raw.removed_plate_override_ids.length === 0)) return undefined;
  return { globalChanged: raw.global_changed, removedPlateOverrideIds: raw.removed_plate_override_ids as string[] };
}

/** Convert the native profile/catalogue payload into the public profile
 * contract, including the engine-filtered filament catalogue. */
function normalizeProfileSnapshot(raw: Record<string, unknown>): ProfileSnapshotResult;
function normalizeProfileSnapshot(raw: Record<string, unknown>, includeCatalogues: false): ProfileOrdinaryEdit | ProfileSnapshotError;
function normalizeProfileSnapshot(raw: Record<string, unknown>, includeCatalogues = true): ProfileSnapshotResult | ProfileOrdinaryEdit {
  if (raw.ok !== true) return raw as unknown as ProfileSnapshotResult;
  if (includeCatalogues && ['printers', 'prints', 'filament_catalog'].some(key =>
    !Array.isArray(raw[key]) || raw[key].some(item => !isRecord(item) || typeof item.label !== 'string' || typeof item.vendor !== 'string' ||
      (item.source_name !== undefined && (typeof item.source_name !== 'string' || !item.source_name)))))
    return { ok: false, error: 'Invalid native preset display labels' };
  if (!includeCatalogues && ['printers', 'prints', 'filament_catalog'].some(key => Object.hasOwn(raw, key)))
    return { ok: false, error: 'ordinary profile receipt must omit catalogues' };
  if (!includeCatalogues && (!isRecord(raw.printer) || typeof raw.printer.name !== 'string' || !raw.printer.name ||
      !isRecord(raw.print) || typeof raw.print.name !== 'string' || !raw.print.name ||
      !stringRecord(raw.project_config) || !stringRecord(raw.tooltip_defaults) ||
      typeof raw.bed_model !== 'string' || typeof raw.bed_texture !== 'string' ||
      !Array.isArray(raw.printable_area) || raw.printable_area.some(point => !Array.isArray(point) ||
        point.length !== 2 || point.some(value => typeof value !== 'number' || !Number.isFinite(value)))))
    return { ok: false, error: 'invalid ordinary profile values' };
  const picker = raw.printer_picker;
  const selectedPrinterName = isRecord(raw.printer) ? raw.printer.name : undefined;
  const printers = includeCatalogues ? raw.printers as ProfileSnapshot['printers'] : undefined;
  const printerNames = printers ? new Set(printers.map((printer) => printer.name)) : null;
  if (!isRecord(picker) || !Array.isArray(picker.items) ||
      typeof picker.base_printer !== 'string' || !picker.base_printer ||
      !Array.isArray(picker.flows) || picker.flows.some(flow => !isRecord(flow) ||
        !(flow.actual === null || Number.isInteger(flow.actual)) || !Array.isArray(flow.choices) ||
        flow.choices.some(choice => !isRecord(choice) || !Number.isInteger(choice.value) ||
          typeof choice.label !== 'string' || !choice.label) ||
        new Set(flow.choices.map(choice => choice.value)).size !== flow.choices.length) ||
      typeof picker.selected_id !== 'string' || typeof picker.selected_variant !== 'string' ||
      !Array.isArray(picker.nozzle_diameters) || picker.nozzle_diameters.some((diameter) =>
        typeof diameter !== 'number' || !Number.isFinite(diameter) || diameter <= 0) ||
      !Array.isArray(picker.variants) || picker.items.some((item) =>
        !isRecord(item) || typeof item.id !== 'string' || !item.id ||
        typeof item.label !== 'string' || !item.label || typeof item.preset !== 'string' ||
        !item.preset || (printerNames !== null && !printerNames.has(item.preset))) || picker.variants.some((variant) =>
        !isRecord(variant) || typeof variant.value !== 'string' || !variant.value ||
        typeof variant.preset !== 'string' || !variant.preset || (printerNames !== null && !printerNames.has(variant.preset))) ||
      new Set(picker.items.map((item) => item.id)).size !== picker.items.length ||
      new Set(picker.variants.map((variant) => variant.value)).size !== picker.variants.length ||
      (picker.items.length > 0 &&
        !picker.items.some((item) => item.id === picker.selected_id && item.preset === selectedPrinterName)))
    return { ok: false, error: 'Invalid native printer picker' };
  const bedType = raw.bed_type;
  const modified = raw.modified_presets;
  if (!isRecord(modified) || ['printer', 'filament'].some(kind =>
    !Array.isArray(modified[kind]) || modified[kind].some(name => typeof name !== 'string' || !name)))
    return { ok: false, error: 'Invalid native modified preset projection' };
  if (!isRecord(bedType) || typeof bedType.supports_selection !== 'boolean' ||
      typeof bedType.default_value !== 'string' || bedType.default_value.length === 0 ||
      !Array.isArray(bedType.choices) || bedType.choices.some((choice) =>
        !isRecord(choice) || typeof choice.value !== 'string' || choice.value.length === 0 ||
        typeof choice.label !== 'string' || choice.label.length === 0) ||
      new Set(bedType.choices.map((choice) => choice.value)).size !== bedType.choices.length)
    return { ok: false, error: 'Invalid native bed type capabilities' };
  return {
    ok: true,
    printerPicker: {
      basePrinter: picker.base_printer,
      flows: picker.flows as Array<{ actual: number | null; choices: Array<{ value: number; label: string }> }>,
      nozzleDiameters: picker.nozzle_diameters as number[],
      items: picker.items.map((item) => ({ id: item.id as string, label: item.label as string, preset: item.preset as string })),
      selectedId: picker.selected_id,
      variants: picker.variants.map((variant) => ({ value: variant.value as string, preset: variant.preset as string })),
      selectedVariant: picker.selected_variant,
    },
    modifiedPresets: { printer: modified.printer as string[], filament: modified.filament as string[] },
    ...(includeCatalogues ? { printers: printers!, prints: raw.prints as ProfileSnapshot['prints'],
      filamentCatalog: raw.filament_catalog as ProfileSnapshot['filamentCatalog'] } : {}),
    printer: raw.printer as ProfileSnapshot['printer'],
    print: raw.print as ProfileSnapshot['print'],
    bedType: {
      supportsSelection: bedType.supports_selection,
      defaultValue: bedType.default_value,
      choices: bedType.choices.map((choice) => ({ value: choice.value as string, label: choice.label as string })),
    },
    ...(Array.isArray(raw.printable_area) ? { printable_area: raw.printable_area as Array<[number, number]> } : {}),
    ...(typeof raw.bed_model === 'string' ? { bed_model: raw.bed_model } : {}),
    ...(typeof raw.bed_texture === 'string' ? { bed_texture: raw.bed_texture } : {}),
    ...(raw.project_config && typeof raw.project_config === 'object'
      ? { project_config: raw.project_config as Record<string, string> } : {}),
    ...(raw.tooltip_defaults && typeof raw.tooltip_defaults === 'object'
      ? { tooltip_defaults: raw.tooltip_defaults as Record<string, string> } : {}),
  };
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') return undefined;
    result[key] = item;
  }
  return result;
}

const PRESET_DRAFT_EDITOR_SCALAR_TYPES: readonly PresetDraftEditorScalarType[] = [
  'float', 'int', 'bool', 'string', 'percent', 'float_or_percent', 'enum',
];
const PRESET_DRAFT_EDITOR_GUI_TYPES: readonly PresetDraftEditorGuiType[] = [
  'undefined', 'i_enum_open', 'f_enum_open', 'color', 'select_open', 'slider',
  'legend', 'one_string', 'plugin_picker', 'plugin_config', 'printer_agent_select',
];
const PRESET_DRAFT_EDITOR_NATIVE_TYPES: Record<PresetDraftEditorScalarType, string> = {
  float: 'floats', int: 'ints', bool: 'bools', string: 'strings', percent: 'percents',
  float_or_percent: 'floats_or_percents', enum: 'enums',
};

function isPresetDraftEditorValue(
  value: unknown,
  scalarType: PresetDraftEditorScalarType,
  nullable: boolean,
): value is PresetDraftEditorValue {
  if (value === null) return nullable;
  switch (scalarType) {
    case 'float':
    case 'percent':
      return typeof value === 'number' && Number.isFinite(value);
    case 'int':
    case 'enum':
      return typeof value === 'number' && Number.isSafeInteger(value) &&
        value >= -2_147_483_648 && value <= 2_147_483_647;
    case 'bool':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'float_or_percent':
      return isRecord(value) && Object.keys(value).length === 2 &&
        typeof value.value === 'number' && Number.isFinite(value.value) &&
        typeof value.percent === 'boolean';
  }
}

function normalizePresetDraftEditorBindings(
  raw: unknown,
  optionMetadata: Record<string, unknown>,
  sourceValues: Record<string, string>,
  effectiveValues: Record<string, string>,
): Record<string, PresetDraftEditorBinding> | undefined {
  if (!isRecord(raw)) return undefined;
  const result: Record<string, PresetDraftEditorBinding> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isRecord(value) ||
        typeof value.scalar_type !== 'string' ||
        !PRESET_DRAFT_EDITOR_SCALAR_TYPES.includes(value.scalar_type as PresetDraftEditorScalarType) ||
        !Number.isSafeInteger(value.index) || value.index !== 0 ||
        !Number.isSafeInteger(value.element_count) || (value.element_count as number) < 1 ||
        (value.index as number) >= (value.element_count as number) ||
        typeof value.nullable !== 'boolean' ||
        typeof value.gui_type !== 'string' ||
        !PRESET_DRAFT_EDITOR_GUI_TYPES.includes(value.gui_type as PresetDraftEditorGuiType) ||
        typeof value.gui_flags !== 'string' || typeof value.multiline !== 'boolean' ||
        typeof value.is_code !== 'boolean' || typeof value.readonly !== 'boolean' ||
        !Object.hasOwn(sourceValues, key) || !Object.hasOwn(effectiveValues, key))
      return undefined;

    const scalarType = value.scalar_type as PresetDraftEditorScalarType;
    const metadata = optionMetadata[key];
    if (!isRecord(metadata) || metadata.type !== PRESET_DRAFT_EDITOR_NATIVE_TYPES[scalarType] ||
        !isPresetDraftEditorValue(value.source_value, scalarType, value.nullable) ||
        !isPresetDraftEditorValue(value.effective_value, scalarType, value.nullable))
      return undefined;

    let enumOptions: PresetDraftEditorEnumOption[] | undefined;
    if (scalarType === 'enum') {
      if (!Array.isArray(value.enum_options) || value.enum_options.length === 0) return undefined;
      const names = new Set<string>();
      const enumValues = new Set<number>();
      enumOptions = [];
      for (const option of value.enum_options) {
        if (!isRecord(option) || !Number.isSafeInteger(option.value) ||
            (option.value as number) < -2_147_483_648 || (option.value as number) > 2_147_483_647 ||
            typeof option.name !== 'string' || !option.name || typeof option.label !== 'string' ||
            names.has(option.name) || enumValues.has(option.value as number))
          return undefined;
        names.add(option.name);
        enumValues.add(option.value as number);
        enumOptions.push({ value: option.value as number, name: option.name, label: option.label });
      }
      for (const enumValue of [value.source_value, value.effective_value])
        if (enumValue !== null && !enumValues.has(enumValue as number)) return undefined;
    } else if (Object.hasOwn(value, 'enum_options')) {
      return undefined;
    }

    result[key] = {
      scalarType, index: value.index as number, elementCount: value.element_count as number,
      nullable: value.nullable, guiType: value.gui_type as PresetDraftEditorGuiType,
      guiFlags: value.gui_flags, multiline: value.multiline, isCode: value.is_code,
      readOnly: value.readonly, sourceValue: value.source_value,
      effectiveValue: value.effective_value, ...(enumOptions ? { enumOptions } : {}),
    };
  }
  return result;
}

function normalizeEditorSelection(raw: unknown, kind: unknown, values: Record<string, string>,
  vectors: Record<string, PresetDraftEditorVector>): ConfigEditorSelection | undefined {
  const integer = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
  const nullableInteger = (v: unknown): v is number | null => v === null || integer(v);
  if (!isRecord(raw) || raw.kind !== kind || typeof raw.active_source !== 'boolean' ||
      !Array.isArray(raw.choices) || !Array.isArray(raw.nozzles) || !isRecord(raw.field_bindings)) return;
  const choices: ConfigEditorChoice[] = [];
  for (const choice of raw.choices) {
    if (!isRecord(choice) || typeof choice.id !== 'string' || !choice.id ||
        choices.some(c => c.id === choice.id) || typeof choice.label !== 'string' ||
        typeof choice.variant !== 'string' || !nullableInteger(choice.extruder_index) ||
        !nullableInteger(choice.extruder_type) || !nullableInteger(choice.flow_type) ||
        (kind === 'filament' ? choice.extruder_index !== null : choice.extruder_index === null) ||
        (kind === 'printer' && choice.flow_type !== 0 && choice.flow_type !== 1)) return;
    choices.push({ id: choice.id, label: choice.label, variant: choice.variant,
      extruderIndex: choice.extruder_index, extruderType: choice.extruder_type, flowType: choice.flow_type });
  }
  if (raw.first_choice_id !== (choices[0]?.id ?? null)) return;
  const nozzles: ConfigEditorSelection['nozzles'][number][] = [];
  for (const nozzle of raw.nozzles) {
    if (kind !== 'printer' || !isRecord(nozzle) || !integer(nozzle.extruder_index) ||
        nozzle.extruder_index !== nozzles.length) return;
    const hasChoices = choices.some(c => c.extruderIndex === nozzle.extruder_index);
    const validChoice = (id: unknown): id is string | null => (id === null && !hasChoices) ||
      choices.some(c => c.id === id && c.extruderIndex === nozzle.extruder_index);
    if (!validChoice(nozzle.default_choice_id) || !validChoice(nozzle.initial_choice_id)) return;
    nozzles.push({ extruderIndex: nozzle.extruder_index, defaultChoiceId: nozzle.default_choice_id,
      initialChoiceId: nozzle.initial_choice_id });
  }
  if (kind === 'printer' && (nozzles.length !== (vectors.nozzle_diameter?.indexCount ?? 0) ||
      choices.some(c => !nozzles.some(n => n.extruderIndex === c.extruderIndex)))) return;
  const fieldBindings: Record<string, ConfigEditorFieldBinding> = {};
  if (Object.keys(raw.field_bindings).length !== Object.keys(values).length) return;
  for (const [key, field] of Object.entries(raw.field_bindings)) {
    if (!Object.hasOwn(values, key) || !isRecord(field)) return;
    if (field.kind === 'shared') { fieldBindings[key] = { kind: 'shared' }; continue; }
    if (field.kind !== 'per_selection' || !Array.isArray(field.bindings) || field.bindings.length !== choices.length) return;
    const bindings: ConfigEditorElementBinding[] = [];
    for (const binding of field.bindings) {
      if (!isRecord(binding)) return;
      if (binding.kind === 'unavailable') bindings.push({ kind: 'unavailable' });
      else if (binding.kind === 'indexed' && integer(binding.index) && vectors[key] && binding.index < vectors[key].indexCount)
        bindings.push({ kind: 'indexed', index: binding.index });
      else return;
    }
    fieldBindings[key] = { kind: 'per_selection', bindings };
  }
  return { kind: kind as ConfigEditorSelection['kind'], activeSource: raw.active_source, choices,
    firstChoiceId: raw.first_choice_id as string | null, nozzles, fieldBindings };
}

function normalizeConfigEditorSnapshot(raw: unknown): ConfigEditorSnapshotResult {
  if (!isRecord(raw)) return { ok: false, error: 'invalid preset draft response', errorCode: 'invalid_response' };
  if (raw.ok !== true) {
    if (raw.ok !== false || typeof raw.error !== 'string')
      return { ok: false, error: 'invalid preset draft error response', errorCode: 'invalid_response' };
    return { ok: false, error: raw.error,
      ...(typeof raw.error_code === 'string' ? { errorCode: raw.error_code } : {}),
      ...(Number.isSafeInteger(raw.revision) ? { revision: raw.revision as number } : {}) };
  }
  if (typeof raw.canonical_name !== 'string' || !raw.canonical_name || !Number.isSafeInteger(raw.revision))
    return { ok: false, error: 'invalid preset draft identity', errorCode: 'invalid_response' };
  const projection = normalizeConfigEditorProjection(raw);
  return projection.ok ? { ...projection, canonicalName: raw.canonical_name, revision: raw.revision as number } : projection;
}

type ConfigEditorProjection = Omit<ConfigEditorSnapshot, 'canonicalName' | 'revision'>;
function normalizeConfigEditorProjection(raw: Record<string, unknown>): ConfigEditorProjection | PresetDraftError {
  const sourceValues = stringRecord(raw.source_values);
  const effectiveValues = stringRecord(raw.effective_values);
  if ((raw.kind !== 'printer' && raw.kind !== 'filament' && raw.kind !== 'print') ||
      !sourceValues || !effectiveValues || !isRecord(raw.option_metadata))
    return { ok: false, error: 'invalid preset draft snapshot', errorCode: 'invalid_response' };
  const optionMetadata: OptionMetadata = {};
  for (const [key, value] of Object.entries(raw.option_metadata)) {
    if (!isRecord(value) || typeof value.type !== 'string')
      return { ok: false, error: 'invalid preset draft option metadata', errorCode: 'invalid_response' };
    optionMetadata[key] = value as unknown as OptionMetadata[string];
  }
  const editorBindings: Record<string, PresetDraftEditorBinding> = {};
  const editorVectors: Record<string, PresetDraftEditorVector> = {};
  {
    if (!isRecord(raw.editor_vectors)) return { ok: false, error: 'invalid preset draft vectors', errorCode: 'invalid_response' };
    for (const [key, vector] of Object.entries(raw.editor_vectors)) {
      if (!isRecord(vector) || !Array.isArray(vector.source_values) || !Array.isArray(vector.effective_values) ||
          !Array.isArray(vector.override_values) || vector.override_values.length !== vector.index_count ||
          vector.override_values.some(entry => entry !== null && (!isRecord(entry) || Object.keys(entry).length !== 1 || !Object.hasOwn(entry, 'value'))) ||
          !Number.isSafeInteger(vector.index_count) || (vector.index_count as number) < 0)
        return { ok: false, error: 'invalid preset draft vector values', errorCode: 'invalid_response' };
      const overrideValues = vector.override_values as ConfigVectorOverride[];
      const overriddenValues = overrideValues.flatMap(entry => entry === null ? [] : [entry.value]);
      const type = vector.scalar_type;
      const point = (value: unknown): boolean => isRecord(value) && Object.keys(value).length === 2 &&
        typeof value.x === 'number' && Number.isFinite(value.x) && typeof value.y === 'number' && Number.isFinite(value.y);
      if (type === 'point' || type === 'points') {
        const expectedKey = type === 'point' ? 'extruder_offset' : 'extruder_printable_area';
        if (raw.kind !== 'printer' || key !== expectedKey || vector.nullable !== false ||
            !Object.hasOwn(sourceValues, key) || !Object.hasOwn(effectiveValues, key) ||
            optionMetadata[key]?.type !== (type === 'point' ? 'points' : 'unknown') ||
            ![...vector.source_values, ...vector.effective_values, ...overriddenValues].every(value => type === 'point' ? point(value) : Array.isArray(value) && value.every(point)) ||
            typeof vector.readonly !== 'boolean' || typeof vector.gui_type !== 'string' ||
            !PRESET_DRAFT_EDITOR_GUI_TYPES.includes(vector.gui_type as PresetDraftEditorGuiType) ||
            typeof vector.gui_flags !== 'string' || typeof vector.multiline !== 'boolean' || typeof vector.is_code !== 'boolean')
          return { ok: false, error: 'invalid preset draft coordinates', errorCode: 'invalid_response' };
        editorVectors[key] = { scalarType: type, sourceValues: vector.source_values as PresetDraftVectorValue[],
          effectiveValues: vector.effective_values as PresetDraftVectorValue[], overrideValues, indexCount: vector.index_count as number, nullable: false,
          readOnly: vector.readonly, guiType: vector.gui_type as PresetDraftEditorGuiType,
          guiFlags: vector.gui_flags, multiline: vector.multiline, isCode: vector.is_code };
      } else {
        // Reuse all existing scalar/enum metadata checks, including every
        // element. Native empty vectors stay empty rather than fabricating values.
        let normalized: PresetDraftEditorBinding | undefined;
        const values = [...vector.source_values, ...vector.effective_values, ...overriddenValues];
        const placeholder = type === 'string' ? '' : type === 'bool' ? false :
          type === 'float_or_percent' ? { value: 0, percent: false } :
          type === 'enum' && Array.isArray(vector.enum_options) ? vector.enum_options[0]?.value : 0;
        for (const value of values.length ? values : [placeholder]) {
          const bindings = normalizePresetDraftEditorBindings({ [key]: { ...vector,
            index: 0, element_count: 1, source_value: value, effective_value: value } },
            raw.option_metadata, sourceValues, effectiveValues);
          if (!bindings) return { ok: false, error: 'invalid preset draft vector element', errorCode: 'invalid_response' };
          normalized = bindings[key];
        }
        if (!normalized) return { ok: false, error: 'invalid preset draft vector', errorCode: 'invalid_response' };
        const { index: _index, elementCount: _count, sourceValue: _source, effectiveValue: _effective, ...metadata } = normalized;
        editorVectors[key] = { ...metadata, indexCount: vector.index_count as number, sourceValues: vector.source_values as PresetDraftEditorValue[],
          effectiveValues: vector.effective_values as PresetDraftEditorValue[], overrideValues };
        if ((vector.index_count as number) > 0 && vector.source_values.length && vector.effective_values.length) {
          editorBindings[key] = { ...normalized, elementCount: vector.index_count as number,
            sourceValue: vector.source_values[0] as PresetDraftEditorValue,
            effectiveValue: vector.effective_values[0] as PresetDraftEditorValue };
        }
      }
    }
  }
  const editorSelection = normalizeEditorSelection(raw.editor_selection, raw.kind, effectiveValues, editorVectors);
  if (!editorSelection) return { ok: false, error: 'invalid editor selection mapping', errorCode: 'invalid_response' };
  return { ok: true, sourceValues, effectiveValues,
    optionMetadata, editorBindings, editorVectors, editorSelection };
}

function normalizeScopedConfigEditor(raw: unknown, request: ScopedConfigEditorRequest): ScopedConfigEditorSnapshotResult {
  const invalid = (): PresetDraftError => ({ ok: false, error: 'invalid scoped editor response', errorCode: 'invalid_response' });
  if (!isRecord(raw)) return invalid();
  if (raw.ok === false && typeof raw.error === 'string') return { ok: false, error: raw.error,
    ...(typeof raw.error_code === 'string' ? { errorCode: raw.error_code } : {}) };
  if (raw.ok !== true || raw.version !== 1 || !Number.isSafeInteger(raw.revision) ||
      !Array.isArray(raw.targets) || !raw.targets.length || raw.targets.length !== request.targets.length) return invalid();
  const targets: ScopedConfigEditorTargetValues[] = [];
  let common: ConfigEditorProjection | undefined;
  const seen = new Set<string>();
  for (const [index, target] of raw.targets.entries()) {
    if (!isRecord(target) || !isRecord(target.target) || !['object', 'part'].includes(String(target.target.scope)) ||
        typeof target.target.id !== 'string' || !target.target.id || target.target.scope !== request.targets[index]?.scope ||
        target.target.id !== String(request.targets[index]?.id) || target.target.scope !== request.targets[0]?.scope ||
        seen.has(target.target.id)) return invalid();
    seen.add(target.target.id);
    const projection = normalizeConfigEditorProjection({ ...target, kind: 'print',
      editor_selection: raw.editor_selection, option_metadata: raw.option_metadata });
    if (!projection.ok) return projection;
    if (!Array.isArray(target.local_keys) || target.local_keys.some(key => typeof key !== 'string' ||
        !Object.hasOwn(projection.effectiveValues, key)) || new Set(target.local_keys).size !== target.local_keys.length ||
        !isRecord(target.source_scopes) || !isRecord(target.source_scopes.shared) || !isRecord(target.source_scopes.indexed)) return invalid();
    const shared: Record<string, ScopedConfigInheritedScope> = {};
    const indexed: Record<string, readonly ScopedConfigInheritedScope[]> = {};
    const targetScope = target.target.scope;
    const validScope = (scope: unknown): scope is ScopedConfigInheritedScope =>
      scope === 'preset' || scope === 'project' || (scope === 'object' && targetScope === 'part');
    for (const key of Object.keys(projection.effectiveValues)) {
      const field = projection.editorSelection.fieldBindings[key];
      const vector = projection.editorVectors[key];
      if (field.kind === 'per_selection' && vector) {
        const origins = target.source_scopes.indexed[key];
        if (!Array.isArray(origins) || origins.length !== vector.indexCount || !origins.every(validScope) ||
            vector.overrideValues.some(entry => entry !== null && entry.value === null) ||
            vector.overrideValues.some(entry => entry !== null) !== target.local_keys.includes(key)) return invalid();
        indexed[key] = origins;
      } else {
        const origin = target.source_scopes.shared[key];
        if (!validScope(origin)) return invalid();
        shared[key] = origin;
      }
    }
    if (Object.keys(shared).length !== Object.keys(target.source_scopes.shared).length ||
        Object.keys(indexed).length !== Object.keys(target.source_scopes.indexed).length) return invalid();
    common ??= projection;
    targets.push({ target: { scope: target.target.scope as 'object' | 'part', id: target.target.id },
      sourceValues: projection.sourceValues, effectiveValues: projection.effectiveValues,
      editorVectors: projection.editorVectors, editorBindings: projection.editorBindings,
      localKeys: target.local_keys as string[], sourceScopes: { shared, indexed } });
  }
  return { ok: true, revision: raw.revision as number, editorSelection: common!.editorSelection,
    optionMetadata: common!.optionMetadata, targets };
}

function normalizePresetDraftValues(raw: unknown): PresetDraftValues | PresetDraftError {
  const result = normalizeConfigEditorSnapshot(raw);
  if (!result.ok) return result;
  if (!isRecord(raw) || (raw.kind !== 'printer' && raw.kind !== 'filament') ||
      typeof raw.draft_exists !== 'boolean' || typeof raw.modified !== 'boolean')
    return { ok: false, error: 'invalid preset draft snapshot', errorCode: 'invalid_response' };
  if (!isRecord(raw.overrides)) return { ok: false, error: 'invalid preset draft overrides', errorCode: 'invalid_response' };
  const overrides: Record<string, string | readonly ConfigVectorOverride[]> = {};
  for (const [key, value] of Object.entries(raw.overrides)) {
    const vector = result.editorVectors[key];
    if (vector) {
      if (!Array.isArray(value) || value.length > vector.indexCount || !value.some(entry => entry !== null) ||
          JSON.stringify(value) !== JSON.stringify(vector.overrideValues.slice(0, value.length)))
        return { ok: false, error: 'invalid preset draft vector override', errorCode: 'invalid_response' };
      overrides[key] = value as ConfigVectorOverride[];
    } else if (typeof value === 'string') overrides[key] = value;
    else return { ok: false, error: 'invalid preset draft scalar override', errorCode: 'invalid_response' };
  }
  if (Object.entries(result.editorVectors).some(([key, vector]) =>
      vector.overrideValues.some(entry => entry !== null) && !Object.hasOwn(overrides, key)))
    return { ok: false, error: 'vector ownership is missing from preset overrides', errorCode: 'invalid_response' };
  if (!isRecord(raw.filament_override_context))
    return { ok: false, error: 'missing filament override context', errorCode: 'invalid_response' };
  const filamentOverrideContext: Record<string, readonly FilamentOverrideContext[]> = {};
  for (const [key, entries] of Object.entries(raw.filament_override_context)) {
    const vector = result.editorVectors[key];
    if (raw.kind !== 'filament' || !vector || !Array.isArray(entries) || entries.length !== vector.indexCount ||
        entries.some(entry => !isRecord(entry) || Object.keys(entry).length !== 3 ||
          typeof entry.visible !== 'boolean' || typeof entry.enabled !== 'boolean' ||
          (!entry.visible && entry.enabled) || !isPresetDraftEditorValue(entry.reference_value, vector.scalarType as PresetDraftEditorScalarType, true)))
      return { ok: false, error: 'invalid filament override context values', errorCode: 'invalid_response' };
    filamentOverrideContext[key] = entries.map(entry => ({ referenceValue: entry.reference_value,
      visible: entry.visible, enabled: entry.enabled }));
  }
  return { ...result, kind: raw.kind, draftExists: raw.draft_exists, modified: raw.modified, overrides, filamentOverrideContext };
}

function normalizePresetEditorCandidates(raw: unknown, canonicalName: string): readonly PresetEditorCandidate[] | PresetDraftError {
  if (!Array.isArray(raw))
    return { ok: false, error: 'missing preset editor candidates', errorCode: 'invalid_response' };
  const names = new Set<string>();
  const editorCandidates: PresetEditorCandidate[] = [];
  for (const candidate of raw) {
    if (!isRecord(candidate) || typeof candidate.canonical_name !== 'string' || !candidate.canonical_name ||
        typeof candidate.label !== 'string' || !candidate.label || typeof candidate.compatible !== 'boolean' ||
        typeof candidate.is_project_embedded !== 'boolean' || typeof candidate.is_user !== 'boolean' || typeof candidate.modified !== 'boolean' || names.has(candidate.canonical_name))
      return { ok: false, error: 'invalid preset editor candidate', errorCode: 'invalid_response' };
    names.add(candidate.canonical_name);
    editorCandidates.push({ canonicalName: candidate.canonical_name, label: candidate.label,
      isProjectEmbedded: candidate.is_project_embedded, isUser: candidate.is_user, compatible: candidate.compatible, modified: candidate.modified });
  }
  if (!names.has(canonicalName))
    return { ok: false, error: 'preset editor target is missing from candidates', errorCode: 'invalid_response' };
  return editorCandidates;
}

function normalizePresetDraftSnapshot(raw: unknown): PresetDraftSnapshotResult {
  const values = normalizePresetDraftValues(raw);
  if (!values.ok) return values;
  const editorCandidates = normalizePresetEditorCandidates(isRecord(raw) ? raw.editor_candidates : undefined, values.canonicalName);
  if (!Array.isArray(editorCandidates)) return editorCandidates as PresetDraftError;
  return { ...values, editorCandidates };
}

function normalizePresetDraftMutation(raw: unknown, target: PresetDraftMutationRequest): PresetDraftMutationResult {
  const snapshot = normalizePresetDraftValues(raw);
  if (!snapshot.ok) return snapshot;
  if (!isRecord(raw)) return { ok: false, error: 'invalid preset draft mutation response', errorCode: 'invalid_response' };
  const update = raw.editor_candidates;
  if (!isRecord(update) || (update.kind !== 'unchanged' && update.kind !== 'replace') ||
      (update.kind === 'unchanged' && Object.keys(update).some(key => key !== 'kind')) ||
      (update.kind === 'replace' && Object.keys(update).some(key => key !== 'kind' && key !== 'items')))
    return { ok: false, error: 'invalid preset editor candidate update', errorCode: 'invalid_response' };
  const items = update.kind === 'replace' ? normalizePresetEditorCandidates(update.items, snapshot.canonicalName) : [];
  if (!Array.isArray(items)) return items as PresetDraftError;
  const editorCandidates = update.kind === 'replace' ? { kind: 'replace' as const, items } : { kind: 'unchanged' as const };
  if (update.kind === 'unchanged' && (snapshot.kind !== target.kind || snapshot.canonicalName !== target.canonicalName))
    return { ok: false, error: 'unchanged preset editor candidates cannot change target', errorCode: 'invalid_response' };
  const projectionKind = raw.projection_kind;
  if (projectionKind !== 'full' && projectionKind !== 'ordinary-edit')
    return { ok: false, error: 'invalid preset draft projection kind', errorCode: 'invalid_response' };
  if (projectionKind === 'ordinary-edit' && (snapshot.kind !== 'filament' || update.kind !== 'unchanged' ||
      (target.action !== 'set' && target.action !== 'set-element')))
    return { ok: false, error: 'invalid ordinary preset draft receipt', errorCode: 'invalid_response' };
  const profile = isRecord(raw.profile_snapshot) ? (projectionKind === 'full'
    ? normalizeProfileSnapshot(raw.profile_snapshot) : normalizeProfileSnapshot(raw.profile_snapshot, false)) :
    { ok: false as const, error: 'missing preset draft profile snapshot' };
  if (!profile.ok) return { ok: false, error: profile.error, errorCode: 'invalid_response' };
  const filamentSession = projectionKind === 'full' ? normalizeFilamentSessionResult(raw.filament_session)
    : normalizeFilamentSessionResult(raw.filament_session, false);
  if (!filamentSession.ok) return { ok: false, error: 'invalid preset draft filament receipt', errorCode: 'invalid_response' };
  const plateSession = normalizePlateMutationResult(raw.plate_session);
  if (!plateSession.ok) return { ok: false, error: plateSession.error ?? 'invalid preset draft plate receipt', errorCode: 'invalid_response' };
  let historyStatus: HistoryStatus;
  try { historyStatus = normalizeHistoryStatus(raw.history_status); }
  catch { return { ok: false, error: 'invalid preset draft history status', errorCode: 'invalid_response' }; }
  const nativeScopedConfig = normalizeNativeScopedConfigTransport(raw.native_scoped_config);
  if (raw.history_entry_delta !== 1 || !Number.isSafeInteger(raw.revision_before) ||
      !Number.isSafeInteger(raw.revision_after) || (raw.revision_before as number) < 0 ||
      raw.revision_after !== (raw.revision_before as number) + 1 || raw.revision_after !== historyStatus.revision ||
      snapshot.revision !== raw.revision_after || typeof raw.dirty !== 'boolean' ||
      !Array.isArray(raw.affected_plate_ids) ||
      !raw.affected_plate_ids.every((id) => typeof id === 'string' && id.length > 0) ||
      raw.all_plate_results_invalidated !== true || !nativeScopedConfig || nativeScopedConfig.kind !== 'full' ||
      nativeScopedConfig.revision !== historyStatus.revision ||
      filamentSession.revisions.session !== historyStatus.revision ||
      filamentSession.revisions.project !== historyStatus.revision)
    return { ok: false, error: 'invalid preset draft mutation receipt', errorCode: 'invalid_response' };
  return { ...snapshot, editorCandidates, projectionKind, historyEntryDelta: 1, revisionBefore: raw.revision_before as number,
    revisionAfter: raw.revision_after as number, dirty: raw.dirty,
    affectedPlateIds: raw.affected_plate_ids as string[], allPlateResultsInvalidated: true,
    plateSession, filamentSession, historyStatus, nativeScopedConfig, profileSnapshot: profile } as Extract<PresetDraftMutationResult, { ok: true }>;
}

function normalizePrinterTransition(raw: unknown, kind: 'select-printer-with-remembered-rack' | 'set-toolhead-diameter' | 'set-project-flow' | 'synchronize-printer'): PrinterTransitionResult {
  const invalid = (error: string): PrinterTransitionResult => ({
    ok: false, error, errorCode: 'invalid_response',
  });
  if (!isRecord(raw)) return invalid('invalid Printer transition response');
  if (raw.ok !== true) {
    return typeof raw.error === 'string'
      ? { ok: false, error: raw.error,
        ...(typeof raw.error_code === 'string' ? { errorCode: raw.error_code } : {}),
        ...(Number.isSafeInteger(raw.revision) ? { revision: raw.revision as number } : {}) }
      : invalid('invalid Printer transition error response');
  }
  const profile = isRecord(raw.profile_snapshot)
    ? normalizeProfileSnapshot(raw.profile_snapshot) : { ok: false as const, error: 'missing Printer transition profile snapshot' };
  if (!profile.ok) return invalid(profile.error ?? 'invalid Printer transition profile snapshot');
  const filamentSession = normalizeFilamentSessionResult(raw.filament_session);
  if (!filamentSession.ok) return invalid(filamentSession.error ?? 'invalid Printer transition filament session');
  const plateSession = normalizePlateMutationResult(raw.plate_session);
  if (!plateSession.ok) return invalid(plateSession.error ?? 'invalid Printer transition plate receipt');
  let historyStatus: HistoryStatus;
  try { historyStatus = normalizeHistoryStatus(raw.history_status); }
  catch { return invalid('invalid Printer transition history status'); }
  const nativeScopedConfig = normalizeNativeScopedConfigTransport(raw.native_scoped_config);
  const mutation = isRecord(raw.mutation) ? raw.mutation : undefined;
  if (!nativeScopedConfig || nativeScopedConfig.kind !== 'full' ||
      nativeScopedConfig.revision !== historyStatus.revision ||
      filamentSession.revisions.session !== historyStatus.revision ||
      filamentSession.revisions.project !== historyStatus.revision ||
      !mutation || mutation.kind !== kind ||
      mutation.history_entry_delta !== 1 || !Number.isSafeInteger(mutation.revision_before) ||
      !Number.isSafeInteger(mutation.revision_after) || mutation.revision_after !== historyStatus.revision ||
      mutation.revision_after !== (mutation.revision_before as number) + 1 ||
      typeof mutation.dirty !== 'boolean' || mutation.dirty !== historyStatus.dirty ||
      mutation.all_plate_results_invalidated !== true || !Array.isArray(mutation.affected_plate_ids) ||
      !mutation.affected_plate_ids.every((id) => typeof id === 'string' && id.length > 0) ||
      new Set(mutation.affected_plate_ids).size !== mutation.affected_plate_ids.length)
    return invalid('invalid Printer transition commit receipt');
  const affectedPlateIds = mutation.affected_plate_ids as string[];
  if (JSON.stringify(affectedPlateIds) !== JSON.stringify(plateSession.affectedPlateIds ?? []))
    return invalid('Printer transition affected-plate receipt mismatch');
  return {
    ok: true,
    profileSnapshot: profile,
    filamentSession,
    plateSession,
    historyStatus,
    nativeScopedConfig,
    mutation: {
      kind,
      historyEntryDelta: 1,
      revisionBefore: mutation.revision_before as number,
      revisionAfter: mutation.revision_after as number,
      dirty: mutation.dirty,
      allPlateResultsInvalidated: true,
      affectedPlateIds,
    },
  };
}

/** Model writes always carry the full native plate invalidation receipt. */
function normalizeModelPlateMutation(raw: unknown): ModelPlateSessionMutation | { ok: false; error: string } {
  const result = normalizePlateMutationResult(raw);
  if (!result.ok) return { ok: false, error: result.error ?? 'invalid model plate mutation response' };
  const { inputRevisions, affectedPlateIdsBefore, affectedPlateIdsAfter, affectedPlateIds, dirtyReasons, nativeScopedConfig } = result;
  if (!inputRevisions || !affectedPlateIdsBefore || !affectedPlateIdsAfter || !affectedPlateIds || !dirtyReasons ||
      !nativeScopedConfig || nativeScopedConfig.kind !== 'full' || !isRecord(raw) || !isRecord(raw.input_revisions) ||
      Object.values(raw.input_revisions).some(revision => normalizeCount(revision) === null) ||
      result.plates.some(plate => !(plate.plateId in inputRevisions)))
    return { ok: false, error: 'incomplete model plate mutation response' };
  return { ...result, inputRevisions, affectedPlateIdsBefore, affectedPlateIdsAfter, affectedPlateIds, dirtyReasons, nativeScopedConfig };
}

function modelCounts(value: Record<string, unknown>, ...keys: string[]): boolean {
  return keys.every(key => normalizeCount(value[key]) !== null);
}

function modelIds(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(id => normalizeCount(id) !== null && id > 0);
}

function heightRangeBounds(value: unknown): value is HeightRangeBounds {
  return isRecord(value) && typeof value.min === 'number' && Number.isFinite(value.min) &&
    typeof value.max === 'number' && Number.isFinite(value.max);
}

function heightRangeRow(value: unknown): boolean {
  return isRecord(value) && heightRangeBounds(value) && Number.isSafeInteger(value.revision) &&
    isRecord(value.values) && Object.values(value.values).every(option => typeof option === 'string');
}

function modelStructure(value: unknown): boolean {
  return Array.isArray(value) && value.every(object => isRecord(object) &&
    (object.hasVariableLayerHeight === undefined || object.hasVariableLayerHeight === true) &&
    modelCounts(object, 'id', 'index', 'instanceCount') && object.id !== 0 && typeof object.name === 'string' &&
    (object.heightRanges === undefined || (Array.isArray(object.heightRanges) && object.heightRanges.every(heightRangeRow))) &&
    typeof object.printable === 'boolean' && typeof object.autoDrop === 'boolean' && typeof object.isCut === 'boolean' && Array.isArray(object.volumes) && object.volumes.every(volume =>
      isRecord(volume) && modelCounts(volume, 'id', 'index') && volume.id !== 0 && typeof volume.name === 'string' &&
      ['model_part', 'negative_volume', 'parameter_modifier', 'support_blocker', 'support_enforcer'].includes(volume.type as string) &&
      (volume.cutConnector === undefined || volume.cutConnector === true) &&
      typeof volume.isSplittable === 'boolean' &&
      (volume.meshWarning === undefined || (isRecord(volume.meshWarning) && modelCounts(volume.meshWarning, 'openEdges', 'repairedErrors')))) &&
    Array.isArray(object.instances) && object.instanceCount === object.instances.length && object.instances.every(instance =>
      isRecord(instance) && modelCounts(instance, 'id', 'index') && instance.id !== 0 && typeof instance.printable === 'boolean'));
}

/** Validate the success envelope before exposing any model or plate state. */
function normalizeStructuralResult<T extends ModelMutationResult>(
  raw: unknown,
  validDetails: (value: Record<string, unknown>) => boolean = () => true,
): T {
  if (!isRecord(raw)) return { ok: false, error: 'invalid model mutation response' } as T;
  if (raw.ok !== true)
    return { ok: false, error: typeof raw.error === 'string' ? raw.error : 'model mutation failed' } as T;
  const plateSession = normalizeModelPlateMutation(raw.plate_session);
  if (!plateSession.ok) return plateSession as T;
  if (!validDetails(raw)) return { ok: false, error: 'invalid model mutation details' } as T;
  const { plate_session: _plateSession, ...details } = raw;
  return { ...details, ok: true, plateSession } as T;
}

function normalizeLoadModelResult(raw: unknown): LoadModelResult {
  return normalizeStructuralResult<LoadModelResult>(raw, value => modelCounts(value, 'objects', 'instances'));
}

function normalizeDeleteResult(raw: unknown): DeleteObjectsResult & DeleteVolumesResult {
  return normalizeStructuralResult<DeleteObjectsResult>(raw, value => modelCounts(value, 'objects', 'deleted'));
}

function normalizeClearResult(raw: unknown): ClearModelResult {
  return normalizeStructuralResult<ClearModelResult>(raw);
}

function historyFailure(raw: unknown, fallback: string): never {
  const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const error = value.error;
  const message = typeof error === 'string' ? error
    : error && typeof error === 'object' && typeof (error as Record<string, unknown>).message === 'string'
      ? String((error as Record<string, unknown>).message) : fallback;
  throw new Error(message);
}

function validHistorySessionId(value: unknown): value is string {
  return typeof value === 'string' && /^hs-[1-9][0-9]{0,19}$/.test(value)
    && BigInt(value.slice(3)) <= 18446744073709551615n;
}

function normalizeHistoryStatus(raw: unknown): HistoryStatus {
  if (!raw || typeof raw !== 'object') return historyFailure(raw, 'invalid history status');
  const value = raw as Record<string, unknown>;
  if ('error' in value) return historyFailure(raw, 'invalid history status');
  const invalid = (): never => { throw new Error('invalid history status'); };
  const isInteger = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  const bool = (key: string): boolean => typeof value[key] === 'boolean' ? value[key] as boolean : invalid();
  const integer = (key: string): number => isInteger(value[key]) ? value[key] as number : invalid();
  const entries = (key: string): HistoryStatus['undoEntries'] => {
    if (!Array.isArray(value[key])) return invalid();
    const ids = new Set<string>();
    return value[key].map((item: unknown) => {
      if (!isRecord(item) || typeof item.id !== 'string' || !item.id || ids.has(item.id) ||
          typeof item.label !== 'string' || item.category !== 'project') return invalid();
      ids.add(item.id);
      return { id: item.id, label: item.label, category: 'project' as const };
    });
  };
  const nullableId = (key: string): string | null => value[key] === null ? null
    : typeof value[key] === 'string' && value[key] ? value[key] as string : invalid();
  const undoEntries = entries('undoEntries'), redoEntries = entries('redoEntries');
  if (bool('canUndo') !== (undoEntries.length > 0) || bool('canRedo') !== (redoEntries.length > 0) ||
      undoEntries.some(entry => redoEntries.some(redo => redo.id === entry.id))) invalid();
  for (const [key, list] of [['undoLabel', undoEntries], ['redoLabel', redoEntries]] as const) {
    if (list.length ? value[key] !== list[0].label : value[key] !== null && value[key] !== undefined) invalid();
  }
  let editingSession: HistoryStatus['editingSession'] = null;
  if (value.editingSession !== null) {
    const session = value.editingSession;
    if (!isRecord(session) || !validHistorySessionId(session.id) || !isInteger(session.entryTimestamp) ||
        typeof session.hasEffectiveCommit !== 'boolean') return invalid();
    editingSession = { id: session.id, entryTimestamp: session.entryTimestamp, hasEffectiveCommit: session.hasEffectiveCommit };
  }
  const floor = value.navigationFloor;
  if (editingSession === null ? floor !== null : !isInteger(floor) || floor < editingSession.entryTimestamp || floor > integer('cursor')) invalid();
  if (editingSession && (floor === integer('cursor')) !== (undoEntries.length === 0)) invalid();
  if (value.savedCheckpoint !== null && !isInteger(value.savedCheckpoint)) invalid();
  const saved = value.savedCheckpoint;
  const revision = integer('revision');
  let nativeScopedConfig: NativeScopedConfigTransport | undefined;
  if (value.native_scoped_config !== undefined) {
    nativeScopedConfig = normalizeNativeScopedConfigTransport(value.native_scoped_config) ?? undefined;
    if (!nativeScopedConfig || nativeScopedConfig.revision !== revision)
      throw new Error('invalid history scoped configuration transport');
  }
  return {
    canUndo: bool('canUndo'), canRedo: bool('canRedo'),
    ...(typeof value.undoLabel === 'string' ? { undoLabel: value.undoLabel } : {}),
    ...(typeof value.redoLabel === 'string' ? { redoLabel: value.redoLabel } : {}),
    undoEntries, redoEntries, editingSession, navigationFloor: floor as number | null,
    cursor: integer('cursor'),
    savedCheckpoint: saved === null ? null : typeof saved === 'number' && Number.isSafeInteger(saved) ? saved : null,
    savedCheckpointEvicted: bool('savedCheckpointEvicted'), dirty: bool('dirty'),
    bytesUsed: integer('bytesUsed'), byteBudget: integer('byteBudget'), disabled: bool('disabled'),
    evictedEntryCount: integer('evictedEntryCount'),
    lastEvictedEntryId: nullableId('lastEvictedEntryId'),
    oldestRetainedEntryId: nullableId('oldestRetainedEntryId'),
    oversizedEntryRetained: bool('oversizedEntryRetained'),
    activeTransactionId: nullableId('activeTransactionId'),
    revision,
    ...(nativeScopedConfig ? { nativeScopedConfig } : {}),
  };
}

function normalizeHistoryRestore(raw: unknown): RestoreResult {
  if (!raw || typeof raw !== 'object') return historyFailure(raw, 'invalid history restore response');
  const value = raw as Record<string, unknown>;
  // Restore failures are deliberately data, not thrown protocol errors.  The
  // Worker has preserved the old model/cursor and callers may retry after a
  // transient parse, memory, or validation failure.
  if (value.ok === false && value.error && typeof value.error === 'object') {
    const error = value.error as Record<string, unknown>;
    if (typeof error.message === 'string' && typeof error.code === 'string' &&
        typeof error.retryable === 'boolean') {
      return {
        ok: false,
        error: {
          code: error.code as import('./history').HistoryErrorCode,
          message: error.message,
          retryable: error.retryable,
          ...(typeof error.transactionId === 'string' ? { transactionId: error.transactionId } : {}),
        },
        ...(value.status ? { status: normalizeHistoryStatus(value.status) } : {}),
      };
    }
  }
  if (value.ok !== true) return historyFailure(raw, 'history restore failed');
  if (!value.context || typeof value.context !== 'object' || !value.status)
    return historyFailure(raw, 'invalid history restore response');
  const nativeScopedConfig = normalizeNativeScopedConfigTransport(value.native_scoped_config);
  if (!nativeScopedConfig || nativeScopedConfig.kind !== 'full')
    return historyFailure(raw, 'invalid history scoped configuration transport');
  const status = normalizeHistoryStatus(value.status);
  if (nativeScopedConfig.revision !== status.revision)
    return historyFailure(raw, 'history scoped configuration revision mismatch');
  const impact = normalizeRestoreImpact(value.impact);
  if (!impact) return historyFailure(raw, 'invalid history restore impact');
  const sceneDelta = normalizeSceneDelta(value.scene_delta);
  if (!sceneDelta) return historyFailure(raw, 'invalid history scene delta');
  let profileSnapshot: ProfileSnapshot | undefined;
  if (value.profile_snapshot !== undefined) {
    if (!isRecord(value.profile_snapshot)) return historyFailure(raw, 'invalid history profile snapshot');
    const profile = normalizeProfileSnapshot(value.profile_snapshot);
    if (!profile.ok) return historyFailure(raw, 'invalid history profile snapshot');
    profileSnapshot = profile;
  }
  if ((impact.profileSelection || impact.presetDrafts) && !profileSnapshot)
    return historyFailure(raw, 'history Printer/Process restore omitted its profile snapshot');
  if (!Array.isArray(value.affected_plate_ids) ||
      !(value.affected_plate_ids as unknown[]).every((id) => typeof id === 'string' && id.length > 0) ||
      new Set(value.affected_plate_ids as string[]).size !== value.affected_plate_ids.length)
    return historyFailure(raw, 'invalid history affected plate IDs');
  const affectedPlateIds = value.affected_plate_ids as string[];
  const context = normalizeHistoryContext(value.context);
  if (!context || (impact.plateSession && !context.plateSession))
    return historyFailure(raw, 'invalid history plate session context');
  return {
    ok: true,
    context,
    nativeScopedConfig,
    status,
    ...(typeof value.entryId === 'string' ? { entryId: value.entryId } : {}),
    ...(profileSnapshot ? { profileSnapshot } : {}),
    impact,
    affectedPlateIds,
    sceneDelta,
  };
}

export function normalizeRestoreImpact(raw: unknown): import('./history').RestoreImpact | undefined {
  if (!isRecord(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (value.version !== 1 || (value.model !== 'delta' && value.model !== 'none') ||
      typeof value.plateSession !== 'boolean' || typeof value.filamentRack !== 'boolean' ||
      typeof value.presetDrafts !== 'boolean' ||
      typeof value.profileSelection !== 'boolean' ||
      typeof value.nativeScopedConfig !== 'boolean' || typeof value.selectionContext !== 'boolean' ||
      typeof value.primeTower !== 'boolean' ||
      (value.preview !== 'all' && value.preview !== 'current-plate')) return undefined;
  return value as unknown as import('./history').RestoreImpact;
}

export function normalizeSceneDelta(raw: unknown): import('./history').SceneDelta | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  const nativeIds = (key: string): number[] | undefined => {
    const ids = value[key];
    if (!Array.isArray(ids) || !ids.every((id) => Number.isSafeInteger(id) && (id as number) > 0)) return undefined;
    const normalized = ids as number[];
    return new Set(normalized).size === normalized.length ? normalized : undefined;
  };
  const objectIds = nativeIds('object_ids');
  const volumeIds = nativeIds('volume_ids');
  const instanceIds = nativeIds('instance_ids');
  const objectOrder = nativeIds('object_order');
  const retainedRendererObjectIds = value.retained_renderer_object_ids === undefined
    ? undefined : nativeIds('retained_renderer_object_ids');
  if (value.version !== 1 || !objectIds || !volumeIds || !instanceIds || !objectOrder ||
      !Array.isArray(value.plate_ids) ||
      !value.plate_ids.every((id) => typeof id === 'string' && id.length > 0) ||
      new Set(value.plate_ids).size !== value.plate_ids.length) return undefined;
  if (value.retained_renderer_object_ids !== undefined && (!retainedRendererObjectIds ||
      retainedRendererObjectIds.some((id) => !objectIds.includes(id) || !objectOrder.includes(id)))) return undefined;
  let retainedVolumeTransforms: import('./history').SceneDelta['retainedVolumeTransforms'];
  if (value.retained_volume_transforms !== undefined) {
    if (!Array.isArray(value.retained_volume_transforms)) return undefined;
    const transforms = value.retained_volume_transforms.map((item) => {
      if (!item || !Number.isSafeInteger(item.volume_id) || item.volume_id <= 0) return null;
      const transform = normalizeModelTransform(item.transform);
      return transform ? { volumeId: item.volume_id as number, transform } : null;
    });
    if (transforms.some((item) => item === null)) return undefined;
    retainedVolumeTransforms = transforms as NonNullable<typeof transforms[number]>[];
    if (new Set(retainedVolumeTransforms.map((item) => item.volumeId)).size !== retainedVolumeTransforms.length ||
        retainedVolumeTransforms.some((item) => !volumeIds.includes(item.volumeId))) return undefined;
  }
  if (retainedRendererObjectIds?.length && !retainedVolumeTransforms?.length) return undefined;
  return { version: 1, objectIds, volumeIds, instanceIds,
    ...(retainedRendererObjectIds ? { retainedRendererObjectIds } : {}),
    ...(retainedVolumeTransforms ? { retainedVolumeTransforms } : {}),
    plateIds: value.plate_ids as string[], objectOrder };
}

const clientAdmissionChecks = new WeakMap<SlicerClient,
  (observedEpoch: string) => Promise<Record<string, unknown>>>();

/** Worker-only dispatcher which applies the authoritative serial bridge gate. */
function requireAbsoluteFilesystemPath(path: string): string {
  if (typeof path !== 'string' || !path.startsWith('/'))
    throw new Error('filesystem path must be absolute');
  const normalized = path.replace(/\/{2,}/g, '/');
  return normalized.length > 1 ? normalized.replace(/\/$/, '') : '/';
}

function filesystemChildPath(directory: string, name: string): string {
  return directory === '/' ? `/${name}` : `${directory}/${name}`;
}

export async function dispatchClientRequest(
  client: SlicerClient, operation: string, args: unknown[],
  observedSerialEpoch: string, restricted: boolean,
): Promise<unknown> {
  if (restricted) {
    const check = clientAdmissionChecks.get(client);
    if (check) {
      const admitted = await check(observedSerialEpoch);
      if (admitted.ok !== true) {
        if (operation === 'openHistorySession' || operation === 'closeHistorySession')
          return historyFailure(admitted, 'history session admission failed');
        return admitted;
      }
    }
  }
  const method = (client as unknown as Record<string, (...values: unknown[]) => unknown>)[operation];
  if (typeof method !== 'function') throw new Error(`unknown op: ${operation}`);
  return method.apply(client, args);
}

export function createClient(
  moduleFactory: OrcaModuleFactory,
  onBridgeProgress?: (percent: number, text: string) => void,
  beforeInit?: (module: OrcaModule, activation: ProfileActivation | null) => Promise<void>,
  onBridgeProjectClosed?: ProjectClosedCallback,
  onRuntimeState?: (state: { threaded: boolean; serialTerminalEpoch: string }) => void,
  beforeCatalogue?: (module: OrcaModule) => Promise<void>,
  userPresets?: UserPresetStorage,
): SlicerClient {
  let geometrySession = crypto.randomUUID();
  let catalogueOpening = false;
  let preparedActivation: ProfileActivation | null = null;
  let modulePromise: Promise<OrcaModule> | null = null;
  // beforeInit (profile installation in the worker) runs once per client:
  // React StrictMode double-mounts the boot effect in dev, sending init
  // twice — the second call must not re-fetch/re-install profiles. A rejected
  // install clears the memo so a later init can retry.
  let beforeInitPromise: Promise<void> | null = null;
  const progressListeners = new Set<(percent: number, text: string) => void>();
  type TaskMessage = {
    type: 'progress' | 'task-terminal' | 'slice-diagnostics'; sequence: string; task_id: string; kind: string;
    plate_id?: string; entry_incarnation?: string; percent?: number; text?: string;
    terminal?: string; result?: unknown;
    input_revision?: number; phase?: SliceDiagnosticEvent['phase']; diagnostics?: unknown;
  };
  const pendingSliceTasks = new Map<string, {
    plateId: string; incarnation: string;
    resolve: (result: SliceResultStatus) => void;
    onDiagnostics?: (event: SliceDiagnosticEvent) => void;
  }>();
  const earlySliceDiagnostics = new Map<string, SliceDiagnosticEvent[]>();
  let sliceDiagnosticAdmission = false;
  const terminalSliceResults = new Map<string, SliceResultStatus>();
  let arrangementTaskId: string | undefined;
  let arrangementAdmission = false;
  let arrangementProgress: ((percent: number, text: string) => void) | undefined;
  let resolveArrangement: ((result: ArrangementResult) => void) | undefined;
  const earlyArrangementResults = new Map<string, ArrangementResult>();
  let lastTaskMessageSequence = 0n;
  let asyncWake: { buffer: SharedArrayBuffer; byteOffset: number; sequence: number } | undefined;
  let asyncWakeTimer: ReturnType<typeof setInterval> | undefined;
  let activeModule: OrcaModule | undefined;
  let drainingTaskMessages = false;
  let taskDrainRequested = false;
  let runtimeThreaded: boolean | undefined;
  let serialTerminalEpoch = 0n;
  let serialSliceAdmissionInProgress = false;
  const realProjectProfileCalls: Array<{
    operation: string;
    wallMs: number;
    inputJsonBytes: number;
    outputJsonBytes: number;
  }> | null = REAL_PROJECT_PROFILE_BUILD ? [] : null;

  function currentJsHeapBytes(): number | undefined {
    const memory = (performance as Performance & {
      memory?: { usedJSHeapSize?: unknown };
    }).memory;
    const bytes = memory?.usedJSHeapSize;
    return typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 ? bytes : undefined;
  }

  function callProfiledJson(
    wasm: OrcaModule,
    name: string,
    argTypes: string[],
    args: unknown[],
  ): unknown {
    if (!REAL_PROJECT_PROFILE_BUILD) return callJson(wasm, name, argTypes, args);
    const startedAt = performance.now();
    const result = callJson(wasm, name, argTypes, args);
    const encoder = new TextEncoder();
    const inputJsonBytes = args.reduce<number>((total, value) =>
      total + (typeof value === 'string' ? encoder.encode(value).byteLength : 0), 0);
    const outputJsonBytes = encoder.encode(JSON.stringify(result)).byteLength;
    realProjectProfileCalls!.push({
      operation: name,
      wallMs: performance.now() - startedAt,
      inputJsonBytes,
      outputJsonBytes,
    });
    if (realProjectProfileCalls!.length > 64) realProjectProfileCalls!.shift();
    return result;
  }

  function handleTaskMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const message = raw as Partial<TaskMessage>;
    if (typeof message.sequence !== 'string' || typeof message.task_id !== 'string' ||
        typeof message.kind !== 'string' ||
        (message.type !== 'progress' && message.type !== 'task-terminal' && message.type !== 'slice-diagnostics')) return;
    let sequence: bigint;
    try { sequence = BigInt(message.sequence); } catch { return; }
    if (sequence <= lastTaskMessageSequence) return;
    lastTaskMessageSequence = sequence;

    if (message.type === 'slice-diagnostics') {
      const pending = pendingSliceTasks.get(message.task_id);
      if (message.kind !== 'slice' ||
          (pending ? message.plate_id !== pending.plateId || message.entry_incarnation !== pending.incarnation : !sliceDiagnosticAdmission) ||
          typeof message.plate_id !== 'string' || !Number.isSafeInteger(message.input_revision) ||
          !['validation', 'processing', 'slicing'].includes(message.phase ?? '')) return;
      const event: SliceDiagnosticEvent = { taskId: message.task_id, plateId: message.plate_id,
        inputRevision: message.input_revision!, phase: message.phase!, diagnostics: normalizeSliceDiagnostics(message.diagnostics) };
      if (pending) pending.onDiagnostics?.(event);
      else earlySliceDiagnostics.set(message.task_id, [...(earlySliceDiagnostics.get(message.task_id) ?? []), event]);
      return;
    }

    if (message.kind === 'arrange') {
      if (message.task_id !== arrangementTaskId && !arrangementAdmission) return;
      if (message.type === 'progress') {
        if (typeof message.percent === 'number' && typeof message.text === 'string')
          arrangementProgress?.(message.percent, message.text);
      } else {
        const result = normalizeArrangementResult(message.result);
        if (resolveArrangement && message.task_id === arrangementTaskId) resolveArrangement(result);
        else earlyArrangementResults.set(message.task_id, result);
      }
      return;
    }

    const pending = pendingSliceTasks.get(message.task_id);
    const identityMatches = message.kind !== 'slice' ||
      (pending !== undefined && message.plate_id === pending.plateId &&
        message.entry_incarnation === pending.incarnation) ||
      (pending === undefined && message.type === 'task-terminal') ||
      (!runtimeThreaded && serialSliceAdmissionInProgress);
    if (!identityMatches) return;
    if (message.type === 'progress') {
      // A slice record without the currently accepted task identity is a late
      // delivery from a superseded task. The serial producer is the one
      // exception: Print::process() and its callbacks run before the accepted
      // envelope returns, so that admission window is explicitly tracked.
      if (message.kind === 'slice' && pending === undefined &&
          (runtimeThreaded || !serialSliceAdmissionInProgress)) return;
      if (typeof message.percent !== 'number' || typeof message.text !== 'string') return;
      for (const listener of progressListeners) listener(message.percent, message.text);
      onBridgeProgress?.(message.percent, message.text);
      return;
    }
    if (message.kind !== 'slice') return;
    const result = { ...normalizeSliceResultStatus(message.result), cancelled: message.terminal === 'cancelled' };
    if (!runtimeThreaded) {
      serialTerminalEpoch += 1n;
      onRuntimeState?.({ threaded: false, serialTerminalEpoch: serialTerminalEpoch.toString() });
    }
    if (pending) {
      pendingSliceTasks.delete(message.task_id);
      pending.resolve(result);
    } else {
      terminalSliceResults.set(message.task_id, result);
    }
  }

  function drainTaskMessages(m = activeModule): void {
    if (!m) return;
    if (drainingTaskMessages) {
      taskDrainRequested = true;
      return;
    }
    drainingTaskMessages = true;
    try {
      // A drain may finalize a native task and enqueue its public terminal, or
      // a listener may synchronously cause another enqueue. Keep one JS
      // drainer and consume until an empty FIFO is observed after all nested
      // notifications. Global message sequences still reject stale replay.
      for (;;) {
        taskDrainRequested = false;
        const drained = callJson(m, 'orc_drain_async_task_mailbox', [], []) as {
          ok?: boolean; messages?: unknown[];
        };
        const messages = drained.ok && Array.isArray(drained.messages)
          ? drained.messages : [];
        messages.forEach(handleTaskMessage);
        if (messages.length === 0 && !taskDrainRequested) break;
      }
    } finally {
      drainingTaskMessages = false;
    }
  }

  function awaitSliceTask(accepted: Record<string, unknown>, onDiagnostics?: (event: SliceDiagnosticEvent) => void): Promise<SliceResultStatus> {
    const taskId = typeof accepted.task_id === 'string' ? accepted.task_id : '';
    const plateId = typeof accepted.plate_id === 'string' ? accepted.plate_id : '';
    const incarnation = typeof accepted.entry_incarnation === 'string' ? accepted.entry_incarnation : '';
    if (!taskId || !plateId || !incarnation)
      return Promise.resolve(normalizeSliceResultStatus({ error: 'malformed slice task acceptance' }));
    for (const event of earlySliceDiagnostics.get(taskId) ?? []) onDiagnostics?.(event);
    earlySliceDiagnostics.delete(taskId);
    const terminal = terminalSliceResults.get(taskId);
    if (terminal) {
      terminalSliceResults.delete(taskId);
      return Promise.resolve(terminal);
    }
    return new Promise((resolve) => {
      pendingSliceTasks.set(taskId, { plateId, incarnation, resolve, onDiagnostics });
      drainTaskMessages();
    });
  }

  async function module(): Promise<OrcaModule> {
    if (!modulePromise) {
      modulePromise = moduleFactory({ noInitialRun: true }).then((m) => {
        activeModule = m;
        // Use the regular JSON bridge decoder instead of ccall('string') so
        // wasm64 and the mock module share the same pointer contract.
        const threading = callJson(m, 'orc_get_threading_info', [], []) as {
          threaded?: boolean; serial_terminal_epoch?: string;
        };
        runtimeThreaded = threading.threaded === true;
        try { serialTerminalEpoch = BigInt(threading.serial_terminal_epoch ?? '0'); }
        catch { serialTerminalEpoch = 0n; }
        onRuntimeState?.({ threaded: runtimeThreaded,
          serialTerminalEpoch: serialTerminalEpoch.toString() });
        const mailbox = callJson(m, 'orc_get_async_task_mailbox', [], []) as {
          ok?: boolean; byte_offset?: number;
        };
        // The notifier never bypasses the FIFO. It invokes the same guarded
        // drain for serial producers and threaded main-runtime producers;
        // pthread producers can only advance the shared wake below.
        const cb = m.addFunction(() => drainTaskMessages(m), 'v');
        m.ccall('orc_set_async_task_callback', 'void', ['pointer'], [cb]);
        if (threading.threaded) {
          const buffer = m.HEAPU8.buffer;
          if (mailbox.ok && buffer instanceof SharedArrayBuffer &&
              Number.isSafeInteger(mailbox.byte_offset)) {
            asyncWake = { buffer, byteOffset: Number(mailbox.byte_offset), sequence: -1 };
            asyncWakeTimer = setInterval(() => {
              if (!asyncWake) return;
              const words = new Int32Array(asyncWake.buffer, asyncWake.byteOffset, 4);
              const before = Atomics.load(words, 0);
              if ((before & 1) !== 0 || before === asyncWake.sequence) return;
              if (before !== Atomics.load(words, 0)) return;
              asyncWake.sequence = before;
              drainTaskMessages(m);
            }, 20);
          }
          return m;
        }
        return m;
      });
    }
    return modulePromise;
  }

  async function beginHistory(label: HistoryLabel, category: HistoryCategory,
                              beforeContext: HistoryContext,
                              options?: HistoryTransactionOptions): Promise<HistoryTransactionId> {
    const m = await module();
    const raw = callProfiledJson(m, 'orc_history_begin', ['string', 'string', 'string', 'string'],
      [label, category, JSON.stringify(beforeContext), options ? JSON.stringify(options) : '']) as Record<string, unknown>;
    if (raw?.ok !== true || typeof raw.transactionId !== 'string')
      return historyFailure(raw, 'history begin failed');
    return raw.transactionId;
  }

  async function commitHistory(transactionId: HistoryTransactionId,
                               afterContext: HistoryContext): Promise<import('./history').HistoryCommitResult> {
    const m = await module();
    const raw = callProfiledJson(m, 'orc_history_commit', ['string', 'string'],
      [transactionId, JSON.stringify(afterContext)]);
    if (raw && typeof raw === 'object' && 'error' in (raw as Record<string, unknown>))
      return historyFailure(raw, 'history commit failed');
    const receipt = raw as { status: unknown; scene_delta: unknown };
    const sceneDelta = receipt.scene_delta === null ? null : normalizeSceneDelta(receipt.scene_delta);
    if (sceneDelta === undefined) throw new Error('invalid committed scene delta');
    return { status: normalizeHistoryStatus(receipt.status), sceneDelta };
  }

  async function abortHistory(transactionId: HistoryTransactionId): Promise<RestoreResult> {
    const m = await module();
    return normalizeHistoryRestore(callJson(m, 'orc_history_abort', ['string'], [transactionId]));
  }

  async function undoHistory(): Promise<RestoreResult> {
    const m = await module();
    return normalizeHistoryRestore(callProfiledJson(m, 'orc_history_undo', [], []));
  }

  async function redoHistory(): Promise<RestoreResult> {
    const m = await module();
    return normalizeHistoryRestore(callJson(m, 'orc_history_redo', [], []));
  }

  async function jumpHistory(entryId: HistoryEntryId, direction: HistoryJumpDirection): Promise<RestoreResult> {
    const m = await module();
    return normalizeHistoryRestore(callJson(m, 'orc_history_jump', ['string', 'string'], [entryId, direction]));
  }

  async function openHistorySession(): Promise<import('./history').HistorySessionOpenResult> {
    const m = await module();
    const raw = callJson(m, 'orc_history_session_open', ['string'], ['{}']);
    if (!isRecord(raw) || raw.ok !== true || !validHistorySessionId(raw.sessionId))
      return historyFailure(raw, 'invalid history session open response');
    const status = normalizeHistoryStatus(raw.status);
    if (status.editingSession?.id !== raw.sessionId || status.editingSession.hasEffectiveCommit ||
        status.editingSession.entryTimestamp !== status.cursor || status.activeTransactionId !== null)
      throw new Error('invalid history session open response');
    return { sessionId: raw.sessionId, status };
  }

  async function closeHistorySession(sessionId: string, label?: string): Promise<HistoryStatus> {
    if (!validHistorySessionId(sessionId) || (label !== undefined && (typeof label !== 'string' || !label)))
      throw new Error('invalid history session close request');
    const m = await module();
    const raw = callJson(m, 'orc_history_session_close', ['string'], [JSON.stringify({ sessionId, ...(label === undefined ? {} : { label }) })]);
    if (!isRecord(raw) || raw.ok !== true) return historyFailure(raw, 'invalid history session close response');
    const status = normalizeHistoryStatus(raw.status);
    if (status.editingSession !== null || status.navigationFloor !== null || status.activeTransactionId !== null)
      throw new Error('invalid history session close response');
    return status;
  }

  async function getHistoryStatus(): Promise<HistoryStatus> {
    const m = await module();
    return normalizeHistoryStatus(callJson(m, 'orc_history_status', [], []));
  }

  async function markHistorySaved(context?: HistoryContext): Promise<HistoryStatus> {
    const m = await module();
    return normalizeHistoryStatus(callJson(m, 'orc_history_mark_saved', ['string'], [context ? JSON.stringify(context) : '']));
  }

  async function resetHistory(context: HistoryContext): Promise<HistoryStatus> {
    const m = await module();
    return normalizeHistoryStatus(callJson(m, 'orc_history_reset', ['string'], [JSON.stringify(context)]));
  }

  async function runProjectHistoryTransaction<T>(
    label: HistoryLabel,
    category: HistoryCategory,
    beforeContext: HistoryContext,
    mutation: (transactionId: HistoryTransactionId) => Promise<T>,
    afterContext: HistoryContext | (() => HistoryContext | Promise<HistoryContext>),
  ): Promise<{ result: T } & import('./history').HistoryCommitResult> {
    const transactionId = await beginHistory(label, category, beforeContext);
    try {
      const result = await mutation(transactionId);
      const context = typeof afterContext === 'function' ? await afterContext() : afterContext;
      return { result, ...await commitHistory(transactionId, context) };
    } catch (error) {
      try { await abortHistory(transactionId); } catch { /* preserve the mutation error */ }
      throw error;
    }
  }

  const client: SlicerClient = {
    async getBuildInfo() {
      const value = callJson(await module(), 'orc_get_build_info', [], []) as import('./types').BuildInfo;
      if (!value || value.neoVersion !== NEO_VERSION || typeof value.coreRevision !== 'string' || !/^[0-9a-f]{40}$/.test(value.coreRevision)) {
        throw new Error('WASM build identity does not match the Neo client');
      }
      return value;
    },
    ...createPaintingApi(module, normalizeHistoryStatus),
    ...createMeasureApi(module),
    async init(activation: ProfileActivation | null): Promise<InitResult> {
      if (activation === undefined) throw new Error('explicit nullable activation is required');
      await client.getBuildInfo();
      const m = await module();
      if (!beforeInitPromise) {
        if (beforeInit || userPresets) {
          beforeInitPromise = (async () => {
            await beforeInit?.(m, activation);
            if (userPresets) await installUserPresets(m, userPresets);
          })();
          try {
            await beforeInitPromise;
          } catch (error) {
            beforeInitPromise = null;
            throw error;
          }
        } else {
          beforeInitPromise = Promise.resolve();
        }
      }
      await beforeInitPromise;
      linkProfileVendors(m, activation);
      // The orc_init JSON is the options payload: the bridge reads "log_level"
      // from it to set the boost::log severity filter (default info when
      // unset). The value comes from the global JS variable in the module's
      // worker scope — see doc/2026-08-12-wasm-build-notes.md. wasm64: every C
      // param must receive a value; the string always exists (possibly "{}").
      const opts = {
        profile_activation: activation,
        log_level: (globalThis as { ORCA_LOG_LEVEL?: unknown }).ORCA_LOG_LEVEL,
      };
      return callJson(m, 'orc_init', ['string'], [JSON.stringify(opts)]) as InitResult;
    },

    async getRuntimeMemory() {
      const m = await module();
      const jsHeapUsedBytes = currentJsHeapBytes();
      return {
        ...(jsHeapUsedBytes === undefined ? {} : { jsHeapUsedBytes }),
        wasmLinearMemoryBytes: m.HEAPU8.buffer.byteLength,
      };
    },

    async getFilamentSessionSnapshot(): Promise<FilamentSessionSnapshotResult> {
      const m = await module();
      return normalizeFilamentSessionResult(callJson(m, 'orc_get_filament_session_snapshot', [], []));
    },

    async setDeviceMaterialContext(context: DeviceMaterialContext | null) {
      const m = await module();
      const raw = callJson(m, 'orc_set_device_material_context', ['string'], [JSON.stringify(context)]);
      if (isRecord(raw) && raw.ok === true) return { ok: true as const };
      return { ok: false as const, error: isRecord(raw) && typeof raw.error === 'string' ? raw.error : 'Invalid device material context response' };
    },

    async getNozzleMapping(plateId: string) {
      const m = await module();
      return decodeNozzleMapping(callJson(m, 'orc_get_nozzle_mapping', ['string'], [plateId]), plateId);
    },

    async mutateNozzleMapping(request: NozzleMappingRequest, context: HistoryContext): Promise<NozzleMappingMutationResult> {
      const m = await module();
      const raw = callJson(m, 'orc_mutate_nozzle_mapping', ['string'], [JSON.stringify({ ...request, history_context: context })]);
      const invalid = (): NozzleMappingMutationResult => ({ ok: false, errorCode: 'invalid_response', error: 'Invalid mapping mutation receipt' });
      if (!isRecord(raw)) return invalid();
      if (raw.ok === false) return decodeNozzleMapping(raw, request.plateId) as Exclude<NozzleMappingMutationResult, { ok: true }>;
      if (raw.ok !== true || typeof raw.changed !== 'boolean') return invalid();
      const snapshot = decodeNozzleMapping(raw.snapshot, request.plateId);
      if (!snapshot.ok) return snapshot;
      let historyStatus: HistoryStatus;
      try { historyStatus = normalizeHistoryStatus(raw.history_status); } catch { return invalid(); }
      if (historyStatus.revision !== request.revision + (raw.changed ? 1 : 0)) return invalid();
      if (!raw.changed) return { ok: true, changed: false, snapshot, historyStatus };
      const plateSession = normalizePlateMutationResult(raw.plate_session);
      const nativeScopedConfig = normalizeNativeScopedConfigTransport(raw.native_scoped_config);
      if (!plateSession.ok || !nativeScopedConfig || nativeScopedConfig.revision !== historyStatus.revision ||
          plateSession.inputRevisions?.[request.plateId] !== snapshot.revision ||
          !plateSession.affectedPlateIds?.includes(request.plateId) || snapshot.revision <= request.plateRevision ||
          (request.change.kind !== 'capacity' && plateSession.affectedPlateIds.length !== 1)) return invalid();
      return { ok: true, changed: true, snapshot, historyStatus, plateSession, nativeScopedConfig };
    },

    async getUserPresetInfo(kind: UserPresetKind, canonicalName: string) {
      const m = await module();
      const raw = callJson(m, 'orc_user_preset_info', ['string', 'string'], [kind, canonicalName]);
      if (!isRecord(raw) || raw.ok !== true) return { ok: false as const, error: isRecord(raw) && typeof raw.error === 'string' ? raw.error : 'Invalid user preset response' };
      if (typeof raw.label !== 'string' || typeof raw.default_save_as_name !== 'string' || (raw.overwrite_name !== null && typeof raw.overwrite_name !== 'string') || typeof raw.compatible !== 'boolean' || typeof raw.can_save !== 'boolean' || typeof raw.can_delete !== 'boolean' || typeof raw.can_reset !== 'boolean' || typeof raw.deleted !== 'boolean' || !Number.isSafeInteger(raw.revision))
        return { ok: false as const, error: 'Invalid user preset capabilities' };
      return { ok: true as const, kind, canonicalName, label: raw.label, defaultSaveAsName: raw.default_save_as_name, overwriteName: raw.overwrite_name, compatible: raw.compatible, canSave: raw.can_save, canDelete: raw.can_delete, canReset: raw.can_reset, deleted: raw.deleted, revision: raw.revision as number };
    },

    async mutateUserPreset(request: UserPresetRequest, context: HistoryContext) {
      if (!userPresets) return { ok: false as const, error: 'Local user preset storage is unavailable' };
      const m = await module();
      const prepared = callJson(m, 'orc_prepare_user_preset', ['string'], [JSON.stringify({
        action: request.action, kind: request.kind, canonical_name: request.canonicalName,
        expected_revision: request.expectedRevision, history_context: context,
        ...(request.action === 'save-as' ? { name: request.name, confirm_overwrite: request.confirmOverwrite === true } : {}),
      })]);
      if (!isRecord(prepared) || prepared.ok !== true)
        return { ok: false as const, error: isRecord(prepared) && typeof prepared.error === 'string' ? prepared.error : 'Could not prepare preset operation' };
      const finish = (commit: boolean) => callJson(m, 'orc_finish_user_preset', ['string'], [JSON.stringify({ token: prepared.token, commit })]);
      let durable = false;
      try {
        const raw = prepared.result;
        if (!isRecord(raw) || !isRecord(raw.profile_snapshot) || !Array.isArray(prepared.changes) || prepared.changes.length === 0)
          throw new Error('Invalid preset operation receipt');
        const paths = new Set<string>();
        const changes = prepared.changes.map((change: unknown) => {
          if (!isRecord(change) || typeof change.path !== 'string' ||
              (change.content !== null && typeof change.content !== 'string')) throw new Error('Invalid preset file change');
          validateUserPresetPath(change.path);
          if (paths.has(change.path)) throw new Error('Duplicate preset file change');
          paths.add(change.path);
          return { path: change.path, content: change.content };
        });
        const profileSnapshot = normalizeProfileSnapshot(raw.profile_snapshot);
        const filamentSession = normalizeFilamentSessionResult(raw.filament_session);
        const plateSession = normalizePlateMutationResult(raw.plate_session);
        const nativeScopedConfig = normalizeNativeScopedConfigTransport(raw.native_scoped_config);
        const historyStatus = normalizeHistoryStatus(raw.history_status);
        if (!profileSnapshot.ok || !filamentSession.ok || !plateSession.ok || !nativeScopedConfig || nativeScopedConfig.kind !== 'full' ||
            typeof raw.canonical_name !== 'string' || (raw.history_entry_delta !== 0 && raw.history_entry_delta !== 1))
          throw new Error('Invalid preset operation state');
        const result: UserPresetMutation = { ok: true, kind: request.kind, canonicalName: raw.canonical_name,
          historyEntryDelta: raw.history_entry_delta, profileSnapshot, filamentSession, plateSession, nativeScopedConfig, historyStatus };
        await userPresets.write(changes);
        durable = true;
        const committed = finish(true);
        if (!isRecord(committed) || committed.ok !== true) throw new Error('Preset was saved, but the runtime failed to commit; reload the application');
        return result;
      } catch (error) {
        if (!durable) finish(false);
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
      }
    },

    async getPresetDraft(kind: PresetDraftKind, canonicalName: string): Promise<PresetDraftSnapshotResult> {
      const m = await module();
      return normalizePresetDraftSnapshot(
        callJson(m, 'orc_get_preset_draft', ['string', 'string'], [kind, canonicalName]),
      );
    },

    async mutatePresetDraft(request: PresetDraftMutationRequest, context: HistoryContext): Promise<PresetDraftMutationResult> {
      const m = await module();
      const payload: Record<string, unknown> = {
        action: request.action,
        kind: request.kind,
        canonical_name: request.canonicalName,
        expected_revision: request.expectedRevision,
        history_context: context,
      };
      if (request.action === 'set' || request.action === 'reset-field') payload.key = request.key;
      if (request.action === 'set') payload.value = request.value;
      if (request.action === 'set-element') {
        payload.key = request.key;
        payload.scalar_type = request.scalarType;
        payload.index = request.index;
        payload.value = request.value;
      }
      if (request.action === 'reset-category') payload.fields = request.fields;
      if (request.action === 'reset-field' && request.index !== undefined)
        payload.index = request.index;
      return normalizePresetDraftMutation(
        callJson(m, 'orc_mutate_preset_draft', ['string'], [JSON.stringify(payload)]),
        request,
      );
    },

    async selectFilamentSlotPreset(request: FilamentSlotPresetRequest): Promise<FilamentMutationResultOrError> {
      const m = await module();
      return normalizeFilamentMutationResult(callJson(m, 'orc_select_filament_slot_preset', ['string'], [JSON.stringify(request)]));
    },

    async setFilamentSlotColour(request: FilamentSlotColourRequest): Promise<FilamentMutationResultOrError> {
      const m = await module();
      return normalizeFilamentMutationResult(callJson(m, 'orc_set_filament_slot_colour', ['string'], [JSON.stringify(request)]));
    },

    async editMixedFilament(request: MixedFilamentRequest) {
      return normalizeFilamentMutationResult(callJson(await module(), 'orc_edit_mixed_filament', ['string'], [JSON.stringify(request)]));
    },

    async previewMixedFilament(request: MixedFilamentRecipe, componentColours?: readonly string[]) {
      const raw = callJson(await module(), 'orc_preview_mixed_filament', ['string'], [JSON.stringify({ ...request, componentColours })]);
      if (isRecord(raw) && typeof raw.error === 'string') return { error: raw.error };
      if (!isRecord(raw) || !Array.isArray(raw.samples) || !raw.samples.every(Number.isFinite) ||
          typeof raw.colour !== 'string' || !Array.isArray(raw.ramp) || !raw.ramp.every(c => typeof c === 'string'))
        throw new Error('Invalid mixed filament preview');
      return { colour: raw.colour, ramp: raw.ramp as string[], samples:raw.samples as number[] };
    },

    async getMixTrianglePalette(colours: readonly [string, string, string]) {
      const m = await module();
      const raw = callJson(m, 'orc_preview_mixed_filament', ['string'], [JSON.stringify({ triangleColours: colours })]);
      if (isRecord(raw) && typeof raw.error === 'string') throw new Error(raw.error);
      if (!isRecord(raw) || typeof raw.pixels_ptr !== 'number' ||
          !Number.isSafeInteger(raw.pixels_ptr) || raw.pixels_ptr <= 0 || raw.pixels_ptr >= m.HEAPU8.length)
        throw new Error('Invalid mixed filament triangle palette');
      const pointer = raw.pixels_ptr;
      const { width, height, pixels_length: length } = raw;
      if (typeof width !== 'number' || typeof height !== 'number' || typeof length !== 'number' ||
          !Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0 ||
          length !== width * height * 4 || length > m.HEAPU8.length - pointer) {
        m._free(pointer);
        throw new Error('Invalid mixed filament triangle palette dimensions');
      }
      return { width, height, pixels: new Uint8ClampedArray(readBytes(m, pointer, length).buffer) };
    },

    async previewColorDecomposition(query: ColorDecomposeQuery) {
      const raw = callJson(await module(), 'orc_preview_mixed_filament', ['string'], [JSON.stringify({decompose:query})]);
      if (!isRecord(raw) || typeof raw.error !== 'string') throw new Error('Invalid colour decomposition response');
      if (!('recipe' in raw)) return { error: raw.error };
      if (!isRecord(raw.recipe) || !Array.isArray(raw.recipe.components) || !Array.isArray(raw.recipe.ratios) ||
          typeof raw.target !== 'string' || typeof raw.matched !== 'string' || !Array.isArray(raw.additions) ||
          !raw.additions.every(a=>isRecord(a) && typeof a.name === 'string' && typeof a.colour === 'string' && typeof a.preset === 'string'))
        throw new Error('Invalid colour decomposition proposal');
      return raw as unknown as ColorDecomposeProposal;
    },

    async getMixRecommendations(size: 2 | 3) {
      const raw = callJson(await module(), 'orc_preview_mixed_filament', ['string'], [JSON.stringify({ recommendations: size })]);
      if (!Array.isArray(raw) || !raw.every(r => isRecord(r) && typeof r.colour === 'string' &&
          Array.isArray(r.components) && r.components.length === size && r.components.every(Number.isSafeInteger) &&
          Array.isArray(r.ratios) && r.ratios.length === size && r.ratios.every(Number.isSafeInteger)))
        throw new Error('Invalid mixed filament recommendations');
      return raw as MixedFilamentRecommendation[];
    },

    async addFilamentSlot(request: FilamentCommandRequest): Promise<FilamentMutationResultOrError> {
      const m = await module();
      return normalizeFilamentMutationResult(callJson(m, 'orc_add_filament_slot', ['string'], [JSON.stringify(request)]));
    },

    async deleteFilamentSlot(request: FilamentSlotDeleteRequest): Promise<FilamentMutationResultOrError> {
      const m = await module();
      return normalizeFilamentMutationResult(callJson(m, 'orc_delete_filament_slot', ['string'], [JSON.stringify(request)]));
    },

    async mergeFilamentSlots(request: FilamentSlotMergeRequest): Promise<FilamentMutationResultOrError> {
      const m = await module();
      return normalizeFilamentMutationResult(callJson(m, 'orc_merge_filament_slots', ['string'], [JSON.stringify(request)]));
    },

    async applyRememberedFilamentRack(request: RememberedFilamentRackRequest): Promise<FilamentSessionSnapshotResult> {
      const m = await module();
      return normalizeFilamentSessionResult(callJson(m, 'orc_apply_remembered_filament_rack', ['string'], [JSON.stringify({
        version: request.version, revision: request.revision,
        slots: request.slots.map(encodeRememberedSlot),
      })]));
    },

    async assignFilament(request: FilamentAssignmentRequest): Promise<FilamentMutationResultOrError> {
      const m = await module();
      return normalizeFilamentMutationResult(callJson(m, 'orc_assign_filament', ['string'], [JSON.stringify(request)]));
    },

    async getFlushingVolumes(request: import('./types').FilamentCommandRequest): Promise<import('./types').FlushingVolumesSnapshotResult> {
      const m = await module();
      const r = callJson(m, 'orc_get_flushing_volumes', ['string'], [JSON.stringify(request)]) as Record<string, unknown>;
      if (r.ok !== true) return { ok: false, error: typeof r.error === 'string' ? r.error : 'flushing snapshot unavailable' };
      const finiteArray = (value: unknown, length: number) => Array.isArray(value) && value.length === length && value.every(x => typeof x === 'number' && Number.isFinite(x));
      const size = Number(r.dimension), planes = Number(r.planes);
      if (!Number.isSafeInteger(size) || size < 1 || size > 64 || !Number.isSafeInteger(planes) || planes < 1 ||
          !Number.isSafeInteger(r.revision) || r.revision !== request.revision ||
          !finiteArray(r.matrix, size * size * planes) || !finiteArray(r.defaults, size * size * planes) ||
          !finiteArray(r.multipliers, planes) || !finiteArray(r.minimums, planes) ||
          typeof r.maximum !== 'number' || !Number.isFinite(r.maximum) || r.maximum <= 0)
        return { ok: false, error: 'invalid flushing snapshot' };
      return r as unknown as import('./types').FlushingVolumesSnapshot;
    },
    async setFlushingVolumes(request: import('./types').FlushingVolumesRequest): Promise<FilamentMutationResultOrError> {
      const m = await module();
      return normalizeFilamentMutationResult(callJson(m, 'orc_set_flushing_volumes', ['string'], [JSON.stringify(request)]));
    },
    async setAutoFlushPolicy(policy: import('./types').AutoFlushPolicy): Promise<{ ok: boolean; error?: string }> {
      const m = await module();
      const r = callJson(m, 'orc_set_auto_flush_policy', ['string'], [policy]) as Record<string, unknown>;
      return { ok: r.ok === true, ...(typeof r.error === 'string' ? { error: r.error } : {}) };
    },
    async setFilamentRouting(request: FilamentRoutingRequest): Promise<FilamentMutationResultOrError> {
      const m = await module();
      return normalizeFilamentMutationResult(callJson(m, 'orc_set_filament_routing', ['string'], [JSON.stringify(request)]));
    },

    beginHistory,
    commitHistory,
    abortHistory,
    undoHistory,
    redoHistory,
    jumpHistory,
    openHistorySession,
    closeHistorySession,
    getHistoryStatus,
    markHistorySaved,
    resetHistory,
    getHistoryDiagnostics: () => ({ worker: emptyHistoryDiagnosticLayer(), client: emptyHistoryDiagnosticLayer() }),
    getRuntimeExecutionState: () => ({
      threaded: runtimeThreaded ?? null,
      sliceActive: serialSliceAdmissionInProgress || pendingSliceTasks.size > 0,
      serialSliceActive: runtimeThreaded === false && serialSliceAdmissionInProgress,
      serialTerminalEpoch: serialTerminalEpoch.toString(),
    }),
    async takeNativePerformanceProfile(): Promise<NativePerformanceProfile> {
      const m = await module();
      return normalizeNativePerformanceProfile(callJson(m, 'orc_take_performance_profile', [], []));
    },
    async runExclusiveMeshOperation(operation) {
      if (this.getRuntimeExecutionState().sliceActive) throw new Error('slice_busy');
      return operation(this);
    },
    runProjectHistoryTransaction,

    async getPlateSessionSnapshot(): Promise<PlateSessionSnapshotResult> {
      const m = await module();
      return normalizePlateSessionResult(callJson(m, 'orc_get_plate_session_snapshot', [], []));
    },

    async getPrimeTowerProjection(): Promise<PrimeTowerProjectionResult> {
      const m = await module();
      return normalizePrimeTowerProjection(callJson(m, 'orc_get_prime_tower_projection', [], []));
    },

    async movePrimeTower(request: PrimeTowerMoveRequest): Promise<PrimeTowerMoveResultOrError> {
      const m = await module();
      return normalizePrimeTowerMoveResult(callJson(m, 'orc_move_prime_tower', ['string'], [JSON.stringify({
        version: request.version, plate_id: request.plateId, revision: request.revision,
        x: request.x, y: request.y,
      })]));
    },

    async resetPlateSession(): Promise<PlateSessionSnapshotResult> {
      const m = await module();
      return normalizePlateSessionResult(callJson(m, 'orc_reset_plate_session', [], []));
    },

    async selectPlate(plateId: string): Promise<PlateSelectionResult> {
      const m = await module();
      return normalizePlateSelectionResult(callJson(m, 'orc_select_plate', ['string'], [plateId]));
    },

    async addPlate(): Promise<PlateSessionMutationResult> {
      const m = await module();
      return normalizePlateMutationResult(callProfiledJson(m, 'orc_add_plate', [], []));
    },

    async reorderPlates(plateIds: string[]): Promise<PlateSessionMutationResult> {
      const m = await module();
      return normalizePlateMutationResult(callJson(m, 'orc_reorder_plates', ['string'], [JSON.stringify(plateIds)]));
    },

    async deletePlate(plateId: string): Promise<PlateSessionMutationResult> {
      const m = await module();
      return normalizePlateMutationResult(callJson(m, 'orc_delete_plate', ['string'], [plateId]));
    },

    async recomputePlateMembership() {
      const m = await module();
      return normalizeModelPlateMutation(callJson(m, 'orc_recompute_plate_membership', [], []));
    },

    async markSharedConfigurationMutation(): Promise<PlateSessionMutationResult> {
      const m = await module();
      return normalizePlateMutationResult(callJson(m, 'orc_mark_shared_configuration_mutation', [], []));
    },

    async getPrintConfigEditor(): Promise<ConfigEditorSnapshotResult> {
      const raw = callJson(await module(), 'orc_get_print_config_editor', [], []);
      if (isRecord(raw) && raw.ok === true && raw.kind !== 'print')
        return { ok: false, error: 'invalid Print editor response', errorCode: 'invalid_response' };
      return normalizeConfigEditorSnapshot(raw);
    },
    async getScopedConfigEditor(request: ScopedConfigEditorRequest): Promise<ScopedConfigEditorSnapshotResult> {
      return normalizeScopedConfigEditor(callJson(await module(), 'orc_get_scoped_config_editor', ['string'],
        [JSON.stringify({ version: request.version, targets: request.targets.map(target => ({ ...target, id: String(target.id) })) })]), request);
    },
    async getNativeScopedConfig(): Promise<NativeScopedConfigResultOrError> {
      const m = await module();
      return normalizeNativeScopedConfig(callJson(m, 'orc_get_native_scoped_config', [], []));
    },
    async getNativeHistoryDiagnostics(): Promise<Record<string, unknown>> {
      const native = callJson(await module(), 'orc_history_restore_diagnostics', [], []) as Record<string, unknown>;
      // This existing map is populated only after native admission returns an
      // accepted task; the renderer proxy's in-flight request count is earlier.
      return { ...native, pendingSliceTaskCount: pendingSliceTasks.size };
    },

    async setNativeScopedConfig(target: NativeScopedConfigTarget, optionKey: string, value: string): Promise<NativeScopedConfigResultOrError> {
      const m = await module();
      const mutationTarget = target.id === undefined
        ? { scope: target.scope }
        : { scope: target.scope, id: String(target.id) };
      const request = JSON.stringify({
        version: 1,
        operation: 'set',
        targets: [mutationTarget],
        key: optionKey,
        value,
      });
      const raw = callJson(m, 'orc_mutate_native_scoped_config', ['string'], [request]);
      return normalizeNativeScopedConfig(raw);
    },

    async mutateNativeScopedConfig(request: NativeScopedConfigMutationRequest): Promise<NativeScopedConfigResultOrError> {
      const m = await module();
      const targets = request.targets.map((target) => target.id === undefined
        ? { scope: target.scope }
        : { scope: target.scope, id: String(target.id) });
      const payload: Record<string, unknown> = {
        version: 1,
        operation: request.operation,
        targets,
      };
      if (request.operation === 'set-element' || request.operation === 'reset-fields') {
        payload.expected_revision = request.expectedRevision;
        if (request.operation === 'set-element') {
          payload.index = request.index;
          payload.key = request.key;
          payload.value = request.value;
          payload.scalar_type = request.scalarType;
        } else payload.fields = request.fields;
      } else {
        if (request.key !== undefined) payload.key = request.key;
        if (request.value !== undefined) payload.value = request.value;
        if (request.category !== undefined) payload.category = request.category;
      }
      return normalizeNativeScopedConfig(
        callJson(m, 'orc_mutate_native_scoped_config', ['string'], [JSON.stringify(payload)]),
      );
    },

    async revalidateNativeScopedConfig(): Promise<NativeScopedConfigResultOrError> {
      const m = await module();
      return normalizeNativeScopedConfig(callJson(m, 'orc_revalidate_native_scoped_config', [], []));
    },

    async openSetupWizardCatalogue(): Promise<SetupWizardCatalogueResult> {
      if (catalogueOpening) throw new Error('setup_catalogue_loading');
      catalogueOpening = true;
      preparedActivation = null;
      try {
        const m = await module();
        await beforeCatalogue?.(m);
        return callJson(m, 'orc_open_setup_wizard_catalogue', [], []) as SetupWizardCatalogueResult;
      } finally { catalogueOpening = false; }
    },
    async closeSetupWizardCatalogue(): Promise<SetupWizardCloseResult> {
      if (catalogueOpening) throw new Error('setup_catalogue_loading');
      preparedActivation = null;
      return callJson(await module(), 'orc_close_setup_wizard_catalogue', [], []) as SetupWizardCloseResult;
    },
    async prepareProfileActivation(request: ProfileActivationPreparationRequest): Promise<ProfileActivationPreparationResult> {
      if (catalogueOpening) throw new Error('setup_catalogue_loading');
      preparedActivation = null;
      const m = await module();
      linkProfileVendors(m, request.activation);
      const result = callJson(m, 'orc_prepare_profile_activation', ['string'], [JSON.stringify({ activation: request.activation, remembered_bed_types: request.rememberedBedTypes,
        remembered_filament_racks: Object.fromEntries(Object.entries(request.rememberedFilamentRacks).map(([printer, rack]) => [printer, {
          version: rack.version, slots: rack.slots.map(encodeRememberedSlot),
        }])) })]) as ProfileActivationPreparationResult;
      if (result.ok) preparedActivation = structuredClone(result.activation);
      return result;
    },
    async applyProfileActivation(): Promise<ProfileActivationApplicationResult> {
      if (catalogueOpening) throw new Error('setup_catalogue_loading');
      if (!preparedActivation) throw new Error('activation is not prepared');
      const m = await module();
      const raw = callJson(m, 'orc_apply_profile_activation', [], []) as Record<string, unknown>;
      if (raw.ok !== true) return raw as unknown as ProfileActivationApplicationResult;
      const profiles = normalizeProfileSnapshot(raw.profile_snapshot as Record<string, unknown>);
      const filaments = normalizeFilamentSessionResult(raw.filament_session);
      const plates = normalizePlateSessionResult(raw.plate_session);
      const config = normalizeNativeScopedConfigTransport(raw.native_scoped_config);
      if (!profiles.ok || !filaments.ok || !plates.ok || !config || typeof raw.configuration_changed !== 'boolean')
        throw new Error('invalid native activation publication');
      return { ok: true, profileSnapshot: profiles, filamentSession: filaments, plateSession: plates,
        nativeScopedConfig: config, historyStatus: normalizeHistoryStatus(raw.history_status),
        configurationChanged: raw.configuration_changed };
    },

    async getProfileSnapshot(): Promise<ProfileSnapshotResult> {
      const m = await module();
      return normalizeProfileSnapshot(callJson(m, 'orc_get_preset_snapshot', [], []) as Record<string, unknown>);
    },

    async selectProfile(kind: 'printer' | 'print', name: string): Promise<ProfileSnapshotResult> {
      const m = await module();
      return normalizeProfileSnapshot(callJson(m, 'orc_select_preset', ['string', 'string'], [kind, name]) as Record<string, unknown>);
    },

    async selectPrinterWithRememberedRack(
      printer: string, rememberedRack: RememberedFilamentRackPreference | null,
      rememberedBedType: string | null,
      context: HistoryContext,
    ): Promise<PrinterTransitionResult> {
      if (rememberedRack === undefined || rememberedBedType === undefined)
        return { ok: false, errorCode: 'invalid_request', error: 'Explicit nullable rack and bed memory are required' };
      const m = await module();
      const request = {
        printer,
        history_context: context,
        remembered_bed_type: rememberedBedType,
        remembered_rack: rememberedRack === null ? null : {
          version: rememberedRack.version,
          slots: rememberedRack.slots.map(encodeRememberedSlot),
        },
      };
      return normalizePrinterTransition(
        callJson(m, 'orc_select_printer_with_remembered_rack', ['string'], [JSON.stringify(request)]),
        'select-printer-with-remembered-rack',
      );
    },

    async configureNozzleCapacityMemory(memory: Record<string, number[]>, initializeNewProject: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
      const m = await module();
      const raw = callJson(m, 'orc_configure_nozzle_capacity_memory', ['string'],
        [JSON.stringify({ memory, initializeNewProject })]);
      if (isRecord(raw) && raw.ok === true) return { ok: true };
      return { ok: false, error: isRecord(raw) && typeof raw.error === 'string' ? raw.error : 'Invalid native capacity preference response' };
    },

    async configureProjectFlowMemory(memory: Record<string, number[]>, initializeNewProject: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
      const m = await module();
      const raw = callJson(m, 'orc_configure_project_flow_memory', ['string'],
        [JSON.stringify({ memory, initialize_new_project: initializeNewProject })]);
      if (isRecord(raw) && raw.ok === true) return { ok: true };
      return { ok: false, error: isRecord(raw) && typeof raw.error === 'string' ? raw.error : 'Invalid native flow preference response' };
    },

    async setProjectFlow(index: number, flow: number, expectedRevision: number, context: HistoryContext): Promise<PrinterTransitionResult> {
      const m = await module();
      return normalizePrinterTransition(callJson(m, 'orc_set_project_flow', ['string'],
        [JSON.stringify({ index, flow, expected_revision: expectedRevision, history_context: context })]), 'set-project-flow');
    },

    async matchFilamentPresets(materials) {
      const raw = callJson(await module(), 'orc_match_filament_presets', ['string'], [JSON.stringify(materials)]);
      if (!isRecord(raw) || raw.ok !== true || !Array.isArray(raw.filamentIds) || raw.filamentIds.length !== materials.length
        || !raw.filamentIds.every(id => id === null || typeof id === 'string' && id.length > 0))
        throw new Error(isRecord(raw) && typeof raw.error === 'string' ? raw.error : 'Invalid native filament matching result');
      return raw.filamentIds as (string | null)[];
    },
    async getDeviceMaterialCatalogue(request) {
      return normalizeDeviceMaterialCatalogue(callJson(await module(), 'orc_get_device_material_catalogue', ['string'], [JSON.stringify(request)]));
    },
    async getDeviceFilamentOptions(request) {
      const raw = callJson(await module(), 'orc_get_device_filament_options', ['string'], [JSON.stringify(request)]);
      if (isRecord(raw) && raw.ok === true && raw.revision === request.revision && Array.isArray(raw.options)
        && raw.options.every(o => isRecord(o) && typeof o.slotId === 'string' && request.sources.some(s => s.slotId === o.slotId)
          && typeof o.preset === 'string' && typeof o.label === 'string') && new Set(raw.options.map(o => (o as {slotId: string}).slotId)).size === raw.options.length)
        return raw as unknown as Extract<DeviceFilamentOptions, { ok: true }>;
      return { ok: false, error: isRecord(raw) && typeof raw.error === 'string' ? raw.error : 'Invalid device filament options',
        errorCode: isRecord(raw) && typeof raw.error_code === 'string' ? raw.error_code : 'invalid_response' };
    },

    async prepareMaterialImport(request) {
      const raw = callJson(await module(), 'orc_prepare_material_import', ['string'], [JSON.stringify(request)]) as any;
      if (raw?.ok !== true) return { ok: false, error: String(raw?.error ?? 'Invalid material import response'), errorCode: String(raw?.error_code ?? 'invalid_response') };
      const match = (m: any) => isRecord(m) && (m.preset === null || typeof m.preset === 'string') && (m.warning === null || typeof m.warning === 'string');
      // Native eligibility may exclude unconfigured physical supplies. Preserve
      // the requested order/identity without duplicating that policy in JS.
      const sourceIndices = Array.isArray(raw.sources) ? raw.sources.map((s: any) => request.sources.findIndex(r => r.slotId === s?.slotId)) : [];
      if (!Number.isSafeInteger(raw.revision) || raw.revision !== request.revision || typeof raw.requiresReview !== 'boolean' || !Array.isArray(raw.sources) ||
        raw.sources.some((s: any, i: number) => !match(s) || sourceIndices[i] < 0 || i > 0 && sourceIndices[i] <= sourceIndices[i - 1] || !Array.isArray(s.matches) || s.matches.length !== raw.projectTypes?.length || !s.matches.every(match)) ||
        !Array.isArray(raw.additions) || raw.additions.some((id: unknown) => typeof id !== 'string' || !raw.sources.some((s: any) => s.slotId === id) || request.mapping?.includes(id)) || new Set(raw.additions).size !== raw.additions.length ||
        !Array.isArray(raw.projectTypes) || raw.projectTypes.some((t: unknown) => typeof t !== 'string') ||
        !Array.isArray(raw.references) || raw.references.length !== raw.projectTypes.length || raw.references.some((r: any, i: number) => r.slot !== i + 1 || !Array.isArray(r.kinds) || r.kinds.some((k: any) => typeof k !== 'string')))
        return { ok: false, error: 'Invalid material import preparation', errorCode: 'invalid_response' };
      return raw;
    },
    async applyMaterialImport(request) {
      return normalizeFilamentMutationResult(callJson(await module(), 'orc_apply_material_import', ['string'], [JSON.stringify(request)]));
    },

    async getPrinterDeviceMatch(identity) {
      const raw = callJson(await module(), 'orc_get_printer_device_match', ['string'],
        [JSON.stringify(identity)]);
      if (isRecord(raw) && raw.ok === true && typeof raw.printer === 'string' && typeof raw.matches === 'boolean')
        return { ok: true, printer: raw.printer, matches: raw.matches };
      return { ok: false, error: isRecord(raw) && typeof raw.error === 'string' ? raw.error : 'Invalid printer model match response' };
    },

    async synchronizePrinter(request: import('./types').PrinterSynchronizationRequest): Promise<PrinterTransitionResult> {
      const m = await module();
      const rackMemory = Object.fromEntries(Object.entries(request.rackMemory).map(([name, rack]) => [name, {
        version: rack.version, slots: rack.slots.map(encodeRememberedSlot),
      }]));
      return normalizePrinterTransition(callJson(m, 'orc_synchronize_printer', ['string'], [JSON.stringify({
        expected_revision: request.revision,
        identity: request.identity,
        tools: request.tools, confirm_model_change: request.confirmModelChange,
        rack_memory: rackMemory, bed_memory: request.bedMemory, history_context: request.context,
      })]), 'synchronize-printer');
    },

    async setToolheadDiameter(index: number, diameter: number, expectedRevision: number, context: HistoryContext): Promise<PrinterTransitionResult> {
      const m = await module();
      return normalizePrinterTransition(callJson(m, 'orc_set_toolhead_diameter', ['string'],
        [JSON.stringify({ index, diameter, expected_revision: expectedRevision, history_context: context })]), 'set-toolhead-diameter');
    },

    async getOptionMetadata(): Promise<OptionMetadata> {
      const m = await module();
      return callJson(m, 'orc_get_option_metadata', [], []) as OptionMetadata;
    },

    async addModel(bytes: Uint8Array, ext: string, displayName?: string): Promise<LoadModelResult> {
      const m = await module();
      const ptr = writeBytes(m, bytes);
      try {
        return normalizeLoadModelResult(callJson(m, 'orc_add_model', ['pointer', 'number', 'string', 'string'],
                        [ptr, bytes.length, ext, displayName ?? '']));
      } finally {
        m._free(ptr);
      }
    },

    async closeProject(): Promise<ProjectCloseResult> {
      const m = await module();
      const r = callJson(m, 'orc_close_project', [], []) as Record<string, unknown>;
      if (!r.ok) return { ok: false, error: typeof r.error === 'string' ? r.error : 'project close failed' };
      const plateSession = normalizePlateMutationResult(r.plate_session);
      if (!plateSession.ok) return { ok: false, error: plateSession.error ?? 'invalid closed project session' };
      geometrySession = crypto.randomUUID();
      onBridgeProjectClosed?.(plateSession);
      return { ok: true, plateSession };
    },

    async loadProject(bytes: Uint8Array, mode: ProjectLoadMode = 'project', displayName?: string, onProgress?: ProjectProgressCallback, onProjectClosed?: ProjectClosedCallback): Promise<ProjectLoadResult> {
      const m = await module();
      const ptr = writeBytes(m, bytes);
      if (onProgress) progressListeners.add(onProgress);
      try {
        let nativeName = 'orc_load_project';
        let argumentTypes: ('pointer' | 'number' | 'string')[] = ['pointer', 'number', 'number', 'string'];
        let args: unknown[] = [ptr, bytes.length, mode === 'geometry-only' ? 1 : 0, displayName ?? ''];
        if (mode === 'project') {
          const closed = callJson(m, 'orc_close_project', [], []) as Record<string, unknown>;
          if (!closed.ok) return { ok: false, objects: 0, instances: 0, bedTypeNormalization: null,
            error: typeof closed.error === 'string' ? closed.error : 'project close failed' };
          const plateSession = normalizePlateMutationResult(closed.plate_session);
          if (!plateSession.ok) return { ok: false, objects: 0, instances: 0, bedTypeNormalization: null,
            error: plateSession.error ?? 'invalid closed project session' };
          geometrySession = crypto.randomUUID();
          onBridgeProjectClosed?.(plateSession);
          if (onProjectClosed !== onBridgeProjectClosed) onProjectClosed?.(plateSession);
          nativeName = 'orc_load_project_after_close';
          argumentTypes = ['pointer', 'number', 'string'];
          args = [ptr, bytes.length, displayName ?? ''];
        }
        const r = callJson(m, nativeName, argumentTypes, args) as Record<string, unknown>;
        if (!r.ok) return { ...r, bedTypeNormalization: null } as unknown as ProjectLoadResult;
        const bedTypeNormalization = normalizeBedTypeNormalization(r.bed_type_normalization);
        if (bedTypeNormalization === undefined) return { ok: false, objects: 0, instances: 0, bedTypeNormalization: null, error: 'invalid project bed type normalization' };
        let nativeScopedConfig: NativeScopedConfigFullTransport | undefined;
        let historyStatus: HistoryStatus | undefined;
        if (mode === 'project') {
          const parsedConfig = normalizeNativeScopedConfigTransport(r.native_scoped_config);
          if (!parsedConfig || parsedConfig.kind !== 'full') {
            return { ok: false, objects: 0, instances: 0, bedTypeNormalization: null,
              error: 'invalid project scoped configuration transport' };
          }
          nativeScopedConfig = parsedConfig;
          try {
            historyStatus = normalizeHistoryStatus(r.history_status);
          } catch {
            return { ok: false, objects: 0, instances: 0, bedTypeNormalization: null,
              error: 'invalid project history status' };
          }
          if (nativeScopedConfig.revision !== historyStatus.revision) {
            return { ok: false, objects: 0, instances: 0, bedTypeNormalization: null,
              error: 'project scoped configuration revision mismatch' };
          }
        }
        const warnings = r.embedded_preset_warnings as Record<string, unknown> | undefined;
        return {
          ok: true,
          objects: Number(r.objects ?? 0),
          instances: Number(r.instances ?? 0),
          mode: r.mode as ProjectLoadMode | undefined,
          displayName: typeof r.display_name === 'string' ? r.display_name : undefined,
          compatibility: r.compatibility as ProjectLoadResult['compatibility'],
          projectSettingsAvailable: r.project_settings_available === true,
          isBbl3mf: r.is_bbl_3mf === true,
          isOrca3mf: r.is_orca_3mf === true,
          fileVersion: typeof r.file_version === 'string' ? r.file_version : undefined,
          multiPlate: r.multi_plate === true,
          plateCount: Number(r.plate_count ?? 0),
          bedTypeNormalization,
          embeddedPresetWarnings: warnings ? {
            present: warnings.present === true,
            count: Number(warnings.count ?? 0),
            printerCount: Number(warnings.printer_count ?? 0),
            processCount: Number(warnings.process_count ?? 0),
            filamentCount: Number(warnings.filament_count ?? 0),
            modifiedPrinterGcode: warnings.modified_printer_gcode === true,
            modifiedFilamentGcode: warnings.modified_filament_gcode === true,
            missingSystemPreset: warnings.missing_system_preset === true,
            requiresConfirmation: warnings.requires_confirmation === true,
            modifiedGcodeKeys: Array.isArray(warnings.modified_gcode_keys)
              ? warnings.modified_gcode_keys.filter((key): key is string => typeof key === 'string') : undefined,
            missingSystemPresetTypes: Array.isArray(warnings.missing_system_preset_types)
              ? warnings.missing_system_preset_types.filter((type): type is 'printer' | 'filament' =>
                type === 'printer' || type === 'filament') : undefined,
            presetEvidence: Array.isArray(warnings.preset_evidence) ? warnings.preset_evidence.flatMap((evidence) => {
              if (!evidence || typeof evidence !== 'object') return [];
              const item = evidence as Record<string, unknown>;
              const type = item.type === 'printer' || item.type === 'filament' ? item.type : undefined;
              if (!type || typeof item.name !== 'string' || typeof item.inherits !== 'string') return [];
              return [{
                type, name: item.name, inherits: item.inherits,
                hasMatchingSystemPreset: item.has_matching_system_preset === true,
                modifiedGcodeKeys: Array.isArray(item.modified_gcode_keys)
                  ? item.modified_gcode_keys.filter((key): key is string => typeof key === 'string') : [],
              }];
            }) : undefined,
            filamentSlotChanges: Array.isArray(warnings.filament_slot_changes) ? warnings.filament_slot_changes.flatMap((change) => {
              if (!change || typeof change !== 'object') return [];
              const item = change as Record<string, unknown>;
              if (!Number.isInteger(item.slot) || (item.slot as number) < 1 || typeof item.before !== 'string' ||
                  typeof item.after !== 'string' || item.reason !== 'native-compatibility') return [];
              return [{ slot: item.slot as number, before: item.before, after: item.after, reason: 'native-compatibility' as const }];
            }) : undefined,
          } : undefined,
          presetSnapshot: r.preset_snapshot && typeof r.preset_snapshot === 'object'
            && (r.preset_snapshot as Record<string, unknown>).ok === true
            ? normalizeProfileSnapshot(r.preset_snapshot as Record<string, unknown>) as ProfileSnapshot : undefined,
          ...(r.plate_session ? (() => {
            const plateSession = normalizePlateMutationResult(r.plate_session);
            return plateSession.ok ? { plateSession } : {};
          })() : {}),
          ...(nativeScopedConfig ? { nativeScopedConfig } : {}),
          ...(historyStatus ? { historyStatus } : {}),
        };
      } finally {
        drainTaskMessages(m);
        m._free(ptr);
        if (onProgress) progressListeners.delete(onProgress);
      }
    },

    async importProjectGeometry(bytes: Uint8Array, displayName?: string, onProgress?: ProjectProgressCallback): Promise<ProjectLoadResult> {
      const m = await module();
      const ptr = writeBytes(m, bytes);
      if (onProgress) progressListeners.add(onProgress);
      try {
        const r = callJson(m, 'orc_import_project_geometry', ['pointer', 'number', 'string'],
          [ptr, bytes.length, displayName ?? '']) as Record<string, unknown>;
        if (!r.ok) return { ...r, bedTypeNormalization: null } as unknown as ProjectLoadResult;
        const bedTypeNormalization = normalizeBedTypeNormalization(r.bed_type_normalization);
        if (bedTypeNormalization === undefined) return { ok: false, objects: 0, instances: 0, bedTypeNormalization: null, error: 'invalid project bed type normalization' };
        // Keep the public result shape identical to loadProject's geometry
        // mode without making the worker or callers know a second bridge op.
        return {
          ok: true,
          bedTypeNormalization,
          objects: Number(r.objects ?? 0),
          instances: Number(r.instances ?? 0),
          mode: 'geometry-only',
          displayName: typeof r.display_name === 'string' ? r.display_name : undefined,
          compatibility: r.compatibility as ProjectLoadResult['compatibility'],
          projectSettingsAvailable: r.project_settings_available === true,
          isBbl3mf: r.is_bbl_3mf === true,
          isOrca3mf: r.is_orca_3mf === true,
          fileVersion: typeof r.file_version === 'string' ? r.file_version : undefined,
          multiPlate: r.multi_plate === true,
          plateCount: Number(r.plate_count ?? 0),
          embeddedPresetWarnings: r.embedded_preset_warnings ? {
            present: (r.embedded_preset_warnings as Record<string, unknown>).present === true,
            count: Number((r.embedded_preset_warnings as Record<string, unknown>).count ?? 0),
            printerCount: Number((r.embedded_preset_warnings as Record<string, unknown>).printer_count ?? 0),
            processCount: Number((r.embedded_preset_warnings as Record<string, unknown>).process_count ?? 0),
            filamentCount: Number((r.embedded_preset_warnings as Record<string, unknown>).filament_count ?? 0),
            modifiedPrinterGcode: (r.embedded_preset_warnings as Record<string, unknown>).modified_printer_gcode === true,
            modifiedFilamentGcode: (r.embedded_preset_warnings as Record<string, unknown>).modified_filament_gcode === true,
            missingSystemPreset: (r.embedded_preset_warnings as Record<string, unknown>).missing_system_preset === true,
            requiresConfirmation: (r.embedded_preset_warnings as Record<string, unknown>).requires_confirmation === true,
          } : undefined,
          ...(r.plate_session ? (() => {
            const plateSession = normalizePlateMutationResult(r.plate_session);
            return plateSession.ok ? { plateSession } : {};
          })() : {}),
        };
      } finally {
        drainTaskMessages(m);
        m._free(ptr);
        if (onProgress) progressListeners.delete(onProgress);
      }
    },

    async addVolume(request: AddVolumeRequest, bytes?: Uint8Array): Promise<AddVolumeResult> {
      const m = await module();
      const ptr = bytes ? writeBytes(m, bytes) : 0;
      try {
        return normalizeStructuralResult<AddVolumeResult>(callJson(m, 'orc_add_volume',
          ['string', 'pointer', 'number'], [JSON.stringify(request), ptr, bytes?.length ?? 0]), value => modelCounts(value, 'volumeId') && value.volumeId !== 0);
      } finally {
        if (bytes) m._free(ptr);
      }
    },

    async addShape(type: string, name?: string): Promise<LoadModelResult> {
      const m = await module();
      return normalizeLoadModelResult(callJson(m, 'orc_add_shape', ['string', 'string'],
                      [type, name ?? '']));
    },

    async clearModel(): Promise<ClearModelResult> {
      const m = await module();
      return normalizeClearResult(callJson(m, 'orc_clear_model', [], []));
    },

    async setInstanceOffset(objIdx: number, instIdx: number, x: number, y: number, z: number) {
      const m = await module();
      return callJson(m, 'orc_set_instance_offset',
                      ['number', 'number', 'number', 'number', 'number'],
                      [objIdx, instIdx, x, y, z]) as { ok: boolean; error?: string };
    },

    async setModelTransform(objIdx, volumeIdx, instIdx, instanceTransform, volumeTransform) {
      const m = await module();
      return callJson(m, 'orc_set_model_transform',
        ['number', 'number', 'number', 'string', 'string'],
        [objIdx, volumeIdx, instIdx, JSON.stringify(instanceTransform), JSON.stringify(volumeTransform)],
      ) as { ok: boolean; error?: string };
    },

    async setModelTransforms(transactionId, transforms, operation) {
      const m = await module();
      const raw = callProfiledJson(m, 'orc_set_model_transforms', ['string', 'string', 'string'],
        [transactionId, JSON.stringify(transforms), operation]);
      if (!raw || typeof raw !== 'object' || (raw as Record<string, unknown>).ok !== true)
        return { ok: false, error: typeof (raw as Record<string, unknown> | null)?.error === 'string'
          ? (raw as Record<string, unknown>).error as string : 'atomic model transform failed' };
      const plateSession = normalizeModelPlateMutation(raw);
      return plateSession.ok ? { ok: true, plateSession } : { ok: false, error: plateSession.error };
    },

    async getModelMesh(): Promise<ModelMeshResult> {
      const m = await module();
      const decoded = decodeModelGeometry(m, callJson(m, 'orc_get_model_mesh', [], []), geometrySession);
      const resources = new Map(decoded.geometries.map((geometry) => [geometry.geometryKey, geometry]));
      return { ok: true, paintGeometries: decoded.paintGeometries, objects: decoded.meshes.map((mesh) => {
        const geometry = resources.get(mesh.geometryKey);
        if (!geometry) throw new Error(`missing model geometry ${mesh.geometryKey}`);
        return { ...mesh, ...geometry };
      }) };
    },

    async getModelScenePatch(objectIds, knownGeometryKeys, knownPaintGeometryKeys = []): Promise<ModelScenePatchResult> {
      const m = await module();
      const prefix = `${geometrySession}:`;
      const knownVolumeIds = knownGeometryKeys.filter((key) => key.startsWith(prefix)).map((key) => Number(key.slice(prefix.length)));
      const paintPrefix = `${geometrySession}:paint:`;
      const nativeKnownPaintKeys = knownPaintGeometryKeys
        .filter((key) => key.startsWith(paintPrefix))
        .map((key) => key.slice(paintPrefix.length));
      const raw = callJson(m, 'orc_get_model_scene_patch', ['string'],
        [JSON.stringify({ object_ids: objectIds, known_volume_ids: knownVolumeIds,
          known_paint_keys: nativeKnownPaintKeys })]);
      const patch = raw as { object_order: number[]; objects: ModelStructureResult['objects'] };
      // Decode first so native geometry allocations are released even when the
      // accompanying structure metadata is invalid.
      const decoded = decodeModelGeometry(m, raw, geometrySession, knownGeometryKeys, knownPaintGeometryKeys);
      if (!Array.isArray(patch.object_order) || !modelStructure(patch.objects))
        throw new Error('invalid model scene patch');
      return { ok: true, objectOrder: patch.object_order, objects: patch.objects, ...decoded };
    },

    async previewLayerHeight(target) {
      return layerHeightFrame(await module(), target, 'preview');
    },

    async beginLayerHeightStroke(target) {
      const { strokeId } = layerHeightRequest(await module(), target, 'begin');
      if (typeof strokeId !== 'number' || !Number.isSafeInteger(strokeId) || strokeId <= 0)
        throw new Error('Invalid layer height stroke');
      return strokeId;
    },

    async sampleLayerHeightStroke(command) {
      return layerHeightFrame(await module(), command, 'samples');
    },

    async cancelLayerHeightStroke(command) {
      layerHeightRequest(await module(), command, 'cancel');
    },

    async finishLayerHeightStroke(command) {
      const result = callJson(await module(), 'orc_layer_height', ['string'], [JSON.stringify({ ...command, operation: 'finish' })]);
      if (isRecord(result) && result.ok === true && result.changed === false) return { ok: true, changed: false };
      return normalizeStructuralResult<ModelMutationResult<{ changed: true }>>(result, value => value.changed === true);
    },

    async readLayerHeight(target) {
      const result = callJson(await module(), 'orc_layer_height', ['string'], [JSON.stringify({ ...target, operation: 'read' })]);
      if (!isRecord(result) || result.ok !== true || !isLayerHeightProfile(result.profile, target))
        throw new Error(isRecord(result) && typeof result.error === 'string' ? result.error : 'Invalid layer height profile');
      return result.profile;
    },

    async editLayerHeight(command) {
      const result = callJson(await module(), 'orc_layer_height', ['string'], [JSON.stringify(command)]);
      if (isRecord(result) && result.ok === true && result.changed === false) return { ok: true, changed: false };
      return normalizeStructuralResult<ModelMutationResult<{ changed: true }>>(result, value => value.changed === true);
    },

    async editHeightRanges(command: HeightRangeCommand): Promise<HeightRangeEditResult> {
      const m = await module();
      const result = callJson(m, 'orc_edit_height_ranges', ['string'], [JSON.stringify(command)]);
      if (!isRecord(result) || result.ok !== true)
        return { ok: false, error: isRecord(result) && typeof result.error === 'string' ? result.error : 'Height range edit failed' };
      if (typeof result.changed !== 'boolean' || !Array.isArray(result.selection) || !result.selection.every(heightRangeBounds))
        return { ok: false, error: 'Invalid height range edit response' };
      if (!result.changed) return { ok: true, changed: false, selection: result.selection };
      return normalizeStructuralResult<ModelMutationResult<{ changed: true; selection: HeightRangeBounds[] }>>(result);
    },

    async getModelStructure(): Promise<ModelStructureResult> {
      const m = await module();
      const result = callJson(m, 'orc_get_model_structure', [], []);
      if (!isRecord(result) || result.ok !== true || !modelStructure(result.objects))
        return { ok: false, objects: [], error: isRecord(result) && typeof result.error === 'string' ? result.error : 'invalid model structure' };
      return result as unknown as ModelStructureResult;
    },

    async deleteObjects(objectIds: number[]): Promise<DeleteObjectsResult> {
      const m = await module();
      return normalizeDeleteResult(callJson(m, 'orc_delete_objects', ['string'],
                      [JSON.stringify(objectIds)])) as DeleteObjectsResult;
    },

    async deleteVolumes(volumeIds: number[]): Promise<DeleteVolumesResult> {
      const m = await module();
      return normalizeDeleteResult(callJson(m, 'orc_delete_volumes', ['string'],
                      [JSON.stringify(volumeIds)])) as DeleteVolumesResult;
    },

    async cloneObjects(objectIds: number[]): Promise<CloneObjectsResult> {
      const m = await module();
      return normalizeStructuralResult<CloneObjectsResult>(callJson(m, 'orc_clone_objects', ['string'],
                      [JSON.stringify(objectIds)]), value => modelIds(value.newObjectIds) && modelCounts(value, 'objects'));
    },

    async reorderObjects(fromObjectId: number, toIndex: number): Promise<ReorderStructureResult> {
      const m = await module();
      return normalizeStructuralResult<ReorderStructureResult>(callJson(m, 'orc_reorder_objects', ['number', 'number'],
                      [fromObjectId, toIndex]), value => modelStructure(value.objects));
    },

    async reorderVolumes(objectId: number, fromVolumeId: number, toIndex: number): Promise<ReorderStructureResult> {
      const m = await module();
      return normalizeStructuralResult<ReorderStructureResult>(callJson(m, 'orc_reorder_volumes', ['number', 'number', 'number'],
                      [objectId, fromVolumeId, toIndex]), value => modelStructure(value.objects));
    },

    async splitVolumeToParts(volumeId: number, maxExtruders = 1, remapPaint = false): Promise<SplitVolumeResult> {
      const m = await module();
      return normalizeStructuralResult<SplitVolumeResult>(callJson(m, 'orc_split_volume_to_parts', ['number', 'number', 'number'],
                      [volumeId, maxExtruders, remapPaint ? 1 : 0]), value => modelCounts(value, 'parts') && modelIds(value.newVolumeIds) && modelStructure(value.objects));
    },

    async previewSplitObject(objectId) {
      const m = await module();
      const raw = callJson(m, 'orc_preview_split_object', ['number'], [objectId]);
      if (!isRecord(raw) || raw.ok !== true)
        return { ok: false, error: isRecord(raw) && typeof raw.error === 'string' ? raw.error : 'invalid split preview' };
      if (typeof raw.autoDrop !== 'boolean' || typeof raw.floating !== 'boolean' ||
          !Number.isSafeInteger(raw.revision) || (raw.revision as number) < 0)
        return { ok: false, error: 'invalid split preview' };
      return { ok: true, autoDrop: raw.autoDrop, floating: raw.floating, revision: raw.revision as number };
    },

    async splitObjectToObjects(objectId, options): Promise<SplitObjectResult> {
      const m = await module();
      if (!options || typeof options.disableAutoDrop !== 'boolean' || !Number.isSafeInteger(options.revision) || options.revision < 0)
        return { ok: false, error: 'invalid split options' };
      return normalizeStructuralResult<SplitObjectResult>(callJson(m, 'orc_split_object_to_objects', ['number', 'number', 'number'],
                      [objectId, options.disableAutoDrop ? 1 : 0, options.revision]), value => modelIds(value.newObjectIds) && modelCounts(value, 'objects'));
    },

    async mergeObjectsToMultipart(targets: AssemblyTarget[], name: string): Promise<MergeObjectsResult> {
      const m = await module();
      return normalizeStructuralResult<MergeObjectsResult>(callJson(m, 'orc_merge_objects_to_multipart', ['string', 'string'],
                      [JSON.stringify(targets), name]), value => modelCounts(value, 'objectId', 'objects') && value.objectId !== 0);
    },

    async releaseCutPieces() {
      (await module()).ccall('orc_release_cut_pieces', 'void', [], []);
    },

    async getCutPieces(request): Promise<CutPiecesResult> {
      const m = await module();
      const raw = callJson(m, 'orc_get_cut_pieces', ['string'], [JSON.stringify(request)]);
      if (!isRecord(raw) || raw.ok !== true) return { ok: false,
        error: isRecord(raw) && typeof raw.error === 'string' ? raw.error : 'Invalid Cut pieces' };
      const ptr = normalizeCount(raw.ptr), floats = normalizeCount(raw.floats);
      try {
        if (ptr === null || floats === null || ptr % 4 || (floats > 0 && !ptr) ||
            ptr + floats * 4 > m.HEAPU8.byteLength || !Array.isArray(raw.pieces)) throw new Error('Invalid Cut piece buffer');
        const pieces = raw.pieces.map(piece => {
          if (!isRecord(piece) || typeof piece.upper !== 'boolean') throw new Error('Invalid Cut piece');
          const id = normalizeCount(piece.id), triangles = normalizeCount(piece.triangles);
          if (id === null || triangles === null) throw new Error('Invalid Cut piece geometry');
          return { id, triangles, upper: piece.upper };
        });
        if (pieces.reduce((n,p) => n+p.triangles*9,0) !== floats) throw new Error('Invalid Cut piece length');
        return { ok: true, pieces, positions: new Float32Array(m.HEAPU8.buffer, ptr, floats).slice() };
      } finally { if (ptr) m._free(ptr); }
    },

    async getCutSection(request): Promise<CutSectionResult> {
      const m = await module();
      const raw = callJson(m, 'orc_get_cut_section', ['string'], [JSON.stringify(request)]);
      if (!isRecord(raw) || raw.ok !== true) return { ok: false,
        error: isRecord(raw) && typeof raw.error === 'string' ? raw.error : 'Invalid Cut section' };
      const ptr = normalizeCount(raw.ptr), floats = normalizeCount(raw.floats);
      try {
        if (ptr === null || floats === null || ptr % 4 || (floats > 0 && !ptr) ||
            ptr + floats * 4 > m.HEAPU8.byteLength || !Array.isArray(raw.loops)) throw new Error('Invalid Cut section buffer');
        const loops = raw.loops.map(loop => {
          if (!isRecord(loop) || typeof loop.hole !== 'boolean' || typeof loop.count !== 'number' ||
              !Number.isSafeInteger(loop.count) || loop.count < 3) throw new Error('Invalid Cut section loop');
          return { count: loop.count, hole: loop.hole };
        });
        const xyFloats = loops.reduce((n, loop) => n + loop.count * 2, 0);
        const snapFloats = floats - xyFloats;
        if (snapFloats < 0 || snapFloats % 9 || !!snapFloats !== !!request.connectors?.some(c => c.type === 'snap'))
          throw new Error('Invalid Cut section length');
        const values = new Float32Array(m.HEAPU8.buffer, ptr, floats);
        if (!Array.isArray(raw.invalidConnectors) || !raw.invalidConnectors.every(v => normalizeCount(v) !== null))
          throw new Error('Invalid Cut connector validation result');
        return { ok: true, loops, invalidConnectors: raw.invalidConnectors as number[], xy: values.slice(0,xyFloats),
          snapPositions: snapFloats ? values.slice(xyFloats) : undefined };
      } finally { if (ptr) m._free(ptr); }
    },

    async applyCut(request): Promise<CutResult> {
      const raw = callJson(await module(), 'orc_apply_cut', ['string'], [JSON.stringify(request)]);
      if (isRecord(raw) && raw.ok === true && raw.changed === false) {
        if (raw.warning === 'open_edges' && !Object.hasOwn(raw, 'plate_session'))
          return { ok: true, changed: false, warning: 'open_edges' };
        return { ok: false, error: 'Invalid Cut repair response' };
      }
      return normalizeStructuralResult<Exclude<CutResult, { ok: true; changed: false }>>(raw, value =>
        value.changed === true && modelIds(value.newObjectIds) && value.newObjectIds.length > 0
        && modelStructure(value.objects) && value.newObjectIds.every(id =>
          (value.objects as ModelObjectStructure[]).some(object => object.id === id)));
    },

    async prepareModelRepair(objectId, volumeId, keepPainting): Promise<PrepareModelRepairResult> {
      const raw = callJson(await module(), 'orc_prepare_model_repair', ['number', 'number', 'number'],
        [objectId, volumeId, keepPainting ? 1 : 0]);
      if (isRecord(raw) && raw.ok === true) {
        if (raw.outcome === 'unchanged') return { ok: true, outcome: 'unchanged' };
        if (raw.outcome === 'failed' && typeof raw.reason === 'string') return { ok: true, outcome: 'failed', reason: raw.reason };
        if (raw.outcome === 'repaired' && typeof raw.volumeId === 'number' && modelIds([raw.volumeId]) &&
            typeof raw.paintingRemoved === 'boolean')
          return { ok: true, outcome: 'repaired', volumeId: raw.volumeId, paintingRemoved: raw.paintingRemoved };
      }
      return { ok: false, error: isRecord(raw) && typeof raw.error === 'string' ? raw.error : 'Invalid model repair response' };
    },

    async applyModelRepairs(volumeIds) {
      return normalizeStructuralResult<ReorderStructureResult>(callJson(await module(), 'orc_apply_model_repairs',
        ['string'], [JSON.stringify(volumeIds)]), value => modelStructure(value.objects));
    },

    async meshBoolean(request: MeshBooleanRequest): Promise<MeshBooleanResult> {
      const m = await module();
      const raw = callJson(m, 'orc_mesh_boolean', ['string'], [JSON.stringify(request)]);
      if (isRecord(raw) && raw.ok === true && raw.changed === false) {
        if (raw.warning !== 'empty_result' || Object.hasOwn(raw, 'plate_session'))
          return { ok: false, error: 'invalid empty Mesh Boolean response' };
        return { ok: true, changed: false, warning: 'empty_result' };
      }
      return normalizeStructuralResult<Exclude<MeshBooleanResult, { ok: true; changed: false }>>(raw, value => {
        if (value.changed !== true || !modelCounts(value, 'objectId', 'volumeId') ||
            value.objectId === 0 || value.volumeId === 0 || !modelStructure(value.objects) ||
            (value.warning !== null && value.warning !== 'positive_parts_only')) return false;
        const objects = value.objects as ModelObjectStructure[];
        return objects.some(object => object.id === value.objectId &&
          object.volumes.some(volume => volume.id === value.volumeId));
      });
    },

    async separateInstances(objectId: number, instanceIds: number[]): Promise<SeparateInstancesResult> {
      const m = await module();
      return normalizeStructuralResult<SeparateInstancesResult>(callJson(m, 'orc_instances_to_separate_objects', ['number', 'string'],
                      [objectId, JSON.stringify(instanceIds)]), value => modelIds(value.newObjectIds) && modelCounts(value, 'objects'));
    },

    async addInstance(objectId: number): Promise<AddInstanceResult> {
      const m = await module();
      return normalizeStructuralResult<AddInstanceResult>(callJson(m, 'orc_add_instance', ['number'], [objectId]), value => modelCounts(value, 'objectId', 'instanceId') && value.objectId !== 0 && value.instanceId !== 0);
    },

    async removeInstance(objectId: number, instanceId: number): Promise<RemoveInstanceResult> {
      const m = await module();
      return normalizeStructuralResult<RemoveInstanceResult>(callJson(m, 'orc_remove_instance', ['number', 'number'],
                      [objectId, instanceId]));
    },

    async invalidateCutInfo(objectId: number): Promise<MutationResult> {
      const m = await module();
      return callJson(m, 'orc_invalidate_cut_info', ['number'], [objectId]) as MutationResult;
    },

    async renameObject(objectId: number, name: string): Promise<MutationResult> {
      const m = await module();
      return callJson(m, 'orc_rename_object', ['number', 'string'],
                      [objectId, name]) as MutationResult;
    },

    async renameVolume(volumeId: number, name: string): Promise<MutationResult> {
      const m = await module();
      return callJson(m, 'orc_rename_volume', ['number', 'string'],
                      [volumeId, name]) as MutationResult;
    },

    async setVolumeType(volumeId: number, type: VolumeType): Promise<ModelMutationResult> {
      const m = await module();
      return normalizeStructuralResult<ModelMutationResult>(callJson(m, 'orc_set_volume_type', ['number', 'string'],
                      [volumeId, type]));
    },

    async setObjectPrintable(objectId: number, printable: boolean): Promise<ModelMutationResult> {
      const m = await module();
      return normalizeStructuralResult<ModelMutationResult>(callJson(m, 'orc_set_object_printable', ['number', 'number'],
                      [objectId, printable ? 1 : 0]));
    },

    async setObjectsAutoDrop(objectIds: number[], enabled: boolean): Promise<ModelMutationResult> {
      const m = await module();
      return normalizeStructuralResult<ModelMutationResult>(callJson(m, 'orc_set_objects_auto_drop', ['string', 'number'],
                      [JSON.stringify(objectIds), enabled ? 1 : 0]));
    },

    async setInstancePrintable(instanceId: number, printable: boolean): Promise<ModelMutationResult> {
      const m = await module();
      return normalizeStructuralResult<ModelMutationResult>(callJson(m, 'orc_set_instance_printable', ['number', 'number'],
                      [instanceId, printable ? 1 : 0]));
    },

    async arrange(request, onProgress): Promise<ArrangementResult> {
      if (arrangementAdmission || arrangementTaskId) return { ok: false, error: 'arrangement_busy' };
      arrangementAdmission = true;
      arrangementProgress = onProgress;
      try {
        const m = await module();
        const raw = callJson(m, 'orc_arrange', ['string'], [JSON.stringify({
          scope: request.scope, distance: request.distance, rotate: request.rotate, align_y: request.alignY,
          multiple_materials: request.multipleMaterials, avoid_calibration: request.avoidCalibration,
          context: request.context,
        })]);
        if (isRecord(raw) && raw.ok === false) return normalizeArrangementResult(raw);
        if (!isRecord(raw) || raw.accepted !== true || raw.kind !== 'arrange' ||
            typeof raw.task_id !== 'string' || !/^[1-9]\d*$/.test(raw.task_id))
          return { ok: false, error: 'Invalid arrangement acceptance' };
        arrangementTaskId = raw.task_id;
        arrangementAdmission = false;
        const early = earlyArrangementResults.get(raw.task_id);
        if (early) return early;
        return await new Promise<ArrangementResult>(resolve => {
          resolveArrangement = resolve;
          drainTaskMessages();
        });
      } finally {
        arrangementAdmission = false; arrangementTaskId = undefined;
        resolveArrangement = undefined; arrangementProgress = undefined;
        earlyArrangementResults.clear();
      }
    },

    async cancelArrangement() {
      const m = await module();
      if (!runtimeThreaded || !arrangementTaskId) return { ok: false, error: 'No cancellable arrangement' };
      const raw = callJson(m, 'orc_cancel_arrangement', ['string'], [arrangementTaskId]);
      if (isRecord(raw) && raw.ok === true) return { ok: true };
      return { ok: false, error: isRecord(raw) && raw.ok === false && typeof raw.error === 'string'
        ? raw.error : 'Invalid arrangement cancellation response' };
    },

    async slice(config: Record<string, string>, onProgress?: (percent: number, text: string) => void): Promise<SliceResultStatus> {
      const m = await module();
      // The bridge callback was registered at module init (module()) — the
      // bridge's g_progress persists across calls, so every slice reports
      // progress even with no listener attached; here we just subscribe.
      if (onProgress) progressListeners.add(onProgress);
      try {
        if (!runtimeThreaded) serialSliceAdmissionInProgress = true;
        let raw: unknown;
        try {
          raw = callJson(m, 'orc_slice', ['string'], [JSON.stringify(config)]);
        } finally {
          serialSliceAdmissionInProgress = false;
        }
        if (isRecord(raw) && raw.accepted === true) return await awaitSliceTask(raw);
        drainTaskMessages(m);
        return normalizeSliceResultStatus(raw);
      } finally {
        if (onProgress) progressListeners.delete(onProgress);
      }
    },

    async slicePlate(target: PlateOperationTarget, config: Record<string, string>, onProgress?: (percent: number, text: string) => void,
      onDiagnostics?: (event: SliceDiagnosticEvent) => void, thumbnail?: RgbaThumbnail): Promise<SliceResultStatus> {
      if (thumbnail) validateRgbaThumbnail(thumbnail);
      const m = await module();
      let pixels = 0;
      if (onProgress) progressListeners.add(onProgress);
      try {
        if (!runtimeThreaded) serialSliceAdmissionInProgress = true;
        sliceDiagnosticAdmission = true;
        let raw: unknown;
        try {
          if (thumbnail) {
            pixels = Number(m._malloc(thumbnail.rgba.byteLength));
            if (!pixels) throw new Error('slice thumbnail allocation failed');
            m.HEAPU8.set(thumbnail.rgba, pixels);
          }
          raw = callJson(m, 'orc_slice_plate', ['string', 'string', 'number', 'string'], [
            JSON.stringify(config), target.plateId, target.inputRevision, JSON.stringify(thumbnail ? {
              width: thumbnail.width, height: thumbnail.height, pixels_ptr: pixels, pixels_length: thumbnail.rgba.byteLength,
            } : null),
          ]);
        } finally {
          // Native admission owns a copy before an asynchronous task or replacement is accepted.
          if (pixels) m._free(pixels);
          serialSliceAdmissionInProgress = false;
          sliceDiagnosticAdmission = false;
        }
        if (isRecord(raw) && raw.accepted === true) return await awaitSliceTask(raw, onDiagnostics);
        drainTaskMessages(m);
        return normalizeSliceResultStatus(raw);
      } finally {
        earlySliceDiagnostics.clear();
        if (onProgress) progressListeners.delete(onProgress);
      }
    },

    async getSliceResult(expectedReceipt: SliceResultReceipt): Promise<ClientSliceResult> {
      const m = await module();
      const generation = Number(expectedReceipt.resultGeneration);
      if (!Number.isSafeInteger(generation) || generation < 1)
        throw new Error('slice result receipt has an invalid generation');
      const r = callJson(m, 'orc_get_slice_result', ['string', 'number', 'number'], [
        expectedReceipt.plateId, expectedReceipt.inputStamp, generation,
      ]) as {
        ok: boolean; error?: string; objects?: number; layers?: number; preview_version?: number;
        status?: ResultReadStatus;
        receipt?: { plate_id?: string; input_stamp?: number; result_generation?: string; slice_task_id?: string };
        metadata?: {
          result_id?: number; source_filename?: string;
          layer_ranges?: Array<{ id: number; z: number; first_segment: number; segment_count: number }>;
          feature_palette?: Array<ToolpathFeature & { role: number }>;
          extruder_palette?: Array<ToolpathFeature & { tool?: number }>;
          source_line_mapping?: { available: boolean; line_count: number };
          source_text?: { available: boolean; byte_length?: number };
          analysis?: {
            summary?: {
              estimated_time_seconds?: number;
              filament_length_meters?: number;
              filament_weight_grams?: number;
              filament_cost?: number;
            };
            feature_statistics?: Array<{
              feature_id: number;
              time_seconds?: number;
              filament_length_meters?: number;
              filament_weight_grams?: number;
            }>;
            move_statistics: Array<{ move_type: number; time_seconds: number; distance_mm: number; count: number }>;
          };
        };
        toolpath?: {
          segment_count?: number;
          starts_ptr?: number; ends_ptr?: number;
          layer_id_ptr?: number; move_order_ptr?: number; gcode_id_ptr?: number;
          move_type_ptr?: number; extrusion_role_ptr?: number;
          extruder_id_ptr?: number; color_print_id_ptr?: number;
          width_ptr?: number; height_ptr?: number;
          metrics?: Record<string, { ptr: number; count: number }>;
        };
      };
      if (!r.ok) return {
        ...r, status: r.status ?? 'failed',
        objects: 0, layers: 0,
      } as unknown as ClientSliceResult;
      const rawReceipt = r.receipt;
      if (!rawReceipt || typeof rawReceipt.plate_id !== 'string' ||
          !Number.isSafeInteger(rawReceipt.input_stamp) || rawReceipt.input_stamp! < 0 ||
          typeof rawReceipt.result_generation !== 'string' || !/^[1-9]\d*$/.test(rawReceipt.result_generation) ||
          typeof rawReceipt.slice_task_id !== 'string' || !/^\d+$/.test(rawReceipt.slice_task_id))
        throw new Error('slice result bridge returned an invalid receipt');
      const receipt: SliceResultReceipt = {
        plateId: rawReceipt.plate_id,
        inputStamp: rawReceipt.input_stamp!,
        resultGeneration: rawReceipt.result_generation,
        sliceTaskId: rawReceipt.slice_task_id,
      };
      if (receipt.plateId !== expectedReceipt.plateId ||
          receipt.inputStamp !== expectedReceipt.inputStamp ||
          receipt.resultGeneration !== expectedReceipt.resultGeneration ||
          receipt.sliceTaskId !== expectedReceipt.sliceTaskId) {
        return {
          ok: false, status: 'stale', receipt, objects: 0, layers: 0,
          error: 'slice result projection was superseded',
        } as unknown as ClientSliceResult;
      }
      if (r.preview_version !== 2 || !r.metadata || !r.toolpath)
        throw new Error('slice result bridge returned an invalid v2 envelope');

      const requireInteger = (value: unknown, field: string, minimum = 0): number => {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum)
          throw new Error(`slice result bridge returned an invalid ${field}`);
        return value;
      };
      const requirePointer = (value: unknown, field: string, byteLength: number): number => {
        const pointer = requireInteger(value, `${field} pointer`);
        if ((byteLength > 0 && pointer === 0) || (byteLength === 0 && pointer !== 0))
          throw new Error(`slice result bridge returned an invalid ${field} buffer`);
        return pointer;
      };
      const t = r.toolpath;
      const segmentCount = requireInteger(t.segment_count, 'segment count');
      const metadataRaw = r.metadata;
      const resultId = requireInteger(metadataRaw.result_id, 'result id');
      if (!Array.isArray(metadataRaw.layer_ranges) || !Array.isArray(metadataRaw.feature_palette))
        throw new Error('slice result bridge returned incomplete v2 metadata');
      const featurePalette = metadataRaw.feature_palette;
      const roleToFeatureId = new Map<number, number>();
      featurePalette.forEach((entry, index) => {
        if (!entry || !Number.isSafeInteger(entry.id) || entry.id !== index ||
            !Number.isSafeInteger(entry.role) || typeof entry.name !== 'string' ||
            !Array.isArray(entry.color) || entry.color.length !== 3 ||
            !entry.color.every((value) => typeof value === 'number' && Number.isFinite(value)) ||
            roleToFeatureId.has(entry.role))
          throw new Error('slice result bridge returned an invalid feature palette');
        roleToFeatureId.set(entry.role, entry.id);
      });
      const readF32 = (ptr: number | undefined, count: number, field: string): Float32Array => {
        const address = requirePointer(ptr, field, count * Float32Array.BYTES_PER_ELEMENT);
        return count > 0 ? new Float32Array(readBytes(m, address, count * 4).buffer) : new Float32Array(0);
      };
      const readU32 = (ptr: number | undefined, count: number, field: string): Uint32Array => {
        const address = requirePointer(ptr, field, count * Uint32Array.BYTES_PER_ELEMENT);
        return count > 0 ? new Uint32Array(readBytes(m, address, count * 4).buffer) : new Uint32Array(0);
      };
      const readU16 = (ptr: number | undefined, count: number, field: string): Uint16Array => {
        const address = requirePointer(ptr, field, count * Uint16Array.BYTES_PER_ELEMENT);
        return count > 0 ? new Uint16Array(readBytes(m, address, count * 2).buffer) : new Uint16Array(0);
      };
      const readU8 = (ptr: number | undefined, count: number, field: string): Uint8Array => {
        const address = requirePointer(ptr, field, count * Uint8Array.BYTES_PER_ELEMENT);
        return count > 0 ? readBytes(m, address, count) : new Uint8Array(0);
      };
      const requiredPointers: Array<[unknown, string, number]> = [
        [t.starts_ptr, 'starts', segmentCount * 3 * Float32Array.BYTES_PER_ELEMENT],
        [t.ends_ptr, 'ends', segmentCount * 3 * Float32Array.BYTES_PER_ELEMENT],
        [t.layer_id_ptr, 'layer ids', segmentCount * Uint32Array.BYTES_PER_ELEMENT],
        [t.move_order_ptr, 'move orders', segmentCount * Uint32Array.BYTES_PER_ELEMENT],
        [t.gcode_id_ptr, 'G-code ids', segmentCount * Uint32Array.BYTES_PER_ELEMENT],
        [t.move_type_ptr, 'move types', segmentCount * Uint8Array.BYTES_PER_ELEMENT],
        [t.extrusion_role_ptr, 'extrusion roles', segmentCount * Uint16Array.BYTES_PER_ELEMENT],
        [t.extruder_id_ptr, 'extruder ids', segmentCount * Uint8Array.BYTES_PER_ELEMENT],
        [t.color_print_id_ptr, 'colour-print ids', segmentCount * Uint8Array.BYTES_PER_ELEMENT],
        [t.width_ptr, 'widths', segmentCount * Float32Array.BYTES_PER_ELEMENT],
        [t.height_ptr, 'heights', segmentCount * Float32Array.BYTES_PER_ELEMENT],
      ];
      for (const [pointer, field, byteLength] of requiredPointers)
        requirePointer(pointer, field, byteLength);
      for (const [wireName, field] of Object.entries({
        feedrate: 'feedrate', actual_feedrate: 'actualFeedrate',
        volumetric_flow: 'volumetricFlow', actual_volumetric_flow: 'actualVolumetricFlow',
        fan_speed: 'fanSpeed', temperature: 'temperature', pressure_advance: 'pressureAdvance',
        acceleration: 'acceleration', jerk: 'jerk', time: 'time', layer_duration: 'layerDuration',
      })) {
        const descriptor = t.metrics?.[wireName];
        if (descriptor !== undefined) {
          if (!descriptor || descriptor.count !== segmentCount)
            throw new Error(`slice result bridge returned an invalid ${wireName} metric`);
          requirePointer(descriptor.ptr, `${wireName} metric`, descriptor.count * Float32Array.BYTES_PER_ELEMENT);
        }
      }
      const starts = readF32(t.starts_ptr, segmentCount * 3, 'starts');
      const ends = readF32(t.ends_ptr, segmentCount * 3, 'ends');
      const layerIds = readU32(t.layer_id_ptr, segmentCount, 'layer ids');
      const roles = readU16(t.extrusion_role_ptr, segmentCount, 'extrusion roles');
      const metricKeyMap: Record<string, keyof PreviewToolpathMetrics> = {
        feedrate: 'feedrate', actual_feedrate: 'actualFeedrate',
        volumetric_flow: 'volumetricFlow', actual_volumetric_flow: 'actualVolumetricFlow',
        fan_speed: 'fanSpeed', temperature: 'temperature', pressure_advance: 'pressureAdvance',
        acceleration: 'acceleration', jerk: 'jerk', time: 'time', layer_duration: 'layerDuration',
      };
      const metrics: PreviewToolpathMetrics = {};
      for (const [wireName, field] of Object.entries(metricKeyMap)) {
        const descriptor = t.metrics?.[wireName];
        if (descriptor !== undefined) {
          metrics[field] = readF32(descriptor.ptr, descriptor.count, `${wireName} metric`);
        }
      }
      const metricRanges: PreviewAnalysis['metricRanges'] = {};
      for (const [field, values] of Object.entries(metrics) as Array<[PreviewMetricKey, Float32Array]>) {
        let min = Infinity;
        let max = -Infinity;
        for (const value of values) {
          if (!Number.isFinite(value)) continue;
          min = Math.min(min, value);
          max = Math.max(max, value);
        }
        if (min !== Infinity) metricRanges[field] = { min, max };
      }
      const rawAnalysis = metadataRaw.analysis;
      const analysis: PreviewAnalysis | undefined = rawAnalysis ? {
        summary: {
          ...(Number.isFinite(rawAnalysis.summary?.estimated_time_seconds) ? {
            estimatedTimeSeconds: rawAnalysis.summary?.estimated_time_seconds,
          } : {}),
          ...(Number.isFinite(rawAnalysis.summary?.filament_length_meters) ? {
            filamentLengthMeters: rawAnalysis.summary?.filament_length_meters,
          } : {}),
          ...(Number.isFinite(rawAnalysis.summary?.filament_weight_grams) ? {
            filamentWeightGrams: rawAnalysis.summary?.filament_weight_grams,
          } : {}),
          ...(Number.isFinite(rawAnalysis.summary?.filament_cost) ? {
            filamentCost: rawAnalysis.summary?.filament_cost,
          } : {}),
        },
        featureStatistics: (rawAnalysis.feature_statistics ?? []).map((stats) => ({
          featureId: stats.feature_id,
          ...(Number.isFinite(stats.time_seconds) ? { timeSeconds: stats.time_seconds } : {}),
          ...(Number.isFinite(stats.filament_length_meters) ? { filamentLengthMeters: stats.filament_length_meters } : {}),
          ...(Number.isFinite(stats.filament_weight_grams) ? { filamentWeightGrams: stats.filament_weight_grams } : {}),
        })),
        moveStatistics: rawAnalysis.move_statistics.map((stats) => ({
          moveType: stats.move_type, timeSeconds: stats.time_seconds,
          distanceMm: stats.distance_mm, count: stats.count,
        })),
        metricRanges,
      } : (Object.keys(metricRanges).length > 0 ? {
        summary: {}, featureStatistics: [], moveStatistics: [], metricRanges,
      } : undefined);
      const sourceText = metadataRaw.source_text;
      const sourceByteLength = sourceText?.byte_length;
      const metadata: PreviewMetadata = {
        resultId,
        ...(metadataRaw.source_filename ? { sourceFilename: metadataRaw.source_filename } : {}),
        layerRanges: metadataRaw.layer_ranges.map((layer) => ({
          id: layer.id, z: layer.z, firstSegment: layer.first_segment, segmentCount: layer.segment_count,
        })),
        featurePalette,
        ...(metadataRaw.extruder_palette ? { extruderPalette: metadataRaw.extruder_palette } : {}),
        ...(metadataRaw.source_line_mapping ? {
          sourceLineMapping: {
            available: metadataRaw.source_line_mapping.available,
            lineCount: metadataRaw.source_line_mapping.line_count,
          },
        } : {}),
        ...(sourceText ? {
          sourceText: {
            available: sourceText.available,
            ...(typeof sourceByteLength === 'number' && Number.isSafeInteger(sourceByteLength) && sourceByteLength >= 0
              ? { byteLength: sourceByteLength } : {}),
          },
        } : {}),
        ...(analysis ? { analysis } : {}),
      };
      const moveOrders = readU32(t.move_order_ptr, segmentCount, 'move orders');
      const gcodeIds = readU32(t.gcode_id_ptr, segmentCount, 'G-code ids');
      const features = new Uint32Array(segmentCount);
      for (let index = 0; index < roles.length; index++) {
        const featureId = roleToFeatureId.get(roles[index]!);
        if (featureId === undefined)
          throw new Error(`slice result bridge feature palette is missing role ${roles[index]}`);
        features[index] = featureId;
      }
      const sourceLineOrderValid = gcodeIds.every((line, index) => index === 0 || line >= gcodeIds[index - 1]);
      const toolpath: ClientToolpath = {
        features,
        palette: featurePalette,
        segmentCount,
        starts,
        ends,
        layerIds,
        moveOrders,
        gcodeIds,
        sourceLineOrderValid,
        moveTypes: readU8(t.move_type_ptr, segmentCount, 'move types'),
        extrusionRoles: roles,
        extruderIds: readU8(t.extruder_id_ptr, segmentCount, 'extruder ids'),
        colorPrintIds: readU8(t.color_print_id_ptr, segmentCount, 'colour-print ids'),
        widths: readF32(t.width_ptr, segmentCount, 'widths'),
        heights: readF32(t.height_ptr, segmentCount, 'heights'),
        metrics,
      };

      return {
        ok: true,
        status: 'ok', receipt,
        objects: requireInteger(r.objects, 'object count'),
        layers: requireInteger(r.layers, 'layer count'),
        toolpath, metadata,
      };
    },

    async exportGcodePlate({ receipt, filenameBase }: ExportGcodeRequest): Promise<ExportGcodeResult> {
      const m = await module();
      const generation = Number(receipt.resultGeneration);
      if (!Number.isSafeInteger(generation) || generation < 1)
        return { ok: false, status: 'failed', error: 'invalid result generation' };
      const r = callJson(m, 'orc_export_gcode_plate', ['string'], [JSON.stringify({
        receipt: { plate_id: receipt.plateId, input_stamp: receipt.inputStamp, result_generation: generation },
        filename_base: filenameBase,
      })]) as { ok: boolean; status?: ResultReadStatus; path?: string; file_name?: string; error?: string };
      if (!r.ok) return {
        ok: false, status: r.status === 'stale' || r.status === 'unavailable' ? r.status : 'failed', error: r.error ?? 'G-code export failed',
      };
      if (typeof r.path !== 'string' || !r.path || typeof r.file_name !== 'string' || !r.file_name)
        return { ok: false, status: 'failed', error: 'invalid G-code export response' };
      const path = r.path;
      const bytes = m.FS.readFile(path);
      return { ok: true, fileName: r.file_name, bytes };
    },

    async describePrintPlate(receipt: SliceResultReceipt): Promise<PrintManifestResult> {
      const m = await module();
      const generation = Number(receipt.resultGeneration);
      if (!Number.isSafeInteger(generation) || generation < 1)
        return { ok: false, status: 'failed', error: 'invalid result generation' };
      const r = callJson(m, 'orc_describe_print_plate', ['string'], [JSON.stringify({
        receipt: { plate_id: receipt.plateId, input_stamp: receipt.inputStamp, result_generation: generation },
        filename_base: '',
      })]) as { ok: boolean; status?: ResultReadStatus; manifest: PrintManifest; error?: string };
      if (!r.ok) return { ok: false, status: r.status === 'stale' || r.status === 'unavailable' ? r.status : 'failed',
        error: r.error ?? 'Print requirements unavailable' };
      return { ok: true, receipt: { ...receipt }, manifest: r.manifest };
    },

    async exportPrintPlate({ receipt, filenameBase, materialCatalogIds = [] }: ExportPrintRequest): Promise<ExportPrintResult> {
      const m = await module();
      const generation = Number(receipt.resultGeneration);
      if (!Number.isSafeInteger(generation) || generation < 1)
        return { ok: false, status: 'failed', error: 'invalid result generation' };
      const r = callJson(m, 'orc_export_print_plate', ['string'], [JSON.stringify({
        material_catalog_ids: materialCatalogIds,
        receipt: { plate_id: receipt.plateId, input_stamp: receipt.inputStamp, result_generation: generation },
        filename_base: filenameBase,
      })]) as { ok: boolean; status?: ResultReadStatus; manifest: PrintManifest; path?: string;
        config_path?: string; file_name: string; plate_index: number; gcode_path: string; error?: string };
      if (!r.ok) return { ok: false, status: r.status === 'stale' || r.status === 'unavailable' ? r.status : 'failed',
        error: r.error ?? 'Print package export failed' };
      try {
        if (!r.path || !r.config_path || !r.file_name || !r.gcode_path || r.plate_index !== 1)
          throw new Error('Invalid print package response');
        return { ok: true, receipt: { ...receipt }, manifest: r.manifest, fileName: r.file_name,
          bytes: m.FS.readFile(r.path), configBytes: m.FS.readFile(r.config_path),
          plateIndex: r.plate_index, gcodePath: r.gcode_path };
      } finally {
        // Only temporary archives are consumed. The retained G-code remains available.
        try { if (r.path) m.FS.unlink(r.path); }
        finally { if (r.config_path) m.FS.unlink(r.config_path); }
      }
    },

    async exportProject(request?: ExportProjectRequest): Promise<ExportProjectResult> {
      if (request) {
        const ids = new Set<string>();
        if (!Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 0)
          throw new RangeError('invalid project thumbnail revision');
        for (const image of request.thumbnails) {
          // miniz writes 16-bit PNG dimensions and computes its scanline
          // buffer capacity (57 + (width * 4 + 1) * height) as a signed int.
          validateRgbaThumbnail(image);
          if (!image.plateId || ids.has(image.plateId))
            throw new RangeError('invalid project plate thumbnail');
          ids.add(image.plateId);
        }
      }
      const m = await module();
      const allocations: number[] = [];
      try {
        const thumbnails = request?.thumbnails.map(image => {
          const pointer = m._malloc(image.rgba.byteLength);
          if (!pointer) throw new Error('project thumbnail allocation failed');
          allocations.push(pointer);
          m.HEAPU8.set(image.rgba, pointer);
          return { plate_id: image.plateId, width: image.width, height: image.height,
            pixels_ptr: pointer, pixels_length: image.rgba.byteLength };
        });
        const r = callJson(m, 'orc_export_project', ['string'], [JSON.stringify(request
          ? { expected_revision: request.expectedRevision, thumbnails } : {})]) as {
          ok: boolean; path?: string; bytes_ptr?: number; bytes_length?: number;
          objects?: number; plate_count?: number; error?: string;
        };
        if (!r.ok) return {
          ok: false, path: r.path ?? '', bytes: new Uint8Array(0), error: r.error,
        };
        const bytesPtr = Number(r.bytes_ptr ?? 0);
        try {
          const length = Number(r.bytes_length ?? 0);
          if (!Number.isSafeInteger(length) || length < 0 || !bytesPtr)
            throw new Error('project export bridge returned an invalid byte buffer');
          const bytes = m.HEAPU8.slice(bytesPtr, bytesPtr + length);
          return {
            ok: true, path: r.path ?? '', bytes,
            objects: Number(r.objects ?? 0), plateCount: Number(r.plate_count ?? 1),
          };
        } finally {
          if (bytesPtr) m._free(bytesPtr);
        }
      } finally {
        for (const pointer of allocations) m._free(pointer);
      }
    },

    async readTextChunk(request: PreviewTextChunkRequest): Promise<PreviewTextChunk> {
      const offset = request?.offset;
      const length = request?.length;
      if (!Number.isSafeInteger(offset) || offset < 0 ||
          !Number.isSafeInteger(length) || length < 0 ||
          length > PREVIEW_TEXT_CHUNK_MAX_BYTES)
        throw new RangeError(`preview text chunk must be a safe range of at most ${PREVIEW_TEXT_CHUNK_MAX_BYTES} bytes`);
      const m = await module();
      const generation = Number(request.receipt.resultGeneration);
      if (!Number.isSafeInteger(generation) || generation < 1)
        throw new RangeError('preview text receipt has an invalid generation');
      const r = callJson(m, 'orc_read_gcode_chunk',
        ['string', 'number', 'number', 'number', 'number', 'number'], [
        request.receipt.plateId, request.receipt.inputStamp, generation,
        // The result id is intentionally read from the caller's completed
        // result metadata in the app. A zero id is rejected by the bridge.
        request.resultId,
        offset,
        length,
      ]) as {
        ok: boolean;
        status?: ResultReadStatus;
        error?: string;
        offset?: number;
        length?: number;
        eof?: boolean;
        bytes_ptr?: number;
        bytes_length?: number;
      };
      if (!r.ok) return {
        ok: false, status: r.status ?? 'failed', error: r.error,
        offset, text: '', eof: true,
      };
      const actualOffset = Number(r.offset);
      const byteLength = Number(r.bytes_length);
      if (!Number.isSafeInteger(actualOffset) || actualOffset < 0 ||
          !Number.isSafeInteger(byteLength) || byteLength < 0 ||
          byteLength > PREVIEW_TEXT_CHUNK_MAX_RESPONSE_BYTES || !r.bytes_ptr)
        throw new Error('preview text bridge returned an invalid chunk');
      const bytes = readBytes(m, Number(r.bytes_ptr), byteLength);
      // The bridge aligns the range to UTF-8 boundaries. Decode as one
      // complete chunk so no decoder state leaks across coalesced requests.
      return {
        offset: actualOffset,
        text: new TextDecoder('utf-8', { fatal: false }).decode(bytes),
        eof: r.eof === true,
      };
    },

    async readTextLines(request: PreviewTextLinesRequest): Promise<PreviewTextLines> {
      const startLine = request?.startLine;
      const lineCount = request?.lineCount;
      if (!Number.isSafeInteger(request?.resultId) || request.resultId < 1 ||
          !Number.isSafeInteger(startLine) || startLine < 1 ||
          !Number.isSafeInteger(lineCount) || lineCount < 1 || lineCount > PREVIEW_TEXT_LINES_MAX)
        throw new RangeError(`preview text page must contain 1-${PREVIEW_TEXT_LINES_MAX} lines`);
      const m = await module();
      const generation = Number(request.receipt.resultGeneration);
      if (!Number.isSafeInteger(generation) || generation < 1)
        throw new RangeError('preview text receipt has an invalid generation');
      const r = callJson(m, 'orc_read_gcode_lines',
        ['string', 'number', 'number', 'number', 'number', 'number'], [
        request.receipt.plateId, request.receipt.inputStamp, generation,
        request.resultId, startLine, lineCount,
      ]) as {
        ok: boolean; status?: ResultReadStatus; error?: string; start_line?: number; line_count?: number;
        eof?: boolean; bytes_ptr?: number; bytes_length?: number;
      };
      if (!r.ok) return {
        ok: false, status: r.status ?? 'failed', error: r.error,
        startLine, lineCount: 0, text: '', eof: true,
      };
      const actualStart = Number(r.start_line);
      const actualCount = Number(r.line_count);
      const byteLength = Number(r.bytes_length ?? 0);
      if (!Number.isSafeInteger(actualStart) || actualStart < 1 ||
          !Number.isSafeInteger(actualCount) || actualCount < 1 || actualCount > PREVIEW_TEXT_LINES_MAX ||
          !Number.isSafeInteger(byteLength) || byteLength < 0 ||
          byteLength > PREVIEW_TEXT_CHUNK_MAX_BYTES || !r.bytes_ptr)
        throw new Error('preview text bridge returned an invalid page');
      const bytes = readBytes(m, Number(r.bytes_ptr), byteLength);
      return {
        startLine: actualStart,
        lineCount: actualCount,
        text: new TextDecoder('utf-8', { fatal: false }).decode(bytes),
        eof: r.eof === true,
      };
    },

    async listFilesystemDirectory(path: string) {
      const directory = requireAbsoluteFilesystemPath(path);
      const m = await module();
      if (!m.FS.readdir || !m.FS.stat || !m.FS.isDir)
        throw new Error('Emscripten filesystem metadata APIs are unavailable');

      const directoryStat = m.FS.stat(directory);
      if (!m.FS.isDir(directoryStat.mode))
        throw new Error(`ENOTDIR: not a directory: ${directory}`);

      return m.FS.readdir(directory)
        .filter((name) => name !== '.' && name !== '..')
        .map((name) => {
          const entryStat = m.FS.stat!(filesystemChildPath(directory, name));
          const isDirectory = m.FS.isDir!(entryStat.mode);
          return {
            name,
            isDirectory,
            sizeBytes: isDirectory ? null : entryStat.size,
          };
        })
        .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    },

    async readFilesystemFile(path: string) {
      const filePath = requireAbsoluteFilesystemPath(path);
      const m = await module();
      if (!m.FS.stat || !m.FS.isDir || !m.FS.isFile)
        throw new Error('Emscripten filesystem metadata APIs are unavailable');

      const fileStat = m.FS.stat(filePath);
      if (m.FS.isDir(fileStat.mode)) throw new Error(`EISDIR: is a directory: ${filePath}`);
      if (!m.FS.isFile(fileStat.mode)) throw new Error(`EINVAL: not a regular file: ${filePath}`);
      // FS.readFile returns a snapshot, but make ownership explicit: the Worker
      // transfers this buffer to the caller, which must not detach MEMFS data.
      return new Uint8Array(m.FS.readFile(filePath));
    },

    async readLog(): Promise<ReadLogResult> {
      const m = await module();
      try {
        const bytes = m.FS.readFile('/tmp/orca.log');
        return { ok: true, path: '/tmp/orca.log', bytes };
      } catch (error) {
        // No log file yet (nothing was logged at or above the filter level,
        // or init never ran) — report it, not throw.
        return { ok: false, path: '/tmp/orca.log', bytes: new Uint8Array(0), error: String(error) };
      }
    },

    async cancel(): Promise<CancelResult> {
      const m = await module();
      return callJson(m, 'orc_cancel', [], []) as CancelResult;
    },
  };
  clientAdmissionChecks.set(client, async (observedEpoch) => {
    const m = await module();
    return callJson(m, 'orc_check_serial_admission', ['string'], [observedEpoch]) as Record<string, unknown>;
  });
  if (REAL_PROJECT_PROFILE_BUILD) {
    (client as unknown as Record<string, () => Promise<unknown>>).realProjectProfileActiveSliceCount = async () => {
      const m = await module();
      return m.ccall('orc_real_project_profile_active_slice_count', 'number', [], []);
    };
    (client as unknown as Record<string, () => Promise<unknown>>).takeRealProjectProfileSnapshot = async () => {
      const m = await module();
      const native = callJson(m, 'orc_take_real_project_profile_snapshot', [], []) as Record<string, unknown>;
      return {
        ...native,
        js_profile_identity: REAL_PROJECT_PROFILE_JS_SENTINEL,
        js_wasm_calls: realProjectProfileCalls!.splice(0),
        wasm_heap_buffer_bytes_after_read: m.HEAPU8.buffer.byteLength,
      };
    };
  }
  return client;
}
