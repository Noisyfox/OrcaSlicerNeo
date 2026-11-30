import { MOCK_PROFILE_ACTIVATION } from './testing/mock-module';
import { describe, it, expect } from 'vitest';
import { createMockModule } from './testing/mock-module';
import { createWorkerClient, startWorker, type WorkerMessage, type WorkerTransport } from './worker';

const presetContext = { selection: { mode: 'object' as const, objectIds: [], partIds: [], instanceIds: [] },
  activePlateId: null, gizmo: null, nativeScopedConfig: {} };

// A transport that runs the worker side in-process (same-thread) so the
// protocol is testable without a real Worker. The real worker entry uses
// postMessage; here a Channel fans every message out to both sides
// (createWorkerClient's response handler + startWorker's request handler).
class Channel implements WorkerTransport {
  private listeners: ((msg: WorkerMessage) => void)[] = [];
  transfers: Transferable[][] = [];
  onMessage(fn: (msg: WorkerMessage) => void): void {
    this.listeners.push(fn);
  }
  post(msg: WorkerMessage, transfer?: Transferable[]): void {
    if (transfer) this.transfers.push(transfer);
    for (const l of this.listeners) l(msg);
  }
}

class RecordingTransport implements WorkerTransport {
  private listeners: ((msg: WorkerMessage) => void)[] = [];
  readonly posted: WorkerMessage[] = [];
  onMessage(fn: (msg: WorkerMessage) => void): void {
    this.listeners.push(fn);
  }
  post(msg: WorkerMessage): void {
    this.posted.push(msg);
  }
  emit(msg: WorkerMessage): void {
    for (const listener of this.listeners) listener(msg);
  }
}

function setup(beforeRequest?: (op: string, args: unknown[]) => Promise<void> | void) {
  const module = createMockModule();
  const channel = new Channel();
  const workerClient = createWorkerClient(channel);
  void startWorker(async () => module, (msg, transfer) => channel.post(msg, transfer), (fn) => channel.onMessage(fn), undefined, beforeRequest);
  return { workerClient, module, channel };
}

