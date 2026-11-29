import { Box3, Matrix3, Matrix4, Quaternion, Ray, Vector3 } from 'three';
import { create } from 'zustand';
import type { CutConnector, CutGroove, CutRequest } from '@slicer/client';
import type { GLVolume } from '../../GLVolume';
import { matrixFromTransform } from '../../transformDeltaMath';

export type CutPose = Pick<CutRequest, 'center' | 'rotation'>;
type Draft = CutPose & Pick<CutRequest, 'upper' | 'lower' | 'asParts' | 'grouping' | 'connectors' | 'groove'>;
type ConnectorLayout = { items: CutConnector[]; selected: number };
type ConnectorVisit = {
  layout: ConnectorLayout;
  past: ConnectorLayout[];
  future: ConnectorLayout[];
  start: ConnectorLayout | null;
};
function stepHistory<T>(past: T[], future: T[], current: T, direction: 'undo' | 'redo') {
  const [from, to] = direction === 'undo' ? [past, future] : [future, past];
  const previous = from.pop();
  if (previous !== undefined) to.push(current);
  return previous;
}

export interface CutTarget {
  objectId: number;
  instanceId: number;
  signature: string;
  initial: CutPose;
  radius: number;
  solidRadius: number;
}

export function cutTarget(selected: readonly GLVolume[], all: readonly GLVolume[], solidIds?: ReadonlySet<number>): CutTarget | null {
  const first = selected[0]?.buffer;
  if (!first || selected.some(v => v.kind !== 'model' || v.buffer.instanceId !== first.instanceId)) return null;
  const parts = all.filter(v => v.kind === 'model' && v.buffer.instanceId === first.instanceId);
  if (parts.length !== selected.length) return null;
  const bounds = new Box3(), solids = new Box3();
  const signature = parts.map(part => {
    const box = part.getWorldBounds();
    bounds.union(box);
    if (!solidIds || solidIds.has(part.buffer.volumeId)) solids.union(box);
    return [part.buffer.volumeId, part.geometry.uuid, ...matrixFromTransform(part.instanceTransform).elements,
      ...matrixFromTransform(part.volumeTransform).elements].join(',');
  }).join(';');
  if (bounds.isEmpty()) return null;
  return { objectId: first.objectId, instanceId: first.instanceId, signature,
    initial: { center: bounds.getCenter(new Vector3()).toArray(), rotation: [1,0,0,0,1,0,0,0,1] },
    solidRadius: solids.getSize(new Vector3()).length()/2,
    radius: Math.max(2, bounds.getSize(new Vector3()).length() * 0.6) };
}

export const normalOf = (pose: CutPose) => new Vector3().fromArray(pose.rotation, 6);
export function sameCutPlane(a: CutPose, b: CutPose) {
  const normal = normalOf(a);
  return Math.abs(Math.abs(normal.dot(normalOf(b))) - 1) < 1e-8 &&
    Math.abs(normal.dot(new Vector3(...a.center).sub(new Vector3(...b.center)))) < 1e-6;
}
export const quaternionOf = (pose: CutPose) => new Quaternion().setFromRotationMatrix(
  new Matrix4().setFromMatrix3(new Matrix3().fromArray(pose.rotation)));
export const rotationOf = (q: Quaternion): CutPose['rotation'] =>
  new Matrix3().setFromMatrix4(new Matrix4().makeRotationFromQuaternion(q)).toArray();

/** Shift-drag defines the plane through the drawn line, parallel to the
 * viewing direction. Keep the old center's projection onto that plane. */
export function drawnPlane(pose: CutPose, from: Vector3, to: Vector3, view: Vector3): CutPose | null {
  const n = to.clone().sub(from).cross(view).normalize();
  if (!n.lengthSq()) return null;
  const center = new Vector3(...pose.center);
  center.addScaledVector(n, from.clone().sub(center).dot(n));
  return { center: center.toArray(), rotation: rotationOf(new Quaternion().setFromUnitVectors(new Vector3(0,0,1), n)) };
}

export const useCutHistory = create<{ session: CutSession | null; undo: boolean; redo: boolean }>(
  () => ({ session: null, undo: false, redo: false }));

