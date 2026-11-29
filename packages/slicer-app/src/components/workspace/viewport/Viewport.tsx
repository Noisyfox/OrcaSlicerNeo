import { MixedLayerHeightWarning } from './gizmo/layerHeight/MixedLayerHeightWarning';
import { registerLayerHeightScene, useLayerHeight } from './gizmo/layerHeight/state';
import { LayerHeightEditor } from './gizmo/layerHeight/LayerHeightEditor';
import { editRanges } from '../objectList/heightRangeActions';
import { selectedHeightRanges } from '../objectList/useObjectListStore';
import { useObjectListStore } from '../objectList/useObjectListStore';
import { CutPanel } from './gizmo/cut/CutPanel';
import { CutViewport } from './gizmo/cut/CutViewport';
import { MeshBooleanPanel } from './gizmo/meshBoolean/MeshBooleanControls';
import { useSetupWizardStore } from '@/stores/useSetupWizardStore';
// packages/slicer-app/src/components/viewport/Viewport.tsx
import { Component, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import * as THREE from 'three';
import { Canvas, events as createPointerEvents, useFrame, useThree, type RootState } from '@react-three/fiber';
import { OrbitControls, GizmoHelper, GizmoViewport, Stats } from '@react-three/drei';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import { BED_SIZE, getPrintableAreaBounds, normalizePrintableArea, type PrintableAreaBounds } from './BedPlate';
import { Scene } from './Scene';
import { cameraOrbitPivot, installCameraOrbitPivot } from './cameraNavigation';
import { LayerScrubber } from './LayerScrubber';
import { GizmoToolbar } from './GizmoToolbar';
import { ArrangementPanel } from '../arrangement/ArrangementControls';
import { MovePanel } from '../settings/MovePanel';
import { RotatePanel } from '../settings/RotatePanel';
import { ScalePanel } from '../settings/ScalePanel';
import { SceneContextMenu } from './SceneContextMenu';
import type { SceneInteractionController } from './SceneInteractionController';
import type { LoadedObject } from './useModelLoader';
import type { PreviewProjectionStatus, ToolpathGeometry } from './useSliceResult';
import { filterViewportIntersections, pickBuildPlateId, pickTopmostModelVolume, isViewportRaycastingEnabled } from './viewportPicking';
import { BOX_SELECT_ARM_THRESHOLD_PX } from './boxSelectionMath';
import { usePlatform } from '@orca/platform-contract';
import { useSlicerStore } from '@/stores/useSlicerStore';
import { isSerialSliceBusy } from '@/runtimeExecution';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { deleteSelection } from '../actions/deleteSelection';
import { isPrepareTab, isPreviewTab } from '@/components/layout/appTabs';
import { isPreviewInspectionKey, maxMoveOrderForLayer, previewKeyboardStep, previewViewportOwnsKeyboardFocus } from './previewSemantics';
import { GcodeTextWindow } from './GcodeTextWindow';
import { usePlateSessionStore } from '@/stores/usePlateSessionStore';
import type { ModelObjectStructure, PlateSessionSnapshot } from '@slicer/client';
import { deriveCameraClippingPlanes, expandCameraBoundsWithPlate } from './cameraClipping';
import { selectPlateSessionAndClearSelection } from '../plateSessionActions';
import { useArrangementStore } from '@/stores/useArrangementStore';
import type { WipeTowerVolumeCollection } from './WipeTowerVolume';
import { usePaintingController, usePaintingState } from './gizmo/painting/PaintingProvider';
import { useMeasureController, useMeasureState } from './gizmo/measure/MeasureProvider';
import { MeasurePanel } from './gizmo/measure/MeasurePanel';
import { MeasureViewport } from './gizmo/measure/MeasureViewport';
import { MeasureScaleDialog } from './gizmo/measure/MeasureScaleDialog';
import type { MeasureScaleRequest } from './gizmo/measure/measureScale';
import { FuzzyPaintingPanel } from './gizmo/painting/FuzzyPaintingPanel';
import { SeamPaintingPanel } from './gizmo/painting/SeamPaintingPanel';
import { SupportPaintingPanel } from './gizmo/painting/SupportPaintingPanel';
import { MmuPaintingPanel } from './gizmo/painting/MmuPaintingPanel';

declare const __ORCA_E2E__: boolean;

// Launch camera: look at the plate center with the plate at 45° to the screen
// plane and its X axis horizontal. The initial values use the fallback plate;
// CameraFraming applies it when the printable-area bounds change.
const CAMERA_DISTANCE = 450;
const CAMERA_DISTANCE_PER_BED_MM = CAMERA_DISTANCE / BED_SIZE;
const DEFAULT_CAMERA_POSITION: [number, number, number] = [
  BED_SIZE / 2,
  BED_SIZE / 2 - CAMERA_DISTANCE / Math.SQRT2,
  CAMERA_DISTANCE / Math.SQRT2,
];

const viewportEvents: ComponentProps<typeof Canvas>['events'] = (state) => {
  const defaultEvents = createPointerEvents(state);
  return {
    ...defaultEvents,
    filter: (intersections) => filterViewportIntersections(intersections),
  };
};

// WebGL can be unavailable (old GPUs, VMs, headless GL stacks like Mesa
// llvmpipe under xvfb). If context creation fails, three.js throws out of
// the Canvas mount — with no boundary that would unmount the whole React
// root and blank the app. Catch it here so the rest of the app (open,
// slice, export) keeps working; the viewport degrades to a message.
class ViewportErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) {
      return (
        <div className="flex h-full items-center justify-center text-sm text-slate-400">
          3D preview unavailable — WebGL could not be initialized
        </div>
      );
    }
    return this.props.children;
  }
}

