import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { HistoryContext, ModelObjectBuffer, ModelTransform, ModelStructureResult } from '@slicer/client';
import { GLVolume } from './GLVolume';
import { SceneInteractionController } from './SceneInteractionController';
import { EULER_ORDER } from './transformDeltaMath';

function makeVolume(objectIdx: number, volumeIdx: number, instanceIdx: number, offset: [number, number, number]): GLVolume {
  const buffer: ModelObjectBuffer = {
    objectId: 100 + objectIdx,
    volumeId: 200 + objectIdx * 10 + volumeIdx,
    instanceId: 300 + objectIdx * 10 + instanceIdx,
    objectIdx,
    volumeIdx,
    instanceIdx,
    positions: new Float32Array([
      -1, -1, -2,
      1, 1, 2,
      1, -1, -2,
    ]),
    vertexCount: 3,
    indices: new Uint32Array([0, 1, 2]),
    indexCount: 3,
    offset,
    instanceTransform: { offset: [...offset], rotation: [0, 0, 0], scale: [1, 1, 1], mirror: [1, 1, 1] },
    volumeTransform: { offset: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], mirror: [1, 1, 1] },
  };
  return new GLVolume(buffer, { kind: 'exclusive' });
}

/** True world min-Z over the volume's actual (instance-transformed) vertices. */
function geometryMinZ(volume: GLVolume): number {
  const matrix = new THREE.Matrix4().compose(
    new THREE.Vector3(...volume.instanceTransform.offset),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(...volume.instanceTransform.rotation, EULER_ORDER)),
    new THREE.Vector3(...volume.instanceTransform.scale),
  );
  const position = volume.geometry.getAttribute('position');
  let minZ = Infinity;
  const vertex = new THREE.Vector3();
  for (let i = 0; i < position.count; i++) {
    vertex.fromBufferAttribute(position, i).applyMatrix4(matrix);
    if (vertex.z < minZ) minZ = vertex.z;
  }
  return minZ;
}

