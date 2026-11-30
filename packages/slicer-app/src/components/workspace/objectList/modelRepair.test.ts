import { afterEach, expect, it, vi } from 'vitest';
import { createClient, createMockModule, MOCK_PROFILE_ACTIVATION } from '@slicer/client';
import { normalizeUserPreferences, type SlicerRuntime } from '@orca/platform-contract';
import { useMeshBooleanStore } from '@/stores/useMeshBooleanStore';
import { useNotificationStore } from '@/stores/useNotificationStore';
import { usePlateSessionStore } from '@/stores/usePlateSessionStore';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { GLVolume, glVolumeCollection } from '../viewport/GLVolume';
import { SceneInteractionController } from '../viewport/SceneInteractionController';
import { fixModel } from './modelRepair';
import { useObjectListStore } from './useObjectListStore';

async function setup(outcome: (id: number) => 'unchanged' | 'failed' | 'repaired') {
  const module = createMockModule({ volumeCount: 2, repairOutcome: outcome });
  const runtime = createClient(async () => module) as SlicerRuntime;
  await runtime.init(MOCK_PROFILE_ACTIVATION);
  await runtime.addModel(new Uint8Array(4), 'stl');
  const { objects } = await runtime.getModelStructure();
  useObjectListStore.getState().setStructure(objects);
  useSettingsStore.setState({ modelLoaded: true, modelRevision: 0 });
  const meshes = await runtime.getModelMesh();
  glVolumeCollection.replace(meshes.objects.map(buffer => new GLVolume(buffer, { kind: 'exclusive' })), 0);
  const scene = new SceneInteractionController(() => glVolumeCollection.volumes);
  const plate = await runtime.getPlateSessionSnapshot();
  if (!plate.ok) throw new Error(plate.error);
  usePlateSessionStore.getState().setSnapshot(plate);
  const platform = { runtime, preferences: { load: async () => normalizeUserPreferences({ version: 1 }), save: vi.fn() } };
  return { object: objects[0], platform, scene, runtime };
}
afterEach(() => {
  glVolumeCollection.clear();
  useNotificationStore.getState().reset();
});

it('reselects the repaired part and preserves its sibling', async () => {
  const { object, platform, scene, runtime } = await setup(() => 'repaired');
  const [first, second] = object.volumes;
  scene.selectVolumeIds([glVolumeCollection.volumes[1].id]);
  await fixModel(platform, { kind: 'parts', ids: [second.id] }, scene);
  const [unchanged, repaired] = (await runtime.getModelStructure()).objects[0].volumes;
  expect(unchanged.id).toBe(first.id);
  expect(repaired.id).not.toBe(second.id);
  expect(scene.selectedVolumes().map(item => item.buffer.volumeId)).toEqual([repaired.id]);
  expect(useMeshBooleanStore.getState().busy).toBe(false);
  expect((await runtime.getHistoryStatus()).undoEntries[0]?.label).toBe('Fix Model');
});

it('reports a healthy object without adding history or refreshing geometry', async () => {
  const { object, platform, scene, runtime } = await setup(() => 'unchanged');
  const before = await runtime.getHistoryStatus();
  const apply = vi.spyOn(runtime, 'applyModelRepairs');
  await fixModel(platform, { kind: 'objects', ids: [object.id] }, scene);
  expect(apply).not.toHaveBeenCalled();
  expect((await runtime.getHistoryStatus()).undoEntries).toEqual(before.undoEntries);
  expect(useNotificationStore.getState().notifications.at(-1)?.message).toContain('needed no repair');
});

it('continues past a failed part, publishes the other and undoes the batch together', async () => {
  let attempts = 0;
  const { object, platform, runtime, scene } = await setup(() => ++attempts === 1 ? 'failed' : 'repaired');
  const before = await runtime.getHistoryStatus();
  await fixModel(platform, { kind: 'parts', ids: object.volumes.map(part => part.id) }, scene);
  const after = (await runtime.getModelStructure()).objects[0];
  expect(attempts).toBe(2);
  expect(after.volumes[0].id).toBe(object.volumes[0].id);
  expect(after.volumes[1].id).not.toBe(object.volumes[1].id);
  expect((await runtime.getHistoryStatus()).undoEntries.length).toBe(before.undoEntries.length + 1);
  expect(useNotificationStore.getState().notifications.at(-1)).toMatchObject({ severity: 'error',
    message: expect.stringContaining('No solid could be built') });
  await runtime.undoHistory();
  expect((await runtime.getModelStructure()).objects[0]).toEqual(object);
});

it('skips the rest of an object after a native exception and repairs the next object', async () => {
  const { object, platform, runtime, scene } = await setup(() => 'repaired');
  await runtime.addModel(new Uint8Array(4), 'stl');
  const next = (await runtime.getModelStructure()).objects[1];
  const prepare = vi.spyOn(runtime, 'prepareModelRepair')
    .mockResolvedValueOnce({ ok: false, error: 'Native repair error' });
  await fixModel(platform, { kind: 'objects', ids: [object.id, next.id] }, scene);
  expect(prepare.mock.calls.map(([, part]) => part)).toEqual([
    object.volumes[0].id, ...next.volumes.map(part => part.id),
  ]);
  const after = (await runtime.getModelStructure()).objects;
  expect(after[0].volumes).toEqual(object.volumes);
  expect(after[1].volumes.map(part => part.id)).not.toEqual(next.volumes.map(part => part.id));
  expect(useNotificationStore.getState().notifications.at(-1)?.message).toContain('Native repair error');
});

it.each([1, 2])('cancel during part %i commits only previously completed parts', async cancelAt => {
  let attempts = 0;
  const { object, platform, runtime, scene } = await setup(() => {
    if (++attempts === cancelAt) useMeshBooleanStore.getState().cancelRepair!();
    return 'repaired';
  });
  const before = await runtime.getHistoryStatus();
  await fixModel(platform, { kind: 'all-plates' }, scene);
  const after = (await runtime.getModelStructure()).objects[0];
  expect(attempts).toBe(cancelAt);
  expect(after.volumes[1].id).toBe(object.volumes[1].id);
  expect(after.volumes[0].id === object.volumes[0].id).toBe(cancelAt === 1);
  expect((await runtime.getHistoryStatus()).undoEntries.length).toBe(before.undoEntries.length + cancelAt - 1);
  expect(useNotificationStore.getState().notifications.at(-1)?.message).toContain('Repair canceled');
});

it('resolves a plate through member instances and only visits a shared object once', async () => {
  const { object, platform, runtime, scene } = await setup(() => 'unchanged');
  await runtime.addInstance(object.id);
  await runtime.addPlate();
  await runtime.addModel(new Uint8Array(4), 'stl');
  const plate = await runtime.getPlateSessionSnapshot();
  if (!plate.ok) throw new Error(plate.error);
  const first = plate.instances.find(instance => instance.objectId === object.id)!.plateId;
  expect(plate.instances.filter(instance => instance.plateId === first && instance.objectId === object.id)).toHaveLength(2);
  const prepare = vi.spyOn(runtime, 'prepareModelRepair');
  await fixModel(platform, { kind: 'plate', plateId: first }, scene);
  expect(prepare.mock.calls.map(([id, part]) => [id, part])).toEqual(object.volumes.map(part => [object.id, part.id]));
  prepare.mockClear();
  const objects = (await runtime.getModelStructure()).objects;
  await fixModel(platform, { kind: 'all-plates' }, scene);
  expect(prepare.mock.calls.map(([id, part]) => [id, part])).toEqual(
    objects.flatMap(item => item.volumes.map(part => [item.id, part.id])));
});
