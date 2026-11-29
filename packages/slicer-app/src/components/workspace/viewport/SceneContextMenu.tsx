// Right-click context menu for the 3D scene. A right-drag still pans the
// camera (OrbitControls RIGHT=PAN), so a menu opens only when the right
// button is pressed and released without meaningful movement (a click).
// A click that starts on a model body opens the object context menu (the
// same menu as the object list's object rows, minus Rename — the viewport
// has no inline editor for it) and selects the clicked instance — the same
// granularity as a plain left-click (selection mode "instance"), so on a
// multi-instance object only the clicked instance is selected. The selection
// is left untouched when the clicked volume is already selected (a plain
// left-click on an existing selection member keeps the group).
// Any other click opens the empty-scene menu. The native host/browser
// context menu is suppressed for the whole canvas.
import {
  useCallback,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import type { RootState } from '@react-three/fiber';
import {
  Boxes, FolderPlus, Shapes, Trash2,
} from 'lucide-react';
import * as THREE from 'three';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { usePlatform } from '@orca/platform-contract';
import { useSlicerStore } from '@/stores/useSlicerStore';
import { isSerialSliceBusy } from '@/runtimeExecution';
import { useSettingsStore } from '@/stores/useSettingsStore';
import {
  addHandyModel, addModel, addPrimitive, clearScene, HANDY_MODELS,
  PRIMITIVE_TYPES, type HandyModel, type PrimitiveType,
} from '../actions/sceneActions';
import { ObjectListContextMenu, type ObjectListCtxTarget } from '../objectList/ObjectListContextMenu';
import { useObjectListStore } from '../objectList/useObjectListStore';
import { pickTopmostModelVolume, topmostPrimeTowerHit } from './viewportPicking';
import type { SceneInteractionController } from './SceneInteractionController';
import { PRIMITIVE_ICONS } from '../primitiveIcons';

const RIGHT_DRAG_THRESHOLD_PX = 4;

export function SceneContextMenu({ sceneInteraction, sceneStateRef, onModelAdded, children }: {
  sceneInteraction: SceneInteractionController | null;
  sceneStateRef: React.RefObject<RootState | null>;
  onModelAdded?: () => void;
  children: ReactNode;
}) {
  const platform = usePlatform();
  const slicerStatus = useSlicerStore((s) => s.status);
  const busy = isSerialSliceBusy(platform.runtime, slicerStatus);
  const modelLoaded = useSettingsStore((s) => s.modelLoaded);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuObject, setMenuObject] = useState<ObjectListCtxTarget | null>(null);
  const rightGestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    dragged: boolean;
    released: boolean;
    cutHandled?: boolean;
    contextMenu: MouseEvent | null;
  } | null>(null);

  const closeMenu = useCallback(() => {
    setMenuOpen(false);
  }, []);

  // The ContextMenuTrigger owns right-click anchoring. An early contextmenu
  // event is deferred until release so it cannot interrupt camera panning.
  // Resolve the hit at the click point to preserve object selection behavior.
  const handleContextMenu = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    const state = sceneStateRef.current;
    const rect = state?.gl.domElement.getBoundingClientRect();
    if (state && rect && pointHitsPrimeTower(state, {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    })) {
      // The tower is a scene-only selection target; it has no context-menu
      // surface. Keep the browser/native menu suppressed without opening the
      // empty-scene menu behind it.
      setMenuObject(null);
      setMenuOpen(false);
      return;
    }
    const hitVolume = state && rect ? pickTopmostModelVolume(state, {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    }) : null;
    if (hitVolume) {
      // Resolve the hit GLVolume's object from the structure (objectIdx is the
      // positional index). As in Orca's Plater, full instances use the object
      // menu and a preserved partial selection uses its part menu.
      const obj = useObjectListStore.getState().structure.find(
        (o) => o.index === hitVolume.buffer.objectIdx,
      );
      if (obj) {
        // Right-click selects the clicked instance only (same granularity as
        // a plain left-click) — unless the clicked volume is already
        // selected, in which case the selection is left untouched (a plain
        // left-click on an existing selection member keeps the group, so a
        // right-click never collapses a multi-selection). For a single
        // instance this equals the whole object.
        const hit = hitVolume;
        const clickedSelected = sceneInteraction?.selectedVolumes().some((v) =>
          v.buffer.objectIdx === hit.buffer.objectIdx
          && v.buffer.volumeIdx === hit.buffer.volumeIdx
          && v.buffer.instanceIdx === hit.buffer.instanceIdx,
        );
        if (sceneInteraction && !clickedSelected) {
          sceneInteraction.selectComposite(hit.buffer.objectIdx, undefined, hit.buffer.instanceIdx, false);
        }
        const projection = useObjectListStore.getState().projection;
        const volume = obj.volumes.find((v) => v.index === hit.buffer.volumeIdx);
        setMenuObject(projection.volumeIds.size > 0 && volume
          ? { kind: 'part', object: obj, volume }
          : { kind: 'object', object: obj });
      } else {
        setMenuObject(null);
      }
    } else {
      setMenuObject(null);
    }
    setMenuOpen(true);
  }, [sceneInteraction, sceneStateRef]);

  const handlePointerDownCapture = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    rightGestureRef.current = null;
    if (event.button !== 2) return;
    rightGestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dragged: false,
      released: false,
      contextMenu: null,
    };
  }, []);

  const handlePointerMoveCapture = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = rightGestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId || gesture.dragged || gesture.released) return;
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    if (dx * dx + dy * dy > RIGHT_DRAG_THRESHOLD_PX * RIGHT_DRAG_THRESHOLD_PX) {
      gesture.dragged = true;
    }
  }, []);

  const handleContextMenuCapture = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const gesture = rightGestureRef.current;
    if (gesture && (!gesture.released || gesture.dragged || gesture.cutHandled)) {
      // Some hosts send contextmenu on press, others after release. Keep the
      // gesture alive and suppress both the native menu and Base UI opening.
      event.preventDefault();
      event.stopPropagation();
      if (!gesture.released) gesture.contextMenu = event.nativeEvent;
      return;
    }
    rightGestureRef.current = null;
  }, []);

  const handlePointerUpCapture = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = rightGestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId || event.button !== 2) return;
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    gesture.dragged ||= dx * dx + dy * dy > RIGHT_DRAG_THRESHOLD_PX * RIGHT_DRAG_THRESHOLD_PX;
    gesture.released = true;
    const cut = sceneInteraction?.cut;
    const state = sceneStateRef.current;
    if (!gesture.dragged && cut?.editor && cut.connectorAt && !event.shiftKey) {
      const hit = cut.connectorAt(event.clientX, event.clientY);
      if (hit !== null) {
        gesture.cutHandled = true; gesture.contextMenu = null;
        cut.removeConnectors(false, hit);
        return;
      }
    }
    if (!gesture.dragged && sceneInteraction?.gizmo === 'cut' && cut?.target && cut.pickPiece &&
        !cut.editor && !cut.draft?.groove && !cut.draft?.asParts && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && state) {
      const rect = state.gl.domElement.getBoundingClientRect();
      const volume = pickTopmostModelVolume(state, { x: event.clientX-rect.left, y: event.clientY-rect.top });
      if (volume?.buffer.instanceId === cut.target.instanceId) {
        gesture.cutHandled = true;
        gesture.contextMenu = null;
        cut.pickPiece(state.raycaster.ray.clone());
        return;
      }
    }
    const pending = gesture.contextMenu;
    gesture.contextMenu = null;
    if (!pending || gesture.dragged) return;
    // Replay only a completed click through the trigger, retaining its native
    // anchoring behavior. Finish pointerup propagation before opening the menu.
    queueMicrotask(() => {
      if (rightGestureRef.current !== gesture || gesture.dragged) return;
      const target = pending.target;
      if (!(target instanceof Element) || !target.isConnected) return;
      target.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, composed: true, button: 2,
        clientX: pending.clientX, clientY: pending.clientY,
        screenX: pending.screenX, screenY: pending.screenY,
        ctrlKey: pending.ctrlKey, shiftKey: pending.shiftKey,
        altKey: pending.altKey, metaKey: pending.metaKey,
      }));
    });
  }, [sceneInteraction, sceneStateRef]);

  const handlePointerCancelCapture = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = rightGestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId || gesture.released) return;
    gesture.dragged = true;
    gesture.released = true;
    gesture.contextMenu = null;
  }, []);

  const handleClearScene = useCallback(() => {
    closeMenu();
    void clearScene(platform, sceneInteraction);
  }, [platform, sceneInteraction, closeMenu]);

  const handleAddPrimitive = useCallback((type: PrimitiveType) => {
    closeMenu();
    void addPrimitive(platform, sceneInteraction, type, onModelAdded);
  }, [platform, sceneInteraction, closeMenu, onModelAdded]);

  const handleAddHandyModel = useCallback((model: HandyModel) => {
    closeMenu();
    void addHandyModel(platform, sceneInteraction, model, onModelAdded);
  }, [platform, sceneInteraction, closeMenu, onModelAdded]);

  const handleAddModel = useCallback(() => {
    closeMenu();
    void addModel(platform, sceneInteraction, onModelAdded);
  }, [platform, sceneInteraction, closeMenu, onModelAdded]);

  const handleMenuOpenChange = useCallback((open: boolean) => {
    setMenuOpen(open);
  }, []);

  const handleMenuOpenChangeComplete = useCallback((open: boolean) => {
    if (!open) setMenuObject(null);
  }, []);

  return (
    <ContextMenu
      open={menuOpen}
      onOpenChange={handleMenuOpenChange}
      onOpenChangeComplete={handleMenuOpenChangeComplete}
    >
      <ContextMenuTrigger
        className="absolute inset-0 pointer-events-none"
        onPointerDownCapture={handlePointerDownCapture}
        onPointerMoveCapture={handlePointerMoveCapture}
        onPointerUpCapture={handlePointerUpCapture}
        onPointerCancelCapture={handlePointerCancelCapture}
        onLostPointerCapture={handlePointerCancelCapture}
        onContextMenuCapture={handleContextMenuCapture}
        onContextMenu={handleContextMenu}
      >
      {children}
      </ContextMenuTrigger>
      {menuOpen && menuObject && (
        <ObjectListContextMenu
          sceneInteraction={sceneInteraction}
          target={menuObject}
          onClose={closeMenu}
          showRename={false}
        />
      )}
      {menuOpen && !menuObject && (
        <ContextMenuContent data-testid="ctx-menu" className="min-w-36">
          <ContextMenuItem
            data-testid="btn-clear-scene"
            disabled={busy || !modelLoaded}
            onClick={handleClearScene}
          >
            <Trash2 /> Clear Scene
          </ContextMenuItem>
          <ContextMenuSeparator />
          {/* Add Primitive mirrors OrcaSlicer's generic primitive submenu. */}
          <ContextMenuSub>
            <ContextMenuSubTrigger data-testid="btn-add-primitive" disabled={busy}>
              <Shapes /> Add Primitive
            </ContextMenuSubTrigger>
            <ContextMenuSubContent data-testid="ctx-primitive-menu" className="min-w-36">
              {PRIMITIVE_TYPES.map((type) => {
                const Icon = PRIMITIVE_ICONS[type];
                return (
                  <ContextMenuItem
                    key={type}
                    data-testid={`btn-add-${type.toLowerCase()}`}
                    disabled={busy}
                    onClick={() => handleAddPrimitive(type)}
                  >
                    <Icon /> {type}
                  </ContextMenuItem>
                );
              })}
            </ContextMenuSubContent>
          </ContextMenuSub>
          {/* Bundled benchmark and calibration models from OrcaSlicer. */}
          <ContextMenuSub>
            <ContextMenuSubTrigger data-testid="btn-add-handy-models" disabled={busy}>
              <Boxes /> Add Handy models
            </ContextMenuSubTrigger>
            <ContextMenuSubContent data-testid="ctx-handy-models-menu" className="min-w-48">
              {HANDY_MODELS.map((model) => (
                <ContextMenuItem
                  key={model.label}
                  data-testid={`btn-add-handy-${model.label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
                  disabled={busy}
                  onClick={() => handleAddHandyModel(model)}
                >
                  {model.label}
                </ContextMenuItem>
              ))}
            </ContextMenuSubContent>
          </ContextMenuSub>
          <ContextMenuItem
            data-testid="btn-ctx-add-model"
            disabled={busy}
            onClick={handleAddModel}
          >
            <FolderPlus /> Add Model
          </ContextMenuItem>
        </ContextMenuContent>
      )}
    </ContextMenu>
  );
}

function pointHitsPrimeTower(state: RootState, point: { x: number; y: number }): boolean {
  const rect = state.gl.domElement.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  state.raycaster.setFromCamera(new THREE.Vector2(
    (point.x / rect.width) * 2 - 1,
    -(point.y / rect.height) * 2 + 1,
  ), state.camera);
  return topmostPrimeTowerHit(state.raycaster.intersectObjects(state.scene.children, true));
}
