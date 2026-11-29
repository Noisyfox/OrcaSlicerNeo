import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Html, Line } from '@react-three/drei';
import { useThree } from '@react-three/fiber';
import { BufferGeometry, Float32BufferAttribute, DoubleSide, Group, Plane, Quaternion, Raycaster, Vector2, Vector3 } from 'three';
import type { SceneInteractionController } from '../../SceneInteractionController';
import { useSceneInteractionVersion } from '../../SceneInteractionContext';
import { drawnPlane, normalOf, quaternionOf, rotationOf, type CutPose } from './CutSession';

import { CutGrooveSurface, CutGrooveViewport } from './CutGrooveViewport';
import { CutPieceViewport } from './CutPieceViewport';
import { cutSectionContains } from './cutSectionContains';
import { CutPreview } from './CutPreview';
import { CutVertices } from './CutVertices';
import { ScreenMarker } from '../measure/MeasureViewport';
import { useObjectListStore } from '../../../objectList/useObjectListStore';

type Handle = 'plane' | 'translate' | 'x' | 'y' | 'z' | 'move-x' | 'move-y' | 'line';
export function CutViewport({ scene }: { scene: SceneInteractionController }) {
  useSceneInteractionVersion(scene);
  const { gl, camera, viewport, size, invalidate } = useThree();
  const group = useRef<Group>(null);
  const active = scene.gizmo === 'cut';
  const cut = scene.cut, draft = cut.previewDraft, target = cut.target;
  useLayoutEffect(() => {
    if (target) cut.grooveDepth = Math.max(1, 16 * viewport.getCurrentViewport(camera, new Vector3(...target.initial.center)).height / size.height);
  }, [target, cut, camera]); // Capture zoom when the reference instance is opened.
  const structure = useObjectListStore(s => s.structure);
  const volumes = useMemo(() => {
    const object = structure.find(o => o.id === target?.objectId);
    return target ? scene.selectedVolumes().filter(v => object?.volumes.some(part =>
      part.id === v.buffer.volumeId && part.type === 'model_part')) : [];
  }, [structure, target, scene]);
  const vertices = useMemo(() => new CutVertices(volumes), [volumes]);
  useEffect(() => () => vertices.dispose(), [vertices]);
  const [hover, setHover] = useState<Vector3 | null>(null);
  const [rotationAxis, setRotationAxis] = useState<'x' | 'y' | 'z' | null>(null);
  const [rotationStart, setRotationStart] = useState<CutPose | null>(null);
  const ticks = useMemo(() => {
    const points: number[] = [];
    for (let i = 0; i < 72; i++) {
      const angle = i*Math.PI/36;
      for (const radius of [0.85, i % 9 === 0 ? 1.15 : 0.95]) points.push(radius*Math.cos(angle), radius*Math.sin(angle), 0);
    }
    return new BufferGeometry().setAttribute('position', new Float32BufferAttribute(points, 3));
  }, []);
  useEffect(() => () => ticks.dispose(), [ticks]);
  const [readout, setReadout] = useState('');
  const [line, setLine] = useState<[Vector3, Vector3] | null>(null);
  useEffect(() => { setHover(null); }, [vertices]);
  useEffect(() => { invalidate(); }, [draft, active, invalidate]);
  useEffect(() => {
    if (!active) return;
    const canvas = gl.domElement;
    const raycaster = new Raycaster();
    function pointerRay(event: PointerEvent) {
      const rect = canvas.getBoundingClientRect();
      raycaster.setFromCamera(new Vector2(2 * (event.clientX - rect.left) / rect.width - 1,
        1 - 2 * (event.clientY - rect.top) / rect.height), camera);
      return raycaster.ray;
    }
    let drag: { id: number; kind: Handle; pose: CutPose; plane: Plane; axis: Vector3; from: Vector3;
      x: number; y: number; radius: number; end?: Vector3; vertex: Vector3 | null; moved: boolean; canFlip: boolean } | null = null;
    let pointer: PointerEvent | null = null;
    const pick = (event: PointerEvent) => vertices.pick(event, canvas.getBoundingClientRect(), camera);
    const down = (event: PointerEvent) => {
      if (cut.editor || !group.current || !cut.draft || !cut.target || cut.busy || drag || event.button !== 0 ||
          event.altKey || event.ctrlKey || event.metaKey) return;
      const ray = pointerRay(event);
      group.current.updateWorldMatrix(true, true);
      const hits = raycaster.intersectObject(group.current).filter(h => h.object.userData.cutHandle);
      const hit = hits.find(h => ['move-x','move-y','z'].includes(h.object.userData.cutHandle)) ?? hits.find(h => ['x','y'].includes(h.object.userData.cutHandle)) ?? hits[0];
      const kind: Handle | undefined = event.shiftKey ? 'line' : hit?.object.userData.cutHandle;
      if (!kind) return;
      const pose = cut.draft;
      const center = new Vector3(...pose.center), normal = normalOf(pose);
      const axis = kind === 'x' || kind === 'move-x' ? new Vector3(1,0,0).applyQuaternion(quaternionOf(pose))
        : kind === 'y' || kind === 'move-y' ? new Vector3(0,1,0).applyQuaternion(quaternionOf(pose)) : normal;
      const view = camera.getWorldDirection(new Vector3());
      const translating = ['translate','plane','move-x','move-y'].includes(kind);
      const facing = kind === 'line' ? view : translating
        ? view.clone().addScaledVector(axis, -view.dot(axis)) : axis.clone();
      if (facing.lengthSq() < 1e-8) facing.copy(view);
      const plane = new Plane().setFromNormalAndCoplanarPoint(facing.normalize(), center);
      const from = ray.intersectPlane(plane, new Vector3()) ?? hit?.point.clone() ?? center;
      if (!scene.claimExternalPointer()) return;
      event.preventDefault(); event.stopImmediatePropagation();
      canvas.closest<HTMLElement>('[data-testid="viewport"]')?.focus({ preventScroll: true });
      canvas.setPointerCapture(event.pointerId);
      const local = ray.intersectPlane(new Plane().setFromNormalAndCoplanarPoint(normal, center), new Vector3())
        ?.sub(center).applyQuaternion(quaternionOf(pose).invert());
      const canFlip = kind === 'plane' && !!cut.section && !!local && !cutSectionContains(cut.section, local.x, local.y);
      setHover(null);
      drag = { moved: false, vertex: kind === 'line' ? pick(event) : null, canFlip, id: event.pointerId, kind, pose, plane, axis, from, x: event.clientX, y: event.clientY, radius: cut.target.radius };
      const label = kind === 'line' ? 'Draw cut line' :
        translating ? 'Move cut plane' : 'Rotate cut plane';
      if (kind === 'x' || kind === 'y' || kind === 'z') {
        setRotationAxis(kind);
        setRotationStart(pose);
      } else setRotationAxis(null);
      cut.begin(label);
    };
    const move = (event: PointerEvent) => {
      pointer = event;
      if (cut.editor) return;
      if (!drag) {
        if (group.current && cut.draft && cut.target) {
          pointerRay(event);
          const handle = raycaster.intersectObject(group.current).find(hit => hit.object.userData.cutHandle)?.object.userData.cutHandle;
          const rotation = handle === 'x' || handle === 'y' || handle === 'z';
          setRotationAxis(rotation ? handle : null);
          if (handle === 'translate') {
            const bounds = cut.target.boundsAt(cut.draft.rotation);
            const z = normalOf(cut.draft).dot(new Vector3(...cut.draft.center));
            setReadout(`A ${Math.max(0, bounds.max.z-z).toFixed(2)} mm · B ${Math.max(0, z-bounds.min.z).toFixed(2)} mm`);
          } else setReadout(rotation ? `${handle.toUpperCase()} 0°` : '');
        }
        setHover(event.shiftKey && !event.buttons && !event.metaKey && !event.ctrlKey && !event.altKey ? pick(event) : null);
        return;
      }
      if (event.pointerId !== drag.id) return;
      event.stopImmediatePropagation();
      drag.moved ||= Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 4;
      if (!drag.moved) return;
      const { pose, axis, from, plane, kind } = drag;
      const center = new Vector3(...pose.center);
      const point = pointerRay(event).intersectPlane(plane, new Vector3());
      if (kind === 'line') {
        if (!point || Math.hypot(event.clientX - drag.x, event.clientY - drag.y) <= 4) return;
        drag.end = point;
        setLine([from, point]);
      } else if (['translate','plane','move-x','move-y'].includes(kind)) {
        const facing = Math.abs(camera.getWorldDirection(new Vector3()).dot(axis));
        const distance = point && facing < 0.999 ? point.sub(from).dot(axis)
          : (drag.y - event.clientY) * drag.radius * 2 / canvas.clientHeight;
        cut.update({ center: center.addScaledVector(axis, event.shiftKey ? Math.round(distance) : distance).toArray() });
        if (cut.draft && cut.target) {
          const bounds = cut.target.boundsAt(pose.rotation), z = normalOf(pose).dot(new Vector3(...cut.draft.center));
          setReadout(`A ${Math.max(0,bounds.max.z-z).toFixed(2)} mm · B ${Math.max(0,z-bounds.min.z).toFixed(2)} mm`);
        }
      } else {
        const a = from.clone().sub(center).normalize(), b = point?.clone().sub(center).normalize();
        let angle = b && Math.abs(pointerRay(event).direction.dot(axis)) > 0.05
          ? Math.atan2(axis.dot(a.clone().cross(b)), a.dot(b)) : (event.clientX-drag.x + drag.y-event.clientY) * 0.012;
        const radial = point?.distanceTo(center) ?? 0, arm = cut.target!.solidRadius/2;
        const step = radial >= arm*0.85/3 && radial <= arm*0.85*2/3 ? Math.PI/4 : radial >= arm*0.85 && radial <= arm*1.15 ? Math.PI/36 : 0;
        if (step) angle = Math.round(angle / step) * step;
        setReadout(`${kind.toUpperCase()} ${(angle*180/Math.PI).toFixed(1)}°`);
        cut.update({ rotation: rotationOf(new Quaternion().setFromAxisAngle(axis, angle).multiply(quaternionOf(pose))) });
      }
    };
    const finish = (cancel: boolean, label?: string) => {
      if (!drag) return;
      const id = drag.id;
      drag = null;
      setRotationStart(null); setRotationAxis(null);
      setLine(null); setReadout('');
      cut.finish(cancel, label); scene.releaseExternalPointer();
      if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    };
    const up = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.id) return;
      move(event);
      if (drag.vertex && !drag.moved && event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
        const { vertex, pose } = drag;
        cut.move(vertex.clone().sub(new Vector3(...pose.center)).dot(normalOf(pose)), pose, 'Snap cut plane to vertex');
        event.stopImmediatePropagation();
        finish(false, 'Snap cut plane to vertex');
        return;
      }
      if (drag.kind === 'line' && event.shiftKey && drag.end && cut.target) {
        const drawn = drawnPlane(cut.target.initial, drag.from, drag.end, camera.getWorldDirection(new Vector3()));
        if (drawn) cut.update(drawn);
      }
      if (!drag.moved && drag.canFlip) { cut.flip(); event.stopImmediatePropagation(); finish(false, 'Flip cut plane'); return; }
      event.stopImmediatePropagation(); finish(false);
    };
    const cancel = () => { finish(true); };
    const clearHover = () => { pointer = null; setHover(null); };
    const blur = () => { clearHover(); cancel(); };
    const keyDown = (event: KeyboardEvent) => {
      if (event.key === 'Shift' && !event.repeat && !event.altKey && !event.ctrlKey && !event.metaKey &&
          !cut.editor && !drag && pointer && !pointer.buttons) setHover(pick(pointer));
    };
    const keyUp = (event: KeyboardEvent) => {
      if (event.key !== 'Shift' || event.shiftKey) return;
      setHover(null);
      if (drag?.kind === 'line') cancel();
    };
    window.addEventListener('keydown', keyDown);
    window.addEventListener('keyup', keyUp);
    window.addEventListener('blur', blur);
    const leave = () => { clearHover(); if (!drag) { setRotationAxis(null); setReadout(''); } };
    canvas.addEventListener('pointerleave', leave);
    canvas.addEventListener('pointerdown', down, true);
    canvas.addEventListener('pointermove', move, true);
    canvas.addEventListener('pointerup', up, true);
    canvas.addEventListener('pointercancel', cancel, true);
    canvas.addEventListener('lostpointercapture', cancel);
    return () => {
      cancel();
      window.removeEventListener('keydown', keyDown);
      window.removeEventListener('keyup', keyUp);
      window.removeEventListener('blur', blur);
      canvas.removeEventListener('pointerleave', leave);
      canvas.removeEventListener('pointerdown', down, true);
      canvas.removeEventListener('pointermove', move, true);
      canvas.removeEventListener('pointerup', up, true);
      canvas.removeEventListener('pointercancel', cancel, true);
      canvas.removeEventListener('lostpointercapture', cancel);
    };
  }, [active, camera, gl, cut, scene, vertices]);
  if (!active || !draft || !target) return null;
  const r = target.solidRadius/2;
  const scalePose = rotationStart ?? draft;
  return <>
    {!draft.groove && <CutPieceViewport cut={cut}/>}
    {draft.groove && <CutGrooveViewport cut={cut}/>}
    <CutPreview cut={cut} target={target} pose={draft} revision={cut.revision} volumes={volumes}/>
    {!cut.editor && hover && <ScreenMarker position={hover.toArray()} color="#72e8ff"/>}
    {!cut.editor && readout && <Html position={draft.center} style={{ pointerEvents: 'none' }}><span className="whitespace-nowrap rounded bg-popover px-2 py-1 text-xs text-popover-foreground">{readout}</span></Html>}
    {line && <Line points={line} color="white" depthTest={false} renderOrder={10} />}
    {rotationAxis && !cut.editor && !line &&
      <group position={scalePose.center} quaternion={quaternionOf(scalePose)}>
        <lineSegments name="Cut rotation scale" geometry={ticks} scale={r}
          rotation={rotationAxis === 'x' ? [0,Math.PI/2,0] : rotationAxis === 'y' ? [Math.PI/2,0,0] : [0,0,0]}
          raycast={() => {}} renderOrder={5}>
          <lineBasicMaterial color="white" depthTest={false}/>
        </lineSegments>
      </group>}
    <group visible={!line && !cut.editor} ref={group} position={draft.center} quaternion={quaternionOf(draft)}>
    {draft.groove ? <CutGrooveSurface cut={cut}/> : <mesh userData={{ cutHandle: 'plane' }} renderOrder={2}><planeGeometry args={[target.radius*2,target.radius*2]}/>
      <meshBasicMaterial transparent opacity={0.18} color="#68b4ed" depthWrite={false} side={DoubleSide}/></mesh>}
    <mesh position={[0,0,r*0.52]} rotation={[Math.PI/2,0,0]} userData={{ cutHandle: 'translate' }} renderOrder={4}>
      <cylinderGeometry args={[r*0.018,r*0.018,r,12]}/><meshBasicMaterial color="#2898ed" depthTest={false}/></mesh>
    <mesh position={[0,0,r]} rotation={[Math.PI/2,0,0]} userData={{ cutHandle: 'translate' }} renderOrder={4}>
      <coneGeometry args={[r*0.065,r*0.18,16]}/><meshBasicMaterial color="#2898ed" depthTest={false}/></mesh>
    {draft.groove && <>
      {(['move-x','move-y'] as const).filter(handle => handle === 'move-x' || draft.groove!.angle > 0).map(handle => {
        const x = handle === 'move-x', distance = r*0.75, color = x ? '#d75042' : '#429855';
        const end: [number,number,number] = [x ? distance : 0, x ? 0 : distance, 0];
        return <group key={handle}>
          <Line points={[[0,0,0],end]} color={color} depthTest={false} renderOrder={4}/>
          <mesh position={end} userData={{ cutHandle: handle }} renderOrder={5}>
            <boxGeometry args={[r*.095,r*.095,r*.095]}/><meshBasicMaterial color={color} depthTest={false}/>
          </mesh>
        </group>;
      })}
      <mesh position={[0,-r*1.75,0]} userData={{ cutHandle:'z' }} renderOrder={5}>
        <sphereGeometry args={[r*.065,16,12]}/><meshBasicMaterial color="#2898ed" depthTest={false}/>
      </mesh>
    </>}
    {(['x','y'] as const).map(axis => <mesh key={axis} rotation={axis === 'x' ? [0,Math.PI/2,0] : [Math.PI/2,0,0]}
      userData={{ cutHandle: axis }} renderOrder={3}>
      <torusGeometry args={[r*0.85,r*0.035,8,80]}/>
      <meshBasicMaterial color={axis === 'x' ? '#d75042' : '#429855'} depthTest={false}/></mesh>)}
  </group></>;
}