export class CutSession {
  target: CutTarget | null = null;
  draft: Draft | null = null;
  revision: number | null = null;
  busy = false;
  private grooveReply: { key: string; error?: string } | null = null;
  get gestureActive() { return this.start !== null; }
  get grooveKey() {
    const draft = this.draft;
    return draft?.groove && this.target && this.revision !== null && !this.gestureActive ?
      JSON.stringify([this.target.signature, this.revision, draft.center, draft.rotation, draft.groove]) : '';
  }
  get groovePreview() { return this.grooveReply?.key === this.grooveKey ? this.grooveReply : null; }
  setGrooveReply(key: string, error?: string) {
    if (key === this.grooveKey) { this.grooveReply = { key, error }; this.emit(); }
  }
  private connectorVisit: ConnectorVisit | null = null;
  get editor() { return this.connectorVisit?.layout ?? null; }
  private validation: { pose: CutPose; grouping: Draft['grouping']; list: CutConnector[]; invalid: number[] } | null = null;
  get connectors() { return this.editor?.items ?? this.draft?.connectors; }
  get invalidConnectors() {
    const v = this.validation;
    return v && v.list === this.connectors && v.pose.center === this.draft?.center &&
      v.pose.rotation === this.draft.rotation && v.grouping === this.draft.grouping ? v.invalid : null;
  }
  get connectorsReady() { return !this.connectors?.length || this.invalidConnectors?.length === 0; }
  validateConnectors(pose: CutPose, list: CutConnector[], invalid: number[]) {
    if (this.connectors !== list || pose.center !== this.draft?.center || pose.rotation !== this.draft?.rotation) return;
    this.validation = { pose, grouping: this.draft.grouping, list, invalid }; this.emit();
  }
  editConnectors() {
    if (!this.draft || this.start || this.connectorVisit || this.draft.asParts || this.draft.groove || this.busy ||
        this.draft.upper === 'discard' || this.draft.lower === 'discard') return;
    this.connectorVisit = {
      layout: { items: this.draft.connectors ?? [], selected: 0 },
      past: [], future: [], start: null,
    };
    this.notify();
  }
  selectConnector(index: number) {
    const visit = this.connectorVisit;
    if (visit && visit.layout.items[index]) {
      visit.layout = { ...visit.layout, selected: index };
      this.emit();
    }
  }
  private setConnectorLayout(layout: ConnectorLayout) {
    const visit = this.connectorVisit;
    if (!visit) return;
    if (!visit.start) {
      visit.past.push(visit.layout);
      visit.future = [];
    }
    visit.layout = layout;
    this.notify();
  }
  beginConnectorChange() {
    const visit = this.connectorVisit;
    if (visit && !visit.start) visit.start = visit.layout;
  }
  finishConnectorChange(cancel = false) {
    const visit = this.connectorVisit;
    if (!visit?.start) return;
    const start = visit.start;
    visit.start = null;
    if (cancel || JSON.stringify(start.items) === JSON.stringify(visit.layout.items)) {
      visit.layout = start;
    } else {
      visit.past.push(start);
      visit.future = [];
    }
    this.notify();
  }
  addConnector(position: CutConnector['position']) {
    if (!this.editor) return;
    const { items, selected } = this.editor;
    const template = items[selected] ?? { type: 'plug', shape: 'circle', style: 'prism',
      diameter: 4, depth: 3, diameterTolerance: 0.2, depthTolerance: 0.1, angle: 0 } as const;
    this.setConnectorLayout({ selected: items.length, items: [...items, { ...template, position }] });
  }
  changeConnector(patch: Partial<CutConnector>) {
    if (!this.editor) return;
    const { selected, items } = this.editor;
    const current = items[selected];
    if (!current) return;
    const changed = { ...current, ...patch };
    if (JSON.stringify(changed) === JSON.stringify(current)) return;
    const next = items.slice();
    next[selected] = changed;
    this.setConnectorLayout({ selected, items: next });
  }
  removeConnectors(all: boolean) {
    if (!this.editor?.items.length) return;
    const { items, selected } = this.editor;
    const next = all ? [] : items.filter((_, i) => i !== selected);
    this.setConnectorLayout({ items: next, selected: Math.max(0, Math.min(selected, next.length - 1)) });
  }
  endConnectorEdit(confirm: boolean) {
    if (!this.editor || (confirm && !this.connectorsReady)) return;
    const { items } = this.editor;
    this.connectorVisit = null;
    if (confirm) this.update({ connectors: items.length ? items : undefined });
    this.notify();
  }
  pickPiece: ((ray: Ray) => void) | null = null;
  togglePiece(pose: CutPose, id: number) {
    const draft = this.draft;
    if (!draft || draft.asParts || draft.groove || !sameCutPlane(draft, pose)) return;
    const group = draft.grouping ?? { center: pose.center, rotation: pose.rotation, toggled: [] };
    const toggled = group.toggled.includes(id) ? group.toggled.filter(value => value !== id) : [...group.toggled, id];
    this.update({ grouping: toggled.length ? { ...group, toggled } : undefined });
  }
  private past: Draft[] = [];
  private future: Draft[] = [];
  private start: Draft | null = null;
  private remembered: { signature: string; pose: CutPose; connectors?: CutConnector[]; groove?: CutGroove } | null = null;
  constructor(private readonly emit: () => void) {}

