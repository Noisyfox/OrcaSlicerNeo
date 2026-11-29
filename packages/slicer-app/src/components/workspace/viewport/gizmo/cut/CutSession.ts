import { Box3, Matrix3, Matrix4, Quaternion, Ray, Vector3 } from 'three';
import { checkpoint, CutEditHistory, type CutCheckpoint, type CutEdit } from './CutEditHistory';
import type { HistoryNavigationDirection } from '@/history/historyNavigation';
import { create } from 'zustand';
import type { CutSection } from './cutSectionContains';
import type { CutConnector, CutGroove, CutRequest } from '@slicer/client';
import type { BoxRect } from '../../boxSelectionMath';
import type { GLVolume } from '../../GLVolume';
import { matrixFromTransform } from '../../transformDeltaMath';

export type CutPose = Pick<CutRequest, 'center' | 'rotation'>;
type Draft = CutPose & Pick<CutRequest, 'upper' | 'lower' | 'asParts' | 'grouping' | 'connectors' | 'groove' | 'snapProfile'>;
type ConnectorSettings = Omit<CutConnector, 'position'>;
const defaultConnector: ConnectorSettings = {
  type: 'plug', shape: 'circle', style: 'prism', diameter: 2.5, depth: 3, diameterTolerance: 0, depthTolerance: 0.1, angle: 0,
};
type ConnectorLayout = { snapProfile?: Draft['snapProfile']; items: CutConnector[]; selected: number[]; template: ConnectorSettings; rotation: CutPose['rotation'] };
type ConnectorVisit = {
  layout: ConnectorLayout;
  history: CutEditHistory<ConnectorLayout>;
  start: CutCheckpoint<ConnectorLayout> | null;
};

export interface CutTarget {
  objectId: number;
  instanceId: number;
  signature: string;
  initial: CutPose;
  radius: number;
  solidRadius: number;
  boundsAt(rotation: CutPose['rotation']): Box3;
}

