import { useEffect, useMemo, useState, type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import type { ModelObjectStructure, PlateSessionSnapshot } from '@slicer/client';
import { usePlatform } from '@orca/platform-contract';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { AlertTriangle, Box, CircleMinus, CirclePlus, Puzzle, RotateCcw } from 'lucide-react';
import { TooltipFor } from '@/components/ui/tooltip';
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu';
import { editRanges } from './heightRangeActions';
import { HeightRangeRows } from './HeightRangeRows';
import { useObjectListStore } from './useObjectListStore';
import { usePlateSessionStore } from '@/stores/usePlateSessionStore';
import { useHistoryRestoreStore } from '@/stores/useHistoryRestoreStore';
import {
  buildSelectableRows,
  objectTreeVolumes,
  objectListValidity,
  projectObjectGroups,
  projectSelection,
  type ObjectListValidity,
  type SelectableRow,
} from './projection';
import { FixModelWarning } from './FixModelWarning';
import { fixModel } from './modelRepair';
import { prepareObjectListMutation, assignFilamentInList, renameObjectInList, renamePartInList, setObjectPrintableInList, setInstancePrintableInList, setObjectsAutoDropInList } from './actions';
import { selectedAutoDropObjects } from './autoDrop';
import { reorderObjectsInList, reorderVolumesInList } from './structuralActions';
import { ObjectListContextMenu, type ObjectListCtxTarget } from './ObjectListContextMenu';
import type { SceneInteractionController } from '../viewport/SceneInteractionController';
import { FilamentAssignmentCell } from './FilamentAssignmentCell';
import { useFilamentSessionStore } from '@/stores/useFilamentSessionStore';
import { assignmentTargetsForSelection } from './filamentAssignment';
import { isKeyEligibleForScope } from '../settings/scopedConfigurationProjection';
import { commitScopedConfigurationMutation, invalidateAfterSharedConfigurationMutation } from '../settings/configurationActions';

type RenamingTarget = { kind: 'object'; id: number } | { kind: 'part'; id: number } | null;

function ObjectValidityBadge({ validity, objectId }: { validity: ObjectListValidity; objectId: number }) {
  const label = validity === 'out-of-bounds' ? 'Out of bounds' : 'Unprintable';
  return (
    <TooltipFor content={label}>
      <span
        data-testid={`object-validity-${objectId}`}
        data-validity={validity}
        className="ml-auto shrink-0 pl-1 text-destructive"
      >
        <AlertTriangle className="size-3" aria-hidden />
        <span className="sr-only">{label}</span>
      </span>
    </TooltipFor>
  );
}

/**
 * The Object List tree (spec §4/§6): objects, their parts, and an Instances
 * group for multi-instance objects, rendered above the SettingsPanel. The
 * viewport SceneInteractionController is the single source of truth for
 * selection; this component is a projection + command surface. Row actions
 * (rename, type, printable, delete, clone, split, assemble, separate) live in a
 * right-click context menu, mirroring the scene context menu.
 */
export function ObjectList({ sceneInteraction }: { sceneInteraction: SceneInteractionController | null }) {
  const platform = usePlatform();
  const modelLoaded = useSettingsStore((s) => s.modelLoaded);
  const modelRevision = useSettingsStore((s) => s.modelRevision);
  const configMetadata = useSettingsStore((s) => s.metadata);
  const nativeScopedConfig = useSettingsStore((s) => s.nativeScopedConfig);
  const structure = useObjectListStore((s) => s.structure);
  const loaded = useObjectListStore((s) => s.loaded);
  const expanded = useObjectListStore((s) => s.expanded);
  const highlightLevel = useObjectListStore((s) => s.highlightLevel);
  const collapsedInstances = useObjectListStore((s) => s.collapsedInstances);
  const projection = useObjectListStore((s) => s.projection);
  // Object List grouping and validity depend on plate membership, not on the
  // navigational currentPlateId. Select the stable arrays independently so a
  // pure plate click does not re-run the O(objects * instances) projection.
  const plateSessionPlates = usePlateSessionStore((s) => s.snapshot?.plates);
  const plateSessionInstances = usePlateSessionStore((s) => s.snapshot?.instances);
  const plateSession = useMemo(() => {
    if (!plateSessionPlates || !plateSessionInstances) return null;
    return { plates: plateSessionPlates, instances: plateSessionInstances } as PlateSessionSnapshot;
  }, [plateSessionPlates, plateSessionInstances]);
  const filamentSnapshot = useFilamentSessionStore((s) => s.snapshot);
  const filamentPending = useFilamentSessionStore((s) => s.pendingKind !== null);
  const setStructure = useObjectListStore((s) => s.setStructure);
  const setLoaded = useObjectListStore((s) => s.setLoaded);
  const setProjection = useObjectListStore((s) => s.setProjection);
  const rangeOwner = useObjectListStore(s => s.heightRangeSelection?.objectId);
  const toggleExpanded = useObjectListStore((s) => s.toggleExpanded);
  const toggleInstancesCollapsed = useObjectListStore((s) => s.toggleInstancesCollapsed);
  const setHighlightLevel = useObjectListStore((s) => s.setHighlightLevel);
  const clearStore = useObjectListStore((s) => s.clear);
  const [renaming, setRenaming] = useState<RenamingTarget>(null);
  const [draftName, setDraftName] = useState('');
  const [ctx, setCtx] = useState<{ target: ObjectListCtxTarget } | null>(null);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [lastSelectedKey, setLastSelectedKey] = useState<string | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [resetPending, setResetPending] = useState(false);
  const restorePhase = useHistoryRestoreStore((s) => s.phase);
  const flatRows = useMemo(() => buildSelectableRows(structure), [structure]);
  const objectGroups = useMemo(
    () => projectObjectGroups(structure, plateSession),
    [structure, plateSession],
  );
  const hasScopedMarker = (scope: 'object' | 'part' | 'plate', id: string | number): boolean => {
    if (!configMetadata) return false;
    const bucket = scope === 'object' ? nativeScopedConfig.objects : scope === 'part' ? nativeScopedConfig.parts : nativeScopedConfig.plates;
    const values = bucket[String(id)];
    if (!values) return false;
    return Object.keys(values).some((key) => isKeyEligibleForScope(key, configMetadata[key] ?? { type: 'unknown' }, scope));
  };

  function resetButton(scope: 'object' | 'part' | 'range', id: number | string, label: string, reset: () => Promise<unknown>) {
    return <TooltipFor content={`Reset all ${scope} overrides`}>
      <Button type="button" variant="ghost" size="icon-xs"
        className="size-4 shrink-0 text-config-override [&>svg]:size-3"
        data-testid={`config-marker-${scope}-${id}`}
        aria-label={`Reset ${label} overrides`}
        disabled={resetPending || restorePhase !== 'idle'}
        onPointerDown={(event) => event.stopPropagation()}
        onContextMenu={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          setResetPending(true);
          void reset().catch(() => {
            // The shared mutation path publishes the runtime error to the UI.
          }).finally(() => setResetPending(false));
        }}><RotateCcw /></Button>
    </TooltipFor>;
  }

  function resetControl(scope: 'object' | 'part', id: number) {
    if (!hasScopedMarker(scope, id)) return null;
    return resetButton(scope, id, `${scope === 'object' ? 'Object' : 'Part'} ${id}`, async () => {
      const prepared = await prepareObjectListMutation();
      if (!prepared.ok) return;
      const mutation = await commitScopedConfigurationMutation(platform, {
        version: 1, operation: 'reset-all', targets: [{ scope, id }],
      });
      if (mutation) invalidateAfterSharedConfigurationMutation(mutation.affectedPlateIds);
    });
  }

  function assignRow(kind: 'object' | 'part', id: number, slot: number) {
    const targets = assignmentTargetsForSelection({ kind, id }, projection, structure);
    if (targets.length === 0) return;
    void assignFilamentInList(platform.runtime, targets, slot);
  }

  useEffect(() => {
    let disposed = false;
    const requestedRevision = modelRevision;
    if (!modelLoaded) {
      clearStore();
      return;
    }
    (async () => {
      const r = await platform.runtime.getModelStructure();
      if (disposed || useSettingsStore.getState().modelRevision !== requestedRevision) return;
      if (r.ok && r.objects) {
        setStructure(r.objects);
        setLoaded(true);
      } else {
        clearStore();
      }
    })();
    return () => { disposed = true; };
  }, [modelRevision, platform.runtime, setStructure, setLoaded, clearStore]);

  useEffect(() => {
    if (!sceneInteraction) return;
    const update = () => {
      if (restorePhase !== 'idle') return;
      const nextProjection = projectSelection(structure, sceneInteraction.selectedVolumes().map((v) => v.buffer), highlightLevel);
      setProjection(nextProjection);
    };
    update();
    return sceneInteraction.selection.subscribe(() => {
      if (restorePhase === 'idle') useObjectListStore.getState().selectRanges(null);
      update();
    });
  }, [restorePhase, sceneInteraction, structure, highlightLevel, setProjection]);

  function openContextMenu(event: ReactMouseEvent, target: ObjectListCtxTarget) {
    event.preventDefault();
    setCtx({ target });
    setContextMenuOpen(true);
  }

  async function commitRename() {
    if (!renaming) return;
    const name = draftName.trim();
    if (name) {
      if (renaming.kind === 'object') await renameObjectInList(platform.runtime, renaming.id, name);
      else await renamePartInList(platform.runtime, renaming.id, name);
    }
    setRenaming(null);
  }

  const startRename = (kind: 'object' | 'part', id: number, currentName: string) => {
    setRenaming({ kind, id });
    setDraftName(currentName);
  };

  /** The volume IDs a row selects, re-anchoring a part row to the selection's
   *  single instance (Orca: a part is never selected across all instances). */
  function rowVolumeIds(row: SelectableRow, anchor: number): string[] {
    if (row.kind === 'part') {
      // `SelectableRow.target` stores renderer indices, while Selection owns
      // stable object/volume/instance IDs. Reconstruct the anchored stable ID
      // instead of comparing an index tuple with GLVolume.id; the latter made
      // a fully selected object's part context menu look like a fresh part
      // selection after a right-click.
      const object = structure.find((candidate) => candidate.index === row.target.objectIdx)
        ?? structure[row.target.objectIdx];
      const volume = object?.volumes[row.target.volumeIdx ?? -1];
      const instance = object?.instances[anchor];
      if (object && volume && instance) return [`${object.id}:${volume.id}:${instance.id}`];
    }
    return row.volumeIds;
  }

  /** A multi-select range is valid (type-homogeneous, like Orca) only when all
   *  rows share the same kind, and part rows all belong to one object (so they
   *  stay within one instance's parts — MultipleVolume). Anything else is Orca's
   *  `Mixed` and must be refused. */
  function isHomogeneousRange(rows: SelectableRow[]): boolean {
    const kinds = new Set(rows.map((r) => r.kind));
    if (kinds.size !== 1) return false;
    if (rows[0].kind === 'part')
      return new Set(rows.map((r) => r.target.objectIdx)).size === 1;
    return true;
  }

  /** Ctrl toggle of a row is allowed only if it keeps the selection homogeneous —
   *  guarded by the controller (shared with the viewport). */
  function canToggleRow(row: SelectableRow, anchor: number): boolean {
    if (!sceneInteraction) return true;
    return sceneInteraction.canToggleVolumeIds(rowVolumeIds(row, anchor));
  }

  /** Shift+Ctrl union of `rows` is allowed only if the range is homogeneous and
   *  adding it keeps the selection homogeneous. */
  function canUnionRows(rows: SelectableRow[], anchor: number): boolean {
    if (!sceneInteraction) return false;
    if (!isHomogeneousRange(rows)) return false;
    return sceneInteraction.canAddVolumeIds(rows.flatMap((r) => rowVolumeIds(r, anchor)));
  }

  /** Row click with multi-select: Ctrl/Cmd toggles the row; Shift selects a
   *  contiguous range from the previous (non-shift) selection to this row. */
  function handleRowClick(row: SelectableRow, ctrl: boolean, shift: boolean) {
    useObjectListStore.getState().selectRanges(null);
    if (sceneInteraction?.gizmo === 'mesh-boolean' && row.kind === 'part') {
      const session = sceneInteraction.meshBoolean;
      const object = structure.find(item => item.index === row.target.objectIdx);
      const part = object?.volumes.find(item => item.index === row.target.volumeIdx);
      const volume = object?.id === session.getSnapshot().target?.objectId && part ? session.volume(part.id) : undefined;
      if (volume && session.assign(volume)) return;
    }
    if (!sceneInteraction) return;
    setHighlightLevel(row.target.objectIdx, row.kind);
    const anchor = sceneInteraction.getSelectionInstanceAnchor(row.target.objectIdx);
    if (shift && lastSelectedKey) {
      const lastIndex = flatRows.findIndex((r) => r.key === lastSelectedKey);
      const rowIndex = flatRows.findIndex((r) => r.key === row.key);
      if (lastIndex >= 0 && rowIndex >= 0) {
        const lo = Math.min(lastIndex, rowIndex);
        const hi = Math.max(lastIndex, rowIndex);
        const range = flatRows.slice(lo, hi + 1);
        if (ctrl ? !canUnionRows(range, anchor) : !isHomogeneousRange(range))
          // Invalid range, or a union that would create an invalid mix — refuse.
          return;
        const ids = range.flatMap((r) => rowVolumeIds(r, anchor));
        sceneInteraction.selectVolumeIds(ids, ctrl);
        // Keep the anchor so a repeated Shift extends from the same start.
        return;
      }
    }
    if (ctrl && !canToggleRow(row, anchor)) {
      // Ctrl+click that would create an invalid mix (Orca Mixed) — refuse.
      return;
    }
    sceneInteraction.selectComposite(
      row.target.objectIdx,
      row.target.volumeIdx,
      row.kind === 'part' ? anchor : row.target.instanceIdx,
      ctrl,
    );
    setLastSelectedKey(row.key);
  }

  /** Clicking the Instances group line selects every instance of the object
   *  (an instance is a full object at that level) and highlights them as the
   *  Instances group rather than collapsing the list. */
  function handleInstancesGroupClick(obj: ModelObjectStructure, ctrl: boolean) {
    if (!sceneInteraction) return;
    setHighlightLevel(obj.index, 'instances');
    sceneInteraction.selectComposite(obj.index, undefined, undefined, ctrl);
    // The group has no single-row anchor; clear the Shift range start.
    setLastSelectedKey(null);
  }

  /** The row's target volumes are already fully selected (the row shows
   *  highlighted)? Mirrors the scene's right-click guard, which keeps the
   *  selection when the clicked volume is already selected. */
  function rowFullySelected(row: SelectableRow, anchor: number): boolean {
    if (!sceneInteraction) return true;
    // An instance contains every part geometrically, but its child part rows
    // are not selected. Right-clicking one must enter the part selection level.
    if (row.kind === 'part') {
      const volume = structure.find((object) => object.index === row.target.objectIdx)
        ?.volumes.find((part) => part.index === row.target.volumeIdx);
      return volume !== undefined && projection.volumeIds.has(volume.id);
    }
    const ids = rowVolumeIds(row, anchor);
    if (ids.length === 0) return true;
    const selected = sceneInteraction.selectedVolumes();
    return ids.every((id) => selected.some((v) => v.id === id));
  }

  /** The context menu follows the selection, not the clicked line. When the
   *  clicked row is already part of the selection, promote the menu to the
   *  selection's most-relative fully-selected level: a fully-selected object
   *  (however it was selected — object row, Instances group, or scene) opens
   *  the object menu from its selected object/instance rows. Part rows use
   *  their own projected selection level, so a parent's selection does not
   *  suppress switching to that part. When the right-click replaced selection with
   *  the row's own target (unselected row) does the menu stay row-scoped. */
  function selectionMenuTarget(row: SelectableRow, anchor: number): ObjectListCtxTarget | null {
    const obj = structure.find((o) => o.index === row.target.objectIdx);
    if (!obj || !sceneInteraction) return null;
    const selectedIds = sceneInteraction.selectedVolumes().map((v) => v.id);
    const objRow = flatRows.find((r) => r.kind === 'object' && r.target.objectIdx === obj.index);
    if (objRow && rowVolumeIds(objRow, 0).every((id) => selectedIds.includes(id)))
      return { kind: 'object', object: obj };
    if (row.kind === 'instance' && row.target.instanceIdx !== undefined) {
      const instance = obj.instances[row.target.instanceIdx];
      if (instance) return { kind: 'instance', object: obj, instance };
    }
    if (projection.instanceIds.size > 0) {
      const instance = obj.instances[anchor];
      if (instance) return { kind: 'instance', object: obj, instance };
    }
    if (row.kind === 'part' && row.target.volumeIdx !== undefined) {
      const volume = obj.volumes[row.target.volumeIdx];
      if (volume) return { kind: 'part', object: obj, volume };
    }
    return null;
  }

  /** Right-click selection, matching the scene (a scene right-click selects the
   *  clicked instance unless the clicked volume is already selected). At row
   *  granularity: select the row's target exactly like a left-click would, but
   *  leave the selection untouched when the row is already fully selected — a
   *  right-click never collapses a multi-selection. The menu opens afterwards
   *  (via `openContextMenu`) so its items see the freshly selected state. */
  function handleRowContextMenu(event: ReactMouseEvent, row: SelectableRow, target: ObjectListCtxTarget) {
    useObjectListStore.getState().selectRanges(null);
    if (sceneInteraction) {
      const anchor = sceneInteraction.getSelectionInstanceAnchor(row.target.objectIdx);
      if (!rowFullySelected(row, anchor)) {
        setHighlightLevel(row.target.objectIdx, row.kind);
        sceneInteraction.selectComposite(
          row.target.objectIdx,
          row.target.volumeIdx,
          row.kind === 'part' ? anchor : row.target.instanceIdx,
          false,
        );
        setLastSelectedKey(row.key);
      } else {
        // The row is already part of the selection — the menu is the
        // selection's, not the clicked line's (a fully-selected object opens
        // the object menu wherever the click lands inside it).
        target = selectionMenuTarget(row, anchor) ?? target;
      }
    }
    openContextMenu(event, target);
  }

  /** Dropping onto the list's empty space (below the last row) moves the dragged
   *  object or part to the END of its list. Row drops are handled (and their
   *  propagation stopped) by the row itself and never reach here. */
  function handleListDropToEnd(event: ReactDragEvent) {
    event.preventDefault();
    let dragged: { kind?: string; objectId?: number; id?: number } | null = null;
    try { dragged = JSON.parse(event.dataTransfer.getData('text/plain')); } catch { /* ignore */ }
    if (dragged?.kind === 'object' && dragged.id !== undefined) {
      void reorderObjectsInList(platform.runtime, dragged.id, structure.length, sceneInteraction);
    } else if (dragged?.kind === 'part' && dragged.objectId !== undefined && dragged.id !== undefined) {
      const obj = structure.find((o) => o.id === dragged.objectId);
      if (obj) void reorderVolumesInList(platform.runtime, dragged.objectId, dragged.id, obj.volumes.length, sceneInteraction);
    }
  }

  const content: ReactNode = !modelLoaded || !loaded ? (
    <div data-testid="object-list" onContextMenu={(e) => openContextMenu(e, { kind: 'list' })} className="pb-2 text-xs text-muted-foreground">
      No objects
    </div>
  ) : (
    <div data-testid="object-list" className="object-list-tree py-2"
      onKeyDown={(event) => {
        if (event.key.toLowerCase() !== 'd' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
        if ((event.target as HTMLElement).closest('input, textarea, select, [contenteditable="true"]')) return;
        const objects = selectedAutoDropObjects(structure, projection);
        if (objects.length === 0) return;
        event.preventDefault();
        void setObjectsAutoDropInList(platform.runtime, objects.map((object) => object.id),
          !objects.every((object) => object.autoDrop), sceneInteraction);
      }}
      onContextMenu={(e) => { if (e.target === e.currentTarget) openContextMenu(e, { kind: 'list' }); }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={handleListDropToEnd}>
      {objectGroups.map((group) => (
        <section
          key={group.key}
          data-testid={`plate-group-${group.kind === 'unprintable' ? 'unprintable' : group.plateId}`}
          className="mb-2 last:mb-0"
        >
          <button
            type="button"
            aria-expanded={!collapsedGroups[group.key]}
            onContextMenu={event => {
              if (group.kind === 'plate' && group.plateId)
                openContextMenu(event, { kind: 'plate', plateId: group.plateId });
            }}
            onClick={() => setCollapsedGroups((current) => ({ ...current, [group.key]: !current[group.key] }))}
            className="mb-1 flex h-5 w-full items-center gap-1 rounded-[2px] bg-panel-header px-1 text-left text-xs font-semibold text-muted-foreground"
            data-testid={`plate-group-label-${group.kind === 'unprintable' ? 'unprintable' : group.plateId}`}
          >
            <span aria-hidden className="w-3 shrink-0 text-center">{collapsedGroups[group.key] ? '▸' : '▾'}</span>
            <span>{group.kind === 'unprintable' ? 'Outside' : group.label}</span>
            {group.kind === 'plate' && group.plateId && hasScopedMarker('plate', group.plateId) && (
              <RotateCcw data-testid={`config-marker-plate-${group.plateId}`} aria-label="Plate has scoped overrides" className="ml-auto size-3 shrink-0 text-config-override" />
            )}
            {group.kind === 'unprintable' ? (
              <span className="sr-only" data-testid="plate-group-validity-unprintable">Unprintable</span>
            ) : group.valid === false && (
              <span data-testid={`plate-group-validity-${group.plateId}`}>Out of bounds</span>
            )}
          </button>
          {!collapsedGroups[group.key] && group.objects.map((obj) => {
        const objectSelected = projection.objectIds.has(obj.id);
        const { parts, connectors } = objectTreeVolumes(obj);
        function selectConnectors() {
          if (!sceneInteraction) return;
          useObjectListStore.getState().selectRanges(null);
          setLastSelectedKey(null);
          setHighlightLevel(obj.index, 'part');
          const instance = obj.instances[sceneInteraction.getSelectionInstanceAnchor(obj.index)];
          if (instance) sceneInteraction.selectVolumeIds(connectors.map(v => `${obj.id}:${v.id}:${instance.id}`));
        }
        const hasExpandable = obj.volumes.length > 1 || obj.instanceCount > 1 || !!obj.heightRanges?.length;
        const isExpanded = hasExpandable && !!expanded[obj.id];
        const renamingObject = renaming?.kind === 'object' && renaming.id === obj.id;
        const validity = objectListValidity(obj, plateSession);
        // A part row's native drag source is its nearest draggable ancestor —
        // the enclosing object row. Renaming a part must therefore freeze the
        // object row too, or the part drag silently reorders the object.
        const renamingPartInObject = renaming?.kind === 'part' && obj.volumes.some((vol) => vol.id === renaming.id);
        return (
          <div
            key={obj.id}
            data-testid={`object-${obj.id}`}
            className="relative"
            draggable={!(renamingObject || renamingPartInObject)}
            onDragStart={(e) => {
              e.dataTransfer.setData('text/plain', JSON.stringify({ kind: 'object', id: obj.id }));
              e.dataTransfer.effectAllowed = 'move';
            }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.stopPropagation();
              e.preventDefault();
              let dragged: { kind: string; id: number } | null = null;
              try { dragged = JSON.parse(e.dataTransfer.getData('text/plain')); } catch { /* ignore */ }
              if (dragged?.kind === 'object' && dragged.id !== obj.id) {
                void reorderObjectsInList(platform.runtime, dragged.id, obj.index, sceneInteraction);
              }
            }}
            onContextMenu={(e) => {
              const target = e.target as Element;
              if (target.closest('[data-cut-connectors], [data-height-range-tree], [data-testid^="part-"], [data-testid^="instances-select-"], [data-testid^="instance-"]')) return;
              const row = flatRows.find((r) => r.key === `obj:${obj.index}`);
              if (row) handleRowContextMenu(e, row, { kind: 'object', object: obj });
            }}
          >
            <div className="relative flex items-center">
            <Button
              variant="ghost"
              size="xs"
              className={`object-list-row w-full justify-start ${obj.volumes.length > 1 ? 'pr-32' : 'pr-24'}`}
              data-state={objectSelected && rangeOwner !== obj.id ? 'selected' : 'idle'}
              onClick={(e) => {
                const row = flatRows.find((r) => r.key === `obj:${obj.index}`);
                if (row) handleRowClick(row, e.ctrlKey || e.metaKey, e.shiftKey);
              }}
            >
              <span
                aria-hidden
                data-testid={hasExpandable ? `object-expand-${obj.id}` : undefined}
                className="mr-1 inline-block w-3 shrink-0 text-center text-xs"
                onClick={hasExpandable ? (e) => { e.stopPropagation(); toggleExpanded(obj.id); } : undefined}
              >
                {hasExpandable ? (isExpanded ? '▾' : '▸') : ''}
              </span>
              {renaming?.kind === 'object' && renaming.id === obj.id ? (
                <input
                  data-testid={`object-name-input-${obj.id}`}
                  value={draftName}
                  autoFocus
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => setDraftName(e.target.value)}
                  onBlur={commitRename}
                  onKeyDown={(e) => { if (e.key === 'Enter') void commitRename(); }}
                  className="w-32 rounded border bg-control-background px-1 text-xs"
                />
              ) : <span className={`min-w-0 truncate ${hasScopedMarker('object', obj.id) ? 'text-config-override' : ''}`}>{obj.name}</span>}
              {validity !== 'valid' && <ObjectValidityBadge validity={validity} objectId={obj.id} />}
            </Button>
            <div className="absolute inset-y-0 right-1 flex items-center gap-2">
              <FixModelWarning parts={obj.volumes} disabled={restorePhase !== 'idle' || !!sceneInteraction?.gizmo}
                onFix={() => void fixModel(platform, { kind: 'objects', ids: [obj.id] }, sceneInteraction)} />
              {obj.volumes.length > 1 && <Box className="size-3.5 text-primary-hover" aria-label="Assembly" />}
              <Checkbox
                className="object-list-printable size-4"
                aria-label={`Object ${obj.id} printable`}
                checked={obj.printable}
                indeterminate={obj.instances.some((instance) => instance.printable) && obj.instances.some((instance) => !instance.printable)}
                disabled={restorePhase !== 'idle'}
                onClick={(event) => event.stopPropagation()}
                onCheckedChange={(checked) => void setObjectPrintableInList(platform.runtime, objectSelected ? [...projection.objectIds] : [obj.id], checked)}
              />
              <FilamentAssignmentCell
                snapshot={filamentSnapshot}
                kind="object"
                id={obj.id}
                pending={filamentPending}
                onAssign={(slot) => assignRow('object', obj.id, slot)}
              />
              <span className="flex w-3 items-center">
                {resetControl('object', obj.id)}
              </span>
            </div>
            </div>
            {isExpanded && (
              <div className="ml-4">
                {parts.map((vol) => (
                  <div
                    key={vol.id}
                    data-testid={`part-${vol.id}`}
                    className="relative flex items-center"
                    draggable={!(renaming?.kind === 'part' && renaming.id === vol.id)}
                    onDragStart={(e) => {
                      e.stopPropagation();
                      e.dataTransfer.setData('text/plain', JSON.stringify({ kind: 'part', objectId: obj.id, id: vol.id }));
                      e.dataTransfer.effectAllowed = 'move';
                    }}
                    onDragOver={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                    }}
                    onDrop={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                      let dragged: { kind: string; objectId: number; id: number } | null = null;
                      try { dragged = JSON.parse(e.dataTransfer.getData('text/plain')); } catch { /* ignore */ }
                      if (dragged?.kind === 'part' && dragged.objectId === obj.id && dragged.id !== vol.id) {
                        void reorderVolumesInList(platform.runtime, obj.id, dragged.id, vol.index, sceneInteraction);
                      }
                    }}
                    onContextMenu={(e) => {
                      const row = flatRows.find((r) => r.key === `vol:${obj.index}:${vol.index}`);
                      if (row) handleRowContextMenu(e, row, { kind: 'part', object: obj, volume: vol });
                    }}
                  >
                    <Button
                      variant="ghost"
                      size="xs"
                      className="object-list-row min-w-0 flex-1 justify-start pl-1 pr-24"
                      data-state={rangeOwner !== obj.id && projection.volumeIds.has(vol.id) ? 'selected' : 'idle'}
                      onClick={(e) => {
                        const row = flatRows.find((r) => r.key === `vol:${obj.index}:${vol.index}`);
                        if (row) handleRowClick(row, e.ctrlKey || e.metaKey, e.shiftKey);
                      }}
                    >
                      <span className="relative mr-1 size-4 shrink-0" aria-label={vol.type}>
                        <Box className="size-3.5 text-muted-foreground" />
                        {vol.type === 'model_part' ? <CirclePlus className="absolute bottom-0 left-0 size-2.5 text-lime-500" /> : vol.type === 'negative_volume' ? <CircleMinus className="absolute bottom-0 left-0 size-2.5 text-destructive" /> : null}
                      </span>
                      {renaming?.kind === 'part' && renaming.id === vol.id ? (
                        <input
                          data-testid={`part-name-input-${vol.id}`}
                          value={draftName}
                          autoFocus
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => setDraftName(e.target.value)}
                          onBlur={commitRename}
                          onKeyDown={(e) => { if (e.key === 'Enter') void commitRename(); }}
                          className="w-28 rounded border bg-control-background px-1 text-xs"
                        />
                      ) : <span className="min-w-0 truncate">{vol.name}</span>}
                    </Button>
                    <div className="absolute inset-y-0 right-1 flex items-center gap-2">
                    <FixModelWarning parts={[vol]} disabled={restorePhase !== 'idle' || !!sceneInteraction?.gizmo}
                      onFix={() => void fixModel(platform, { kind: 'parts', ids: [vol.id] }, sceneInteraction)} />
                    <FilamentAssignmentCell
                      snapshot={filamentSnapshot}
                      kind="part"
                      id={vol.id}
                      assignable={vol.type === 'model_part' || vol.type === 'parameter_modifier'}
                      allowDefault={vol.type === 'parameter_modifier'}
                      pending={filamentPending}
                      onAssign={(slot) => assignRow('part', vol.id, slot)}
                    />
                    <span className="flex w-3 items-center">
                      {resetControl('part', vol.id)}
                    </span>
                    </div>
                  </div>
                ))}
                {connectors.length > 0 && <Button variant="ghost" size="xs"
                  className="object-list-row w-full justify-start pl-1" data-testid={`cut-connectors-${obj.id}`}
                  data-state={rangeOwner !== obj.id && connectors.some(v => projection.volumeIds.has(v.id)) ? 'selected' : 'idle'}
                  data-cut-connectors
                  onClick={selectConnectors}
                  onContextMenu={event => {
                    selectConnectors();
                    openContextMenu(event, { kind: 'connectors', object: obj });
                  }}>
                  <Puzzle className="size-3.5 text-muted-foreground" />Cut connectors
                </Button>}
                {!!obj.heightRanges?.length && <HeightRangeRows object={obj} scene={sceneInteraction}
                  instanceId={obj.instances.find(instance => projection.instanceIds.has(instance.id))?.id}
                  renderReset={(row, keys, label) => resetButton('range', `${obj.id}-${row.min}-${row.max}`, label,
                    () => editRanges(platform.runtime, { operation: 'reset', objectId: obj.id, targets: [row], keys }, sceneInteraction))}
                  onMenu={(event, rows) => openContextMenu(event, { kind: 'ranges', object: obj, rows })} />}
                {obj.instanceCount > 1 && (
                  <div data-testid={`instances-${obj.id}`} className="pl-2">
                    <Button
                      size="xs"
                      variant="ghost"
                      data-testid={`instances-select-${obj.id}`}
                      onContextMenu={(e) => {
                        // Select all instances like the group's click does
                        // (guarded like the rows: never collapse a selection
                        // that already holds them), then open the selection's
                        // menu — with the whole object selected that is the
                        // object menu, as for one of its instance rows.
                        if (!sceneInteraction) return;
                        const objRow = flatRows.find((r) => r.key === `obj:${obj.index}`);
                        if (objRow && !rowFullySelected(objRow, 0)) {
                          setHighlightLevel(obj.index, 'instances');
                          sceneInteraction.selectComposite(obj.index, undefined, undefined, false);
                          setLastSelectedKey(null);
                        }
                        openContextMenu(e, { kind: 'object', object: obj });
                      }}
                      className="object-list-row w-full justify-start"
                      data-state={rangeOwner !== obj.id && obj.instances.every((inst) => projection.instanceIds.has(inst.id)) ? 'selected' : 'idle'}
                      onClick={(e) => handleInstancesGroupClick(obj, e.ctrlKey || e.metaKey)}
                    >
                      <span
                        aria-hidden
                        data-testid={`instances-toggle-${obj.id}`}
                        className="mr-1 inline-block w-3 shrink-0 text-center text-xs"
                        onClick={(e) => { e.stopPropagation(); toggleInstancesCollapsed(obj.id); }}
                      >
                        {collapsedInstances[obj.id] ? '▸' : '▾'}
                      </span>
                      Instances
                    </Button>
                    {!collapsedInstances[obj.id] && obj.instances.map((inst) => (
                      <div
                        key={inst.id}
                        data-testid={`instance-${inst.id}`}
                        className="relative flex items-center"
                        onContextMenu={(e) => {
                          const row = flatRows.find((r) => r.key === `inst:${obj.index}:${inst.index}`);
                          if (row) handleRowContextMenu(e, row, { kind: 'instance', object: obj, instance: inst });
                        }}
                      >
                        <Button
                          size="xs"
                          variant="ghost"
                          className="object-list-row min-w-0 flex-1 justify-start pl-5 pr-24"
                          data-state={rangeOwner !== obj.id && projection.instanceIds.has(inst.id) ? 'selected' : 'idle'}
                          onClick={(e) => {
                            const row = flatRows.find((r) => r.key === `inst:${obj.index}:${inst.index}`);
                            if (row) handleRowClick(row, e.ctrlKey || e.metaKey, e.shiftKey);
                          }}
                        >
                          {`Instance ${inst.index + 1}`}
                        </Button>
                        <Checkbox
                          className="object-list-printable absolute top-1/2 right-[4.5rem] size-4 -translate-y-1/2"
                          aria-label={`Instance ${inst.id} printable`}
                          checked={inst.printable}
                          disabled={restorePhase !== 'idle'}
                          onClick={(event) => event.stopPropagation()}
                          onCheckedChange={(checked) => void setInstancePrintableInList(platform.runtime, projection.instanceIds.has(inst.id) ? [...projection.instanceIds] : [inst.id], checked)}
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        );
          })}
        </section>
      ))}
    </div>
  );

  return (
    <ContextMenu
      open={contextMenuOpen}
      onOpenChange={setContextMenuOpen}
      onOpenChangeComplete={(open) => { if (!open) setCtx(null); }}
    >
      <ContextMenuTrigger className="contents">
        {content}
      </ContextMenuTrigger>
      {ctx && (
        <ObjectListContextMenu
          sceneInteraction={sceneInteraction}
          target={ctx.target}
          onClose={() => setContextMenuOpen(false)}
          onRename={startRename}
        />
      )}
    </ContextMenu>
  );
}
