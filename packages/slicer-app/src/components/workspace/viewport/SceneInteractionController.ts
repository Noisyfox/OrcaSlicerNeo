import { CutSession, cutTarget } from './gizmo/cut/CutSession';
import { useHistoryNavigationStore } from '@/stores/useHistoryNavigationStore';
import { useObjectListStore } from '../objectList/useObjectListStore';
import { useLayerHeight } from './gizmo/layerHeight/state';
import { MeshBooleanSession, meshBooleanTarget } from './gizmo/meshBoolean/MeshBooleanSession';
import { InstanceHider, visibleToolVolumes, type InstanceHiderLease } from './InstanceHider';
import * as THREE from 'three';
import type { ModelTransform, ModelTransformOperation } from '@slicer/client';
import type { HistoryContext, ModelStructureResult } from '@slicer/client';
import type { Vec3 } from '@/lib/vec3';
import { GLVolume } from './GLVolume';
import { WipeTowerVolume } from './WipeTowerVolume';
import { instanceKeyOf, Selection, type InstanceKey, type SelectionMode } from './Selection';
import {
  applyRotationDelta,
  applyScaleDelta,
  clampScale,
  matrixFromTransform,
  normalizeTransform,
  quatFromRotation,
  rotateMatrixAroundPivot,
  scaleMatrixAroundPivot,
  transformFromMatrix,
  translateMatrix,
} from './transformDeltaMath';
import {
  normalizeRect,
  rectsOverlap,
  unionRects,
  type BoxPoint,
  type BoxRect,
} from './boxSelectionMath';

interface GizmoPolicy {
  restoreFromHistory: boolean;
  blocksDirectSelection?: boolean;
  blocksSelectionDrag?: boolean;
  blocksEmptyClickSelection?: boolean;
}

// Keys define the controller-managed gizmos in toolbar order. Each policy
// governs the shared gestures; tool-specific actions stay with their sessions.
const GIZMO_POLICIES = {
  move: { restoreFromHistory: true },
  rotate: { restoreFromHistory: true },
  scale: { restoreFromHistory: true },
  'mesh-boolean': { restoreFromHistory: false, blocksSelectionDrag: true, blocksEmptyClickSelection: true },
  'layer-height': { restoreFromHistory: true, blocksEmptyClickSelection: true },
  cut: { restoreFromHistory: false, blocksDirectSelection: true },
  measure: { restoreFromHistory: true, blocksDirectSelection: true },
} satisfies Record<string, GizmoPolicy>;

export type GizmoMode = keyof typeof GIZMO_POLICIES;
export const GIZMO_MODES: readonly GizmoMode[] = Object.keys(GIZMO_POLICIES) as GizmoMode[];

function isGizmoMode(type: string): type is GizmoMode {
  return Object.hasOwn(GIZMO_POLICIES, type);
}
/** Scale gizmo handle space; multi-selection always scales in world space. */
export type ScaleSpace = 'world' | 'local';
export type PointerOwner = 'none' | 'gizmo' | 'body' | 'box' | 'external';
type PointerOrigin = 'none' | 'gizmo' | 'non-gizmo';
/** OrcaSlicer's homogeneous selection classes (Selection.cpp update_type). */
export type SelectionKind = 'empty' | 'object' | 'instance' | 'part' | 'mixed';

/** How a drag/gizmo edit is applied: to the instance transform (whole instance)
 *  or to the volume transform of specific parts (part-scoped selection). */
export type DragTargetEntry =
  | { kind: 'instance'; instanceKey: InstanceKey; transform: ModelTransform }
  | { kind: 'volume'; volume: GLVolume; volumeTransform: ModelTransform; instanceTransform: ModelTransform }
  | { kind: 'wipe-tower'; volume: WipeTowerVolume; transform: ModelTransform };

export interface DragSnapshot {
  readonly kind: 'gizmo' | 'body';
  readonly startPivot: THREE.Vector3;
  readonly startQuaternion: THREE.Quaternion;
  readonly startScale: THREE.Vector3;
  readonly startTargets: DragTargetEntry[];
  readonly startRendererTransforms: RendererTransformSnapshot[];
}

interface RendererTransformSnapshot {
  readonly volume: GLVolume;
  readonly instanceTransform: ModelTransform;
  readonly volumeTransform: ModelTransform;
}

/** Narrow bridge adapter supplied by Workspace; the controller remains host
 * and Worker agnostic and only owns local three.js draft transforms. */
export interface TransformHistoryPort {
  begin(label: string, operation: ModelTransformOperation): boolean | void;
  /** Concrete coordinators return a consumable gesture result; scene adapters
   * may ignore it because pointer release is deliberately fire-and-forget. */
  commit(): Promise<unknown>;
  abort(): Promise<unknown>;
}

export type SettledScaleResult =
  | { outcome: 'committed' | 'cancelled' | 'unavailable' }
  | { outcome: 'stale' | 'failed'; error: string };

/** Commit boundary for a scene entity after its local draft has changed. */
export interface SceneEntityCommitPort<Entity extends GLVolume = GLVolume> {
  commit(entity: Entity): Promise<void>;
  busy?(): boolean;
}

/**
 * The viewport scene's single owner for selection and interaction state.
 *
 * It intentionally has no bridge dependency: edits change local GLVolume
 * state and the toolbar synchronizes that state just before a slice.
 */
export class SceneInteractionController {
  readonly selection = new Selection();
  readonly instanceHider = new InstanceHider();
  readonly cut = new CutSession(() => this.emit());
  get cutTarget() {
    const selected = this.selectedVolumes();
    const object = useObjectListStore.getState().structure.find(o => o.id === selected[0]?.buffer.objectId);
    if (object?.standaloneDowel) return null;
    const solids = object && new Set(object.volumes.filter(v => v.type === 'model_part').map(v => v.id));
    return cutTarget(selected, this.getVolumes(), solids);
  }
  readonly meshBoolean = new MeshBooleanSession(() => this.getVolumes(), () => this.emit());
  private toolIsolation: InstanceHiderLease | null = null;

  private readonly immediateListeners = new Set<() => void>();
  private readonly listeners = new Set<() => void>();
  private notificationDepth = 0;
  private notificationPending = false;
  private selectionModeState: SelectionMode = 'instance';
  private openGizmo: GizmoMode | null = null;
  private scaleSpaceState: ScaleSpace = 'world';
  private pointerOwner: PointerOwner = 'none';
  private pivot: THREE.Object3D | null = null;
  // DragControls deliberately waits for a small movement threshold before it
  // calls onDragStart. Keep the pointer-down hit result separately so a fast
  // move from a model body onto a handle cannot change that gesture into a
  // gizmo drag during the threshold window.
  private pointerOrigin: PointerOrigin = 'none';
  // DragControls receives pointer-down before React can commit the selection
  // caused by its child mesh. Keep the exact scene-entity hit in controller
  // state so the first threshold-crossing move can claim that same press
  // without depending on a rerendered `enabled` prop or a later raycast.
  private pendingBodyDragHit: GLVolume | null = null;
  private gizmoGrabberHovered = false;
  private gizmoGrabberHitTest: ((event: PointerEvent) => boolean) | null = null;
  private suppressPostDragClick = false;
  private drag: DragSnapshot | null = null;
  private boxSelect: { start: BoxPoint; current: BoxPoint; additive: boolean } | null = null;
  private boxSelectProjector: ((world: THREE.Vector3) => BoxPoint | null) | null = null;
  private entityCommitPort: SceneEntityCommitPort<WipeTowerVolume> | null = null;

  constructor(
    private readonly getVolumes: () => readonly GLVolume[],
    private transformHistory: TransformHistoryPort | null = null,
  ) {}

  setTransformHistoryPort(port: TransformHistoryPort | null): void {
    this.transformHistory = port;
  }

