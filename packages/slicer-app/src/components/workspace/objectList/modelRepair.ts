import type { PlatformCapabilities, SlicerRuntime } from '@orca/platform-contract';
import type { ReorderStructureResult } from '@slicer/client';
import { loadMeshBooleanPreferences, useMeshBooleanStore } from '@/stores/useMeshBooleanStore';
import { useNotificationStore } from '@/stores/useNotificationStore';
import { useProjectStore } from '@/stores/useProjectStore';
import { usePlateSessionStore } from '@/stores/usePlateSessionStore';
import { historyContextForStructure, runExclusiveProjectOperation, runProjectHistoryMutation } from '../actions/historyMutation';
import type { SceneInteractionController } from '../viewport/SceneInteractionController';
import { prepareObjectListMutation, refreshAfterModelMutation } from './actions';
import { prepareRepairs } from './prepareRepairs';
import { repairGroups, type RepairScope } from './repairScope';

type RepairResult = ReorderStructureResult | { ok: true; unchanged: true };

let preparingRepair = false;

export async function fixModel(
  platform: Pick<PlatformCapabilities, 'runtime' | 'preferences'>,
  scope: RepairScope,
  scene?: SceneInteractionController | null,
): Promise<void> {
  if (preparingRepair || useMeshBooleanStore.getState().busy) return;
  preparingRepair = true;
  const generation = useProjectStore.getState().projectGeneration;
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
      if (generation !== useProjectStore.getState().projectGeneration)
        throw new Error('The project changed before repair could start.');
      const runtime = owner as SlicerRuntime;
      acquired = true;
      let canceled = false;
      const cancel = () => {
        canceled = true;
        useMeshBooleanStore.setState({ repairProgress: 'Canceling after the current calculation…', cancelRepair: null });
      };
      useMeshBooleanStore.setState({ busy: true, repairProgress: 'Preparing repair…', cancelRepair: cancel });
      releaseScene = scene?.deferNotifications();
      const structure = await runtime.getModelStructure();
      if (!structure.ok) throw new Error(structure.error);
      const plate = scope.kind === 'plate' ? await runtime.getPlateSessionSnapshot() : undefined;
      if (plate && !plate.ok) throw new Error(plate.error);
      const groups = repairGroups(scope, structure.objects, plate);
      if (!groups.length) throw new Error('No models to repair.');
      let context = historyContextForStructure(scene);
      let summary: Awaited<ReturnType<typeof prepareRepairs>>;
      const committed = await runProjectHistoryMutation<RepairResult>(runtime, 'Fix Model', async () => {
        summary = await prepareRepairs(runtime, groups, useMeshBooleanStore.getState().keepPainting,
          ({ completed, total, name }) => useMeshBooleanStore.setState({ repairProgress: (completed + 1) + ' / ' + total + ' · ' + name }),
          () => canceled);
        useMeshBooleanStore.setState({ cancelRepair: null, repairProgress: 'Finishing repair…' });
        if (!summary.replacements.size) return { ok: true, unchanged: true };
        return runtime.applyModelRepairs([...summary.replacements.keys()]);
      }, scene, {
        admission,
        contextReceipt: result => {
          if (!result.ok || 'unchanged' in result) return { structure: 'preserved', activePlateId: context.activePlateId };
          context = { ...context, selection: { ...context.selection,
            partIds: context.selection.partIds.map(id => summary.replacements.get(id) ?? id) } };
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
      notices.finishOperation(token, { title: 'Fix Model', severity: summary!.severity, message: summary!.message });
    }));
  } catch (error) {
    notices.finishOperation(token, { title: 'Fix Model', message: error instanceof Error ? error.message : String(error), severity: 'error' });
  } finally {
    preparingRepair = false;
    if (acquired) useMeshBooleanStore.setState({ busy: false, repairProgress: null, cancelRepair: null });
    releaseScene?.();
  }
}
