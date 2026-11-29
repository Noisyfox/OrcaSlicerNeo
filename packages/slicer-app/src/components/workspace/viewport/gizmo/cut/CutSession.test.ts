import { describe, expect, it } from 'vitest';
import { Box3, Vector3 } from 'three';
import { drawnPlane, normalOf, type CutPose } from './CutSession';

describe('Shift-drag cut line', () => {
  const pose: CutPose = { center: [1, 2, 3], rotation: [1,0,0,0,1,0,0,0,1] };
  it('places a vertical cut through the screen line and preserves the projected center', () => {
    const a = new Vector3(10,5,3), b = new Vector3(10,-8,3), view = new Vector3(0,0,-1);
    const plane = drawnPlane(pose, a, b, view)!;
    expect(plane.center).toEqual([10,2,3]);
    const n = normalOf(plane);
    expect(n.x).toBeCloseTo(1);
    expect(n.dot(view)).toBeCloseTo(0);
    expect(n.dot(a.clone().sub(new Vector3(...plane.center)))).toBeCloseTo(0);
  });
  it('ignores a zero-length line', () => {
    expect(drawnPlane(pose, new Vector3(), new Vector3(), new Vector3(0,0,-1))).toBeNull();
  });
});

it('restores reassignment with its plane and preserves grouping through an in-plane shift or flip', async () => {
  const { CutSession } = await import('./CutSession');
  const cut = new CutSession(() => {});
  const pose: CutPose = { center: [0,0,0], rotation: [1,0,0,0,1,0,0,0,1] };
  cut.open({ initial: pose, objectId: 1, instanceId: 2, boundsAt: () => new Box3(new Vector3(-20,-20,-20), new Vector3(20,20,20)), signature: 'cube', radius: 20, solidRadius:16 }, 3);
  cut.togglePiece(pose, 2); cut.update({ center: [3,0,0] }); cut.flip();
  expect(cut.draft?.grouping?.toggled).toEqual([2]);
  cut.begin(); cut.move(1); cut.move(2); cut.finish();
  expect(cut.draft?.grouping).toBeUndefined();
  cut.navigate('undo');
  expect(cut.draft?.grouping?.toggled).toEqual([2]);
  expect(cut.draft?.center).toEqual([3,0,0]);
  cut.close(false);
});

it('projects confirmed connectors onto a tilted plane and discards only the unconfirmed editor visit', async () => {
  const { CutSession, rotationOf } = await import('./CutSession');
  const { Quaternion } = await import('three');
  const cut = new CutSession(() => {});
  const target = { initial: { center: [0,0,0], rotation: [1,0,0,0,1,0,0,0,1] } as CutPose, boundsAt: () => new Box3(new Vector3(-20,-20,-20), new Vector3(20,20,20)), signature:'ref', objectId:1, instanceId:3, radius:10, solidRadius:8 };
  cut.open(target,2); cut.editConnectors(); cut.addConnector([4,0,0]);
  cut.changeConnector({ type:'dowel' }); cut.validateConnectors(cut.draft!,cut.connectors!,[]); cut.endConnectorEdit(true);
  cut.editConnectors(); cut.addConnector([0,4,0]); cut.endConnectorEdit(false);
  expect(cut.draft?.connectors).toHaveLength(1);
  cut.update({ rotation:rotationOf(new Quaternion().setFromAxisAngle(new Vector3(0,1,0),Math.PI/4)) });
  const position = new Vector3(...cut.connectors![0].position);
  expect(position.dot(normalOf(cut.draft!))).toBeCloseTo(0);
  expect(position.x).toBeCloseTo(2);
  cut.editConnectors(); cut.removeConnectors(true); cut.close(true); cut.open(target,3);
  expect(cut.draft?.connectors?.[0].position).toEqual(position.toArray());
  cut.close(false); cut.open(target,3); expect(cut.connectors).toBeUndefined(); cut.close(false);
});

it('invalidates exact dovetail previews during gestures and accepts only the settled pose', async () => {
  const { CutSession } = await import('./CutSession');
  const { initialGroove,grooveSpacing } = await import('./CutGroovePanel');
  const cut=new CutSession(()=>{});
  const target={ initial:{ center:[0,0,0],rotation:[1,0,0,0,1,0,0,0,1] } as CutPose, boundsAt: () => new Box3(new Vector3(-20,-20,-20), new Vector3(20,20,20)), signature:'target', objectId:1, instanceId:2, radius:24, solidRadius:20 };
  cut.open(target,1); cut.update({groove:{...initialGroove,count:2}});
  const first=cut.grooveKey; cut.setGrooveReply(first); expect(cut.groovePreview?.error).toBeUndefined();
  cut.begin(); cut.move(1); expect(cut.grooveKey).toBe('');
  cut.move(1); cut.finish(); expect(cut.grooveKey).not.toBe(first);
  cut.setGrooveReply(first,'stale'); expect(cut.groovePreview).toBeNull();
  cut.setGrooveReply(cut.grooveKey,'invalid'); expect(cut.groovePreview?.error).toBe('invalid');
  expect(grooveSpacing({...initialGroove,width:4,flankAngle:90,gap:3},20)).toBeCloseTo(7);
  cut.close(false);
});

