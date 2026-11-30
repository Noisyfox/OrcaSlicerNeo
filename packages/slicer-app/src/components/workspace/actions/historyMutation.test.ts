import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HistoryContext, HistoryStatus } from '@slicer/client';
import type { SlicerRuntime } from '@orca/platform-contract';
import { useObjectListStore } from '../objectList/useObjectListStore';
import { usePlateSessionStore } from '@/stores/usePlateSessionStore';
import { useProjectStore } from '@/stores/useProjectStore';
import { useFilamentSessionStore } from '@/stores/useFilamentSessionStore';
import { useHistoryNavigationStore } from '@/stores/useHistoryNavigationStore';
import { historyContextForStructure, projectHistoryStatus, readProjectMutationReservation, runProjectHistoryMutation, runProjectMutationOperation, syncHistoryStatus } from './historyMutation';
import { acquireProjectMutationLease, enqueueProjectMutationOperation, enqueuePaintingOperation, runExclusiveProjectOperation } from '@/history/projectMutationGate';
import { useArrangementStore } from '@/stores/useArrangementStore';

const status: HistoryStatus = {
  editingSession: null, navigationFloor: null,
  canUndo: true, canRedo: false, undoLabel: 'Delete', undoEntries: [{ id: 'entry-1', label: 'Delete', category: 'project' as const }], redoEntries: [],
  cursor: 1, savedCheckpoint: 0, savedCheckpointEvicted: false, dirty: true,
  bytesUsed: 1, byteBudget: 10, evictedEntryCount: 0,
  lastEvictedEntryId: null, oldestRetainedEntryId: 'entry-0', oversizedEntryRetained: false,
  disabled: false, activeTransactionId: null, revision: 2,
};

type TransactionMock = ReturnType<typeof vi.fn> & SlicerRuntime['runProjectHistoryTransaction'];

function transactionRuntime() {
  const implementation = async <T>(
    _label: string,
    _category: 'project',
    before: HistoryContext,
    mutation: (id: string) => Promise<T>,
    after: HistoryContext | (() => HistoryContext | Promise<HistoryContext>),
  ): Promise<{ result: T; status: HistoryStatus; sceneDelta: null }> => ({ sceneDelta: null, result: await mutation('tx-1'), status: { ...status, revision: 3, undoLabel: before.activePlateId ?? 'mutation' } });
  const runProjectHistoryTransaction = vi.fn(implementation) as unknown as TransactionMock;
  const getFilamentSessionSnapshot = vi.fn(async () => ({
    ok: true, version: 1, slots: [], mappings: {}, flushing: {}, capabilities: {},
    assignments: { objects: [], parts: [], modifiers: [] },
    revisions: { session: 3, project: 3, result: 0, plates: {} }, status: { state: 'ready', error: null },
  } as never));
  return {
    runProjectHistoryTransaction,
    getHistoryStatus: vi.fn(async () => status),
    getFilamentSessionSnapshot,
    getModelScenePatch: vi.fn(),
    getModelStructure: vi.fn(async () => ({ ok: true as const, objects: [] })),
    getPlateSessionSnapshot: vi.fn(async () => ({
      instances: [],
      ok: true as const,
      version: 1 as const,
      currentPlateId: 'plate-a',
      plates: [],
    })),
  };
}

describe('read-only project reservations', () => {
  afterEach(() => useArrangementStore.setState({ active: false }));

  it('admits reads without a publication lease while arrangement still rejects edits', async () => {
    useArrangementStore.setState({ active: true });
    const read = vi.fn(async () => {
      expect(useProjectStore.getState().projectMutationPendingCount).toBe(0);
      return 'snapshot';
    });
    await expect(readProjectMutationReservation(read)).resolves.toBe('snapshot');
    const edit = vi.fn(async () => {});
    await expect(enqueueProjectMutationOperation(edit)).rejects.toThrow('arrangement_busy');
    expect(edit).not.toHaveBeenCalled();
  });

  it('keeps reads behind atomic publication instead of bypassing the shared FIFO', async () => {
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const mutation = runProjectMutationOperation(async () => {
      useArrangementStore.setState({ active: true }); events.push('mutating');
      await gate; events.push('published');
    });
    await vi.waitFor(() => expect(events).toEqual(['mutating']));
    const reading = readProjectMutationReservation(async () => {
      expect(useArrangementStore.getState().active).toBe(true);
      expect(useProjectStore.getState().projectMutationPendingCount).toBe(0);
      events.push('read');
    });
    await Promise.resolve();
    expect(events).toEqual(['mutating']);
    release(); await Promise.all([mutation, reading]);
    expect(events).toEqual(['mutating', 'published', 'read']);
  });
});

