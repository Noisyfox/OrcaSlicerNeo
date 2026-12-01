import { useId } from 'react';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

interface Choice<T extends string | number> {
  value: T;
  label: string;
  disabled?: boolean;
}

export function CutSelect<T extends string | number>({ label, accessibleLabel, value, choices, disabled, onChange }: {
  label: string;
  accessibleLabel?: string;
  value: T;
  choices: Choice<T>[];
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  const id = useId();
  return <div className="flex items-center justify-between gap-2">
    <Label htmlFor={id}>{label}</Label>
    <Select items={choices} value={value} disabled={disabled}
      onValueChange={next => { if (next !== null) onChange(next); }}>
      <SelectTrigger id={id} aria-label={accessibleLabel ?? label} variant="sidebar" className="w-36">
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="end">
        {choices.map(choice => <SelectItem key={choice.value} value={choice.value} disabled={choice.disabled}>
          {choice.label}
        </SelectItem>)}
      </SelectContent>
    </Select>
  </div>;
}
