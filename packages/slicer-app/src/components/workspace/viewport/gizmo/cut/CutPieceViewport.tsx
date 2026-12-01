import { useFrame, useThree } from '@react-three/fiber';
import { useEffect, useMemo, useRef, useState } from 'react';
import { BufferGeometry, BufferAttribute, DoubleSide, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three';
import { acceleratedRaycast } from 'three-mesh-bvh';
import { usePlatform } from '@orca/platform-contract';
import type { CutPiecesResult } from '@slicer/client';
import { onViewportRightClick } from '../../viewportRightClick';
import { pickTopmostModelVolume } from '../../viewportPicking';
import { attachBoundsTree, disposeBVHGeometry, type BVHBufferGeometry } from '../../GLVolume';
import { normalOf, type CutSession } from './CutSession';

export function buildPieceMeshes(result: Extract<CutPiecesResult, { ok: true }>, pickable = true) {
  let offset = 0;
  return result.pieces.map(piece => {
    const end = offset + 9 * piece.triangles;
    const coordinates = result.positions.subarray(offset, end);
    offset = end;
    const geometry = new BufferGeometry().setAttribute('position', new BufferAttribute(coordinates, 3));
    if (pickable) attachBoundsTree(geometry);
    const material = new MeshBasicMaterial({ side: DoubleSide, transparent: true, opacity: 0.85, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    const mesh = new Mesh(geometry, material);
    mesh.raycast = pickable ? acceleratedRaycast : () => {};
    mesh.userData.piece = piece;
    mesh.renderOrder = 2;
    return mesh;
  });
}

export function CutPieceViewport({ cut }: { cut: CutSession }) {
  const { runtime } = usePlatform();
  const getScene = useThree(state => state.get);
  const target = cut.target!, draft = cut.draft!, revision = cut.revision;
  const group = draft.grouping;
  const center = group?.center ?? draft.center, rotation = group?.rotation ?? draft.rotation;
  const source = useMemo(() => ({ center, rotation, objectId: target.objectId, instanceId: target.instanceId }),
    [center, rotation, target]);
  const [meshes, setMeshes] = useState<ReturnType<typeof buildPieceMeshes>>([]);
  const loader = useRef<(() => Promise<ReturnType<typeof buildPieceMeshes>>) | null>(null);
  const editing = !!cut.editor;
  const assigned = !!group || editing;
  const view = useMemo(() => new Vector3(), []);
  const pose = cut.previewDraft!;
  const normal = useMemo(() => normalOf(pose), [pose.rotation]);
  const flipped = normal.dot(normalOf(source)) < 0;
  useFrame(({ camera }) => {
    const front = camera.getWorldDirection(view).dot(normal) < 0.05;
    for (const mesh of meshes) mesh.visible = !editing || mesh.userData.showUpper !== front;
  });
  useEffect(() => {
    let active = true, owned: ReturnType<typeof buildPieceMeshes> = [];
    let pending: Promise<typeof owned> | undefined;
    setMeshes([]);
    const load = () => {
      if (revision === null) return Promise.resolve([]);
      pending ??= runtime.getCutPieces({ ...source, revision }).then(result => {
        if (!active || !result.ok) return [];
        owned = buildPieceMeshes(result);
        cut.setPieces(source, result.pieces);
        setMeshes(owned);
        return owned;
      }).catch(() => []);
      return pending;
    };
    loader.current = load;
    const canvas = getScene().gl.domElement;
    const removeRightClick = onViewportRightClick(canvas, event => {
      if (!cut.target || cut.editor || cut.draft?.groove || cut.draft?.asParts ||
          event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
      const state = getScene();
      const rect = canvas.getBoundingClientRect();
      const volume = pickTopmostModelVolume(state, { x: event.clientX - rect.left, y: event.clientY - rect.top });
      if (volume?.buffer.instanceId !== cut.target.instanceId) return false;
      if (cut.busy) return true;
      const ray = state.raycaster.ray.clone();
      void load().then(parts => {
        if (!active) return;
        const picker = new Raycaster(ray.origin, ray.direction);
        picker.firstHitOnly = true;
        const hit = picker.intersectObjects(parts, false)[0];
        if (hit) cut.togglePiece(source, hit.object.userData.piece.id);
      });
      return true;
    });
    return () => {
      active = false; removeRightClick(); loader.current = null;
      if (pending) void runtime.releaseCutPieces().catch(() => {});
      for (const mesh of owned) { disposeBVHGeometry(mesh.geometry as BVHBufferGeometry); mesh.material.dispose(); }
    };
  }, [source, runtime, revision, cut, getScene]);
  useEffect(() => { if (assigned) void loader.current?.(); }, [assigned, source, revision]);
  if (!assigned) return null;
  return <>{meshes.map(mesh => {
    const { id, upper } = mesh.userData.piece;
    mesh.userData.showUpper = (upper !== flipped) !== !!group?.toggled.includes(id);
    mesh.material.color.set(mesh.userData.showUpper ? '#28a5d5' : '#e98536');
    mesh.material.opacity = editing ? 1 : 0.85;
    mesh.material.transparent = !editing;
    // Only the overlay needs an offset from the source model. Biasing an opaque
    // cap towards the camera occludes thin dowel markers at oblique angles.
    mesh.material.polygonOffset = !editing;
    mesh.material.depthWrite = editing;
    return <primitive key={mesh.uuid} object={mesh}/>;
  })}</>;
}