export function Viewport({ activeTab, glVolumes, toolpath, projectionStatus = 'needs-slicing', sceneInteraction, wipeTowerVolumes, structure = [], previewFrameRequest, onModelAdded, onSceneFrameRendered, actionControls }: {
  activeTab: 'prepare' | 'preview';
  actionControls?: ReactNode;
  glVolumes: LoadedObject[];
  toolpath: ToolpathGeometry | null;
  projectionStatus?: PreviewProjectionStatus;
  sceneInteraction: SceneInteractionController;
  wipeTowerVolumes?: WipeTowerVolumeCollection;
  structure?: readonly ModelObjectStructure[];
  previewFrameRequest?: { plateId: string; token: number } | null;
  onModelAdded?: () => void;
  onSceneFrameRendered?: (mode: 'prepare' | 'preview') => void;
}) {
  const platform = usePlatform();
  useEffect(() => registerLayerHeightScene(sceneInteraction), [sceneInteraction]);
  const painting = usePaintingController();
  const measure = useMeasureController();
  const measureState = useMeasureState();
  const paintState = usePaintingState();
  const paintingActive = activeTab === 'prepare' && paintState != null && paintState.phase !== 'closed';
  const measureActive = activeTab === 'prepare' && measureState != null && measureState.phase !== 'closed';
  const plateSession = usePlateSessionStore((s) => s.snapshot);
  const printableArea = useSettingsStore((s) => s.printableArea);
  const bedBounds = useMemo(
    () => getPrintableAreaBounds(normalizePrintableArea(printableArea)),
    [printableArea],
  );
  const slicerStatus = useSlicerStore((s) => s.status);
  const slicing = isSerialSliceBusy(platform.runtime, slicerStatus);
  const previewTab = isPreviewTab(activeTab);
  const prepareTab = isPrepareTab(activeTab);
  const previewState = useSlicerStore((s) => s.preview);
  const setPreviewLayerEnd = useSlicerStore((s) => s.setPreviewLayerEnd);
  const setPreviewMoveEnd = useSlicerStore((s) => s.setPreviewMoveEnd);
  const setPreviewSingleLayer = useSlicerStore((s) => s.setPreviewSingleLayer);
  const showGcodeText = useSlicerStore((s) => s.showGcodeText);
  const setShowGcodeText = useSlicerStore((s) => s.setShowGcodeText);
  const [arrangementOpen, setArrangementOpen] = useState(false);
  const [measureScaleRequest, setMeasureScaleRequest] = useState<MeasureScaleRequest | null>(null);
  const openMeasureScale = useCallback((request: MeasureScaleRequest) => setMeasureScaleRequest(request), []);
  useEffect(() => {
    if (measureScaleRequest && (!measureState?.status || measureState.status.sessionId !== measureScaleRequest.sessionId))
      setMeasureScaleRequest(null);
  }, [measureScaleRequest, measureState?.status]);
  const closeArrangement = useCallback(() => setArrangementOpen(false), []);
  const [plateActionPending, setPlateActionPending] = useState(false);
  // The controls ref is consumed as a prop target (drei Stats `parent`),
  // never read by this component — so it can be typed without the null union, which
  // React 19's RefObject<T> = { current: T } requires for assignability.
  const viewportRef = useRef<HTMLDivElement>(null!);
  const controlsRef = useRef<HTMLDivElement>(null!);
  const sceneInteractionRef = useRef<SceneInteractionController | null>(null);
  const sceneStateRef = useRef<RootState | null>(null);
  const cameraGestureActiveRef = useRef(false);
  const [cameraGestureActive, setCameraGestureActiveState] = useState(false);
  const unsubscribeSceneInteractionRef = useRef<(() => void) | null>(null);
  const boxGestureRef = useRef<{
    pointerId: number;
    start: { x: number; y: number };
    additive: boolean;
    armed: boolean;
  } | null>(null);
  const detachBoxSelectRef = useRef<(() => void) | null>(null);
  const updateRaycastingEnabled = useCallback(() => {
    const scene = sceneStateRef.current;
    if (!scene) return;
    const enabled = !useArrangementStore.getState().active && isViewportRaycastingEnabled(
      cameraGestureActiveRef.current,
      sceneInteractionRef.current?.owner ?? 'none',
    );
    if (scene.get().events.enabled !== enabled) scene.setEvents({ enabled });
  }, []);
  useEffect(() => useArrangementStore.subscribe(updateRaycastingEnabled), [updateRaycastingEnabled]);
  const projectWorldToViewport = useCallback((world: THREE.Vector3) => {
    const state = sceneStateRef.current;
    if (!state) return null;
    const projected = world.clone().project(state.camera);
    // Corners behind the near plane project with flipped coordinates; skip
    // them so a box that wraps around the camera cannot select phantom areas.
    if (projected.z < -1 || projected.z > 1) return null;
    return {
      x: (projected.x + 1) * 0.5 * state.size.width,
      y: (1 - projected.y) * 0.5 * state.size.height,
    };
  }, []);
  useEffect(() => {
    unsubscribeSceneInteractionRef.current?.();
    unsubscribeSceneInteractionRef.current = null;
    sceneInteractionRef.current = sceneInteraction;
    unsubscribeSceneInteractionRef.current = sceneInteraction.subscribe(updateRaycastingEnabled);
    sceneInteraction.registerBoxSelectProjector(projectWorldToViewport);
    updateRaycastingEnabled();
    return () => {
      unsubscribeSceneInteractionRef.current?.();
      unsubscribeSceneInteractionRef.current = null;
      sceneInteractionRef.current = null;
    };
  }, [projectWorldToViewport, sceneInteraction, updateRaycastingEnabled]);
  useEffect(() => {
    return () => {
      unsubscribeSceneInteractionRef.current?.();
      detachBoxSelectRef.current?.();
      boxGestureRef.current = null;
    };
  }, []);
  // A window interruption cancels the same shared scene drag regardless of
  // whether its selected GL volume is a model or a wipe tower.
  useEffect(() => {
    const cancelSceneDrag = () => { sceneInteraction.cancelDrag(); };
    window.addEventListener('blur', cancelSceneDrag);
    return () => window.removeEventListener('blur', cancelSceneDrag);
  }, [sceneInteraction]);

  const setCameraGestureActive = useCallback((active: boolean) => {
    cameraGestureActiveRef.current = active;
    setCameraGestureActiveState(active);
    updateRaycastingEnabled();
  }, [updateRaycastingEnabled]);

  // Tooltip/popover layers may consume Escape before a bubbling window
  // listener sees it. Measure owns these keys ahead of non-modal overlays;
  // editable controls and dialogs retain their normal keyboard handling.
  useEffect(() => {
    if (previewTab || !measure) return;
    const onMeasureKey = (event: KeyboardEvent) => {
      if (sceneInteraction.gizmo !== 'measure' || measureScaleRequest || painting?.active || useSetupWizardStore.getState().active) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]') || document.querySelector('[role="dialog"]')) return;
      if (event.key !== 'Escape' && event.key !== 'Delete' && event.key !== 'Backspace') return;
      event.preventDefault(); event.stopPropagation();
      if (event.key === 'Escape') {
        if (measure.getSnapshot().phase === 'opening') sceneInteraction.closeGizmo();
        else measure.reset('escape');
      } else measure.reset('all');
    };
    window.addEventListener('keydown', onMeasureKey, true);
    return () => window.removeEventListener('keydown', onMeasureKey, true);
  }, [measure, measureScaleRequest, painting, previewTab, sceneInteraction]);

  // Scene keyboard shortcuts (OrcaSlicer bindings): Del/Backspace delete the
  // complete objects behind the current selection, M / R / S toggle the move /
  // rotate / scale gizmo (they refuse with an empty selection), Esc deselects
  // all (which also closes the gizmo). Inputs, modifier combos and active
  // drags are ignored so shortcuts never hijack typing or a gesture.
  useEffect(() => {
    if (!sceneInteraction || previewTab) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (useSetupWizardStore.getState().active) return;
      if (measureScaleRequest) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (sceneInteraction.gizmo === 'cut' && sceneInteraction.cut.editor && !event.defaultPrevented &&
          (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'a' &&
          document.activeElement === viewportRef.current) {
        event.preventDefault();
        sceneInteraction.cut.selectConnectors(sceneInteraction.cut.editor.items.map((_, i) => i));
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (useLayerHeight.getState().busy) return;
      const key = event.key.toLowerCase();
      if (painting?.active) {
        if (key === 'u' && painting.getSnapshot().phase === 'idle' && !platform.runtime.getRuntimeExecutionState?.().serialSliceActive) {
          event.preventDefault();
          void painting.close().then(closed => { if (closed) sceneInteraction.toggleGizmo('measure'); });
        }
        return;
      }
      if (sceneInteraction.gizmo === 'cut') {
        // Menu navigation and typeahead belong to the focused control.
        if (event.defaultPrevented || target?.closest('[role="combobox"], [role="listbox"], [role="menu"], [role="dialog"]')) return;
        if (key === 'escape') {
          if (sceneInteraction.cut.editor) sceneInteraction.cut.endConnectorEdit(false);
          else if (!sceneInteraction.cut.busy) { sceneInteraction.cut.close(false); sceneInteraction.closeGizmo(); }
          event.preventDefault(); return;
        }
        if (sceneInteraction.cut.editor && (key === 'delete' || key === 'backspace')) {
          event.preventDefault(); sceneInteraction.cut.removeConnectors(false); return;
        }
        if (key === 'arrowup' || key === 'arrowdown') {
          if (sceneInteraction.cut.editor) return;
          if (!viewportRef.current?.contains(document.activeElement) && document.activeElement !== document.body) return;
          sceneInteraction.cut.move(key === 'arrowup' ? 1 : -1);
          event.preventDefault(); return;
        }
        if (key === 'delete' || key === 'backspace') return;
      }
      if (key === 'c' && !event.shiftKey && !slicing) {
        event.preventDefault(); sceneInteraction.toggleGizmo('cut'); return;
      }
      if (event.key === 'Escape' && sceneInteraction.gizmo === 'mesh-boolean') {
        event.preventDefault(); sceneInteraction.closeGizmo(); return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        sceneInteraction.clearSelection();
        return;
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (slicing || sceneInteraction.owner !== 'none') return;
        const list = useObjectListStore.getState();
        const selected = list.heightRangeSelection;
        if (selected) {
          event.preventDefault();
          const object = list.structure.find(o => o.id === selected.objectId);
          if (object) void editRanges(platform.runtime, { objectId: object.id, operation: 'remove',
            targets: selectedHeightRanges(object, selected) }, sceneInteraction);
          return;
        }
        if (sceneInteraction.selectedObjectIndices().length === 0) return;
        event.preventDefault();
        void deleteSelection(platform.runtime, sceneInteraction);
        return;
      }
      if (key === 'm') sceneInteraction.toggleGizmo('move');
      else if (key === 'r') sceneInteraction.toggleGizmo('rotate');
      else if (key === 's') sceneInteraction.toggleGizmo('scale');
      else if (key === 'u' && (sceneInteraction.gizmo === 'measure' || !platform.runtime.getRuntimeExecutionState?.().serialSliceActive)) {
        event.preventDefault(); sceneInteraction.toggleGizmo('measure');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [platform.runtime, previewTab, sceneInteraction, slicing, painting, measure, measureScaleRequest]);

  // Preview inspection shortcuts are scoped to the viewport focus and are
  // separate from Prepare's object-editing bindings above.
  useEffect(() => {
    if (!sceneInteraction || !previewTab) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (useSetupWizardStore.getState().active) return;
      const target = event.target as HTMLElement | null;
      if (!previewViewportOwnsKeyboardFocus(target, viewportRef.current, document.activeElement)) return;
      if (!isPreviewInspectionKey(event.key)) return;
      const step = previewKeyboardStep(event);
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        const delta = event.key === 'ArrowUp' ? step : -step;
        const nextLayer = Math.max(0, Math.min(useSlicerStore.getState().maxLayer, previewState.visibleLayerEnd + delta));
        setPreviewLayerEnd(nextLayer, toolpath ? maxMoveOrderForLayer(toolpath, nextLayer) : previewState.maxMove);
        return;
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        const delta = event.key === 'ArrowRight' ? step : -step;
        setPreviewMoveEnd(previewState.activeMoveEnd + delta);
        return;
      }
      if (event.key.toLowerCase() === 'l') {
        event.preventDefault();
        setPreviewSingleLayer(!previewState.singleLayer);
      }
      if (event.key.toLowerCase() === 'c' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        setShowGcodeText(!useSlicerStore.getState().showGcodeText);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewState, previewTab, sceneInteraction, setPreviewLayerEnd, setPreviewMoveEnd, setPreviewSingleLayer, setShowGcodeText, toolpath]);

  const viewportPointOf = useCallback((clientX: number, clientY: number) => {
    const rect = viewportRef.current.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  }, []);

  const selectPlate = useCallback(async (plateId: string) => {
    if (plateActionPending || sceneInteraction.cut.editor || (sceneInteraction.gizmo === 'layer-height' && plateId === plateSession?.currentPlateId)) return;
    setPlateActionPending(true);
    try {
      await selectPlateSessionAndClearSelection(platform, plateId, () => {
        sceneInteraction.clearSelection();
      });
    } catch (error) {
      useSlicerStore.getState().setError(String(error));
    } finally {
      setPlateActionPending(false);
    }
  }, [plateActionPending, platform, plateSession?.currentPlateId, sceneInteraction]);

  const canStartBoxSelect = useCallback((event: PointerEvent, grabbedGizmo: boolean): boolean => {
    if (event.button !== 0 || !event.shiftKey || grabbedGizmo) return false;
    // Only canvas presses start a marquee — overlay DOM (toolbar, scrubber,
    // stats) keeps its own pointer behavior even while Shift is held.
    const dom = sceneStateRef.current?.gl.domElement;
    if (!dom) return false;
    const target = event.target as Node | null;
    return target !== null && (target === dom || dom.contains(target));
  }, []);

  const detachBoxSelectListeners = () => {
    window.removeEventListener('pointermove', onWindowBoxPointerMove, true);
    window.removeEventListener('pointerup', onWindowBoxPointerUp, true);
    window.removeEventListener('pointercancel', onWindowBoxPointerCancel, true);
    window.removeEventListener('blur', onWindowBoxBlur);
    detachBoxSelectRef.current = null;
  };

  const startBoxSelectGesture = (event: PointerEvent) => {
    boxGestureRef.current = {
      pointerId: event.pointerId,
      start: viewportPointOf(event.clientX, event.clientY),
      additive: event.ctrlKey || event.metaKey,
      armed: false,
    };
    detachBoxSelectRef.current = detachBoxSelectListeners;
    window.addEventListener('pointermove', onWindowBoxPointerMove, true);
    window.addEventListener('pointerup', onWindowBoxPointerUp, true);
    window.addEventListener('pointercancel', onWindowBoxPointerCancel, true);
    window.addEventListener('blur', onWindowBoxBlur);
  };

  const onWindowBoxPointerMove = (event: PointerEvent) => {
    const gesture = boxGestureRef.current;
    const controller = sceneInteractionRef.current;
    if (!gesture || !controller || event.pointerId !== gesture.pointerId) return;
    const point = viewportPointOf(event.clientX, event.clientY);
    if (!gesture.armed) {
      const dx = point.x - gesture.start.x;
      const dy = point.y - gesture.start.y;
      if (dx * dx + dy * dy <= BOX_SELECT_ARM_THRESHOLD_PX * BOX_SELECT_ARM_THRESHOLD_PX) return;
      if (!controller.beginBoxSelect(gesture.start, gesture.additive)) {
        boxGestureRef.current = null;
        detachBoxSelectListeners();
        return;
      }
      gesture.armed = true;
    }
    controller.updateBoxSelect(point);
    event.preventDefault();
  };

  const onWindowBoxPointerUp = (event: PointerEvent) => {
    const gesture = boxGestureRef.current;
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    boxGestureRef.current = null;
    detachBoxSelectListeners();
    const controller = sceneInteractionRef.current;
    if (!controller) return;
    if (gesture.armed) {
      controller.endBoxSelect();
    } else {
      // Shift without a drag is a click: mirror the normal click path so
      // Shift+click keeps today's behavior (select the body, clear on empty).
      const volume = pickTopmostModelVolume(sceneStateRef.current, gesture.start);
      if (volume) controller.selectFromClick(volume, gesture.additive);
      else if (controller.gizmo !== 'layer-height') controller.clearSelection();
    }
    controller.releasePointer();
    setCameraGestureActive(false);
  };

  const onWindowBoxPointerCancel = (event: PointerEvent) => {
    const gesture = boxGestureRef.current;
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    boxGestureRef.current = null;
    detachBoxSelectListeners();
    sceneInteractionRef.current?.cancelBoxSelect();
    setCameraGestureActive(false);
  };

  const onWindowBoxBlur = () => {
    if (!boxGestureRef.current) return;
    boxGestureRef.current = null;
    detachBoxSelectListeners();
    sceneInteractionRef.current?.cancelBoxSelect();
  };

  const releaseViewportPointer = () => {
    // OrbitControls normally emits `end`, but reset here as well so a
    // released or cancelled pointer can never leave picking disabled.
    setCameraGestureActive(false);
    if (!previewTab) sceneInteractionRef.current?.releasePointer();
  };

  return (
    <div
      ref={viewportRef}
      className="absolute inset-0"
      tabIndex={0}
      aria-label={previewTab ? 'G-code preview viewport' : '3D viewport'}
      data-testid="viewport"
      data-preview-projection-state={previewTab ? projectionStatus : undefined}
      onContextMenuCapture={(event) => {
        // Keep the Web canvas from exposing the browser host menu in every
        // mode. Prepare's SceneContextMenu still handles its own custom menu;
        // Preview stops propagation so no model/scene menu can open.
        event.preventDefault();
        if (previewTab || paintingActive || measureActive) event.stopPropagation();
      }}
      onPointerDownCapture={(event) => {
        if ((event.target as HTMLElement).closest('[data-layer-height-control]')) return;
        if ((event.target as HTMLElement).closest('canvas')) closeArrangement();
        if (useArrangementStore.getState().active) return;
        if (paintingActive) return;
        if (previewTab) {
          if ((event.target as HTMLElement | null)?.closest('canvas')) viewportRef.current.focus();
          return;
        }
        const native = event.nativeEvent;
        // Capture runs before three/drei target handlers. Recheck the live
        // picker here so a stale hover frame cannot start an overlapping body
        // drag before TransformControls claims its handle.
        const grabbedGizmo = sceneInteractionRef.current?.resolveGizmoPointerDown(native) ?? false;
        // Shift+drag is box selection: claim the press before OrbitControls
        // or DragControls can start their own gesture. A gizmo grab keeps
        // strict priority, and overlay DOM is never hijacked.
        if (sceneInteractionRef.current?.gizmo !== 'cut' && sceneInteractionRef.current?.gizmo !== 'mesh-boolean' && sceneInteractionRef.current?.gizmo !== 'measure' && canStartBoxSelect(native, grabbedGizmo)) {
          startBoxSelectGesture(native);
          native.stopImmediatePropagation();
          native.preventDefault();
        }
      }}
      onPointerUpCapture={releaseViewportPointer}
      onPointerCancelCapture={releaseViewportPointer}
    >
      <ViewportErrorBoundary>
        <SceneContextMenu sceneInteraction={sceneInteraction} sceneStateRef={sceneStateRef} onModelAdded={onModelAdded}>
          <Canvas
            events={viewportEvents}
            // WebGL's adapter-selection hint prefers a discrete/high-
            // performance GPU when available. It is only a hint: browsers
            // retain their normal integrated-GPU/software fallback.
            gl={{ powerPreference: 'high-performance' }}
            // Render only when something invalidates the frame (camera change,
            // scene data update, resize) — never render continuously. See
            // spec/Viewport Interaction.md. OrbitControls in demand
            // mode invalidates while interacting/damping; data-driven meshes
            // invalidate via React re-render.
            frameloop="demand"
            // Slicer convention: Z up (blue), X right, Y into screen. The camera
            // is born with up = (0,0,1) — THREE.Object3D.DefaultUp is set in
            // main.tsx before the Canvas mounts — so no per-camera up wiring
            // here. The launch view looks at the plate center with X horizontal
            // and the plate at 45° to the screen plane (DEFAULT_CAMERA_POSITION
            // above); CameraFraming updates it around the current plate when
            // the printable-area bounds change.
            // OrbitControls in three r185 takes its orbit axis from camera.up.
            camera={{ position: DEFAULT_CAMERA_POSITION, fov: 45 }}
            dpr={[1, 2]}
            onCreated={(state) => {
              sceneStateRef.current = state;
              updateRaycastingEnabled();
            }}
            onPointerMissed={(event) => {
              if (event.button !== 0) return;
              if (useArrangementStore.getState().active) return;
              if (sceneInteractionRef.current?.gizmo === 'cut' || sceneInteractionRef.current?.gizmo === 'mesh-boolean' || sceneInteractionRef.current?.gizmo === 'layer-height') return;
              if (sceneInteractionRef.current?.gizmo === 'measure') return;
              if (!previewTab && !paintingActive) {
                const rect = viewportRef.current.getBoundingClientRect();
                const plateId = pickBuildPlateId(sceneStateRef.current, {
                  x: event.clientX - rect.left,
                  y: event.clientY - rect.top,
                });
                if (plateId) void selectPlate(plateId);
                else {
                  sceneInteractionRef.current?.clearSelection();
                }
              }
            }}
          >
            <color attach="background" args={['#54545A']} />
            {/* Perf overlay (fps/ms/memory), top-right corner of the scene.
                drei appends the DOM to document.body unless given a `parent`
                ref. stats.js pins it inline as fixed with z-index: 10000, so
                override both inline values to keep it in the scene layer and
                below modal dialogs. Click a panel to switch. */}
            <Stats parent={controlsRef} className="scene-stats absolute! top-0! right-0! left-auto! z-0!" />
            <Scene
              activeTab={activeTab}
              controller={sceneInteraction}
              wipeTowerVolumes={wipeTowerVolumes}
              glVolumes={glVolumes}
              toolpath={toolpath}
              plateSession={plateSession}
              structure={structure}
              onEmptyBedClick={selectPlate}
            />
            <ViewportFrameGate mode={activeTab} onRendered={() => onSceneFrameRendered?.(activeTab)} />
            <CameraControls
              enabled={!paintingActive && !measureActive}
              mode={previewTab ? 'preview' : 'prepare'}
              sceneInteraction={sceneInteraction}
              bounds={bedBounds}
              plateSession={plateSession}
              onGestureActive={setCameraGestureActive}
            />
            {prepareTab && sceneInteraction && <CutViewport scene={sceneInteraction} />}
            {measureActive && <MeasureViewport sceneInteraction={sceneInteraction} onEdit={openMeasureScale} />}
            <CameraFraming
              bounds={bedBounds}
              mode={previewTab ? 'preview' : 'prepare'}
              plateSession={plateSession}
              previewFrameRequest={previewFrameRequest}
            />
            <CameraClipping
              bedBounds={bedBounds}
              plateSession={plateSession}
              glVolumes={glVolumes}
              includePlates={!previewTab}
            />
            {/* Orientation gizmo (X/Y/Z axes), bottom-left corner. GizmoHelper
                renders the gizmo into an orthographic overlay (Hud portal);
                head clicks tween the main camera to look along that axis.
                Labels are plain X/Y/Z, so no Z-up remap is needed (unlike the
                viewcube's Y-up face names). See
                spec/Viewport Interaction.md. */}
            <GizmoHelper alignment="bottom-left" margin={[86, 80]}>
              <GizmoViewport name={__ORCA_E2E__ ? 'viewport-navigator' : undefined} />
            </GizmoHelper>
          </Canvas>
        </SceneContextMenu>
      </ViewportErrorBoundary>
      {prepareTab && !paintingActive && <BoxSelectionOverlay sceneInteraction={sceneInteraction} />}
      {/* The canvas fills the removed chrome gaps; the control frame preserves
          the previous screen positions and passes empty-space input through. */}
      <div ref={controlsRef} className="pointer-events-none absolute top-1 right-1 bottom-0 left-1.5 [&>*:not([role=status])]:pointer-events-auto" data-testid="viewport-control-frame">
        {!paintingActive && paintState?.error && <p role="alert" className="absolute top-14 right-0 rounded-md border bg-card p-3 text-sm text-destructive">{paintState.error}</p>}
        {measureState?.phase === 'closed' && measureState.error && <p role="alert" className="absolute top-14 right-0 rounded-md border bg-card p-3 text-sm text-destructive">{measureState.error}</p>}
        {previewTab && !toolpath && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center" role="status" aria-live="polite">
            <p className="rounded-md bg-background/80 px-3 py-2 text-sm text-muted-foreground shadow-sm backdrop-blur-sm">
              {projectionStatus === 'loading'
                ? 'Loading preview…'
                : projectionStatus === 'failed'
                  ? 'Preview unavailable'
                  : 'Needs slicing'}
            </p>
          </div>
        )}
        {previewTab && toolpath && <LayerScrubber data={toolpath} />}
        {previewTab && toolpath && showGcodeText && <GcodeTextWindow data={toolpath} onClose={() => setShowGcodeText(false)} />}
        {prepareTab && <div className="absolute top-14 bottom-44 left-0 z-20 flex max-w-full items-center gap-1.5" style={{ pointerEvents: 'none' }} data-testid="gizmo-controls">
          <GizmoToolbar sceneInteraction={sceneInteraction} onModelAdded={onModelAdded} arrangementOpen={arrangementOpen} onArrangementOpenChange={setArrangementOpen} />
          <div className="pointer-events-auto flex max-h-full w-64 min-w-0 flex-col gap-3 overflow-y-auto rounded-md bg-card p-3 empty:hidden" data-testid="gizmo-options">
            {arrangementOpen && <ArrangementPanel sceneInteraction={sceneInteraction} onClose={closeArrangement} />}
            {sceneInteraction && <CutPanel scene={sceneInteraction} />}
            <MeshBooleanPanel sceneInteraction={sceneInteraction} />
            <MovePanel sceneInteraction={sceneInteraction} />
            <RotatePanel sceneInteraction={sceneInteraction} />
            <ScalePanel sceneInteraction={sceneInteraction} />
            <MeasurePanel sceneInteraction={sceneInteraction} />
            {sceneInteraction && <LayerHeightEditor scene={sceneInteraction} viewport={viewportRef.current} />}
            {paintingActive && (paintState?.channel === 'support' ? <SupportPaintingPanel /> : paintState?.channel === 'seam' ? <SeamPaintingPanel /> : paintState?.channel === 'fuzzy' ? <FuzzyPaintingPanel /> : <MmuPaintingPanel />)}
          </div>
        </div>}
        {actionControls && <div className="pointer-events-auto absolute top-0 -left-0.5 z-40 max-w-full" data-testid="viewport-actions">{actionControls}</div>}
      </div>
      <MixedLayerHeightWarning scene={sceneInteraction} />
      {measureScaleRequest && measure && <MeasureScaleDialog scene={sceneInteraction} measure={measure}
        request={measureScaleRequest} onClose={() => setMeasureScaleRequest(null)} />}
    </div>
  );
}

function CameraControls(props: {
  enabled: boolean;
  mode: 'prepare' | 'preview';
  sceneInteraction: SceneInteractionController;
  bounds: PrintableAreaBounds;
  plateSession: PlateSessionSnapshot | null | undefined;
  onGestureActive: (active: boolean) => void;
}) {
  const canvas = useThree(state => state.gl.domElement);
  const latest = useRef(props); latest.current = props;
  const adapter = useRef<ReturnType<typeof installCameraOrbitPivot> | null>(null);
  const bind = useCallback((controls: OrbitControlsImpl | null) => {
    if (!controls) return;
    const installed = installCameraOrbitPivot(controls, canvas, () => {
      const { mode, sceneInteraction, bounds, plateSession } = latest.current;
      return cameraOrbitPivot(mode, sceneInteraction, bounds, plateSession);
    });
    adapter.current = installed;
    return () => { installed.dispose(); adapter.current = null; };
  }, [canvas]);
  // A mode/tool/framing handoff must never replay the previous gesture's
  // inertia through another camera owner. Ordinary selection/plate changes
  // only affect the next gesture and deliberately do not run this reset.
  useLayoutEffect(() => { adapter.current?.stop(); }, [props.enabled, props.mode, props.bounds.width, props.bounds.depth, props.bounds.centerX, props.bounds.centerY]);
  return <OrbitControls ref={bind} makeDefault enabled={props.enabled} enableDamping
    mouseButtons={{ LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN }}
    onStart={() => props.onGestureActive(true)} onEnd={() => props.onGestureActive(false)} />;
}

/** Initialize or resize framing around the current plate, retaining ordinary navigation. */
function CameraFraming({
  bounds,
  mode,
  plateSession,
  previewFrameRequest,
}: {
  bounds: PrintableAreaBounds;
  mode: 'prepare' | 'preview';
  plateSession?: PlateSessionSnapshot | null;
  previewFrameRequest?: { plateId: string; token: number } | null;
}) {
  const camera = useThree((state) => state.camera);
  const controls = useThree((state) => state.controls as unknown as {
    target: THREE.Vector3;
    update: () => void;
  } | undefined);
  const appliedFramingRef = useRef<{ key: string; camera: typeof camera; controls: typeof controls } | null>(null);
  const appliedPreviewFrameTokenRef = useRef<number | null>(null);

  useEffect(() => {
    // Profile snapshots replace arrays even when the bed is unchanged. Only
    // changed framing dimensions may overwrite the user's orbit/pan/zoom.
    const key = [bounds.width, bounds.depth, bounds.centerX, bounds.centerY].join(',');
    const applied = appliedFramingRef.current;
    if (applied?.key === key && applied.camera === camera && applied.controls === controls) return;
    const plate = plateSession?.plates.find((candidate) => candidate.plateId === plateSession.currentPlateId);
    const origin = plate?.origin ?? [0, 0, 0];
    const distance = Math.max(300, Math.max(bounds.width, bounds.depth) * CAMERA_DISTANCE_PER_BED_MM);
    const target = new THREE.Vector3(origin[0] + bounds.centerX, origin[1] + bounds.centerY, origin[2]);
    camera.position.set(
      target.x,
      target.y - distance / Math.SQRT2,
      target.z + distance / Math.SQRT2,
    );
    camera.lookAt(target);
    camera.updateProjectionMatrix();
    if (controls) {
      controls.target.copy(target);
      controls.update();
    }
    appliedFramingRef.current = { key, camera, controls };
  }, [bounds, camera, controls, plateSession]);

  useEffect(() => {
    if (mode !== 'preview' || !previewFrameRequest || appliedPreviewFrameTokenRef.current === previewFrameRequest.token) return;
    const plate = plateSession?.plates.find((candidate) => candidate.plateId === previewFrameRequest.plateId);
    if (!plate) return;

    const target = new THREE.Vector3(
      plate.origin[0] + bounds.centerX,
      plate.origin[1] + bounds.centerY,
      plate.origin[2],
    );
    const previousTarget = controls?.target?.clone() ?? new THREE.Vector3(bounds.centerX, bounds.centerY, 0);
    const cameraOffset = camera.position.clone().sub(previousTarget);
    camera.position.copy(target).add(cameraOffset);
    camera.lookAt(target);
    camera.updateProjectionMatrix();
    if (controls) {
      controls.target.copy(target);
      controls.update();
    }
    appliedPreviewFrameTokenRef.current = previewFrameRequest.token;
  }, [bounds, camera, controls, mode, plateSession, previewFrameRequest]);

  return null;
}

/** Keep the complete visible multi-plate scene inside the perspective range. */
function CameraClipping({
  bedBounds,
  plateSession,
  glVolumes,
  includePlates,
}: {
  bedBounds: PrintableAreaBounds;
  plateSession: PlateSessionSnapshot | null | undefined;
  glVolumes: LoadedObject[];
  includePlates: boolean;
}) {
  const camera = useThree((state) => state.camera);
  const lastPlanesRef = useRef<{ near: number; far: number } | null>(null);

  useFrame(() => {
    if (!(camera instanceof THREE.PerspectiveCamera)) return;

    const sceneBounds = new THREE.Box3();
    const plates = includePlates && plateSession?.plates?.length
      ? plateSession.plates
      : [{ origin: [0, 0, 0] as const }];
    for (const plate of plates) {
      expandCameraBoundsWithPlate(sceneBounds, bedBounds, plate.origin);
    }
    // getWorldBounds() is internally cached by the composing transform, so
    // rebuilding this union per demand-rendered frame also catches a model
    // transform changed in place without adding a second invalidation loop.
    for (const volume of glVolumes) sceneBounds.union(volume.getWorldBounds());

    const planes = deriveCameraClippingPlanes(camera, sceneBounds);
    const previous = lastPlanesRef.current;
    if (previous && Math.abs(previous.near - planes.near) < 1e-4 && Math.abs(previous.far - planes.far) < 1e-3) return;
    camera.near = planes.near;
    camera.far = planes.far;
    camera.updateProjectionMatrix();
    lastPlanesRef.current = planes;
  });

  return null;
}

/** Notify Workspace after the current Prepare/Preview scene reaches the render loop. */
function ViewportFrameGate({ mode, onRendered }: {
  mode: 'prepare' | 'preview';
  onRendered: () => void;
}) {
  const renderedModeRef = useRef<typeof mode | null>(null);
  useFrame(() => {
    if (renderedModeRef.current === mode) return;
    renderedModeRef.current = mode;
    onRendered();
  });
  return null;
}

/** The screen-space marquee rendered while a Shift+drag box selection is live. */
function BoxSelectionOverlay({ sceneInteraction }: {
  sceneInteraction: SceneInteractionController | null;
}) {
  const [rect, setRect] = useState<{
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>(null);
  useEffect(() => {
    if (!sceneInteraction) {
      setRect(null);
      return;
    }
    const sync = () => setRect(sceneInteraction.cut.selectionRect ?? sceneInteraction.boxSelectionRect);
    sync();
    return sceneInteraction.subscribe(sync);
  }, [sceneInteraction]);
  if (!rect) return null;
  return (
    <div
      data-testid="box-select-marquee"
      className="pointer-events-none absolute z-10 border border-ring bg-primary/10"
      style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
    />
  );
}