describe('SceneInteractionController', () => {
  let volumes: GLVolume[];
  let controller: SceneInteractionController;

  beforeEach(() => {
    volumes = [
      makeVolume(0, 0, 0, [0, 0, 0]),
      makeVolume(0, 1, 0, [0, 0, 0]),
      makeVolume(0, 0, 1, [20, 5, 0]),
      makeVolume(0, 1, 1, [20, 5, 0]),
    ];
    controller = new SceneInteractionController(() => volumes);
  });

  it('uses one full reference instance for Cut and groups plane edits into draft history', () => {
    controller.selectComposite(0);
    expect(controller.toggleGizmo('cut')).toBe(false);
    controller.selectComposite(0, 0, 0);
    expect(controller.toggleGizmo('cut')).toBe(false);
    controller.selectComposite(0, undefined, 1);
    expect(controller.toggleGizmo('cut')).toBe(true);
    const cut = controller.cut;
    expect(cut.target?.instanceId).toBe(301);
    expect(cut.draft?.center).toEqual([20, 5, 0]);
    cut.update({ rotation: [0,0,-1, 0,1,0, 1,0,0] });
    const vertical = cut.draft!;
    cut.begin(); cut.move(0.25); cut.move(0.5); cut.finish();
    expect(cut.draft?.center).toEqual([20.75, 5, 0]);
    cut.navigate('undo'); expect(cut.draft).toEqual(vertical);
    cut.navigate('redo'); expect(cut.draft?.center).toEqual([20.75, 5, 0]);
    cut.update({ center: [20.75, 5, 14] });
    expect(cut.draft?.rotation).toEqual(vertical.rotation);
    cut.flip(); expect(cut.draft?.rotation[6]).toBeCloseTo(-1);
    cut.update({ upper: 'discard' });
    const pose = cut.draft!;
    controller.toggleGizmo('move'); controller.toggleGizmo('cut');
    expect(cut.draft).toMatchObject({ center: pose.center, rotation: pose.rotation, upper: 'place' });
    cut.navigate('undo'); expect(cut.draft?.center).toEqual(pose.center);
    cut.close(false); controller.closeGizmo(); controller.toggleGizmo('cut');
    expect(cut.draft?.center).toEqual([20, 5, 0]);
    controller.closeGizmo();
  });

  it('discards a remembered Cut pose when target transforms change and keeps cancelled drags out of history', () => {
    controller.selectComposite(0, undefined, 0);
    controller.toggleGizmo('cut');
    const cut = controller.cut, initial = cut.draft;
    cut.begin(); cut.move(7); cut.finish(true); expect(cut.draft).toEqual(initial);
    cut.move(10); controller.closeGizmo();
    volumes[0].instanceTransform = { ...volumes[0].instanceTransform, offset: [5, 0, 0] };
    controller.toggleGizmo('cut');
    expect(cut.draft?.center).toEqual(cut.target?.initial.center);
    controller.closeGizmo();
  });
  /** Identity world→screen projector: instance 0 spans [-1,1]², instance 1 [19,21]×[4,6]. */
  function registerFlatProjector(): void {
    controller.registerBoxSelectProjector((world) => ({ x: world.x, y: world.y }));
  }

  it('edits one object through any selected part or sibling instance and follows eligible targets', () => {
    expect(controller.toggleGizmo('layer-height')).toBe(false);
    const unrelated = makeVolume(1, 0, 0, [40, 0, 0]);
    volumes.push(unrelated);
    controller.selectComposite(0);
    expect(controller.layerHeightObjectId).toBe(100);
    expect(controller.toggleGizmo('layer-height')).toBe(true);
    controller.selectComposite(0, 1, 1);
    expect(controller.layerHeightObjectId).toBe(100);
    controller.selectFromHit(unrelated, false);
    expect(controller.gizmo).toBe('layer-height');
    expect(controller.layerHeightObjectId).toBe(101);
    controller.selectFromHit(volumes[0], true);
    expect(controller.layerHeightObjectId).toBeNull();
    expect(controller.gizmo).toBeNull();
  });

  it('shares Boolean isolation with pointer and marquee selection while allowing list retargeting', () => {
    const unrelated = makeVolume(1, 0, 0, [40, 0, 0]); volumes.push(unrelated);
    controller.selectFromHit(volumes[0], false);
    expect(controller.toggleGizmo('mesh-boolean')).toBe(true);
    expect(controller.instanceHider.getSnapshot()).toEqual({ objectId: 100, instanceId: 300 });
    expect(controller.selectFromHit(volumes[2], false)).toBe(false);
    expect(controller.prepareBodyDragFromPointerDown(unrelated, false)).toBe(false);
    expect(controller.tryBeginBodyDrag(unrelated)).toBe(false);
    registerFlatProjector();
    controller.beginBoxSelect({ x: -10, y: -10 }, false);
    controller.updateBoxSelect({ x: 50, y: 10 }); controller.endBoxSelect();
    expect(controller.selectedVolumes()).toEqual(volumes.slice(0, 2));
    expect(controller.selectComposite(0, undefined, 1)).toBe(true);
    expect(controller.instanceHider.getSnapshot()).toEqual({ objectId: 100, instanceId: 301 });
    expect(controller.instanceHider.isVisible(volumes[0])).toBe(false);
    expect(controller.instanceHider.isVisible(volumes[2])).toBe(true);
    controller.toggleGizmo('move');
    expect(controller.instanceHider.getSnapshot()).toBeNull();
    controller.toggleGizmo('mesh-boolean'); controller.closeGizmo();
    expect(controller.instanceHider.getSnapshot()).toBeNull();
    expect(controller.selectFromHit(unrelated, false)).toBe(true);
  });

  it('restricts object-mode click expansion to the instance requested by any tool', () => {
    const lease = controller.instanceHider.acquire(volumes[0].buffer);
    controller.setSelectionMode('object');
    controller.selectFromHit(volumes[0], false);
    expect(controller.selectedVolumes()).toEqual(volumes.slice(0, 2));
    controller.selectFromHit(volumes[0], true);
    expect(controller.selection.empty).toBe(true);
    // Controller notifications from a non-isolating gizmo cannot release a
    // scope owned by another tool, such as the shared painting base.
    controller.notifyTransformsChanged();
    expect(controller.instanceHider.getSnapshot()).not.toBeNull();
    lease.release(); controller.selectFromHit(volumes[0], false);
    expect(controller.selectedVolumes()).toEqual(volumes);
  });

  it('uses the selected-volume scope for pointer and object-mode expansion', () => {
    const lease = controller.instanceHider.acquire({ kind: 'volumes', volumes: [volumes[0].buffer, volumes[3].buffer] });
    controller.setSelectionMode('object');
    expect(controller.selectFromHit(volumes[1], false)).toBe(false);
    expect(controller.selectFromHit(volumes[0], false)).toBe(true);
    expect(controller.selectedVolumes()).toEqual([volumes[0], volumes[3]]);
    expect(controller.tryBeginBodyDrag(volumes[2])).toBe(false);
    lease.release();
  });

  it('releases Boolean isolation when selection becomes ineligible or the model resets', () => {
    controller.selectFromHit(volumes[0], false); controller.toggleGizmo('mesh-boolean');
    controller.selectVolumeIds([volumes[2].id]);
    expect(controller.gizmo).toBeNull(); expect(controller.instanceHider.getSnapshot()).toBeNull();
    controller.selectComposite(0, undefined, 1); controller.toggleGizmo('mesh-boolean');
    controller.resetForModel();
    expect(controller.instanceHider.getSnapshot()).toBeNull();
  });

  it('rejects viewport selection while Measure follows list retargeting', () => {
    const unrelated = makeVolume(1, 0, 0, [40, 0, 0]); volumes.push(unrelated);
    controller.selectVolumeIds([volumes[0].id, volumes[3].id]);
    expect(controller.toggleGizmo('measure')).toBe(true);
    expect(controller.bodyDragEnabled).toBe(false);
    expect(controller.selectFromHit(volumes[3], true)).toBe(false);
    expect(controller.prepareBodyDragFromPointerDown(volumes[0], false)).toBe(false);
    expect(controller.tryBeginBodyDrag()).toBe(false);
    expect(controller.beginBoxSelect({ x: 0, y: 0 }, false)).toBe(false);
    expect(controller.selectedVolumes()).toEqual([volumes[0], volumes[3]]);
    expect(controller.selectComposite(1, undefined, 0)).toBe(true);
    expect(controller.gizmo).toBe('measure');
    expect(controller.selectedVolumes()).toEqual([unrelated]);
    controller.closeGizmo();
    expect(controller.gizmo).toBeNull();
  });

  it('closes Measure when selection disappears or the model resets', () => {
    controller.selectVolumeIds([volumes[0].id]); controller.toggleGizmo('measure');
    controller.selectVolumeIds([]);
    expect(controller.gizmo).toBeNull();
    controller.selectVolumeIds([volumes[0].id]); controller.toggleGizmo('measure');
    controller.resetForModel();
    expect(controller.gizmo).toBeNull();
    expect(controller.gizmo).toBeNull();
  });

  it('restores Measure for surviving history targets and ignores unsupported history modes', () => {
    const structure: ModelStructureResult = { ok: true, objects: [{
      id: 100, index: 0, name: 'Owner', printable: true, autoDrop: true, isCut: false, instanceCount: 2,
      volumes: [{ id: 200, index: 0, name: 'Part', type: 'model_part', isSplittable: false }],
      instances: [{ id: 300, index: 0, printable: true }, { id: 301, index: 1, printable: true }],
    }] };
    const context: HistoryContext = { selection: { mode: 'part', objectIds: [], partIds: [200], instanceIds: [301] },
      activePlateId: null, gizmo: { type: 'measure' }, nativeScopedConfig: {} };
    controller.restoreHistoryContext(context, structure);
    expect(controller.gizmo).toBe('measure');
    expect(controller.selectedVolumes()).toEqual([volumes[2]]);
    controller.restoreHistoryContext({ ...context, selection: { ...context.selection, partIds: [999] } }, structure);
    expect(controller.gizmo).toBeNull();

    for (const type of ['cut', 'mesh-boolean', 'constructor']) {
      controller.restoreHistoryContext({ ...context, gizmo: { type } }, structure);
      expect(controller.selectedVolumes()).toEqual([volumes[2]]);
      expect(controller.gizmo).toBeNull();
    }
  });

  it('starts one history transaction for a drag and commits only on release', async () => {
    const port = {
      begin: vi.fn(),
      commit: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
    };
    controller.setTransformHistoryPort(port);
    controller.selectFromHit(volumes[0], false);
    expect(controller.tryBeginBodyDrag()).toBe(true);
    controller.updateDragPivot(new THREE.Vector3(1, 0, 0));
    controller.updateDragPivot(new THREE.Vector3(2, 0, 0));
    expect(port.begin).toHaveBeenCalledTimes(1);
    expect(port.commit).not.toHaveBeenCalled();
    expect(controller.endDrag()).toBe(true);
    await Promise.resolve();
    expect(port.commit).toHaveBeenCalledTimes(1);
    expect(port.abort).not.toHaveBeenCalled();
  });

  it('does not notify selection-only subscribers for drag-frame updates', () => {
    let sceneNotifications = 0;
    let selectionNotifications = 0;
    controller.subscribe(() => { sceneNotifications += 1; });
    controller.selection.subscribe(() => { selectionNotifications += 1; });

    expect(controller.selectFromHit(volumes[0], false)).toBe(true);
    expect(selectionNotifications).toBe(1);
    expect(controller.tryBeginBodyDrag()).toBe(true);
    expect(controller.updateDragPivot(new THREE.Vector3(1, 0, 0))).toBe(true);
    expect(controller.updateDragPivot(new THREE.Vector3(2, 0, 0))).toBe(true);
    expect(controller.endDrag()).toBe(true);

    // Scene consumers still receive the live transform frames; selection-only
    // consumers stay idle until the selected IDs themselves change.
    expect(sceneNotifications).toBe(5);
    expect(selectionNotifications).toBe(1);
    expect(controller.selectFromHit(volumes[2], false)).toBe(true);
    expect(selectionNotifications).toBe(2);
  });

  it('shares pointer ownership with scene-only gestures so camera raycasting is disabled', () => {
    expect(controller.claimExternalPointer()).toBe(true);
    expect(controller.owner).toBe('external');
    expect(controller.claimExternalPointer()).toBe(false);
    controller.releaseExternalPointer();
    expect(controller.owner).toBe('none');
  });

  it('restores a cancelled drag locally without a commit or Worker write', async () => {
    const port = {
      begin: vi.fn(),
      commit: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
    };
    controller.setTransformHistoryPort(port);
    const sheared: NonNullable<ModelTransform['matrix']> = [
      1, 0.2, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ];
    for (const volume of volumes.slice(0, 2)) volume.instanceTransform = { ...volume.instanceTransform, matrix: sheared };
    controller.selectFromHit(volumes[0], false);
    const before = structuredClone(volumes[0].instanceTransform);
    expect(controller.tryBeginBodyDrag()).toBe(true);
    controller.updateDragPivot(new THREE.Vector3(8, 4, 0));
    expect(controller.cancelDrag()).toBe(true);
    await Promise.resolve();
    expect(volumes[0].instanceTransform).toEqual(before);
    expect(port.begin).toHaveBeenCalledTimes(1);
    expect(port.commit).not.toHaveBeenCalled();
    expect(port.abort).toHaveBeenCalledTimes(1);
  });

  it('uses semantic labels for discrete transform commands', async () => {
    const port = {
      begin: vi.fn(),
      commit: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
    };
    controller.setTransformHistoryPort(port);
    controller.selectFromHit(volumes[0], false);
    controller.moveSelectionBy(new THREE.Vector3(1, 0, 0));
    controller.rotateSelectionBy([0, 0, 0.2]);
    controller.scaleSelectionBy([2, 1, 1]);
    controller.dropSelectionToBed();
    controller.resetSelection();
    await Promise.resolve();
    expect(port.begin.mock.calls.map(([label]) => label)).toEqual([
      'Move', 'Rotate', 'Scale', 'Drop to Bed', 'Reset',
    ]);
    expect(port.commit).toHaveBeenCalledTimes(5);
  });

  it('never auto-opens the gizmo on selection — the toggle is its only opener', () => {
    controller.selectFromHit(volumes[0], false);
    expect(controller.gizmo).toBeNull();
    expect(controller.selectedVolumes()).toEqual([volumes[0], volumes[1]]);

    controller.selectFromHit(volumes[2], true);
    expect(controller.gizmo).toBeNull();
  });

  it('closes an armed gizmo without clearing the shared selection', () => {
    controller.selectFromHit(volumes[0], false);
    expect(controller.toggleGizmo('move')).toBe(true);
    expect(controller.closeGizmo()).toBe(true);
    expect(controller.gizmo).toBeNull();
    expect(controller.selectedVolumes()).toEqual([volumes[0], volumes[1]]);
    expect(controller.closeGizmo()).toBe(false);
  });

  it('selectFromHit expands per the active selection mode', () => {
    expect(controller.setSelectionMode('object')).toBe(true);
    controller.selectFromHit(volumes[0], false);
    expect(controller.selectedVolumes()).toEqual(volumes);

    expect(controller.setSelectionMode('volume')).toBe(true);
    controller.selectFromHit(volumes[1], false);
    // Orca: a part selection is anchored to the clicked instance.
    expect(controller.selectedVolumes()).toEqual([volumes[1]]);
  });

  it('setSelectionMode is a no-op when the mode is unchanged', () => {
    expect(controller.setSelectionMode('instance')).toBe(false);
  });

  it('selectComposite selects a target by object, volume, or instance width', () => {
    expect(controller.selectComposite(0)).toBe(true);
    expect(controller.selectedVolumes()).toEqual(volumes);

    expect(controller.selectComposite(0, 1)).toBe(true);
    // A part target is anchored to instance 0 (default) in Orca.
    expect(controller.selectedVolumes()).toEqual([volumes[1]]);

    expect(controller.selectComposite(0, undefined, 0)).toBe(true);
    expect(controller.selectedVolumes()).toEqual([volumes[0], volumes[1]]);

    // Additive toggle of the target instance clears it.
    expect(controller.selectComposite(0, undefined, 0, true)).toBe(true);
    expect(controller.selectedVolumes()).toHaveLength(0);
  });

  it('selectVolumeIds replaces or unions raw volume IDs', () => {
    expect(controller.selectVolumeIds([volumes[0].id, volumes[1].id])).toBe(true);
    expect(controller.selectedVolumes()).toEqual([volumes[0], volumes[1]]);
    // Additive union of the other instance's volumes.
    expect(controller.selectVolumeIds([volumes[2].id, volumes[3].id], true)).toBe(true);
    expect(controller.selectedVolumes()).toEqual(volumes);
  });

  it('classifies the selection like Orca (object/instance/part/mixed)', () => {
    expect(controller.computeSelectionKind()).toBe('empty');

    controller.selectVolumeIds(volumes.map((volume) => volume.id));
    expect(controller.computeSelectionKind()).toBe('object');

    controller.selectVolumeIds([volumes[0].id, volumes[1].id]);
    expect(controller.computeSelectionKind()).toBe('instance');

    controller.selectVolumeIds([volumes[0].id]);
    expect(controller.computeSelectionKind()).toBe('part');

    // A part of instance 0 plus a part of instance 1 is Orca's Mixed.
    controller.selectVolumeIds([volumes[0].id, volumes[2].id]);
    expect(controller.computeSelectionKind()).toBe('mixed');
  });

  it('allows mixing a full instance and a full object (both Instance-mode)', () => {
    // A second, single-part/single-instance object (index 1) alongside the two-
    // volume/two-instance object (index 0) from the shared fixture.
    const multiVolumes = [
      ...volumes,
      makeVolume(1, 0, 0, [40, 0, 0]),
    ];
    const multi = new SceneInteractionController(() => multiVolumes);

    // A full instance of object 0 plus the whole object 1 is all Instance-mode
    // (an instance is a full object at that level), so it is valid, NOT Mixed.
    expect(multi.classifyVolumeIds([multiVolumes[0].id, multiVolumes[1].id, multiVolumes[4].id])).toBe('object');

    // The guard therefore allows the additive toggle.
    multi.selectVolumeIds([multiVolumes[0].id, multiVolumes[1].id]);
    expect(multi.computeSelectionKind()).toBe('instance');
    expect(multi.selectComposite(1, 0, 0, true)).toBe(true);
    expect(multi.computeSelectionKind()).toBe('object');

    // Selecting both objects in full is also 'object'.
    expect(multi.selectVolumeIds(multiVolumes.map((volume) => volume.id))).toBe(true);
    expect(multi.computeSelectionKind()).toBe('object');
  });

  it('refuses additive viewport selection that would create Mixed (Orca)', () => {
    controller.selectVolumeIds(volumes.map((volume) => volume.id)); // whole object
    expect(controller.computeSelectionKind()).toBe('object');
    const before = controller.selectedVolumes().length;
    // Ctrl+clicking a part of the full object would leave a partial instance ->
    // Mixed -> refused.
    expect(controller.selectComposite(0, 0, 0, true)).toBe(false);
    expect(controller.selectedVolumes()).toHaveLength(before);
    // Toggling a whole instance off is a valid object -> instance transition.
    expect(controller.selectComposite(0, undefined, 1, true)).toBe(true);
    expect(controller.computeSelectionKind()).toBe('instance');
  });

  it('can only arm the move gizmo with a non-empty selection', () => {
    // An empty selection makes the toggle a no-op — the gizmo can only be
    // activated while something is selected.
    expect(controller.toggleGizmo('move')).toBe(false);
    expect(controller.gizmo).toBeNull();

    expect(controller.selectFromHit(volumes[0], false)).toBe(true);
    expect(controller.toggleGizmo('move')).toBe(true);
    expect(controller.gizmo).toBe('move');
    // Arming never happens implicitly — even an additive selection while
    // armed leaves the state exactly as toggled.
    expect(controller.selectFromHit(volumes[2], true)).toBe(true);
    expect(controller.gizmo).toBe('move');

    expect(controller.toggleGizmo('move')).toBe(false);
    expect(controller.gizmo).toBeNull();
    // Selection changes never reopen a disarmed gizmo.
    expect(controller.selectFromHit(volumes[0], false)).toBe(true);
    expect(controller.gizmo).toBeNull();
  });

  it('auto-closes an armed gizmo when the selection is cleared', () => {
    controller.selectFromHit(volumes[0], false);
    controller.toggleGizmo('move');
    expect(controller.gizmo).toBe('move');

    controller.clearSelection();
    expect(controller.gizmo).toBeNull();
    expect(controller.owner).toBe('none');
  });

  it('reports unique sorted object indices behind the selection', () => {
    const mixed = [
      ...volumes,
      makeVolume(1, 0, 0, [0, 0, 0]),
      makeVolume(2, 0, 0, [0, 0, 0]),
    ];
    const c = new SceneInteractionController(() => mixed);
    expect(c.selectedObjectIndices()).toEqual([]);

    // Selecting an instance of object 0 expands to its complete instance.
    c.selectFromHit(mixed[0], false);
    expect(c.selectedObjectIndices()).toEqual([0]);

    c.selectFromHit(mixed[4], true);
    c.selectFromHit(mixed[5], true);
    expect(c.selectedObjectIndices()).toEqual([0, 1, 2]);

    c.clearSelection();
    expect(c.selectedObjectIndices()).toEqual([]);
  });

  it('restores only surviving stable IDs after a structural deletion', () => {
    const structure: ModelStructureResult = {
      ok: true,
      objects: [{
        id: 100, index: 0, name: 'Survivor', printable: true, autoDrop: true, isCut: false, instanceCount: 1,
        volumes: [{ id: 200, index: 0, name: 'Part', type: 'model_part', isSplittable: false }],
        instances: [{ id: 300, index: 0, printable: true }],
      }],
    };
    const context: HistoryContext = {
      selection: { mode: 'object', objectIds: [100, 999], partIds: [], instanceIds: [] },
      activePlateId: 'plate-1', gizmo: null, nativeScopedConfig: {},
    };
    controller.restoreHistoryContext(context, structure);
    expect(controller.selectedVolumes()).toEqual([volumes[0]]);
    expect(controller.selectedVolumes().every((volume) => volume.buffer.objectIdx === 0)).toBe(true);
  });

  it('restores an added part only in its anchored instance', () => {
    const structure: ModelStructureResult = { ok: true, objects: [{ id: 100, index: 0, name: 'Owner', printable: true, autoDrop: true, isCut: false, instanceCount: 2,
      volumes: [{ id: 200, index: 0, name: 'Old', type: 'model_part', isSplittable: false },
        { id: 201, index: 1, name: 'Added', type: 'model_part', isSplittable: false }],
      instances: [{ id: 300, index: 0, printable: true }, { id: 301, index: 1, printable: true }] }] };
    controller.restoreHistoryContext({ selection: { mode: 'part', objectIds: [], partIds: [201], instanceIds: [301] },
      activePlateId: null, gizmo: null, nativeScopedConfig: {} }, structure);
    expect(controller.selectedVolumes()).toEqual([volumes[3]]);
    expect(controller.selectionMode).toBe('instance');
  });

  it('uses only surviving fallback selection IDs when a sparse history context is empty', () => {
    const structure: ModelStructureResult = {
      ok: true,
      objects: [{
        id: 100, index: 0, name: 'Survivor', printable: true, autoDrop: true, isCut: false, instanceCount: 1,
        volumes: [{ id: 200, index: 0, name: 'Part', type: 'model_part', isSplittable: false }],
        instances: [{ id: 300, index: 0, printable: true }],
      }],
    };
    const context: HistoryContext = {
      selection: { mode: 'object', objectIds: [], partIds: [], instanceIds: [] },
      activePlateId: 'plate-1', gizmo: null, nativeScopedConfig: {},
    };
    controller.restoreHistoryContext(context, structure, [volumes[0].id, '999:999:999']);
    expect(controller.selectedVolumes()).toEqual([volumes[0]]);
  });

  it('refuses a gizmo drag while the gizmo is not toggled on', () => {
    controller.selectFromHit(volumes[0], false);
    controller.registerGizmoGrabberHitTest(() => true);

    expect(controller.resolveGizmoPointerDown({ button: 0 } as PointerEvent)).toBe(true);
    expect(controller.pointerStartsOnGizmo).toBe(true);
    expect(controller.beginGizmoDrag()).toBe(false);
    expect(controller.owner).toBe('none');
  });

  it('moves every selected instance by an equal gesture delta and preserves spacing', () => {
    controller.selectFromHit(volumes[0], false);
    controller.selectFromHit(volumes[2], true);
    const pivot = controller.selectionPivot()!;
    controller.toggleGizmo('move');

    controller.registerGizmoGrabberHitTest(() => true);
    controller.resolveGizmoPointerDown({ button: 0 } as PointerEvent);
    expect(controller.beginGizmoDrag()).toBe(true);
    expect(controller.updateDragPivot(pivot.clone().add(new THREE.Vector3(3, -4, 5)))).toBe(true);
    expect(volumes.map((v) => v.instanceTransform.offset)).toEqual([
      [3, -4, 5], [3, -4, 5], [23, 1, 5], [23, 1, 5],
    ]);
    expect(controller.endDrag()).toBe(true);
    expect(controller.owner).toBe('none');
  });

  it('shares the edited instance Z position with every copy of its object', () => {
    for (const volume of [volumes[2], volumes[3]]) volume.instanceTransform.offset[2] = 10;
    controller.selectFromHit(volumes[0], false);

    expect(controller.moveSelectionBy(new THREE.Vector3(0, 0, 5))).toBe(true);
    expect(volumes.map((v) => v.instanceTransform.offset[2])).toEqual([5, 5, 5, 5]);
    expect(volumes.map((v) => v.instanceTransform.offset.slice(0, 2))).toEqual([
      [0, 0], [0, 0], [20, 5], [20, 5],
    ]);
  });

  it('keeps the complete selection when a gizmo drag ends over one member', () => {
    controller.selectFromHit(volumes[0], false);
    controller.selectFromHit(volumes[2], true);
    controller.toggleGizmo('move');
    controller.registerGizmoGrabberHitTest(() => true);
    controller.resolveGizmoPointerDown({ button: 0 } as PointerEvent);

    expect(controller.beginGizmoDrag()).toBe(true);
    expect(controller.endDrag()).toBe(true);
    expect(controller.selectFromClick(volumes[0], false)).toBe(false);
    expect(controller.selectedVolumes()).toEqual(volumes);
  });

  it('keeps the complete selection on a plain click of an existing member', () => {
    controller.selectFromHit(volumes[0], false);
    controller.selectFromHit(volumes[2], true);

    expect(controller.selectFromClick(volumes[0], false)).toBe(false);
    expect(controller.selectedVolumes()).toEqual(volumes);
  });

  it('claims a Shift+drag press for box selection and tracks the live marquee rect', () => {
    expect(controller.beginBoxSelect({ x: 10, y: 10 }, false)).toBe(true);
    expect(controller.owner).toBe('box');
    expect(controller.boxSelectionRect).toEqual({ x: 10, y: 10, width: 0, height: 0 });

    // A drag into the negative direction normalizes to a valid rect.
    expect(controller.updateBoxSelect({ x: 2, y: 4 })).toBe(true);
    expect(controller.boxSelectionRect).toEqual({ x: 2, y: 4, width: 8, height: 6 });
    expect(controller.cancelBoxSelect()).toBe(true);
    expect(controller.owner).toBe('none');
    expect(controller.boxSelectionRect).toBeNull();
  });

  it('refuses to preempt a gizmo press or an active pointer owner', () => {
    controller.resolveGizmoPointerDown({ button: 0 } as PointerEvent);
    expect(controller.beginBoxSelect({ x: 0, y: 0 }, false)).toBe(true);
    // A second press while the box owns the pointer is refused.
    expect(controller.beginBoxSelect({ x: 5, y: 5 }, false)).toBe(false);
    // No projector is registered here, so the end finalizes without a hit.
    expect(controller.endBoxSelect()).toBe(false);
    expect(controller.owner).toBe('none');

    controller.selectFromHit(volumes[0], false);
    expect(controller.tryBeginBodyDrag()).toBe(true);
    expect(controller.beginBoxSelect({ x: 0, y: 0 }, false)).toBe(false);
  });

  it('box-selects the complete instances whose projected bounds intersect the marquee', () => {
    registerFlatProjector();
    controller.beginBoxSelect({ x: -5, y: -5 }, false);
    controller.updateBoxSelect({ x: 5, y: 5 });

    expect(controller.endBoxSelect()).toBe(true);
    expect(controller.selectedVolumes()).toEqual([volumes[0], volumes[1]]);

    // A marquee over the second instance alone replaces the selection.
    controller.beginBoxSelect({ x: 15, y: 0 }, false);
    controller.updateBoxSelect({ x: 25, y: 10 });
    expect(controller.endBoxSelect()).toBe(true);
    expect(controller.selectedVolumes()).toEqual([volumes[2], volumes[3]]);
    expect(controller.selectionInstanceCount).toBe(1);
  });

  it('box-selects additively when the press carried Ctrl/Cmd', () => {
    registerFlatProjector();
    controller.selectFromHit(volumes[0], false);

    controller.beginBoxSelect({ x: 15, y: 0 }, true);
    controller.updateBoxSelect({ x: 25, y: 10 });
    expect(controller.endBoxSelect()).toBe(true);
    expect(controller.selectedVolumes()).toEqual(volumes);
  });

  it('clears the selection when a replace marquee covers nothing', () => {
    registerFlatProjector();
    controller.selectFromHit(volumes[0], false);

    controller.beginBoxSelect({ x: 100, y: 100 }, false);
    controller.updateBoxSelect({ x: 120, y: 120 });
    expect(controller.endBoxSelect()).toBe(true);
    expect(controller.selection.empty).toBe(true);
  });

  it('leaves selection untouched without a registered projector', () => {
    controller.selectFromHit(volumes[0], false);
    controller.beginBoxSelect({ x: -5, y: -5 }, false);
    controller.updateBoxSelect({ x: 5, y: 5 });

    expect(controller.endBoxSelect()).toBe(false);
    expect(controller.selectedVolumes()).toEqual([volumes[0], volumes[1]]);
  });

  it('abandons an active marquee when the selection is cleared or the model resets', () => {
    controller.beginBoxSelect({ x: 0, y: 0 }, false);
    controller.updateBoxSelect({ x: 10, y: 10 });
    expect(controller.clearSelection()).toBe(true);
    expect(controller.boxSelectionRect).toBeNull();
    expect(controller.owner).toBe('none');

    controller.beginBoxSelect({ x: 0, y: 0 }, false);
    controller.updateBoxSelect({ x: 10, y: 10 });
    controller.resetForModel();
    expect(controller.boxSelectionRect).toBeNull();
    expect(controller.owner).toBe('none');
  });

  it('moves every selected instance by an equal body-drag delta', () => {
    controller.selectFromHit(volumes[0], false);
    controller.selectFromHit(volumes[2], true);
    const pivot = controller.selectionPivot()!;

    expect(controller.tryBeginBodyDrag()).toBe(true);
    expect(controller.updateDragPivot(pivot.clone().add(new THREE.Vector3(-2, 7, 1)))).toBe(true);
    expect(volumes.map((v) => v.instanceTransform.offset)).toEqual([
      [-2, 7, 1], [-2, 7, 1], [18, 12, 1], [18, 12, 1],
    ]);
    expect(controller.endDrag()).toBe(true);
    expect(controller.selectFromClick(volumes[0], false)).toBe(false);
    expect(controller.selectedVolumes()).toEqual(volumes);
  });

  it('preserves a multi-selection when a body drag begins on one of its members', () => {
    controller.selectFromHit(volumes[0], false);
    controller.selectFromHit(volumes[2], true);
    controller.resolveGizmoPointerDown({ button: 0 } as PointerEvent);
    const pivot = controller.selectionPivot()!;

    expect(controller.prepareBodyDragFromPointerDown(volumes[0], false)).toBe(false);
    expect(controller.selectedVolumes()).toEqual(volumes);
    expect(controller.tryBeginBodyDrag()).toBe(true);
    expect(controller.updateDragPivot(pivot.clone().add(new THREE.Vector3(3, 7, 1)))).toBe(true);
    expect(volumes.map((v) => v.instanceTransform.offset)).toEqual([
      [3, 7, 1], [3, 7, 1], [23, 12, 1], [23, 12, 1],
    ]);
  });

  it('selects an unselected body at pointer-down so that same press can drag it', () => {
    controller.resolveGizmoPointerDown({ button: 0 } as PointerEvent);

    expect(controller.prepareBodyDragFromPointerDown(volumes[2], false)).toBe(true);
    expect(controller.selectedVolumes()).toEqual([volumes[2], volumes[3]]);
    expect(controller.bodyDragEnabled).toBe(true);
    expect(controller.tryBeginBodyDrag()).toBe(true);
    expect(controller.owner).toBe('body');
  });

  it('claims the pointer-down ordinary hit on the synchronous first drag move', async () => {
    const port = {
      begin: vi.fn(),
      commit: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
    };
    controller.setTransformHistoryPort(port);
    controller.resolveGizmoPointerDown({ button: 0 } as PointerEvent);

    expect(controller.prepareBodyDragFromPointerDown(volumes[2], false)).toBe(true);
    const start = controller.selectionPivot()!;
    // Deliberately do not await or publish React selection between these
    // calls: this is the same pointerdown -> thresholded pointermove turn.
    expect(controller.tryBeginBodyDrag(volumes[0])).toBe(false);
    expect(controller.tryBeginBodyDrag(volumes[2])).toBe(true);
    expect(controller.updateDragPivot(start.clone().add(new THREE.Vector3(3, -2, 0)))).toBe(true);
    expect(controller.endDrag()).toBe(true);
    await Promise.resolve();

    expect(volumes.map((volume) => volume.instanceTransform.offset)).toEqual([
      [0, 0, 0], [0, 0, 0], [23, 3, 0], [23, 3, 0],
    ]);
    expect(port.begin).toHaveBeenCalledOnce();
    expect(port.commit).toHaveBeenCalledOnce();
    expect(port.abort).not.toHaveBeenCalled();
  });

  it('does not let an ordinary pointer-down candidate survive release', () => {
    controller.resolveGizmoPointerDown({ button: 0 } as PointerEvent);
    expect(controller.prepareBodyDragFromPointerDown(volumes[2], false)).toBe(true);

    controller.releasePointer();

    expect(controller.tryBeginBodyDrag(volumes[2])).toBe(false);
    expect(controller.owner).toBe('none');
  });

  it('gives a gizmo grabber priority over body dragging', () => {
    controller.selectFromHit(volumes[0], false);
    controller.toggleGizmo('move');
    controller.registerGizmoGrabberHitTest(() => true);

    expect(controller.resolveGizmoPointerDown({ button: 0 } as PointerEvent)).toBe(true);
    expect(controller.pointerStartsOnGizmo).toBe(true);
    expect(controller.prepareBodyDragFromPointerDown(volumes[2], false)).toBe(false);
    expect(controller.selectedVolumes()).toEqual([volumes[0], volumes[1]]);
    expect(controller.tryBeginBodyDrag()).toBe(false);
    expect(controller.owner).toBe('none');
    expect(controller.beginGizmoDrag()).toBe(true);
    expect(controller.owner).toBe('gizmo');
    expect(controller.tryBeginBodyDrag()).toBe(false);
  });

  it('keeps a body press when the cursor reaches a gizmo grabber before drag start', () => {
    controller.selectFromHit(volumes[0], false);
    controller.toggleGizmo('move');
    controller.registerGizmoGrabberHitTest(() => false);

    // DragControls has not crossed its movement threshold yet, so there is
    // no active body gesture. Moving onto a handle must not reassign this
    // already-started press to TransformControls.
    expect(controller.resolveGizmoPointerDown({ button: 0 } as PointerEvent)).toBe(false);
    controller.setGizmoGrabberHovered(true);
    expect(controller.bodyDragEnabled).toBe(true);
    expect(controller.beginGizmoDrag()).toBe(false);
    expect(controller.tryBeginBodyDrag()).toBe(true);
    expect(controller.owner).toBe('body');
  });

  it('drops the aggregate selection to bed and resets each selected instance', () => {
    controller.selectFromHit(volumes[0], false);
    controller.selectFromHit(volumes[2], true);

    expect(controller.dropSelectionToBed()).toBe(true);
    expect(volumes.map((v) => v.instanceTransform.offset[2])).toEqual([2, 2, 2, 2]);
    expect(controller.resetSelection()).toBe(true);
    expect(volumes.map((v) => v.instanceTransform.offset)).toEqual([
      [0, 0, 0], [0, 0, 0], [20, 5, 0], [20, 5, 0],
    ]);
  });

  it('prunes stale selection IDs and auto-closes an armed gizmo when a model reload replaces the collection', () => {
    controller.selectFromHit(volumes[0], false);
    controller.toggleGizmo('move');
    expect(controller.gizmo).toBe('move');
    volumes = [makeVolume(1, 0, 0, [0, 0, 0])];

    expect(controller.pruneSelection()).toBe(true);
    expect(controller.selection.empty).toBe(true);
    expect(controller.gizmo).toBeNull();
  });

  it('publishes the selected projection when its stable IDs are retained', () => {
    controller.selectFromHit(volumes[0], false);
    controller.toggleGizmo('move');
    const listener = vi.fn(); controller.subscribe(listener);
    const replacement = makeVolume(0, 0, 0, [7, 0, 0]);
    volumes[0] = replacement;
    expect(controller.pruneSelection()).toBe(false);
    expect(controller.gizmo).toBe('move');
    expect(controller.selectedVolumes()).toContain(replacement);
    expect(listener).toHaveBeenCalledOnce();
  });

  it('toggles rotate/scale modes exclusively and switches between them', () => {
    controller.selectFromHit(volumes[0], false);
    expect(controller.toggleGizmo('rotate')).toBe(true);
    expect(controller.gizmo).toBe('rotate');
    // Switching to another armed mode changes modes instead of disarming.
    expect(controller.toggleGizmo('scale')).toBe(true);
    expect(controller.gizmo).toBe('scale');
    // Toggling the armed mode disarms.
    expect(controller.toggleGizmo('scale')).toBe(false);
    expect(controller.gizmo).toBeNull();
    // The toolbar can never arm with an empty selection.
    controller.clearSelection();
    expect(controller.toggleGizmo('rotate')).toBe(false);
  });

  it('forces world scale space while multi-selected', () => {
    controller.selectFromHit(volumes[0], false);
    expect(controller.setScaleSpace('local')).toBe(true);
    expect(controller.scaleSpace).toBe('local');
    // A second instance is added — local is no longer representable.
    controller.selectFromHit(volumes[2], true);
    expect(controller.setScaleSpace('local')).toBe(false);
    expect(controller.scaleSpace).toBe('local');
    // Back to a single instance: local is accepted again.
    controller.clearSelection();
    controller.selectFromHit(volumes[0], false);
    expect(controller.setScaleSpace('local')).toBe(false);
    expect(controller.scaleSpace).toBe('local');
  });

  it('reports the single selection orientation and null for a group', () => {
    volumes[0].instanceTransform.rotation = [0, 0, Math.PI / 2];
    controller.selectFromHit(volumes[0], false);
    const orientation = controller.selectionOrientation()!;
    expect(orientation.z).toBeCloseTo(Math.SQRT1_2, 8);
    expect(orientation.w).toBeCloseTo(Math.SQRT1_2, 8);

    controller.selectFromHit(volumes[2], true);
    expect(controller.selectionOrientation()).toBeNull();
  });

  it('rotates every selected instance rigidly around the pivot during a gizmo drag', () => {
    controller.selectFromHit(volumes[0], false);
    controller.selectFromHit(volumes[2], true);
    controller.toggleGizmo('rotate');
    const pivotGroup = new THREE.Group();
    pivotGroup.position.copy(controller.selectionPivot()!);
    controller.attachPivot(pivotGroup);
    controller.registerGizmoGrabberHitTest(() => true);
    controller.resolveGizmoPointerDown({ button: 0 } as PointerEvent);
    expect(controller.beginGizmoDrag()).toBe(true);

    pivotGroup.quaternion.setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
    expect(controller.updateGizmoTransform({
      position: pivotGroup.position,
      quaternion: pivotGroup.quaternion,
      scale: pivotGroup.scale,
    })).toBe(true);

    // Pivot (10, 2.5, 0): instance 0 orbits to (12.5, -7.5, 0), instance 2
    // orbits to (7.5, 12.5, 0); both rotations gain +90° about Z.
    const offsets = volumes.map((v) => v.instanceTransform.offset);
    const expected = [
      [12.5, -7.5, 0], [12.5, -7.5, 0], [7.5, 12.5, 0], [7.5, 12.5, 0],
    ];
    for (let i = 0; i < offsets.length; i++) {
      for (let axis = 0; axis < 3; axis++) {
        expect(offsets[i][axis]).toBeCloseTo(expected[i][axis], 8);
      }
    }
    for (const volume of volumes) {
      expect(volume.instanceTransform.rotation[2]).toBeCloseTo(Math.PI / 2, 8);
    }
    expect(controller.endDrag()).toBe(true);
  });

  it('scales every selected instance around the pivot in world space', () => {
    controller.selectFromHit(volumes[0], false);
    controller.selectFromHit(volumes[2], true);
    controller.toggleGizmo('scale');
    const pivotGroup = new THREE.Group();
    pivotGroup.position.copy(controller.selectionPivot()!);
    controller.attachPivot(pivotGroup);
    controller.registerGizmoGrabberHitTest(() => true);
    controller.resolveGizmoPointerDown({ button: 0 } as PointerEvent);
    expect(controller.beginGizmoDrag()).toBe(true);

    pivotGroup.scale.set(2, 1, 1);
    expect(controller.updateGizmoTransform({
      position: pivotGroup.position,
      quaternion: pivotGroup.quaternion,
      scale: pivotGroup.scale,
    })).toBe(true);

    expect(volumes.map((v) => v.instanceTransform.offset)).toEqual([
      [-10, 0, 0], [-10, 0, 0], [30, 5, 0], [30, 5, 0],
    ]);
    expect(volumes.map((v) => v.instanceTransform.scale)).toEqual([
      [2, 1, 1], [2, 1, 1], [2, 1, 1], [2, 1, 1],
    ]);
  });

  it('scales along the object axes when the pivot carries the local orientation', () => {
    volumes[0].instanceTransform.rotation = [0, 0, Math.PI / 2];
    controller.selectFromHit(volumes[0], false);
    controller.toggleGizmo('scale');
    const pivotGroup = new THREE.Group();
    pivotGroup.position.copy(controller.selectionPivot()!);
    pivotGroup.quaternion.copy(controller.selectionOrientation()!);
    controller.attachPivot(pivotGroup);
    controller.registerGizmoGrabberHitTest(() => true);
    controller.resolveGizmoPointerDown({ button: 0 } as PointerEvent);
    expect(controller.beginGizmoDrag()).toBe(true);

    pivotGroup.scale.set(2, 1, 1);
    expect(controller.updateGizmoTransform({
      position: pivotGroup.position,
      quaternion: pivotGroup.quaternion,
      scale: pivotGroup.scale,
    })).toBe(true);
    expect(controller.selectedVolumes().map((v) => v.instanceTransform.scale)).toEqual([
      [2, 1, 1], [2, 1, 1],
    ]);
  });

  it('applies panel rotation deltas to every selected instance', () => {
    controller.selectFromHit(volumes[0], false);
    controller.selectFromHit(volumes[2], true);
    expect(controller.rotateSelectionBy([0, 0, Math.PI / 2])).toBe(true);
    for (const volume of volumes) {
      expect(volume.instanceTransform.rotation[2]).toBeCloseTo(Math.PI / 2, 8);
    }
  });

  it('shares instance scale and X/Y rotation while preserving each Z rotation', () => {
    for (const volume of [volumes[0], volumes[1]]) {
      volume.instanceTransform.rotation = [0, 0, 0.3];
    }
    for (const volume of [volumes[2], volumes[3]]) {
      volume.instanceTransform.rotation = [0, 0, -0.4];
    }

    // Select only instance 0. Orca synchronizes the other instance's linear
    // transform, but keeps its independent world-Z rotation.
    controller.selectFromHit(volumes[0], false);
    expect(controller.scaleSelectionBy([2, 2, 2])).toBe(true);
    expect(volumes[0].instanceTransform.scale).toEqual([2, 2, 2]);
    for (const scale of volumes[2].instanceTransform.scale) expect(scale).toBeCloseTo(2, 8);
    expect(volumes[0].instanceTransform.rotation[2]).toBeCloseTo(0.3, 8);
    expect(volumes[2].instanceTransform.rotation[2]).toBeCloseTo(-0.4, 8);

    expect(controller.rotateSelectionBy([0.2, 0, 0])).toBe(true);
    expect(volumes[0].instanceTransform.rotation[0]).toBeCloseTo(0.2, 8);
    expect(volumes[2].instanceTransform.rotation[0]).toBeCloseTo(0.2, 8);
    expect(volumes[0].instanceTransform.rotation[2]).toBeCloseTo(0.3, 8);
    expect(volumes[2].instanceTransform.rotation[2]).toBeCloseTo(-0.4, 8);
  });

  it('does not synchronize other instances for a Z-only rotation', () => {
    for (const volume of [volumes[0], volumes[1]]) volume.instanceTransform.rotation = [0, 0, 0.3];
    for (const volume of [volumes[2], volumes[3]]) volume.instanceTransform.rotation = [0, 0, -0.4];
    controller.selectFromHit(volumes[0], false);

    expect(controller.rotateSelectionBy([0, 0, 0.5])).toBe(true);
    expect(volumes[0].instanceTransform.rotation[2]).toBeCloseTo(0.8, 8);
    expect(volumes[2].instanceTransform.rotation[2]).toBeCloseTo(-0.4, 8);
  });

  it('applies panel scale factors and size edits rigidly about the pivot', () => {
    controller.selectFromHit(volumes[0], false);
    controller.selectFromHit(volumes[2], true);
    expect(controller.scaleSelectionBy([2, 1, 1])).toBe(true);
    expect(volumes.map((v) => v.instanceTransform.scale)).toEqual([
      [2, 1, 1], [2, 1, 1], [2, 1, 1], [2, 1, 1],
    ]);
    // Rigid scaling about the aggregate pivot keeps the selection centered:
    // instance 0's offset orbits from (0,0,0) to (-10,0,0) (X only).
    expect(volumes[0].instanceTransform.offset).toEqual([-10, 0, 0]);
    expect(volumes[2].instanceTransform.offset).toEqual([30, 5, 0]);
    expect(controller.selectionBounds()!.getCenter(new THREE.Vector3()).x).toBeCloseTo(10, 8);

    // Aggregate width after the edit: union [-12,32] = 44 → target 22 halves
    // it and returns the offsets to their starting points.
    expect(controller.scaleSelectionToSize(0, 22)).toBe(true);
    expect(controller.selectionBounds()!.getSize(new THREE.Vector3()).x).toBeCloseTo(22, 8);
    expect(volumes[0].instanceTransform.scale[0]).toBeCloseTo(1, 8);
    expect(volumes[0].instanceTransform.offset).toEqual([0, 0, 0]);
    expect(controller.scaleSelectionToSize(1, 0)).toBe(false);
  });

  it('exposes the settled result of a Measure scale and aborts a no-op', async () => {
    let resolve!: (result: { outcome: 'committed' }) => void;
    const pending = new Promise<{ outcome: 'committed' }>(done => { resolve = done; });
    const port = { begin: vi.fn(() => true), commit: vi.fn(() => pending),
      abort: vi.fn(async () => ({ outcome: 'cancelled' })) };
    controller.setTransformHistoryPort(port);
    controller.selectFromHit(volumes[0], false); controller.toggleGizmo('measure');
    const settled = controller.scaleSelectionByAndWait([2, 2, 2]);
    expect(port.begin).toHaveBeenCalledWith('Scale', 'scale'); expect(port.commit).toHaveBeenCalledOnce();
    expect(volumes[0].instanceTransform.scale).toEqual([2, 2, 2]);
    let completed = false; void settled.then(() => { completed = true; }); await Promise.resolve();
    expect(completed).toBe(false); resolve({ outcome: 'committed' });
    await expect(settled).resolves.toEqual({ outcome: 'committed' });
    await expect(controller.scaleSelectionByAndWait([1, 1, 1])).resolves.toEqual({ outcome: 'cancelled' });
    expect(port.abort).toHaveBeenCalledOnce(); expect(port.commit).toHaveBeenCalledOnce();
  });

  it('returns the failed or unavailable scale transaction without inventing a commit', async () => {
    controller.selectFromHit(volumes[0], false); controller.toggleGizmo('measure');
    await expect(controller.scaleSelectionByAndWait([2, 2, 2])).resolves.toEqual({ outcome: 'unavailable' });
    controller.setTransformHistoryPort({ begin: () => true, commit: async () => ({ outcome: 'stale', error: 'stale target' }), abort: async () => undefined });
    await expect(controller.scaleSelectionByAndWait([2, 2, 2])).resolves.toEqual({ outcome: 'stale', error: 'stale target' });
    controller.setTransformHistoryPort({ begin: () => true, commit: async () => undefined, abort: async () => undefined });
    await expect(controller.scaleSelectionByAndWait([2, 2, 2])).resolves.toEqual({ outcome: 'failed', error: 'Scale transaction did not report its result' });
  });

  it('resets rotation and scale to the load-time transform', () => {
    volumes[0].instanceTransform.rotation = [0, 0, Math.PI / 2];
    volumes[0].instanceTransform.scale = [3, 3, 3];
    controller.selectFromHit(volumes[0], false);
    expect(controller.resetSelectionRotation()).toBe(true);
    expect(volumes[0].instanceTransform.rotation).toEqual([0, 0, 0]);
    expect(controller.resetSelectionScale()).toBe(true);
    expect(volumes[0].instanceTransform.scale).toEqual([1, 1, 1]);
  });

  it('drops a rotated, floating selection to the bed', () => {
    // Tilt the single instance and lift it well off the plate so its world
    // min-Z is clearly non-zero.
    for (const volume of [volumes[0], volumes[1]]) {
      volume.instanceTransform.offset = [10, 10, 30];
      volume.instanceTransform.rotation = [Math.PI / 4, 0, 0];
    }
    controller.selectFromHit(volumes[0], false);
    expect(controller.dropSelectionToBed()).toBe(true);
    // The drop must land the ACTUAL mesh on the plate (min-Z over the real
    // transformed vertices), not the loose local-bbox AABB which under-counts.
    const trueMinZ = geometryMinZ(volumes[0]);
    expect(trueMinZ).toBeCloseTo(0, 8);
  });

  it('drops an arbitrarily-rotated model onto the plate (reported angles)', () => {
    // The exact rotation the user hit: a general (non-axis-aligned) Euler
    // whose rotated local-bbox AABB extends below the true mesh low point.
    const radians = (d: number) => (d * Math.PI) / 180;
    for (const volume of [volumes[0], volumes[1]]) {
      volume.instanceTransform.offset = [10, 10, 40];
      volume.instanceTransform.rotation = [radians(-16), radians(41.8), radians(163.8)];
    }
    controller.selectFromHit(volumes[0], false);
    // Before the drop the true mesh is clearly off the plate.
    expect(geometryMinZ(volumes[0])).toBeGreaterThan(1);
    expect(controller.dropSelectionToBed()).toBe(true);
    // After the drop the ACTUAL vertices touch the plate (min-Z === 0), even
    // though the loose AABB would still extend below zero.
    expect(geometryMinZ(volumes[0])).toBeCloseTo(0, 6);
    expect(geometryMinZ(volumes[1])).toBeCloseTo(0, 6);
  });

  it('scales a rotated selection along the world axis', () => {
    // Rotate 90° about Z — local Y becomes world X. A world-X ×2 must double
    // the world bbox X size (not the local-X/Y swap the naive T·R·S gives).
    for (const volume of [volumes[0], volumes[1]]) {
      volume.instanceTransform.rotation = [0, 0, Math.PI / 2];
    }
    controller.selectFromHit(volumes[0], false);
    const widthXBefore = controller.selectionBounds()!.getSize(new THREE.Vector3()).x;
    expect(controller.scaleSelectionBy([2, 1, 1])).toBe(true);
    const widthXAfter = controller.selectionBounds()!.getSize(new THREE.Vector3()).x;
    expect(widthXAfter).toBeCloseTo(widthXBefore * 2, 8);
  });

  it('snaps the selection bounds to the actual vertices of a rotated model', () => {
    // A slanted shape whose local AABB corners extend beyond the true mesh.
    // The tetrahedron only occupies the [0,1]³ vertices it owns, so after a
    // 45° X rotation the loose local-bbox AABB would reach z = √2 while the
    // real mesh only tops out at ½√2. The selection box must use the real
    // transformed vertices, exactly like OrcaSlicer's World reference system.
    const buffer: ModelObjectBuffer = {
      objectId: 100,
      volumeId: 200,
      instanceId: 300,
      objectIdx: 0,
      volumeIdx: 0,
      instanceIdx: 0,
      positions: new Float32Array([
        0, 0, 0,
        1, 0, 0,
        0, 1, 0,
        0, 0, 1,
      ]),
      vertexCount: 4,
      indices: new Uint32Array([0, 1, 2]),
      indexCount: 3,
      offset: [0, 0, 0],
      instanceTransform: { offset: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], mirror: [1, 1, 1] },
      volumeTransform: { offset: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], mirror: [1, 1, 1] },
    };
    const volume = new GLVolume(buffer, { kind: 'exclusive' });
    volume.instanceTransform.rotation = [Math.PI / 4, 0, 0];
    const c = new SceneInteractionController(() => [volume]);
    c.selectFromHit(volume, false);

    const bounds = c.selectionBounds()!;
    const s = Math.SQRT1_2; // ½√2 ≈ 0.7071
    // World-axis aligned (never rotates with the model) and tight to the real
    // transformed vertices: z tops out at ½√2, not the loose box's √2.
    expect(bounds.min.x).toBeCloseTo(0, 8);
    expect(bounds.min.y).toBeCloseTo(-s, 8);
    expect(bounds.min.z).toBeCloseTo(0, 8);
    expect(bounds.max.x).toBeCloseTo(1, 8);
    expect(bounds.max.y).toBeCloseTo(s, 8);
    expect(bounds.max.z).toBeCloseTo(s, 8);
  });
});