export function cutTarget(selected: readonly GLVolume[], all: readonly GLVolume[], solidIds?: ReadonlySet<number>): CutTarget | null {
  const first = selected[0]?.buffer;
  if (!first || selected.some(v => v.kind !== 'model' || v.buffer.instanceId !== first.instanceId)) return null;
  const parts = all.filter(v => v.kind === 'model' && v.buffer.instanceId === first.instanceId);
  if (parts.length !== selected.length) return null;
  const solids = new Box3();
  const signature = parts.map(part => {
    const box = part.getWorldBounds();
    if (!solidIds || solidIds.has(part.buffer.volumeId)) solids.union(box);
    return [part.buffer.volumeId, part.geometry.uuid, ...matrixFromTransform(part.instanceTransform).elements,
      ...matrixFromTransform(part.volumeTransform).elements].join(',');
  }).join(';');
  if (solids.isEmpty()) return null;
  const volumes = parts.filter(v => !solidIds || solidIds.has(v.buffer.volumeId));
  let lastRotation: CutPose['rotation'] | undefined;
  let rotatedBounds = solids;
  function boundsAt(rotation: CutPose['rotation']) {
    if (rotation !== lastRotation) {
      const inverse = new Matrix4().setFromMatrix3(new Matrix3().fromArray(rotation).transpose());
      rotatedBounds = new Box3();
      const vertex = new Vector3();
      for (const volume of volumes) {
        const matrix = inverse.clone().multiply(matrixFromTransform(volume.instanceTransform)).multiply(matrixFromTransform(volume.volumeTransform));
        const points = volume.geometry.getAttribute('position');
        for (let i = 0; i < points.count; i++) rotatedBounds.expandByPoint(vertex.fromBufferAttribute(points, i).applyMatrix4(matrix));
      }
      lastRotation = rotation;
    }
    return rotatedBounds;
  }
  return { objectId: first.objectId, instanceId: first.instanceId, signature,
    boundsAt, initial: { center: solids.getCenter(new Vector3()).toArray(), rotation: [1,0,0,0,1,0,0,0,1] },
    solidRadius: solids.getSize(new Vector3()).length()/2,
    radius: Math.max(2, solids.getSize(new Vector3()).length() * 0.6) };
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

export const useCutHistory = create<{ session: CutSession | null; undo: readonly CutEdit[]; redo: readonly CutEdit[] }>(
  () => ({ session: null, undo: [], redo: [] }));

export class CutSession {
  target: CutTarget | null = null;
  draft: Draft | null = null;
  revision: number | null = null;
  grooveDepth = 1;
  savedGroove?: CutGroove;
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
  connectorAt: ((x: number, y: number) => number | null) | null = null;
  selectionRect: BoxRect | null = null;
  setSelectionRect(rect: BoxRect | null) { this.selectionRect = rect; this.emit(); }
  private connectorVisit: ConnectorVisit | null = null;
  get editor() { return this.connectorVisit?.layout ?? null; }
  get previewDraft() {
    return this.draft && this.editor && this.editor.rotation !== this.draft.rotation
      ? { ...this.draft, rotation: this.editor.rotation } : this.draft;
  }
  get snapProfile() { return this.editor?.snapProfile ?? this.draft?.snapProfile; }
  private validation: { snapProfile?: Draft['snapProfile']; pose: CutPose; grouping: Draft['grouping']; list: CutConnector[]; invalid: number[] } | null = null;
  get connectors() { return this.editor?.items ?? this.draft?.connectors; }
  get invalidConnectors() {
    const v = this.validation;
    return v && v.snapProfile === this.snapProfile && v.list === this.connectors && v.pose.center === this.draft?.center &&
      v.pose.rotation === this.previewDraft?.rotation && v.grouping === this.draft.grouping ? v.invalid : null;
  }
  get connectorsReady() { return !this.connectors?.length || this.invalidConnectors?.length === 0; }
  validateConnectors(pose: CutPose & Pick<Draft, 'grouping' | 'snapProfile'>, list: CutConnector[], invalid: number[]) {
    if (this.connectors !== list || pose.center !== this.draft?.center || pose.rotation !== this.previewDraft?.rotation ||
        pose.grouping !== this.draft?.grouping || pose.snapProfile !== this.snapProfile) return;
    this.validation = { snapProfile: pose.snapProfile, pose, grouping: pose.grouping, list, invalid }; this.emit();
  }
  private sectionReply: { pose: CutPose; grouping: Draft['grouping']; section: CutSection } | null = null;
  setSection(pose: CutPose, grouping: Draft['grouping'], section: CutSection) {
    this.sectionReply = { pose, grouping, section };
    this.emit();
  }
  get section() {
    const r = this.sectionReply, d = this.previewDraft;
    return d && r && r.pose.center === d.center && r.pose.rotation === d.rotation && r.grouping === d.grouping ? r.section : null;
  }
  private pieceSides: { pose: CutPose; pieces: { id: number; upper: boolean }[] } | null = null;
  setPieces(pose: CutPose, pieces: { id: number; upper: boolean }[]) {
    this.pieceSides = { pose, pieces };
    this.emit();
  }
  get bothGroups() {
    const group = this.draft?.grouping;
    if (!group) return true;
    const info = this.pieceSides;
    if (!info || !sameCutPlane(info.pose, group)) return false;
    const toggled = new Set(group.toggled);
    return new Set(info.pieces.map(p => p.upper !== toggled.has(p.id))).size === 2;
  }
  canPosition(pose: CutPose) {
    if (!this.target || !this.draft) return false;
    const bounds = this.target.boundsAt(pose.rotation);
    const center = new Vector3(...pose.center), z = normalOf(pose).dot(center);
    const initial = new Vector3(...this.target.initial.center);
    return (z < bounds.max.z + 0.5 && z > bounds.min.z - 0.5)
      || center.distanceToSquared(initial) < new Vector3(...this.draft.center).distanceToSquared(initial);
  }
  editConnectors() {
    if (!this.draft || !this.bothGroups || this.start || this.connectorVisit || this.draft.asParts || this.draft.groove || this.busy ||
        this.draft.upper === 'discard' || this.draft.lower === 'discard') return;
    this.connectorVisit = {
      layout: { snapProfile: this.draft.snapProfile, items: this.draft.connectors ?? [], selected: this.draft.connectors?.length ? [0] : [], template: this.draft.connectors?.[0] ?? defaultConnector, rotation: this.draft.rotation },
      history: new CutEditHistory(), start: null,
    };
    this.notify();
  }
  selectConnectors(indices: number[], mode: 'replace' | 'add' | 'remove' = 'replace') {
    const visit = this.connectorVisit;
    if (!visit) return;
    const { items, selected, template } = visit.layout;
    const selection = mode === 'remove' ? selected.filter(i => !indices.includes(i))
      : [...new Set([...(mode === 'add' ? selected : []), ...indices.filter(i => !!items[i])])];
    visit.layout = { ...visit.layout, selected: selection, template: items[selection.at(-1)!] ?? template };
    this.emit();
  }
  private setConnectorLayout(layout: ConnectorLayout, label: string) {
    const visit = this.connectorVisit;
    if (!visit) return;
    if (!visit.start) visit.history.record(checkpoint(visit.layout, label));
    visit.layout = layout;
    this.notify();
  }
  beginConnectorChange(label = 'Edit connector') {
    const visit = this.connectorVisit;
    if (visit && !visit.start) visit.start = checkpoint(visit.layout, label);
  }
  finishConnectorChange(cancel = false) {
    const visit = this.connectorVisit;
    if (!visit?.start) return;
    const start = visit.start;
    visit.start = null;
    if (cancel || JSON.stringify(start.state) === JSON.stringify(visit.layout)) {
      visit.layout = start.state;
    } else {
      visit.history.record(start);
    }
    this.notify();
  }
  addConnector(position: CutConnector['position']) {
    if (!this.editor) return;
    const { items, template } = this.editor;
    this.setConnectorLayout({ ...this.editor, selected: [items.length], items: [...items, { ...template, position }] }, 'Add connector');
  }
  changeConnector(patch: Partial<CutConnector>, label = 'Edit connector') {
    if (!this.editor) return;
    const { selected, items, template } = this.editor;
    const next = items.map((item,i) => selected.includes(i) ? { ...item, ...patch } : item);
    const settings = patch.position ? template : { ...template, ...patch };
    const layout = { ...this.editor, items: next, template: settings };
    if (JSON.stringify(layout) !== JSON.stringify(this.editor)) this.setConnectorLayout(layout, label);
  }
  removeConnectors(all: boolean, hit?: number) {
    if (!this.editor) return;
    const { items, selected } = this.editor;
    const next = all ? [] : items.filter((_, i) => hit !== undefined ? i !== hit : !selected.includes(i));
    if (next.length !== items.length) this.setConnectorLayout({ ...this.editor, items: next, selected: [] },
      all ? 'Remove all connectors' : 'Remove connector');
  }
  changeSnapProfile(profile: NonNullable<Draft['snapProfile']>) {
    if (this.editor) this.setConnectorLayout({ ...this.editor, snapProfile: profile }, 'Change Snap profile');
  }
  endConnectorEdit(confirm: boolean) {
    if (!this.editor) return;
    const { items, rotation, snapProfile } = this.editor;
    this.connectorVisit = null;
    if (confirm) this.update({ rotation, snapProfile, connectors: items.length ? items : undefined }, 'Confirm connectors');
    this.notify();
  }
  pickPiece: ((ray: Ray) => void) | null = null;
  togglePiece(pose: CutPose, id: number) {
    const draft = this.draft;
    if (!draft || draft.asParts || draft.groove || !sameCutPlane(draft, pose)) return;
    const group = draft.grouping ?? { center: pose.center, rotation: pose.rotation, toggled: [] };
    const toggled = group.toggled.includes(id) ? group.toggled.filter(value => value !== id) : [...group.toggled, id];
    this.update({ grouping: toggled.length ? { ...group, toggled } : undefined }, 'Reassign cut piece');
  }
  private history = new CutEditHistory<Draft>();
  private start: CutCheckpoint<Draft> | null = null;
  private remembered: { signature: string; pose: CutPose; connectors?: CutConnector[]; snapProfile?: Draft['snapProfile']; groove?: CutGroove } | null = null;
  constructor(private readonly emit: () => void) {}

  open(target: CutTarget, revision: number | null) {
    this.sectionReply = null; this.pieceSides = null;
    if (this.remembered?.signature !== target.signature) this.savedGroove = undefined;
    this.target = target;
    this.revision = revision;
    const saved = this.remembered?.signature === target.signature ? this.remembered : null;
    this.connectorVisit = null; this.validation = null; this.grooveReply = null;
    this.draft = { ...(saved?.pose ?? target.initial), snapProfile: saved?.snapProfile, groove: saved?.groove,
      connectors: saved?.connectors, upper: 'place', lower: 'keep', asParts: false };
    this.history = new CutEditHistory(); this.start = null;
    this.notify();
  }
  close(remember = true) {
    if (!this.target || !this.draft) return;
    const { center, rotation, connectors, groove, snapProfile } = this.start?.state ?? this.draft;
    this.remembered = remember ? { signature: this.target.signature, pose: { center, rotation }, connectors, groove, snapProfile } : null;
    this.connectorVisit = null; this.validation = null; this.grooveReply = null;
    this.target = null; this.draft = null; this.start = null;
    this.history = new CutEditHistory();
    this.notify();
  }
  private notify() {
    const visit = this.connectorVisit;
    const history = visit?.history ?? this.history;
    const pending = visit?.start && visit.start.state !== visit.layout ? visit.start : null;
    const undo = history.entries('undo');
    useCutHistory.setState({ session: this.draft ? this : null,
      undo: this.busy ? [] : pending ? [pending, ...undo] : undo,
      redo: this.busy || pending ? [] : history.entries('redo') });
    this.emit();
  }
  begin(label = 'Edit cut plane') {
    if (this.draft && !this.busy && !this.start) {
      this.start = checkpoint(this.draft, label);
      this.grooveReply = null;
      this.emit();
    }
  }
  update(patch: Partial<Draft>, label = 'Edit cut settings') {
    if (!this.draft || this.busy || this.connectorVisit) return;
    const next = { ...this.draft, ...patch };
    if (patch.center && !this.canPosition(next)) return;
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
    if (!this.start) this.history.record(checkpoint(this.draft, label));
    if (next.groove !== this.draft.groove || next.center !== this.draft.center || next.rotation !== this.draft.rotation)
      this.grooveReply = null;
    if (this.draft.groove || next.groove) this.savedGroove = next.groove ?? this.draft.groove;
    this.draft = next;
    this.notify();
  }
  finish(cancel = false, label?: string) {
    if (!this.start || !this.draft) return;
    if (cancel) this.draft = this.start.state;
    else if (JSON.stringify(this.start.state) !== JSON.stringify(this.draft)) {
      this.history.record({ ...this.start, label: label ?? this.start.label });
    }
    this.start = null;
    this.notify();
  }
  navigate(direction: HistoryNavigationDirection, id?: string) {
    if (!this.draft || this.busy || this.start) return;
    const visit = this.connectorVisit;
    if (visit) {
      this.finishConnectorChange();
      const layout = visit.history.navigate(direction, visit.layout, id);
      if (layout === visit.layout) return;
      visit.layout = layout;
    } else {
      const draft = this.history.navigate(direction, this.draft, id);
      if (draft === this.draft) return;
      this.grooveReply = null;
      this.draft = draft;
    }
    this.notify();
  }
  move(distance: number, pose: CutPose | null = this.draft, label = 'Move cut plane') {
    if (pose) this.update({ center: new Vector3(...pose.center).addScaledVector(normalOf(pose), distance).toArray() }, label);
  }
  flip() {
    const pose = this.previewDraft;
    if (!pose) return;
    const rotation = rotationOf(quaternionOf(pose).multiply(new Quaternion().setFromAxisAngle(new Vector3(1,0,0), Math.PI)));
    if (this.editor) this.setConnectorLayout({ ...this.editor, rotation }, 'Flip cut plane');
    else this.update({ rotation }, 'Flip cut plane');
  }
  setRevision(target: CutTarget, revision: number) {
    if (this.target === target && this.revision === null) { this.revision = revision; this.notify(); }
  }
  setBusy(value: boolean) { this.busy = value; this.notify(); }
}