describe('structural history transaction boundary', () => {
  beforeEach(() => {
    useObjectListStore.setState({
      structure: [{ id: 42, index: 0, name: 'Cube', printable: true, autoDrop: true, isCut: false, instanceCount: 1, volumes: [], instances: [] }],
      loaded: true,
      projection: { objectIds: new Set([42]), volumeIds: new Set(), instanceIds: new Set() },
    });
    usePlateSessionStore.getState().setSnapshot({
      instances: [],
      ok: true, version: 1, currentPlateId: 'plate-a', plates: [{ plateId: 'plate-a', displayIndex: 0, origin: [0, 0, 0], name: 'Plate 1' }],
    });
    useProjectStore.setState({ dirty: false });
    useHistoryNavigationStore.getState().reset();
  });

  it('captures stable object and plate IDs and commits one project transaction', async () => {
    const runtime = transactionRuntime();
    const before = historyContextForStructure();
    const response = await runProjectHistoryMutation(runtime, 'Delete Objects', async () => ({ ok: true, deleted: 1 }));

    expect(runtime.runProjectHistoryTransaction).toHaveBeenCalledOnce();
    expect(runtime.runProjectHistoryTransaction.mock.calls[0][2]).toEqual(expect.objectContaining({
      selection: expect.objectContaining({ objectIds: [42] }),
      activePlateId: 'plate-a',
    }));
    expect(before.selection.objectIds).toEqual([42]);
    expect(response.result).toEqual({ ok: true, deleted: 1 });
    expect(runtime.getHistoryStatus).not.toHaveBeenCalled();
  });

  it('returns a failed result after the transaction aborts', async () => {
    const runtime = transactionRuntime();
    const response = await runProjectHistoryMutation(runtime, 'Clear Scene', async () => ({ ok: false, error: 'rejected' }));
    expect(response.result).toEqual({ ok: false, error: 'rejected' });
  });

  it.each([false, true])('uses the Add Plate receipt without full reads (reflow=%s)', async (reflow) => {
    const runtime = transactionRuntime();
    let committed: HistoryContext | undefined;
    runtime.runProjectHistoryTransaction.mockImplementation(async (_label, _category, _before, mutation, after) => {
      const result = await mutation('tx-1');
      committed = typeof after === 'function' ? await after() : after;
      return { result, status, sceneDelta: null };
    });
    await runProjectHistoryMutation(runtime, 'Add Plate', async () => ({
      ok: true, currentPlateId: 'plate-b', reflow,
    }), null, {
      contextReceipt: (result) => ({ structure: 'preserved', activePlateId: result.currentPlateId }),
    });
    expect(runtime.getModelStructure).not.toHaveBeenCalled();
    expect(runtime.getPlateSessionSnapshot).not.toHaveBeenCalled();
    expect(committed?.selection.objectIds).toEqual([42]);
    expect(committed?.activePlateId).toBe('plate-b');
  });

  it('projects structural deletion from an operation receipt before publication', async () => {
    const runtime = transactionRuntime();
    let committed: HistoryContext | undefined;
    runtime.runProjectHistoryTransaction.mockImplementation(async (_label, _category, _before, mutation, after) => {
      const result = await mutation('tx-1');
      committed = typeof after === 'function' ? await after() : after;
      return { result, status, sceneDelta: null };
    });
    const publish = vi.fn(() => { expect(committed?.selection.objectIds).toEqual([]); });
    await runProjectHistoryMutation(runtime, 'Delete Objects', async () => ({ ok: true }), null, {
      contextReceipt: () => ({ structure: { ok: true, objects: [] }, activePlateId: 'plate-a' }),
      publish,
    });
    expect(runtime.getModelStructure).not.toHaveBeenCalled();
    expect(runtime.getPlateSessionSnapshot).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledOnce();
  });

  it('does not consume a receipt or publish after a rejected operation', async () => {
    const runtime = transactionRuntime();
    const contextReceipt = vi.fn(() => ({ structure: 'preserved' as const, activePlateId: 'plate-b' }));
    const publish = vi.fn();
    const response = await runProjectHistoryMutation(runtime, 'Add Plate', async () => ({ ok: false, error: 'rejected' }), null, { contextReceipt, publish });
    expect(response.result.ok).toBe(false);
    expect(contextReceipt).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('projects the Worker checkpoint after an aborted transaction', async () => {
    const runtime = {
      runProjectHistoryTransaction: vi.fn(async () => { throw new Error('mutation failed'); }),
      getHistoryStatus: vi.fn(async () => ({ ...status, dirty: false })),
      getFilamentSessionSnapshot: vi.fn(async () => ({ ok: false, error: 'unused' } as never)),
      getModelScenePatch: vi.fn(),
    getModelStructure: vi.fn(async () => ({ ok: true as const, objects: [] })),
      getPlateSessionSnapshot: vi.fn(async () => ({ instances: [], ok: true as const, version: 1 as const, currentPlateId: 'plate-a', plates: [] })),
    };
    useProjectStore.setState({ dirty: true });

    const response = await runProjectHistoryMutation(runtime, 'Clear Scene', async () => ({ ok: true }));

    expect(response.result).toEqual({ ok: false, error: 'mutation failed' });
    expect(useProjectStore.getState()).toMatchObject({ dirty: false });
  });

  it('filters deleted stable IDs and reads the authoritative active plate for after-context', async () => {
    const committed: { context?: HistoryContext } = {};
    const runtime = {
      runProjectHistoryTransaction: async <T>(
        _label: string,
        _category: 'project',
        _before: HistoryContext,
        mutation: (id: string) => Promise<T>,
        after: HistoryContext | (() => HistoryContext | Promise<HistoryContext>),
      ): Promise<{ result: T; status: HistoryStatus; sceneDelta: null }> => {
        const result = await mutation('tx-1');
        committed.context = typeof after === 'function' ? await after() : after;
        return { result, status, sceneDelta: null };
      },
      getModelScenePatch: vi.fn(),
    getModelStructure: async () => ({
        ok: true as const,
        objects: [{
          id: 43, index: 0, name: 'Survivor', printable: true, autoDrop: true, isCut: false, instanceCount: 1,
          volumes: [{ id: 430, index: 0, name: 'Part', type: 'model_part' as const, isSplittable: false }],
          instances: [{ id: 4300, index: 0, printable: true }],
        }],
      }),
      getPlateSessionSnapshot: async () => ({
        instances: [],
        ok: true as const, version: 1 as const, currentPlateId: 'plate-b',
        plates: [{ plateId: 'plate-b', displayIndex: 0, origin: [0, 0, 0] as [number, number, number], name: 'Plate 2' }],
      }),
      getHistoryStatus: async () => status,
      getFilamentSessionSnapshot: async () => ({ ok: false, error: 'unused' } as never),
    };
    useObjectListStore.setState({
      structure: [{
        id: 42, index: 0, name: 'Deleted', printable: true, autoDrop: true, isCut: false, instanceCount: 1,
        volumes: [{ id: 420, index: 0, name: 'Part', type: 'model_part', isSplittable: false }],
        instances: [{ id: 4200, index: 0, printable: true }],
      }],
      projection: { objectIds: new Set([42]), volumeIds: new Set([420]), instanceIds: new Set([4200]) },
    });

    await runProjectHistoryMutation(runtime, 'Delete Objects', async () => ({ ok: true }));

    expect(committed.context?.selection).toEqual({ mode: 'part', objectIds: [], partIds: [], instanceIds: [] });
    expect(committed.context?.activePlateId).toBe('plate-b');
  });

  it('projects Worker dirty state after a plate or configuration mutation', async () => {
    const runtime = transactionRuntime();
    await syncHistoryStatus(runtime);
    expect(useProjectStore.getState().dirty).toBe(true);
  });

  it('does not let a delayed older status overwrite an atomic move checkpoint', () => {
    const current = { ...status, revision: 7, undoLabel: 'Move Prime Tower' };
    useHistoryNavigationStore.getState().setStatus(current);
    expect(projectHistoryStatus({ ...status, revision: 6, undoLabel: 'Undo' })).toBe(current);
    expect(useHistoryNavigationStore.getState().status).toBe(current);
  });

  it('orders an older status read before a queued mutation', async () => {
    let releaseStatus!: (value: HistoryStatus) => void;
    const oldStatus = { ...status, dirty: false, revision: 1 };
    const newStatus = {
      ...status,
      dirty: true,
      revision: 2,
      undoEntries: [{ id: 'add-cube', label: 'Add Cube', category: 'project' as const }],
    };
    const runtime = transactionRuntime();
    runtime.getHistoryStatus.mockImplementationOnce(() => new Promise<HistoryStatus>((resolve) => {
      releaseStatus = resolve;
    }));
    runtime.runProjectHistoryTransaction.mockImplementationOnce(async <T>(
      _label: string,
      _category: 'project',
      _before: HistoryContext,
      mutation: (id: string) => Promise<T>,
    ) => ({ sceneDelta: null, result: await mutation('tx-1'), status: newStatus }));

    const read = syncHistoryStatus(runtime);
    const mutation = runProjectHistoryMutation(runtime, 'Add Cube', async () => ({ ok: true }));
    await Promise.resolve();
    expect(runtime.runProjectHistoryTransaction).not.toHaveBeenCalled();

    releaseStatus(oldStatus);
    await read;
    expect(useHistoryNavigationStore.getState().status).toEqual(oldStatus);
    await mutation;
    expect(useHistoryNavigationStore.getState().status).toEqual(newStatus);
    expect(useProjectStore.getState().dirty).toBe(true);
    expect(runtime.getHistoryStatus).toHaveBeenCalledOnce();
  });

  it('keeps its owned project fence through the filament refresh on success and failure', async () => {
    const success = transactionRuntime();
    const successPending: number[] = [];
    success.getFilamentSessionSnapshot.mockImplementation(async () => {
      successPending.push(useProjectStore.getState().projectMutationPendingCount);
      return { ok: true, version: 1, slots: [], mappings: {}, flushing: {}, capabilities: {},
        assignments: { objects: [], parts: [], modifiers: [] },
        revisions: { session: 3, project: 3, result: 0, plates: {} }, status: { state: 'ready', error: null } } as never;
    });
    await runProjectHistoryMutation(success, 'Rename Object', async () => ({ ok: true }));
    expect(successPending).toEqual([1]);
    expect(useProjectStore.getState().projectMutationPendingCount).toBe(0);

    useProjectStore.getState().reset();
    const failurePending: number[] = [];
    const failure = {
      runProjectHistoryTransaction: vi.fn(async () => { throw new Error('mutation failed'); }),
      getHistoryStatus: vi.fn(async () => status),
      getFilamentSessionSnapshot: vi.fn(async () => {
        failurePending.push(useProjectStore.getState().projectMutationPendingCount);
        return { ok: true, version: 1, slots: [], mappings: {}, flushing: {}, capabilities: {},
          assignments: { objects: [], parts: [], modifiers: [] },
          revisions: { session: 4, project: 4, result: 0, plates: {} }, status: { state: 'ready', error: null } } as never;
      }),
      getModelScenePatch: vi.fn(),
    getModelStructure: vi.fn(async () => ({ ok: true as const, objects: [] })),
      getPlateSessionSnapshot: vi.fn(async () => ({ instances: [], ok: true as const, version: 1 as const, currentPlateId: 'plate-a', plates: [] })),
    };
    await runProjectHistoryMutation(failure, 'Rename Object', async () => ({ ok: true }));
    expect(failurePending).toEqual([1]);
    expect(useProjectStore.getState().projectMutationPendingCount).toBe(0);
  });

  it('nests its own lease while a caller retains an outer lease', async () => {
    const runtime = transactionRuntime();
    const pending: number[] = [];
    runtime.getFilamentSessionSnapshot.mockImplementation(async () => {
      pending.push(useProjectStore.getState().projectMutationPendingCount);
      return { ok: true, version: 1, slots: [], mappings: {}, flushing: {}, capabilities: {},
        assignments: { objects: [], parts: [], modifiers: [] },
        revisions: { session: 3, project: 3, result: 0, plates: {} }, status: { state: 'ready', error: null } } as never;
    });
    const lease = acquireProjectMutationLease();
    await runProjectHistoryMutation(runtime, 'Clear Scene', async () => ({ ok: true }), null,
    );
    expect(pending).toEqual([2]);
    expect(useProjectStore.getState().projectMutationPendingCount).toBe(1);
    lease.release();
  });

  it('serializes overlapping project transactions and refreshes each revision in order', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const started: string[] = [];
    const runtime = transactionRuntime();
    runtime.runProjectHistoryTransaction.mockImplementation(async <T>(label: string, _category: 'project', before: HistoryContext, mutation: (id: string) => Promise<T>) => {
      started.push(label);
      if (label === 'First') await firstGate;
      return { sceneDelta: null, result: await mutation('tx-1'), status: { ...status, revision: label === 'First' ? 3 : 4, undoLabel: before.activePlateId ?? label } };
    });
    const first = runProjectHistoryMutation(runtime, 'First', async () => ({ ok: true }));
    const second = runProjectHistoryMutation(runtime, 'Second', async () => ({ ok: true }));
    await Promise.resolve();
    expect(started).toEqual(['First']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(started).toEqual(['First', 'Second']);
    expect(runtime.getFilamentSessionSnapshot).toHaveBeenCalledTimes(2);
    expect(useProjectStore.getState().projectMutationPendingCount).toBe(0);
  });

  it('queues a filament mutation behind a pending project transaction without stale rejection', async () => {
    let releaseProject!: () => void;
    const projectGate = new Promise<void>((resolve) => { releaseProject = resolve; });
    const runtime = transactionRuntime();
    runtime.runProjectHistoryTransaction.mockImplementation(async <T>(
      _label: string,
      _category: 'project',
      _before: HistoryContext,
      mutation: (id: string) => Promise<T>,
    ) => {
      const result = await mutation('tx-1');
      await projectGate;
      return { result, status, sceneDelta: null };
    });
    const project = runProjectHistoryMutation(runtime, 'Add Cube', async () => ({ ok: true }));
    const command = vi.fn(async () => ({
      ok: true as const,
      version: 1 as const,
      result: {
        snapshot: {
          ok: true as const,
          version: 1 as const,
          slots: [], mappings: {}, flushing: {}, capabilities: {},
          assignments: { objects: [], parts: [], modifiers: [] },
          revisions: { session: 4, project: 4, result: 0, plates: {} },
          status: { state: 'ready' as const, error: null },
        },
        mutation: {
          kind: 'assign' as const, historyEntryDelta: 1 as const,
          revisionBefore: 3, revisionAfter: 4, dirty: true as const,
          allPlateResultsInvalidated: false as const,
        },
        historyStatus: { ...status, revision: 4, canUndo: true, canRedo: false, redoEntries: [], dirty: true },
      },
    } as never));
    const filament = useFilamentSessionStore.getState().run(runtime as never, command);

    await Promise.resolve();
    expect(command).not.toHaveBeenCalled();
    releaseProject();
    await Promise.all([project, filament]);
    expect(command).toHaveBeenCalledOnce();
    expect(useFilamentSessionStore.getState().rejected).toBeNull();
    expect(useHistoryNavigationStore.getState().status).toMatchObject({ revision: 4, canRedo: false, dirty: true });
    // A delayed pre-branch status must not re-enable Redo after the receipt
    // from the same FIFO mutation has truncated that branch.
    projectHistoryStatus({ ...status, revision: 3, canRedo: true, redoEntries: [{ id: 'redo-1', label: 'Undo Add Cube', category: 'project' }] });
    expect(useHistoryNavigationStore.getState().status).toMatchObject({ revision: 4, canRedo: false });
  });
});


describe('exclusive project admission', () => {
  it('holds the project fence through publication and rejects edits, painting and reads without enqueuing them', async () => {
    let finish!: () => void;
    const publication = new Promise<void>(resolve => { finish = resolve; });
    const foreign = vi.fn(async () => {});
    const task = runExclusiveProjectOperation(async admission => {
      expect(useProjectStore.getState().projectMutationPendingCount).toBe(1);
      const runtime = transactionRuntime();
      const response = await runProjectHistoryMutation(runtime, 'Mesh Boolean', async () => ({ ok: true }), null, {
        admission, contextReceipt: () => ({ structure: 'preserved', activePlateId: null }),
        publish: async () => { await publication; },
      });
      return response.result;
    });
    await expect(enqueueProjectMutationOperation(foreign)).rejects.toThrow('mesh_operation_busy');
    await expect(enqueuePaintingOperation(foreign)).rejects.toThrow('mesh_operation_busy');
    await expect(readProjectMutationReservation(foreign)).rejects.toThrow('mesh_operation_busy');
    await expect(runExclusiveProjectOperation(foreign)).rejects.toThrow('project_busy');
    expect(foreign).not.toHaveBeenCalled();
    expect(useProjectStore.getState().projectMutationPendingCount).toBeGreaterThan(0);
    finish(); await expect(task).resolves.toEqual({ ok: true });
    expect(useProjectStore.getState().projectMutationPendingCount).toBe(0);
    expect(foreign).not.toHaveBeenCalled();
    await enqueueProjectMutationOperation(foreign);
    expect(foreign).toHaveBeenCalledOnce();
  });
});
