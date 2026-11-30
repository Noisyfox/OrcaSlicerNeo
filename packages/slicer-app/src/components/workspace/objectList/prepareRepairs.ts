import type { SlicerClient } from '@slicer/client';
import type { RepairGroup } from './repairScope';

export interface RepairProgress {
  readonly completed: number;
  readonly total: number;
  readonly name: string;
}

/** Keep the same object/part result grouping as Orca. Only accepted
 * preparations are published, so Cancel can withdraw the in-flight part. */
export async function prepareRepairs(
  runtime: Pick<SlicerClient, 'prepareModelRepair'>, groups: RepairGroup[], keepPainting: boolean,
  progress: (state: RepairProgress) => void, canceled: () => boolean,
) {
  const replacements = new Map<number, number>();
  const repaired: string[] = [];
  const failed: string[] = [];
  let unchanged = 0, completed = 0, paintingRemoved = false;
  const total = groups.reduce((sum, group) => sum + group.volumes.length, 0);
  for (const group of groups) {
    const repairedParts: string[] = [];
    const errors: string[] = [];
    for (const part of group.volumes) {
      if (canceled()) break;
      progress({ completed, total, name: part.name || group.name });
      const result = await runtime.prepareModelRepair(group.objectId, part.id, keepPainting);
      if (canceled()) break;
      completed++;
      // Orca stops this object on a native exception, keeps completed parts,
      // and continues with the next selected object.
      if (!result.ok) {
        errors.push(result.error);
        break;
      }
      if (result.outcome === 'failed') {
        errors.push(group.volumes.length > 1 ? part.name + ': ' + result.reason : result.reason);
      } else if (result.outcome === 'repaired') {
        replacements.set(part.id, result.volumeId);
        repairedParts.push(part.name || group.name);
        paintingRemoved ||= result.paintingRemoved;
      }
    }
    if (errors.length || canceled()) {
      repaired.push(...repairedParts);
      if (errors.length) failed.push(group.name + ' (' + errors.join(', ') + ')');
    } else if (repairedParts.length) repaired.push(group.name);
    else unchanged++;
    if (canceled()) break;
  }
  const lines: string[] = [];
  if (canceled()) {
    const remaining = total - completed;
    lines.push(`Repair canceled. ${remaining} ${remaining === 1 ? 'part' : 'parts'} left unprocessed.`);
  }
  if (repaired.length) lines.push('Repaired ' + repaired.join(', ') + '.');
  if (failed.length) lines.push('Failed to repair ' + failed.join('\n'));
  if (unchanged) lines.push(unchanged + (unchanged === 1 ? ' target needed no repair.' : ' targets needed no repair.'));
  if (paintingRemoved) lines.push('Painting was removed.');
  return { replacements, message: lines.join('\n'), severity: failed.length ? 'error' as const :
    paintingRemoved || canceled() ? 'warning' as const : 'info' as const };
}
