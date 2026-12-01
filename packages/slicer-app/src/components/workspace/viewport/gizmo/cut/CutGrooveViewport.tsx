import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { BufferGeometry, DoubleSide, Float32BufferAttribute } from 'three';
import { usePlatform } from '@orca/platform-contract';
import type { CutGroove, CutPiecesResult, CutSectionRequest } from '@slicer/client';
import { buildPieceMeshes } from './CutPieceViewport';
import { CutSectionQueue } from './CutSectionQueue';
import { grooveSpacing } from './CutGroovePanel';
import { type CutSession } from './CutSession';
import { useHistoryNavigationStore } from '@/stores/useHistoryNavigationStore';

// Split tapered grooves at each apex so the profile remains closed when a flank ends inside the plane.
function grooveSurface(g: CutGroove, radius: number) {
  const span = 1.125 * radius, halfDepth = g.depth / 2;
  const slope = Math.tan(g.angle * Math.PI / 180);
  const neck = g.width / 2, mouth = neck + g.depth / Math.tan(g.flankAngle * Math.PI / 180);
  const spacing = grooveSpacing(g, radius);
  const rows = [-span, span, ...[neck / slope, mouth / slope].filter(y => y > -span && y < span)].sort((a,b) => a-b);
  const count = Math.min(100, Math.max(1, Math.floor(g.count)));
  const positions: number[] = [], indices: number[] = [];
  for (let i = 0; i < count; i++) {
    const x = (i - (count-1)/2)*spacing;
    const left = i ? -spacing/2 : -Math.max(radius*.75, neck + span*slope, mouth + span*slope);
    const edge = i+1 === count ? Math.max(radius*.75, neck + span*slope, mouth + span*slope) : spacing/2;
    let prev = -1;
    for (const y of rows) {
      const n = Math.max(0, neck-y*slope), m = Math.max(0, mouth-y*slope);
      const low = slope > 0 && m === 0 && n === 0 ? halfDepth : -halfDepth;
      const base = positions.length / 3;
      for (const [dx,z] of [[left,halfDepth],[-n,halfDepth],[-m,low],[m,low],[n,halfDepth],[edge,halfDepth]]) positions.push(x+dx,y,z);
      if (prev >= 0) for (let j=0; j<5; j++) indices.push(prev+j,prev+j+1,base+j,base+j,prev+j+1,base+j+1);
      prev = base;
    }
  }
  const geometry = new BufferGeometry();
  if (positions.every(Number.isFinite)) {
    geometry.setAttribute('position', new Float32BufferAttribute(positions,3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
  } else geometry.setAttribute('position', new Float32BufferAttribute([],3));
  return geometry;
}

export function CutGrooveSurface({ cut }: { cut: CutSession }) {
  const groove = cut.draft!.groove!, radius = cut.target!.solidRadius;
  const surface = useMemo(() => grooveSurface(groove, radius), [groove, radius]);
  useEffect(() => () => surface.dispose(), [surface]);
  return <mesh name="Dovetail surface" userData={{ cutHandle: 'plane' }} geometry={surface} renderOrder={2}>
    <meshStandardMaterial color={cut.groovePreview?.error ? '#f65040' : '#68b4ed'} transparent opacity={0.5} depthWrite={false} side={DoubleSide}/>
  </mesh>;
}

export function CutGrooveViewport({ cut }: { cut: CutSession }) {
  const { runtime } = usePlatform();
  const target = cut.target!, pose = cut.draft!, groove = pose.groove!, revision = cut.revision;
  const historyRevision = useHistoryNavigationStore(s => s.status?.revision);
  const key = historyRevision !== undefined && historyRevision !== revision ? '' : cut.grooveKey;
  const [reply,setReply] = useState<{ key: string; result: CutPiecesResult } | null>(null);
  const queue = useMemo(() => new CutSectionQueue<Extract<CutPiecesResult,{ok:true}>>(q => runtime.getCutPieces(q),
    (k,result) => { setReply({ key:k, result }); cut.setGrooveReply(k, result.ok ? undefined : result.error); }), [cut,runtime]);
  const request = useMemo((): CutSectionRequest | null => key && revision !== null ? {
    objectId:target.objectId, instanceId:target.instanceId, center:pose.center, rotation:pose.rotation, revision, groove,
  } : null, [key,revision,target,pose.center,pose.rotation,groove]);
  useLayoutEffect(() => {
    if (historyRevision !== undefined && historyRevision !== revision && cut.grooveKey)
      cut.setGrooveReply(cut.grooveKey, 'Model changed. Reopen Cut to preview the current geometry.');
    else if (request) queue.request(request,key);
    return () => queue.clear();
  }, [request,key,queue,cut,historyRevision,revision]);
  const meshes = useMemo(() => reply?.key === key && reply.result.ok ? buildPieceMeshes(reply.result, false) : [], [reply,key]);
  useEffect(() => () => meshes.forEach(m => { m.geometry.dispose(); m.material.dispose(); }), [meshes]);
  return <>
    {meshes.map(mesh => {
      const upper = mesh.userData.piece.upper;
      mesh.material.color.set(upper ? '#28a5d5' : '#e98536');
      return <primitive key={mesh.uuid} object={mesh}/>;
    })}
  </>;
}