describe('worker protocol', () => {
  it('transfers slice image buffers with progress and diagnostics positions preserved', async () => {
    const { workerClient: client, channel } = setup();
    await client.init(MOCK_PROFILE_ACTIVATION);
    await client.addShape('Cube', 'thumbnail');
    const snapshot = await client.getPlateSessionSnapshot();
    if (!snapshot.ok) throw new Error(snapshot.error);
    const image = { width: 1, height: 1, rgba: new Uint8Array([255, 0, 0, 255]) };
    const result = await client.slicePlate({ plateId: snapshot.currentPlateId,
      inputRevision: snapshot.inputRevisions![snapshot.currentPlateId] }, {}, () => {}, () => {}, image);
    expect(result.ok).toBe(true);
    expect(channel.transfers.some(buffers => buffers.includes(image.rgba.buffer))).toBe(true);
  });
  it('routes durable diagnostics to their requesting slice without transferring callbacks', async () => {
    const diagnostic = { key: 'native', severity: 'warning' as const, message: 'Native warning', objectIds: ['42'] };
    const module = createMockModule({ sliceValidationDiagnostics: [diagnostic], sliceWarnings: [diagnostic] });
    const channel = new Channel();
    const client = createWorkerClient(channel);
    startWorker(async () => module, msg => channel.post(msg), fn => channel.onMessage(fn));
    await client.init(MOCK_PROFILE_ACTIVATION); await client.addModel(new Uint8Array(4), 'stl');
    const snapshot = await client.getPlateSessionSnapshot();
    if (!snapshot.ok) throw new Error(snapshot.error);
    const events: import('./types').SliceDiagnosticEvent[] = [];
    const result = await client.slicePlate({ plateId: snapshot.currentPlateId,
      inputRevision: snapshot.inputRevisions![snapshot.currentPlateId] }, {}, undefined, e => events.push(e));
    expect(result.ok).toBe(true);
    expect(events.map(e => e.phase)).toEqual(['validation', 'processing', 'slicing']);
    expect(events[2].diagnostics).toEqual([diagnostic]);
    channel.post({ type: 'slice-diagnostics', id: 999999, event: events[0] });
    expect(events).toHaveLength(3);
  });

  it('transports the dedicated project flow command and complete commit receipt', async () => {
    const { workerClient: client } = setup();
    await client.init(MOCK_PROFILE_ACTIVATION);
    const before = await client.getHistoryStatus();
    const result = await client.setProjectFlow(0, 1, before.revision, presetContext);
    expect(result).toMatchObject({ ok: true, mutation: { kind: 'set-project-flow', historyEntryDelta: 1 },
      profileSnapshot: { printerPicker: { flows: [{ actual: 1 }] } },
      nativeScopedConfig: { kind: 'full', revision: before.revision + 1 } });
  });

  it('transports scoped indexed inheritance, ownership, atomic rejection and reset without a preset owner', async () => {
    const { workerClient: client } = setup();
    await client.init(MOCK_PROFILE_ACTIVATION);
    await client.addShape('Cube', 'scoped indexed');
    const structure = await client.getModelStructure();
    if (!structure.ok) throw new Error(structure.error);
    const object = { scope: 'object' as const, id: structure.objects[0].id };
    const part = { scope: 'part' as const, id: structure.objects[0].volumes[0].id };
    const read = async (target = object as typeof object | typeof part) => {
      const result = await client.getScopedConfigEditor({ version: 1, targets: [target] });
      if (!result.ok) throw new Error(result.error);
      return result;
    };
    const set = async (target: typeof object | typeof part, index: number, value: number | null) => client.mutateNativeScopedConfig({
      version: 1, operation: 'set-element', targets: [target], expectedRevision: (await read(target)).revision,
      key: 'outer_wall_speed', scalarType: 'float', index, value });
    expect(await set(object, 0, 200)).toMatchObject({ ok: true });
    expect(await set(part, 1, 220)).toMatchObject({ ok: true });
    let values = (await read(part)).targets[0];
    expect(values.sourceScopes.indexed.outer_wall_speed).toEqual(['object', 'preset', 'preset']);
    expect(values.editorVectors.outer_wall_speed.overrideValues).toEqual([null, { value: 220 }, null]);
    expect(values.localKeys).toContain('outer_wall_speed');
    expect(values).not.toHaveProperty('canonicalName');
    await set(object, 2, 123);
    values = (await read(part)).targets[0];
    expect(values.editorVectors.outer_wall_speed.effectiveValues).toEqual([200, 220, 123]);
    const before = await read(part), history = await client.getHistoryStatus();
    expect(await client.mutateNativeScopedConfig({ version: 1, operation: 'reset-fields', targets: [part], expectedRevision: before.revision,
      fields: [{ key: 'outer_wall_speed', kind: 'indexed', index: 1 }, { key: 'not-a-field', kind: 'shared' }] })).toMatchObject({ ok: false });
    expect(await read(part)).toEqual(before);
    expect(await client.getHistoryStatus()).toEqual(history);
    await set(part, 1, null);
    values = (await read(part)).targets[0];
    expect(values.localKeys).not.toContain('outer_wall_speed');
    expect(values.editorVectors.outer_wall_speed.overrideValues).toEqual([null, null, null]);
  });
  it('excludes reads and mutations while a user preset write owns the worker', async () => {
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const { workerClient } = setup(async op => { if (op === 'mutateUserPreset') { entered(); await held; } });
    const save = workerClient.mutateUserPreset({ action: 'save', kind: 'filament', canonicalName: 'P', expectedRevision: 0 }, presetContext);
    await started;
    await expect(workerClient.getProfileSnapshot()).rejects.toThrow('user preset write is in progress');
    await expect(workerClient.undoHistory()).rejects.toThrow('user preset write is in progress');
    release();
    await save;
    await expect(workerClient.getProfileSnapshot()).resolves.toMatchObject({ ok: true });
  });
  it('transports typed Print vectors and indexed mutations through the shared Worker boundary', async () => {
    const { workerClient } = setup();
    await workerClient.init(MOCK_PROFILE_ACTIVATION);
    const read = await workerClient.getPrintConfigEditor(); if (!read.ok) throw new Error(read.error);
    await expect(workerClient.mutateNativeScopedConfig({ version: 1, operation: 'set-element', targets: [{ scope: 'project' }],
      key: 'small_perimeter_speed', index: 2, scalarType: 'float_or_percent', value: { value: 42, percent: true }, expectedRevision: read.revision }))
      .resolves.toMatchObject({ ok: true });
    const edited = await workerClient.getPrintConfigEditor(); if (!edited.ok) throw new Error(edited.error);
    expect(edited.editorVectors.small_perimeter_speed.effectiveValues[2]).toEqual({ value: 42, percent: true });
    await expect(workerClient.mutateNativeScopedConfig({ version: 1, operation: 'reset-fields', targets: [{ scope: 'project' }],
      fields: [{key: 'small_perimeter_speed', kind: 'indexed', index: 2}], expectedRevision: edited.revision })).resolves.toMatchObject({ ok: true });
  });

  it('transports setup operations through the existing typed Worker client', async () => {
    const module = createMockModule();
    const original = module.ccall;
    const calls: Array<{ name: string; args: unknown[] }> = [];
    module.ccall = (name, ret, types, args) => {
      if (!['orc_open_setup_wizard_catalogue', 'orc_close_setup_wizard_catalogue',
          'orc_prepare_profile_activation', 'orc_apply_profile_activation'].includes(name))
        return original(name, ret, types, args);
      calls.push({ name, args });
      const result = name === 'orc_prepare_profile_activation'
        ? { ok: true, activation: JSON.parse(args[0] as string).activation }
        : { ok: false, error: 'native test rejection' };
      const bytes = new TextEncoder().encode(JSON.stringify(result) + '\0');
      const ptr = module._malloc(bytes.length); module.HEAPU8.set(bytes, ptr); return ptr;
    };
    const channel = new Channel();
    const client = createWorkerClient(channel);
    await startWorker(async () => module, (msg, transfer) => channel.post(msg, transfer), fn => channel.onMessage(fn));
    const activation = { models: [{ vendor: 'BBL', model: 'P', nozzle_diameter: ['0.4'] }], filaments: ['PLA'] };
    const racks = { P: { version: 1 as const, slots: [{ preset: 'PLA', colour: '#123456',
      native: { representative: '#123456', multiColour: '#123456 #ABCDEF', type: '0' } }] } };
    const beds = { P: 'Engineering Plate' };
    expect(await client.openSetupWizardCatalogue()).toEqual({ ok: false, error: 'native test rejection' });
    expect(await client.prepareProfileActivation({ activation, rememberedFilamentRacks: racks, rememberedBedTypes: beds })).toEqual({ ok: true, activation });
    expect(await client.applyProfileActivation()).toEqual({ ok: false, error: 'native test rejection' });
    expect(await client.closeSetupWizardCatalogue()).toEqual({ ok: false, error: 'native test rejection' });
    expect(calls).toEqual([
      { name: 'orc_open_setup_wizard_catalogue', args: [] },
      { name: 'orc_prepare_profile_activation', args: [JSON.stringify({ activation, remembered_bed_types: beds, remembered_filament_racks: { P: { version: 1, slots: [{ preset: 'PLA', colour: '#123456', native: { representative: '#123456', multi_colour: '#123456 #ABCDEF', type: '0' } }] } } })] },
      { name: 'orc_apply_profile_activation', args: [] },
      { name: 'orc_close_setup_wizard_catalogue', args: [] },
    ]);
  });

  it('does not silently apply without an open and prepared wizard', async () => {
    const { workerClient } = setup();
    expect(await workerClient.prepareProfileActivation({ activation: MOCK_PROFILE_ACTIVATION, rememberedFilamentRacks: {}, rememberedBedTypes: {} })).toEqual({ ok: false, error: 'setup catalogue is not open' });
    await expect(workerClient.applyProfileActivation()).rejects.toThrow('activation is not prepared');
  });

  it('rejects catalogue close/reopen before posting while open awaits a Worker response, releasing on terminal error', async () => {
    const transport = new RecordingTransport();
    const client = createWorkerClient(transport);
    const opening = client.openSetupWizardCatalogue();
    await expect(client.closeSetupWizardCatalogue()).rejects.toThrow('setup_catalogue_loading');
    await expect(client.openSetupWizardCatalogue()).rejects.toThrow('setup_catalogue_loading');
    expect(transport.posted).toHaveLength(1);
    const request = transport.posted[0] as Extract<WorkerMessage, { type: 'request' }>;
    transport.emit({ type: 'response', id: request.id, ok: false, result: undefined, error: 'catalogue failed' });
    await expect(opening).rejects.toThrow('catalogue failed');
    const closing = client.closeSetupWizardCatalogue();
    const closeRequest = transport.posted[1] as Extract<WorkerMessage, { type: 'request' }>;
    transport.emit({ type: 'response', id: closeRequest.id, ok: true, result: { ok: true } });
    expect(await closing).toEqual({ ok: true });
  });

  it('releases catalogue admission after transport failure and rejects pending open on fatal failure', async () => {
    const transport = new RecordingTransport();
    const client = createWorkerClient(transport);
    const post = transport.post.bind(transport);
    transport.post = () => { throw new Error('post failed'); };
    await expect(client.openSetupWizardCatalogue()).rejects.toThrow('post failed');
    transport.post = post;
    const closing = client.closeSetupWizardCatalogue();
    const request = transport.posted[0] as Extract<WorkerMessage, { type: 'request' }>;
    transport.emit({ type: 'response', id: request.id, ok: true, result: { ok: true } });
    expect(await closing).toEqual({ ok: true });
    const opening = client.openSetupWizardCatalogue();
    transport.emit({ type: 'fatal', error: 'worker terminated' });
    await expect(opening).rejects.toThrow('worker terminated');
    await expect(client.closeSetupWizardCatalogue()).rejects.toThrow('worker terminated');
  });

  const arrangement = { scope: 'all' as const, distance: 0, rotate: false, alignY: false, multipleMaterials: true, avoidCalibration: true,
    context: { selection: { mode: 'object' as const, objectIds: [], instanceIds: [], partIds: [] }, activePlateId: null, gizmo: null, nativeScopedConfig: {} } };

  it('allows arrangement during threaded slicing, isolates progress, and rejects edits until terminal publication', async () => {
    const transport = new RecordingTransport();
    const client = createWorkerClient(transport);
    transport.emit({ type: 'runtime-state', threaded: true, serialTerminalEpoch: '0' });
    const sliceProgress: number[] = [], arrangeProgress: number[] = [];
    const slice = client.slice({}, pct => sliceProgress.push(pct));
    const arrange = client.arrange(arrangement, pct => arrangeProgress.push(pct));
    await expect(client.addPlate()).rejects.toThrow('arrangement_busy');
    await expect(client.undoHistory()).rejects.toThrow('arrangement_busy');
    await expect(client.slice({})).rejects.toThrow('arrangement_busy');
    await expect(client.arrange(arrangement)).rejects.toThrow('arrangement_busy');
    const cancel = client.cancelArrangement();
    expect(transport.posted.map(message => message.type === 'request' && message.op)).toEqual(['slice', 'arrange', 'cancelArrangement']);
    expect((transport.posted[1] as Extract<WorkerMessage, {type: 'request'}>).args).toEqual([arrangement]);
    transport.emit({ type: 'progress', percent: 30, text: 'slice' });
    transport.emit({ type: 'arrangement-progress', percent: 40, text: 'arrange' });
    expect(sliceProgress).toEqual([30]); expect(arrangeProgress).toEqual([40]);
    for (const message of transport.posted) if (message.type === 'request')
      transport.emit({ type: 'response', id: message.id, ok: true, result: { ok: true } });
    await Promise.all([slice, arrange, cancel]);
    const edit = client.addPlate();
    const message = transport.posted.at(-1) as Extract<WorkerMessage, {type: 'request'}>;
    transport.emit({ type: 'response', id: message.id, ok: true, result: { ok: true } });
    await edit;
  });

  it('rejects arrangement during serial slicing before posting it', async () => {
    const transport = new RecordingTransport();
    const client = createWorkerClient(transport);
    transport.emit({ type: 'runtime-state', threaded: false, serialTerminalEpoch: '0' });
    const slice = client.slice({});
    await expect(client.arrange(arrangement)).rejects.toThrow('slice_busy');
    await expect(client.setProjectFlow(0, 1, 0, presetContext)).resolves.toMatchObject({ ok: false, errorCode: 'slice_busy' });
    await expect(client.configureProjectFlowMemory({}, true)).resolves.toMatchObject({ ok: false, errorCode: 'slice_busy' });
    await expect(client.configureNozzleCapacityMemory({}, true)).resolves.toMatchObject({ ok: false, errorCode: 'slice_busy' });
    await expect(client.mutateNozzleMapping({ plateId: 'A', revision: 0, plateRevision: 0, change: { kind: 'mode', mode: 2 } }, {} as never)).resolves.toMatchObject({ ok: false, errorCode: 'slice_busy' });
    await expect(client.openSetupWizardCatalogue()).rejects.toThrow('slice_busy');
    await expect(client.closeSetupWizardCatalogue()).rejects.toThrow('slice_busy');
    await expect(client.prepareProfileActivation({ activation: { models: [], filaments: [] }, rememberedFilamentRacks: {}, rememberedBedTypes: {} })).rejects.toThrow('slice_busy');
    await expect(client.applyProfileActivation()).rejects.toThrow('slice_busy');
    expect(transport.posted).toHaveLength(1);
    transport.emit({ type: 'response', id: 1, ok: true, result: {} });
    await slice;
  });

  it('releases arrangement admission after transport failure', async () => {
    let attempts = 0;
    const client = createWorkerClient({ onMessage() {}, post() { attempts++; throw new Error('port closed'); } });
    await expect(client.arrange(arrangement)).rejects.toThrow('port closed');
    await expect(client.arrange(arrangement)).rejects.toThrow('port closed');
    expect(attempts).toBe(2);
  });
  it('rejects pending and future operations after the runtime process is lost', async () => {
    const transport = new RecordingTransport();
    const client = createWorkerClient(transport);
    const first = client.init(MOCK_PROFILE_ACTIVATION);
    const second = client.getPlateSessionSnapshot();
    const outcomes = Promise.allSettled([first, second]);
    transport.emit({ type: 'fatal', error: 'utility exited' });
    expect(await outcomes).toEqual([
      { status: 'rejected', reason: new Error('utility exited') },
      { status: 'rejected', reason: new Error('utility exited') },
    ]);
    await expect(client.init(MOCK_PROFILE_ACTIVATION)).rejects.toThrow('utility exited');
    expect(transport.posted).toHaveLength(2);
  });

  it('does not leave the serial slice gate locked when posting fails', async () => {
    let attempts = 0;
    const client = createWorkerClient({
      onMessage() {},
      post() { attempts++; throw new Error('port closed'); },
    });
    await expect(client.slice({})).rejects.toThrow('port closed');
    await expect(client.slice({})).rejects.toThrow('port closed');
    expect(attempts).toBe(2);
  });

  it('round-trips the scalar Prime Tower performance profile without plate identifiers', async () => {
    const module = createMockModule({ nativePerformanceProfile: {
      version: 1,
      samples: [{ operation: 'prime_tower_projection', stages_ms: {
        session_preparation: 0, bounds_scan: 0, effective_config_construction: 0,
        plate_local_model_construction: 0, used_slot_summary_hit: 0, used_slot_summary_delta: 0,
        used_slot_full_scan_fallback: 0, used_slot_scan: 0, printable_height_bounds_scan: 0,
        direct_wipe_tower_estimate: 0, print_apply_wipe_tower_data_fallback: 0,
        footprint_bands_projection_json: 0,
        final_json_serialization: 0, final_json_copy: 0, total: 0,
      }, per_plate_stages_ms: [{
        effective_config_construction: 0, plate_local_model_construction: 0,
        used_slot_summary_hit: 0, used_slot_summary_delta: 0, used_slot_full_scan_fallback: 0,
        used_slot_scan: 0, printable_height_bounds_scan: 0,
        direct_wipe_tower_estimate: 0, print_apply_wipe_tower_data_fallback: 0,
        footprint_bands_projection_json: 0, total: 0,
      }] }],
    } });
    const channel = new Channel();
    const workerClient = createWorkerClient(channel);
    void startWorker(async () => module, (msg, transfer) => channel.post(msg, transfer), (fn) => channel.onMessage(fn));
    const profile = await workerClient.takeNativePerformanceProfile!();
    expect(profile.samples[0]).toMatchObject({ operation: 'prime_tower_projection', perPlateStagesMs: [{}] });
    expect(profile.samples[0]).not.toHaveProperty('plateIds');
  });

  it('round-trips init through the message channel', async () => {
    const { workerClient } = setup();
    const r = await workerClient.init(MOCK_PROFILE_ACTIVATION);
    expect(r.ok).toBe(true);
  });

  it('routes preset draft reads and history-backed mutations through the Worker', async () => {
    const { workerClient } = setup();
    await workerClient.init(MOCK_PROFILE_ACTIVATION);
    const draft = await workerClient.getPresetDraft('printer', 'Bambu Lab X1 Carbon 0.4 nozzle');
    if (!draft.ok) throw new Error('expected printer source');
    expect(draft.optionMetadata.nozzle_temperature?.category).toBe('Temperature');
    const result = await workerClient.mutatePresetDraft({ kind: 'printer', canonicalName: draft.canonicalName,
      action: 'set', expectedRevision: draft.revision, key: 'nozzle_temperature', value: '225' }, presetContext);
    expect(result).toMatchObject({ ok: true, historyEntryDelta: 1, allPlateResultsInvalidated: true,
      effectiveValues: { nozzle_temperature: '225' } });
    expect(workerClient.getHistoryDiagnostics().worker.mutation.count).toBe(1);
  });

  it('runs the optional request hook before dispatching an operation', async () => {
    const calls: Array<[string, unknown[]]> = [];
    const { workerClient } = setup((op, args) => { calls.push([op, args]); });
    const r = await workerClient.init(MOCK_PROFILE_ACTIVATION);
    expect(r.ok).toBe(true);
    expect(calls).toEqual([['init', [MOCK_PROFILE_ACTIVATION]]]);
  });

  it('loads a model and slices with progress events', async () => {
    const { workerClient } = setup();
    await workerClient.init(MOCK_PROFILE_ACTIVATION);
    await workerClient.addModel(new Uint8Array(4), 'stl');
    const events: number[] = [];
    const r = await workerClient.slice({ layer_height: '0.2' }, (pct) => events.push(pct));
    expect(r.ok).toBe(true);
    expect(events.length).toBeGreaterThan(0);
  });

  it('rejects serial config/structural edits, Slice, Export, and Cancel before posting while Slice is active', async () => {
    const transport = new RecordingTransport();
    const workerClient = createWorkerClient(transport);
    transport.emit({ type: 'runtime-state', threaded: false, serialTerminalEpoch: '0' });

    const activeSlice = workerClient.slice({ layer_height: '0.2' });
    await Promise.resolve();
    expect(workerClient.getRuntimeExecutionState()).toEqual({
      threaded: false, sliceActive: true, serialSliceActive: true, serialTerminalEpoch: '0',
    });
    await expect(workerClient.setInstanceOffset(0, 0, 1, 2, 3))
      .resolves.toMatchObject({ error: 'slice_busy' });
    await expect(workerClient.setNativeScopedConfig({ scope: 'project' }, 'layer_height', '0.2'))
      .resolves.toMatchObject({ error: 'slice_busy' });
    await expect(workerClient.mutateNativeScopedConfig({ version: 1, operation: 'set',
      targets: [{ scope: 'project' }], key: 'layer_height', value: '0.2' }))
      .resolves.toMatchObject({ error: 'slice_busy' });
    await expect(workerClient.mutatePresetDraft({ kind: 'printer', canonicalName: 'Bambu Lab X1 Carbon 0.4 nozzle',
      action: 'reset-preset', expectedRevision: 0 }, presetContext))
      .resolves.toMatchObject({ error: 'slice_busy' });
    await expect(workerClient.cloneObjects([1]))
      .resolves.toMatchObject({ error: 'slice_busy' });
    const layerTarget = { objectId: 1, plateId: 'plate' };
    await expect(workerClient.previewLayerHeight(layerTarget)).rejects.toThrow('slice_busy');
    await expect(workerClient.finishLayerHeightStroke({ ...layerTarget, strokeId: 1 }))
      .resolves.toEqual({ ok: false, error: 'slice_busy' });
    await expect(workerClient.previewSplitObject(1))
      .resolves.toEqual({ ok: false, error: 'slice_busy' });
    await expect(workerClient.setObjectsAutoDrop([1], false))
      .resolves.toMatchObject({ error: 'slice_busy' });
    await expect(workerClient.undoHistory()).resolves.toMatchObject({ error: 'slice_busy' });
    await expect(workerClient.redoHistory()).resolves.toMatchObject({ error: 'slice_busy' });
    await expect(workerClient.jumpHistory('entry-1', 'undo'))
      .resolves.toMatchObject({ error: 'slice_busy' });
    await expect(workerClient.slice({ layer_height: '0.3' }))
      .resolves.toMatchObject({ error: 'slice_busy' });
    await expect(workerClient.exportGcodePlate({ receipt: { plateId: 'plate-1', inputStamp: 0,
      resultGeneration: '1', sliceTaskId: '1' }, filenameBase: '' })).resolves.toMatchObject({ error: 'slice_busy' });
    await expect(workerClient.cancel()).resolves.toMatchObject({ error: 'slice_busy' });
    await expect(workerClient.openHistorySession()).rejects.toThrow('slice_busy');
    await expect(workerClient.openPaintingSession({ version: 1, channel: 'mmu', historySessionId: 'h1', objectId: 1, instanceId: 2 }))
      .resolves.toMatchObject({ error: 'slice_busy' });
    await expect(workerClient.beginPaintingStroke({ version: 1, channel: 'mmu', sessionId: 'p1', revision: 0, tool: 'eraseAll', settings: {} }))
      .resolves.toMatchObject({ error: 'slice_busy' });
    await expect(workerClient.commitPaintingStroke({ version: 1, channel: 'mmu', sessionId: 'p1', revision: 0, strokeId: 's1' }))
      .resolves.toMatchObject({ error: 'slice_busy' });
    await expect(workerClient.settlePainting()).resolves.toMatchObject({ error: 'slice_busy' });
    await expect(workerClient.openMeasureSession({ version: 1, targets: [{ objectId: 1, instanceId: 2, volumeId: 3 }] }))
      .resolves.toMatchObject({ error: 'slice_busy' });
    await expect(workerClient.getMeasureDisplay({ version: 1, sessionId: 'ms-1', targetRevision: 1,
      event: { pointer: [0, 0], viewport: [0, 0, 100, 100], projection: [], view: [] } }))
      .resolves.toMatchObject({ error: 'slice_busy' });

    const requests = transport.posted.filter((message) => message.type === 'request');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ type: 'request', op: 'slice', serialTerminalEpoch: '0' });
    if (requests[0]?.type !== 'request') throw new Error('slice request was not posted');
    transport.emit({ type: 'runtime-state', threaded: false, serialTerminalEpoch: '1' });
    transport.emit({ type: 'response', id: requests[0].id, ok: true,
      result: { ok: false, error: 'cancelled' } });
    await expect(activeSlice).resolves.toMatchObject({ error: 'cancelled' });
    expect(workerClient.getRuntimeExecutionState()).toEqual({
      threaded: false, sliceActive: false, serialSliceActive: false, serialTerminalEpoch: '1',
    });
  });

  it('keeps threaded history requests non-blocking while a slice response is pending', async () => {
    const transport = new RecordingTransport();
    const workerClient = createWorkerClient(transport);
    transport.emit({ type: 'runtime-state', threaded: true, serialTerminalEpoch: '0' });

    const activeSlice = workerClient.slice({ layer_height: '0.2' });
    await Promise.resolve();
    expect(workerClient.getRuntimeExecutionState()).toEqual({
      threaded: true, sliceActive: true, serialSliceActive: false, serialTerminalEpoch: '0',
    });
    const undo = workerClient.undoHistory();
    const measure = workerClient.openMeasureSession({ version: 1, targets: [{ objectId: 1, instanceId: 2, volumeId: 3 }] });
    const requests = transport.posted.filter((message) => message.type === 'request');
    expect(requests.map((message) => message.type === 'request' ? message.op : '')).toEqual(['slice', 'undoHistory', 'openMeasureSession']);
    if (requests[0]?.type !== 'request' || requests[1]?.type !== 'request' || requests[2]?.type !== 'request')
      throw new Error('threaded requests were not posted');
    transport.emit({ type: 'response', id: requests[1].id, ok: true,
      result: { ok: false, error: 'unused' } });
    await expect(undo).resolves.toMatchObject({ error: 'unused' });
    transport.emit({ type: 'response', id: requests[2].id, ok: true, result: { error: 'unused' } });
    await expect(measure).resolves.toMatchObject({ error: 'unused' });
    expect(workerClient.getRuntimeExecutionState().sliceActive).toBe(true);
    const frame = workerClient.previewLayerHeight({ objectId: 1, plateId: 'plate' });
    const preview = transport.posted.at(-1);
    if (preview?.type !== 'request' || preview.op !== 'previewLayerHeight') throw new Error('layer preview was not admitted');
    transport.emit({ type: 'response', id: preview.id, ok: false, result: null, error: 'fixture response' });
    await expect(frame).rejects.toThrow('fixture response');
    const rejectedSlice = workerClient.slice({});
    const overlapping = transport.posted.at(-1);
    if (overlapping?.type !== 'request') throw new Error('overlapping slice was not posted');
    transport.emit({ type: 'response', id: overlapping.id, ok: true,
      result: { ok: false, error: 'slice_busy' } });
    await expect(rejectedSlice).resolves.toMatchObject({ error: 'slice_busy' });
    expect(workerClient.getRuntimeExecutionState().sliceActive).toBe(true);
    transport.emit({ type: 'response', id: requests[0].id, ok: true,
      result: { ok: false, error: 'cancelled' } });
    await expect(activeSlice).resolves.toMatchObject({ error: 'cancelled' });
    expect(workerClient.getRuntimeExecutionState().sliceActive).toBe(false);
  });

  it('keeps pthread progress wake-only while main-runtime admission diagnostics notify directly', async () => {
    const module = createMockModule({ threaded: true });
    const originalAddFunction = module.addFunction;
    let directNotifications = 0;
    module.addFunction = (fn, signature) => originalAddFunction((...args) => {
      directNotifications += 1;
      fn(...args);
    }, signature);
    const channel = new Channel();
    const workerClient = createWorkerClient(channel);
    void startWorker(async () => module, (msg) => channel.post(msg), (fn) => channel.onMessage(fn));
    await workerClient.init(MOCK_PROFILE_ACTIVATION);
    await workerClient.addModel(new Uint8Array(4), 'stl');
    const events: number[] = [];
    await workerClient.slice({}, (pct) => events.push(pct));
    expect(events).toContain(100);
    expect(module._functionRegistrations).toBe(1);
    expect(directNotifications).toBe(2); // validation + processing, never pthread progress
  });

  it('returns binary slice buffers as transferable-arrayable views', async () => {
    const { workerClient } = setup();
    await workerClient.init(MOCK_PROFILE_ACTIVATION);
    await workerClient.addModel(new Uint8Array(4), 'stl');
    const slice = await workerClient.slice({}, () => {});
    const res = await workerClient.getSliceResult(slice.receipt!);
    expect(res.toolpath.segmentCount).toBeGreaterThan(0);
    expect(res.toolpath.ends.byteLength).toBe(res.toolpath.segmentCount * 3 * 4);
  });

  it('round-trips project operations and transfers the exported archive', async () => {
    const { workerClient, channel } = setup();
    await workerClient.init(MOCK_PROFILE_ACTIVATION);
    await workerClient.addModel(new Uint8Array(4), 'stl');
    const events: number[] = [];
    const loaded = await workerClient.loadProject(new Uint8Array([0x50, 0x4b]), 'project', 'saved.3mf', (percent) => events.push(percent));
    expect(loaded.ok).toBe(true);
    expect(events).toContain(100);
    const rgba = new Uint8Array(512 * 512 * 4);
    const exported = await workerClient.exportProject({ expectedRevision: 1,
      thumbnails: [{ plateId: 'plate-1', width: 512, height: 512, rgba }] });
    expect(channel.transfers.some(items => items.includes(rgba.buffer))).toBe(true);
    expect(exported.ok).toBe(true);
    expect(exported.bytes.byteLength).toBeGreaterThan(0);
    const transfer = channel.transfers.find((items) => items.includes(exported.bytes.buffer));
    expect(transfer).toBeDefined();
  });

  it('delivers project-closed before replacement load progress', async () => {
    const { workerClient } = setup();
    await workerClient.init(MOCK_PROFILE_ACTIVATION);
    const events: string[] = [];
    const loaded = await workerClient.loadProject(new Uint8Array([0x50, 0x4b]), 'project', 'clean.3mf',
      (percent) => events.push(`progress:${percent}`),
      (plateSession) => events.push(`closed:${plateSession.currentPlateId}`));
    expect(loaded.ok).toBe(true);
    expect(events[0]).toMatch(/^closed:/);
    expect(events).toContain('progress:0');
  });

  it.each([false, true])('delivers threaded=%s main-runtime project progress while the native parser is still active', async (threaded) => {
    const module = createMockModule({ threaded });
    const originalCall = module.ccall;
    let nativeParserActive = false;
    module.ccall = (name, ret, argTypes, args) => {
      if (name !== 'orc_load_project_after_close') return originalCall(name, ret, argTypes, args);
      nativeParserActive = true;
      try { return originalCall(name, ret, argTypes, args); }
      finally { nativeParserActive = false; }
    };
    const channel = new Channel();
    const workerClient = createWorkerClient(channel);
    void startWorker(async () => module, (msg) => channel.post(msg), (fn) => channel.onMessage(fn));
    await workerClient.init(MOCK_PROFILE_ACTIVATION);
    const liveEvents: number[] = [];

    const loaded = await workerClient.loadProject(new Uint8Array([0x50, 0x4b]), 'project', 'live.3mf',
      (percent) => {
        if (nativeParserActive && percent > 0 && percent < 100) liveEvents.push(percent);
      });

    expect(loaded.ok).toBe(true);
    expect(liveEvents).toEqual([10, 55, 75, 90]);
  });

  it('drains nested threaded messages in global FIFO order with one active drainer', async () => {
    const module = createMockModule({ threaded: true });
    const channel = new Channel();
    const workerClient = createWorkerClient(channel);
    void startWorker(async () => module, (msg) => channel.post(msg), (fn) => channel.onMessage(fn));
    await workerClient.init(MOCK_PROFILE_ACTIVATION);
    const events: number[] = [];

    const loaded = await workerClient.loadProject(new Uint8Array([0x50, 0x4b]), 'project', 'nested.3mf',
      (percent) => {
        events.push(percent);
        if (percent === 0) {
          module._publishTaskMessage('1', {
            type: 'progress', kind: 'project-load', percent: 5, text: 'Nested FIFO progress',
          });
        }
      });

    expect(loaded.ok).toBe(true);
    expect(events).toEqual([0, 5, 10, 55, 75, 90, 100]);
  });

  it('forwards geometry-only project load progress through the threaded mailbox', async () => {
    const module = createMockModule({ threaded: true });
    const channel = new Channel();
    const workerClient = createWorkerClient(channel);
    void startWorker(async () => module, (msg) => channel.post(msg), (fn) => channel.onMessage(fn));
    await workerClient.init(MOCK_PROFILE_ACTIVATION);
    const events: number[] = [];
    const loaded = await workerClient.importProjectGeometry(new Uint8Array([0x50, 0x4b]), 'part.3mf', (percent) => events.push(percent));
    expect(loaded.ok).toBe(true);
    expect(events).toContain(100);
    expect(module._functionRegistrations).toBe(1);
  });

  it('transfers each v2 result ArrayBuffer exactly once from the worker', async () => {
    const { workerClient, channel } = setup();
    await workerClient.init(MOCK_PROFILE_ACTIVATION);
    await workerClient.addModel(new Uint8Array(4), 'stl');
    const slice = await workerClient.slice({});
    const result = await workerClient.getSliceResult(slice.receipt!);
    const responseTransfers = channel.transfers.find((items) => items.length > 5);
    expect(responseTransfers).toBeDefined();
    expect(new Set(responseTransfers as Transferable[]).size).toBe((responseTransfers as Transferable[]).length);
    expect(result.toolpath.starts).toBeInstanceOf(Float32Array);
    expect(result.toolpath.gcodeIds).toBeInstanceOf(Uint32Array);
  });

  it('rejects on missing op', async () => {
    const { workerClient } = setup();
    await expect((workerClient as unknown as { nope(): Promise<unknown> }).nope()).rejects.toThrow();
  });

  it('rejects a directional jump request without an explicit direction', async () => {
    const { workerClient } = setup();
    await expect((workerClient as unknown as { jumpHistory(id: string): Promise<unknown> }).jumpHistory('entry-1'))
      .rejects.toThrow('malformed history jump request');
  });

  it('publishes bounded Worker/client history timing diagnostics', async () => {
    const { workerClient, channel } = setup();
    const context = {
      selection: { mode: 'object' as const, objectIds: [], partIds: [], instanceIds: [] },
      activePlateId: null, gizmo: null, nativeScopedConfig: {},
    };
    await workerClient.runProjectHistoryTransaction('Add Cube', 'project', context,
      async () => workerClient.addShape('Cube'), context);
    await workerClient.undoHistory();
    await workerClient.getPlateSessionSnapshot();
    await workerClient.getPrimeTowerProjection();
    await workerClient.getFilamentSessionSnapshot();

    const observed = workerClient.getHistoryDiagnostics();
    expect(observed.worker.mutation.count).toBe(1);
    expect(observed.client.mutation.count).toBe(1);
    expect(observed.worker.directRestore.count).toBe(1);
    expect(observed.client.directRestore.count).toBe(1);
    expect(observed.worker.fullRestore.count).toBe(0);
    expect(observed.client.fullRestore.count).toBe(0);
    expect(observed.worker.reads).toMatchObject({
      plateSessionSnapshot: { count: 1 }, primeTowerProjection: { count: 1 }, filamentSessionSnapshot: { count: 1 },
    });
    expect(observed.client.reads).toMatchObject({
      plateSessionSnapshot: { count: 1 }, primeTowerProjection: { count: 1 }, filamentSessionSnapshot: { count: 1 },
    });

    // The direct path is a Worker event rather than a renderer-side guess.
    channel.post({ type: 'history-diagnostic', diagnostic: { kind: 'restore', path: 'direct', durationMs: 1 } });
    expect(workerClient.getHistoryDiagnostics().worker.directRestore).toMatchObject({ count: 2, lastMs: 1 });
  });

  it('round-trips a Prime Tower restore through the current SceneDelta contract', async () => {
    const module = createMockModule({ primeTowerFixture: true });
    const channel = new Channel();
    const workerClient = createWorkerClient(channel);
    void startWorker(async () => module, (msg, transfer) => channel.post(msg, transfer), (fn) => channel.onMessage(fn));
    await workerClient.init(MOCK_PROFILE_ACTIVATION);
    const projection = await workerClient.getPrimeTowerProjection();
    if (!projection.ok) throw new Error(projection.error);
    const plateId = projection.currentPlateId;
    const moved = await workerClient.movePrimeTower({ version: 1, plateId, revision: 0, x: 50, y: 60 });
    if (!moved.ok) throw new Error(moved.error);
    const restored = await workerClient.undoHistory();
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.impact).toMatchObject({ model: 'delta', preview: 'all' });
    expect(restored.context.plateSession?.currentPlateId).toBe(plateId);
    const restoredProjection = await workerClient.getPrimeTowerProjection();
    if (!restoredProjection.ok) throw new Error(restoredProjection.error);
    expect(restoredProjection.plates[0]?.position).toEqual({ x: 30, y: 40 });
    const diagnostics = workerClient.getHistoryDiagnostics();
    expect(diagnostics.worker.reads?.primeTowerProjection.count).toBe(2);
  });
});

