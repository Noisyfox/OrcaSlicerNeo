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
  await fixModel(platform, { objectId: object.id, volumeId: second.id }, scene);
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
  await fixModel(platform, { objectId: object.id }, scene);
  expect(apply).not.toHaveBeenCalled();
  expect((await runtime.getHistoryStatus()).undoEntries).toEqual(before.undoEntries);
  expect(useNotificationStore.getState().notifications.at(-1)?.message).toContain('needed no repair');
});