  setSceneEntityCommitPort(port: SceneEntityCommitPort<WipeTowerVolume> | null): void {
    this.entityCommitPort = port;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Observe each scene state before ordinary notifications, even in a batch. */
  subscribeImmediate(listener: () => void): () => void {
    this.immediateListeners.add(listener);
    return () => this.immediateListeners.delete(listener);
  }

  /** Publish a group of scene changes once their enclosing operation settles. */
  deferNotifications(): () => void {
    this.notificationDepth++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.notificationDepth === 0 && this.notificationPending) {
        this.notificationPending = false;
        for (const listener of this.listeners) listener();
      }
    };
  }

  /** Publish authoritative transforms without changing selection or opening a gizmo. */
  notifyTransformsChanged(): void { this.emit(); }

  get gizmo(): GizmoMode | null { return this.openGizmo; }
  get layerHeightObjectId(): number | null {
    if (this.hasWipeTowerSelection) return null;
    const ids = new Set(this.selectedVolumes().map(volume => volume.buffer.objectId));
    return ids.size === 1 ? [...ids][0] : null;
  }

  get scaleSpace(): ScaleSpace { return this.scaleSpaceState; }
  get owner(): PointerOwner { return this.pointerOwner; }
  get selectionMode(): SelectionMode { return this.selectionModeState; }
  /** Distinct selected instances — the panels' multi-selection display rule. */
  get selectionInstanceCount(): number {
    return this.selection.instanceKeys(this.getVolumes()).size;
  }

  /** Set how a canvas click expands selection (object / volume / instance). */
  setSelectionMode(mode: SelectionMode): boolean {
    if (this.selectionModeState === mode) return false;
    this.selectionModeState = mode;
    this.emit();
    return true;
  }

  /**
   * Toggle a gizmo on/off — the toolbar is its only opener, and it can only
   * arm while something is selected (an empty selection makes the toggle a
   * no-op). Toggling another mode while one is armed switches modes.
   * Selection never auto-opens a gizmo; an emptied selection auto-closes the
   * armed one.
   */
  toggleGizmo(mode: GizmoMode): boolean {
    if (this.openGizmo === 'layer-height' && useLayerHeight.getState().busy) return false;
    if (this.meshBoolean.publishing) return false;
    if (this.selection.empty) return false;
    if (this.hasWipeTowerSelection && mode !== 'move') return false;
    if (mode === 'layer-height' && this.layerHeightObjectId === null) return false;
    if (this.cut.busy) return false;
    if (mode === 'cut' && this.openGizmo !== mode) {
      const target = this.cutTarget;
      if (!target || this.openGizmo === 'layer-height') return false;
      this.cut.open(target, useHistoryNavigationStore.getState().status?.revision ?? null);
    }
    if (mode === 'mesh-boolean' && this.openGizmo !== mode) {
      const target = meshBooleanTarget(this.selectedVolumes(), this.getVolumes());
      if (!target) return false;
      this.meshBoolean.open(target);
    } else this.meshBoolean.close();
    if (this.openGizmo === 'cut') this.cut.close();
    this.openGizmo = this.openGizmo === mode ? null : mode;
    this.emit();
    return this.openGizmo === mode;
  }

  /** Close the armed gizmo without changing the shared selection. */
  closeGizmo(): boolean {
    if (this.openGizmo === 'layer-height' && useLayerHeight.getState().busy) return false;
    if (this.meshBoolean.publishing) return false;
    if (this.openGizmo === null || this.cut.busy) return false;
    if (this.openGizmo === 'cut') this.cut.close();
    this.openGizmo = null;
    this.meshBoolean.close();
    this.emit();
    return true;
  }

  /**
   * World/local handle space for the scale gizmo. Local requires exactly one
   * selected instance (a group has no single orientation); the panel disables
   * the toggle and the setter refuses local while multi-selected.
   */
  setScaleSpace(space: ScaleSpace): boolean {
    if (space === 'local' && this.selection.instanceKeys(this.getVolumes()).size > 1) return false;
    if (this.scaleSpaceState === space) return false;
    this.scaleSpaceState = space;
    this.emit();
    return true;
  }

  /** The scene's gizmo pivot group; TransformControls manipulates it. */
  attachPivot(pivot: THREE.Object3D | null): void {
    this.pivot = pivot;
  }

  /**
   * World orientation of the single selected instance (instance ZYX × volume
   * ZYX), or null for a group or empty selection — the local scale handles
   * align to it.
   */
  selectionOrientation(): THREE.Quaternion | null {
    if (this.selection.instanceKeys(this.getVolumes()).size !== 1) return null;
    const volumes = this.selectedVolumes();
    if (volumes.length === 0) return null;
    return new THREE.Quaternion().multiplyQuaternions(
      quatFromRotation(volumes[0].instanceTransform.rotation),
      quatFromRotation(volumes[0].volumeTransform.rotation),
    );
  }
  get pointerStartsOnGizmo(): boolean { return this.pointerOrigin === 'gizmo'; }
  get activeDrag(): DragSnapshot | null { return this.drag; }
  private get gizmoPolicy(): GizmoPolicy | undefined {
    return this.openGizmo === null ? undefined : GIZMO_POLICIES[this.openGizmo];
  }
  get blocksSelectionDrag(): boolean {
    const policy = this.gizmoPolicy;
    return !!(policy?.blocksDirectSelection || policy?.blocksSelectionDrag);
  }
  get blocksEmptyClickSelection(): boolean {
    const policy = this.gizmoPolicy;
    return !!(policy?.blocksDirectSelection || policy?.blocksEmptyClickSelection);
  }
  get bodyDragEnabled(): boolean {
    // The initiating DragControls must stay enabled for the rest of its own
    // gesture. A gizmo remains exclusive; other body wrappers are still
    // blocked synchronously by tryBeginBodyDrag/update ownership checks.
    return !this.blocksSelectionDrag
      && (this.pointerOrigin === 'non-gizmo' || !this.gizmoGrabberHovered)
      && (this.pointerOwner === 'none' || this.pointerOwner === 'body')
      // An unselected body must be able to start the same press that selects
      // it. GLVolumeMesh selects synchronously at pointer-down, before
      // DragControls crosses its movement threshold.
      && this.pointerOrigin !== 'gizmo';
  }

  selectedVolumes(): GLVolume[] {
    return this.selection.volumes(this.getVolumes());
  }

  /** A gesture can synchronize unselected instances of each selected object.
   * Include one composite for each such instance without uploading the rest of
   * the scene or every unselected volume. */
  transformCommitVolumes(): GLVolume[] {
    const selected = this.selectedVolumes().filter((volume) => !(volume instanceof WipeTowerVolume));
    const objects = new Set(selected.map((volume) => volume.buffer.objectId));
    const instances = new Set(selected.map((volume) => `${volume.buffer.objectId}:${volume.buffer.instanceId}`));
    const result = [...selected];
    for (const volume of this.getVolumes()) {
      if (volume instanceof WipeTowerVolume || !objects.has(volume.buffer.objectId)) continue;
      const key = `${volume.buffer.objectId}:${volume.buffer.instanceId}`;
      if (instances.has(key)) continue;
      instances.add(key);
      result.push(volume);
    }
    return result;
  }

  /** Orca's WipeTower selection mode is represented by the one tagged volume
   * in this controller's ordinary Selection, never a parallel selection. */
  selectedWipeTower(): WipeTowerVolume | null {
    const selected = this.selectedVolumes();
    return selected.length === 1 && selected[0] instanceof WipeTowerVolume ? selected[0] : null;
  }

  get hasWipeTowerSelection(): boolean { return this.selectedWipeTower() !== null; }

  /** The selected entity's commit adapter may reject a new draft while its
   * previous Worker mutation is being reconciled. Pointer ownership remains
   * controller-owned regardless of which adapter will ultimately commit. */
  private get activeCommitBusy(): boolean {
    return this.hasWipeTowerSelection && this.entityCommitPort?.busy?.() === true;
  }

  /** Unique object indices behind the current selection, sorted ascending.
   *  Deleting removes the complete objects that own the selected instances. */
  selectedObjectIndices(): number[] {
    const indices = new Set<number>();
    for (const volume of this.selectedVolumes()) if (!(volume instanceof WipeTowerVolume)) indices.add(volume.buffer.objectIdx);
    return [...indices].sort((a, b) => a - b);
  }

  /** True when the selection is part-scoped: some instance has only a subset of
   *  its volumes selected. This makes drag/gizmo edits apply to the VOLUME
   *  transforms (moving only the selected parts), not the instance transform. */
  isVolumeScopedSelection(): boolean {
    const selected = this.selectedVolumes();
    if (selected.length === 0) return false;
    const per = new Map<string, { sel: number; total: number }>();
    for (const volume of this.getVolumes()) {
      const key = `${volume.buffer.objectIdx}:${volume.buffer.instanceIdx}`;
      const rec = per.get(key) ?? { sel: 0, total: 0 };
      rec.total += 1;
      if (this.selection.has(volume)) rec.sel += 1;
      per.set(key, rec);
    }
    for (const rec of per.values()) if (rec.sel > 0 && rec.sel < rec.total) return true;
    return false;
  }

  /** The single instance of `objectIdx` the current selection is focused on, or 0
   *  when the selection is empty or spans multiple instances. This anchors a
   *  ObjectList part-row selection to one instance (Orca's `get_instance_idx()`
   *  behaviour for part selections). */
  getSelectionInstanceAnchor(objectIdx: number): number {
    const selected = this.selectedVolumes();
    if (selected.length === 0) return 0;
    const instance = selected[0].buffer.instanceIdx;
    for (const volume of selected)
      if (volume.buffer.objectIdx !== objectIdx || volume.buffer.instanceIdx !== instance) return 0;
    return instance;
  }

  /** Classify the current selection as Orca does (Selection.cpp update_type):
   *  whole object(s) -> 'object', whole instance(s) of one object -> 'instance',
   *  a partial set of one instance -> 'part', anything else -> 'mixed'
   *  (invalid for edits). */
  computeSelectionKind(): SelectionKind {
    return this.classifyVolumeIds(this.selectedVolumes().map((volume) => volume.id));
  }

  /** Classify an arbitrary set of GLVolume IDs by MODE against the live volume
   *  collection. Shared by the viewport and the ObjectList so the homogeneity
   *  rule is enforced uniformly. An instance is a full object at the instance
   *  level, so a full instance and a full object live in `Instance` mode and may
   *  be mixed. Only a part (`Volume` mode) is restricted: it is anchored to a
   *  single instance, and mixing it with an instance/object, or spanning several
   *  instances, is Orca's `Mixed` (invalid for edits). Modifiers and
   *  the wipe tower are not special-cased here (the ObjectList treats them as
   *  ordinary volumes). */
  classifyVolumeIds(ids: readonly string[]): SelectionKind {
    const selectedSet = new Set(ids.filter((id) => id !== ''));
    if (selectedSet.size === 0) return 'empty';

    const perInstance = new Map<string, number>(); // total volumes per (obj, inst)
    const volumesById = new Map<string, GLVolume>();
    for (const volume of this.getVolumes()) {
      const key = `${volume.buffer.objectIdx}:${volume.buffer.instanceIdx}`;
      perInstance.set(key, (perInstance.get(key) ?? 0) + 1);
      volumesById.set(volume.id, volume);
    }

    const touched = new Map<string, number>(); // selected count per (obj, inst)
    const touchedObjects = new Set<number>();
    for (const id of selectedSet) {
      const volume = volumesById.get(id);
      if (!volume) continue;
      const key = `${volume.buffer.objectIdx}:${volume.buffer.instanceIdx}`;
      touched.set(key, (touched.get(key) ?? 0) + 1);
      touchedObjects.add(volume.buffer.objectIdx);
    }
    if (touched.size === 0) return 'empty';

    // Mode homogeneity: a partial instance is the only thing that can be part-
    // scoped. It is valid only as a lone part set (one object, one instance).
    const hasPartial = [...touched].some(([key, sel]) => sel < (perInstance.get(key) ?? sel));
    if (hasPartial)
      return touchedObjects.size === 1 && touched.size === 1 ? 'part' : 'mixed';

    // No partial instance -> everything is a whole instance (an instance is a
    // full object at that level), so full instances and full objects may mix.
    if (touchedObjects.size > 1) return 'object';
    const objectIdx = [...touchedObjects][0];
    const totalInstances = [...perInstance.keys()].filter((key) => Number(key.split(':')[0]) === objectIdx);
    return touched.size === totalInstances.length ? 'object' : 'instance';
  }

  /** Whether applying `addIds`/`removeIds` to the current selection keeps it
   *  homogeneous (Orca's `Mixed` is invalid for edits). */
  wouldSelectionChangeBeMixed(addIds: readonly string[], removeIds: readonly string[]): boolean {
    const next = new Set(this.selectedVolumes().map((volume) => volume.id));
    removeIds.forEach((id) => next.delete(id));
    addIds.forEach((id) => next.add(id));
    return this.classifyVolumeIds([...next]) === 'mixed';
  }

  /** Whether toggling these volume IDs (add if not selected, remove if selected)
   *  keeps the selection homogeneous. */
  canToggleVolumeIds(ids: readonly string[]): boolean {
    const current = new Set(this.selectedVolumes().map((volume) => volume.id));
    const allIn = ids.every((id) => current.has(id));
    return !this.wouldSelectionChangeBeMixed(allIn ? [] : ids, allIn ? ids : []);
  }

  /** Whether adding these volume IDs to the selection keeps it homogeneous. */
  canAddVolumeIds(ids: readonly string[]): boolean {
    return !this.wouldSelectionChangeBeMixed(ids, []);
  }

  /** The GLVolume IDs a click expands to for a given selection mode (Orca's
   *  part selection is anchored to the clicked instance). */
  private hitModeVolumeIds(hit: GLVolume, mode: SelectionMode): string[] {
    const volumes = visibleToolVolumes(this.getVolumes(), this.instanceHider.getSnapshot());
    if (mode === 'object') return volumes.filter((v) => v.buffer.objectIdx === hit.buffer.objectIdx).map((v) => v.id);
    if (mode === 'volume')
      return volumes.filter(
        (v) => v.buffer.objectIdx === hit.buffer.objectIdx
          && v.buffer.volumeIdx === hit.buffer.volumeIdx
          && v.buffer.instanceIdx === hit.buffer.instanceIdx,
      ).map((v) => v.id);
    const key = instanceKeyOf(hit);
    return volumes.filter((v) => instanceKeyOf(v) === key).map((v) => v.id);
  }

  /** The GLVolume IDs a composite target selects (object, part, or instance). */
  private compositeVolumeIds(objectIdx: number, volumeIdx?: number, instanceIdx?: number): string[] {
    if (volumeIdx !== undefined) {
      const instIdx = instanceIdx ?? 0;
      return this.getVolumes().filter(
        (v) => v.buffer.objectIdx === objectIdx && v.buffer.volumeIdx === volumeIdx && v.buffer.instanceIdx === instIdx,
      ).map((v) => v.id);
    }
    if (instanceIdx !== undefined)
      return this.getVolumes().filter((v) => v.buffer.objectIdx === objectIdx && v.buffer.instanceIdx === instanceIdx).map((v) => v.id);
    return this.getVolumes().filter((v) => v.buffer.objectIdx === objectIdx).map((v) => v.id);
  }

  selectFromHit(hit: GLVolume, additive: boolean, part = false): boolean {
    if (this.gizmoPolicy?.blocksDirectSelection) return false;
    if (this.meshBoolean.publishing || !this.instanceHider.isVisible(hit)) return false;
    if (this.openGizmo === 'mesh-boolean' && this.meshBoolean.assign(hit)) return true;
    if (!hit.selectable) return false;
    if (hit instanceof WipeTowerVolume) {
      // The special volume cannot be mixed with model volumes or selected
      // additively, matching Orca Selection's mutual-exclusion branch.
      if (additive) return false;
      const changed = this.selection.replaceIds([hit.id]);
      this.syncGizmoToSelection();
      if (changed) this.emit();
      return changed;
    }
    if (this.hasWipeTowerSelection) this.selection.clear();
    // Alt modifies the click to select the individual part (volume), not the
    // whole instance — the workspace's per-click override of the selection mode.
    const mode = part ? 'volume' : this.selectionMode;
    if (additive && !this.canToggleVolumeIds(this.hitModeVolumeIds(hit, mode))) return false;
    const volumes = visibleToolVolumes(this.getVolumes(), this.instanceHider.getSnapshot());
    const changed = additive
      ? this.selection.toggleFromHit(hit, volumes, mode)
      : this.selection.replaceFromHit(hit, volumes, mode);
    this.syncGizmoToSelection();
    if (changed) this.emit();
    return changed;
  }

  /**
   * Select the volumes matching a composite target (object list row click).
   * The caller passes current object/volume/instance indices (resolved from
   * stable ObjectIDs by the list/spec §7 as needed).
   */
  selectComposite(objectIdx: number, volumeIdx?: number, instanceIdx?: number, additive = false): boolean {
    if (this.meshBoolean.publishing) return false;
    if (additive && !this.canToggleVolumeIds(this.compositeVolumeIds(objectIdx, volumeIdx, instanceIdx))) return false;
    const changed = additive
      ? this.selection.toggleComposite(this.getVolumes(), { objectIdx, volumeIdx, instanceIdx })
      : this.selection.replaceComposite(this.getVolumes(), { objectIdx, volumeIdx, instanceIdx });
    this.syncGizmoToSelection();
    if (changed) this.emit();
    return changed;
  }

  /** Replace (or, when additive, union) the selection with raw volume IDs
   *  (used by the ObjectList's Shift-range multi-select). */
  selectVolumeIds(ids: readonly string[], additive = false): boolean {
    if (this.meshBoolean.publishing) return false;
    const requested = ids.map((id) => this.getVolumes().find((volume) => volume.id === id)).filter((volume): volume is GLVolume => volume !== undefined && volume.selectable);
    const models = requested.filter((volume) => !(volume instanceof WipeTowerVolume));
    ids = (models.length > 0 ? models : requested).map((volume) => volume.id);
    if (additive && !this.canAddVolumeIds(ids)) return false;
    const changed = additive ? this.selection.addIds(ids) : this.selection.replaceIds(ids);
    this.syncGizmoToSelection();
    if (changed) this.emit();
    return changed;
  }

  /**
   * Prepare a body press before DragControls begins its thresholded gesture.
   * A gizmo-origin press retains strict priority even if its ray also reaches
   * a model mesh.
   */
  prepareBodyDragFromPointerDown(hit: GLVolume, additive: boolean, part = false): boolean {
    if (this.gizmoPolicy?.blocksDirectSelection) return false;
    if (!this.instanceHider.isVisible(hit)) return false;
    if (this.openGizmo === 'mesh-boolean' && this.meshBoolean.assign(hit)) return true;
    if (this.pointerOrigin === 'gizmo' || this.pointerOwner !== 'none') return false;
    this.pendingBodyDragHit = hit;
    // A drag that starts on a member of an existing multi-selection must move
    // the complete group. Leave selection unchanged while DragControls
    // decides whether this press turns into a drag.
    if (!additive && !part && this.selection.has(hit)) return false;
    return this.selectFromHit(hit, additive, part);
  }

  /** Preserve a multi-selection when the browser dispatches click after drag end. */
  selectFromClick(hit: GLVolume, additive: boolean, part = false): boolean {
    if (this.suppressPostDragClick) {
      this.suppressPostDragClick = false;
      return false;
    }
    // Plain clicks on an existing member keep the complete selection. Ctrl or
    // Cmd remains the explicit gesture for toggling a selected member; Alt
    // explicitly narrows to the part.
    if (hit instanceof WipeTowerVolume) return this.selectFromHit(hit, false);
    if (!additive && !part && this.selection.has(hit)) return false;
    return this.selectFromHit(hit, additive, part);
  }

  clearSelection(): boolean {
    if (this.meshBoolean.publishing) return false;
    const selectionChanged = this.selection.clear();
    this.cancelDrag();
    const boxAbandoned = this.abandonBoxSelect();
    this.openGizmo = null;
    this.meshBoolean.close();
    if (selectionChanged || boxAbandoned) this.emit();
    return selectionChanged || boxAbandoned;
  }

  /** The live marquee rect (normalized, viewport CSS pixels) while box-selecting. */
  get boxSelectionRect(): BoxRect | null {
    return this.boxSelect ? normalizeRect(this.boxSelect.start, this.boxSelect.current) : null;
  }

  /** Register the viewport's world→screen projector; without one, end is a no-op. */
  registerBoxSelectProjector(projector: ((world: THREE.Vector3) => BoxPoint | null) | null): void {
    this.boxSelectProjector = projector;
  }

  /**
   * Claim a Shift+drag press for box selection. Gizmo presses keep priority
   * (a handle grab is never hijacked by the marquee), and a busy pointer
   * (body/gizmo/box gesture) is never preempted.
   */
  beginBoxSelect(start: BoxPoint, additive: boolean): boolean {
    if (this.gizmoPolicy?.blocksDirectSelection) return false;
    if (this.pointerOrigin === 'gizmo' || this.pointerOwner !== 'none') return false;
    this.pointerOwner = 'box';
    this.boxSelect = { start, current: { ...start }, additive };
    this.emit();
    return true;
  }

  /** Track the marquee's current corner during an active box gesture. */
  updateBoxSelect(current: BoxPoint): boolean {
    if (!this.boxSelect || this.pointerOwner !== 'box') return false;
    this.boxSelect = { ...this.boxSelect, current: { ...current } };
    this.emit();
    return true;
  }

  /**
   * Finish the gesture and apply the marquee selection — replace by default,
   * union when the Shift press carried Ctrl/Cmd.
   */
  endBoxSelect(): boolean {
    if (!this.boxSelect || this.pointerOwner !== 'box') return false;
    const box = this.boxSelect;
    const changed = this.applyBoxSelection(box.start, box.current, box.additive);
    this.abandonBoxSelect();
    this.syncGizmoToSelection();
    this.emit();
    return changed;
  }

  /** Drop an active marquee without selecting anything (cancel/Escape). */
  cancelBoxSelect(): boolean {
    const changed = this.abandonBoxSelect();
    if (changed) this.emit();
    return changed;
  }

  /** Reconcile selection and notify tools after the renderer collection changes. */
  pruneSelection(): boolean {
    const changed = this.selection.prune(this.getVolumes().filter((volume) => volume.selectable));
    this.syncGizmoToSelection();
    if (this.drag && this.selectedVolumes().length === 0) this.cancelDrag();
    // Stable IDs can retain their selection while their geometry or transform
    // changes. Subscribers must also see the new selected-volume projection.
    if (changed || !this.selection.empty) this.emit();
    return changed;
  }

  setGizmoGrabberHovered(hovered: boolean): void {
    if (this.gizmoGrabberHovered === hovered) return;
    this.gizmoGrabberHovered = hovered;
    this.emit();
  }

  /** Register the live TransformControls picker owned by the sole gizmo. */
  registerGizmoGrabberHitTest(hitTest: ((event: PointerEvent) => boolean) | null): void {
    this.gizmoGrabberHitTest = hitTest;
  }

  /**
   * Called during the viewport's native pointer-capture phase. It rechecks
   * the TransformControls picker synchronously, before any DragControls
   * target callback can begin a body gesture.
   */
  resolveGizmoPointerDown(event: PointerEvent): boolean {
    if (event.button !== 0) return false;
    const grabbed = this.gizmoGrabberHitTest?.(event) ?? false;
    this.pointerOrigin = grabbed ? 'gizmo' : 'non-gizmo';
    this.setGizmoGrabberHovered(grabbed);
    return grabbed;
  }

  /** Release the pointer-down arbitration latch when no gesture owns it. */
  releasePointer(): void {
    if (this.pointerOwner !== 'none') return;
    const hadBodyCandidate = this.pendingBodyDragHit !== null;
    this.pendingBodyDragHit = null;
    this.pointerOrigin = 'none';
    if (this.gizmoGrabberHovered) this.setGizmoGrabberHovered(false);
    else if (hadBodyCandidate) this.emit();
  }

  /** Claim the shared viewport pointer for a scene-only interaction. */
  claimExternalPointer(): boolean {
    if (this.pointerOwner !== 'none') return false;
    this.pointerOwner = 'external';
    this.emit();
    return true;
  }

  /** Release a scene-only pointer claim after its native gesture settles. */
  releaseExternalPointer(): boolean {
    if (this.pointerOwner !== 'external') return false;
    this.pointerOwner = 'none';
    this.pendingBodyDragHit = null;
    this.pointerOrigin = 'none';
    this.gizmoGrabberHovered = false;
    this.emit();
    return true;
  }

  /** Clear all ephemeral scene interaction when a loaded collection is replaced. */
  resetForModel(): void {
    const hadState = !this.selection.empty || this.openGizmo !== null || this.drag !== null
      || this.pointerOwner !== 'none' || this.boxSelect !== null;
    // A native wipe-tower position update can republish model meshes even
    // though the scene-only volume itself remains valid.  Retain that shared
    // selection when its tagged volume is still in the collection; ordinary
    // model IDs are intentionally cleared on a mesh replacement.
    const retainedWipeTower = this.selectedWipeTower();
    this.selection.clear();
    this.cut.close(false);
    if (retainedWipeTower && this.getVolumes().includes(retainedWipeTower))
      this.selection.replaceIds([retainedWipeTower.id]);
    this.openGizmo = null;
    this.meshBoolean.close();
    this.drag = null;
    this.suppressPostDragClick = false;
    this.pointerOwner = 'none';
    this.pendingBodyDragHit = null;
    this.pointerOrigin = 'none';
    this.gizmoGrabberHovered = false;
    this.boxSelect = null;
    if (hadState) this.emit();
  }

  /**
   * Claims a body-drag only when no TransformControls grabber owns or hovers
   * the pointer. The caller must not mutate a dragged group unless this
   * returns true.
   */
  tryBeginBodyDrag(hit?: GLVolume): boolean {
    if (this.gizmoPolicy?.blocksDirectSelection) return false;
    if (hit && !this.instanceHider.isVisible(hit)) return false;
    if (this.pointerOrigin === 'gizmo' || this.pointerOwner !== 'none' || this.selection.empty) return false;
    // DragControls are always armed so the synchronous first move is not lost
    // while React publishes selection. Only the wrapper whose mesh was hit at
    // pointer-down may turn that pending press into a body drag. This applies
    // equally to regular model volumes and the scene-only Prime Tower.
    if (hit && this.pendingBodyDragHit !== hit) return false;
    if (this.activeCommitBusy) return false;
    const began = this.beginDrag('body');
    if (began) this.pendingBodyDragHit = null;
    return began;
  }

  /** Called synchronously by TransformControls on a confirmed grabber press. */
  beginGizmoDrag(): boolean {
    if (this.gizmoPolicy?.blocksDirectSelection) return false;
    if (this.pointerOrigin !== 'gizmo' || this.pointerOwner !== 'none' || this.selection.empty || this.openGizmo === null) return false;
    if (this.hasWipeTowerSelection && this.openGizmo !== 'move') return false;
    if (this.activeCommitBusy) return false;
    return this.beginDrag('gizmo');
  }

  /** Apply a world-space pivot position during a body gesture (translate). */
  updateDragPivot(nextPivot: THREE.Vector3): boolean {
    if (!this.drag) return false;
    const delta = nextPivot.clone().sub(this.drag.startPivot);
    this.applySnapshotDelta(this.drag.startTargets, delta);
    this.emit();
    return true;
  }

  /**
   * Apply the gizmo target's full transform during an active gizmo gesture.
   * The delta is always relative to the gesture's captured start, so the
   * pivot needs no pre-drag reset for correctness (the scene resets it
   * between gestures for clean gizmo rendering).
   */
  updateGizmoTransform(next: {
    position: THREE.Vector3;
    quaternion: THREE.Quaternion;
    scale: THREE.Vector3;
  }): boolean {
    const drag = this.drag;
    if (!drag || drag.kind !== 'gizmo') return false;
    if (this.openGizmo === 'rotate') {
      const deltaQuat = next.quaternion.clone().multiply(drag.startQuaternion.clone().invert());
      this.applyRotationDeltaToSnapshot(drag.startTargets, drag.startPivot, deltaQuat);
    } else if (this.openGizmo === 'scale') {
      const factor: Vec3 = [
        safeRatio(next.scale.x, drag.startScale.x),
        safeRatio(next.scale.y, drag.startScale.y),
        safeRatio(next.scale.z, drag.startScale.z),
      ];
      // The pivot's start orientation is the scale space: identity for world,
      // the selection orientation for local.
      this.applyScaleDeltaToSnapshot(drag.startTargets, drag.startPivot, factor, drag.startQuaternion);
    } else {
      const delta = next.position.clone().sub(drag.startPivot);
      this.applySnapshotDelta(drag.startTargets, delta);
    }
    this.emit();
    return true;
  }

  endDrag(): boolean {
    if (!this.drag) return false;
    const changed = this.dragHasChanged(this.drag);
    this.drag = null;
    this.pointerOwner = 'none';
    this.pendingBodyDragHit = null;
    this.pointerOrigin = 'none';
    this.gizmoGrabberHovered = false;
    // DragControls and TransformControls can both leave a model-targeted
    // click behind after mouseup. It is part of the completed gesture, not a
    // new selection request, even when the cursor ends over one group member.
    this.suppressPostDragClick = true;
    this.finishDragCommit(changed);
    this.emit();
    return true;
  }

  cancelDrag(): boolean {
    if (!this.drag) {
      // An active box gesture owns the pointer; clearSelection abandons it
      // explicitly instead of letting this drag-less reset clobber it.
      if (this.pointerOwner === 'none') {
        this.pendingBodyDragHit = null;
        this.pointerOrigin = 'none';
        this.gizmoGrabberHovered = false;
      }
      return false;
    }
    // Restore every rendered volume verbatim. Replaying a zero delta would
    // re-solve transforms and can lose matrix-authoritative values; it would
    // also miss unselected sibling copies changed by synchronization.
    for (const snapshot of this.drag.startRendererTransforms) {
      snapshot.volume.instanceTransform = cloneTransform(snapshot.instanceTransform);
      snapshot.volume.volumeTransform = cloneTransform(snapshot.volumeTransform);
    }
    this.drag = null;
    this.pointerOwner = 'none';
    this.pendingBodyDragHit = null;
    this.pointerOrigin = 'none';
    this.gizmoGrabberHovered = false;
    this.abortDragCommit();
    this.emit();
    return true;
  }

  /** Project a Worker-owned stable-ID history context onto fresh GL volumes. */
  restoreHistoryContext(
    context: HistoryContext,
    structure: ModelStructureResult,
    fallbackSelectionIds: readonly string[] = [],
  ): void {
    this.cancelDrag();
    const objectIds = new Set(context.selection.objectIds);
    const partIds = new Set(context.selection.partIds);
    const instanceIds = new Set(context.selection.instanceIds);
    const selected = new Set<string>();
    for (const object of structure.objects) {
      const objectSelected = objectIds.has(object.id);
      for (const volume of object.volumes) {
        if (objectSelected || partIds.has(volume.id)) {
          for (const instance of object.instances) {
            if (context.selection.mode === 'part' && !(instanceIds.size > 0
                ? instanceIds.has(instance.id) : instance.id === object.instances[0]?.id)) continue;
            selected.add(`${object.id}:${volume.id}:${instance.id}`);
          }
        }
      }
      for (const instance of object.instances) {
        if (context.selection.mode === 'part' || !instanceIds.has(instance.id)) continue;
        for (const volume of object.volumes)
          selected.add(`${object.id}:${volume.id}:${instance.id}`);
      }
    }
    // Sparse Move history frames carry transforms and the normalized native
    // session, but may not carry the renderer's selection context for the
    // baseline frame. Keep the active Move selection in that one case so the
    // restored bounds/pivot remain tied to the moved volumes. IDs are checked
    // against the retained structure before being accepted.
    if (selected.size === 0 && fallbackSelectionIds.length > 0) {
      const renderedIds = new Set<string>();
      for (const object of structure.objects)
        for (const volume of object.volumes)
          for (const instance of object.instances)
            renderedIds.add(`${object.id}:${volume.id}:${instance.id}`);
      for (const id of fallbackSelectionIds)
        if (renderedIds.has(id)) selected.add(id);
    }
    // Restore the exact Part IDs without making subsequent ordinary clicks
    // pick individual Parts. Alt remains the explicit per-click Part override.
    this.selectionModeState = context.selection.mode === 'part' ? 'instance' : context.selection.mode;
    this.selection.replaceIds([...selected]);
    const type = context.gizmo?.type;
    this.openGizmo = type && isGizmoMode(type) && GIZMO_POLICIES[type].restoreFromHistory ? type : null;
    this.syncGizmoToSelection();
    this.emit();
  }

  selectionBounds(): THREE.Box3 | null {
    const selected = this.selectedVolumes();
    if (selected.length === 0) return null;
    const bounds = new THREE.Box3().makeEmpty();
    for (const volume of selected) bounds.union(worldBounds(volume));
    return bounds;
  }

  selectionPivot(): THREE.Vector3 | null {
    return this.selectionBounds()?.getCenter(new THREE.Vector3()) ?? null;
  }

  moveSelectionToPivot(nextPivot: THREE.Vector3): boolean {
    const pivot = this.selectionPivot();
    if (!pivot || this.selection.empty) return false;
    const wipeTower = this.selectedWipeTower();
    if (wipeTower) {
      if (this.activeCommitBusy || !this.entityCommitPort) return false;
      const delta = nextPivot.clone().sub(pivot);
      const before = wipeTower.position;
      wipeTower.setTransientPosition({ x: wipeTower.position.x + delta.x, y: wipeTower.position.y + delta.y });
      const after = wipeTower.position;
      if (Math.abs(before.x - after.x) <= 1e-9 && Math.abs(before.y - after.y) <= 1e-9) return false;
      void this.entityCommitPort?.commit(wipeTower);
      this.emit();
      return true;
    }
    return this.moveSelectionBy(nextPivot.clone().sub(pivot));
  }

  moveSelectionBy(delta: THREE.Vector3): boolean {
    if (this.selection.empty) return false;
    return this.applyDiscreteTransform('Move', 'move', () => {
      this.applySnapshotDelta(this.captureDragTargets(), delta);
    });
  }

  dropSelectionToBed(): boolean {
    if (this.hasWipeTowerSelection) return false;
    if (this.selection.empty) return false;
    const minZ = this.exactWorldMinZ();
    if (!Number.isFinite(minZ)) return false;
    // Drop uses the TRUE world min-Z over the actual transformed vertices. It
    // is computed directly rather than via selectionBounds() so the single
    // scalar we need never builds the whole aggregate AABB. Both now agree
    // because the selection AABB is tight to those same vertices (see
    // GLVolume.getWorldBounds).
    return this.applyDiscreteTransform('Drop to Bed', 'direct', () => {
      this.applySnapshotDelta(this.captureDragTargets(), new THREE.Vector3(0, 0, -minZ));
    });
  }

  /** Rotate every selected instance by a componentwise Euler delta (radians). */
  rotateSelectionBy(delta: Vec3): boolean {
    if (this.hasWipeTowerSelection) return false;
    if (this.selection.empty) return false;
    return this.applyDiscreteTransform('Rotate', 'rotate', () => {
      const next = this.captureDragTargets().map((entry) => {
      if (entry.kind === 'instance') {
        const rotated = cloneTransform(entry.transform);
        rotated.rotation = [
          entry.transform.rotation[0] + delta[0],
          entry.transform.rotation[1] + delta[1],
          entry.transform.rotation[2] + delta[2],
        ];
        return { ...entry, transform: rotated };
      }
      if (entry.kind === 'wipe-tower') return entry;
      const instance = matrixFromTransform(entry.instanceTransform);
      // Apply the rotation as a world delta about the selection pivot, then solve
      // the volume back out so only the selected part rotates.
      const world = instance.clone().multiply(matrixFromTransform(entry.volumeTransform));
      const pivot = this.selectionPivot() ?? new THREE.Vector3();
      const newWorld = rotateMatrixAroundPivot(world, quatFromRotation(delta), pivot);
      return { ...entry, volumeTransform: transformFromMatrix(instance.clone().invert().multiply(newWorld), entry.volumeTransform) };
      });
      this.applyTargetTransforms(next);
    });
  }

  /** Multiply every selected instance's scale by `factor` (clamped > 0). */
  scaleSelectionBy(factor: Vec3): boolean {
    return this.startScaleSelection(factor);
  }

  /** Measure must wait for the same ordinary scale transaction to settle
   * before rebasing its retained native feature pointers. */
  async scaleSelectionByAndWait(factor: Vec3): Promise<SettledScaleResult> {
    if (!this.transformHistory) return { outcome: 'unavailable' };
    let completion: Promise<unknown> | null = null, changed = false;
    const started = this.startScaleSelection(factor, (result, effective) => { completion = result; changed = effective; });
    if (!started || !completion) return { outcome: 'unavailable' };
    try {
      const result = await completion;
      if (!changed) return { outcome: 'cancelled' };
      if (result && typeof result === 'object' && 'outcome' in result) {
        const candidate = result as SettledScaleResult;
        if (candidate.outcome === 'committed' || candidate.outcome === 'cancelled') return candidate;
        if ((candidate.outcome === 'stale' || candidate.outcome === 'failed') && typeof candidate.error === 'string') return candidate;
      }
      return { outcome: 'failed', error: 'Scale transaction did not report its result' };
    } catch (error) { return { outcome: 'failed', error: error instanceof Error ? error.message : String(error) }; }
  }

  private startScaleSelection(factor: Vec3, settled?: (completion: Promise<unknown>, changed: boolean) => void): boolean {
    if (this.hasWipeTowerSelection) return false;
    if (this.selection.empty) return false;
    const pivot = this.selectionPivot();
    if (!pivot) return false;
    // Rigidly scale the whole selection about the aggregate pivot (offsets
    // displace too), so the selection stays visually centered while its size
    // changes — the same semantics as the size edit and the gizmo drag.
    return this.applyDiscreteTransform('Scale', 'scale', () => {
      this.applyScaleDeltaToSnapshot(this.captureDragTargets(), pivot, factor, new THREE.Quaternion());
    }, settled);
  }

  /** Scale the selection so its bounding-box `axis` size becomes `size` mm. */
  scaleSelectionToSize(axis: 0 | 1 | 2, size: number): boolean {
    if (this.hasWipeTowerSelection) return false;
    if (this.selection.empty || size <= 0) return false;
    const bounds = this.selectionBounds();
    if (!bounds) return false;
    const current = bounds.getSize(new THREE.Vector3()).getComponent(axis);
    if (current <= 1e-9) return false;
    const factor = [1, 1, 1] as Vec3;
    factor[axis] = size / current;
    return this.scaleSelectionBy(factor);
  }

  /** Restore the load-time rotation of every selected instance. */
  resetSelectionRotation(): boolean {
    return this.restoreSelectionProperty('rotation');
  }

  /** Restore the load-time scale of every selected instance. */
  resetSelectionScale(): boolean {
    return this.restoreSelectionProperty('scale');
  }

  resetSelection(): boolean {
    if (this.hasWipeTowerSelection) return false;
    const selected = this.selectedVolumes();
    if (selected.length === 0) return false;
    return this.applyDiscreteTransform('Reset', 'rotate', () => {
      const next = this.captureDragTargets().map((entry) => {
      if (entry.kind === 'instance') {
        const volume = this.getVolumes().find((v) => instanceKeyOf(v) === entry.instanceKey);
        return { ...entry, transform: volume ? cloneTransform(volume.buffer.instanceTransform) : entry.transform };
      }
      if (entry.kind === 'wipe-tower') return entry;
      return { ...entry, volumeTransform: cloneTransform(entry.volume.buffer.volumeTransform) };
      });
      this.applyTargetTransforms(next);
    });
  }

  private beginDrag(kind: 'gizmo' | 'body'): boolean {
    const pivot = this.selectionPivot();
    if (!pivot) return false;
    if (!this.beginDragCommit(kind)) return false;
    this.pointerOwner = kind;
    this.drag = {
      kind,
      startPivot: pivot,
      startQuaternion: this.pivot?.quaternion.clone() ?? new THREE.Quaternion(),
      startScale: this.pivot?.scale.clone() ?? new THREE.Vector3(1, 1, 1),
      startTargets: this.captureDragTargets(),
      startRendererTransforms: this.captureRendererTransforms(),
    };
    this.emit();
    return true;
  }

  /**
   * The controller owns the full pointer/threshold/drag state machine for
   * every entity. These three helpers are its only split: normal model
   * transforms use the history adapter, while a selected Prime Tower uses the
   * Worker X/Y commit adapter after the same local draft completes.
   */
  private beginDragCommit(kind: 'gizmo' | 'body'): boolean {
    if (this.hasWipeTowerSelection) return true;
    const label = kind === 'body' ? 'Move' : (this.openGizmo === 'move' ? 'Move' : this.openGizmo === 'rotate' ? 'Rotate' : 'Scale');
    const operation = kind === 'body' || this.openGizmo === 'move' ? 'move' : this.openGizmo === 'rotate' ? 'rotate' : 'scale';
    return this.transformHistory?.begin(label, operation) !== false;
  }

  private finishDragCommit(changed: boolean): void {
    const wipeTower = this.selectedWipeTower();
    if (wipeTower) {
      if (changed) void this.entityCommitPort?.commit(wipeTower);
      return;
    }
    if (changed) void this.transformHistory?.commit();
    else void this.transformHistory?.abort();
  }

  private abortDragCommit(): void {
    // A Prime Tower draft has no native transaction until the same release
    // path above hands it to its Worker commit adapter.
    if (!this.hasWipeTowerSelection) void this.transformHistory?.abort();
  }

  /**
   * Capture the transforms to edit for the current selection. A part-scoped
   * selection edits the volume transforms (only the selected parts move); an
   * instance/object selection edits the instance transforms (whole instances
   * move). This is the single place that decides the edit scope.
   */
  private captureDragTargets(): DragTargetEntry[] {
    const wipeTower = this.selectedWipeTower();
    if (wipeTower) return [{ kind: 'wipe-tower', volume: wipeTower, transform: cloneTransform(wipeTower.instanceTransform) }];
    if (this.isVolumeScopedSelection()) {
      return this.selectedVolumes().map((volume) => ({
        kind: 'volume',
        volume,
        volumeTransform: cloneTransform(volume.volumeTransform),
        instanceTransform: cloneTransform(volume.instanceTransform),
      }));
    }
    const seen = new Set<InstanceKey>();
    const entries: DragTargetEntry[] = [];
    for (const volume of this.selectedVolumes()) {
      const key = instanceKeyOf(volume);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ kind: 'instance', instanceKey: key, transform: cloneTransform(volume.instanceTransform) });
    }
    return entries;
  }

  private captureRendererTransforms(): RendererTransformSnapshot[] {
    return this.getVolumes().map((volume) => ({
      volume,
      instanceTransform: cloneTransform(volume.instanceTransform),
      volumeTransform: cloneTransform(volume.volumeTransform),
    }));
  }

  private applyDiscreteTransform(label: string, operation: ModelTransformOperation, apply: () => void,
    settled?: (completion: Promise<unknown>, changed: boolean) => void): boolean {
    const before = this.captureDragTargets();
    if (before.length === 0) return false;
    if (this.transformHistory?.begin(label, operation) === false) return false;
    apply();
    const changed = !this.targetsEqual(before);
    const completion = changed ? this.transformHistory?.commit() : this.transformHistory?.abort();
    if (settled && completion) settled(completion, changed);
    this.emit();
    return true;
  }

  private dragHasChanged(drag: DragSnapshot): boolean {
    return !this.targetsEqual(drag.startTargets);
  }

  private targetsEqual(before: readonly DragTargetEntry[]): boolean {
    const epsilon = 1e-9;
    const equalTransform = (a: ModelTransform, b: ModelTransform): boolean => {
      if (Boolean(a.matrix) !== Boolean(b.matrix)) return false;
      const fields: (keyof ModelTransform)[] = ['offset', 'rotation', 'scale', 'mirror'];
      for (const field of fields) {
        const av = a[field] as readonly number[];
        const bv = b[field] as readonly number[];
        if (av.length !== bv.length || av.some((value, index) => Math.abs(value - bv[index]) > epsilon)) return false;
      }
      if (a.matrix && b.matrix && a.matrix.some((value, index) => Math.abs(value - b.matrix![index]) > epsilon)) return false;
      return true;
    };
    for (const entry of before) {
      if (entry.kind === 'instance') {
        const current = this.getVolumes().find((volume) => instanceKeyOf(volume) === entry.instanceKey)?.instanceTransform;
        if (!current || !equalTransform(entry.transform, current)) return false;
      } else if (entry.kind === 'volume') {
        const current = this.getVolumes().find((volume) => volume === entry.volume ||
          (volume.buffer.objectIdx === entry.volume.buffer.objectIdx && volume.buffer.volumeIdx === entry.volume.buffer.volumeIdx &&
            volume.buffer.instanceIdx === entry.volume.buffer.instanceIdx))?.volumeTransform;
        if (!current || !equalTransform(entry.volumeTransform, current)) return false;
      } else if (!equalTransform(entry.transform, entry.volume.instanceTransform)) {
        return false;
      }
    }
    return true;
  }

  private applyBoxSelection(start: BoxPoint, current: BoxPoint, additive: boolean): boolean {
    const rect = normalizeRect(start, current);
    const projector = this.boxSelectProjector;
    if (!projector) return false;
    const perInstance = new Map<InstanceKey, BoxRect>();
    const candidates = this.getVolumes().filter(volume => volume.selectable && this.instanceHider.isVisible(volume));
    for (const volume of candidates) {
      const projected = this.projectVolumeRect(volume, projector);
      if (!projected) continue;
      const key = instanceKeyOf(volume);
      const existing = perInstance.get(key);
      perInstance.set(key, existing ? unionRects(existing, projected) : projected);
    }
    const hits: GLVolume[] = [];
    for (const volume of candidates) {
      const bounds = perInstance.get(instanceKeyOf(volume));
      if (bounds && rectsOverlap(rect, bounds)) hits.push(volume);
    }
    // Selection::WipeTower is mutually exclusive. A marquee covering a model
    // and a tower deterministically selects model volumes; a tower is selected
    // only when it is the sole selected kind.
    const models = hits.filter((volume) => !(volume instanceof WipeTowerVolume));
    const ids = (models.length > 0 ? models : hits).map((volume) => volume.id);
    if (additive && !this.canAddVolumeIds(ids)) return false;
    return additive ? this.selection.addIds(ids) : this.selection.replaceIds(ids);
  }

  /** Project a volume's world AABB into a viewport rect (corners behind the
   *  camera are skipped; fully-behind volumes contribute nothing). */
  private projectVolumeRect(
    volume: GLVolume,
    projector: (world: THREE.Vector3) => BoxPoint | null,
  ): BoxRect | null {
    const bounds = worldBounds(volume);
    const corner = new THREE.Vector3();
    let projectedAny = false;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < 8; i++) {
      corner.set(
        i & 1 ? bounds.max.x : bounds.min.x,
        i & 2 ? bounds.max.y : bounds.min.y,
        i & 4 ? bounds.max.z : bounds.min.z,
      );
      const point = projector(corner);
      if (!point) continue;
      projectedAny = true;
      minX = Math.min(minX, point.x);
      minY = Math.min(minY, point.y);
      maxX = Math.max(maxX, point.x);
      maxY = Math.max(maxY, point.y);
    }
    if (!projectedAny) return null;
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
  }

  private abandonBoxSelect(): boolean {
    if (!this.boxSelect) return false;
    this.boxSelect = null;
    this.pointerOwner = 'none';
    this.pendingBodyDragHit = null;
    this.pointerOrigin = 'none';
    this.gizmoGrabberHovered = false;
    return true;
  }

  private applySnapshotDelta(snapshot: DragTargetEntry[], delta: THREE.Vector3): void {
    const next = snapshot.map((entry) => {
      if (entry.kind === 'instance') {
        const transform = entry.transform;
        if (transform.matrix) {
          const m = matrixFromTransform(transform);
          m.elements[12] += delta.x;
          m.elements[13] += delta.y;
          m.elements[14] += delta.z;
          return { ...entry, transform: normalizeTransform({ ...transformFromMatrix(m, transform) }) };
        }
        const moved = cloneTransform(transform);
        moved.offset = [
          transform.offset[0] + delta.x,
          transform.offset[1] + delta.y,
          transform.offset[2] + delta.z,
        ];
        return { ...entry, transform: moved };
      }
      if (entry.kind === 'wipe-tower') {
        const start = entry.volume.positionForTransform(entry.transform.offset);
        entry.volume.setTransientPosition({ x: start.x + delta.x, y: start.y + delta.y });
        return entry;
      }
      const volume = this.solveVolumeWorldDelta(entry, (world) => translateMatrix(world, delta));
      return { ...entry, volumeTransform: volume };
    });
    this.applyTargetTransforms(next);
  }

  private applyRotationDeltaToSnapshot(
    snapshot: DragTargetEntry[],
    pivot: THREE.Vector3,
    deltaQuat: THREE.Quaternion,
  ): void {
    const next = snapshot.map((entry) => {
      if (entry.kind === 'instance') return { ...entry, transform: applyRotationDelta(entry.transform, deltaQuat, pivot) };
      if (entry.kind === 'wipe-tower') return entry;
      const volume = this.solveVolumeWorldDelta(entry, (world) => rotateMatrixAroundPivot(world, deltaQuat, pivot));
      return { ...entry, volumeTransform: volume };
    });
    this.applyTargetTransforms(next);
  }

  private applyScaleDeltaToSnapshot(
    snapshot: DragTargetEntry[],
    pivot: THREE.Vector3,
    factor: Vec3,
    spaceQuat: THREE.Quaternion,
  ): void {
    const next = snapshot.map((entry) => {
      if (entry.kind === 'instance') return { ...entry, transform: applyScaleDelta(entry.transform, factor, pivot, spaceQuat) };
      if (entry.kind === 'wipe-tower') return entry;
      const out = this.solveVolumeWorldDelta(entry, (world) => scaleMatrixAroundPivot(world, factor, pivot, spaceQuat));
      return { ...entry, volumeTransform: { ...out, scale: out.scale.map((s) => clampScale(Math.abs(s))) as Vec3 } };
    });
    this.applyTargetTransforms(next);
  }

  private restoreSelectionProperty(property: 'rotation' | 'scale'): boolean {
    const selected = this.selectedVolumes();
    if (selected.length === 0) return false;
    return this.applyDiscreteTransform(property === 'rotation' ? 'Reset Rotation' : 'Reset Scale', property === 'rotation' ? 'rotate' : 'scale', () => {
      const next = this.captureDragTargets().map((entry) => {
      if (entry.kind === 'instance') {
        const volume = this.getVolumes().find((v) => instanceKeyOf(v) === entry.instanceKey);
        const transform = cloneTransform(entry.transform);
        if (volume) transform[property] = [...volume.buffer.instanceTransform[property]] as Vec3;
        // A sheared transform's `matrix` is authoritative — a per-property reset
        // must drop it, else the reset is silently ignored.
        if (transform.matrix) delete transform.matrix;
        return { ...entry, transform };
      }
      if (entry.kind === 'wipe-tower') return entry;
      const transform = cloneTransform(entry.volumeTransform);
      transform[property] = [...entry.volume.buffer.volumeTransform[property]] as Vec3;
      if (transform.matrix) delete transform.matrix;
      return { ...entry, volumeTransform: transform };
      });
      this.applyTargetTransforms(next);
    });
  }

  /** True world min-Z over the actual vertices of every selected instance. */
  private exactWorldMinZ(): number {
    let minZ = Infinity;
    const vertex = new THREE.Vector3();
    for (const volume of this.selectedVolumes()) {
      const matrix = transformMatrix(volume.instanceTransform).multiply(transformMatrix(volume.volumeTransform));
      const position = volume.geometry.getAttribute('position');
      for (let i = 0; i < position.count; i++) {
        vertex.fromBufferAttribute(position, i).applyMatrix4(matrix);
        if (vertex.z < minZ) minZ = vertex.z;
      }
    }
    return minZ;
  }

  /** Solve a part-scoped (volume) edit: apply a world-space delta to the volume's
   *  world matrix (instance·volume) and back the volume transform out, leaving the
   *  instance transform untouched. */
  private solveVolumeWorldDelta(
    entry: Extract<DragTargetEntry, { kind: 'volume' }>,
    worldApply: (world: THREE.Matrix4) => THREE.Matrix4,
  ): ModelTransform {
    const instance = matrixFromTransform(entry.instanceTransform);
    const world = instance.clone().multiply(matrixFromTransform(entry.volumeTransform));
    const newWorld = worldApply(world);
    return transformFromMatrix(instance.clone().invert().multiply(newWorld), entry.volumeTransform);
  }

  private applyTargetTransforms(entries: DragTargetEntry[]): void {
    if (entries.length === 0) return;
    if (entries[0].kind === 'wipe-tower') return;
    if (entries[0].kind === 'instance') {
      const instanceEntries = entries.filter(
        (entry): entry is Extract<DragTargetEntry, { kind: 'instance' }> => entry.kind === 'instance',
      );
      // Keep the native Orca invariant at the renderer boundary.  An object's
      // instances share the linear part of their instance transform (scale
      // and X/Y orientation), while their independent Z rotations remain
      // intact.  Capture the old transforms before applying the selected
      // targets: Orca's Selection::synchronize_unselected_instances applies
      // the relative linear change from the selected instance to every other
      // instance of the same object.
      const oldByInstance = new Map<InstanceKey, ModelTransform>();
      for (const volume of this.getVolumes()) {
        const key = instanceKeyOf(volume);
        if (!oldByInstance.has(key)) oldByInstance.set(key, cloneTransform(volume.instanceTransform));
      }

      const transformsByInstance = new Map<InstanceKey, ModelTransform>();
      for (const entry of instanceEntries) transformsByInstance.set(entry.instanceKey, entry.transform);
      for (const volume of this.getVolumes()) {
        const transform = transformsByInstance.get(instanceKeyOf(volume));
        if (transform) volume.instanceTransform = cloneTransform(transform);
      }

      this.synchronizeInstanceLinearTransforms(instanceEntries, oldByInstance);
      this.synchronizeInstanceZPositions(instanceEntries);
    } else {
      // ModelVolume transforms are stored once per object volume in the native
      // model, while the renderer keeps one GLVolume for every instance copy.
      // Fan each edited volume transform out to every rendered copy so a later
      // sync cannot upload a stale sibling and overwrite the native value.
      const transformsByPart = new Map<string, ModelTransform>();
      for (const entry of entries) {
        if (entry.kind !== 'volume') continue;
        const key = `${entry.volume.buffer.objectIdx}:${entry.volume.buffer.volumeIdx}`;
        if (!transformsByPart.has(key)) transformsByPart.set(key, cloneTransform(entry.volumeTransform));
      }
      for (const volume of this.getVolumes()) {
        const key = `${volume.buffer.objectIdx}:${volume.buffer.volumeIdx}`;
        const transform = transformsByPart.get(key);
        if (transform) volume.volumeTransform = cloneTransform(transform);
      }
    }
  }

  /**
   * Port OrcaSlicer's Selection::synchronize_unselected_instances().  The
   * relative linear change is applied on the right of each other instance's
   * old linear matrix, which preserves its own Z-axis rotation while sharing
   * scale and the non-Z orientation.  A world-Z-only rotation intentionally
   * leaves unselected instances untouched.
   */
  private synchronizeInstanceLinearTransforms(
    entries: Extract<DragTargetEntry, { kind: 'instance' }>[],
    oldByInstance: ReadonlyMap<InstanceKey, ModelTransform>,
  ): void {
    const firstByObject = new Map<number, {
      key: InstanceKey;
      oldTransform: ModelTransform;
      nextTransform: ModelTransform;
    }>();
    const selectedKeys = new Set(entries.map((entry) => entry.instanceKey));

    for (const entry of entries) {
      const oldTransform = oldByInstance.get(entry.instanceKey);
      if (!oldTransform || firstByObject.has(this.objectIndex(entry.instanceKey))) continue;
      if (isWorldZOnlyRotation(oldTransform, entry.transform)) continue;
      firstByObject.set(this.objectIndex(entry.instanceKey), {
        key: entry.instanceKey,
        oldTransform,
        nextTransform: entry.transform,
      });
    }
    if (firstByObject.size === 0) return;

    const synchronized = new Map<InstanceKey, ModelTransform>();
    for (const volume of this.getVolumes()) {
      const objectIdx = volume.buffer.objectIdx;
      const source = firstByObject.get(objectIdx);
      const key = instanceKeyOf(volume);
      if (!source || selectedKeys.has(key) || synchronized.has(key)) continue;
      const oldTarget = oldByInstance.get(key);
      if (!oldTarget) continue;

      const sourceOldLinear = linearPart(matrixFromTransform(source.oldTransform));
      const sourceNextLinear = linearPart(matrixFromTransform(source.nextTransform));
      const relativeLinear = sourceOldLinear.clone().invert().multiply(sourceNextLinear);
      const targetMatrix = matrixFromTransform(oldTarget);
      const targetLinear = linearPart(targetMatrix).multiply(relativeLinear);
      targetLinear.setPosition(targetMatrix.elements[12], targetMatrix.elements[13], targetMatrix.elements[14]);
      synchronized.set(key, transformFromMatrix(targetLinear, oldTarget));
    }

    for (const volume of this.getVolumes()) {
      const transform = synchronized.get(instanceKeyOf(volume));
      if (transform) volume.instanceTransform = cloneTransform(transform);
    }
  }

  /** Every copy of an object stays on the source instance's Z plane. */
  private synchronizeInstanceZPositions(entries: Extract<DragTargetEntry, { kind: 'instance' }>[]): void {
    const zByObject = new Map<number, number>();
    for (const entry of entries) {
      const objectIdx = this.objectIndex(entry.instanceKey);
      if (!zByObject.has(objectIdx)) zByObject.set(objectIdx, matrixFromTransform(entry.transform).elements[14]);
    }
    for (const volume of this.getVolumes()) {
      const z = zByObject.get(volume.buffer.objectIdx);
      if (z === undefined) continue;
      if (!volume.instanceTransform.matrix) {
        const transform = cloneTransform(volume.instanceTransform);
        transform.offset[2] = z;
        volume.instanceTransform = transform;
        continue;
      }
      const matrix = matrixFromTransform(volume.instanceTransform);
      matrix.elements[14] = z;
      volume.instanceTransform = normalizeTransform(transformFromMatrix(matrix, volume.instanceTransform));
    }
  }

  private objectIndex(key: InstanceKey): number {
    return Number(key.split(':', 1)[0]);
  }

  // Gizmos never auto-open on selection; a selection that empties (e.g. a
  // model reload pruning stale IDs) auto-closes the armed gizmo.
  private syncGizmoToSelection(): void {
    if (this.openGizmo === 'cut') {
      if (!this.cut.busy && this.cutTarget?.signature !== this.cut.target?.signature) this.closeGizmo();
    } else if (this.openGizmo === 'mesh-boolean') {
      if (!this.meshBoolean.reconcile(this.selectedVolumes())) this.closeGizmo();
    } else if ((this.openGizmo === 'layer-height' && this.layerHeightObjectId === null) || this.selectedVolumes().length === 0 || (this.hasWipeTowerSelection && this.openGizmo !== 'move')) {
      this.openGizmo = null;
    }
  }

  private emit(): void {
    const target = this.openGizmo === 'cut' ? this.cut.target : this.openGizmo === 'mesh-boolean' ? this.meshBoolean.getSnapshot().target : null;
    if (target) {
      if (this.toolIsolation) this.toolIsolation.update(target);
      else this.toolIsolation = this.instanceHider.acquire(target);
    } else {
      this.toolIsolation?.release();
      this.toolIsolation = null;
    }
    for (const listener of this.immediateListeners) listener();
    if (this.notificationDepth > 0) { this.notificationPending = true; return; }
    for (const listener of this.listeners) listener();
  }
}

