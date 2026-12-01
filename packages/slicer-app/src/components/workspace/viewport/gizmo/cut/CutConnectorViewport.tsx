import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useThree } from '@react-three/fiber';
import { onViewportRightClick } from '../../viewportRightClick';
import { normalizeRect } from '../../boxSelectionMath';
import { BufferAttribute, BufferGeometry, DoubleSide, Group, Plane, Raycaster, Vector2, Vector3 } from 'three';
import { normalOf, quaternionOf, type CutSession } from './CutSession';
import { cutSectionContains, type CutSection } from './cutSectionContains';

export function CutConnectorViewport({ cut, section, snapPositions }: { cut: CutSession; section: CutSection | null; snapPositions?: Float32Array }) {
  const { gl, camera } = useThree();
  const group = useRef<Group>(null), editing = !!cut.editor;
  const contours = useRef(section);
  useLayoutEffect(() => { contours.current = section; }, [section]);
  useEffect(() => {
    if (!editing) return;
    const canvas = gl.domElement, picker = new Raycaster();
    let press: { id: number; x: number; y: number; index: number | null; moved: boolean } | null = null;
    function point(e: Pick<PointerEvent, 'clientX' | 'clientY'>) {
      if (!cut.previewDraft) return null;
      const rect = canvas.getBoundingClientRect();
      picker.setFromCamera(new Vector2(2*(e.clientX-rect.left)/rect.width-1, 1-2*(e.clientY-rect.top)/rect.height), camera);
      return picker.ray.intersectPlane(new Plane().setFromNormalAndCoplanarPoint(normalOf(cut.previewDraft),
        new Vector3(...cut.previewDraft.center)), new Vector3());
    }
    function inside(p: Vector3) {
      if (!cut.previewDraft || !contours.current) return false;
      const local = p.clone().sub(new Vector3(...cut.previewDraft.center)).applyQuaternion(quaternionOf(cut.previewDraft).invert());
      return cutSectionContains(contours.current, local.x, local.y);
    }
    const connectorAt = () => {
      const hit = group.current && picker.intersectObject(group.current)[0];
      return hit?.object.userData.connector ?? null;
    };
    const removeRightClick = onViewportRightClick(canvas, event => {
      if (!cut.editor || event.shiftKey) return false;
      point(event);
      const hit = connectorAt();
      if (hit === null) return false;
      cut.removeConnectors(false, hit);
      return true;
    });
    let selecting: { id: number; x: number; y: number; hit: number | null; mode: 'add' | 'remove' } | null = null;
    const endSelection = () => {
      if (!selecting) return;
      const {id} = selecting;
      selecting = null; cut.setSelectionRect(null);
      if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    };
    const down = (e: PointerEvent) => {
      if (e.button !== 0 || !e.isPrimary || e.ctrlKey || e.metaKey || selecting || press) return;
      const p = point(e);
      const index = connectorAt();
      if (e.shiftKey || e.altKey) {
        const rect = canvas.getBoundingClientRect();
        selecting = { id: e.pointerId, x: e.clientX-rect.left, y: e.clientY-rect.top, hit: index, mode: e.shiftKey ? 'add' : 'remove' };
        e.preventDefault(); e.stopImmediatePropagation(); canvas.setPointerCapture(e.pointerId);
        canvas.closest<HTMLElement>('[data-testid="viewport"]')?.focus({ preventScroll: true });
        return;
      }
      if (index === null && (!p || !inside(p))) return;
      press = { id: e.pointerId, x: e.clientX, y: e.clientY, index, moved: false };
      canvas.closest<HTMLElement>('[data-testid="viewport"]')?.focus({ preventScroll: true });
      // Observe a possible placement click while OrbitControls owns the drag.
      if (index === null) return;
      cut.selectConnectors([index]);
      cut.beginConnectorChange('Move connector');
      e.preventDefault(); e.stopImmediatePropagation(); canvas.setPointerCapture(e.pointerId);
    };
    const move = (e: PointerEvent) => {
      if (selecting?.id === e.pointerId) {
        e.stopImmediatePropagation();
        const rect = canvas.getBoundingClientRect();
        if (selecting.hit === null) cut.setSelectionRect(normalizeRect(selecting, { x: e.clientX-rect.left, y: e.clientY-rect.top }));
        return;
      }
      if (!press || e.pointerId !== press.id) return;
      press.moved ||= Math.hypot(e.clientX - press.x, e.clientY - press.y) > 4;
      if (press.index === null) return;
      e.stopImmediatePropagation();
      const p = point(e);
      if (press.moved && p && inside(p)) cut.changeConnector({ position: p.toArray() });
    };
    const release = (cancel: boolean) => {
      if (!press) return;
      const { id, index } = press;
      press = null;
      if (index !== null) {
        cut.finishConnectorChange(cancel);
        if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
      }
    };
    const up = (e: PointerEvent) => {
      if (selecting?.id === e.pointerId) {
        move(e);
        const { hit, mode } = selecting, box = cut.selectionRect, rect = canvas.getBoundingClientRect();
        const indices: number[] = [];
        if (hit !== null) indices.push(hit);
        else if (box) cut.editor?.items.forEach((c,i) => {
          const p = new Vector3(...c.position).project(camera);
          const x = (p.x+1)*rect.width/2, y = (1-p.y)*rect.height/2;
          if (x >= box.x && x <= box.x+box.width && y >= box.y && y <= box.y+box.height) indices.push(i);
        });
        cut.selectConnectors(indices, mode);
        endSelection();
        return;
      }
      if (!press || e.pointerId !== press.id) return;
      move(e);
      if (!press.moved && press.index === null) {
        const p = point(e);
        if (p && inside(p)) cut.addConnector(p.toArray());
      }
      release(false);
    };
    const cancel = (e: PointerEvent) => {
      if (selecting?.id === e.pointerId) endSelection();
      if (press?.id === e.pointerId) release(true);
    };
    const leave = (e: PointerEvent) => { if (press?.index === null) cancel(e); };
    const blur = () => { endSelection(); release(true); };
    canvas.addEventListener('pointerdown',down,true); canvas.addEventListener('pointermove',move,true);
    canvas.addEventListener('pointerup',up,true); canvas.addEventListener('pointercancel',cancel,true);
    canvas.addEventListener('lostpointercapture',cancel);
    canvas.addEventListener('pointerleave',leave);
    window.addEventListener('blur',blur);
    return () => {
      removeRightClick(); blur(); canvas.removeEventListener('pointerdown',down,true); canvas.removeEventListener('pointermove',move,true);
      canvas.removeEventListener('pointerup',up,true); canvas.removeEventListener('pointercancel',cancel,true);
      canvas.removeEventListener('lostpointercapture',cancel);
      canvas.removeEventListener('pointerleave',leave);
      window.removeEventListener('blur',blur);
    };
  }, [cut, editing, camera, gl]);
  const snap = useMemo(() => snapPositions && new BufferGeometry().setAttribute('position', new BufferAttribute(snapPositions, 3)), [snapPositions]);
  useEffect(() => () => snap?.dispose(), [snap]);
  if (!cut.previewDraft) return null;
  const q = quaternionOf(cut.previewDraft);
  const connectorColor = (i: number) => cut.invalidConnectors?.includes(i) ? '#e74639' : cut.editor?.selected.includes(i) ? '#ffce55' : '#63b45a';
  // Plug and Snap bases are coplanar with the cut cap when viewed from behind.
  // A constant depth bias keeps their footprints visible without moving the pick geometry.
  // Confirmed markers draw in the transparent pass after the tinted model overlay.
  // Keep the two mesh lifecycles distinct: removing Snap's geometry prop
  // from a reused mesh would reset the newly attached cylinder to an empty geometry.
  return <group ref={group}>{cut.connectors?.map((c,i) =>
    <group key={i} position={c.position} quaternion={q}><group rotation={[0,0,-c.angle*Math.PI/180]}>
      {c.type === 'snap' ? snap && <mesh key="snap" geometry={snap} scale={[c.diameter/2,c.diameter/2,c.depth]}
        userData={{ connector:i }} name="Snap connector" renderOrder={6}>
        <meshBasicMaterial color={connectorColor(i)} side={DoubleSide} depthTest={editing} polygonOffset={editing} polygonOffsetUnits={-2}
          transparent={!editing} forceSinglePass/>
      </mesh> : <mesh key="cylinder" position={[0,0,c.type === 'dowel' ? 0 : c.depth/2]} rotation={[Math.PI/2,0,0]} userData={{ connector:i }} renderOrder={6}>
        <cylinderGeometry args={[c.diameter*(c.style === 'frustum' ? 0.38 : 0.5),c.diameter/2,
          c.type === 'dowel' ? (editing && c.style === 'prism' ? 0.05 : c.depth*2) : c.depth, { triangle:3, square:4, hexagon:6, circle:48 }[c.shape]]}/>
        <meshBasicMaterial color={connectorColor(i)} depthTest={editing} transparent opacity={0.88}
          polygonOffset={editing && c.type === 'plug'} polygonOffsetUnits={-2}/>
      </mesh>}</group></group>)}</group>;
}