describe('Mesh Boolean exclusive transport ownership', () => {
  it('rejects foreign commands before post through native completion and delayed publication', async () => {
    const transport = new RecordingTransport(), client = createWorkerClient(transport);
    let publish!: () => void;
    const publication = new Promise<void>(resolve => { publish = resolve; });
    let scoped!: typeof client;
    const operation = client.runExclusiveMeshOperation(async owner => {
      scoped = owner;
      const result = await owner.getModelStructure();
      await publication;
      return result;
    });
    const initial = transport.posted[0] as Extract<WorkerMessage, { type: 'request' }>;
    expect(initial.op).toBe('getModelStructure');
    const rejectForeign = async () => {
      const requests = [
        () => client.clearModel(), () => client.undoHistory(), () => client.cancel(),
        () => client.slice({}, () => {}), () => client.exportProject(),
        () => client.setNativeScopedConfig({ scope: 'project' }, 'wall_loops', '3'),
        () => client.meshBoolean({ entry: 'object', objectId: 1, keepPainting: false }),
      ];
      for (const request of requests) await expect(request()).rejects.toThrow('mesh_operation_busy');
      await expect(client.runExclusiveMeshOperation(async () => {})).rejects.toThrow('runtime_busy');
      expect(transport.posted).toHaveLength(1);
    };
    await rejectForeign();
    transport.emit({ type: 'response', id: initial.id, ok: true, result: { ok: true, objects: [] } });
    await Promise.resolve();
    await rejectForeign(); // native RPC has finished; scene publication still owns admission
    publish();
    await expect(operation).resolves.toEqual({ ok: true, objects: [] });
    await expect(scoped.clearModel()).rejects.toThrow('mesh_operation_scope_closed');
    expect(transport.posted).toHaveLength(1);
    const next = client.getModelStructure();
    const message = transport.posted[1] as Extract<WorkerMessage, { type: 'request' }>;
    transport.emit({ type: 'response', id: message.id, ok: true, result: { ok: true, objects: [] } });
    await next;
  });

  it.each([true, false])('does not queue a Boolean behind a running slice (threaded=%s)', async threaded => {
    const transport = new RecordingTransport(), client = createWorkerClient(transport);
    transport.emit({ type: 'runtime-state', threaded, serialTerminalEpoch: '0' });
    const slice = client.slice({}, () => {});
    let entered = false;
    await expect(client.runExclusiveMeshOperation(async () => { entered = true; })).rejects.toThrow('runtime_busy');
    expect(entered).toBe(false);
    expect(transport.posted).toHaveLength(1);
    const request = transport.posted[0] as Extract<WorkerMessage, { type: 'request' }>;
    transport.emit({ type: 'response', id: request.id, ok: true, result: {} });
    await slice;
    await expect(client.runExclusiveMeshOperation(async () => 'available')).resolves.toBe('available');
  });

  it('releases on a business exception and propagates fatal retirement without queued work', async () => {
    const transport = new RecordingTransport(), client = createWorkerClient(transport);
    await expect(client.runExclusiveMeshOperation(async () => { throw new Error('invalid operand'); })).rejects.toThrow('invalid operand');
    const failing = client.runExclusiveMeshOperation(owner => owner.getModelStructure());
    transport.emit({ type: 'fatal', error: 'Worker terminated' });
    await expect(failing).rejects.toThrow('Worker terminated');
    await expect(client.clearModel()).rejects.toThrow('Worker terminated');
    expect(transport.posted).toHaveLength(1);
  });
});
