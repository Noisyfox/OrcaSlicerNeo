import { openRanges, editRanges } from './heightRangeActions';
import { useProjectStore } from '@/stores/useProjectStore';
import { fixModel } from './modelRepair';
import { executeMeshBoolean } from '../viewport/gizmo/meshBoolean/meshBooleanCommand';
import type { HeightRangeRow, FilamentAssignmentTargetRequest, ModelInstanceStructure, ModelObjectStructure, ModelVolumeStructure, VolumeType } from '@slicer/client';
import type { ReactNode } from 'react';
import { FolderPlus } from 'lucide-react';
import { usePlatform } from '@orca/platform-contract';
import {
  ContextMenuContent,
  ContextMenuItem, ContextMenuCheckboxItem, ContextMenuGroup, ContextMenuSeparator,
  ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger,
} from '@/components/ui/context-menu';
import { useObjectListStore } from './useObjectListStore';
import { resolveAssemblyTargets } from './projection';
import {
  addInstanceInList,
  assembleObjectsInList,
  cloneObjectsInList,
  deleteObjectsInList,
  deleteVolumeInList,
  removeInstanceInList,
  separateInstancesInList,
  splitObjectToObjectsInList,
  splitVolumeToPartsInList,
} from './structuralActions';
import { assignFilamentInList, changePartTypeInList, invalidateCutInfoInList, setObjectPrintableInList, setInstancePrintableInList, setObjectsAutoDropInList } from './actions';
import { selectedAutoDropObjects } from './autoDrop';
import { useFilamentSessionStore } from '@/stores/useFilamentSessionStore';
import { ADD_VOLUME_MENUS, addVolumeAnchor, addVolumeInList } from './addVolumeActions';
import type { SceneInteractionController } from '../viewport/SceneInteractionController';
import { PRIMITIVE_TYPES } from '../actions/sceneActions';
import { PRIMITIVE_ICONS } from '../primitiveIcons';
import { FilamentChoiceContent, filamentSlotChoice } from '../FilamentSwatch';

export type ObjectListCtxTarget =
  | { kind: 'list' }
  | { kind: 'connectors'; object: ModelObjectStructure }
  | { kind: 'plate'; plateId: string }
  | { kind: 'ranges'; object: ModelObjectStructure; rows: HeightRangeRow[] }
  | { kind: 'object'; object: ModelObjectStructure }
  | { kind: 'part'; object: ModelObjectStructure; volume: ModelVolumeStructure }
  | { kind: 'instance'; object: ModelObjectStructure; instance: ModelInstanceStructure };

const VOLUME_TYPES: VolumeType[] = [
  'model_part', 'negative_volume', 'parameter_modifier',
  'support_blocker', 'support_enforcer',
];

function MenuItem({ label, testid, onClick, danger, disabled }: {
  label: ReactNode;
  testid: string;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
}) {
  return (
    <ContextMenuItem
      data-testid={testid}
      variant={danger ? 'destructive' : 'default'}
      onClick={onClick}
      disabled={disabled}
    >
      {label}
    </ContextMenuItem>
  );
}