  open(target: CutTarget, revision: number | null) {
    this.target = target;
    this.revision = revision;
    const pose = this.remembered?.signature === target.signature ? this.remembered.pose : target.initial;
    this.connectorVisit = null; this.validation = null; this.grooveReply = null;
    this.draft = { ...pose, groove: this.remembered?.signature === target.signature ? this.remembered.groove : undefined, connectors: this.remembered?.signature === target.signature ? this.remembered.connectors : undefined, upper: 'place', lower: 'keep', asParts: false };
    this.past = []; this.future = []; this.start = null;
    this.notify();
  }
  close(remember = true) {
    if (!this.target || !this.draft) return;
    const { center, rotation } = this.start ?? this.draft;
    this.remembered = remember ? { signature: this.target.signature, pose: { center, rotation }, connectors: (this.start ?? this.draft).connectors, groove: (this.start ?? this.draft).groove } : null;
    this.connectorVisit = null; this.validation = null; this.grooveReply = null;
    this.target = null; this.draft = null; this.start = null;
    this.past = []; this.future = [];
    this.notify();
  }
  private notify() {
    const visit = this.connectorVisit;
    const pending = !!visit?.start && visit.start.items !== visit.layout.items;
    useCutHistory.setState({ session: this.draft ? this : null,
      undo: !this.busy && (pending || (visit?.past ?? this.past).length > 0),
      redo: !this.busy && !pending && (visit?.future ?? this.future).length > 0 });
    this.emit();
  }
  begin() { if (this.draft && !this.busy && !this.start) { this.start = this.draft; this.grooveReply = null; this.emit(); } }
  update(patch: Partial<Draft>) {
    if (!this.draft || this.busy || this.connectorVisit) return;
    const next = { ...this.draft, ...patch };
    if (next.connectors?.length && (next.center !== this.draft.center || next.rotation !== this.draft.rotation)) {
      const n = normalOf(next), center = new Vector3(...next.center);
      next.connectors = next.connectors.map(c => {
        const pos = new Vector3(...c.position);
        return { ...c, position: pos.addScaledVector(n, center.clone().sub(pos).dot(n)).toArray() };
      });
    }
    if (next.grouping && (next.asParts || !sameCutPlane(next, next.grouping))) delete next.grouping;
    if (next.asParts && (next.upper === 'discard' || next.lower === 'discard')) {
      if (next.upper === 'discard') next.upper = 'keep';
      if (next.lower === 'discard') next.lower = 'keep';
    }
    if (JSON.stringify(next) === JSON.stringify(this.draft)) return;
    if (!this.start) { this.past.push(this.draft); this.future = []; }
    if (next.groove !== this.draft.groove || next.center !== this.draft.center || next.rotation !== this.draft.rotation)
      this.grooveReply = null;
    this.draft = next;
    this.notify();
  }
  finish(cancel = false) {
    if (!this.start || !this.draft) return;
    if (cancel) this.draft = this.start;
    else if (JSON.stringify(this.start) !== JSON.stringify(this.draft)) { this.past.push(this.start); this.future = []; }
    this.start = null;
    this.notify();
  }
  navigate(direction: 'undo' | 'redo') {
    if (!this.draft || this.busy || this.start) return;
    const visit = this.connectorVisit;
    if (visit) {
      this.finishConnectorChange();
      const layout = stepHistory(visit.past, visit.future, visit.layout, direction);
      if (!layout) return;
      visit.layout = layout;
    } else {
      const draft = stepHistory(this.past, this.future, this.draft, direction);
      if (!draft) return;
      this.grooveReply = null;
      this.draft = draft;
    }
    this.notify();
  }
  move(distance: number, pose: CutPose | null = this.draft) {
    if (pose) this.update({ center: new Vector3(...pose.center).addScaledVector(normalOf(pose), distance).toArray() });
  }
  flip() {
    if (this.draft) this.update({ rotation: rotationOf(quaternionOf(this.draft)
      .multiply(new Quaternion().setFromAxisAngle(new Vector3(1,0,0), Math.PI))) });
  }
  setRevision(target: CutTarget, revision: number) {
    if (this.target === target && this.revision === null) { this.revision = revision; this.notify(); }
  }
  setBusy(value: boolean) { this.busy = value; this.notify(); }
}
