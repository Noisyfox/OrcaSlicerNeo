import type { ModelObjectStructure, ModelVolumeStructure, PlateSessionSnapshot } from '@slicer/client';

export type RepairScope =
  | { kind: 'objects' | 'parts'; ids: readonly number[] }
  | { kind: 'plate'; plateId: string }
  | { kind: 'all-plates' };

export interface RepairGroup {
  objectId: number;
  name: string;
  volumes: ModelVolumeStructure[];
}

/** Each shared object on the requested plate is visited once, in model order. */
export function repairGroups(scope: RepairScope, objects: ModelObjectStructure[], plate?: PlateSessionSnapshot): RepairGroup[] {
  if (scope.kind === 'plate') {
    if (!plate || !plate.plates.some(item => item.plateId === scope.plateId))
      throw new Error('The selected plate no longer exists.');
    const owners = new Set(plate.instances.filter(item => item.member && item.plateId === scope.plateId)
      .map(item => item.objectId));
    objects = objects.filter(object => owners.has(object.id));
  }
  if (scope.kind === 'parts' || scope.kind === 'objects') {
    const ids = new Set(scope.ids);
    const selected = scope.kind === 'parts'
      ? objects.flatMap(object => object.volumes.filter(part => ids.has(part.id))
        .map(part => ({ objectId: object.id, name: part.name || object.name, volumes: [part] })))
      : objects.filter(object => ids.has(object.id)).map(objectGroup);
    if (selected.length !== ids.size) throw new Error('The selected model no longer exists.');
    return selected;
  }
  return objects.map(objectGroup);
}

function objectGroup(object: ModelObjectStructure): RepairGroup {
  return { objectId: object.id, name: object.name, volumes: object.volumes };
}
