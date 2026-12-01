import { useEffect, useRef, useState } from 'react';
import { usePlatform } from '@orca/platform-contract';
import type { CutRequest, CutSideAction } from '@slicer/client';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { usePlateSessionStore } from '@/stores/usePlateSessionStore';
import type { SceneInteractionController } from '../../SceneInteractionController';
import { useSceneInteractionVersion } from '../../SceneInteractionContext';
import { captureTransformReservationState } from '../../../actions/historyMutation';
import { CutGroovePanel, initialGroove } from './CutGroovePanel';
import { CutConnectorPanel } from './CutConnectorPanel';
import { CutSelect } from './CutSelect';
import { applyCut } from './cutCommand';

export function CutPanel({ scene }: { scene: SceneInteractionController }) {
  const platform = usePlatform();
  useSceneInteractionVersion(scene);
  const cut = scene.cut, target = cut.target, draft = cut.draft;
  const snapshot = usePlateSessionStore(s => s.snapshot);
  const [text, setText] = useState('');
  const repairButton = useRef<HTMLButtonElement>(null);
  const [repair, setRepair] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { setText(draft ? String(Number(draft.center[2].toFixed(4))) : ''); }, [draft?.center[2], target]);
  useEffect(() => { setError(''); setRepair(false); }, [target]);
  useEffect(() => {
    if (!target || cut.revision !== null) return;
    let live = true;
    void captureTransformReservationState(platform.runtime)
      .then(({ status }) => { if (live) cut.setRevision(target, status.revision); })
      .catch(reason => { if (live) setError(String(reason)); });
    return () => { live = false; };
  }, [cut, target, platform.runtime]);
  if (scene.gizmo !== 'cut' || !draft || !target) return null;
  if (cut.editor) return <CutConnectorPanel cut={cut}/>;
  const instances = snapshot?.instances?.filter(i => i.objectId === target.objectId) ?? [];
  const plates = new Set(instances.filter(i => i.member).map(i => i.plateId)).size;
  const commitHeight = () => {
    const z = Number(text);
    if (text.trim() && Number.isFinite(z)) cut.update({ center: [draft.center[0], draft.center[1], z] }, 'Set cut height');
    setText(String(Number(cut.draft!.center[2].toFixed(4))));
  };
  const perform = async (openEdges: CutRequest['openEdges']) => {
    if (cut.busy || cut.revision === null) return;
    cut.setBusy(true); setError('');
    try {
      const { inactiveGroove: _inactive, ...settings } = draft;
      const result = await applyCut(platform, { ...settings, objectId: target.objectId, instanceId: target.instanceId,
        revision: cut.revision, openEdges }, scene);
      if (!result.ok) setError(result.error);
      else if (!result.changed) setRepair(true);
      else { cut.close(false); scene.closeGizmo(); }
    } finally {
      cut.setBusy(false);
      if (!cut.target && scene.gizmo === 'cut') scene.closeGizmo();
    }
  };
  return <section aria-label="Cut" data-testid="cut-panel" className="space-y-3 text-sm">
    <h2 className="text-module font-semibold">Cut</h2>
    {instances.length > 1 && <p className="text-muted-foreground">Applies to {instances.length} instances on {plates} {plates === 1 ? 'plate' : 'plates'}.</p>}
    <fieldset disabled={cut.busy || repair} className="space-y-3">
      <CutSelect label="Mode" accessibleLabel="Cut mode" value={draft.groove ? 'dovetail' : 'planar'}
        choices={[{ value: 'planar', label: 'Planar' }, { value: 'dovetail', label: 'Dovetail' }]}
        disabled={cut.busy || repair || !!draft.connectors?.length}
        onChange={mode => cut.update({ asParts: false, grouping: undefined,
          inactiveGroove: mode === 'planar' ? draft.groove : undefined,
          groove: mode === 'dovetail' ? draft.inactiveGroove ?? { ...initialGroove, depth: cut.grooveDepth, width: 4*cut.grooveDepth } : undefined,
        }, 'Change cut mode')} />
      {draft.groove && <CutGroovePanel cut={cut}/>}
      <Label className="justify-between">Cut position Z (mm)
        <Input aria-label="Cut position Z" className="w-20 shrink-0 tabular-nums" type="number" step="any"
          value={text} onChange={e => setText(e.target.value)} onBlur={commitHeight}
          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} /></Label>
      <div className="flex gap-2"><Button size="sm" variant="outline" onClick={() => cut.flip()}>Flip plane</Button>
        <Button size="sm" variant="outline" onClick={() => cut.update(target.initial, 'Reset cut plane')}>Reset plane</Button></div>
      {!draft.groove && <Button size="sm" variant="outline" onClick={() => cut.update({ ...target.initial, connectors: undefined, grouping: undefined }, 'Reset Cut')}>Reset Cut</Button>}
      {!draft.groove && cut.section?.loops.length === 0 && <p role="status">No active cut contour.</p>}
      <Button size="sm" variant="outline" disabled={!cut.bothGroups || !!draft.groove || draft.asParts || draft.upper === 'discard' || draft.lower === 'discard'}
        onClick={() => cut.editConnectors()}>Connectors{draft.connectors?.length ? ' ('+draft.connectors.length+')' : ''}</Button>
      {!!cut.invalidConnectors?.length && <p role="alert" className="text-destructive">Check connector positions and dimensions.</p>}
      {draft.grouping && <p data-testid="cut-piece-count" className="text-muted-foreground">{draft.grouping.toggled.length} reassigned</p>}
      <Label><Checkbox checked={draft.asParts}
        disabled={cut.busy || repair || !!draft.groove || !!draft.grouping || !!draft.connectors?.length}
        onCheckedChange={checked => cut.update({ asParts: checked }, 'Toggle cut to parts')} />Cut to parts</Label>
      {!draft.asParts && (['upper', 'lower'] as const).map(side =>
        <CutSelect<CutSideAction> key={side} label={side === 'upper' ? 'Side A' : 'Side B'}
          value={draft[side]} disabled={cut.busy || repair}
          choices={[{ value: 'keep', label: 'Keep orientation' }, { value: 'place', label: 'Place on cut' },
            { value: 'flip', label: 'Flip' }, { value: 'discard', label: 'Discard', disabled: !!draft.connectors?.length }]}
          onChange={value => cut.update({ [side]: value }, side === 'upper' ? 'Change side A action' : 'Change side B action')} />)}
      <div className="flex gap-2"><Button size="sm" disabled={!cut.bothGroups || (!!draft.groove && (!cut.groovePreview || !!cut.groovePreview.error)) || !cut.connectorsReady || cut.revision === null || (draft.upper === 'discard' && draft.lower === 'discard')}
        onClick={() => void perform('ask')}>Perform cut</Button>
        <Button size="sm" variant="outline" onClick={() => { cut.close(false); scene.closeGizmo(); }}>Cancel</Button></div>
    </fieldset>
    <div className="space-y-1 text-xs text-muted-foreground">
      <p>Shift-click a vertex to snap the plane. Shift-drag to draw a cut line.</p>
      <p>↑ / ↓ move the plane 1 mm along its normal. Hold Shift after starting a move to use 1 mm steps.</p>
      <p>{!draft.groove && !draft.asParts && 'Right-click a piece to switch sides. '}Escape cancels Cut.</p>
    </div>
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <Dialog open={repair}><DialogContent initialFocus={repairButton} onKeyDown={event => event.stopPropagation()}>
      <DialogHeader>
        <DialogTitle>Open edges in cut results</DialogTitle>
        <DialogDescription>Some result volumes have open edges. Choose how to apply this cut.</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button variant="outline" onClick={() => { setRepair(false); void perform('apply'); }}>Apply directly</Button>
        <Button ref={repairButton} onClick={() => { setRepair(false); void perform('repair'); }}>Repair and apply</Button>
      </DialogFooter>
    </DialogContent></Dialog>
  </section>;
}