describe('part-scoped (volume) transforms', () => {
  let volumes: GLVolume[];
  let controller: SceneInteractionController;

  beforeEach(() => {
    volumes = [
      makeVolume(0, 0, 0, [0, 0, 0]),
      makeVolume(0, 1, 0, [0, 0, 0]),
      makeVolume(0, 0, 1, [20, 5, 0]),
      makeVolume(0, 1, 1, [20, 5, 0]),
    ];
    controller = new SceneInteractionController(() => volumes);
  });

  it('detects a part-scoped selection from a volume composite', () => {
    expect(controller.selectComposite(0, 1)).toBe(true);
    expect(controller.isVolumeScopedSelection()).toBe(true);
    expect(controller.selectComposite(0)).toBe(true);
    expect(controller.isVolumeScopedSelection()).toBe(false);
    expect(controller.selectComposite(0, undefined, 0)).toBe(true);
    expect(controller.isVolumeScopedSelection()).toBe(false);
  });

  it('Alt+click (part) selects the individual volume composite', () => {
    expect(controller.selectFromHit(volumes[0], false, true)).toBe(true);
    // Orca: a part is anchored to the clicked instance (a single volume), which
    // is a part-scoped selection so a subsequent drag moves only that part.
    expect(controller.selectedVolumes()).toEqual([volumes[0]]);
    expect(controller.isVolumeScopedSelection()).toBe(true);
  });

  it('moves only the selected part, not the whole instance', () => {
    const instanceTransforms = volumes.map((volume) => structuredClone(volume.instanceTransform));
    controller.selectComposite(0, 1);
    controller.moveSelectionBy(new THREE.Vector3(10, 0, 0));
    // The selected part's ModelVolume transform is shared by every instance;
    // the sibling part and all per-instance transforms remain unchanged.
    expect(volumes[1].volumeTransform.offset[0]).toBeCloseTo(10, 6);
    expect(volumes[3].volumeTransform.offset[0]).toBeCloseTo(10, 6);
    expect(volumes[0].volumeTransform.offset[0]).toBeCloseTo(0, 6);
    expect(volumes[2].volumeTransform.offset[0]).toBeCloseTo(0, 6);
    expect(volumes.map((volume) => volume.instanceTransform)).toEqual(instanceTransforms);
  });

  it('scales every instance copy of the selected part', () => {
    const instanceTransforms = volumes.map((volume) => structuredClone(volume.instanceTransform));
    controller.selectComposite(0, 0);
    controller.scaleSelectionBy([2, 1, 1]);
    expect(volumes[0].volumeTransform.scale[0]).toBeCloseTo(2, 6);
    expect(volumes[2].volumeTransform.scale[0]).toBeCloseTo(2, 6);
    expect(volumes[1].volumeTransform.scale[0]).toBeCloseTo(1, 6);
    expect(volumes[3].volumeTransform.scale[0]).toBeCloseTo(1, 6);
    expect(volumes.map((volume) => volume.instanceTransform)).toEqual(instanceTransforms);
  });
});