function worldBounds(volume: GLVolume): THREE.Box3 {
  return volume.getWorldBounds();
}

function transformMatrix(transform: ModelTransform): THREE.Matrix4 {
  return matrixFromTransform(transform);
}

function linearPart(matrix: THREE.Matrix4): THREE.Matrix4 {
  return matrix.clone().setPosition(0, 0, 0);
}

/** Match Orca's NONE synchronization case: a world-Z rotation only. */
function isWorldZOnlyRotation(oldTransform: ModelTransform, nextTransform: ModelTransform): boolean {
  const oldMatrix = matrixFromTransform(oldTransform);
  const nextMatrix = matrixFromTransform(nextTransform);
  const oldLinear = linearPart(oldMatrix);
  const nextLinear = linearPart(nextMatrix);
  const oldColumns = [0, 4, 8].map((index) =>
    new THREE.Vector3(oldLinear.elements[index], oldLinear.elements[index + 1], oldLinear.elements[index + 2]),
  );
  const nextColumns = [0, 4, 8].map((index) =>
    new THREE.Vector3(nextLinear.elements[index], nextLinear.elements[index + 1], nextLinear.elements[index + 2]),
  );
  const epsilon = 1e-7;
  // Scaling, mirroring, and any other linear change require synchronization.
  for (let i = 0; i < 3; i++) {
    if (Math.abs(oldColumns[i].length() - nextColumns[i].length()) > epsilon) return false;
  }
  if (Math.sign(oldLinear.determinant()) !== Math.sign(nextLinear.determinant())) return false;

  const oldRotation = new THREE.Matrix4().extractRotation(oldLinear);
  const nextRotation = new THREE.Matrix4().extractRotation(nextLinear);
  const delta = nextRotation.multiply(oldRotation.invert());
  const transformedZ = new THREE.Vector3(0, 0, 1).applyMatrix4(delta);
  return Math.abs(transformedZ.x) <= epsilon && Math.abs(transformedZ.y) <= epsilon
    && Math.abs(transformedZ.z - 1) <= epsilon;
}

function safeRatio(current: number, start: number): number {
  return start === 0 ? 1 : current / start;
}

function cloneTransform(transform: ModelTransform): ModelTransform {
  return {
    offset: [...transform.offset] as Vec3,
    rotation: [...transform.rotation] as Vec3,
    scale: [...transform.scale] as Vec3,
    mirror: [...transform.mirror] as Vec3,
    ...(transform.matrix ? { matrix: [...transform.matrix] as ModelTransform['matrix'] } : {}),
  };
}