it('isolates each connector visit, groups gestures and restores the outer history on exit', async () => {
  const { CutSession, useCutHistory } = await import('./CutSession');
  const cut = new CutSession(() => {});
  const initial: CutPose = { center: [0,0,0], rotation: [1,0,0,0,1,0,0,0,1] };
  cut.open({ initial, boundsAt: () => new Box3(new Vector3(-20,-20,-20), new Vector3(20,20,20)), signature: 'cube', objectId: 1, instanceId: 2, radius: 5, solidRadius: 4 }, 1);
  cut.editConnectors();
  cut.addConnector([0,0,0]);
  cut.changeConnector({ type: 'dowel' });
  cut.validateConnectors(initial, cut.connectors!, []);
  cut.endConnectorEdit(true);
  const confirmed = cut.draft!.connectors!;
  // Leave an outer redo available before opening a fresh visit.
  cut.move(1);
  cut.navigate('undo');
  cut.editConnectors();
  expect(useCutHistory.getState()).toMatchObject({ undo: [], redo: [] });
  cut.navigate('redo');
  expect(cut.draft!.center).toEqual(initial.center);
  cut.removeConnectors(true);
  cut.navigate('undo');
  expect(cut.editor!.items).toBe(confirmed);
  cut.navigate('undo');
  expect(cut.draft!.connectors).toBe(confirmed);
  cut.navigate('redo');
  expect(cut.editor!.items).toEqual([]);
  cut.endConnectorEdit(false);
  expect(cut.connectors).toBe(confirmed);
  expect(useCutHistory.getState()).toMatchObject({ undo: [{ label: 'Confirm connectors' }], redo: [{ label: 'Move cut plane' }] });

  cut.editConnectors();
  cut.beginConnectorChange();
  cut.changeConnector({ position: [1,0,0] });
  cut.changeConnector({ position: [2,0,0] });
  cut.finishConnectorChange();
  cut.navigate('undo');
  expect(cut.editor!.items).toBe(confirmed);
  expect(useCutHistory.getState().undo).toHaveLength(0);
  cut.beginConnectorChange();
  cut.changeConnector({ position: [3,0,0] });
  cut.finishConnectorChange(true);
  expect(cut.connectors).toBe(confirmed);
  expect(useCutHistory.getState().redo).toHaveLength(1);
  cut.addConnector([4,0,0]);
  expect(useCutHistory.getState().redo).toHaveLength(0);
  cut.changeConnector({ depth: 5 });
  cut.validateConnectors(initial, cut.connectors!, []);
  cut.endConnectorEdit(true);
  expect(cut.connectors).toHaveLength(2);
  expect(useCutHistory.getState().redo).toHaveLength(0);
  cut.navigate('undo');
  expect(cut.connectors).toBe(confirmed);
  cut.close(false);
});

it('rejects stale menu entries across branches and connector visits, including repeated operation names', async () => {
  const { CutSession, useCutHistory } = await import('./CutSession');
  const cut = new CutSession(() => {});
  const initial: CutPose = { center: [0,0,0], rotation: [1,0,0,0,1,0,0,0,1] };
  cut.open({ initial, boundsAt: () => new Box3(new Vector3(-20,-20,-20), new Vector3(20,20,20)), signature: 'cube', objectId: 1, instanceId: 2, radius: 5, solidRadius: 4 }, 1);
  cut.move(1);
  cut.move(2);
  const [second, first] = useCutHistory.getState().undo;
  expect(second.label).toBe(first.label);
  cut.navigate('undo', first.id);
  expect(cut.draft?.center).toEqual(initial.center);
  cut.navigate('redo', first.id);
  cut.move(4);
  cut.navigate('redo', second.id);
  expect(cut.draft?.center[2]).toBe(5);

  cut.editConnectors();
  cut.addConnector([0,0,5]);
  cut.beginConnectorChange('Change connector depth');
  cut.changeConnector({ depth: 5 });
  const [pending] = useCutHistory.getState().undo;
  cut.finishConnectorChange();
  cut.navigate('undo', pending.id);
  expect(cut.editor?.items[0].depth).toBe(3);
  cut.endConnectorEdit(false);
  cut.editConnectors();
  cut.addConnector([1,0,5]);
  cut.navigate('undo', pending.id);
  expect(cut.editor?.items).toHaveLength(1);
  cut.close(false);
});
