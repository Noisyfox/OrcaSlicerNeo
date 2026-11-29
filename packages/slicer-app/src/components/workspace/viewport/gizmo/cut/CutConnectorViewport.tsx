import { useEffect, useLayoutEffect, useRef } from 'react';
import { useThree } from '@react-three/fiber';
import { Group, Plane, Raycaster, Vector2, Vector3 } from 'three';
import { normalOf, quaternionOf, type CutSession } from './CutSession';
import { cutSectionContains, type CutSection } from './cutSectionContains';

export function CutConnectorViewport({ cut, section }: { cut: CutSession; section: CutSection | null }) {
  const { gl, camera } = useThree();
  const group = useRef<Group>(null), editing = !!cut.editor;
  const contours = useRef(section);
  useLayoutEffect(() => { contours.current = section; }, [section]);
  useEffect(() => {
    if (!editing) return;
    const canvas = gl.domElement, picker = new Raycaster();
    let press: { id: number; x: number; y: number; index: number | null; moved: boolean } | null = null;
    function point(e: PointerEvent) {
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
    const down = (e: PointerEvent) => {
      if (e.button !== 0 || !e.isPrimary || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || press) return;
      const p = point(e);
      const hit = group.current && picker.intersectObject(group.current)[0];
      const index: number | null = hit?.object.userData.connector ?? null;
      if (index === null && (!p || !inside(p))) return;
      press = { id: e.pointerId, x: e.clientX, y: e.clientY, index, moved: false };
      canvas.closest<HTMLElement>('[data-testid="viewport"]')?.focus({ preventScroll: true });
      // Observe a possible placement click while OrbitControls owns the drag.
      if (index === null) return;
      cut.selectConnector(index);
      cut.beginConnectorChange('Move connector');
      e.preventDefault(); e.stopImmediatePropagation(); canvas.setPointerCapture(e.pointerId);
    };
    const move = (e: PointerEvent) => {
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
      if (!press || e.pointerId !== press.id) return;
      move(e);
      if (!press.moved && press.index === null) {
        const p = point(e);
        if (p && inside(p)) cut.addConnector(p.toArray());
      }
      release(false);
    };
    const cancel = (e: PointerEvent) => {
      if (press?.id === e.pointerId) release(true);
    };
    const leave = (e: PointerEvent) => { if (press?.index === null) cancel(e); };
    const blur = () => release(true);
    canvas.addEventListener('pointerdown',down,true); canvas.addEventListener('pointermove',move,true);
    canvas.addEventListener('pointerup',up,true); canvas.addEventListener('pointercancel',cancel,true);
    canvas.addEventListener('lostpointercapture',cancel);
    canvas.addEventListener('pointerleave',leave);
    window.addEventListener('blur',blur);
    return () => {
      release(true); canvas.removeEventListener('pointerdown',down,true); canvas.removeEventListener('pointermove',move,true);
      canvas.removeEventListener('pointerup',up,true); canvas.removeEventListener('pointercancel',cancel,true);
      canvas.removeEventListener('lostpointercapture',cancel);
      canvas.removeEventListener('pointerleave',leave);
      window.removeEventListener('blur',blur);
    };
  }, [cut, editing, camera, gl]);
  if (!cut.previewDraft) return null;
  const q = quaternionOf(cut.previewDraft);
  return <group ref={group}>{cut.connectors?.map((c,i) =>
    <group key={i} position={c.position} quaternion={q}><group rotation={[0,0,-c.angle*Math.PI/180]}>
      <mesh position={[0,0,c.type === 'dowel' ? 0 : c.depth/2]} rotation={[Math.PI/2,0,0]} userData={{ connector:i }} renderOrder={6}>
        <cylinderGeometry args={[c.diameter*(c.style === 'frustum' ? 0.38 : 0.5),c.diameter/2,
          c.type === 'dowel' ? (editing && c.style === 'prism' ? 0.05 : c.depth*2) : c.depth, { triangle:3, square:4, hexagon:6, circle:48 }[c.shape]]}/>
        <meshBasicMaterial color={cut.invalidConnectors?.includes(i) ? '#e74639' : cut.editor?.selected === i ? '#ffce55' : '#63b45a'}
          depthTest={editing} transparent opacity={0.88}/>
      </mesh></group></group>)}</group>;
}
