import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { CutSelect } from './CutSelect';
import type { CutSession } from './CutSession';

function choice<T extends string>(value: T) {
  return { value, label: value[0].toUpperCase() + value.slice(1) };
}

export function CutConnectorPanel({ cut }: { cut: CutSession }) {
  const { items, selected, template } = cut.editor!;
  const current = items[selected.at(-1)!] ?? template;
  const selection = selected.length ? selected.map(index => items[index]) : [template];
  return <section aria-label="Cut connectors" data-testid="cut-connectors" className="space-y-2 text-sm">
    <h2 className="text-module font-semibold">Connectors</h2>
    <p className="text-muted-foreground">Click inside the cut section to add a connector. Drag a connector to move it, or drag elsewhere to rotate the view.</p>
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
    <div className="flex gap-2"><Button size="sm" disabled={!cut.connectorsReady} onClick={() => cut.endConnectorEdit(true)}>Confirm</Button>
      <Button size="sm" variant="outline" onClick={() => cut.endConnectorEdit(false)}>Cancel</Button></div>
  </section>;
}
