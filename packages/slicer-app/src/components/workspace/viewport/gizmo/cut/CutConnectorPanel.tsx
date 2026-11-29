import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { CutSelect } from './CutSelect';
import type { CutSession } from './CutSession';

function choice<T extends string>(value: T) {
  return { value, label: value[0].toUpperCase() + value.slice(1) };
}

function SnapField({ cut, field }: { cut: CutSession; field: 'space' | 'bulge' }) {
  const profile = cut.snapProfile ?? { space: 0.3, bulge: 0.15 };
  const value = +(profile[field]*100).toFixed(2);
  const [text,setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const min = field === 'space' ? 10 : 5, max = field === 'space' ? 50 : profile.space*100;
  const commit = () => {
    const n = Number(text);
    if (!text.trim() || !Number.isFinite(n)) { setText(String(value)); return; }
    const percent = Math.min(max, Math.max(min,n));
    setText(String(percent));
    if (percent === value) return;
    const next = { ...profile, [field]: percent/100 };
    next.bulge = Math.min(next.space, next.bulge);
    cut.changeSnapProfile(next);
  };
  return <Label className="justify-between">{field === 'space' ? 'Space (%)' : 'Bulge (%)'}
    <Input className="w-20 shrink-0 tabular-nums" type="number" min={min} max={max} value={text}
      onChange={event => setText(event.currentTarget.value)} onBlur={commit}
      onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}/>
  </Label>;
}

export function CutConnectorPanel({ cut }: { cut: CutSession }) {
  const { items, selected, template } = cut.editor!;
  const current = items[selected.at(-1)!] ?? template;
  const selection = selected.length ? selected.map(index => items[index]) : [template];
  return <section aria-label="Cut connectors" data-testid="cut-connectors" className="space-y-2 text-sm">
    <h2 className="text-module font-semibold">Connectors</h2>
    {selected.length > 1 && <p>{selected.length} connectors selected</p>}
    {items.length > 0 && <CutSelect label="Connector" value={selected.at(-1) ?? -1} onChange={index => cut.selectConnectors([index])}
        choices={items.map((connector, index) => ({ value: index, label: `${index + 1} · ${choice(connector.type).label}` }))} />}
    <CutSelect label="Type" value={current.type} choices={(['plug', 'dowel', 'snap'] as const).map(choice)}
      onChange={type => cut.changeConnector(type === 'snap' ? { type, shape: 'circle', style: 'prism' } : type === 'dowel' ? { type, style: 'prism' } : { type }, 'Change connector type')} />
    <CutSelect label="Shape" value={current.shape} disabled={selection.some(c => c.type === 'snap')}
      choices={(['triangle', 'square', 'hexagon', 'circle'] as const).map(choice)}
      onChange={shape => cut.changeConnector({ shape }, 'Change connector shape')} />
    <CutSelect label="Style" value={current.style} disabled={selection.some(c => c.type !== 'plug')}
      choices={(['prism', 'frustum'] as const).map(choice)}
      onChange={style => cut.changeConnector({ style }, 'Change connector style')} />
    {current.type === 'snap' && <><SnapField cut={cut} field="bulge"/><SnapField cut={cut} field="space"/></>}
    {([['diameter','Diameter (mm)'],['depth','Depth (mm)'],['diameterTolerance','Diameter tolerance (mm)'],
      ['depthTolerance','Depth tolerance (mm)'],['angle','Rotation (°)']] as const).map(([key,label]) =>
      <Label key={key} className="justify-between">{label}
        <Input className="w-20 shrink-0 tabular-nums" type="number" step="any" value={current[key]}
          onFocus={() => cut.beginConnectorChange(`Change connector ${label.split(' (')[0].toLowerCase()}`)} onBlur={() => cut.finishConnectorChange()}
          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
          onChange={e => { if (Number.isFinite(e.target.valueAsNumber)) cut.changeConnector({ [key]:e.target.valueAsNumber }); }}/>
      </Label>)}
    <div className="flex gap-2"><Button size="sm" variant="outline" disabled={!selected.length} onClick={() => cut.removeConnectors(false)}>Remove</Button>
      <Button size="sm" variant="outline" disabled={!items.length} onClick={() => cut.removeConnectors(true)}>Remove all</Button></div>
    {!!items.length && <Button size="sm" variant="outline" onClick={() => cut.flip()}>Flip plane</Button>}
    {!!cut.invalidConnectors?.length && <p role="alert" className="text-destructive">Outside the usable section or overlapping: {cut.invalidConnectors.map(i => i+1).join(', ')}</p>}
    <div className="flex gap-2"><Button size="sm" onClick={() => cut.endConnectorEdit(true)}>Confirm</Button>
      <Button size="sm" variant="outline" onClick={() => cut.endConnectorEdit(false)}>Cancel</Button></div>
    <div className="space-y-1 text-xs text-muted-foreground">
      <p>Click inside the section to place a connector. Drag a connector to move it or drag elsewhere to orbit.</p>
      <p>Shift-click or Shift-drag to add to the selection. Alt-click or Alt-drag to deselect. Ctrl/Cmd+A selects all.</p>
      <p>Right-click a connector to remove it. Delete or Backspace removes the selection. Escape cancels connector edits.</p>
    </div>
  </section>;
}
