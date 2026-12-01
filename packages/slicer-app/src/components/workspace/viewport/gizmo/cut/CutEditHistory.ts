import type { HistoryNavigationDirection } from '@/history/historyNavigation';

export interface CutEdit {
  id: string;
  label: string;
}

export interface CutCheckpoint<T> extends CutEdit {
  state: T;
}

let nextEditId = 0;

export function checkpoint<T>(state: T, label: string): CutCheckpoint<T> {
  return { id: `cut-${++nextEditId}`, label, state };
}

/** Each entry carries the state to restore when crossing that edit in its
 * current direction. Moving the entry across keeps its operation name and ID. */
export class CutEditHistory<T> {
  private stacks: Record<HistoryNavigationDirection, CutCheckpoint<T>[]> = { undo: [], redo: [] };

  record(entry: CutCheckpoint<T>) {
    this.stacks = { undo: [entry, ...this.stacks.undo], redo: [] };
  }

  entries(direction: HistoryNavigationDirection): readonly CutEdit[] {
    return this.stacks[direction];
  }

  navigate(direction: HistoryNavigationDirection, current: T, id?: string): T {
    const source = this.stacks[direction];
    const index = id === undefined ? 0 : source.findIndex(entry => entry.id === id);
    if (!source[index]) return current;
    const crossed = source.slice(0, index + 1).map(entry => {
      const inverse = { ...entry, state: current };
      current = entry.state;
      return inverse;
    });
    const opposite = direction === 'undo' ? 'redo' : 'undo';
    this.stacks[direction] = source.slice(index + 1);
    this.stacks[opposite] = crossed.reverse().concat(this.stacks[opposite]);
    return current;
  }
}
