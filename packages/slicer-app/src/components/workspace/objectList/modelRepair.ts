import type { PlatformCapabilities, SlicerRuntime } from '@orca/platform-contract';
import type { ReorderStructureResult } from '@slicer/client';
import { loadMeshBooleanPreferences, useMeshBooleanStore } from '@/stores/useMeshBooleanStore';
import { useNotificationStore } from '@/stores/useNotificationStore';
import { usePlateSessionStore } from '@/stores/usePlateSessionStore';
import { historyContextForStructure, runExclusiveProjectOperation, runProjectHistoryMutation } from '../actions/historyMutation';
import type { SceneInteractionController } from '../viewport/SceneInteractionController';
import { prepareObjectListMutation, refreshAfterModelMutation } from './actions';

type RepairTarget = { objectId: number; volumeId?: number };
type RepairResult = ReorderStructureResult | { ok: true; unchanged: true };

export async function fixModel(
  platform: Pick<PlatformCapabilities, 'runtime' | 'preferences'>,
  target: RepairTarget,
  scene?: SceneInteractionController | null,
): Promise<void> {
  const notices = useNotificationStore.getState();
  const token = notices.beginOperation({ title: 'Fix Model', key: 'model-repair', message: 'Preparing repair…',
    severity: 'info', plateId: usePlateSessionStore.getState().snapshot?.currentPlateId ?? '' });
  let releaseScene: (() => void) | undefined;
  let acquired = false;
  try {
    if (scene?.gizmo || platform.runtime.getRuntimeExecutionState().sliceActive)
      throw new Error('Finish the current operation before repairing a model.');
    const prepared = await prepareObjectListMutation();
    if (!prepared.ok) throw new Error(prepared.error ?? 'Finish the current edit before repairing a model.');
    await loadMeshBooleanPreferences(platform.preferences);
    await runExclusiveProjectOperation(admission => platform.runtime.runExclusiveMeshOperation(async owner => {
      const runtime = owner as SlicerRuntime;
      acquired = true;
      useMeshBooleanStore.setState({ busy: true, repairProgress: 'Preparing repair…' });
      releaseScene = scene?.deferNotifications();
      const structure = await runtime.getModelStructure();
      const object = structure.objects.find(item => item.id === target.objectId);
      const volumes = object?.volumes.filter(item => target.volumeId === undefined || item.id === target.volumeId);
      if (!structure.ok || !object || !volumes?.length) throw new Error('The selected model no longer exists.');
      const replacements = new Map<number, number>();
      let context = historyContextForStructure(scene);
      let removedPainting = false;
      const committed = await runProjectHistoryMutation<RepairResult>(runtime, 'Fix Model', async () => {
        for (const part of volumes) {
          useMeshBooleanStore.setState({ repairProgress: part.name || object.name });
          const result = await runtime.prepareModelRepair(object.id, part.id, useMeshBooleanStore.getState().keepPainting);
          if (!result.ok) throw new Error(result.error);
          if (result.outcome === 'failed') throw new Error(part.name + ': ' + result.reason);
          if (result.outcome === 'repaired') {
            replacements.set(part.id, result.volumeId);
            removedPainting ||= result.paintingRemoved;
          }
        }
        if (!replacements.size) return { ok: true, unchanged: true };
        return runtime.applyModelRepairs([...replacements.keys()]);
      }, scene, {
        admission,
        contextReceipt: result => {
          if (!result.ok || 'unchanged' in result) return { structure: 'preserved', activePlateId: context.activePlateId };
          context = { ...context, selection: { ...context.selection,
            partIds: context.selection.partIds.map(id => replacements.get(id) ?? id) } };
          return { structure: { ok: true, objects: result.objects }, selection: context.selection,
            activePlateId: result.plateSession.currentPlateId };
        },
        publish: async result => {
          if (!result.ok || 'unchanged' in result) return;
          await refreshAfterModelMutation(runtime, result.plateSession);
          scene?.restoreHistoryContext(context, { ok: true, objects: result.objects });
        },
      });
      if (!committed.result.ok) throw new Error(committed.result.error);
      const name = target.volumeId === undefined ? object.name : volumes[0].name;
      const message = replacements.size ? 'Repaired ' + name + '.' : name + ' needed no repair.';
      notices.finishOperation(token, { title: 'Fix Model', severity: removedPainting ? 'warning' : 'info',
        message: message + (removedPainting ? ' Painting was removed.' : '') });
    }));
  } catch (error) {
    notices.finishOperation(token, { title: 'Fix Model', message: error instanceof Error ? error.message : String(error), severity: 'error' });
  } finally {
    if (acquired) useMeshBooleanStore.setState({ busy: false, repairProgress: null });
    releaseScene?.();
  }
}