export function ObjectListContextMenu({ target, onClose, onRename, showRename = true, sceneInteraction }: {
  target: ObjectListCtxTarget;
  sceneInteraction?: SceneInteractionController | null;
  onClose: () => void;
  onRename?: (kind: 'object' | 'part', id: number, currentName: string) => void;
  // Some surfaces (e.g. the scene object menu) have no rename editor; the
  // item is dropped entirely rather than shown and disabled.
  showRename?: boolean;
}) {
  const platform = usePlatform();
  const runtime = platform.runtime;
  const filamentSnapshot = useFilamentSessionStore((s) => s.snapshot);
  const projection = useObjectListStore((s) => s.projection);
  const structure = useObjectListStore((s) => s.structure);
  const clipboard = useObjectListStore(s => s.rangeClipboard);
  const generation = useProjectStore(s => s.projectGeneration);
  const act = (p: Promise<{ ok: boolean; error?: string }>) => { void p; onClose(); };

  const assemblyTargets = resolveAssemblyTargets(structure, projection);
  const selectedObjectIds = [...projection.objectIds];
  // Orca offers Assemble through the cross-object multi-selection menu only.
  const canAssemble = assemblyTargets.length >= 2 && !structure.some(object =>
    object.isCut && assemblyTargets.some(target => target.objectId === object.id));
  // Rename targets the row's object/part, which is ambiguous while several
  // full objects are selected (Orca hides the rename item there too).
  const canRename = selectedObjectIds.length < 2;
  const assembleItem = canAssemble ? (
    <MenuItem key="assemble" label="Assemble" testid="objectlist-assemble"
      onClick={() => act(assembleObjectsInList(runtime, assemblyTargets, sceneInteraction ?? null))} />
  ) : null;

  function changeFilamentItems(target: ObjectListCtxTarget): ReactNode[] {
    if (!filamentSnapshot || filamentSnapshot.slots.length <= 1 || target.kind === 'list' || target.kind === 'plate') return [];
    if (target.kind === 'part' && target.volume.type !== 'model_part' && target.volume.type !== 'parameter_modifier') return [];
    const selectedOwners: FilamentAssignmentTargetRequest[] = [
      ...[...projection.objectIds].map((id) => ({ kind: 'object' as const, id })),
      ...[...projection.instanceIds].map((id) => ({ kind: 'instance' as const, id })),
    ];
    const targets = target.kind !== 'part'
      ? selectedOwners.length > 0 ? selectedOwners : [{ kind: 'object' as const, id: target.object.id }]
      : target.kind === 'part'
        ? (projection.volumeIds.has(target.volume.id) ? [...projection.volumeIds] : [target.volume.id])
          .flatMap<FilamentAssignmentTargetRequest>((id) => {
            const volume = useObjectListStore.getState().structure.flatMap((o) => o.volumes).find((v) => v.id === id)
              ?? (id === target.volume.id ? target.volume : undefined);
            return volume?.type === 'parameter_modifier' ? [{ kind: 'parameter-modifier' as const, id }]
              : volume?.type === 'model_part' ? [{ kind: 'model-part' as const, id }] : [];
          })
        : [];
    if (targets.length === 0) return [];
    const slotChoices = filamentSnapshot.slots.map((slot) => ({
      slot: slot.slot, ...filamentSlotChoice(slot),
    }));
    const choices = target.kind === 'part'
      ? [{ slot: 0, label: 'Default', display: null }, ...slotChoices]
      : slotChoices;
    const entries = choices.map(({ slot, label, display }) => (
      <MenuItem
        key={`filament-${slot}`}
        label={<FilamentChoiceContent display={display} label={label} />}
        testid={`objectlist-change-filament-${slot === 0 ? 'default' : slot}`}
        onClick={() => {
          void assignFilamentInList(runtime, targets, slot);
          onClose();
        }}
      />
    ));
    return [<ContextMenuSub key="change-filament">
      <ContextMenuSubTrigger data-testid="objectlist-change-filament">Change Filament</ContextMenuSubTrigger>
      <ContextMenuSubContent><ContextMenuGroup>{entries}</ContextMenuGroup></ContextMenuSubContent>
    </ContextMenuSub>];
  }

  if (target.kind === 'plate') return <ContextMenuContent>
    <MenuItem label="Fix All" testid="objectlist-fix-plate" disabled={!!sceneInteraction?.gizmo || !!runtime.getRuntimeExecutionState?.().sliceActive}
      onClick={() => { onClose(); void fixModel(platform, { kind: 'plate', plateId: target.plateId }, sceneInteraction); }} />
    <MenuItem label="Fix All Plates" testid="objectlist-fix-all-plates" disabled={!!sceneInteraction?.gizmo || !!runtime.getRuntimeExecutionState?.().sliceActive}
      onClick={() => { onClose(); void fixModel(platform, { kind: 'all-plates' }, sceneInteraction); }} />
  </ContextMenuContent>;

  const anchor = target.kind === 'object' || target.kind === 'instance'
    ? addVolumeAnchor(target.object, projection) : null;
  const addItems = anchor !== null && target.kind !== 'list' ? ADD_VOLUME_MENUS.map(({ type, label }) => (
    <ContextMenuSub key={`add-${type}`}>
      <ContextMenuSubTrigger data-testid={`objectlist-add-${type}`}>{label}</ContextMenuSubTrigger>
      <ContextMenuSubContent data-testid={`objectlist-add-${type}-menu`}>
        <ContextMenuGroup>
          <MenuItem label={<><FolderPlus />Load...</>} testid={`objectlist-add-${type}-load`} onClick={() => {
            onClose(); void addVolumeInList(platform, { objectId: target.object.id, instanceId: anchor, volumeType: type }, undefined, sceneInteraction);
          }} />
        </ContextMenuGroup>
        <ContextMenuSeparator />
        <ContextMenuGroup>{PRIMITIVE_TYPES.map((shape) => {
          const Icon = PRIMITIVE_ICONS[shape];
          return <MenuItem key={shape} label={<><Icon />{shape}</>} testid={`objectlist-add-${type}-${shape}`} onClick={() => {
            onClose(); void addVolumeInList(platform, { objectId: target.object.id, instanceId: anchor, volumeType: type }, shape, sceneInteraction);
          }} />;
        })}</ContextMenuGroup>
      </ContextMenuSubContent>
    </ContextMenuSub>
  )) : [];

  const items: ReactNode[] = [];
  if ((target.kind === 'connectors' || (target.kind === 'object' && selectedObjectIds.length <= 1)) && target.object.isCut)
    items.push(<MenuItem key="invalidate-cut" label="Invalidate cut info" testid="objectlist-invalidate-cut"
      onClick={() => act(invalidateCutInfoInList(runtime, target.object.id, sceneInteraction))} />);
  if (target.kind === 'object' || target.kind === 'part' || target.kind === 'instance') {
    const owners = assemblyTargets.map(item => item.objectId);
    const selection = target.kind === 'part'
      ? { kind: 'parts' as const, ids: projection.volumeIds.has(target.volume.id) ? [...projection.volumeIds] : [target.volume.id] }
      : { kind: 'objects' as const, ids: owners.includes(target.object.id) ? owners : [target.object.id] };
    items.push(<MenuItem key="fix-model" label="Fix Model" testid="objectlist-fix-model"
      disabled={!!sceneInteraction?.gizmo || !!runtime.getRuntimeExecutionState?.().sliceActive}
      onClick={() => { onClose(); void fixModel(platform, selection, sceneInteraction); }} />);
  }
  if (target.kind === 'list') {
    if (assembleItem) items.push(assembleItem);
  } else if (target.kind === 'ranges') {
    items.push(
      <MenuItem key="copy" label="Copy ranges" testid="objectlist-copy-ranges" onClick={() => {
        useObjectListStore.getState().copyRanges(generation, target.rows); onClose();
      }} />,
      <MenuItem key="delete" label="Delete ranges" testid="objectlist-delete-ranges" danger
        onClick={() => act(editRanges(runtime, { operation: 'remove', objectId: target.object.id, targets: target.rows }, sceneInteraction))} />,
    );
  } else if (target.kind === 'object') {
    const o = target.object;
    // The object menu is selection-based: Delete/Clone/printable act on the
    // whole selection — the object menu is only shown for an object that is
    // part of the selection (either the right-click just selected it, or it
    // was already selected). Fall back to the row's object alone when the
    // selection is highlighted at instance level and holds no full object
    // (projection.objectIds empty, e.g. selected via the Instances group).
    const targetObjectIds = selectedObjectIds.includes(o.id) ? selectedObjectIds : [o.id];
    if (assembleItem) items.push(assembleItem);
    if (showRename && canRename) {
      items.push(
        <MenuItem key="rename" label="Rename" testid="objectlist-rename"
          onClick={() => {
            onRename?.('object', o.id, o.name);
            onClose();
          }} />,
      );
    }
    items.push(
      <MenuItem key="clone" label="Clone" testid="objectlist-clone"
        onClick={() => act(cloneObjectsInList(runtime, targetObjectIds, sceneInteraction ?? null))} />,
    );
    if (targetObjectIds.length === 1 && (o.volumes.length > 1 || o.volumes.some(volume => volume.isSplittable))) {
      items.push(<MenuItem key="mesh-boolean" label="Mesh boolean" testid="objectlist-mesh-boolean"
        disabled={!!runtime.getRuntimeExecutionState?.().sliceActive}
        onClick={() => { onClose(); void executeMeshBoolean(platform,
          { entry: 'object', objectId: o.id, keepPainting: false }, sceneInteraction ?? null); }} />);
    }
    // Orca shows Split to objects only when the object is splittable (multiple
    // volumes, or a volume with disconnected shells).
    if (o.volumes.length > 1 || o.volumes.some((vol) => vol.isSplittable)) {
      items.push(
        <MenuItem key="split" label="Split to objects" testid="objectlist-split-objects"
          onClick={() => act(splitObjectToObjectsInList(runtime, o.id, sceneInteraction ?? null))} />,
      );
    }
    items.push(
      <MenuItem key="add-instance" label="Add instance" testid="objectlist-add-instance"
        onClick={() => act(addInstanceInList(runtime, o.id, sceneInteraction ?? null))} />,
      // Remove the last instance; an object must keep at least one instance.
      <MenuItem key="remove-instance" label="Remove instance" testid="objectlist-remove-instance"
        disabled={o.instanceCount <= 1}
        onClick={() => {
          const last = o.instances[o.instances.length - 1];
          if (last) void act(removeInstanceInList(runtime, o.id, last.id, sceneInteraction ?? null));
        }} />,
      <MenuItem key="delete" label="Delete" testid="objectlist-delete" danger
        onClick={() => act(deleteObjectsInList(runtime, targetObjectIds, sceneInteraction ?? null))} />,
    );
    if (addItems.length > 0) items.push(<ContextMenuSeparator key="before-add" />, ...addItems);
    if (addItems.length > 0) items.push(<ContextMenuSeparator key="after-add" />);
    items.push(...changeFilamentItems(target));
    // Printable applies to the whole selection.
    items.push(
      <MenuItem key="printable" label={o.printable ? 'Mark unprintable' : 'Mark printable'} testid="objectlist-printable"
        onClick={() => act(setObjectPrintableInList(runtime, targetObjectIds, !o.printable))} />,
    );
  } else if (target.kind === 'part') {
    const { volume: v } = target;
    items.push(...changeFilamentItems(target));
    if (showRename && canRename) {
      items.push(
        <MenuItem key="rename" label="Rename" testid="objectlist-rename"
          onClick={() => {
            onRename?.('part', v.id, v.name);
            onClose();
          }} />,
      );
    }
    // Orca shows Split to parts only for a volume with disconnected shells.
    if (v.isSplittable) {
      items.push(
        <MenuItem key="split" label="Split to parts" testid="objectlist-split-parts"
          onClick={() => act(splitVolumeToPartsInList(runtime, v.id, sceneInteraction ?? null))} />,
      );
    }
    items.push(
      <MenuItem key="delete" label="Delete part" testid="objectlist-delete" danger
        onClick={() => act(deleteVolumeInList(runtime, v.id, sceneInteraction ?? null))} />,
      ...VOLUME_TYPES.filter((t) => t !== v.type).map((t) => (
        <MenuItem key={`type-${t}`} label={`Change type to ${t}`} testid={`objectlist-type-${t}`}
          onClick={() => act(changePartTypeInList(runtime, v.id, t))} />
      )),
    );
  } else if (target.kind === 'instance') {
    if (assembleItem) items.push(assembleItem);
    const inst = target.instance;
    const selectedInstanceIds = [...projection.instanceIds];
    // "Set as an individual object" is selection-based like the other items: it
    // promotes the clicked object's selected instances (instances of other
    // objects in a cross-object selection are left alone).
    const objectInstanceIds = selectedInstanceIds.filter((id) =>
      target.object.instances.some((i) => i.id === id));
    // OrcaSlicer calls this "Set as an individual object": it promotes the
    // selected instance(s) into their own top-level object(s). Only
    // meaningful (and only possible — the Instances group is hidden for
    // single-instance objects) when the object has more than one instance.
    if (target.object.instanceCount > 1) {
      items.push(
        <MenuItem key="individual" label="Set as an individual object" testid="objectlist-separate"
          onClick={() => act(separateInstancesInList(runtime, target.object.id,
            objectInstanceIds.length > 0 ? objectInstanceIds : [inst.id], sceneInteraction ?? null))} />,
      );
    }
    // Same selection rule as the object row: toggle all selected instances
    // when the clicked instance is part of the selection.
    items.push(
      <MenuItem key="printable" label={inst.printable ? 'Mark unprintable' : 'Mark printable'} testid="objectlist-printable"
        onClick={() => act(setInstancePrintableInList(runtime,
          selectedInstanceIds.includes(inst.id) ? selectedInstanceIds : [inst.id], !inst.printable))} />,
    );
  }

  if (target.kind === 'object' || target.kind === 'instance') {
    if (selectedObjectIds.length <= 1 && (target.kind === 'object' || projection.instanceIds.size <= 1)) {
      const instanceId = target.kind === 'instance' ? target.instance.id : undefined;
      items.push(<MenuItem key="ranges" label="Height Range Modifier" testid="objectlist-height-ranges"
        onClick={() => { onClose(); void openRanges(runtime, target.object.id, instanceId, sceneInteraction); }} />);
      if (clipboard?.generation === generation)
        items.push(<MenuItem key="paste-ranges" label="Paste height ranges" testid="objectlist-paste-ranges"
          onClick={() => { onClose(); void editRanges(runtime, { objectId: target.object.id, operation: 'paste', rows: clipboard.rows }, sceneInteraction, instanceId); }} />);
    }
    const selected = selectedAutoDropObjects(structure, projection);
    const objects = selected.some((object) => object.id === target.object.id) ? selected : [target.object];
    const enabled = objects.every((object) => object.autoDrop);
    items.push(<ContextMenuCheckboxItem key="auto-drop" data-testid="objectlist-auto-drop"
      checked={enabled} onCheckedChange={() => act(setObjectsAutoDropInList(runtime,
        objects.map((object) => object.id), !enabled, sceneInteraction))}>
      Auto Drop
    </ContextMenuCheckboxItem>);
  }

  // Nothing to offer (e.g. empty-space right-click without a multi-object
  // selection) — do not pop up an empty menu.
  if (items.length === 0) return null;

  return (
    <ContextMenuContent data-testid="objectlist-ctx-menu" className="min-w-40">
      <ContextMenuGroup>{items}</ContextMenuGroup>
    </ContextMenuContent>
  );
}
