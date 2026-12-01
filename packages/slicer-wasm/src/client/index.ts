/// <reference path="../env.d.ts" />
// packages/slicer-wasm/src/client/index.ts
export { createClient, normalizeHistoryContext } from './client';
export { inspectRemotePrintBundle } from './remotePrint';
export type { RemotePrintMetadata } from './remotePrint';
export { startWorker, createWorkerClient } from './worker';
export { mountNativeTemporaryDirectory } from './temporaryFilesystem';
export type { WorkerMessage, WorkerTransport } from './worker';
export type {
  DeviceFilamentOptions, SlicerClient, OrcaModule, OrcaModuleFactory,
  ArrangementRequest, ArrangementResult, ArrangementParkingReason, ArrangementPlateSessionMutation,
  HeightRangeBounds, HeightRangeTarget, HeightRangeRow, HeightRangeCommand, HeightRangeEditResult,
  ModelMutationResult, ModelPlateSessionMutation, InitResult, FilamentCatalogItem, PresetInfo, PresetSelection, ProfileSnapshot, PrinterPicker, BedTypeCapabilities,
  FilamentColourProvenance, FilamentNativeColour, FilamentColourDisplay,
  ColorDecomposeQuery, ColorDecomposeProposal, MixedFilamentRecipe, StoredMixedFilament, MixedFilamentPoint, MixedFilamentPreview, MixedFilamentRequest, MixedFilamentRecommendation, MixedFilamentTrianglePalette,
  FilamentSessionSlot, FilamentNativeMapping,
  AutoFlushPolicy, FlushingVolumesSnapshot, FlushingVolumesSnapshotResult, FlushingVolumesRequest, FilamentFlushingState, FilamentSessionCapabilities, FilamentAssignmentTarget,
  FilamentAssignmentProjection, FilamentAssignmentProjectionSet,
  FilamentSessionRevisions, FilamentSessionStatus, FilamentSessionSnapshot,
  FilamentSessionSnapshotError, FilamentSessionSnapshotResult,
  AtomicCommandSuccessEnvelope, AtomicCommandErrorEnvelope, AtomicCommandResult,
  NativePrimeTowerProjectionStage, NativePerformanceSample, NativePerformanceProfile,
  FilamentMutationSummary, FilamentMutationResult, FilamentMutationResultOrError,
  FilamentCommandRequest, FilamentSlotPresetRequest, FilamentSlotColourRequest,
  FilamentSlotDeleteRequest, FilamentSlotMergeRequest,
  MaterialImportSource, MaterialImportRequest, MaterialImportMatch, MaterialImportPreparation, MaterialImportApplication, PrinterSynchronizationRequest,
  RememberedFilamentRackPreference, PrinterTransitionMutationReceipt, PrinterTransitionSuccess,
  PrinterTransitionError, PrinterTransitionResult,
  FilamentAssignmentTargetRequest, FilamentAssignmentRequest,
  FilamentRoutingTarget, FilamentRoutingProjection, FilamentRoutingTargetRequest,
  FilamentRoutingSelector, FilamentRoutingRequest,
  PlateSessionPlate, PlateSessionInstance, PlateSessionInstanceTransform, PlateSessionSnapshot,
  PlateSessionMutation, PlateSelection, PlateSessionSnapshotError, PlateSessionSnapshotResult, PlateSessionMutationResult, PlateSelectionResult,
  PrimeTowerBuildArea, PrimeTowerFootprint, PrimeTowerBand, PrimeTowerPlateProjection,
  PrimeTowerProjection, PrimeTowerProjectionError, PrimeTowerProjectionResult,
  PrimeTowerMoveRequest, PrimeTowerMoveMutation, PrimeTowerMoveResult, PrimeTowerMoveResultOrError,
  NativeScopedConfigSnapshot, NativeScopedConfigScope, NativeScopedConfigTargetIdentity, NativeScopedConfigTarget,
  NativeScopedConfigMutationOperation, NativeScopedConfigMutationRequest,
  NativeScopedConfigTargetReplacement, NativeScopedConfigFullTransport,
  NativeScopedConfigAffectedTransport, NativeScopedConfigTransport,
  NativeScopedConfigResult, NativeScopedConfigError, NativeScopedConfigResultOrError,
  ProfileSnapshotError, ProfileSnapshotResult,
  OptionMetadata, OptionMeta,
  ConfigElementMutation, ConfigEditorSnapshot, ConfigEditorSnapshotResult,
  ScopedConfigEditorTarget, ScopedConfigEditorRequest, ScopedConfigInheritedScope,
  ScopedConfigEditorTargetValues, ScopedConfigEditorSnapshot, ScopedConfigEditorSnapshotResult,
  ConfigResetField,
  ConfigEditorChoice, ConfigEditorElementBinding, ConfigEditorFieldBinding, ConfigEditorSelection,
  PresetDraftKind, PresetDraftTarget, PresetDraftSnapshot, PresetDraftSnapshotResult,
  PresetDraftValues, FilamentOverrideContext, PresetEditorCandidateUpdate, ProfileOrdinaryEdit, FilamentSessionOrdinaryEdit,
  PresetDraftEditorScalarType, PresetDraftEditorValue, PresetDraftEditorGuiType,
  PresetDraftEditorEnumOption, PresetDraftEditorBinding,
  PresetDraftEditorPoint, PresetDraftVectorValue, PresetDraftEditorVector,
  PresetDraftMutationRequest, PresetDraftMutationResult, PresetDraftMutationSuccess, PresetDraftError,
  LoadModelResult, ProjectLoadMode, ProjectLoadResult, ModelMeshResult, ModelScenePatchResult, ModelObjectBuffer, ModelRenderable, ModelGeometry, ModelPaintDrawGroup, ModelPaintGeometry, NativeModelObjectBuffer, ModelTransform, ModelTransformMutation, ModelTransformOperation,
  DeleteObjectsResult, DeleteVolumesResult, CloneObjectsResult,
  ReorderStructureResult, SplitVolumeResult, SplitObjectResult, SplitObjectPreview, SplitObjectOptions,
  AssemblyTarget, MergeObjectsResult, PrepareModelRepairResult, CutConnector, CutGroove, CutRequest, CutResult, CutSideAction, CutSectionRequest, CutSectionResult, CutPiecesResult, MeshBooleanRequest, MeshBooleanResult, SeparateInstancesResult, AddInstanceResult, RemoveInstanceResult, MutationResult,
  ModelStructureResult, ModelObjectStructure, ModelVolumeStructure,
  AddVolumeRequest, AddVolumeResult, ModelInstanceStructure, VolumeType,
  SliceResultStatus, SliceDiagnostic, SliceDiagnosticEvent, PlateOperationTarget, SliceResultReceipt, ResultReadStatus,
  ClientSliceResult, ClientToolpath,
  ToolpathFeature, PreviewLayerRange, PreviewPaletteEntry, PreviewMetadata,
  PreviewToolpathMetrics, PreviewMetricKey, PreviewMetricRange,
  PreviewAnalysisSummary, PreviewFeatureStatistics, PreviewMoveStatistics, PreviewAnalysis,
  PreviewSourceKind, PreviewTextChunkRequest, PreviewTextChunk, PreviewTextLinesRequest, PreviewTextLines, PreviewSource,
  ExportGcodeRequest, ExportGcodeResult, PrintManifest, PrintManifestResult, ExportPrintResult, ExportPrintRequest,
  ExportProjectRequest, RgbaThumbnail, ProjectPlateThumbnail, ExportProjectResult, CancelResult,
  FilesystemEntry,
} from './types';
export type {
  StableObjectId, StablePartId, StableInstanceId, StablePlateId,
  HistorySelectionMode, HistorySelection, HistoryJsonValue, HistoryJsonObject,
  HistoryGizmoContext, HistoryContext, HistoryCategory, HistoryEntryCategory, HistoryKind,
  HistoryLabel, HistoryTransactionId, HistoryEntryId, HistoryJumpDirection, HistoryEntrySummary,
  HistoryEditingSessionId, HistoryEditingSession, HistorySessionOpenResult, HistoryStatus, HistoryCommitResult, HistoryErrorCode, HistoryError, RestoreSuccess, RestoreFailure,
  RestoreResult, RestoreImpact, SceneDelta, HistoryTimingDiagnostic, HistoryDiagnosticLayer, HistoryReadDiagnosticLayer,
  HistoryTransportDiagnostics, HistoryRuntimeMethods, MockHistoryRuntime, HistoryMutation,
} from './history';
export { PREVIEW_TEXT_CHUNK_MAX_BYTES, PREVIEW_TEXT_CHUNK_MAX_ALIGNMENT_BYTES, PREVIEW_TEXT_CHUNK_MAX_RESPONSE_BYTES, PREVIEW_TEXT_LINES_MAX } from './types';
export { createMockModule, MOCK_PROFILE_ACTIVATION } from './testing/mock-module';
export type { MockModule, MockModuleOptions, MockSliceFixture } from './testing/mock-module';
export { NEO_VERSION, ORCA_VERSION } from './version';
export type { BuildInfo } from './types';

export type { PaintingSessionId, PaintingStrokeId, PaintingRevision, PaintingSessionOpenRequest,
  PaintingSessionRequest, PaintingTargetRequest, PaintingPartMetadata, PaintingSessionMetadata,
  PaintingSessionResult, PaintingSessionCloseResult } from './painting';

export { PAINTING_MAX_STATE } from './painting';
export type * from './painting';
export type * from './measure';

export * from './setupWizard';
export * from './userPresets';
export type * from './nozzleMapping';
export { installProfileArchive, linkProfileVendors, safeProfilePath } from './profileFilesystem';

export { configVectorElementAt } from './configElements';
export type { DeviceMaterialCatalogueRequest, DeviceMaterialCatalogue, DeviceMaterialPreset } from './deviceMaterials';

export type { LayerHeightFrame, LayerHeightStroke, LayerHeightSample, LayerHeightTarget, LayerHeightStamp, LayerHeightProfile, LayerHeightAction, LayerHeightEditResult } from './layerHeight';
