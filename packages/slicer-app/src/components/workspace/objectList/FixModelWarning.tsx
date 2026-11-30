import { TriangleAlert } from 'lucide-react';
import type { ModelVolumeStructure } from '@slicer/client';
import { Button } from '@/components/ui/button';

export function FixModelWarning({ parts, disabled, onFix }: {
  parts: ModelVolumeStructure[]; disabled: boolean; onFix: () => void;
}) {
  let open = 0, repaired = 0;
  for (const part of parts) {
    open += part.meshWarning?.openEdges ?? 0;
    repaired += part.meshWarning?.repairedErrors ?? 0;
  }
  if (!open && !repaired) return null;
  const detail = [open && `${open} non-manifold edge${open === 1 ? '' : 's'}`, repaired && `${repaired} repaired error${repaired === 1 ? '' : 's'}`].filter(Boolean).join(', ');
  return <Button variant="ghost" size="icon-xs" className="text-amber-600" disabled={disabled}
    title={detail + '. Click to repair.'} aria-label={'Fix Model (' + detail + ')'} onClick={event => {
      event.stopPropagation();
      onFix();
    }}><TriangleAlert aria-hidden="true" /></Button>;
}
