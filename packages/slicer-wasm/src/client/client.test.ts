import { MOCK_PROFILE_ACTIVATION } from './testing/mock-module';
import { NEO_VERSION } from './version';
// packages/slicer-wasm/src/client/client.test.ts
// Contract tests for the typed bridge client, driven against the
// bridge-shaped mock module (Task 1). These pin the M2 bridge
// contract that Task 7 implements in C++.
import { afterEach, describe, it, expect, vi } from 'vitest';
import { createMockModule, type MockFeature } from './testing/mock-module';
import { createClient, normalizeSceneDelta } from './client';
import { writeBytes } from './heap';
import { PREVIEW_TEXT_CHUNK_MAX_BYTES, PREVIEW_TEXT_CHUNK_MAX_RESPONSE_BYTES } from './types';
import type { ModelTransform, VolumeType } from './types';

const presetContext = { selection: { mode: 'object' as const, objectIds: [], partIds: [], instanceIds: [] },
  activePlateId: null, gizmo: null, nativeScopedConfig: {} };

function makeClient() {
  return createClient(async () => createMockModule());
}

function wireColour(effective: string, provenance: 'preset' | 'user' = 'preset') {
  return { effective, provenance,
    native: { representative: effective, multi_colour: effective, type: '1' },
    display: { mode: 'solid', colors: [effective] } };
}

describe('SlicerClient bridge contract', () => {
  it('copies and releases the native mix triangle pixels', async () => {
    const pixels = new Uint8Array([0, 0, 0, 0, 255, 80, 20, 255]);
    const module = createMockModule({ mixTrianglePalette: { width: 2, height: 1, pixels } });
    const client = createClient(async () => module);
    await client.getBuildInfo();
    const freedBefore = module._freedPointers.length;
    const palette = await client.getMixTrianglePalette(['#FF0000', '#00FF00', '#0000FF']);
    expect(palette).toEqual({ width: 2, height: 1, pixels: new Uint8ClampedArray(pixels) });
    expect(module._freedPointers).toHaveLength(freedBefore + 2);
    const pointer = module._freedPointers.at(-1)!;
    expect(module.HEAPU8.slice(pointer, pointer + pixels.length)).toEqual(pixels);
    module.HEAPU8.fill(0, pointer, pointer + pixels.length);
    expect(palette.pixels).toEqual(new Uint8ClampedArray(pixels));
  });

  it('reads the native build identity and rejects a foreign Neo release before initialization', async () => {
    const module = createMockModule();
    const client = createClient(async () => module);
    expect(await client.getBuildInfo()).toEqual({ neoVersion: NEO_VERSION, coreRevision: '0'.repeat(40) });
    const ccall = module.ccall.bind(module);
    module.ccall = (name, ret, types, args) => {
      if (name === 'orc_get_build_info') {
        const bytes = new TextEncoder().encode('{"neoVersion":"0.0.0","coreRevision":"foreign"}\u0000');
        const ptr = module._malloc(bytes.length);
        module.HEAPU8.set(bytes, ptr);
        return ptr;
      }
      return ccall(name, ret, types, args);
    };
    await expect(client.init(MOCK_PROFILE_ACTIVATION)).rejects.toThrow('WASM build identity');
  });
  it.each([false, true])('copies slice thumbnail pixels into native admission and frees the input on failure=%s', async fail => {
    const module = createMockModule();
    const client = createClient(async () => module);
    await client.init(MOCK_PROFILE_ACTIVATION);
    await client.addModel(new Uint8Array(4), 'stl');
    const snapshot = await client.getPlateSessionSnapshot();
    if (!snapshot.ok) throw new Error(snapshot.error);
    const image = { width: 2, height: 1, rgba: new Uint8Array([255, 0, 0, 255, 0, 0, 255, 255]) };
    const original = module.ccall.bind(module);
    let pixels = 0;
    module.ccall = (name, ret, types, args) => {
      if (name === 'orc_slice_plate') {
        const payload = JSON.parse(String(args?.[3]));
        pixels = payload.pixels_ptr;
        expect(payload).toMatchObject({ width: 2, height: 1, pixels_length: 8 });
        expect(module.HEAPU8.slice(pixels, pixels + 8)).toEqual(image.rgba);
        if (fail) throw new Error('admission failed');
      }
      return original(name, ret, types, args);
    };
    const result = client.slicePlate({ plateId: snapshot.currentPlateId,
      inputRevision: snapshot.inputRevisions![snapshot.currentPlateId] }, {}, undefined, undefined, image);
    if (fail) await expect(result).rejects.toThrow('admission failed');
    else expect((await result).ok).toBe(true);
    expect(pixels).toBeGreaterThan(0);
    expect(module._freedPointers).toContain(pixels);
  });

  it('rejects malformed slice thumbnail buffers before native allocation', async () => {
    const module = createMockModule();
    const allocate = vi.spyOn(module, '_malloc');
    await expect(createClient(async () => module).slicePlate({ plateId: 'a', inputRevision: 1 }, {}, undefined, undefined,
      { width: 2, height: 2, rgba: new Uint8Array(4) })).rejects.toThrow('invalid RGBA thumbnail');
    expect(allocate).not.toHaveBeenCalled();
  });

  it.each([false, true])('delivers durable phase diagnostics before the terminal (threaded=%s)', async threaded => {
    const diagnostic = { key: 'native:12', severity: 'warning' as const, message: 'Detail '.repeat(1000), objectIds: ['42'] };
    const module = createMockModule({ threaded, sliceWarnings: [diagnostic], sliceValidationDiagnostics: [diagnostic] });
    const client = createClient(async () => module);
    await client.init(MOCK_PROFILE_ACTIVATION);
    await client.addModel(new Uint8Array(4), 'stl');
    const snapshot = await client.getPlateSessionSnapshot();
    if (!snapshot.ok) throw new Error(snapshot.error);
    const target = { plateId: snapshot.currentPlateId, inputRevision: snapshot.inputRevisions![snapshot.currentPlateId] };
    const events: import('./types').SliceDiagnosticEvent[] = [];
    const result = await client.slicePlate(target, {}, undefined, e => events.push(e));
    expect(result.ok).toBe(true);
    expect(events.map(e => e.phase)).toEqual(['validation', 'processing', 'slicing']);
    expect(events[0].diagnostics).toEqual([diagnostic]);
    expect(result.warnings).toEqual([diagnostic]);
    expect(events.every(e => e.taskId === result.receipt!.sliceTaskId && e.plateId === target.plateId)).toBe(true);
    module._publishTaskMessage(result.receipt!.sliceTaskId, { type: 'slice-diagnostics', kind: 'slice',
      plate_id: target.plateId, entry_incarnation: '1', input_revision: target.inputRevision,
      phase: 'validation', diagnostics: [diagnostic] });
    const next: import('./types').SliceDiagnosticEvent[] = [];
    await client.slicePlate(target, {}, undefined, e => next.push(e));
    expect(next).toHaveLength(3);
    expect(next.every(e => e.taskId !== result.receipt!.sliceTaskId)).toBe(true);
  });

  it('retains validation warnings alongside a blocking error without starting processing', async () => {
    const diagnostics = [
      { key: 'speed', severity: 'warning' as const, message: 'Speed capped', objectIds: [] },
      { key: 'height', severity: 'error' as const, message: 'Layer height invalid', objectIds: ['42'] },
    ];
    const client = createClient(async () => createMockModule({ sliceValidationDiagnostics: diagnostics }));
    await client.init(MOCK_PROFILE_ACTIVATION); await client.addModel(new Uint8Array(4), 'stl');
    const snapshot = await client.getPlateSessionSnapshot();
    if (!snapshot.ok) throw new Error(snapshot.error);
    const events: import('./types').SliceDiagnosticEvent[] = [];
    const result = await client.slicePlate({ plateId: snapshot.currentPlateId,
      inputRevision: snapshot.inputRevisions![snapshot.currentPlateId] }, {}, undefined, e => events.push(e));
    expect(result).toMatchObject({ ok: false, error: 'Layer height invalid' });
    expect(events.map(e => e.phase)).toEqual(['validation']);
    expect(events[0].diagnostics).toEqual(diagnostics);
  });

  it('keeps mock Printer topology receipts, Bambu SEMM, resets and history consistent', async () => {
    const client = makeClient(); await client.init(MOCK_PROFILE_ACTIVATION);
    const profiles = await client.getProfileSnapshot();
    if (!profiles.ok) throw new Error(profiles.error);
    const name = profiles.printer.name;
    const read = async () => {
      const result = await client.getPresetDraft('printer', name);
      if (!result.ok) throw new Error(result.error);
      return result;
    };
    const initial = await read();
    const edited = await client.mutatePresetDraft({kind:'printer',canonicalName:name,expectedRevision:initial.revision,
      action:'set',key:'extruders_count',value:'3'},presetContext);
    expect(edited.ok, JSON.stringify(edited)).toBe(true);
    if (!edited.ok) throw new Error(edited.error);
    expect(edited.effectiveValues.extruders_count).toBe('3');
    expect(edited.effectiveValues.single_extruder_multi_material).toBe('1');
    expect(edited.optionMetadata.extruders_count.readonly).toBe(false);
    expect(edited.filamentSession.capabilities.nozzleCount).toBe(3);
    await client.undoHistory();
    expect((await read()).effectiveValues.extruders_count).toBe(initial.effectiveValues.extruders_count);
    await client.redoHistory();
    expect((await read()).effectiveValues.extruders_count).toBe('3');
    const beforeRejected = await read();
    expect(await client.mutatePresetDraft({kind:'printer',canonicalName:name,expectedRevision:beforeRejected.revision,
      action:'set',key:'extruders_count',value:'65'},presetContext)).toMatchObject({ok:false});
    expect(await read()).toEqual(beforeRejected);
    const reset = await client.mutatePresetDraft({kind:'printer',canonicalName:name,expectedRevision:beforeRejected.revision,
      action:'reset-category',fields:[{key:'extruders_count',kind:'shared'},{key:'single_extruder_multi_material',kind:'shared'}]},presetContext);
    expect(reset.ok, JSON.stringify(reset)).toBe(true);
    expect((await read()).effectiveValues.extruders_count).toBe(initial.effectiveValues.extruders_count);
  });
  it('resets a mixed Filament batch once and preserves other explicit ownership through history', async () => {
    const client = makeClient(); await client.init(MOCK_PROFILE_ACTIVATION);
    const read = async () => { const value = await client.getPresetDraft('filament', 'Generic PLA @System');
      if (!value.ok) throw new Error(value.error); return value; };
    const base = await read();
    const edit = async (key: string, index: number, value: number) => client.mutatePresetDraft({
      kind: 'filament', canonicalName: base.canonicalName, expectedRevision: (await read()).revision,
      action: 'set-element', key, index, scalarType: 'float', value,
    }, presetContext);
    expect(await edit('filament_flow_ratio', 0, 1)).toMatchObject({ok: true});
    expect(await edit('filament_flow_ratio', 1, 0.9)).toMatchObject({ok: true});
    expect(await edit('filament_diameter', 0, 1.8)).toMatchObject({ok: true});
    await client.mutatePresetDraft({kind:'filament',canonicalName:base.canonicalName,
      expectedRevision:(await read()).revision,action:'set',key:'filament_vendor',value:'Batch vendor'},presetContext);
    const before = await read(), history = await client.getHistoryStatus();
    const fields = [{key:'filament_flow_ratio',kind:'indexed' as const,index:1},
      {key:'filament_diameter',kind:'indexed' as const,index:0},{key:'filament_vendor',kind:'shared' as const}];
    for (const invalid of [ [...fields,{key:'unknown_option',kind:'shared' as const}],
      [...fields,fields[0]], [fields[0],{key:'filament_diameter',kind:'indexed' as const,index:99}],
    ]) {
      expect(await client.mutatePresetDraft({kind:'filament',canonicalName:base.canonicalName,
        expectedRevision:before.revision,action:'reset-category',fields:invalid},presetContext)).toMatchObject({ok:false});
      expect(await read()).toEqual(before);
      expect(await client.getHistoryStatus()).toEqual(history);
    }
    const reset = await client.mutatePresetDraft({kind:'filament',canonicalName:base.canonicalName,
      expectedRevision:before.revision,action:'reset-category',fields},presetContext);
    expect(reset).toMatchObject({ok:true,historyEntryDelta:1});
    const after = await read();
    expect(after.editorVectors.filament_flow_ratio.overrideValues).toEqual([{value:1},null]);
    expect(after.editorVectors.filament_diameter.effectiveValues).toEqual(base.editorVectors.filament_diameter.sourceValues);
    expect(after.effectiveValues.filament_vendor).toBe(base.sourceValues.filament_vendor);
    expect((await client.getHistoryStatus()).undoEntries).toHaveLength(history.undoEntries.length+1);
    await client.undoHistory();
    expect((await read()).overrides).toEqual(before.overrides);
    await client.redoHistory();
    expect((await read()).overrides).toEqual(after.overrides);
  });

  it('atomically resets Print fields at different indices with a shared scalar', async () => {
    const client = makeClient(); await client.init(MOCK_PROFILE_ACTIVATION);
    const read = async () => {const result = await client.getPrintConfigEditor(); if (!result.ok) throw new Error(result.error); return result;};
    for (const [key,index,value] of [['outer_wall_speed',0,200],['outer_wall_speed',2,175]] as const) {
      expect(await client.mutateNativeScopedConfig({version:1,operation:'set-element',targets:[{scope:'project'}],
        expectedRevision:(await read()).revision,key,index,scalarType:'float',value})).toMatchObject({ok:true});
    }
    await client.mutateNativeScopedConfig({version:1,operation:'set-element',targets:[{scope:'project'}],
      expectedRevision:(await read()).revision,key:'enable_overhang_speed',index:1,scalarType:'bool',value:false});
    await client.mutateNativeScopedConfig({version:1,operation:'set',targets:[{scope:'project'}],key:'layer_height',value:'0.17'});
    const before=await read();
    const fields = [{key:'outer_wall_speed',kind:'indexed' as const,index:2},
      {key:'enable_overhang_speed',kind:'indexed' as const,index:1},{key:'layer_height',kind:'shared' as const}];
    for (const invalid of [[...fields,fields[0]],[...fields,{key:'outer_wall_speed',kind:'indexed' as const,index:9}]]) {
      expect(await client.mutateNativeScopedConfig({version:1,operation:'reset-fields',targets:[{scope:'project'}],
        expectedRevision:before.revision,fields:invalid})).toMatchObject({ok:false});
      expect(await read()).toEqual(before);
    }
    const tx=await client.beginHistory('Reset mixed Print fields','project',presetContext);
    expect(await client.mutateNativeScopedConfig({version:1,operation:'reset-fields',targets:[{scope:'project'}],
      expectedRevision:before.revision,fields})).toMatchObject({ok:true});
    await client.commitHistory(tx,presetContext);
    const after=await read();
    expect(after.editorVectors.outer_wall_speed.overrideValues).toEqual([{value:200},null,null]);
    expect(after.editorVectors.enable_overhang_speed.overrideValues).toEqual([null,null,null]);
    expect(after.effectiveValues.layer_height).toBe('0.2');
    await client.undoHistory(); expect((await read()).editorVectors).toEqual(before.editorVectors);
    expect((await read()).effectiveValues.layer_height).toBe('0.17');
    await client.redoHistory(); expect((await read()).editorVectors).toEqual(after.editorVectors);
  });
  it.each(['missing', 'duplicate-choice', 'wrong-default', 'null-default', 'missing-nozzle', 'bad-index', 'missing-field', 'bad-length'])(
    'rejects %s native selection metadata rather than inventing a binding', async mode => {
      const module = createMockModule();
      const original = module.ccall;
      module.ccall = (name, ret, types, args) => {
        const pointer = original(name, ret, types, args);
        if (name !== 'orc_get_preset_draft') return pointer;
        const payload = JSON.parse(module.UTF8ToString(Number(pointer)));
        module._free(Number(pointer));
        const selection = payload.editor_selection;
        if (mode === 'missing') delete payload.editor_selection;
        if (mode === 'duplicate-choice') selection.choices.push(selection.choices[0]);
        if (mode === 'wrong-default') selection.nozzles[0].initial_choice_id = 'missing';
        if (mode === 'null-default') selection.nozzles[0].default_choice_id = null;
        if (mode === 'missing-nozzle') selection.nozzles = [];
        if (mode === 'bad-index') selection.field_bindings.nozzle_diameter.bindings[0].index = 100;
        if (mode === 'missing-field') delete selection.field_bindings.nozzle_diameter;
        if (mode === 'bad-length') selection.field_bindings.nozzle_diameter.bindings = [];
        const bytes = new TextEncoder().encode(JSON.stringify(payload) + '\0');
        const replacement = module._malloc(bytes.length); module.HEAPU8.set(bytes, Number(replacement));
        return replacement;
      };
      const client = createClient(async () => module); await client.init(MOCK_PROFILE_ACTIVATION);
      expect(await client.getPresetDraft('printer', 'Bambu Lab X1 Carbon 0.4 nozzle'))
        .toMatchObject({ ok: false, errorCode: 'invalid_response' });
    });

  it('preserves unavailable mappings and a valid native index beyond short serialized vectors', async () => {
    const module = createMockModule(); const original = module.ccall;
    module.ccall = (name, ret, types, args) => {
      const pointer = original(name, ret, types, args);
      if (name !== 'orc_get_print_config_editor') return pointer;
      const payload = JSON.parse(module.UTF8ToString(Number(pointer))); module._free(Number(pointer));
      payload.editor_vectors.outer_wall_speed.source_values = [200];
      payload.editor_vectors.outer_wall_speed.effective_values = [210];
      payload.editor_selection.field_bindings.outer_wall_speed.bindings[1] = { kind: 'unavailable' };
      const bytes = new TextEncoder().encode(JSON.stringify(payload) + '\0');
      const replacement = module._malloc(bytes.length); module.HEAPU8.set(bytes, Number(replacement)); return replacement;
    };
    const client = createClient(async () => module); const snapshot = await client.getPrintConfigEditor();
    if (!snapshot.ok) throw new Error(snapshot.error);
    expect(snapshot.editorSelection.fieldBindings.outer_wall_speed).toEqual({ kind: 'per_selection', bindings: [
      { kind: 'indexed', index: 0 }, { kind: 'unavailable' }, { kind: 'indexed', index: 2 },
    ] });
    expect(snapshot.editorVectors.outer_wall_speed).toMatchObject({ indexCount: 3, sourceValues: [200], effectiveValues: [210] });
  });
  it.each(['owned-null', 'wrong-origin', 'missing-origins', 'short-origins', 'wrong-target', 'wrong-target-scope', 'false-local-key'])('rejects malformed scoped %s receipts', async mode => {
    const module = createMockModule(), original = module.ccall;
    module.ccall = (name, ret, types, args) => {
      const pointer = original(name, ret, types, args);
      if(name !== 'orc_get_scoped_config_editor') return pointer;
      const payload = JSON.parse(module.UTF8ToString(Number(pointer))); module._free(Number(pointer));
      const target = payload.targets[0];
      if(mode==='owned-null') { target.editor_vectors.outer_wall_speed.override_values[1]={value:null}; target.local_keys.push('outer_wall_speed'); }
      if(mode==='wrong-origin') target.source_scopes.indexed.outer_wall_speed[0]='object';
      if(mode==='missing-origins') delete target.source_scopes.indexed.outer_wall_speed;
      if(mode==='short-origins') target.source_scopes.indexed.outer_wall_speed.pop();
      if(mode==='wrong-target') target.target.id='99999';
      if(mode==='wrong-target-scope') target.target.scope='part';
      if(mode==='false-local-key') target.local_keys.push('outer_wall_speed');
      const bytes = new TextEncoder().encode(JSON.stringify(payload)+'\0'); const replacement = module._malloc(bytes.length);
      module.HEAPU8.set(bytes,Number(replacement)); return replacement;
    };
    const client = createClient(async()=>module); await client.init(MOCK_PROFILE_ACTIVATION); await client.addShape('Cube','scoped');
    const structure=await client.getModelStructure(); if(!structure.ok) throw new Error(structure.error);
    expect(await client.getScopedConfigEditor({version:1,targets:[{scope:'object',id:structure.objects[0].id}]}))
      .toMatchObject({ok:false,errorCode:'invalid_response'});
  });
  it('keeps object/part-only shared Process enums in native-shaped scoped snapshots and mutations', async () => {
    const client=makeClient();await client.init(MOCK_PROFILE_ACTIVATION);await client.addShape('Cube','scoped enum');
    const structure=await client.getModelStructure();if(!structure.ok)throw Error(structure.error);
    const targets=[{scope:'object' as const,id:structure.objects[0].id}];
    const before=await client.getScopedConfigEditor({version:1,targets});if(!before.ok)throw Error(before.error);
    expect(before.optionMetadata.sparse_infill_pattern.scopes).toEqual(['object','part']);
    expect(before.editorSelection.fieldBindings.sparse_infill_pattern).toEqual({kind:'shared'});
    expect(before.targets[0]).toMatchObject({sourceValues:{sparse_infill_pattern:'grid'},effectiveValues:{sparse_infill_pattern:'grid'},sourceScopes:{shared:{sparse_infill_pattern:'preset'}}});
    expect(await client.mutateNativeScopedConfig({version:1,operation:'set',targets,key:'sparse_infill_pattern',value:'gyroid'})).toMatchObject({ok:true});
    const after=await client.getScopedConfigEditor({version:1,targets});if(!after.ok)throw Error(after.error);
    expect(after.targets[0]).toMatchObject({sourceValues:{sparse_infill_pattern:'grid'},effectiveValues:{sparse_infill_pattern:'gyroid'},localKeys:expect.arrayContaining(['sparse_infill_pattern'])});
  });
  const arrangement = { scope: 'all' as const, distance: 0, rotate: false, alignY: false, multipleMaterials: true, avoidCalibration: true,
    context: { selection: { mode: 'object' as const, objectIds: [], instanceIds: [], partIds: [] }, activePlateId: null, gizmo: null, nativeScopedConfig: {} } };
  const arrangementCompletion = { ok: true, cancelled: false, changed: false, placed: 0, unplaced: [], plate_limit_reached: false };
  it.each([false, true])('decodes arrangement completion and its separate progress (threaded=%s)', async (threaded) => {
    const module = createMockModule({ threaded });
    const progress: number[] = [], otherProgress: number[] = [];
    const client = createClient(async () => module, pct => otherProgress.push(pct));
    expect(await client.arrange(arrangement, pct => progress.push(pct))).toMatchObject({ ok: true, changed: false, placed: 0 });
    expect(progress).toEqual([50]); expect(otherProgress).toEqual([]);
  });
  it('rejects malformed placement diagnostics', async () => {
    const client = createClient(async () => createMockModule({ arrangementResult: { ...arrangementCompletion, placed: 1, unplaced: [{ instance_id: 2, reason: 'invented' }] } }));
    expect(await client.arrange(arrangement)).toMatchObject({ ok: false });
  });
  it.each(['cancelled', 'changed', 'placed', 'unplaced', 'plate_limit_reached'])('rejects missing arrangement %s', async (field) => {
    const result: Record<string, unknown> = { ...arrangementCompletion };
    delete result[field];
    const client = createClient(async () => createMockModule({ arrangementResult: result }));
    expect(await client.arrange(arrangement)).toMatchObject({ ok: false, error: 'Invalid arrangement diagnostics' });
  });
  it.each([
    { cancelled: 0 }, { plate_limit_reached: 0 }, { changed: true },
    { cancelled: true, changed: true }, { cancelled: true, placed: 1 },
    { cancelled: true, unplaced: [{ instance_id: 2, reason: 'unfit' }] },
    { cancelled: true, plate_limit_reached: true }, { plate_session: {} },
  ])('rejects inconsistent arrangement completion %j', async (patch) => {
    const client = createClient(async () => createMockModule({ arrangementResult: { ...arrangementCompletion, ...patch } }));
    expect(await client.arrange(arrangement)).toMatchObject({ ok: false });
  });
  it('decodes complete cancellation diagnostics without synthesizing omitted fields', async () => {
    const client = createClient(async () => createMockModule({ arrangementResult: { ...arrangementCompletion, cancelled: true } }));
    expect(await client.arrange(arrangement)).toEqual({ ok: true, cancelled: true, changed: false, placed: 0, unplaced: [], plateLimitReached: false });
  });
  function arrangementPlateReceipt(): Record<string, unknown> {
    const module = createMockModule();
    const read = (name: string) => {
      const pointer = Number(module.ccall(name, 'number', [], []));
      try { return JSON.parse(module.UTF8ToString(pointer)); } finally { module._free(pointer); }
    };
    return { ...read('orc_mark_shared_configuration_mutation'),
      native_scoped_config: read('orc_get_native_scoped_config').native_scoped_config };
  }
  it('decodes the complete receipt required to publish a changed arrangement', async () => {
    const receipt = arrangementPlateReceipt();
    const client = createClient(async () => createMockModule({ arrangementResult: { ...arrangementCompletion, changed: true, plate_session: receipt } }));
    const result = await client.arrange(arrangement);
    expect(result).toMatchObject({ ok: true, cancelled: false, changed: true });
    if (!result.ok || !result.changed) throw new Error('expected changed arrangement');
    expect(Object.keys(result.plateSession.inputRevisions)).toEqual(result.plateSession.plates.map(plate => plate.plateId));
    expect(result.plateSession.nativeScopedConfig).toBeDefined();
  });
  it.each(['input_revisions', 'affected_plate_ids_before', 'affected_plate_ids_after', 'affected_plate_ids', 'dirty_reasons', 'native_scoped_config'])(
    'rejects changed arrangement without %s', async (field) => {
      const receipt = arrangementPlateReceipt();
      delete receipt[field];
      const client = createClient(async () => createMockModule({ arrangementResult: { ...arrangementCompletion, changed: true, plate_session: receipt } }));
      expect(await client.arrange(arrangement)).toMatchObject({ ok: false, error: 'Incomplete arrangement plate receipt' });
    },
  );
  it.each([{}, { invalid: -1 }])('rejects incomplete or malformed arrangement revisions %j', async (revisions) => {
    const receipt = { ...arrangementPlateReceipt(), input_revisions: revisions };
    const client = createClient(async () => createMockModule({ arrangementResult: { ...arrangementCompletion, changed: true, plate_session: receipt } }));
    expect(await client.arrange(arrangement)).toMatchObject({ ok: false, error: 'Incomplete arrangement plate receipt' });
  });
  it('validates the native retained-geometry proof and its complete transform transport', () => {
    const transform = { offset: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], mirror: [1, 1, 1] };
    const native = { version: 1, object_ids: [1], volume_ids: [2], instance_ids: [3], plate_ids: ['plate-1'],
      object_order: [1], retained_renderer_object_ids: [1], retained_volume_transforms: [{ volume_id: 2, transform }] };
    expect(normalizeSceneDelta(native)).toMatchObject({ retainedRendererObjectIds: [1],
      retainedVolumeTransforms: [{ volumeId: 2, transform }] });
    expect(normalizeSceneDelta({ ...native, retained_renderer_object_ids: [99] })).toBeUndefined();
    expect(normalizeSceneDelta({ ...native, retained_volume_transforms: undefined })).toBeUndefined();
    expect(normalizeSceneDelta({ ...native, retained_volume_transforms: [{ volume_id: 99, transform }] })).toBeUndefined();
  });
  const originalPerformanceMemory = Object.getOwnPropertyDescriptor(performance, 'memory');

  afterEach(() => {
    if (originalPerformanceMemory) Object.defineProperty(performance, 'memory', originalPerformanceMemory);
    else delete (performance as Performance & { memory?: unknown }).memory;
  });

  it('reads Worker JavaScript heap and WASM linear-memory capacity without a native profiling hook', async () => {
    Object.defineProperty(performance, 'memory', { configurable: true, value: { usedJSHeapSize: 123 } });
    const module = createMockModule();
    await expect(createClient(async () => module).getRuntimeMemory()).resolves.toEqual({
      jsHeapUsedBytes: 123,
      wasmLinearMemoryBytes: module.HEAPU8.buffer.byteLength,
    });
  });

  it('normalizes the strict scalar native Prime Tower profile schema', async () => {
    const aggregateStages = {
      session_preparation: 0.1, bounds_scan: 0.2, effective_config_construction: 1,
      plate_local_model_construction: 2, used_slot_summary_hit: 0.1, used_slot_summary_delta: 0.2,
      used_slot_full_scan_fallback: 2.7, used_slot_scan: 3, printable_height_bounds_scan: 4,
      direct_wipe_tower_estimate: 5, print_apply_wipe_tower_data_fallback: 0,
      footprint_bands_projection_json: 6,
      final_json_serialization: 0.7, final_json_copy: 0.8, total: 23.8,
    };
    const plateStages = {
      effective_config_construction: 0.1, plate_local_model_construction: 0.2,
      used_slot_summary_hit: 0.01, used_slot_summary_delta: 0.02,
      used_slot_full_scan_fallback: 0.27, used_slot_scan: 0.3, printable_height_bounds_scan: 0.4,
      direct_wipe_tower_estimate: 0.5, print_apply_wipe_tower_data_fallback: 0,
      footprint_bands_projection_json: 0.6, total: 2.1,
    };
    const profile = await createClient(async () => createMockModule({ nativePerformanceProfile: {
      version: 1, samples: [{ operation: 'prime_tower_projection', stages_ms: aggregateStages,
        per_plate_stages_ms: [plateStages, plateStages] }],
    } })).takeNativePerformanceProfile!();
    expect(profile).toEqual({ version: 1, samples: [{ operation: 'prime_tower_projection',
      stagesMs: aggregateStages, perPlateStagesMs: [plateStages, plateStages] }] });
  });

  it('rejects malformed Prime Tower native profile stage shape', async () => {
    const profile = { version: 1, samples: [{ operation: 'prime_tower_projection', stages_ms: {
      total: 1,
    }, per_plate_stages_ms: [] }] };
    await expect(createClient(async () => createMockModule({ nativePerformanceProfile: profile }))
      .takeNativePerformanceProfile!()).rejects.toThrow('invalid prime tower performance stages');
  });

  it('keeps disabled prime towers non-empty while clearing eligibility', async () => {
    const module = createMockModule({ primeTowerFixture: true });
    const c = createClient(async () => module);
    const enabled = await c.getPrimeTowerProjection();
    expect(enabled).toMatchObject({ ok: true, plates: [{ eligible: true, empty: false }] });
    const disabled = await c.setNativeScopedConfig({ scope: 'project' }, 'enable_prime_tower', '0');
    expect(disabled).toMatchObject({ ok: true });
    const projection = await c.getPrimeTowerProjection();
    expect(projection).toMatchObject({ ok: true, plates: [{ eligible: false, empty: false, usedSlots: [] }] });
  });

  it('normalizes the native Prime Tower projection and keeps geometry out of React', async () => {
    const payload = {
      ok: true, version: 1, current_plate_id: 'plate-session-1-plate-1',
      build_area: { min_x: 0, max_x: 200, min_y: 0, max_y: 200, max_z: 300 },
      plates: [{ plate_id: 'plate-session-1-plate-1', display_index: 0,
        eligible: true, empty: false, forced: false, used_slots: [1, 2],
        width: 60, depth: 20, height: 10, position: { x: 15, y: 220 }, rotation: 90,
        brim_margin: 3, footprint: { min_x: -8, max_x: 18, min_y: 217, max_y: 283 },
        bands: [
          { slot: 1, start_depth: 0, end_depth: 10, colour: '#333333', opacity: 0.66 },
          { slot: 2, start_depth: 10, end_depth: 20, colour: '#FFD700', opacity: 0.66 },
        ], build_area: { min_x: 0, max_x: 200, min_y: 0, max_y: 200, max_z: 300 } }],
    };
    const result = await createClient(async () => createMockModule({ primeTowerProjection: payload }))
      .getPrimeTowerProjection();
    expect(result).toEqual({ ok: true, version: 1, currentPlateId: 'plate-session-1-plate-1',
      buildArea: { minX: 0, maxX: 200, minY: 0, maxY: 200, maxZ: 300 }, plates: [{
        plateId: 'plate-session-1-plate-1', displayIndex: 0, eligible: true, empty: false, forced: false,
        usedSlots: [1, 2], width: 60, depth: 20, height: 10, position: { x: 15, y: 220 }, rotation: 90,
        brimMargin: 3, footprint: { minX: -8, maxX: 18, minY: 217, maxY: 283 },
        bands: [{ slot: 1, startDepth: 0, endDepth: 10, colour: '#333333', opacity: 0.66 },
          { slot: 2, startDepth: 10, endDepth: 20, colour: '#FFD700', opacity: 0.66 }],
        buildArea: { minX: 0, maxX: 200, minY: 0, maxY: 200, maxZ: 300 },
      }] });
  });

  it('rejects malformed Prime Tower geometry and unsupported versions', async () => {
    await expect(createClient(async () => createMockModule({ primeTowerProjection: { ok: true, version: 2 } }))
      .getPrimeTowerProjection()).resolves.toEqual({ ok: false, error: 'invalid prime tower projection response' });
    const base = { ok: true, version: 1, current_plate_id: 'p',
      build_area: { min_x: 0, max_x: 200, min_y: 0, max_y: 200, max_z: 300 },
      plates: [{ plate_id: 'p', display_index: 0, eligible: false, empty: true, forced: false,
        used_slots: [], width: 0, depth: 0, height: 0, position: { x: 0, y: 0 }, rotation: 0,
        brim_margin: 0, footprint: { min_x: 0, max_x: 0, min_y: 0, max_y: 0 }, bands: [],
        build_area: { min_x: 0, max_x: 200, min_y: 0, max_y: 200, max_z: 300 } }] };
    await expect(createClient(async () => createMockModule({ primeTowerProjection: {
      ...base, plates: [{ ...base.plates[0], eligible: true }],
    } })).getPrimeTowerProjection()).resolves.toEqual({ ok: false, error: 'invalid prime tower projection plates' });
  });

  it('moves Prime Tower position with one clamped history mutation and fences stale revisions', async () => {
    const plateId = 'plate-session-1-plate-1';
    const payload = {
      ok: true, version: 1, current_plate_id: plateId,
      build_area: { min_x: 0, max_x: 200, min_y: 0, max_y: 200, max_z: 300 },
      plates: [{ plate_id: plateId, display_index: 0,
        eligible: true, empty: false, forced: false, used_slots: [1, 2],
        width: 20, depth: 30, height: 10, position: { x: 15, y: 15 }, rotation: 45,
        brim_margin: 3, footprint: { min_x: 0, max_x: 30, min_y: 0, max_y: 30 },
        bands: [{ slot: 1, start_depth: 0, end_depth: 15, colour: '#333333', opacity: 0.66 },
          { slot: 2, start_depth: 15, end_depth: 30, colour: '#FFD700', opacity: 0.66 }],
        build_area: { min_x: 0, max_x: 200, min_y: 0, max_y: 200, max_z: 300 } }],
    };
    const module = createMockModule({ primeTowerProjection: payload });
    const c = createClient(async () => module);
    const before = await c.getPlateSessionSnapshot();
    expect(before).toMatchObject({ ok: true, inputRevisions: { [plateId]: 0 } });
    if (!before.ok) throw new Error(before.error);
    const moved = await c.movePrimeTower({ version: 1, plateId, revision: before.inputRevisions?.[plateId] ?? -1, x: 999, y: 999 });
    expect(moved).toMatchObject({ ok: true, result: { mutation: {
      kind: 'move', plateId, historyEntryDelta: 1, revisionBefore: 0, revisionAfter: 1,
      dirty: true, affectedPlateIds: [plateId], clamped: true, outsideBoundaryWarning: false,
    } } });
    if (!moved.ok) throw new Error(moved.error);
    expect(moved.result.historyStatus.revision).toBeGreaterThanOrEqual(1);
    if (!moved.result.mutation.position) throw new Error('move response omitted authoritative position');
    expect(moved.result.mutation.position.x).toBeLessThan(200);
    expect(moved.result.mutation.position.y).toBeLessThan(200);
    const noOp = await c.movePrimeTower({ version: 1, plateId, revision: 1,
      x: moved.result.mutation.position.x, y: moved.result.mutation.position.y });
    expect(noOp).toMatchObject({ ok: true, result: { mutation: {
      historyEntryDelta: 0, revisionBefore: 1, revisionAfter: 1, dirty: false, affectedPlateIds: [],
    } } });
    await expect(c.movePrimeTower({ version: 1, plateId, revision: 0, x: 20, y: 20 }))
      .resolves.toMatchObject({ ok: false, errorCode: 'stale_revision' });
    await expect(c.getPlateSessionSnapshot()).resolves.toMatchObject({ ok: true, inputRevisions: { [plateId]: 1 } });
  });

  it('init loads preset collections', async () => {
    const c = makeClient();
    const r = await c.init(MOCK_PROFILE_ACTIVATION);
    expect(r.ok).toBe(true);
    expect(r.printers).toBeGreaterThan(0);
  });

  it('projects the authoritative filament session with one-based slots and Default maps', async () => {
    const c = makeClient();
    const snapshot = await c.getFilamentSessionSnapshot();
    expect(snapshot).toMatchObject({ ok: true, version: 1, status: { state: 'ready', error: null } });
    if (!snapshot.ok) throw new Error(snapshot.error);
    expect(snapshot.slots).toEqual([{
      logicalId: 'filament-1', slot: 1, materialType: 'PLA', mix: null,
      preset: { isProjectEmbedded: false, isUser: false, id: 'Generic PLA @System', name: 'Generic PLA @System', label: 'Generic PLA', vendor: 'Generic' },
      colour: { effective: '#F2754E', provenance: 'preset',
        native: { representative: '#F2754E', multiColour: '', type: '1' },
        display: { mode: 'solid', colors: ['#F2754E'] } },
    }]);
    expect(snapshot.mappings).toEqual({ filament: [1], volume: [0], nozzle: [1], filament2: [1], physicalExtruder: [0] });
    expect(snapshot.assignments.objects).toEqual([]);
    expect(snapshot.flushing).toMatchObject({ matrix: [0], matrixDimension: 1, planeCount: 1, source: 'default' });
    expect(snapshot.capabilities).toMatchObject({ minSlots: 1, maxSlots: 64, flexible: true, canAdd: true, canDelete: false, canMerge: false });
  });

  it('rejects malformed and unsupported filament session payloads at the client boundary', async () => {
    const module = createMockModule();
    const pointer = Number(module.ccall('orc_get_filament_session_snapshot', 'number', [], []));
    const missingLabel = JSON.parse(module.UTF8ToString(pointer));
    module._free(pointer);
    delete missingLabel.slots[0].preset.label;
    await expect(createClient(async () => createMockModule({ filamentSession: missingLabel }))
      .getFilamentSessionSnapshot()).resolves.toEqual({ ok: false, error: 'invalid filament session slots' });
    missingLabel.slots[0].preset.label = 'Generic PLA';
    delete missingLabel.slots[0].preset.vendor;
    await expect(createClient(async () => createMockModule({ filamentSession: missingLabel }))
      .getFilamentSessionSnapshot()).resolves.toEqual({ ok: false, error: 'invalid filament session slots' });
    await expect(createClient(async () => createMockModule({ filamentSession: { ok: true, version: 1, slots: [] } }))
      .getFilamentSessionSnapshot()).resolves.toEqual({ ok: false, error: 'invalid filament session slots' });
    await expect(createClient(async () => createMockModule({ filamentSession: { ok: true, version: 2 } }))
      .getFilamentSessionSnapshot()).resolves.toEqual({ ok: false, error: 'unsupported filament session version' });
  });

  it('frees filament JSON responses, including malformed native JSON', async () => {
    const module = createMockModule();
    const originalCall = module.ccall.bind(module);
    let responsePointer = 0;
    module.ccall = ((name, ret, argTypes, args) => {
      if (name === 'orc_get_filament_session_snapshot') {
        const bytes = new TextEncoder().encode('{malformed');
        responsePointer = Number(module._malloc(bytes.length + 1));
        module.HEAPU8.set(bytes, responsePointer);
        return responsePointer;
      }
      return originalCall(name, ret, argTypes, args);
    }) as typeof module.ccall;
    const c = createClient(async () => module);
    await expect(c.getFilamentSessionSnapshot()).rejects.toThrow(SyntaxError);
    expect(module._freedPointers).toContain(responsePointer);
  });

  it('frees every filament command response without retaining a native pointer', async () => {
    const module = createMockModule();
    const c = createClient(async () => module);
    const before = module._freedPointers.length;
    const snapshot = await c.getFilamentSessionSnapshot();
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) throw new Error(snapshot.error);
    const result = await c.addFilamentSlot({ version: 1, revision: snapshot.revisions.session });
    expect(result.ok).toBe(true);
    expect(module._freedPointers.length).toBeGreaterThanOrEqual(before + 2);
  });

  it('requires the versioned native failure envelope', async () => {
    const failure = { ok: false, version: 1, error: 'native projection failed', error_code: 'native_failure',
      status: { state: 'error', error: 'native projection failed' } };
    await expect(createClient(async () => createMockModule({ filamentSession: failure }))
      .getFilamentSessionSnapshot()).resolves.toEqual({ ok: false, error: 'native projection failed', errorCode: 'native_failure',
        status: { state: 'error', error: 'native projection failed' } });
    await expect(createClient(async () => createMockModule({ filamentSession: { ok: false, error: 'unversioned' } }))
      .getFilamentSessionSnapshot()).resolves.toEqual({ ok: false, error: 'unsupported filament session version' });
    await expect(createClient(async () => createMockModule({ filamentSession: { ok: false, version: 2, error: 'future', error_code: 'future', status: { state: 'error', error: 'future' } } }))
      .getFilamentSessionSnapshot()).resolves.toEqual({ ok: false, error: 'unsupported filament session version' });
    await expect(createClient(async () => createMockModule({ filamentSession: { ok: false, version: 1, error: 'missing code' } }))
      .getFilamentSessionSnapshot()).resolves.toEqual({ ok: false, error: 'invalid filament session error envelope' });
  });

  it('preserves native preset-equivalent and user colour provenance', async () => {
    const payload = {
      ok: true, version: 1,
      slots: [
        { logical_id: 'filament-1', slot: 1, material_type: 'PLA', mix: null, preset: { is_project_embedded: false, is_user: false, id: 'preset-a', name: 'preset-a', label: 'preset-a', vendor: '' }, colour: wireColour('#26A69A') },
        { logical_id: 'filament-2', slot: 2, material_type: 'PLA', mix: null, preset: { is_project_embedded: false, is_user: false, id: 'preset-b', name: 'preset-b', label: 'preset-b', vendor: '' }, colour: wireColour('#112233', 'user') },
      ],
      mappings: { filament: [1, 1], volume: [0, 0], nozzle: [1, 1], filament2: [1, 1], physical_extruder: [0] },
      flushing: { matrix: [0, 0, 0, 0], vector: [], matrix_dimension: 2, plane_count: 1, source: 'native' },
      capabilities: { min_slots: 1, max_slots: 64, nozzle_count: 1, flexible: true, can_add: true, can_delete: true, can_merge: true },
      assignments: { objects: [], parts: [], modifiers: [] }, revisions: { session: 0, project: 0, result: 0, plates: {} },
      status: { state: 'ready', error: null },
    };
    const result = await createClient(async () => createMockModule({ filamentSession: payload })).getFilamentSessionSnapshot();
    expect(result).toMatchObject({ ok: true, slots: [
      { colour: { effective: '#26A69A', provenance: 'preset' } },
      { colour: { effective: '#112233', provenance: 'user' } },
    ] });
  });

  it('distinguishes native feature Default from removing a part override', async () => {
    const client = makeClient();
    await client.init(MOCK_PROFILE_ACTIVATION);
    await client.addShape('Cube', 'Feature routing');
    const initial = await client.getFilamentSessionSnapshot();
    if (!initial.ok) throw new Error(initial.error);
    const part = initial.assignments.parts[0];
    const request = { version: 1, selector: 'outer-wall', targets: [{ kind: 'model-part', id: part.id }] } as const;
    const defaulted = await client.setFilamentRouting({ ...request, revision: initial.revisions.session, slot: 0 });
    if (!defaulted.ok) throw new Error(defaulted.error);
    expect(defaulted.result.snapshot.routing).toContainEqual({
      target: 'model-part', id: part.id, objectId: part.objectId, selector: 'outer-wall',
      explicitSlot: 0, effectiveSlot: 1, inherited: false, defaulted: true,
    });
    const inherited = await client.setFilamentRouting({ ...request, revision: defaulted.result.snapshot.revisions.session, slot: null });
    if (!inherited.ok) throw new Error(inherited.error);
    expect(inherited.result.snapshot.routing).toContainEqual({
      target: 'model-part', id: part.id, objectId: part.objectId, selector: 'outer-wall',
      explicitSlot: 0, effectiveSlot: 1, inherited: true, defaulted: false,
    });
  });

  it('accepts project feature routes and marks every plate invalidated', async () => {
    const client = makeClient();
    const initial = await client.getFilamentSessionSnapshot();
    if (!initial.ok) throw new Error(initial.error);
    const result = await client.setFilamentRouting({
      version: 1, revision: initial.revisions.session, selector: 'outer-wall', slot: 1,
      targets: [{ kind: 'project' }],
    });
    if (!result.ok) throw new Error(result.error);
    expect(result.result.mutation).toMatchObject({ allPlateResultsInvalidated: true, slot: 1 });
    expect(result.result.snapshot.routing).toContainEqual({
      target: 'project', id: 0, objectId: 0, selector: 'outer-wall',
      explicitSlot: 1, effectiveSlot: 1, inherited: false, defaulted: false,
    });
  });

  it('preserves native colour fields and display interpretations without losing source order', async () => {
    const module = createMockModule();
    const pointer = Number(module.ccall('orc_get_filament_session_snapshot', 'number', [], []));
    const wire = JSON.parse(module.UTF8ToString(pointer));
    module._free(pointer);
    wire.slots = [
      { ...wire.slots[0], colour: { effective: '#FF0000', provenance: 'user',
        native: { representative: '#FF0000', multi_colour: '#FF0000 #00FF00 #0000FF', type: '1' },
        display: { mode: 'multicolor', colors: ['#FF0000', '#00FF00', '#0000FF'] } } },
      { ...wire.slots[0], logical_id: 'filament-2', slot: 2,
        colour: { effective: '#123456', provenance: 'user',
          native: { representative: '#123456', multi_colour: '#123456 #ABCDEF', type: '0' },
          display: { mode: 'gradient', colors: ['#123456', '#ABCDEF'] } } },
      { ...wire.slots[0], logical_id: 'filament-3', slot: 3,
        colour: { effective: '#345678', provenance: 'preset',
          native: { representative: '#345678', multi_colour: '#345678 bad', type: 'future' },
          display: { mode: 'solid', colors: ['#345678'] } } },
    ];
    wire.mappings.filament = [1, 1, 1]; wire.mappings.volume = [0, 0, 0];
    wire.mappings.nozzle = [1, 1, 1]; wire.mappings.filament2 = [1, 1, 1];
    wire.flushing.matrix = Array(9).fill(0); wire.flushing.matrix_dimension = 3;
    wire.capabilities.can_delete = true; wire.capabilities.can_merge = true;
    wire.slots[0].preset.label = 'Generic PLA';
    const result = await createClient(async () => createMockModule({ filamentSession: wire })).getFilamentSessionSnapshot();
    if (!result.ok) throw new Error(result.error);
    expect(result.slots[0].preset.label).toBe('Generic PLA');
    expect(result.slots.map((slot) => slot.colour.display)).toEqual([
      { mode: 'multicolor', colors: ['#FF0000', '#00FF00', '#0000FF'] },
      { mode: 'gradient', colors: ['#123456', '#ABCDEF'] },
      { mode: 'solid', colors: ['#345678'] },
    ]);
    expect(result.slots[2].colour.native).toEqual({ representative: '#345678', multiColour: '#345678 bad', type: 'future' });
    expect(wire.slots[2].colour.native).toEqual({ representative: '#345678', multi_colour: '#345678 bad', type: 'future' });
    const absent = structuredClone(wire);
    absent.slots[2].colour.native = { representative: null, multi_colour: null, type: null };
    const absentResult = await createClient(async () => createMockModule({ filamentSession: absent })).getFilamentSessionSnapshot();
    if (!absentResult.ok) throw new Error(absentResult.error);
    expect(absentResult.slots[2].colour.native).toEqual({ representative: null, multiColour: null, type: null });
    const incomplete = structuredClone(wire);
    delete incomplete.slots[0].colour.native.multi_colour;
    await expect(createClient(async () => createMockModule({ filamentSession: incomplete })).getFilamentSessionSnapshot())
      .resolves.toEqual({ ok: false, error: 'invalid filament session slots' });
  });

  it('executes atomic filament commands and rejects stale or injected mutations without changing the snapshot', async () => {
    const c = makeClient();
    const before = await c.getFilamentSessionSnapshot();
    if (!before.ok) throw new Error(before.error);
    const selected = await c.selectFilamentSlotPreset({
      version: 1, revision: before.revisions.session, slot: 1, preset: 'Bambu PLA Matte @BBL X1C',
    });
    expect(selected).toMatchObject({ ok: true, result: { mutation: {
      kind: 'select-preset', historyEntryDelta: 1, revisionBefore: before.revisions.session,
    }, snapshot: { slots: [{ preset: { name: 'Bambu PLA Matte @BBL X1C' } }] } } });
    if (!selected.ok) throw new Error(selected.error);
    const added = await c.addFilamentSlot({ version: 1, revision: selected.result.snapshot.revisions.session });
    expect(added).toMatchObject({ ok: true, result: { mutation: {
      kind: 'add', historyEntryDelta: 1, revisionBefore: selected.result.snapshot.revisions.session,
      dirty: true, allPlateResultsInvalidated: true,
    } } });
    if (!added.ok) throw new Error(added.error);
    expect(added.result.snapshot.slots).toHaveLength(2);
    const edited = await c.setFilamentSlotColour({ version: 1, revision: added.result.snapshot.revisions.session, slot: 2, colour: { kind: 'solid', color: '#112233' } });
    expect(edited).toMatchObject({ ok: true, result: { snapshot: { slots: [
      {}, { colour: { effective: '#112233', provenance: 'user' } },
    ] } } });
    if (!edited.ok) throw new Error(edited.error);
    const beforeInjected = edited.result.snapshot;
    await expect(c.deleteFilamentSlot({ version: 1, revision: beforeInjected.revisions.session, slot: 1, inject_failure: true } as any))
      .resolves.toMatchObject({ ok: false, errorCode: 'native_validation_failure' });
    await expect(c.getFilamentSessionSnapshot()).resolves.toEqual(beforeInjected);
    await expect(c.deleteFilamentSlot({ version: 1, revision: beforeInjected.revisions.session - 1, slot: 1 }))
      .resolves.toMatchObject({ ok: false, errorCode: 'stale_revision' });
    await expect(c.getFilamentSessionSnapshot()).resolves.toEqual(beforeInjected);
  });

  it.each([
    { kind: 'solid' as const, color: '#11223380' },
    { kind: 'solid' as const, color: '#11223300' },
    { kind: 'solid' as const, color: '#112233FF' },
    { kind: 'linear-gradient' as const, colors: ['#11223380', '#44556640'] },
    { kind: 'linear-gradient' as const, colors: ['#112233', '#445566'] },
    { kind: 'linear-gradient' as const, colors: ['#11223301', '#445566FE', '#77889900', '#ABCDEF', '#FF008080', '#00FF00', '#0000FF40'] },
  ])('commits complete colour $kind and rejects the former string command', async (colour) => {
    const client = makeClient();
    const before = await client.getFilamentSessionSnapshot();
    if (!before.ok) throw new Error(before.error);
    const old = await client.setFilamentSlotColour({ version: 1, revision: before.revisions.session,
      slot: 1, colour: '#112233' } as never);
    expect(old).toMatchObject({ ok: false, errorCode: 'native_validation_failure' });
    expect(await client.getFilamentSessionSnapshot()).toEqual(before);
    const first = colour.kind === 'solid' ? colour.color : colour.colors[0];
    const multi = colour.kind === 'solid' ? first : colour.colors.join(' ');
    const result = await client.setFilamentSlotColour({ version: 1, revision: before.revisions.session, slot: 1, colour });
    expect(result).toMatchObject({ ok: true, result: { mutation: { kind: 'set-colour', colour }, snapshot: {
      slots: [{ colour: { effective: first, native: { representative: first, multiColour: multi, type: colour.kind === 'solid' ? '1' : '0' },
        display: { mode: colour.kind === 'solid' ? 'solid' : 'gradient', colors: colour.kind === 'solid' ? [first] : [...colour.colors] } } }],
    } } });
    if (!result.ok) throw new Error(result.error);
    await expect(client.setFilamentSlotColour({ version: 1, revision: before.revisions.session, slot: 1, colour }))
      .resolves.toMatchObject({ ok: false, errorCode: 'stale_revision' });
  });

  it('applies a remembered rack as a revision-fenced session baseline', async () => {
    const c = makeClient();
    const before = await c.getFilamentSessionSnapshot();
    if (!before.ok) throw new Error(before.error);
    const applied = await c.applyRememberedFilamentRack({ version: 1, revision: before.revisions.session,
      slots: [
        { preset: 'Generic PLA @System', colour: '#112233', native: { representative: '#112233', multiColour: '#ff0000 #00ff00', type: '0' } },
        { preset: 'Generic PETG @System', colour: '#445566', native: { representative: '#445566', multiColour: '#445566', type: '1' } },
      ] });
    expect(applied).toMatchObject({ ok: true, slots: [
      { slot: 1, preset: { name: 'Generic PLA @System' }, colour: { effective: '#112233', provenance: 'user',
        native: { representative: '#112233', multiColour: '#ff0000 #00ff00', type: '0' },
        display: { mode: 'gradient', colors: ['#ff0000', '#00ff00'] } } },
      { slot: 2, preset: { name: 'Generic PETG @System' }, colour: { effective: '#445566', provenance: 'user' } },
    ] });
    if (!applied.ok) throw new Error(applied.error);
    await expect(c.applyRememberedFilamentRack({ version: 1, revision: before.revisions.session,
      slots: [{ preset: 'Generic PLA @System', colour: '#112233', native: { representative: '#112233', multiColour: '#112233', type: '1' } }] }))
      .resolves.toMatchObject({ ok: false, errorCode: 'stale_revision' });
    await expect(c.getFilamentSessionSnapshot()).resolves.toEqual(applied);
  });

  it('keeps unknown remembered raw metadata and a safe display fallback', async () => {
    const c = makeClient();
    const before = await c.getFilamentSessionSnapshot();
    if (!before.ok) throw new Error(before.error);
    const applied = await c.applyRememberedFilamentRack({ version: 1, revision: before.revisions.session,
      slots: [{ preset: 'Generic PLA @System', colour: '#112233', native: {
        representative: 'unparsed', multiColour: '#112233 invalid', type: 'future',
      } }],
    });
    expect(applied).toMatchObject({ ok: true, slots: [{ colour: {
      effective: 'unparsed', native: { representative: 'unparsed', multiColour: '#112233 invalid', type: 'future' },
      display: { mode: 'solid', colors: ['#26A69A'] },
    } }] });
  });

  it('keeps the filament command fence stable without standalone context history', async () => {
    const c = makeClient();
    const before = await c.getFilamentSessionSnapshot();
    if (!before.ok) throw new Error(before.error);

    const afterContext = await c.getFilamentSessionSnapshot();
    if (!afterContext.ok) throw new Error(afterContext.error);
    expect(afterContext.revisions.session).toBe(before.revisions.session);

    const added = await c.addFilamentSlot({ version: 1, revision: afterContext.revisions.session });
    expect(added.ok).toBe(true);
  });

  it('rejects kind-specific mutation response fields and post-mutation ranges', async () => {
    const base = await makeClient().getFilamentSessionSnapshot();
    if (!base.ok) throw new Error(base.error);
    const toWire = (snapshot: typeof base) => ({ ...snapshot,
      routing: [],
      slots: snapshot.slots.map(({ logicalId, ...slot }) => ({ ...slot, logical_id: logicalId, material_type: slot.materialType, preset: { id: slot.preset.id, name: slot.preset.name, label: slot.preset.label, vendor: slot.preset.vendor, is_project_embedded: slot.preset.isProjectEmbedded, is_user: slot.preset.isUser },
        colour: { ...slot.colour, native: { ...slot.colour.native, multi_colour: slot.colour.native.multiColour } } })),
      mappings: { ...snapshot.mappings, physical_extruder: snapshot.mappings.physicalExtruder },
      flushing: { ...snapshot.flushing, matrix_dimension: snapshot.flushing.matrixDimension, plane_count: snapshot.flushing.planeCount },
      capabilities: { min_slots: snapshot.capabilities.minSlots, max_slots: snapshot.capabilities.maxSlots,
        nozzle_count: snapshot.capabilities.nozzleCount, flexible: snapshot.capabilities.flexible,
        can_add: snapshot.capabilities.canAdd, can_delete: snapshot.capabilities.canDelete, can_merge: snapshot.capabilities.canMerge },
      assignments: Object.fromEntries(Object.entries(snapshot.assignments).map(([key, entries]) => [key,
        entries.map((entry: { objectId: number; [name: string]: unknown }) => ({ ...entry, object_id: entry.objectId }))])),
    });
    const validSnapshot = { ...base, revisions: { ...base.revisions, session: 1 } };
    const receipt = (revision = 1, dirty = true) => ({
      editingSession: null, navigationFloor: null,
      canUndo: true, canRedo: false, undoLabel: 'Edit', undoEntries: [{ id: 'entry-1', label: 'Edit', category: 'project' }], redoEntries: [], cursor: revision,
      savedCheckpoint: 0, savedCheckpointEvicted: false, dirty, bytesUsed: 1,
      byteBudget: 10, evictedEntryCount: 0,
      lastEvictedEntryId: null, oldestRetainedEntryId: 'entry-0', oversizedEntryRetained: false,
      disabled: false, activeTransactionId: null, revision,
    });
    const response = (mutation: Record<string, unknown>, snapshot = validSnapshot) => ({
      ok: true, version: 1, result: { snapshot: toWire(snapshot), history_status: receipt(), mutation: {
        kind: 'select-preset', history_entry_delta: 1, revision_before: 0,
        revision_after: 1, dirty: true, all_plate_results_invalidated: true,
        affected_plate_ids: ['plate-1'], slot: 1, preset: 'p', ...mutation,
      } },
    });
    const assignmentResponse = (fields: Record<string, unknown>, snapshot = validSnapshot) => ({
      ok: true, version: 1, result: { snapshot: toWire(snapshot), history_status: receipt(), mutation: {
        kind: 'assign', history_entry_delta: 1, revision_before: 0, revision_after: 1,
        dirty: true, all_plate_results_invalidated: false, slot: 0,
        accepted_targets: [{ kind: 'object', id: 7, object_id: 7 }], affected_plate_ids: [], ...fields,
      } },
    });
    const missingReceipt = response({});
    delete (missingReceipt.result as Record<string, unknown>).history_status;
    await expect(createClient(async () => createMockModule({ filamentMutation: missingReceipt }))
      .selectFilamentSlotPreset({ version: 1, revision: 0, slot: 1, preset: 'p' }))
      .resolves.toEqual({ ok: false, version: 1, error: 'missing filament mutation history status', errorCode: 'invalid_response' });
    const missingAffectedPlateIds = response({});
    delete ((missingAffectedPlateIds.result as Record<string, unknown>).mutation as Record<string, unknown>).affected_plate_ids;
    await expect(createClient(async () => createMockModule({ filamentMutation: missingAffectedPlateIds }))
      .selectFilamentSlotPreset({ version: 1, revision: 0, slot: 1, preset: 'p' }))
      .resolves.toEqual({ ok: false, version: 1, error: 'missing filament mutation field', errorCode: 'invalid_response' });
    await expect(createClient(async () => createMockModule({
      filamentMutation: assignmentResponse({ preset: 'unexpected' }),
    })).assignFilament({ version: 1, revision: 0, slot: 0, targets: [{ kind: 'object', id: 7 }] }))
      .resolves.toEqual({ ok: false, version: 1, error: 'extraneous filament mutation field', errorCode: 'invalid_response' });
    await expect(createClient(async () => createMockModule({
      filamentMutation: assignmentResponse({ accepted_targets: [] }),
    })).assignFilament({ version: 1, revision: 0, slot: 0, targets: [{ kind: 'object', id: 7 }] }))
      .resolves.toEqual({ ok: false, version: 1, error: 'invalid filament accepted targets', errorCode: 'invalid_response' });
    await expect(createClient(async () => createMockModule({
      filamentMutation: assignmentResponse({ all_plate_results_invalidated: true }),
    })).assignFilament({ version: 1, revision: 0, slot: 0, targets: [{ kind: 'object', id: 7 }] }))
      .resolves.toEqual({ ok: false, version: 1, error: 'invalid filament invalidation scope', errorCode: 'invalid_response' });
    const routingResponse = (fields: Record<string, unknown>) => ({
      ok: true, version: 1, result: { snapshot: toWire(validSnapshot), history_status: receipt(), mutation: {
        kind: 'routing', history_entry_delta: 1, revision_before: 0, revision_after: 1,
        dirty: true, all_plate_results_invalidated: true, selector: 'support-base', slot: 1,
        accepted_targets: [{ kind: 'project', id: 0, object_id: 0 }], affected_plate_ids: ['plate-1'], ...fields,
      } },
    });
    await expect(createClient(async () => createMockModule({
      filamentMutation: routingResponse({ all_plate_results_invalidated: false }),
    })).setFilamentRouting({ version: 1, revision: 0, selector: 'support-base', slot: 1, targets: [{ kind: 'project' }] }))
      .resolves.toEqual({ ok: false, version: 1, error: 'invalid filament invalidation scope', errorCode: 'invalid_response' });
    await expect(createClient(async () => createMockModule({
      filamentMutation: routingResponse({ accepted_targets: [{ kind: 'project', id: 2, object_id: 0 }] }),
    })).setFilamentRouting({ version: 1, revision: 0, selector: 'support-base', slot: 1, targets: [{ kind: 'project' }] }))
      .resolves.toEqual({ ok: false, version: 1, error: 'invalid filament accepted targets', errorCode: 'invalid_response' });
    await expect(createClient(async () => createMockModule({
      filamentMutation: response({ slot_count: 1 }),
    })).selectFilamentSlotPreset({ version: 1, revision: 0, slot: 1, preset: 'p' }))
      .resolves.toEqual({ ok: false, version: 1, error: 'extraneous filament mutation field', errorCode: 'invalid_response' });

    await expect(createClient(async () => createMockModule({
      filamentMutation: response({ revision_after: 2 }),
    })).selectFilamentSlotPreset({ version: 1, revision: 0, slot: 1, preset: 'p' }))
      .resolves.toEqual({ ok: false, version: 1, error: 'invalid filament mutation summary', errorCode: 'invalid_response' });
    await expect(createClient(async () => createMockModule({
      filamentMutation: response({}, { ...validSnapshot, revisions: { ...validSnapshot.revisions, session: 2 } }),
    })).selectFilamentSlotPreset({ version: 1, revision: 0, slot: 1, preset: 'p' }))
      .resolves.toEqual({ ok: false, version: 1, error: 'invalid filament mutation summary', errorCode: 'invalid_response' });
    await expect(createClient(async () => createMockModule({
      filamentMutation: response({ dirty: false }),
    })).selectFilamentSlotPreset({ version: 1, revision: 0, slot: 1, preset: 'p' }))
      .resolves.toEqual({ ok: false, version: 1, error: 'invalid filament mutation summary', errorCode: 'invalid_response' });

    const twoSlot = { ...base,
      slots: [base.slots[0], { ...base.slots[0], logicalId: 'filament-2', slot: 2 }],
      mappings: { filament: [1, 1], volume: [0, 0], nozzle: [1, 1], filament2: [1, 1], physicalExtruder: [0] },
      flushing: { matrix: [0, 0, 0, 0], matrixDimension: 2, planeCount: 1, vector: [], source: 'native' as const },
      capabilities: { ...base.capabilities, canDelete: true, canMerge: true },
      revisions: { ...base.revisions, session: 1 },
    };
    const oneSlot = { ...twoSlot,
      slots: [twoSlot.slots[0]],
      mappings: { filament: [1], volume: [0], nozzle: [1], filament2: [1], physicalExtruder: [0] },
      flushing: { ...twoSlot.flushing, matrix: [0], matrixDimension: 1 },
      capabilities: { ...twoSlot.capabilities, canDelete: false, canMerge: false },
    };
    const deleteMutation = (fields: Record<string, unknown>) => ({
      ok: true, version: 1, result: { snapshot: toWire(oneSlot), history_status: receipt(), mutation: {
        kind: 'delete', history_entry_delta: 1, revision_before: 0, revision_after: 1,
        dirty: true, all_plate_results_invalidated: true, source: 2, destination: null,
        slot_count: 1, affected_plate_ids: ['plate-1'], ...fields,
      } },
    });
    await expect(createClient(async () => createMockModule({ filamentMutation: deleteMutation({ destination: 1 }) }))
      .deleteFilamentSlot({ version: 1, revision: 0, slot: 2 }))
      .resolves.toEqual({ ok: false, version: 1, error: 'invalid filament delete destination', errorCode: 'invalid_response' });
    await expect(createClient(async () => createMockModule({ filamentMutation: deleteMutation({ slot_count: 2 }) }))
      .deleteFilamentSlot({ version: 1, revision: 0, slot: 2 }))
      .resolves.toEqual({ ok: false, version: 1, error: 'invalid filament mutation slot count', errorCode: 'invalid_response' });

    const mergeResponse = {
      ok: true, version: 1, result: { snapshot: toWire(oneSlot), history_status: receipt(), mutation: {
        kind: 'merge', history_entry_delta: 1, revision_before: 0, revision_after: 1,
        dirty: true, all_plate_results_invalidated: true, source: 2, destination: 2, slot_count: 1,
        affected_plate_ids: ['plate-1'],
      } },
    };
    await expect(createClient(async () => createMockModule({ filamentMutation: mergeResponse }))
      .mergeFilamentSlots({ version: 1, revision: 0, source: 2, destination: 1 }))
      .resolves.toEqual({ ok: false, version: 1, error: 'invalid filament merge destination range', errorCode: 'invalid_response' });
  });

  it('remaps middle merge and preserves destination colour in the atomic client contract', async () => {
    const payload = {
      ok: true, version: 1,
      slots: [1, 2, 3].map((slot) => ({ logical_id: `filament-${slot}`, slot, material_type: 'PLA', mix: null, preset: { is_project_embedded: false, is_user: false, id: `p${slot}`, name: `p${slot}`, label: `p${slot}`, vendor: '' }, colour: wireColour(`#00000${slot}`, slot === 2 ? 'user' : 'preset') })),
      mappings: { filament: [1, 1, 1], volume: [0, 0, 0], nozzle: [1, 1, 1], filament2: [1, 1, 1], physical_extruder: [0] },
      flushing: { matrix: Array(9).fill(0), vector: [], matrix_dimension: 3, plane_count: 1, source: 'native' },
      capabilities: { min_slots: 1, max_slots: 64, nozzle_count: 1, flexible: true, can_add: true, can_delete: true, can_merge: true },
      assignments: { objects: [], parts: [], modifiers: [] }, revisions: { session: 4, project: 4, result: 0, plates: {} },
      status: { state: 'ready', error: null },
    };
    const c = createClient(async () => createMockModule({ filamentSession: payload }));
    const merged = await c.mergeFilamentSlots({ version: 1, revision: 4, source: 2, destination: 1 });
    expect(merged).toMatchObject({ ok: true, result: { snapshot: { slots: [
      { slot: 1, colour: { effective: '#000001' } }, { slot: 2, colour: { effective: '#000003' } },
    ] } } });
  });

  it('rejects a flush plane count that does not match native nozzle count', async () => {
    const payload = {
      ok: true, version: 1,
      slots: [1, 2].map((slot) => ({ logical_id: `filament-${slot}`, slot, material_type: 'PLA', mix: null, preset: { is_project_embedded: false, is_user: false, id: `p${slot}`, name: `p${slot}`, label: `p${slot}`, vendor: '' }, colour: wireColour('#000000') })),
      mappings: { filament: [1, 1], volume: [0, 0], nozzle: [1, 1], filament2: [1, 1], physical_extruder: [0] },
      flushing: { matrix: [0, 0, 0, 0, 0, 0, 0, 0], vector: [], matrix_dimension: 2, plane_count: 2, source: 'native' },
      capabilities: { min_slots: 1, max_slots: 64, nozzle_count: 1, flexible: true, can_add: true, can_delete: true, can_merge: true },
      assignments: { objects: [], parts: [], modifiers: [] }, revisions: { session: 0, project: 0, result: 0, plates: {} },
      status: { state: 'ready', error: null },
    };
    await expect(createClient(async () => createMockModule({ filamentSession: payload })).getFilamentSessionSnapshot())
      .resolves.toEqual({ ok: false, error: 'inconsistent filament session flushing planes' });
  });

  it.each([
    ['reversed', [{ slot: 2 }, { slot: 1 }]],
    ['duplicate', [{ slot: 1 }, { slot: 1 }]],
    ['gap', [{ slot: 1 }, { slot: 3 }]],
  ])('rejects %s native slot ordering without sorting', async (_label, slots) => {
    const payload = {
      ok: true, version: 1, slots: slots.map((entry, index) => ({ ...entry, logical_id: `filament-${index}`,
        material_type: 'PLA', mix: null, preset: { is_project_embedded: false, is_user: false, id: 'p', name: 'p', label: 'p', vendor: '' }, colour: wireColour('#000000') })),
      mappings: { filament: [1, 1], volume: [0, 0], nozzle: [1, 1], filament2: [1, 1], physical_extruder: [0] },
      flushing: { matrix: [0, 0, 0, 0], vector: [], matrix_dimension: 2, plane_count: 1, source: 'default' },
      capabilities: { min_slots: 1, max_slots: 64, nozzle_count: 1, flexible: true, can_add: true, can_delete: true, can_merge: true },
      assignments: { objects: [], parts: [], modifiers: [] }, revisions: { session: 0, project: 0, result: 0, plates: {} },
      status: { state: 'ready', error: null },
    };
    await expect(createClient(async () => createMockModule({ filamentSession: payload }))
      .getFilamentSessionSnapshot()).resolves.toEqual({ ok: false, error: 'invalid filament session slot ordering' });
  });

  it('enforces flexible and fixed-device capability semantics', async () => {
    const base = await makeClient().getFilamentSessionSnapshot();
    if (!base.ok) throw new Error(base.error);
    const withSlots = (capabilities: Record<string, unknown>) => ({ ...base,
      routing: [],
      slots: [1, 2].map((slot) => ({ logical_id: `filament-${slot}`, slot, material_type: 'PLA', mix: null, preset: { is_project_embedded: false, is_user: false, id: `p${slot}`, name: `p${slot}`, label: `p${slot}`, vendor: '' }, colour: wireColour('#000000') })),
      mappings: { filament: [1, 1], volume: [0, 0], nozzle: [1, 1], filament2: [1, 1], physical_extruder: (capabilities.nozzle_count === 2 ? [0, 1] : [0]) },
      flushing: { matrix: Array.from({ length: 4 * Number(capabilities.nozzle_count) }, () => 0), vector: [], matrix_dimension: 2,
        plane_count: Number(capabilities.nozzle_count), source: 'default' },
      capabilities,
      assignments: { objects: [], parts: [], modifiers: [] },
      revisions: { session: 0, project: 0, result: 0, plates: {} },
    });
    await expect(createClient(async () => createMockModule({ filamentSession: withSlots({
      min_slots: 1, max_slots: 64, nozzle_count: 1, flexible: true, can_add: true, can_delete: true, can_merge: true,
    }) })).getFilamentSessionSnapshot()).resolves.toMatchObject({ ok: true });
    await expect(createClient(async () => createMockModule({ filamentSession: withSlots({
      min_slots: 2, max_slots: 64, nozzle_count: 2, flexible: false, can_add: false, can_delete: false, can_merge: false,
    }) })).getFilamentSessionSnapshot()).resolves.toMatchObject({ ok: true });
    await expect(createClient(async () => createMockModule({ filamentSession: withSlots({
      min_slots: 2, max_slots: 64, nozzle_count: 2, flexible: false, can_add: true, can_delete: false, can_merge: false,
    }) })).getFilamentSessionSnapshot()).resolves.toEqual({ ok: false, error: 'inconsistent filament session capabilities' });
  });

  it('rejects assignment slots outside the ordered slot projection and inconsistent inheritance', async () => {
    const c = makeClient();
    const base = await c.getFilamentSessionSnapshot();
    if (!base.ok) throw new Error(base.error);
    const payload = { ...base,
      routing: [],
      slots: base.slots.map(({ logicalId, ...slot }) => ({ ...slot, logical_id: logicalId, material_type: slot.materialType, preset: { id: slot.preset.id, name: slot.preset.name, label: slot.preset.label, vendor: slot.preset.vendor, is_project_embedded: slot.preset.isProjectEmbedded, is_user: slot.preset.isUser },
        colour: { ...slot.colour, native: { ...slot.colour.native, multi_colour: slot.colour.native.multiColour } } })),
      mappings: { filament: [1], volume: [0], nozzle: [1], filament2: [1], physical_extruder: [0] },
      flushing: { matrix: [0], vector: [], matrix_dimension: 1, plane_count: 1, source: 'default' },
      capabilities: { min_slots: 1, max_slots: 64, nozzle_count: 1, flexible: true, can_add: true, can_delete: false, can_merge: false },
      revisions: { session: 0, project: 0, result: 0, plates: {} },
      assignments: {
      objects: [{ target: 'object', id: 1, object_id: 1, explicit_slot: 0, effective_slot: 1, inherited: false }],
      parts: [], modifiers: [],
    }};
    await expect(createClient(async () => createMockModule({ filamentSession: payload }))
      .getFilamentSessionSnapshot()).resolves.toEqual({ ok: false, error: 'invalid filament session assignments' });
  });

  it('exposes one deterministic default plate and opaque runtime identity', async () => {
    const c = makeClient();
    const first = await c.getPlateSessionSnapshot();
    expect(first).toMatchObject({ ok: true, version: 1, currentPlateId: expect.any(String) });
    if (!first.ok) throw new Error(first.error);
    expect(first.plates).toEqual([{
      plateId: first.currentPlateId,
      instanceIds: [], outOfBoundsInstanceIds: [], valid: true,
      displayIndex: 0,
      origin: [0, 0, 0],
      name: 'Plate 1',
    }]);
    expect(await c.getPlateSessionSnapshot()).toEqual(first);
    expect(await c.selectPlate(first.currentPlateId)).toEqual({
      ok: true, version: 1, currentPlateId: first.currentPlateId,
    });
    const reset = await c.resetPlateSession();
    expect(reset.ok).toBe(true);
    if (!reset.ok) throw new Error(reset.error);
    expect(reset.currentPlateId).not.toBe(first.currentPlateId);
    expect(await c.selectPlate('malformed-or-stale-id')).toEqual({ ok: false, error: 'plate not found' });
    expect(await c.getPlateSessionSnapshot()).toEqual(reset);
  });

  it('exposes atomic plate mutations and preserves rejection snapshots', async () => {
    const c = makeClient();
    const initial = await c.getPlateSessionSnapshot();
    if (!initial.ok) throw new Error(initial.error);

    const added = await c.addPlate();
    expect(added.ok).toBe(true);
    if (!added.ok) throw new Error(added.error);
    expect(added.plates).toHaveLength(2);
    expect(added.currentPlateId).toBe(added.plates[1].plateId);
    expect(added.instanceTransforms).toEqual([]);
    expect(added.nativeScopedConfig).toMatchObject({ kind: 'full', revision: expect.any(Number),
      snapshot: { project: {}, objects: {}, parts: {}, plates: {} } });

    const restored = await c.selectPlate(initial.currentPlateId);
    expect(restored.ok).toBe(true);
    if (!restored.ok) throw new Error(restored.error);
    expect(restored.currentPlateId).toBe(initial.currentPlateId);

    const deleted = await c.deletePlate(added.plates[1].plateId);
    expect(deleted.ok).toBe(true);
    if (!deleted.ok) throw new Error(deleted.error);
    expect(deleted.plates).toHaveLength(1);
    expect(deleted.currentPlateId).toBe(initial.currentPlateId);
    expect(deleted.instanceTransforms).toEqual([]);
    expect(deleted.nativeScopedConfig).toMatchObject({ kind: 'full', revision: expect.any(Number),
      snapshot: { project: {}, objects: {}, parts: {}, plates: {} } });

    const beforeRejectedDelete = await c.getPlateSessionSnapshot();
    const rejected = await c.deletePlate(initial.currentPlateId);
    expect(rejected).toEqual({ ok: false, error: 'at least one plate must remain' });
    expect(await c.getPlateSessionSnapshot()).toEqual(beforeRejectedDelete);

    const recomputed = await c.recomputePlateMembership();
    expect(recomputed.ok).toBe(true);
    if (!recomputed.ok) throw new Error(recomputed.error);
    expect(recomputed.instanceTransforms).toEqual([]);
  });

  it.each([
    ['malformed opaque metadata', (payload: Record<string, any>) => { payload.plates[0].opaque_metadata = [{ key: 'future-key', value: 42 }]; }],
    ['missing membership', (payload: Record<string, any>) => { delete payload.instances; }],
    ['invalid membership', (payload: Record<string, any>) => { payload.instances = {}; }],
  ] as const)('rejects %s instead of projecting an incomplete plate session', async (_label, corrupt) => {
    const module = createMockModule();
    const originalCall = module.ccall;
    module.ccall = (name, ret, argTypes, args) => {
      const pointer = originalCall(name, ret, argTypes, args);
      if (name !== 'orc_get_plate_session_snapshot') return pointer;
      const payload = JSON.parse(module.UTF8ToString(Number(pointer))) as Record<string, any>;
      module._free(Number(pointer));
      corrupt(payload);
      const bytes = new TextEncoder().encode(JSON.stringify(payload));
      const replacement = module._malloc(bytes.byteLength + 1);
      module.HEAPU8.set(bytes, replacement);
      module.HEAPU8[replacement + bytes.byteLength] = 0;
      return replacement;
    };
    const c = createClient(async () => module);
    await expect(c.getPlateSessionSnapshot()).resolves.toEqual({
      ok: false,
      error: 'invalid plate session response',
    });
  });

  it('keeps the current plate identity when adding a model', async () => {
    const c = makeClient();
    const before = await c.getPlateSessionSnapshot();
    if (!before.ok) throw new Error(before.error);

    const added = await c.addModel(new Uint8Array([1, 2, 3, 4]), 'stl');
    expect(added.ok).toBe(true);

    const after = await c.getPlateSessionSnapshot();
    if (!after.ok) throw new Error(after.error);
    expect(after.currentPlateId).toBe(before.currentPlateId);
    expect(after.plates[0]?.plateId).toBe(before.plates[0]?.plateId);
  });

  it('returns an all-plate transaction for shared configuration changes', async () => {
    const c = makeClient();
    await c.addPlate();
    const before = await c.getPlateSessionSnapshot();
    if (!before.ok) throw new Error(before.error);
    const changed = await c.markSharedConfigurationMutation();
    expect(changed.ok).toBe(true);
    if (!changed.ok) throw new Error(changed.error);
    expect(changed.dirtyReasons).toEqual(['shared-configuration']);
    expect(changed.affectedPlateIdsBefore).toEqual(before.plates.map((plate) => plate.plateId));
    expect(changed.affectedPlateIdsAfter).toEqual(before.plates.map((plate) => plate.plateId));
    for (const plate of before.plates) {
      expect(changed.inputRevisions?.[plate.plateId]).toBe((before.inputRevisions?.[plate.plateId] ?? 0) + 1);
    }
  });

  it('keeps native scoped configuration values by stable identity', async () => {
    const c = makeClient();
    const initial = await c.getNativeScopedConfig();
    expect(initial).toMatchObject({ ok: true, nativeScopedConfig: { kind: 'full',
      snapshot: { project: {}, objects: {}, parts: {}, plates: {} } } });
    const project = await c.setNativeScopedConfig({ scope: 'project' }, 'layer_height', '0.16');
    expect(project).toMatchObject({ ok: true, nativeScopedConfig: { kind: 'affected',
      replacements: [{ scope: 'project', values: { layer_height: '0.16' } }] } });
    await c.addModel(new Uint8Array([1, 2, 3, 4]), 'stl');
    const structure = await c.getModelStructure();
    const objectId = structure.objects[0]?.id;
    const partId = structure.objects[0]?.volumes[0]?.id;
    if (objectId === undefined || partId === undefined) throw new Error('mock structure missing IDs');
    await expect(c.setNativeScopedConfig({ scope: 'object', id: objectId }, 'wall_loops', '3'))
      .resolves.toMatchObject({ nativeScopedConfig: { kind: 'affected',
        replacements: [{ scope: 'object', id: String(objectId), values: { wall_loops: '3' } }] } });
    await expect(c.setNativeScopedConfig({ scope: 'part', id: partId }, 'enable_support', '1'))
      .resolves.toMatchObject({ nativeScopedConfig: { kind: 'affected',
        replacements: [{ scope: 'part', id: String(partId), values: { enable_support: '1' } }] } });
    const plateSession = await c.getPlateSessionSnapshot();
    if (!plateSession.ok) throw new Error(plateSession.error);
    const plateId = plateSession.currentPlateId;
    const plateRevision = plateSession.inputRevisions?.[plateId] ?? 0;
    await expect(c.setNativeScopedConfig({ scope: 'plate', id: plateId }, 'curr_bed_type', 'Engineering Plate'))
      .resolves.toMatchObject({
        nativeScopedConfig: { kind: 'affected',
          replacements: [{ scope: 'plate', id: plateId, values: { curr_bed_type: 'Engineering Plate' } }] },
        plateSession: { affectedPlateIds: [plateId], inputRevisions: { [plateId]: plateRevision + 1 } },
      });
    const revalidated = await c.revalidateNativeScopedConfig();
    expect(revalidated).toMatchObject({ ok: true, nativeScopedConfig: { kind: 'full',
      snapshot: { project: { layer_height: '0.16' } } } });
  });

  it('sends one typed multi-target reset request through the native command', async () => {
    const c = makeClient();
    await c.addModel(new Uint8Array([1, 2, 3, 4]), 'stl');
    const structure = await c.getModelStructure();
    const objectId = structure.objects[0]?.id;
    if (objectId === undefined) throw new Error('mock structure missing object ID');
    await expect(c.mutateNativeScopedConfig({
      version: 1,
      operation: 'set',
      targets: [{ scope: 'project' }, { scope: 'object', id: objectId }],
      key: 'layer_height',
      value: '0.2',
    })).resolves.toMatchObject({ ok: true, nativeScopedConfig: { kind: 'affected' } });
    await expect(c.mutateNativeScopedConfig({
      version: 1,
      operation: 'reset',
      targets: [{ scope: 'project' }, { scope: 'object', id: objectId }],
      key: 'layer_height',
    })).resolves.toMatchObject({ ok: true, nativeScopedConfig: { kind: 'affected' } });
  });

  it('retains deleted-target tombstones in the typed transport', async () => {
    const client = await createClient(async () => createMockModule({ nativeScopedConfigOverride: {
      version: 1, ok: true, native_scoped_config: {
        version: 1, revision: 4, kind: 'full',
        snapshot: { project: {}, objects: {}, parts: {}, plates: {} },
        removed_targets: [{ scope: 'object', id: '42' }],
      },
    } }));
    const result = await client.setNativeScopedConfig({ scope: 'project' }, 'layer_height', '0.2');
    expect(result).toMatchObject({ ok: true, nativeScopedConfig: {
      kind: 'full', revision: 4, removedTargets: [{ scope: 'object', id: '42' }],
    } });
  });

  it('rejects generic prime-tower coordinates and malformed status envelopes', async () => {
    const corrected = await makeClient().setNativeScopedConfig({ scope: 'project' }, 'wipe_tower_x', '1,2,3');
    expect(corrected).toMatchObject({ ok: false, errorCode: 'unsupported_reference' });

    const malformed = await createClient(async () => createMockModule({ nativeScopedConfigOverride: {
      version: 1, ok: true, native_scoped_config: { version: 1, revision: 0, kind: 'affected',
        replacements: [], removed_targets: [] },
      configuration_status: { state: 'ready', corrections: [{ key: 'wipe_tower_x' }], warnings: [], errors: [] },
    } })).setNativeScopedConfig({ scope: 'project' }, 'enable_prime_tower', '1');
    expect(malformed).toEqual({ ok: false, version: 1, error: 'invalid native scoped configuration status' });

    const nativeError = await createClient(async () => createMockModule({ nativeScopedConfigOverride: {
      version: 1, ok: false, error: 'native option rejected', error_code: 'native_validation_failure',
      status: { state: 'error', error: 'native option rejected' },
    } })).setNativeScopedConfig({ scope: 'project' }, 'enable_prime_tower', 'bad');
    expect(nativeError).toEqual({ ok: false, version: 1, error: 'native option rejected', errorCode: 'native_validation_failure',
      status: { state: 'error', error: 'native option rejected' } });
  });

  it('returns printer-bound reflow transforms for every member while preserving empty plates', async () => {
    const c = makeClient();
    const first = await c.getPlateSessionSnapshot();
    if (!first.ok) throw new Error(first.error);
    await c.addShape('Cube', 'Plate one object');
    const second = await c.addPlate();
    if (!second.ok) throw new Error(second.error);
    await c.addShape('Cube', 'Plate two object');
    const third = await c.addPlate();
    if (!third.ok) throw new Error(third.error);
    const selected = await c.selectPlate(second.plates[1].plateId);
    if (!selected.ok) throw new Error(selected.error);

    const changedPrinter = await c.selectProfile('printer', 'Bambu Lab P1S 0.4 nozzle');
    expect(changedPrinter.ok).toBe(true);
    const mutation = await c.markSharedConfigurationMutation();
    expect(mutation.ok).toBe(true);
    if (!mutation.ok) throw new Error(mutation.error);
    expect(mutation.currentPlateId).toBe(second.plates[1].plateId);
    expect(mutation.plates.map((plate) => plate.origin)).toEqual([[0, 0, 0], [307.2, 0, 0], [0, -307.2, 0]]);
    expect(mutation.plates[2].instanceIds).toEqual([]);
    expect(mutation.instanceTransforms).toHaveLength(1);
    expect(mutation.instanceTransforms[0]?.objectIndex).toBe(1);
    expect(mutation.instanceTransforms[0]?.worldTransform.offset).toEqual([307.2, 0, 0]);
    expect(mutation.instances?.map((instance) => instance.plateId)).toEqual([first.currentPlateId, second.plates[1].plateId]);
    expect(mutation.affectedPlateIds).toEqual(mutation.plates.map((plate) => plate.plateId));
  });

  it('refreshes the runtime plate identity when clearing or loading a project', async () => {
    const c = makeClient();
    const initial = await c.getPlateSessionSnapshot();
    if (!initial.ok) throw new Error(initial.error);
    await c.clearModel();
    const afterClear = await c.getPlateSessionSnapshot();
    if (!afterClear.ok) throw new Error(afterClear.error);
    expect(afterClear.currentPlateId).not.toBe(initial.currentPlateId);
    expect(afterClear.plates[0]?.plateId).toBe(afterClear.currentPlateId);
    await c.loadProject(new Uint8Array([1]), 'project', 'legacy.3mf');
    const afterLoad = await c.getPlateSessionSnapshot();
    if (!afterLoad.ok) throw new Error(afterLoad.error);
    expect(afterLoad.currentPlateId).not.toBe(afterClear.currentPlateId);
    expect(afterLoad.plates).toHaveLength(1);
    expect(afterLoad.plates[0]?.plateId).toBe(afterLoad.currentPlateId);
  });

  it('getProfileSnapshot returns the coherent strict-hide picker state', async () => {
    const c = makeClient();
    const snapshot = await c.getProfileSnapshot();
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) throw new Error(snapshot.error);
    expect(snapshot.printers.map((preset) => preset.name)).toEqual([
      'Bambu Lab X1 Carbon 0.4 nozzle',
      'Bambu Lab P1S 0.4 nozzle',
    ]);
    expect(snapshot.prints.map((preset) => preset.name)).toEqual([
      '0.20mm Standard @BBL X1C',
      '0.16mm Optimal @BBL X1C',
    ]);
    expect(snapshot.filamentCatalog.map((preset) => preset.name)).toEqual([
      'Bambu PLA Basic @BBL X1C',
      'Bambu PLA Matte @BBL X1C',
      'Generic PLA @System',
    ]);
    expect(snapshot.filamentCatalog.every((preset) => !Object.hasOwn(preset, 'selected'))).toBe(true);
    expect(snapshot.printer.name).toBe('Bambu Lab X1 Carbon 0.4 nozzle');
    expect(snapshot.printerPicker.items.map(item => item.label)).toEqual(['Bambu Lab X1 Carbon', 'Bambu Lab P1S']);
    expect(snapshot.printerPicker.variants).toEqual([{ value: '0.4', preset: snapshot.printer.name }]);
    expect(snapshot.printerPicker.selectedVariant).toBe('0.4');
    expect(snapshot.print.name).toBe('0.20mm Standard @BBL X1C');
    expect(snapshot.printable_area).toEqual([[0, 0], [220, 0], [220, 220], [0, 220]]);
    expect(snapshot.bed_model).toBe('');
    expect(snapshot.bed_texture).toBe('');
    expect(snapshot.bedType).toEqual({
      supportsSelection: true, defaultValue: 'Cool Plate',
      choices: [
        { value: 'Cool Plate', label: 'Smooth Cool Plate' },
        { value: 'Engineering Plate', label: 'Engineering Plate' },
        { value: 'High Temp Plate', label: 'Smooth High Temp Plate' },
        { value: 'Textured PEI Plate', label: 'Textured PEI Plate' },
        { value: 'Textured Cool Plate', label: 'Textured Cool Plate' },
        { value: 'Supertack Plate', label: 'Cool Plate (SuperTack)' },
      ],
    });
  });

  it('uses native bed-only affected receipts and keeps repeated writes unchanged', async () => {
    const client = makeClient();
    const beforeAdd = await client.getPlateSessionSnapshot();
    if (!beforeAdd.ok) throw new Error(beforeAdd.error);
    const inheriting = beforeAdd.currentPlateId;
    const added = await client.addPlate();
    if (!added.ok) throw new Error(added.error);
    const overriding = added.currentPlateId;
    await client.setNativeScopedConfig({ scope: 'project' }, 'curr_bed_type', 'High Temp Plate');
    await client.setNativeScopedConfig({ scope: 'plate', id: overriding }, 'curr_bed_type', 'High Temp Plate');
    const before = await client.getPlateSessionSnapshot();
    if (!before.ok) throw new Error(before.error);
    const result = await client.setNativeScopedConfig({ scope: 'project' }, 'curr_bed_type', 'Textured PEI Plate');
    expect(result).toMatchObject({ ok: true, plateSession: {
      affectedPlateIds: [inheriting], inputRevisions: { [overriding]: before.inputRevisions?.[overriding] },
    } });
    const after = await client.getPlateSessionSnapshot();
    const noop = await client.setNativeScopedConfig({ scope: 'project' }, 'curr_bed_type', 'Textured PEI Plate');
    expect(noop).toMatchObject({ ok: true });
    expect('plateSession' in noop).toBe(false);
    expect(await client.getPlateSessionSnapshot()).toEqual(after);
    const rejected = await client.setNativeScopedConfig({ scope: 'project' }, 'curr_bed_type', 'invented-bed');
    expect(rejected).toMatchObject({ ok: false, errorCode: 'native_validation_failure' });
    expect(await client.getPlateSessionSnapshot()).toEqual(after);
  });

  it('preserves ordered native flow identities, unavailable actual values and missing slots', async () => {
    const module = createMockModule();
    let flows: unknown = [
      { actual: 4, choices: [{ value: 0, label: 'Standard' }, { value: 5, label: 'E3D High Flow' }] },
      { actual: null, choices: [] },
    ];
    const original = module.ccall;
    module.ccall = (name, returnType, argTypes, args) => {
      const pointer = original(name, returnType, argTypes, args);
      if (name !== 'orc_get_preset_snapshot') return pointer;
      const raw = JSON.parse(module.UTF8ToString(Number(pointer)));
      module._free(Number(pointer));
      raw.printer_picker.base_printer = 'Canonical base';
      raw.printer_picker.flows = flows;
      const bytes = new TextEncoder().encode(JSON.stringify(raw) + '\0');
      const replacement = module._malloc(bytes.length);
      module.HEAPU8.set(bytes, replacement);
      return replacement;
    };
    const client = createClient(async () => module);
    expect(await client.getProfileSnapshot()).toMatchObject({
      ok: true, printerPicker: { basePrinter: 'Canonical base', flows: [
        { actual: 4, choices: [{ value: 0, label: 'Standard' }, { value: 5, label: 'E3D High Flow' }] },
        { actual: null, choices: [] },
      ] },
    });
    for (flows of [undefined, null, [{ choices: [] }], [{ actual: 0.5, choices: [] }],
      [{ actual: null, choices: [{ value: 5, label: 'E3D' }, { value: 5, label: 'Duplicate' }] }],
      [{ actual: 0, choices: [{ value: 5, label: '' }] }]]) {
      expect(await client.getProfileSnapshot()).toEqual({ ok: false, error: 'Invalid native printer picker' });
    }
  });

  it.each([
    undefined,
    { items: [], selected_id: 4, variants: [], selected_variant: '' },
    { items: [{ id: 'a', label: 'A', preset: 'missing' }], selected_id: 'a', variants: [], selected_variant: '' },
    { items: [], selected_id: '', variants: [{ value: '0.4', preset: 'missing' }], selected_variant: '0.4' },
    { items: [], selected_id: '', variants: [{ value: '0.4', preset: null }, { value: '0.4', preset: null }], selected_variant: '0.4' },
  ])('rejects malformed native printer picker %j', async (picker) => {
    const module = createMockModule();
    const originalCall = module.ccall;
    module.ccall = (name, returnType, argTypes, args) => {
      const pointer = originalCall(name, returnType, argTypes, args);
      if (name !== 'orc_get_preset_snapshot') return pointer;
      const snapshot = JSON.parse(module.UTF8ToString(Number(pointer)));
      module._free(Number(pointer));
      snapshot.printer_picker = picker;
      const bytes = new TextEncoder().encode(JSON.stringify(snapshot) + '\0');
      const replacement = module._malloc(bytes.length);
      module.HEAPU8.set(bytes, replacement);
      return replacement;
    };
    expect(await createClient(async () => module).getProfileSnapshot()).toEqual({
      ok: false, error: 'Invalid native printer picker',
    });
  });

  it.each([
    undefined,
    { supports_selection: 'true', default_value: 'Cool Plate', choices: [] },
    { supports_selection: true, default_value: '', choices: [] },
    { supports_selection: true, default_value: 'Cool Plate', choices: [{ value: 'Cool Plate' }] },
    { supports_selection: true, default_value: 'Cool Plate', choices: [{ value: 'Cool Plate', label: 'A' }, { value: 'Cool Plate', label: 'B' }] },
  ])('rejects malformed native bed capabilities %j', async (bedType) => {
    const module = createMockModule();
    const originalCall = module.ccall;
    module.ccall = (name, returnType, argTypes, args) => {
      const pointer = originalCall(name, returnType, argTypes, args);
      if (name !== 'orc_get_preset_snapshot') return pointer;
      const snapshot = JSON.parse(module.UTF8ToString(Number(pointer)));
      module._free(Number(pointer));
      snapshot.bed_type = bedType;
      const bytes = new TextEncoder().encode(JSON.stringify(snapshot) + '\0');
      const replacement = module._malloc(bytes.length);
      module.HEAPU8.set(bytes, replacement);
      return replacement;
    };
    expect(await createClient(async () => module).getProfileSnapshot()).toEqual({
      ok: false, error: 'Invalid native bed type capabilities',
    });
  });

  it('selectProfile returns the resolved printer-to-process-to-rack snapshot', async () => {
    const c = makeClient();
    const r = await c.selectProfile('printer', 'Bambu Lab P1S 0.4 nozzle');
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error(r.error);
    expect(r.printer.name).toBe('Bambu Lab P1S 0.4 nozzle');
    expect(r.print.name).toBe('0.20mm Standard @BBL P1S');
    expect(r.prints.map((preset) => preset.name)).toEqual(['0.20mm Standard @BBL P1S']);
    expect(r.filamentCatalog.map((preset) => preset.name)).toEqual([
      'Bambu PLA Basic @BBL P1S',
      'Generic PLA @System',
    ]);
    expect(r.printable_area).toEqual([[0, 0], [256, 0], [256, 256], [0, 256]]);
  });

  it('selecting a process refreshes the rack filament catalogue and native fallback', async () => {
    const c = makeClient();
    const r = await c.selectProfile('print', '0.16mm Optimal @BBL X1C');
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error(r.error);
    expect(r.print.name).toBe('0.16mm Optimal @BBL X1C');
    expect(r.filamentCatalog.map((preset) => preset.name)).toEqual([
      'Bambu PLA Basic @BBL X1C',
      'Bambu PLA Silk @BBL X1C',
      'Generic PLA @System',
    ]);
  });

  it('selectProfile rejects unavailable requests without mutating the snapshot', async () => {
    const c = makeClient();
    const before = await c.getProfileSnapshot();
    const unknown = await c.selectProfile('printer', 'No Such Printer');
    expect(unknown.ok).toBeFalsy();
    if (unknown.ok) throw new Error('expected unknown printer rejection');
    expect(unknown.error).toContain('not found');
    const hidden = await c.selectProfile('printer', 'Afinia H+1(HS)');
    expect(hidden.ok).toBeFalsy();
    if (hidden.ok) throw new Error('expected hidden printer rejection');
    expect(hidden.error).toContain('not visible');
    const incompatible = await c.selectProfile('print', '0.20mm Standard @BBL P1S');
    expect(incompatible.ok).toBeFalsy();
    if (incompatible.ok) throw new Error('expected incompatible process rejection');
    expect(incompatible.error).toContain('incompatible');
    expect(await c.getProfileSnapshot()).toEqual(before);
  });

  it('getOptionMetadata exposes typed keys', async () => {
    const c = makeClient();
    const m = await c.getOptionMetadata();
    expect(m.layer_height?.type).toBe('float');
    expect(m.sparse_infill_pattern?.enum_values).toContain('grid');
  });

  it.each(['remembered_rack', 'remembered_bed_type'])('rejects omitted transition %s atomically', async (field) => {
    const module = createMockModule();
    const client = createClient(async () => module);
    const before = await client.getProfileSnapshot();
    const history = await client.getHistoryStatus();
    const request: Record<string, unknown> = { printer: 'Bambu Lab P1S 0.4 nozzle', remembered_rack: null, remembered_bed_type: null, history_context: presetContext };
    delete request[field];
    const pointer = Number(module.ccall('orc_select_printer_with_remembered_rack', 'number', ['string'], [JSON.stringify(request)]));
    expect(JSON.parse(module.UTF8ToString(pointer))).toMatchObject({ ok: false, error_code: 'invalid_request' });
    module._free(pointer);
    expect(await client.getProfileSnapshot()).toEqual(before);
    expect(await client.getHistoryStatus()).toEqual(history);
  });
  it('requires explicit null memory at the typed transition call', async () => {
    const client = makeClient();
    const legacyCall = client.selectPrinterWithRememberedRack as unknown as (printer: string, rack: null) => ReturnType<typeof client.selectPrinterWithRememberedRack>;
    expect(await legacyCall('Bambu Lab P1S 0.4 nozzle', null)).toMatchObject({ ok: false, errorCode: 'invalid_request' });
    expect(await client.selectPrinterWithRememberedRack('Bambu Lab P1S 0.4 nozzle', undefined as never, null, presetContext)).toMatchObject({ ok: false, errorCode: 'invalid_request' });
    expect(await client.selectPrinterWithRememberedRack('Bambu Lab P1S 0.4 nozzle', null, null, presetContext)).toMatchObject({ ok: true });
  });

  it('configures admitted base flow memory and seeds only an explicit empty fresh project without history', async () => {
    const c = makeClient(); const before = await c.getProfileSnapshot();
    if (!before.ok) throw new Error(before.error);
    const base = before.printerPicker.basePrinter; const history = await c.getHistoryStatus();
    for (const memory of [{ [base]: [2] }, { [base]: [4] }, { [base]: [] }, { [base]: [null] }])
      expect(await c.configureProjectFlowMemory(memory as Record<string, number[]>, false)).toMatchObject({ ok: false });
    expect(await c.getProfileSnapshot()).toEqual(before);
    expect(await c.configureProjectFlowMemory({ [base]: [1] }, false)).toEqual({ ok: true });
    expect(await c.getProfileSnapshot()).toEqual(before);
    expect(await c.configureProjectFlowMemory({ [base]: [1] }, true)).toEqual({ ok: true });
    expect(await c.getProfileSnapshot()).toMatchObject({ printerPicker: { flows: [{ actual: 1 }] } });
    expect(await c.getHistoryStatus()).toEqual(history);
    await c.addShape('Cube', 'loaded project');
    expect(await c.configureProjectFlowMemory({ [base]: [0] }, true)).toMatchObject({ ok: false });
    expect(await c.getProfileSnapshot()).toMatchObject({ printerPicker: { flows: [{ actual: 1 }] } });
  });

  it('sets the actual project flow through one coherent native receipt and rejects stale/unavailable choices', async () => {
    const c = makeClient();
    const before = await c.getProfileSnapshot();
    const history = await c.getHistoryStatus();
    const result = await c.setProjectFlow(0, 1, history.revision, presetContext);
    expect(result).toMatchObject({ ok: true,
      profileSnapshot: { printer: before.ok ? before.printer : undefined,
        printerPicker: { flows: [{ actual: 1 }] }, project_config: { nozzle_volume_type: 'High Flow' } },
      mutation: { kind: 'set-project-flow', historyEntryDelta: 1, revisionBefore: history.revision,
        revisionAfter: history.revision + 1, allPlateResultsInvalidated: true },
      filamentSession: { mappings: { volume: [1] } },
      historyStatus: { revision: history.revision + 1, dirty: true, canUndo: true },
      nativeScopedConfig: { kind: 'full', revision: history.revision + 1 },
    });
    expect(await c.setProjectFlow(0, 2, history.revision, presetContext)).toMatchObject({ ok: false, errorCode: 'stale_revision' });
    expect(await c.setProjectFlow(0, 4, history.revision + 1, presetContext)).toMatchObject({ ok: false, errorCode: 'invalid_request' });
    expect(await c.getHistoryStatus()).toMatchObject({ revision: history.revision + 1 });
    expect(await c.undoHistory()).toMatchObject({ ok: true, impact: { profileSelection: false, presetDrafts: false },
      profileSnapshot: { printerPicker: { flows: [{ actual: 0 }] } } });
    expect(await c.getProfileSnapshot()).toMatchObject({ printerPicker: { flows: [{ actual: 0 }] } });
    expect(await c.getFilamentSessionSnapshot()).toMatchObject({ mappings: { volume: [0] } });
    expect(await c.redoHistory()).toMatchObject({ ok: true, impact: { profileSelection: false, presetDrafts: false },
      profileSnapshot: { printerPicker: { flows: [{ actual: 1 }] } } });
    expect(await c.getProfileSnapshot()).toMatchObject({ printerPicker: { flows: [{ actual: 1 }] } });
    const hybrid = await c.setProjectFlow(0, 2, (await c.getHistoryStatus()).revision, presetContext);
    expect(hybrid).toMatchObject({ ok: true, profileSnapshot: { printerPicker: { flows: [{ actual: 2 }] } },
      filamentSession: { mappings: { volume: [0] } } });
  });

  it('applies the shared mock flow primitive to every slot routed to the physical head', async () => {
    const c = makeClient();
    const rack = await c.getFilamentSessionSnapshot();
    if (!rack.ok) throw new Error(rack.error);
    expect((await c.addFilamentSlot({ version: 1, revision: rack.revisions.session })).ok).toBe(true);
    const result = await c.setProjectFlow(0, 1, (await c.getHistoryStatus()).revision, presetContext);
    expect(result).toMatchObject({ ok: true, filamentSession: { mappings: { filament: [1, 1], volume: [1, 1] } } });
  });

  it('rejects project flow inside an existing history transaction', async () => {
    const client = makeClient();
    const before = await client.getProfileSnapshot();
    const transaction = await client.beginHistory('Flow admission', 'project', presetContext);
    expect(await client.setProjectFlow(0, 1, (await client.getHistoryStatus()).revision, presetContext))
      .toMatchObject({ ok: false, errorCode: 'history_unavailable' });
    expect(await client.getProfileSnapshot()).toEqual(before);
    await client.commitHistory(transaction, presetContext);
  });

  it.each(['missing-filament', 'stale-project', 'wrong-kind', 'plate-mismatch'])(
    'rejects an incoherent native project-flow receipt: %s', async defect => {
      const module = createMockModule(); const original = module.ccall;
      module.ccall = (name, ret, types, args) => {
        const pointer = original(name, ret, types, args);
        if (name !== 'orc_set_project_flow') return pointer;
        const raw = JSON.parse(module.UTF8ToString(Number(pointer)));
        module._free(Number(pointer));
        if (defect === 'missing-filament') delete raw.filament_session;
        if (defect === 'stale-project') raw.filament_session.revisions.project -= 1;
        if (defect === 'wrong-kind') raw.mutation.kind = 'set-toolhead-diameter';
        if (defect === 'plate-mismatch') raw.mutation.affected_plate_ids = [];
        const bytes = new TextEncoder().encode(JSON.stringify(raw) + '\0');
        const result = module._malloc(bytes.length); module.HEAPU8.set(bytes, result); return result;
      };
      const client = createClient(async () => module);
      expect(await client.setProjectFlow(0, 1, (await client.getHistoryStatus()).revision, presetContext))
        .toMatchObject({ ok: false, errorCode: 'invalid_response' });
    });

  it('validates the optional native flow-only history profile projection without requiring a profile identity change', async () => {
    const module = createMockModule(); const original = module.ccall;
    module.ccall = (name, ret, types, args) => {
      const pointer = original(name, ret, types, args);
      if (name !== 'orc_history_undo') return pointer;
      const raw = JSON.parse(module.UTF8ToString(Number(pointer))); module._free(Number(pointer));
      delete raw.profile_snapshot.printer_picker;
      const bytes = new TextEncoder().encode(JSON.stringify(raw) + '\0');
      const result = module._malloc(bytes.length); module.HEAPU8.set(bytes, result); return result;
    };
    const client = createClient(async () => module);
    expect((await client.setProjectFlow(0, 1, (await client.getHistoryStatus()).revision, presetContext)).ok).toBe(true);
    await expect(client.undoHistory()).rejects.toThrow('invalid history profile snapshot');
  });

  it('selectPrinterWithRememberedRack returns one complete native commit receipt', async () => {
    const c = makeClient();
    const before = await c.getHistoryStatus();
    const result = await c.selectPrinterWithRememberedRack('Bambu Lab P1S 0.4 nozzle', {
      version: 1, slots: [{ preset: 'Bambu PLA Basic @BBL P1S', colour: '#123456', native: { representative: '#123456', multiColour: '#123456', type: '1' } }],
    }, 'High Temp Plate', presetContext);
    expect(result).toMatchObject({
      ok: true,
      profileSnapshot: { printer: { name: 'Bambu Lab P1S 0.4 nozzle' }, print: { name: '0.20mm Standard @BBL P1S' } },
      filamentSession: { slots: [{ preset: { name: 'Bambu PLA Basic @BBL P1S' }, colour: { effective: '#123456' } }] },
      mutation: { kind: 'select-printer-with-remembered-rack', historyEntryDelta: 1,
        revisionBefore: before.revision, revisionAfter: before.revision + 1,
        allPlateResultsInvalidated: true, affectedPlateIds: expect.any(Array) },
      nativeScopedConfig: { kind: 'full', revision: before.revision + 1, snapshot: { project: { curr_bed_type: 'High Temp Plate' } } },
      historyStatus: { revision: before.revision + 1, canUndo: true },
    });
    expect(await c.getHistoryStatus()).toMatchObject({ revision: before.revision + 1, undoEntries: [
      expect.objectContaining({ label: 'Select Printer', category: 'project' }),
    ] });
  });

  it('synchronizes Printer hardware through one revision-fenced ordinary transition', async () => {
    const c = makeClient();
    const revision = (await c.getHistoryStatus()).revision;
    const request = { revision, identity: { manufacturer: 'Bambu Lab', model: 'P1S', externalRefs: [] },
      tools: [{ diameterMm: 0.6, flowType: 'high flow', flowReporting: 'supported' as const, capacity: 8 }],
      confirmModelChange: true, rackMemory: {}, bedMemory: {}, context: presetContext };
    expect(await c.synchronizePrinter(request)).toMatchObject({ ok: true,
      mutation: { kind: 'synchronize-printer', historyEntryDelta: 1, revisionBefore: revision, revisionAfter: revision + 1 },
      nativeScopedConfig: { snapshot: { project: { extruder_ams_count: '1#8' } } },
      profileSnapshot: { printerPicker: { flows: [{ actual: 1 }] } } });
    expect(await c.synchronizePrinter(request)).toMatchObject({ ok: false, errorCode: 'stale_revision' });
    await c.undoHistory();
    expect(await c.getProfileSnapshot()).toMatchObject({ ok: true, printer: { name: 'Bambu Lab X1 Carbon 0.4 nozzle' } });
  });

  it('reads the current device model match without changing project history', async () => {
    const c = makeClient(); const before = await c.getHistoryStatus();
    const identity = { manufacturer: 'Bambu Lab', model: 'X1 Carbon', externalRefs: [] };
    expect(await c.getPrinterDeviceMatch(identity)).toEqual({ ok: true, matches: true, printer: 'Bambu Lab X1 Carbon 0.4 nozzle' });
    expect(await c.getPrinterDeviceMatch({ ...identity, manufacturer: 'Other vendor' })).toMatchObject({ ok: true, matches: false });
    expect(await c.getPrinterDeviceMatch({ ...identity, model: null })).toMatchObject({ ok: true, matches: false });
    expect(await c.getPrinterDeviceMatch({ ...identity, model: 'BL-P001', externalRefs: [{ namespace: 'orca-printer-model', value: 'BL-P001' }] })).toMatchObject({ ok: true, matches: true });
    expect(await c.getPrinterDeviceMatch({ ...identity, model: 'H2D', externalRefs: [{ namespace: 'orca-printer-model', value: 'O1D' }] })).toMatchObject({ ok: true, matches: false });
    expect(await c.getPrinterDeviceMatch({ ...identity, model: null, externalRefs: [{ namespace: 'orca-compatible-printer-model', value: 'BL-P001' }] })).toMatchObject({ ok: true, matches: false });
    expect(await c.getHistoryStatus()).toEqual(before);
  });

  it('browses all editor presets without selection and ranks nonempty overrides within printer compatibility sections', async () => {
    const c = makeClient();
    await c.init(MOCK_PROFILE_ACTIVATION);
    const projectBefore = await c.getProfileSnapshot();
    const rackBefore = await c.getFilamentSessionSnapshot();
    const historyBefore = await c.getHistoryStatus();
    const target = 'Bambu PLA Basic @BBL P1S';
    const first = await c.getPresetDraft('filament', target);
    if (!first.ok) throw new Error(first.error);
    expect(first.editorCandidates.find(p => p.canonicalName === target)).toMatchObject({ compatible: false, modified: false });
    // Printer compatibility alone: Silk is available regardless of Process.
    expect(first.editorCandidates.find(p => p.canonicalName === 'Bambu PLA Silk @BBL X1C')).toMatchObject({ compatible: true });
    expect(first.editorCandidates.some(p => p.canonicalName === 'Hidden filament')).toBe(false);
    expect(await c.getProfileSnapshot()).toEqual(projectBefore);
    expect(await c.getFilamentSessionSnapshot()).toEqual(rackBefore);
    expect(await c.getHistoryStatus()).toEqual(historyBefore);
    const edit = await c.mutatePresetDraft({ kind: 'filament', canonicalName: target,
      expectedRevision: first.revision, action: 'set', key: 'filament_flow_ratio', value: '0.91' }, presetContext);
    if (!edit.ok) throw new Error(edit.error);
    if (edit.editorCandidates.kind !== 'replace') throw new Error('expected replacement');
    const incompatible = edit.editorCandidates.items.filter(p => !p.compatible);
    expect(incompatible[0]).toMatchObject({ canonicalName: target, modified: true });
    expect(edit.editorCandidates.items.findIndex(p => !p.compatible)).toBeGreaterThan(0);
    expect(edit.profileSnapshot.printer).toEqual(projectBefore.ok && projectBefore.printer);
    expect(edit.filamentSession.slots.map(s => s.preset.name)).toEqual(rackBefore.ok && rackBefore.slots.map(s => s.preset.name));
    const back = await c.getPresetDraft('filament', target);
    expect(back).toMatchObject({ effectiveValues: { filament_flow_ratio: '[0.91,0.91]' } });
    const reset = await c.mutatePresetDraft({ kind: 'filament', canonicalName: target,
      expectedRevision: edit.revision, action: 'reset-preset' }, presetContext);
    if (!reset.ok) throw new Error(reset.error);
    if (reset.editorCandidates.kind !== 'replace') throw new Error('expected replacement');
    expect(reset.editorCandidates.items.find(p => p.canonicalName === target)?.modified).toBe(false);
  });

  it.each([undefined, [{ canonical_name: 'x', label: 'x', compatible: true }], []])(
    'rejects missing or malformed editor candidates: %j', async candidates => {
      const module = createMockModule();
      const original = module.ccall;
      module.ccall = (name, ret, types, args) => {
        const pointer = original(name, ret, types, args);
        if (name !== 'orc_get_preset_draft') return pointer;
        const payload = JSON.parse(module.UTF8ToString(Number(pointer)));
        module._free(Number(pointer));
        payload.editor_candidates = candidates;
        const bytes = new TextEncoder().encode(JSON.stringify(payload) + '\0');
        const result = module._malloc(bytes.length);
        module.HEAPU8.set(bytes, Number(result));
        return result;
      };
      const c = createClient(async () => module);
      await c.init(MOCK_PROFILE_ACTIVATION);
      expect(await c.getPresetDraft('filament', 'Generic PLA @System')).toMatchObject({ ok: false, errorCode: 'invalid_response' });
    });

  it.each(['printer', 'filament'] as const)('returns replace then unchanged for continuous %s edits', async kind => {
    const c = makeClient(); await c.init(MOCK_PROFILE_ACTIVATION);
    const name = kind === 'printer' ? 'Bambu Lab X1 Carbon 0.4 nozzle' : 'Generic PLA @System';
    const source = await c.getPresetDraft(kind, name);
    if (!source.ok) throw new Error(source.error);
    const key = kind === 'printer' ? 'printable_height' : 'filament_vendor';
    const first = await c.mutatePresetDraft({ kind, canonicalName: name, action: 'set', key,
      value: kind === 'printer' ? '245' : 'first note', expectedRevision: source.revision }, presetContext);
    if (!first.ok) throw new Error(first.error);
    expect(first.editorCandidates.kind).toBe('replace');
    const second = await c.mutatePresetDraft({ kind, canonicalName: name, action: 'set', key,
      value: kind === 'printer' ? '240' : 'second note', expectedRevision: first.revision }, presetContext);
    if (!second.ok) throw new Error(second.error);
    expect(second.editorCandidates).toEqual({ kind: 'unchanged' });
    expect(second.effectiveValues[key]).toBe(kind === 'printer' ? '240' : 'second note');
    const reset = await c.mutatePresetDraft({ kind, canonicalName: name, action: 'reset-preset',
      expectedRevision: second.revision }, presetContext);
    expect(reset).toMatchObject({ ok: true, modified: false, editorCandidates: { kind: 'replace' } });
  });

  it.each([undefined, [], { kind: 'unknown' }, { kind: 'replace' }, { kind: 'replace', items: [] },
    { kind: 'unchanged', items: [] }])('rejects malformed mutation candidate updates: %j', async update => {
    const module = createMockModule(); const original = module.ccall;
    module.ccall = (name, ret, types, args) => {
      const pointer = original(name, ret, types, args);
      if (name !== 'orc_mutate_preset_draft') return pointer;
      const payload = JSON.parse(module.UTF8ToString(Number(pointer))); module._free(Number(pointer));
      payload.editor_candidates = update;
      const bytes = new TextEncoder().encode(JSON.stringify(payload) + '\0');
      const result = module._malloc(bytes.length); module.HEAPU8.set(bytes, Number(result)); return result;
    };
    const c = createClient(async () => module); await c.init(MOCK_PROFILE_ACTIVATION);
    const draft = await c.getPresetDraft('filament', 'Generic PLA @System');
    if (!draft.ok) throw new Error(draft.error);
    expect(await c.mutatePresetDraft({ kind: 'filament', canonicalName: draft.canonicalName,
      action: 'set', key: 'filament_flow_ratio', value: '0.93', expectedRevision: draft.revision }, presetContext))
      .toMatchObject({ ok: false, errorCode: 'invalid_response' });
  });

  it('keeps ordinary receipt transport compact and preserves complete small blocks', async () => {
    const c = makeClient(); await c.init(MOCK_PROFILE_ACTIVATION);
    const source = await c.getPresetDraft('filament', 'Generic PLA @System');
    if (!source.ok) throw new Error(source.error);
    const first = await c.mutatePresetDraft({ kind: 'filament', canonicalName: source.canonicalName,
      expectedRevision: source.revision, action: 'set', key: 'filament_flow_ratio', value: '0.93' }, presetContext);
    if (!first.ok) throw new Error(first.error);
    expect(first.projectionKind).toBe('full');
    const profileBefore = await c.getProfileSnapshot(), sessionBefore = await c.getFilamentSessionSnapshot();
    if (!profileBefore.ok || !sessionBefore.ok) throw new Error('missing bases');
    const ordinary = await c.mutatePresetDraft({ kind: 'filament', canonicalName: source.canonicalName,
      expectedRevision: first.revision, action: 'set-element', key: 'filament_flow_ratio',
      scalarType: 'float', index: 1, value: 0.94 }, presetContext);
    if (!ordinary.ok || ordinary.projectionKind !== 'ordinary-edit') throw new Error('expected ordinary edit');
    for (const key of ['printers', 'prints', 'filamentCatalog']) expect(Object.hasOwn(ordinary.profileSnapshot, key)).toBe(false);
    for (const key of ['routing', 'assignments']) expect(Object.hasOwn(ordinary.filamentSession, key)).toBe(false);
    expect({ ...ordinary.profileSnapshot, printers: profileBefore.printers, prints: profileBefore.prints,
      filamentCatalog: profileBefore.filamentCatalog }).toEqual(await c.getProfileSnapshot());
    expect({ ...ordinary.filamentSession, routing: sessionBefore.routing, assignments: sessionBefore.assignments })
      .toEqual(await c.getFilamentSessionSnapshot());
    const unknown = await c.mutatePresetDraft({ kind: 'filament', canonicalName: source.canonicalName,
      expectedRevision: ordinary.revision, action: 'set', key: 'filament_vendor', value: 'other' }, presetContext);
    expect(unknown).toMatchObject({ ok: true, projectionKind: 'full' });
  });

  it.each(['missing-kind', 'unknown-kind', 'catalogue', 'assignments', 'routing', 'missing-flushing', 'missing-config', 'full-with-missing-blocks'])(
    'rejects malformed compact mutation receipt %s', async defect => {
      const module = createMockModule(); const original = module.ccall;
      module.ccall = (name, ret, types, args) => {
        const pointer = original(name, ret, types, args);
        if (name !== 'orc_mutate_preset_draft') return pointer;
        const payload = JSON.parse(module.UTF8ToString(Number(pointer)));
        if (payload.projection_kind !== 'ordinary-edit') return pointer;
        module._free(Number(pointer));
        if (defect === 'missing-kind') delete payload.projection_kind;
        if (defect === 'unknown-kind') payload.projection_kind = 'incremental';
        if (defect === 'catalogue') payload.profile_snapshot.printers = [];
        if (defect === 'assignments') payload.filament_session.assignments = {};
        if (defect === 'routing') payload.filament_session.routing = [];
        if (defect === 'missing-flushing') delete payload.filament_session.flushing;
        if (defect === 'missing-config') delete payload.profile_snapshot.project_config;
        if (defect === 'full-with-missing-blocks') payload.projection_kind = 'full';
        const bytes = new TextEncoder().encode(JSON.stringify(payload) + '\0');
        const result = module._malloc(bytes.length); module.HEAPU8.set(bytes, Number(result)); return result;
      };
      const c = createClient(async () => module); await c.init(MOCK_PROFILE_ACTIVATION);
      const source = await c.getPresetDraft('filament', 'Generic PLA @System');
      if (!source.ok) throw new Error(source.error);
      const first = await c.mutatePresetDraft({ kind: 'filament', canonicalName: source.canonicalName,
        expectedRevision: source.revision, action: 'set', key: 'filament_flow_ratio', value: '0.93' }, presetContext);
      if (!first.ok) throw new Error(first.error);
      const result = await c.mutatePresetDraft({ kind: 'filament', canonicalName: source.canonicalName,
        expectedRevision: first.revision, action: 'set', key: 'filament_flow_ratio', value: '0.94' }, presetContext);
      expect(result).toMatchObject({ ok: false, errorCode: 'invalid_response' });
    });

  it('reads source/effective preset values and shares drafts by canonical source across filament slots', async () => {
    const c = makeClient();
    await c.init(MOCK_PROFILE_ACTIVATION);
    const firstSession = await c.getFilamentSessionSnapshot();
    if (!firstSession.ok) throw new Error('expected filament session');
    const added = await c.addFilamentSlot({ version: 1, revision: firstSession.revisions.session });
    if (!added.ok) throw new Error('expected second filament slot');
    const sameSourceSession = await c.getFilamentSessionSnapshot();
    if (!sameSourceSession.ok) throw new Error('expected filament session');
    expect(sameSourceSession.slots.map((slot) => slot.preset.name)).toEqual([
      'Generic PLA @System', 'Generic PLA @System',
    ]);

    const opened = await c.getPresetDraft('filament', 'Generic PLA @System');
    expect(opened).toMatchObject({ ok: true, sourceValues: { filament_flow_ratio: '[1,1]' },
      optionMetadata: { filament_flow_ratio: { type: 'floats', category: 'Filament' } } });
    if (!opened.ok) throw new Error('expected draft source');
    const set = await c.mutatePresetDraft({ kind: 'filament', canonicalName: opened.canonicalName,
      action: 'set', expectedRevision: opened.revision, key: 'filament_flow_ratio', value: '0.92' }, presetContext);
    expect(set).toMatchObject({ ok: true, modified: true, effectiveValues: { filament_flow_ratio: '[0.92,0.92]' },
      profileSnapshot: { modifiedPresets: { filament: ['Generic PLA @System'] } },
      historyEntryDelta: 1, allPlateResultsInvalidated: true });
    const shared = await c.getPresetDraft('filament', 'Generic PLA @System');
    expect(shared).toMatchObject({ ok: true, overrides: { filament_flow_ratio: [{value: 0.92}, {value: 0.92}] } });

    const afterSet = await c.getFilamentSessionSnapshot();
    if (!afterSet.ok) throw new Error('expected filament session');
    if (!set.ok) throw new Error('expected committed draft');
    expect(set.filamentSession).toEqual(afterSet);
    expect(set.filamentSession.revisions.session).toBe(set.historyStatus.revision);
    const selectedOther = await c.selectFilamentSlotPreset({ version: 1,
      revision: afterSet.revisions.session, slot: 2, preset: 'Bambu PLA Basic @BBL X1C' });
    expect(selectedOther.ok).toBe(true);
    const isolated = await c.getPresetDraft('filament', 'Bambu PLA Basic @BBL X1C');
    expect(isolated).toMatchObject({ ok: true, draftExists: false, modified: false,
      effectiveValues: { filament_flow_ratio: '[1,1]' } });
  });

  it('normalizes native element bindings and sends explicit typed element intent', async () => {
    const module = createMockModule();
    const originalCall = module.ccall;
    let elementRequest: Record<string, unknown> | undefined;
    module.ccall = (name, ret, argTypes, args) => {
      const pointer = originalCall(name, ret, argTypes, args);
      if (name === 'orc_get_preset_draft') {
        const payload = JSON.parse(module.UTF8ToString(Number(pointer)));
        module._free(Number(pointer));
        payload.option_metadata.filament_flow_ratio.type = 'floats';
        payload.editor_vectors.filament_flow_ratio = {
          scalar_type: 'float', nullable: false,
          gui_type: 'undefined', gui_flags: '', multiline: false, is_code: false, readonly: false,
          source_values: [1, 1], effective_values: [1, 1], index_count: 2, override_values: [null, null],
        };
        payload.option_metadata.filament_type.type = 'strings';
        payload.editor_vectors.filament_type = {
          scalar_type: 'string', nullable: false,
          gui_type: 'f_enum_open', gui_flags: 'show_value', multiline: false, is_code: false, readonly: false,
          source_values: ['PLA'], effective_values: ['PLA'], index_count: 1, override_values: [null],
        };
        payload.source_values.filament_retract_lift_enforce = 'nil';
        payload.effective_values.filament_retract_lift_enforce = '1';
        payload.option_metadata.filament_retract_lift_enforce = { type: 'enums', label: 'Enforced surfaces' };
        payload.editor_vectors.filament_retract_lift_enforce = {
          scalar_type: 'enum', nullable: true,
          gui_type: 'undefined', gui_flags: '', multiline: false, is_code: false, readonly: false,
          source_values: [null], effective_values: [1], index_count: 1, override_values: [null],
          enum_options: [
            { value: 0, name: 'All Surfaces', label: 'All Surfaces' },
            { value: 1, name: 'Top Only', label: 'Top Only' },
          ],
        };
        const bytes = new TextEncoder().encode(JSON.stringify(payload));
        const replacement = module._malloc(bytes.byteLength + 1);
        module.HEAPU8.set(bytes, replacement);
        module.HEAPU8[replacement + bytes.byteLength] = 0;
        return replacement;
      }
      if (name === 'orc_mutate_preset_draft')
        elementRequest = JSON.parse(String(args[0])) as Record<string, unknown>;
      return pointer;
    };
    const c = createClient(async () => module);
    await c.init(MOCK_PROFILE_ACTIVATION);
    const draft = await c.getPresetDraft('filament', 'Generic PLA @System');
    expect(draft).toMatchObject({ ok: true, editorBindings: {
      filament_flow_ratio: { scalarType: 'float', index: 0, elementCount: 2,
        sourceValue: 1, effectiveValue: 1 },
      filament_type: { scalarType: 'string', guiType: 'f_enum_open', effectiveValue: 'PLA' },
      filament_retract_lift_enforce: { scalarType: 'enum', sourceValue: null, effectiveValue: 1,
        enumOptions: [{ value: 0, name: 'All Surfaces', label: 'All Surfaces' },
          { value: 1, name: 'Top Only', label: 'Top Only' }] },
    } });
    if (!draft.ok) throw new Error('expected preset draft');
    await c.mutatePresetDraft({ kind: 'filament', canonicalName: draft.canonicalName,
      action: 'set-element', expectedRevision: draft.revision, key: 'filament_flow_ratio',
      scalarType: 'float', index: 0, value: 1.25 }, presetContext);
    expect(elementRequest).toMatchObject({ action: 'set-element', scalar_type: 'float',
      index: 0, value: 1.25 });
  });

  it('normalizes complete typed vectors and forwards indexed reset intent', async () => {
    const module = createMockModule();
    const original = module.ccall;
    let resetRequest: Record<string, unknown> | undefined;
    module.ccall = (name, ret, types, args) => {
      if (name === 'orc_mutate_preset_draft') resetRequest = JSON.parse(String(args[0]));
      return original(name, ret, types, args);
    };
    const client = createClient(async () => module);
    await client.init(MOCK_PROFILE_ACTIVATION);
    const draft = await client.getPresetDraft('filament', 'Generic PLA @System');
    expect(draft).toMatchObject({ ok: true, editorVectors: {
      filament_flow_ratio: { scalarType: 'float', sourceValues: [1, 1], effectiveValues: [1, 1] },
      filament_soluble: { scalarType: 'bool', sourceValues: [false] },
      filament_retract_lift_enforce: { scalarType: 'enum', sourceValues: [null] },
    } });
    if (!draft.ok) throw new Error(draft.error);
    // Indexed Filament reset preserves the requested element at the boundary.
    const reset = await client.mutatePresetDraft({ kind: 'filament', canonicalName: draft.canonicalName,
      action: 'reset-field', key: 'filament_flow_ratio', index: 0, expectedRevision: draft.revision }, presetContext);
    expect(resetRequest).toMatchObject({ action: 'reset-field', key: 'filament_flow_ratio', index: 0 });
    expect(reset).toMatchObject({ ok: true });
  });

  it('models native preset vector metadata, full raw values, element edits, and resets in the mock bridge', async () => {
    const c = makeClient();
    await c.init(MOCK_PROFILE_ACTIVATION);
    const draft = await c.getPresetDraft('filament', 'Generic PLA @System');
    if (!draft.ok) throw new Error('expected filament source');
    expect(draft).toMatchObject({
      sourceValues: { filament_flow_ratio: '[1,1]', filament_type: '["PLA"]', filament_start_gcode: '["G28\\n"]' },
      optionMetadata: {
        filament_flow_ratio: { type: 'floats' }, filament_type: { type: 'strings' },
        filament_soluble: { type: 'bools' }, filament_shrink: { type: 'percents' },
        overhang_fan_threshold: { type: 'enums' }, filament_notes: { type: 'strings' },
      },
      editorBindings: {
        filament_flow_ratio: { scalarType: 'float', index: 0, elementCount: 2, sourceValue: 1, effectiveValue: 1 },
        filament_type: { scalarType: 'string', guiType: 'f_enum_open', effectiveValue: 'PLA' },
        filament_soluble: { scalarType: 'bool', effectiveValue: false },
        filament_shrink: { scalarType: 'percent', effectiveValue: 100 },
        overhang_fan_threshold: { scalarType: 'enum', effectiveValue: 2 },
        filament_start_gcode: { scalarType: 'string', multiline: true, isCode: true, effectiveValue: 'G28\n' },
        filament_notes: { scalarType: 'string', multiline: true, effectiveValue: '' },
        filament_retract_lift_enforce: { scalarType: 'enum', nullable: true, effectiveValue: null },
      },
    });
    expect(draft.ok && draft.editorBindings.overhang_fan_threshold?.enumOptions)
      .toContainEqual({ value: 3, name: '50%', label: '50%' });

    const element = await c.mutatePresetDraft({ kind: 'filament', canonicalName: draft.canonicalName,
      action: 'set-element', expectedRevision: draft.revision, key: 'filament_flow_ratio',
      scalarType: 'float', index: 0, value: 1.25 }, presetContext);
    expect(element).toMatchObject({ ok: true, sourceValues: { filament_flow_ratio: '[1,1]' },
      effectiveValues: { filament_flow_ratio: '[1.25,1]' }, overrides: { filament_flow_ratio: [{value: 1.25}, null] },
      editorBindings: { filament_flow_ratio: { elementCount: 2, sourceValue: 1, effectiveValue: 1.25 } } });
    if (!element.ok) throw new Error('expected committed typed element mutation');

    const script = await c.mutatePresetDraft({ kind: 'filament', canonicalName: draft.canonicalName,
      action: 'set-element', expectedRevision: element.revisionAfter, key: 'filament_start_gcode',
      scalarType: 'string', index: 0, value: 'G28\nM104 S205\n' }, presetContext);
    expect(script).toMatchObject({ ok: true, effectiveValues: { filament_start_gcode: '["G28\\nM104 S205\\n"]' },
      editorBindings: { filament_start_gcode: { effectiveValue: 'G28\nM104 S205\n' } } });
    if (!script.ok) throw new Error('expected committed script element mutation');

    const reset = await c.mutatePresetDraft({ kind: 'filament', canonicalName: draft.canonicalName,
      action: 'reset-category', expectedRevision: script.revisionAfter,
      fields: [{key: 'filament_flow_ratio', kind: 'indexed', index: 0}, {key: 'filament_start_gcode', kind: 'indexed', index: 0}] }, presetContext);
    expect(reset).toMatchObject({ ok: true, effectiveValues: {
      filament_flow_ratio: '[1,1]', filament_start_gcode: '["G28\\n"]',
    }, editorBindings: {
      filament_flow_ratio: { effectiveValue: 1 }, filament_start_gcode: { effectiveValue: 'G28\n' },
    } });
  });

  it('retains explicit source-equivalent writes until Reset and restores their ownership through history', async () => {
    const client = makeClient();
    await client.init(MOCK_PROFILE_ACTIVATION);
    const source = await client.getPresetDraft('filament', 'Generic PLA @System');
    if (!source.ok) throw new Error('expected filament source');
    const write = async (key: string, index: number, value: number) => {
      const draft = await client.getPresetDraft('filament', source.canonicalName);
      if (!draft.ok) throw new Error('expected draft');
      const result = await client.mutatePresetDraft({ kind: 'filament', canonicalName: source.canonicalName,
        action: 'set-element', expectedRevision: draft.revision, key, scalarType: 'float', index, value }, presetContext);
      if (!result.ok) throw new Error(result.error);
      return result;
    };
    await write('filament_flow_ratio', 0, 1.1);
    await write('filament_flow_ratio', 1, 1.2);
    const partial = await write('filament_flow_ratio', 1, 1);
    expect(partial.modified).toBe(true);
    expect(partial.editorVectors.filament_flow_ratio.effectiveValues).toEqual([1.1, 1]);
    const restored = await write('filament_flow_ratio', 0, 1);
    expect(restored).toMatchObject({ draftExists: true, modified: true, overrides: { filament_flow_ratio: [{value: 1}, {value: 1}] } });
    expect(restored.profileSnapshot.modifiedPresets.filament).toContain(source.canonicalName);
    expect((await client.undoHistory()).ok).toBe(true);
    expect(await client.getPresetDraft('filament', source.canonicalName))
      .toMatchObject({ modified: true, editorVectors: { filament_flow_ratio: { effectiveValues: [1.1, 1] } } });
    expect((await client.redoHistory()).ok).toBe(true);
    const replayed = await client.getPresetDraft('filament', source.canonicalName);
    expect(replayed).toMatchObject({ modified: true, overrides: { filament_flow_ratio: [{value: 1}, {value: 1}] } });
    if (!replayed.ok) throw new Error('expected restored draft');
    const reset = await client.mutatePresetDraft({ kind: 'filament', canonicalName: source.canonicalName,
      action: 'reset-field', key: 'filament_flow_ratio', index: 0, expectedRevision: replayed.revision }, presetContext);
    expect(reset).toMatchObject({ modified: true, draftExists: true,
      overrides: {filament_flow_ratio: [null, {value: 1}]},
      editorVectors: {filament_flow_ratio: {overrideValues: [null, {value: 1}]}} });
    if (!reset.ok) throw new Error('expected reset');
    expect(reset.profileSnapshot.modifiedPresets.filament).toContain(source.canonicalName);
    await client.undoHistory();
    expect(await client.getPresetDraft('filament', source.canonicalName))
      .toMatchObject({ modified: true, overrides: { filament_flow_ratio: [{value: 1}, {value: 1}] } });
    await client.redoHistory();
    const replay = await client.getPresetDraft('filament', source.canonicalName);
    if (!replay.ok) throw new Error('expected replay');
    const finalReset = await client.mutatePresetDraft({kind: 'filament', canonicalName: source.canonicalName,
      action: 'reset-field', key: 'filament_flow_ratio', index: 1, expectedRevision: replay.revision}, presetContext);
    expect(finalReset).toMatchObject({modified: false, draftExists: true, overrides: {}});
  });

  it('distinguishes explicit native nil from inheritance through Reset and history', async () => {
    const client = makeClient(); await client.init(MOCK_PROFILE_ACTIVATION);
    const source = await client.getPresetDraft('filament', 'Generic PLA @System');
    if (!source.ok) throw new Error(source.error);
    const written = await client.mutatePresetDraft({kind: 'filament', canonicalName: source.canonicalName,
      action: 'set-element', key: 'filament_retract_lift_enforce', scalarType: 'enum', index: 0,
      value: null, expectedRevision: source.revision}, presetContext);
    expect(written).toMatchObject({ok: true, modified: true,
      overrides: {filament_retract_lift_enforce: [{value: null}]},
      editorVectors: {filament_retract_lift_enforce: {effectiveValues: [null], overrideValues: [{value: null}]}}});
    if (!written.ok) throw new Error(written.error);
    const reset = await client.mutatePresetDraft({kind: 'filament', canonicalName: source.canonicalName,
      action: 'reset-field', key: 'filament_retract_lift_enforce', index: 0, expectedRevision: written.revision}, presetContext);
    expect(reset).toMatchObject({ok: true, modified: false, overrides: {},
      editorVectors: {filament_retract_lift_enforce: {effectiveValues: [null], overrideValues: [null]}}});
    await client.undoHistory();
    expect(await client.getPresetDraft('filament', source.canonicalName))
      .toMatchObject({modified: true, overrides: {filament_retract_lift_enforce: [{value: null}]}});
  });

  it.each(['malformed', 'missing', 'range', 'missing-ownership', 'ownership-shape', 'business-null'] as const)('rejects %s native editor vectors', async (mode) => {
    const module = createMockModule();
    const originalCall = module.ccall;
    module.ccall = (name, ret, argTypes, args) => {
      const pointer = originalCall(name, ret, argTypes, args);
      if (name !== 'orc_get_preset_draft') return pointer;
      const payload = JSON.parse(module.UTF8ToString(Number(pointer)));
      module._free(Number(pointer));
      payload.option_metadata.filament_flow_ratio.type = 'floats';
      payload.editor_vectors.filament_flow_ratio = {
        scalar_type: 'float', nullable: false,
        gui_type: 'undefined', gui_flags: '', multiline: false, is_code: false, readonly: false,
        source_values: [null], effective_values: [1], index_count: 1, override_values: [null],
      };
      if (mode.startsWith('ownership') || mode === 'missing-ownership' || mode === 'business-null')
        payload.editor_vectors.filament_flow_ratio.source_values = [1];
      if (mode === 'missing-ownership') delete payload.editor_vectors.filament_flow_ratio.override_values;
      if (mode === 'ownership-shape') payload.editor_vectors.filament_flow_ratio.override_values = [1];
      if (mode === 'business-null') payload.editor_vectors.filament_flow_ratio.override_values = [{value: null}];
      if (mode === 'missing') delete payload.editor_vectors;
      if (mode === 'range') { payload.editor_vectors.filament_flow_ratio.source_values = [1]; delete payload.editor_vectors.filament_flow_ratio.index_count; }
      const bytes = new TextEncoder().encode(JSON.stringify(payload));
      const replacement = module._malloc(bytes.byteLength + 1);
      module.HEAPU8.set(bytes, replacement);
      module.HEAPU8[replacement + bytes.byteLength] = 0;
      return replacement;
    };
    const c = createClient(async () => module);
    await c.init(MOCK_PROFILE_ACTIVATION);
    await expect(c.getPresetDraft('filament', 'Generic PLA @System'))
      .resolves.toMatchObject({ ok: false, errorCode: 'invalid_response' });
  });

  it.each(['missing', 'stale'] as const)('rejects a %s filament projection in a draft receipt', async (mode) => {
    const module = createMockModule();
    const originalCall = module.ccall;
    module.ccall = (name, ret, argTypes, args) => {
      const pointer = originalCall(name, ret, argTypes, args);
      if (name !== 'orc_mutate_preset_draft') return pointer;
      const payload = JSON.parse(module.UTF8ToString(Number(pointer)));
      module._free(Number(pointer));
      if (mode === 'missing') delete payload.filament_session;
      else payload.filament_session.revisions.session -= 1;
      const bytes = new TextEncoder().encode(JSON.stringify(payload));
      const replacement = module._malloc(bytes.byteLength + 1);
      module.HEAPU8.set(bytes, replacement);
      module.HEAPU8[replacement + bytes.byteLength] = 0;
      return replacement;
    };
    const c = createClient(async () => module);
    await c.init(MOCK_PROFILE_ACTIVATION);
    const draft = await c.getPresetDraft('filament', 'Generic PLA @System');
    if (!draft.ok) throw new Error('expected draft');
    await expect(c.mutatePresetDraft({ kind: 'filament', canonicalName: draft.canonicalName,
      action: 'set', expectedRevision: draft.revision, key: 'filament_flow_ratio', value: '0.92' }, presetContext))
      .resolves.toMatchObject({ ok: false, errorCode: 'invalid_response' });
  });

  it('sets and resets fields, an explicit category key set, and a whole preset in one history entry each', async () => {
    const c = makeClient();
    await c.init(MOCK_PROFILE_ACTIVATION);
    let draft = await c.getPresetDraft('printer', 'Bambu Lab X1 Carbon 0.4 nozzle');
    if (!draft.ok) throw new Error('expected printer source');
    const actions = [
      { action: 'reset-field', key: 'nozzle_temperature' } as const,
      { action: 'set', key: 'nozzle_temperature', value: '225' } as const,
      { action: 'reset-field', key: 'nozzle_temperature' } as const,
      { action: 'set', key: 'nozzle_temperature', value: '225' } as const,
      { action: 'set', key: 'printable_area', value: 'custom-area' } as const,
      { action: 'reset-category', fields: [{key: 'nozzle_temperature', kind: 'shared'}, {key: 'printable_area', kind: 'shared'}] } as const,
      { action: 'set', key: 'nozzle_temperature', value: '225' } as const,
      { action: 'reset-preset' } as const,
    ];
    let expectedRevision = draft.revision;
    for (const action of actions) {
      const result = await c.mutatePresetDraft({ kind: 'printer', canonicalName: draft.canonicalName,
        expectedRevision, ...action } as Parameters<typeof c.mutatePresetDraft>[0], presetContext);
      expect(result).toMatchObject({ ok: true, historyEntryDelta: 1, revisionBefore: expectedRevision });
      if (!result.ok) throw new Error('expected accepted preset draft operation');
      expect(result.revisionAfter).toBe(result.historyStatus.revision);
      expectedRevision = result.revisionAfter;
      draft = { ...result, editorCandidates: result.editorCandidates.kind === 'replace' ? result.editorCandidates.items : draft.editorCandidates };
      if (action.action === 'reset-field' || action.action === 'reset-category')
        expect(result).toMatchObject({ draftExists: true, modified: false, overrides: {} });
      if (action.action === 'reset-preset')
        expect(result).toMatchObject({ draftExists: false, modified: false, overrides: {} });
    }
    expect((await c.getHistoryStatus()).undoEntries).toHaveLength(actions.length);
  });

  it('rejects stale and invalid draft operations without changing history or slice revisions', async () => {
    const c = makeClient();
    await c.init(MOCK_PROFILE_ACTIVATION);
    const draft = await c.getPresetDraft('filament', 'Generic PLA @System');
    if (!draft.ok) throw new Error('expected filament source');
    const beforeStatus = await c.getHistoryStatus();
    const beforePlates = await c.getPlateSessionSnapshot();
    if (!beforePlates.ok) throw new Error('expected plate session snapshot');
    const stale = await c.mutatePresetDraft({ kind: 'filament', canonicalName: draft.canonicalName,
      action: 'set', expectedRevision: draft.revision - 1, key: 'filament_flow_ratio', value: '0.9' }, presetContext);
    expect(stale).toMatchObject({ ok: false, errorCode: 'stale_revision' });
    const invalid = await c.mutatePresetDraft({ kind: 'filament', canonicalName: draft.canonicalName,
      action: 'set', expectedRevision: draft.revision, key: 'unsupported_key', value: '0.9' }, presetContext);
    expect(invalid).toMatchObject({ ok: false, errorCode: 'unsupported_option' });
    expect(await c.getHistoryStatus()).toMatchObject({ revision: beforeStatus.revision, cursor: beforeStatus.cursor,
      undoEntries: beforeStatus.undoEntries });
    expect(await c.getPlateSessionSnapshot()).toMatchObject({ inputRevisions: beforePlates.inputRevisions });
    expect(await c.getPresetDraft('filament', draft.canonicalName)).toMatchObject({ ok: true, draftExists: false, overrides: {} });
  });

  it('undo and redo restore the native draft snapshot and invalidate every plate', async () => {
    const c = makeClient();
    await c.init(MOCK_PROFILE_ACTIVATION);
    await c.addModel(new Uint8Array([1]), 'stl');
    const model = await c.getModelStructure();
    if (!model.ok) throw new Error('expected model');
    const context = { ...presetContext,
      selection: { mode: 'instance' as const, objectIds: [], partIds: [], instanceIds: [model.objects![0].instances[0].id] },
      gizmo: { type: 'rotate' } };
    const source = await c.getPresetDraft('filament', 'Generic PLA @System');
    if (!source.ok) throw new Error('expected filament source');
    const edited = await c.mutatePresetDraft({ kind: 'filament', canonicalName: source.canonicalName,
      action: 'set-element', expectedRevision: source.revision, key: 'filament_flow_ratio',
      scalarType: 'float', index: 0, value: 0.88 }, context);
    if (!edited.ok) throw new Error('expected accepted draft edit');
    const beforeUndo = await c.getPlateSessionSnapshot();
    if (!beforeUndo.ok) throw new Error('expected plate session snapshot before undo');
    const undone = await c.undoHistory();
    expect(undone).toMatchObject({ ok: true, impact: { presetDrafts: true } });
    expect(undone).toMatchObject({ context: { selection: context.selection, gizmo: context.gizmo } });
    expect(await c.getPresetDraft('filament', source.canonicalName)).toMatchObject({
      ok: true, draftExists: false, effectiveValues: { filament_flow_ratio: '[1,1]' },
    });
    const afterUndo = await c.getPlateSessionSnapshot();
    if (!afterUndo.ok) throw new Error('expected plate session snapshot after undo');
    for (const plate of afterUndo.plates)
      expect(afterUndo.inputRevisions?.[plate.plateId]).toBeGreaterThan(beforeUndo.inputRevisions?.[plate.plateId] ?? -1);
    const redone = await c.redoHistory();
    expect(redone).toMatchObject({ ok: true, impact: { presetDrafts: true } });
    expect(redone).toMatchObject({ context: { selection: context.selection, gizmo: context.gizmo } });
    expect(await c.getPresetDraft('filament', source.canonicalName)).toMatchObject({
      ok: true, draftExists: true, effectiveValues: { filament_flow_ratio: '[0.88,1]' },
      editorBindings: { filament_flow_ratio: { effectiveValue: 0.88, elementCount: 2 } },
    });
  });

  it('addModel stages bytes, preserves the selected basename, and reports objects', async () => {
    const c = makeClient();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const r = await c.addModel(bytes, 'drc', 'cube_att.drc');
    expect(r.ok).toBe(true);
    expect(r.objects).toBe(1);
    expect(Number.isFinite(r.instances)).toBe(true);
    expect(r.instances).toBe(1);
    expect(r.plateSession?.instances).toHaveLength(1);
    await expect(c.getModelStructure()).resolves.toMatchObject({
      objects: [{ name: 'cube_att.drc' }],
    });
  });

  it('addShape builds every primitive with the engine tessellation', async () => {
    // Vertex counts mirror the libslic3r builders at OrcaSlicer's step
    // angles (the native bridge's orc_add_shape — see bridge-smoke).
    const EXPECTED: Array<[string, number]> = [
      ['Cube', 8], ['Cylinder', 362], ['Sphere', 16022],
      ['Cone', 183], ['Disc', 362], ['Torus', 14400],
    ];
    for (const [type, vertexCount] of EXPECTED) {
      const c = makeClient();
      const added = await c.addShape(type, type);
      expect(added).toMatchObject({ ok: true, objects: 1, instances: 1 });
      expect(Number.isFinite(added.instances)).toBe(true);
      expect(added.plateSession?.instances).toHaveLength(1);
      const s = await c.getModelStructure();
      expect(s.ok).toBe(true);
      expect(s.objects?.[0].name).toBe(type);
      expect(s.objects?.[0].volumes[0].name).toBe(type);
      const m = await c.getModelMesh();
      expect(m.objects?.[0].vertexCount).toBe(vertexCount);
    }
  });

  it('addShape defaults the name to the primitive type', async () => {
    const c = makeClient();
    await c.addShape('Cube');
    const s = await c.getModelStructure();
    expect(s.ok).toBe(true);
    expect(s.objects?.[0].name).toBe('Cube');
  });

  it('addShape rejects an unsupported primitive', async () => {
    const c = makeClient();
    await expect(c.addShape('Dodecahedron')).resolves.toMatchObject({
      error: expect.stringContaining('unsupported primitive type'),
    });
  });

  it('addModel preserves existing objects and clearModel resets the scene', async () => {
    const c = makeClient();
    await c.addModel(new Uint8Array(4), 'stl');
    const added = await c.addModel(new Uint8Array(4), 'stl');
    expect(added).toMatchObject({ ok: true, objects: 2, instances: 2 });
    expect((await c.getModelMesh()).objects).toHaveLength(2);
    expect(await c.clearModel()).toMatchObject({ ok: true });
    expect((await c.getModelMesh()).objects).toEqual([]);
  });

  it('deleteObjects removes whole objects, dedupes, and shifts remaining indices', async () => {
    const c = makeClient();
    await c.addModel(new Uint8Array(4), 'stl');
    await c.addModel(new Uint8Array(4), 'stl');
    await c.addModel(new Uint8Array(4), 'stl');
    const { objects } = await c.getModelStructure();
    const ids = objects.map((o) => o.id);
    const r = await c.deleteObjects([ids[1], ids[0], ids[1]]);
    expect(r).toMatchObject({ ok: true, objects: 1, deleted: 2 });
    const mesh = await c.getModelMesh();
    expect(mesh.objects.map((o) => o.objectIdx)).toEqual([0]);
  });

  it('deleteObjects rejects empty lists and unknown object IDs', async () => {
    const c = makeClient();
    await c.addModel(new Uint8Array(4), 'stl');
    expect((await c.deleteObjects([])).error).toContain('no object ids');
    const missing = await c.deleteObjects([5]);
    expect(missing.error).toContain('object not found');
    expect((await c.getModelMesh()).objects).toHaveLength(1);
  });

  it('deleteObjects on the last object leaves an empty mesh', async () => {
    const c = makeClient();
    await c.addModel(new Uint8Array(4), 'stl');
    const { objects } = await c.getModelStructure();
    await c.deleteObjects([objects[0].id]);
    const mesh = await c.getModelMesh();
    expect(mesh.ok).toBe(true);
    expect(mesh.objects).toHaveLength(0);
  });

  it('setInstanceOffset round-trips x/y', async () => {
    const c = makeClient();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    await c.addModel(bytes, 'stl');
    const r = await c.setInstanceOffset(0, 0, 10, 20, 0);
    expect(r.ok).toBe(true);
    const mesh = await c.getModelMesh();
    expect(mesh.objects[0].offset[0]).toBe(10);
    expect(mesh.objects[0].offset[1]).toBe(20);
  });

  it('round-trips a CompositeID transform pair', async () => {
    const c = makeClient();
    await c.addModel(new Uint8Array(4), 'stl');
    const instance: ModelTransform = { offset: [10, 20, 0], rotation: [0, 0, 0], scale: [1, 1, 1], mirror: [1, 1, 1] };
    const volume: ModelTransform = { offset: [1, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], mirror: [1, 1, 1] };
    expect((await c.setModelTransform(0, 0, 0, instance, volume)).ok).toBe(true);
    const mesh = await c.getModelMesh();
    expect(mesh.objects[0]).toMatchObject({ objectIdx: 0, volumeIdx: 0, instanceIdx: 0, instanceTransform: instance, volumeTransform: volume });
  });

  it('getModelMesh extracts vertices and indices, frees the heap', async () => {
    const c = makeClient();
    await c.addModel(new Uint8Array(4), 'stl');
    const mesh = await c.getModelMesh();
    expect(mesh.objects[0].vertexCount).toBe(8);
    expect(mesh.objects[0].indexCount).toBe(36);
    expect(mesh.objects[0].positions.byteLength).toBe(8 * 3 * 4);
    expect(mesh.objects[0].indices.byteLength).toBe(36 * 4);
    expect(mesh.objects[0].indices[0]).toBe(0);
  });

  it('mock fixture keeps instance placement independent while sharing part transforms', async () => {
    const c = createClient(async () => createMockModule({ instanceCount: 2, volumeCount: 2 }));
    await c.addModel(new Uint8Array(4), 'stl');
    const before = await c.getModelMesh();
    expect(before.objects).toHaveLength(4);
    expect(before.objects).toMatchObject([
      { instanceIdx: 0, volumeIdx: 0, offset: [0, 0, 0] },
      { instanceIdx: 1, volumeIdx: 0, offset: [50, 0, 0] },
      { instanceIdx: 0, volumeIdx: 1, offset: [0, 0, 0] },
      { instanceIdx: 1, volumeIdx: 1, offset: [50, 0, 0] },
    ]);

    await c.setInstanceOffset(0, 1, 75, 0, 0);
    const after = await c.getModelMesh();
    expect(after.objects.filter((o) => o.instanceIdx === 0).map((o) => o.offset)).toEqual([[0, 0, 0], [0, 0, 0]]);
    expect(after.objects.filter((o) => o.instanceIdx === 1).map((o) => o.offset)).toEqual([[75, 0, 0], [75, 0, 0]]);

    const volume = { offset: [3, 4, 5] as [number, number, number], rotation: [0, 0, 0] as [number, number, number], scale: [1, 1, 1] as [number, number, number], mirror: [1, 1, 1] as [number, number, number] };
    const instance = { offset: [75, 0, 0] as [number, number, number], rotation: [0, 0, 0] as [number, number, number], scale: [1, 1, 1] as [number, number, number], mirror: [1, 1, 1] as [number, number, number] };
    expect((await c.setModelTransform(0, 1, 1, instance, volume)).ok).toBe(true);
    const transformed = await c.getModelMesh();
    expect(transformed.objects.filter((o) => o.volumeIdx === 1).map((o) => o.volumeTransform)).toEqual([volume, volume]);
    expect(transformed.objects.find((o) => o.instanceIdx === 0 && o.volumeIdx === 0)?.instanceTransform.offset).toEqual([0, 0, 0]);
    expect(transformed.objects.find((o) => o.instanceIdx === 1 && o.volumeIdx === 1)?.instanceTransform).toEqual(instance);
  });

  it('allows transforming an instance added after model load and keeps it in the mesh', async () => {
    const c = createClient(async () => createMockModule());
    await c.addModel(new Uint8Array(4), 'stl');
    const { objects } = await c.getModelStructure();
    const add = await c.addInstance(objects[0].id);
    expect(add.ok).toBe(true);
    const addedInstance = { offset: [123, 4, 5] as [number, number, number], rotation: [0, 0, 0] as [number, number, number], scale: [1, 1, 1] as [number, number, number], mirror: [1, 1, 1] as [number, number, number] };
    const addedVolume = { offset: [7, 8, 9] as [number, number, number], rotation: [0, 0, 0] as [number, number, number], scale: [1, 1, 1] as [number, number, number], mirror: [1, 1, 1] as [number, number, number] };
    expect((await c.setModelTransform(0, 0, 1, addedInstance, addedVolume)).ok).toBe(true);
    const mesh = await c.getModelMesh();
    expect(mesh.objects).toHaveLength(2);
    expect(mesh.objects.find((o) => o.instanceIdx === 1)).toMatchObject({
      offset: [123, 4, 5], instanceTransform: addedInstance, volumeTransform: addedVolume,
    });
  });

  describe('getModelStructure bridge contract', () => {
    it('returns the object/part/instance tree with stable IDs', async () => {
      const c = createClient(async () => createMockModule({ instanceCount: 2, volumeCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const r = await c.getModelStructure();
      expect(r.ok).toBe(true);
      expect(r.objects).toHaveLength(1);
      const obj = r.objects[0];
      expect(obj).toMatchObject({
        index: 0, name: 'Object 1', printable: true, autoDrop: true, isCut: false, instanceCount: 2,
      });
      expect(obj.id).toBeGreaterThan(0);
      expect(obj.volumes).toHaveLength(2);
      expect(obj.instances).toHaveLength(2);
      expect(obj.volumes[0]).toMatchObject({
        index: 0, name: 'Part 1', type: 'model_part', isSplittable: true,
      });
      expect(obj.volumes[0].id).toBeGreaterThan(0);
      expect(obj.instances[0]).toMatchObject({ index: 0, printable: true });
      expect(obj.instances[0].id).toBeGreaterThan(0);
    });

    it('exposes cut state in complete reads, scene patches and clones, and refuses cut assembly', async () => {
      const c = createClient(async () => createMockModule({ cutObject: true }));
      await c.addModel(new Uint8Array(4), 'stl'); await c.addShape('Cube', 'Ordinary');
      const before = await c.getModelStructure();
      expect(before.objects.map(o => o.isCut)).toEqual([true, false]);
      const [cut, ordinary] = before.objects;
      const patch = await c.getModelScenePatch([cut.id, ordinary.id], []);
      expect(patch.objects.map(o => o.isCut)).toEqual([true, false]);
      expect(await c.mergeObjectsToMultipart([cut, ordinary].map(o => ({
        objectId: o.id, instanceIds: o.instances.map(i => i.id),
      })), 'Rejected')).toMatchObject({ ok: false, error: 'cut objects cannot be assembled' });
      expect(await c.getModelStructure()).toEqual(before);
      const clone = await c.cloneObjects([cut.id]);
      if (!clone.ok) throw new Error(clone.error);
      expect((await c.getModelStructure()).objects.find(o => o.id === clone.newObjectIds[0])?.isCut).toBe(true);
    });

    it('invalidates matching cut objects and leaves other cuts intact', async () => {
      const c = createClient(async () => createMockModule({ cutObject: true }));
      await c.addModel(new Uint8Array(4), 'stl');
      await c.addModel(new Uint8Array(4), 'stl');
      const [first, unrelated] = (await c.getModelStructure()).objects;
      const clone = await c.cloneObjects([first.id]);
      if (!clone.ok) throw new Error(clone.error);
      expect((await c.invalidateCutInfo(clone.newObjectIds[0])).ok).toBe(true);
      const objects = (await c.getModelStructure()).objects;
      expect(objects.filter(o => o.isCut).map(o => o.id)).toEqual([unrelated.id]);
      expect((await c.invalidateCutInfo(first.id)).ok).toBe(false);
      expect((await c.invalidateCutInfo(0)).ok).toBe(false);
      expect((await c.getModelStructure()).objects).toEqual(objects);
    });

    it.each([undefined, null, 'false', 0])('rejects missing or invalid cut metadata in complete and incremental reads: %j', async isCut => {
      const module = createMockModule(); const c = createClient(async () => module);
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const originalCall = module.ccall;
      const geometryPointers: number[] = [];
      module.ccall = (name, ret, types, args) => {
        const pointer = Number(originalCall(name, ret, types, args));
        if (name !== 'orc_get_model_structure' && name !== 'orc_get_model_scene_patch') return pointer;
        const response = JSON.parse(module.UTF8ToString(pointer)); module._free(pointer);
        if (name === 'orc_get_model_scene_patch')
          for (const geometry of [...response.geometries, ...response.paint_geometries])
            geometryPointers.push(geometry.vertex_ptr, geometry.index_ptr);
        response.objects[0].isCut = isCut;
        const json = new TextEncoder().encode(JSON.stringify(response)); const replacement = module._malloc(json.length + 1);
        module.HEAPU8.set(json, replacement); module.HEAPU8[replacement + json.length] = 0;
        return replacement;
      };
      expect(await c.getModelStructure()).toEqual({ ok: false, objects: [], error: 'invalid model structure' });
      await expect(c.getModelScenePatch(objects.map(o => o.id), [])).rejects.toThrow('invalid model scene patch');
      expect(geometryPointers.length).toBeGreaterThan(0);
      for (const pointer of geometryPointers) expect(module._freedPointers).toContain(pointer);
    });

    it('returns an empty tree before any model is loaded', async () => {
      const c = makeClient();
      const r = await c.getModelStructure();
      expect(r.ok).toBe(true);
      expect(r.objects).toEqual([]);
    });

    it('rejects model structures that omit the object Auto Drop state', async () => {
      const module = createMockModule();
      const c = createClient(async () => module);
      await c.addModel(new Uint8Array(4), 'stl');
      const ccall = module.ccall;
      module.ccall = (name, ret, types, args) => {
        const pointer = ccall(name, ret, types, args);
        if (name !== 'orc_get_model_structure') return pointer;
        const response = JSON.parse(module.UTF8ToString(Number(pointer)));
        module._free(Number(pointer));
        delete response.objects[0].autoDrop;
        const bytes = new TextEncoder().encode(JSON.stringify(response) + '\0');
        const replacement = module._malloc(bytes.length);
        module.HEAPU8.set(bytes, replacement);
        return replacement;
      };
      expect(await c.getModelStructure()).toEqual({ ok: false, objects: [], error: 'invalid model structure' });
    });

    it('keeps stable IDs after deleting an earlier object', async () => {
      const c = createClient(async () => createMockModule());
      await c.addModel(new Uint8Array(4), 'stl');
      await c.addModel(new Uint8Array(4), 'stl');
      const before = await c.getModelStructure();
      const keptId = before.objects[1].id;
      await c.deleteObjects([before.objects[0].id]);
      const after = await c.getModelStructure();
      expect(after.objects).toHaveLength(1);
      expect(after.objects[0].id).toBe(keptId);
      expect(after.objects[0].index).toBe(0);
    });
  });

  describe('Step 2 metadata mutations (stable ObjectID)', () => {
    it('sets Auto Drop atomically and drops all instances when re-enabled', async () => {
      const c = createClient(async () => createMockModule({ instanceCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const ids = objects.map(object => object.id);
      expect((await c.setObjectsAutoDrop([...ids, 99999], false)).ok).toBe(false);
      expect((await c.getModelStructure()).objects.map(object => object.autoDrop)).toEqual([true, true]);
      expect((await c.setObjectsAutoDrop([ids[0], ids[0]], false)).ok).toBe(true);
      await c.setInstanceOffset(0, 0, 0, 0, 12);
      await c.setInstanceOffset(0, 1, 50, 0, 12);
      const result = await c.setObjectsAutoDrop([ids[0]], true);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(result.plateSession.instanceTransforms).toHaveLength(2);
      expect((await c.getModelStructure()).objects.map(object => object.autoDrop)).toEqual([true, true]);
      expect((await c.getModelMesh()).objects.filter(item => item.objectIdx === 0)
        .map(item => item.instanceTransform.offset[2])).toEqual([0, 0]);
    });

    it('renameObject renames an object by stable ID', async () => {
      const c = makeClient();
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const id = objects[0].id;
      expect((await c.renameObject(id, 'Renamed')).ok).toBe(true);
      const after = await c.getModelStructure();
      expect(after.objects[0]).toMatchObject({ id, name: 'Renamed' });
    });

    it('renameVolume renames a specific part by stable ID', async () => {
      const c = createClient(async () => createMockModule({ volumeCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const volume = objects[0].volumes[1];
      expect((await c.renameVolume(volume.id, 'Left wall')).ok).toBe(true);
      const after = await c.getModelStructure();
      expect(after.objects[0].volumes[1]).toMatchObject({ id: volume.id, name: 'Left wall' });
    });

    it('setVolumeType changes a non-last-model-part type', async () => {
      const c = createClient(async () => createMockModule({ volumeCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const volume = objects[0].volumes[0];
      expect((await c.setVolumeType(volume.id, 'negative_volume')).ok).toBe(true);
      const after = await c.getModelStructure();
      expect(after.objects[0].volumes[0]).toMatchObject({ id: volume.id, type: 'negative_volume' });
      // The other part is untouched.
      expect(after.objects[0].volumes[1].type).toBe('model_part');
    });

    it('setVolumeType rejects changing the last solid part', async () => {
      const c = createClient(async () => createMockModule());
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const volume = objects[0].volumes[0];
      const res = await c.setVolumeType(volume.id, 'negative_volume');
      expect(res.ok).toBeFalsy();
      expect(res.error).toContain('last solid part');
      const after = await c.getModelStructure();
      expect(after.objects[0].volumes[0].type).toBe('model_part');
    });

    it('setVolumeType rejects an unknown type string', async () => {
      const c = makeClient();
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const res = await c.setVolumeType(objects[0].volumes[0].id, 'not_a_type' as VolumeType);
      expect(res.ok).toBeFalsy();
      expect(res.error).toContain('invalid volume type');
    });

    it('setObjectPrintable toggles the object gate and every instance', async () => {
      const c = createClient(async () => createMockModule({ instanceCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      expect(objects[0].printable).toBe(true);
      expect((await c.setObjectPrintable(objects[0].id, false)).ok).toBe(true);
      const after = await c.getModelStructure();
      expect(after.objects[0].printable).toBe(false);
      expect(after.objects[0].instances.every((i) => i.printable === false)).toBe(true);
    });

    it('setInstancePrintable toggles a single instance only', async () => {
      const c = createClient(async () => createMockModule({ instanceCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const [first, second] = objects[0].instances;
      expect((await c.setInstancePrintable(second.id, false)).ok).toBe(true);
      const after = await c.getModelStructure();
      expect(after.objects[0].instances[0]).toMatchObject({ id: first.id, printable: true });
      expect(after.objects[0].instances[1]).toMatchObject({ id: second.id, printable: false });
    });

    it('reports not-found for unknown IDs and guards blank names', async () => {
      const c = makeClient();
      await c.addModel(new Uint8Array(4), 'stl');
      const missing = 99999;
      expect((await c.renameObject(missing, 'x')).error).toContain('object not found');
      expect((await c.renameVolume(missing, 'x')).error).toContain('volume not found');
      expect((await c.setInstancePrintable(missing, true)).error).toContain('instance not found');
      expect((await c.renameObject((await c.getModelStructure()).objects[0].id, '')).error).toContain('name is required');
    });

    it('invalidates the slice result after a non-destructive mutation', async () => {
      const c = makeClient();
      await c.addModel(new Uint8Array(4), 'stl');
      const slice = await c.slice({});
      expect((await c.getSliceResult(slice.receipt!)).ok).toBe(true);
      const { objects } = await c.getModelStructure();
      await c.renameObject(objects[0].id, 'Renamed');
      const after = await c.getSliceResult(slice.receipt!);
      expect(after.ok).toBeFalsy();
      expect(after.error).toContain('stale or unavailable');
    });
  });

  describe('Step 3 delete, clone, and reorder (stable ObjectID)', () => {
    it('deleteVolumes removes specific parts by ID and leaves the rest', async () => {
      const c = createClient(async () => createMockModule({ volumeCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const [v0, v1] = objects[0].volumes;
      const r = await c.deleteVolumes([v1.id]);
      expect(r).toMatchObject({ ok: true, deleted: 1, objects: 1 });
      const after = await c.getModelStructure();
      expect(after.objects[0].volumes).toHaveLength(1);
      expect(after.objects[0].volumes[0].id).toBe(v0.id);
    });

    it('deleteVolumes rejects removing the last solid part', async () => {
      const c = createClient(async () => createMockModule());
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const res = await c.deleteVolumes([objects[0].volumes[0].id]);
      expect(res.ok).toBeFalsy();
      expect(res.error).toContain('last solid part');
      expect((await c.getModelStructure()).objects[0].volumes).toHaveLength(1);
    });

    it('deleteVolumes rejects an unknown volume ID', async () => {
      const c = makeClient();
      await c.addModel(new Uint8Array(4), 'stl');
      const res = await c.deleteVolumes([999999]);
      expect(res.ok).toBeFalsy();
      expect(res.error).toContain('volume not found');
    });

    it('cloneObjects mints fresh stable IDs for the clones', async () => {
      const c = createClient(async () => createMockModule({ volumeCount: 2, instanceCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const before = await c.getModelStructure();
      const source = before.objects[0];
      const r = await c.cloneObjects([source.id]);
      if (!r.ok) throw new Error(r.error);
      expect(r.ok).toBe(true);
      expect(r.newObjectIds).toHaveLength(1);
      expect(r.objects).toBe(2);
      expect(r.newObjectIds[0]).not.toBe(source.id);
      const after = await c.getModelStructure();
      expect(after.objects).toHaveLength(2);
      const clone = after.objects[1];
      expect(clone.id).toBe(r.newObjectIds[0]);
      expect(clone.name).toBe(source.name);
      // Clone volumes/instances get fresh IDs too.
      expect(clone.volumes.map((v) => v.id)).not.toContain(source.volumes[0].id);
      expect(clone.instances.map((i) => i.id)).not.toContain(source.instances[0].id);
    });

    it('normalizes native plate-session receipts for structural mutations', async () => {
      const c = createClient(async () => createMockModule({ volumeCount: 2, instanceCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const before = await c.getPlateSessionSnapshot();
      if (!before.ok) throw new Error(before.error);
      const source = (await c.getModelStructure()).objects[0];
      const cloned = await c.cloneObjects([source.id]);
      if (!cloned.ok) throw new Error(cloned.error);
      expect(cloned).toMatchObject({ ok: true, plateSession: {
        affectedPlateIds: [before.currentPlateId],
        dirtyReasons: ['model-structure'],
      } });
      const afterClone = await c.getPlateSessionSnapshot();
      if (!afterClone.ok) throw new Error(afterClone.error);
      expect(afterClone.inputRevisions?.[before.currentPlateId]).toBeGreaterThan(
        before.inputRevisions?.[before.currentPlateId] ?? -1,
      );
      const reordered = await c.reorderVolumes(source.id, source.volumes[1].id, 0);
      expect(reordered).toMatchObject({ ok: true, plateSession: { dirtyReasons: ['model-structure'] } });
    });

    it('keeps native object and part overrides on cloned stable IDs', async () => {
      const c = createClient(async () => createMockModule({ volumeCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const source = (await c.getModelStructure()).objects[0];
      await c.setNativeScopedConfig({ scope: 'object', id: source.id }, 'wall_loops', '3');
      await c.setNativeScopedConfig({ scope: 'part', id: source.volumes[0].id }, 'enable_support', '1');
      const cloned = await c.cloneObjects([source.id]);
      if (!cloned.ok) throw new Error(cloned.error);
      const cloneId = cloned.newObjectIds[0];
      const snapshot = await c.getNativeScopedConfig();
      expect(snapshot).toMatchObject({ ok: true, nativeScopedConfig: { kind: 'full', snapshot: {
        objects: { [String(cloneId)]: { wall_loops: '3' } },
      } } });
      const after = await c.getModelStructure();
      const clonedPartId = after.objects.find((object) => object.id === cloneId)?.volumes[0]?.id;
      expect(clonedPartId).toBeDefined();
      expect(snapshot).toMatchObject({ nativeScopedConfig: { snapshot: {
        parts: { [String(clonedPartId)]: { enable_support: '1' } },
      } } });
    });

    it('mirrors native split-object config ownership on derived stable IDs', async () => {
      const c = createClient(async () => createMockModule({ splitParts: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const source = (await c.getModelStructure()).objects[0];
      await c.setNativeScopedConfig({ scope: 'object', id: source.id }, 'wall_loops', '3');
      await c.setNativeScopedConfig({ scope: 'part', id: source.volumes[0].id }, 'enable_support', '1');
      const split = await c.splitObjectToObjects(source.id, { disableAutoDrop: false, revision: (await c.getHistoryStatus()).revision });
      expect(split.ok).toBe(true);
      if (!split.ok) throw new Error(split.error);
      const snapshot = await c.getNativeScopedConfig();
      expect(snapshot).toMatchObject({ ok: true, nativeScopedConfig: { kind: 'full', snapshot: {
        objects: {
          [String(split.newObjectIds[0])]: { wall_loops: '3', enable_support: '1' },
          [String(split.newObjectIds[1])]: { wall_loops: '3', enable_support: '1' },
        },
        parts: {},
      } } });
    });

    it('keeps part config on separated volumes without copying object config', async () => {
      const c = createClient(async () => createMockModule({ instanceCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const source = (await c.getModelStructure()).objects[0];
      await c.setNativeScopedConfig({ scope: 'object', id: source.id }, 'wall_loops', '3');
      await c.setNativeScopedConfig({ scope: 'part', id: source.volumes[0].id }, 'enable_support', '1');
      const separated = await c.separateInstances(source.id, [source.instances[1].id]);
      expect(separated.ok).toBe(true);
      if (!separated.ok) throw new Error(separated.error);
      const structure = await c.getModelStructure();
      const separatedObject = structure.objects.find((object) => object.id === separated.newObjectIds[0]);
      expect(separatedObject).toBeDefined();
      const separatedPartId = separatedObject?.volumes[0]?.id;
      expect(separatedPartId).toBeDefined();
      const snapshot = await c.getNativeScopedConfig();
      expect(snapshot).toMatchObject({ ok: true, nativeScopedConfig: { kind: 'full', snapshot: {
        objects: { [String(source.id)]: { wall_loops: '3' } },
        parts: {
          [String(source.volumes[0].id)]: { enable_support: '1' },
          [String(separatedPartId)]: { enable_support: '1' },
        },
      } } });
      expect(snapshot).not.toMatchObject({ nativeScopedConfig: { snapshot: {
        objects: { [String(separated.newObjectIds[0])]: expect.anything() },
      } } });
    });

    it('reorderObjects moves an object to a destination index', async () => {
      const c = makeClient();
      await c.addModel(new Uint8Array(4), 'stl');
      await c.addModel(new Uint8Array(4), 'stl');
      await c.addModel(new Uint8Array(4), 'stl');
      const before = await c.getModelStructure();
      const [a, b, d] = before.objects;
      const r = await c.reorderObjects(d.id, a.index);
      if (!r.ok) throw new Error(r.error);
      expect(r.ok).toBe(true);
      expect(r.objects.map((o) => o.index)).toEqual([0, 1, 2]);
      expect(r.objects.map((o) => o.id)).toEqual([d.id, a.id, b.id]);
    });

    it('reorderObjects appends an object when toIndex == object count', async () => {
      const c = makeClient();
      await c.addModel(new Uint8Array(4), 'stl');
      await c.addModel(new Uint8Array(4), 'stl');
      await c.addModel(new Uint8Array(4), 'stl');
      const before = await c.getModelStructure();
      const [a, b, d] = before.objects;
      const r = await c.reorderObjects(a.id, before.objects.length);
      if (!r.ok) throw new Error(r.error);
      expect(r.ok).toBe(true);
      expect(r.objects.map((o) => o.id)).toEqual([b.id, d.id, a.id]);
    });

    it('reorderVolumes moves a part to a destination index within its object', async () => {
      const c = createClient(async () => createMockModule({ volumeCount: 3 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const [v0, v1, v2] = objects[0].volumes;
      const r = await c.reorderVolumes(objects[0].id, v2.id, v0.index);
      if (!r.ok) throw new Error(r.error);
      expect(r.ok).toBe(true);
      expect(r.objects[0].volumes.map((v) => v.id)).toEqual([v2.id, v0.id, v1.id]);
    });

    it('reorderVolumes appends a part when toIndex == volume count', async () => {
      const c = createClient(async () => createMockModule({ volumeCount: 3 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const [v0, v1, v2] = objects[0].volumes;
      const r = await c.reorderVolumes(objects[0].id, v0.id, objects[0].volumes.length);
      if (!r.ok) throw new Error(r.error);
      expect(r.ok).toBe(true);
      expect(r.objects[0].volumes.map((v) => v.id)).toEqual([v1.id, v2.id, v0.id]);
    });

    it('reorder rejects unknown object/volume IDs', async () => {
      const c = makeClient();
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      expect((await c.reorderObjects(999999, 0)).error).toContain('object not found');
      expect((await c.reorderVolumes(objects[0].id, 999999, 0)).error).toContain('volume not found');
    });

    it('deleteObjects invalidates the slice result', async () => {
      const c = makeClient();
      await c.addModel(new Uint8Array(4), 'stl');
      await c.addModel(new Uint8Array(4), 'stl');
      const slice = await c.slice({});
      expect((await c.getSliceResult(slice.receipt!)).ok).toBe(true);
      const { objects } = await c.getModelStructure();
      await c.deleteObjects([objects[0].id]);
      const after = await c.getSliceResult(slice.receipt!);
      expect(after.ok).toBeFalsy();
      expect(after.error).toContain('stale or unavailable');
    });
  });

  describe('Step 4a split volume to parts (stable ObjectID)', () => {
    it('splits a splittable volume into fresh-ID parts and clears the old ID', async () => {
      const c = createClient(async () => createMockModule({ splitParts: 3 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const originalId = objects[0].volumes[0].id;
      const r = await c.splitVolumeToParts(originalId);
      expect(r.ok).toBe(true);
      expect(r.parts).toBe(3);
      expect(r.newVolumeIds).toHaveLength(3);
      // The original volume ID is now stale (re-IDed by the split).
      const after = await c.getModelStructure();
      expect(after.objects[0].volumes).toHaveLength(3);
      expect(after.objects[0].volumes.map((v) => v.id)).toEqual(r.newVolumeIds);
      expect(after.objects[0].volumes.map((v) => v.id)).not.toContain(originalId);
      // The returned structure matches the re-read.
      expect(r.objects?.[0].volumes.map((v) => v.id)).toEqual(after.objects[0].volumes.map((v) => v.id));
    });

    it('rejects a non-splittable volume', async () => {
      const c = createClient(async () => createMockModule({ volumeCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      // In the mock only volume index 0 is splittable.
      const volume = objects[0].volumes[1];
      const res = await c.splitVolumeToParts(volume.id);
      expect(res.ok).toBeFalsy();
      expect(res.error).toContain('not splittable');
    });

    it('rejects an unknown volume ID', async () => {
      const c = makeClient();
      await c.addModel(new Uint8Array(4), 'stl');
      const res = await c.splitVolumeToParts(999999);
      expect(res.ok).toBeFalsy();
      expect(res.error).toContain('volume not found');
    });

    it('invalidates the slice result after a split', async () => {
      const c = createClient(async () => createMockModule());
      await c.addModel(new Uint8Array(4), 'stl');
      const slice = await c.slice({});
      expect((await c.getSliceResult(slice.receipt!)).ok).toBe(true);
      const { objects } = await c.getModelStructure();
      await c.splitVolumeToParts(objects[0].volumes[0].id);
      const after = await c.getSliceResult(slice.receipt!);
      expect(after.ok).toBeFalsy();
      expect(after.error).toContain('stale or unavailable');
    });
  });

  describe('Step 4b split object to objects (stable ObjectID)', () => {
    it.each([
      { ok: true, autoDrop: true, floating: true },
      { ok: true, autoDrop: true, floating: 'yes', revision: 1 },
      { ok: true, autoDrop: true, floating: true, revision: -1 },
    ])('rejects malformed split previews', async (payload) => {
      const module = createMockModule();
      const ccall = module.ccall.bind(module);
      module.ccall = (name, ret, types, args) => {
        if (name !== 'orc_preview_split_object') return ccall(name, ret, types, args);
        const bytes = new TextEncoder().encode(`${JSON.stringify(payload)}\0`);
        const pointer = module._malloc(bytes.length);
        module.HEAPU8.set(bytes, pointer);
        return pointer;
      };
      await expect(createClient(async () => module).previewSplitObject(1))
        .resolves.toEqual({ ok: false, error: 'invalid split preview' });
    });

    it('mints fresh object IDs for the split objects', async () => {
      const c = createClient(async () => createMockModule({ splitParts: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const originalId = objects[0].id;
      const r = await c.splitObjectToObjects(originalId, { disableAutoDrop: false, revision: (await c.getHistoryStatus()).revision });
      expect(r.ok).toBe(true);
      expect(r.newObjectIds).toHaveLength(2);
      expect(r.objects).toBe(2);
      const after = await c.getModelStructure();
      expect(after.objects.map((o) => o.id)).toEqual(r.newObjectIds);
      expect(after.objects.map((o) => o.id)).not.toContain(originalId);
    });

    it('rejects an unknown object ID', async () => {
      const c = makeClient();
      await c.addModel(new Uint8Array(4), 'stl');
      const res = await c.splitObjectToObjects(999999, { disableAutoDrop: false, revision: (await c.getHistoryStatus()).revision });
      expect(res.ok).toBeFalsy();
      expect(res.error).toContain('object not found');
    });

    it('invalidates the slice result after a split', async () => {
      const c = createClient(async () => createMockModule({ splitParts: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const slice = await c.slice({});
      expect((await c.getSliceResult(slice.receipt!)).ok).toBe(true);
      const { objects } = await c.getModelStructure();
      await c.splitObjectToObjects(objects[0].id, { disableAutoDrop: false, revision: (await c.getHistoryStatus()).revision });
      const after = await c.getSliceResult(slice.receipt!);
      expect(after.ok).toBeFalsy();
      expect(after.error).toContain('stale or unavailable');
    });
  });

  describe('Step 4c merge objects to multipart (stable ObjectID)', () => {
    it('assembles objects into one multipart object and removes the sources', async () => {
      const c = createClient(async () => createMockModule({ volumeCount: 2, instanceCount: 1 }));
      await c.addModel(new Uint8Array(4), 'stl');
      await c.addModel(new Uint8Array(4), 'stl');
      const before = await c.getModelStructure();
      const [a, b] = before.objects;
      const r = await c.mergeObjectsToMultipart([a, b].map(o => ({ objectId: o.id, instanceIds: o.instances.map(i => i.id) })), 'Assembly');
      expect(r.ok).toBe(true);
      expect(r.objectId).toBeGreaterThan(0);
      expect(r.objects).toBe(1);
      const after = await c.getModelStructure();
      expect(after.objects).toHaveLength(1);
      expect(after.objects[0].id).toBe(r.objectId);
      expect(after.objects[0].name).toBe('Assembly');
      // One object per source source volume: 2 + 2.
      expect(after.objects[0].volumes).toHaveLength(4);
      expect(after.objects.map((o) => o.id)).not.toContain(a.id);
      expect(after.objects.map((o) => o.id)).not.toContain(b.id);
    });

    it('includes every instance and retains Orca object settings and printable precedence', async () => {
      const c = createClient(async () => createMockModule({ instanceCount: 3 }));
      await c.addModel(new Uint8Array(4), 'stl');
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects: [a, b] } = await c.getModelStructure();
      await c.setNativeScopedConfig({ scope: 'object', id: String(a.id) }, 'layer_height', '0.12');
      await c.setNativeScopedConfig({ scope: 'object', id: String(b.id) }, 'layer_height', '0.2');
      await c.setInstancePrintable(a.instances[2].id, false);
      const result = await c.mergeObjectsToMultipart([b, a].map(o => ({ objectId: o.id, instanceIds: o.instances.map(i => i.id) })), 'Instances');
      expect(result.ok).toBe(true);
      const { objects: [assembly] } = await c.getModelStructure();
      expect(assembly.volumes).toHaveLength(6);
      expect(new Set(assembly.volumes.map(v => v.id)).size).toBe(6);
      expect(assembly.instances).toHaveLength(1);
      expect(assembly.printable).toBe(false);
      expect(assembly.instances[0].printable).toBe(false);
      expect(await c.getNativeScopedConfig()).toMatchObject({ nativeScopedConfig: { snapshot: {
        objects: { [assembly.id]: { layer_height: '0.12' } },
      } } });
    });

    it('consumes selected instances only and leaves unselected identities and flags intact', async () => {
      const c = createClient(async () => createMockModule({ instanceCount: 3 }));
      await c.addModel(new Uint8Array(4), 'stl'); await c.addModel(new Uint8Array(4), 'stl');
      const { objects: [a, b] } = await c.getModelStructure();
      await c.setInstancePrintable(a.instances[0].id, false);
      const result = await c.mergeObjectsToMultipart([
        { objectId: a.id, instanceIds: [a.instances[1].id] },
        { objectId: b.id, instanceIds: [b.instances[2].id] },
      ], 'Selected');
      expect(result.ok).toBe(true);
      const { objects } = await c.getModelStructure();
      expect(objects.find(o => o.id === a.id)?.instances).toEqual([
        { ...a.instances[0], printable: false }, { ...a.instances[2], index: 1 },
      ]);
      expect(objects.find(o => o.id === b.id)?.instances).toHaveLength(2);
      const assembly = objects.find(o => o.name === 'Selected')!;
      expect(assembly.volumes).toHaveLength(2); expect(assembly.printable).toBe(true);
      const partIds = objects.flatMap(o => o.volumes.map(v => v.id));
      expect(new Set(partIds).size).toBe(partIds.length);
    });

    it('rejects stale and duplicate instance targets before any mutation', async () => {
      const c = createClient(async () => createMockModule({ instanceCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const before = await c.getModelStructure(); const a = before.objects[0];
      for (const targets of [
        [{ objectId: a.id, instanceIds: [] }],
        [{ objectId: a.id, instanceIds: [a.instances[0].id, a.instances[0].id] }],
        [{ objectId: a.id, instanceIds: [a.instances[0].id, 999999] }],
        [{ objectId: a.id, instanceIds: [a.instances[0].id] }, { objectId: a.id, instanceIds: [a.instances[1].id] }],
      ]) {
        expect((await c.mergeObjectsToMultipart(targets, 'Invalid')).ok).toBe(false);
        expect(await c.getModelStructure()).toEqual(before);
      }
    });

    it('rejects an unknown object ID', async () => {
      const c = makeClient();
      await c.addModel(new Uint8Array(4), 'stl');
      const res = await c.mergeObjectsToMultipart([{ objectId: 999999, instanceIds: [1] }], 'X');
      expect(res.ok).toBeFalsy();
      expect(res.error).toContain('object not found');
    });

    it('invalidates the slice result after assembly', async () => {
      const c = makeClient();
      await c.addModel(new Uint8Array(4), 'stl');
      await c.addModel(new Uint8Array(4), 'stl');
      const slice = await c.slice({});
      expect((await c.getSliceResult(slice.receipt!)).ok).toBe(true);
      const { objects } = await c.getModelStructure();
      await c.mergeObjectsToMultipart(objects.map(o => ({ objectId: o.id, instanceIds: o.instances.map(i => i.id) })), 'Asm');
      const after = await c.getSliceResult(slice.receipt!);
      expect(after.ok).toBeFalsy();
      expect(after.error).toContain('stale or unavailable');
    });
  });

  describe('Step 4d separate instances into objects (stable ObjectID)', () => {
    it('creates one object per selected instance and drops them from the source', async () => {
      const c = createClient(async () => createMockModule({ instanceCount: 3 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const source = objects[0];
      const [i0, i1, i2] = source.instances;
      const r = await c.separateInstances(source.id, [i1.id, i2.id]);
      if (!r.ok) throw new Error(r.error);
      expect(r.ok).toBe(true);
      expect(r.newObjectIds).toHaveLength(2);
      expect(r.objects).toBe(3); // source (1 instance left) + 2 new
      const after = await c.getModelStructure();
      expect(after.objects.map((o) => o.id)).toEqual(
        expect.arrayContaining([source.id, ...r.newObjectIds]),
      );
      // The source kept only instance 0.
      const kept = after.objects.find((o) => o.id === source.id);
      expect(kept?.instances.map((i) => i.id)).toEqual([i0.id]);
      // Each new object has exactly one instance.
      for (const id of r.newObjectIds) {
        const o = after.objects.find((x) => x.id === id);
        expect(o?.instances).toHaveLength(1);
      }
    });

    it('rejects an unknown instance ID', async () => {
      const c = createClient(async () => createMockModule({ instanceCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const res = await c.separateInstances(objects[0].id, [999999]);
      expect(res.ok).toBeFalsy();
      expect(res.error).toContain('instance not found');
    });

    it('rejects an empty instance list', async () => {
      const c = makeClient();
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const res = await c.separateInstances(objects[0].id, []);
      expect(res.ok).toBeFalsy();
      expect(res.error).toContain('no instance ids');
    });
  });

  describe('add / remove instance (stable ObjectID)', () => {
    it('addInstance mints a new instance and grows the instance count', async () => {
      const c = createClient(async () => createMockModule({ instanceCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const beforeIds = objects[0].instances.map((i) => i.id);
      const r = await c.addInstance(objects[0].id);
      expect(r.ok).toBe(true);
      expect(r.instanceId).toBeGreaterThan(0);
      const after = await c.getModelStructure();
      expect(after.objects[0].instanceCount).toBe(3);
      expect(after.objects[0].instances.map((i) => i.id)).toEqual([...beforeIds, r.instanceId]);
    });

    it('places the copy diagonally by 5% of the bed size with the last instance orientation and scale', async () => {
      const c = createClient(async () => createMockModule({ instanceCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const [, last] = (await c.getModelMesh()).objects;
      const transform: ModelTransform = {
        offset: [50, 10, 5], rotation: [0, 0, Math.PI / 2], scale: [2, 1, 1], mirror: [1, 1, 1],
        matrix: [0, 2, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 50, 10, 5, 1],
      };
      expect((await c.setModelTransform(0, 0, 1, transform, last.volumeTransform)).ok).toBe(true);
      const added = await c.addInstance(last.objectId);
      const mesh = await c.getModelMesh();
      const copy = mesh.objects.find(item => item.instanceId === added.instanceId)!.instanceTransform;
      // The selected fixture printer has a 220 mm bed.
      expect(copy).toEqual({ ...transform, offset: [61, 21, 5],
        matrix: [...transform.matrix!.slice(0, 12), 61, 21, 5, 1] });
      expect(mesh.objects[1].instanceTransform).toEqual(transform);
    });

    it('removeInstance removes a specific instance', async () => {
      const c = createClient(async () => createMockModule({ instanceCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const [first, second] = objects[0].instances;
      expect((await c.removeInstance(objects[0].id, second.id)).ok).toBe(true);
      const after = await c.getModelStructure();
      expect(after.objects[0].instanceCount).toBe(1);
      expect(after.objects[0].instances.map((i) => i.id)).toEqual([first.id]);
    });

    it('removeInstance rejects removing the last instance', async () => {
      const c = createClient(async () => createMockModule({ instanceCount: 1 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const res = await c.removeInstance(objects[0].id, objects[0].instances[0].id);
      expect(res.ok).toBeFalsy();
      expect(res.error).toContain('last instance');
    });

    it('removeInstance rejects an unknown instance ID', async () => {
      const c = createClient(async () => createMockModule({ instanceCount: 2 }));
      await c.addModel(new Uint8Array(4), 'stl');
      const { objects } = await c.getModelStructure();
      const res = await c.removeInstance(objects[0].id, 999999);
      expect(res.ok).toBeFalsy();
      expect(res.error).toContain('instance not found');
    });
  });

  it('slice fires progress and returns unrecognized_keys', async () => {
    const c = makeClient();
    await c.addModel(new Uint8Array(4), 'stl');
    const events: number[] = [];
    const r = await c.slice({ layer_height: '0.2' }, (pct) => events.push(pct));
    expect(r.ok).toBe(true);
    expect(r.unrecognized_keys).toEqual([]);
    expect(events).toContain(0);
    expect(events).toContain(100);
  });

  it.each([undefined, null, [], 'invalid'])('rejects a successful slice with invalid summary %j', async (summary) => {
    const module = createMockModule();
    const originalCall = module.ccall.bind(module);
    vi.spyOn(module, 'ccall').mockImplementation((...args) => args[0] === 'orc_slice'
      ? writeBytes(module, new TextEncoder().encode(JSON.stringify({ ok: true, unrecognized_keys: [], summary }) + '\0')) : originalCall(...args));
    const client = createClient(async () => module);
    await expect(client.slice({})).rejects.toThrow('slice bridge returned an invalid result summary');
  });

  it('accepts an empty successful summary and an error without summary', async () => {
    const module = createMockModule();
    const originalCall = module.ccall.bind(module);
    const calls = vi.spyOn(module, 'ccall').mockImplementation((...args) => args[0] === 'orc_slice'
      ? writeBytes(module, new TextEncoder().encode(JSON.stringify({ ok: true, unrecognized_keys: [], summary: {} }) + '\0')) : originalCall(...args));
    const client = createClient(async () => module);
    await expect(client.slice({})).resolves.toMatchObject({ ok: true, summary: {} });
    calls.mockImplementation((...args) => args[0] === 'orc_slice'
      ? writeBytes(module, new TextEncoder().encode(JSON.stringify({ error: 'slice failed' }) + '\0')) : originalCall(...args));
    await expect(client.slice({})).resolves.toMatchObject({ ok: false, error: 'slice failed' });
  });

  it('returns finite plate totals at completion without fetching a toolpath projection', async () => {
    const module = createMockModule({ sliceFixture: { layers: 1, toolpathVertices: 4, features: [], analysis: { summary: {
      estimatedTimeSeconds: 1932, filamentLengthMeters: 2.79, filamentWeightGrams: 8.32, filamentCost: -1,
    } } } });
    const calls = vi.spyOn(module, 'ccall');
    const client = createClient(async () => module);
    await client.addModel(new Uint8Array(4), 'stl');
    const result = await client.slice({});
    expect(result.summary).toEqual({ estimatedTimeSeconds: 1932, filamentLengthMeters: 2.79, filamentWeightGrams: 8.32 });
    expect(calls.mock.calls.some(call => call[0] === 'orc_get_slice_result')).toBe(false);
  });

  it('binds local slice and export to explicit plate identity independently of navigation', async () => {
    const c = makeClient();
    await c.addModel(new Uint8Array(4), 'stl');
    const session = await c.getPlateSessionSnapshot();
    if (!session.ok) throw new Error(session.error);
    const target = { plateId: session.currentPlateId, inputRevision: session.inputRevisions?.[session.currentPlateId] ?? 0 };
    const sliced = await c.slicePlate(target, {});
    expect(sliced.ok).toBe(true);
    await expect(c.exportGcodePlate({ receipt: sliced.receipt!, filenameBase: '' })).resolves.toMatchObject({ ok: true });
    const changed = await c.addPlate();
    if (!changed.ok) throw new Error(changed.error);
    await expect(c.exportGcodePlate({ receipt: sliced.receipt!, filenameBase: '' })).resolves.toMatchObject({ ok: true });
    await expect(c.slicePlate(target, {})).resolves.toMatchObject({ ok: true });
    const after = await c.getPlateSessionSnapshot();
    if (!after.ok) throw new Error(after.error);
    expect(after.currentPlateId).toBe(changed.currentPlateId);
  });

  it('rejects stale current-plate targets before slicing', async () => {
    const c = makeClient();
    await c.addModel(new Uint8Array(4), 'stl');
    const session = await c.getPlateSessionSnapshot();
    if (!session.ok) throw new Error(session.error);
    const target = { plateId: session.currentPlateId, inputRevision: session.inputRevisions?.[session.currentPlateId] ?? 0 };
    const changed = await c.addModel(new Uint8Array(4), 'stl');
    if (!changed.ok) throw new Error(changed.error);
    await expect(c.slicePlate(target, {})).resolves.toMatchObject({ error: 'plate operation target is stale' });
  });

  it('reorders by stable plate identity and advances only origin-changing stamps', async () => {
    const c = makeClient();
    await c.addPlate();
    await c.addPlate();
    const before = await c.getPlateSessionSnapshot();
    if (!before.ok) throw new Error(before.error);
    const [plateA, plateB, plateC] = before.plates.map((plate) => plate.plateId);
    const reordered = await c.reorderPlates([plateC, plateB, plateA]);
    if (!reordered.ok) throw new Error(reordered.error);
    expect(reordered.plates.map((plate) => plate.plateId)).toEqual([plateC, plateB, plateA]);
    expect(reordered.inputRevisions?.[plateA]).toBeGreaterThan(before.inputRevisions?.[plateA] ?? 0);
    expect(reordered.inputRevisions?.[plateC]).toBeGreaterThan(before.inputRevisions?.[plateC] ?? 0);
    expect(reordered.inputRevisions?.[plateB]).toBe(before.inputRevisions?.[plateB]);
  });

  it('threaded client registers the generic notifier while pthread progress retains shared wake', async () => {
    const module = createMockModule({ threaded: true });
    const c = createClient(async () => module);
    await c.init(MOCK_PROFILE_ACTIVATION);
    await c.addModel(new Uint8Array(4), 'stl');
    await c.slice({});
    const words = new Int32Array(module.HEAPU8.buffer, 128, 4);
    expect(Atomics.load(words, 0)).toBeGreaterThan(0);
    expect(Atomics.load(words, 0) % 2).toBe(0);
    expect(Atomics.load(words, 1)).toBeGreaterThan(0);
    expect(module._functionRegistrations).toBe(1);
  });

  it('allocates non-reused monotonically increasing slice task ids', async () => {
    const c = makeClient();
    await c.addModel(new Uint8Array(4), 'stl');
    const first = await c.slice({ layer_height: '0.2' });
    const second = await c.slice({ layer_height: '0.3' });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(BigInt(second.receipt!.sliceTaskId)).toBeGreaterThan(BigInt(first.receipt!.sliceTaskId));
  });

  it('discards late progress from an earlier threaded slice task', async () => {
    const module = createMockModule({ threaded: true });
    const texts: string[] = [];
    const c = createClient(async () => module, (_percent, text) => texts.push(text));
    await c.init(MOCK_PROFILE_ACTIVATION);
    await c.addModel(new Uint8Array(4), 'stl');
    const first = await c.slice({ layer_height: '0.2' });
    texts.length = 0;
    module._publishTaskMessage(first.receipt!.sliceTaskId, {
      type: 'progress', kind: 'slice', plate_id: first.receipt!.plateId,
      entry_incarnation: '1', percent: 99, text: 'late old progress',
    });
    const second = await c.slice({ layer_height: '0.3' });
    expect(second.ok).toBe(true);
    expect(texts).not.toContain('late old progress');
    expect(texts).toContain('slice 100%');
  });

  it('reports only admitted pending slice tasks and clears them after terminal delivery', async () => {
    const module = createMockModule({ threaded: true });
    const originalCall = module.ccall.bind(module);
    let holdMailbox = true;
    module.ccall = ((name, ret, argTypes, args) => {
      if (name === 'orc_history_restore_diagnostics' || (name === 'orc_drain_async_task_mailbox' && holdMailbox)) {
        const bytes = new TextEncoder().encode(name === 'orc_history_restore_diagnostics' ? '{}' : '{"messages":[]}');
        const pointer = Number(module._malloc(bytes.length + 1));
        module.HEAPU8.set(bytes, pointer);
        module.HEAPU8[pointer + bytes.length] = 0;
        return pointer;
      }
      return originalCall(name, ret, argTypes, args);
    }) as typeof module.ccall;
    const c = createClient(async () => module);
    await c.init(MOCK_PROFILE_ACTIVATION);
    await c.addModel(new Uint8Array(4), 'stl');
    expect(await c.getNativeHistoryDiagnostics!()).toMatchObject({ pendingSliceTaskCount: 0 });
    const slicing = c.slice({});
    await expect.poll(async () => (await c.getNativeHistoryDiagnostics!()).pendingSliceTaskCount).toBe(1);
    holdMailbox = false;
    expect((await slicing).ok).toBe(true);
    expect(await c.getNativeHistoryDiagnostics!()).toMatchObject({ pendingSliceTaskCount: 0 });
  });

  it('beforeInit runs once across repeated init calls (StrictMode double-mount)', async () => {
    // App.tsx boots from a StrictMode effect in dev, so init() is sent twice.
    // Profile installation must not re-fetch/re-mount on the second call.
    let installRuns = 0;
    const c = createClient(async () => createMockModule(), undefined, async () => { installRuns += 1; });
    await c.init(MOCK_PROFILE_ACTIVATION);
    await c.init(MOCK_PROFILE_ACTIVATION);
    expect(installRuns).toBe(1);
  });
  it('passes explicit activation into the one in-flight init installation', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const seen: unknown[] = [];
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const c = createClient(async () => createMockModule(), undefined, async (_module, activation) => { seen.push(activation); entered(); await pending; });
    const first = c.init(MOCK_PROFILE_ACTIVATION), second = c.init(MOCK_PROFILE_ACTIVATION);
    await started;
    expect(seen).toEqual([MOCK_PROFILE_ACTIVATION]); release();
    await Promise.all([first, second]); expect(seen).toHaveLength(1);
  });

  it('beforeInit retries a rejected install on the next init', async () => {
    let installRuns = 0;
    const c = createClient(async () => createMockModule(), undefined, async () => {
      installRuns += 1;
      if (installRuns === 1) throw new Error('first install failed');
    });
    await expect(c.init(MOCK_PROFILE_ACTIVATION)).rejects.toThrow('first install failed');
    await expect(c.init(MOCK_PROFILE_ACTIVATION)).resolves.toMatchObject({ ok: true });
    expect(installRuns).toBe(2);
  });

  it('getSliceResult extracts toolpath buffers with layer ranges', async () => {
    const c = makeClient();
    await c.addModel(new Uint8Array(4), 'stl');
    const slice = await c.slice({}, () => {});
    const r = await c.getSliceResult(slice.receipt!);
    expect(r.layers).toBe(40);
    expect(r.toolpath.segmentCount).toBe(2400);
    expect(r.toolpath.ends.byteLength).toBe(2400 * 3 * 4);
    expect(r.toolpath.features.length).toBeGreaterThanOrEqual(2);
  });

  it('rejects a projection payload whose slice task receipt was superseded', async () => {
    const c = makeClient();
    await c.addModel(new Uint8Array(4), 'stl');
    const slice = await c.slice({});
    const stale = await c.getSliceResult({ ...slice.receipt!, sliceTaskId: '999' });
    expect(stale).toMatchObject({ ok: false, status: 'stale' });
    expect(stale.receipt).toEqual(slice.receipt);
  });

  it('decodes continuous v2 segments, indexes, palettes and metadata', async () => {
    const c = createClient(async () => createMockModule({
      sliceFixture: {
        layers: 2, toolpathVertices: 4,
        features: [{ id: 0, role: 0, name: 'Perimeter', color: [255, 0, 0] }, { id: 1, role: 1, name: 'Infill', color: [0, 0, 255] }],
        extruderPalette: [
          { id: 0, name: 'Red PLA', color: [255, 0, 0], tool: 0 },
          { id: 1, name: 'Blue PETG', color: [0, 0, 255], tool: 1 },
        ],
        resultId: 42,
        optionalMetrics: { feedrate: [10, 20, 30, 40], volumetric_flow: [1, 2, 3, 4] },
        analysis: {
          summary: { estimatedTimeSeconds: 12.5, filamentLengthMeters: 1.25, filamentWeightGrams: 3.5, filamentCost: 0.07 },
          moveStatistics: [], featureStatistics: [{ featureId: 0, timeSeconds: 8, filamentLengthMeters: 0.75 }, { featureId: 1, timeSeconds: 4.5, filamentWeightGrams: 1.2 }],
        },
      },
    }));
    await c.addModel(new Uint8Array(4), 'stl');
    const slice = await c.slice({});
    const r = await c.getSliceResult(slice.receipt!);
    const t = r.toolpath;
    expect(t.segmentCount).toBe(4);
    expect(t.starts.length).toBe(12);
    expect(t.ends.length).toBe(12);
    for (let i = 1; i < t.segmentCount; i++)
      expect(Array.from(t.starts.slice(i * 3, i * 3 + 3))).toEqual(Array.from(t.ends.slice((i - 1) * 3, i * 3)));
    expect(t.layerIds.length).toBe(4);
    expect(t.moveOrders).toEqual(new Uint32Array([0, 1, 0, 1]));
    expect(t.gcodeIds).toEqual(new Uint32Array([1, 2, 3, 4]));
    expect(t.widths[1]).toBeCloseTo(0.45);
    expect(t.metrics.feedrate).toEqual(new Float32Array([10, 20, 30, 40]));
    expect(t.metrics.actualFeedrate).toBeUndefined();
    expect(r.metadata.resultId).toBe(42);
    expect(r.metadata.sourceText).toEqual({ available: true });
    expect(r.metadata.layerRanges).toHaveLength(2);
    expect(r.metadata.extruderPalette?.[0].tool).toBe(0);
    expect(r.metadata.extruderPalette).toEqual([
      { id: 0, name: 'Red PLA', color: [255, 0, 0], tool: 0 },
      { id: 1, name: 'Blue PETG', color: [0, 0, 255], tool: 1 },
    ]);
    expect(r.metadata.analysis?.summary).toEqual({
      estimatedTimeSeconds: 12.5, filamentLengthMeters: 1.25, filamentWeightGrams: 3.5, filamentCost: 0.07,
    });
    expect(r.metadata.analysis?.featureStatistics).toEqual([
      { featureId: 0, timeSeconds: 8, filamentLengthMeters: 0.75 },
      { featureId: 1, timeSeconds: 4.5, filamentWeightGrams: 1.2 },
    ]);
    expect(r.metadata.analysis?.metricRanges).toEqual({
      feedrate: { min: 10, max: 40 }, volumetricFlow: { min: 1, max: 4 },
    });
  });

  it('preserves every Orca extrusion-role label and color in the client palette', async () => {
    const orcaPalette: MockFeature[] = [
      { id: 0, role: 0, name: 'Undefined', color: [230, 179, 179] },
      { id: 1, role: 1, name: 'Inner wall', color: [255, 230, 77] },
      { id: 2, role: 2, name: 'Outer wall', color: [255, 125, 56] },
      { id: 3, role: 3, name: 'Overhang wall', color: [31, 31, 255] },
      { id: 4, role: 4, name: 'Sparse infill', color: [176, 48, 41] },
      { id: 5, role: 5, name: 'Internal solid infill', color: [150, 84, 204] },
      { id: 6, role: 6, name: 'Top surface', color: [240, 64, 64] },
      { id: 7, role: 7, name: 'Bottom surface', color: [102, 92, 199] },
      { id: 8, role: 8, name: 'Ironing', color: [255, 140, 105] },
      { id: 9, role: 9, name: 'Bridge', color: [77, 128, 186] },
      { id: 10, role: 10, name: 'Internal Bridge', color: [77, 128, 186] },
      { id: 11, role: 11, name: 'Gap infill', color: [255, 255, 255] },
      { id: 12, role: 12, name: 'Skirt', color: [0, 135, 110] },
      { id: 13, role: 13, name: 'Brim', color: [0, 59, 110] },
      { id: 14, role: 14, name: 'Support', color: [0, 255, 0] },
      { id: 15, role: 15, name: 'Support interface', color: [0, 128, 0] },
      { id: 16, role: 16, name: 'Support transition', color: [0, 64, 0] },
      { id: 17, role: 17, name: 'Prime tower', color: [179, 227, 171] },
      { id: 18, role: 18, name: 'Custom', color: [94, 209, 148] },
      { id: 19, role: 19, name: 'Multiple', color: [128, 128, 128] },
    ];
    const c = createClient(async () => createMockModule({
      sliceFixture: { layers: 1, toolpathVertices: 2, features: orcaPalette },
    }));
    await c.addModel(new Uint8Array(4), 'stl');
    const slice = await c.slice({});
    const r = await c.getSliceResult(slice.receipt!);
    expect(r.metadata.featurePalette).toEqual(orcaPalette);
    expect(r.toolpath.palette).toEqual(orcaPalette);
  });

  it('omits unavailable optional metrics while preserving required arrays', async () => {
    const c = createClient(async () => createMockModule({
      sliceFixture: { layers: 1, toolpathVertices: 2, features: [{ id: 0, role: 0, name: 'Travel', color: [1, 2, 3] }] },
    }));
    await c.addModel(new Uint8Array(4), 'stl');
    const slice = await c.slice({});
    const r = await c.getSliceResult(slice.receipt!);
    expect(r.toolpath.segmentCount).toBe(2);
    expect(r.toolpath.metrics).toEqual({});
    expect(r.metadata.sourceLineMapping?.available).toBe(true);
  });

  it('exports the addressed completed generation from MEMFS', async () => {
    const c = makeClient();
    await c.addModel(new Uint8Array(4), 'stl');
    const sliced = await c.slice({});
    const first = await c.exportGcodePlate({ receipt: sliced.receipt!, filenameBase: '' });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(first.error);
    expect(first.fileName).toBe('output.gcode');
    expect(first).not.toHaveProperty('path');
    expect(new TextDecoder().decode(first.bytes.slice(0, 6))).toBe('; mock');
    first.bytes.fill(0);
    const second = await c.exportGcodePlate({ receipt: sliced.receipt!, filenameBase: 'ActualProject' });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error(second.error);
    expect(second.fileName).toBe('ActualProject.gcode');
    expect(new TextDecoder().decode(second.bytes.slice(0, 6))).toBe('; mock');
  });

  it.each([
    { ok: true, file_name: 'name.gcode' },
    { ok: true, path: '', file_name: 'name.gcode' },
    { ok: true, path: '/tmp/source.gcode' },
    { ok: true, path: '/tmp/source.gcode', file_name: '' },
  ])('rejects incomplete export responses without reading an arbitrary source: %j', async (payload) => {
    const module = createMockModule();
    const c = createClient(async () => module);
    await c.addModel(new Uint8Array(4), 'stl');
    const sliced = await c.slice({});
    const original = module.ccall;
    module.ccall = (name, ret, types, args) => {
      if (name !== 'orc_export_gcode_plate') return original(name, ret, types, args);
      const bytes = new TextEncoder().encode(JSON.stringify(payload) + '\0');
      const ptr = module._malloc(bytes.length); module.HEAPU8.set(bytes, ptr);
      return ptr;
    };
    const readFile = vi.spyOn(module.FS, 'readFile');
    await expect(c.exportGcodePlate({ receipt: sliced.receipt!, filenameBase: '' })).resolves.toEqual({ ok: false, status: 'failed', error: 'invalid G-code export response' });
    expect(readFile).not.toHaveBeenCalled();
  });

  describe.each(['project', 'geometry-only', 'import'] as const)('strict load bed diagnostics (%s)', (route) => {
    const load = (client: ReturnType<typeof makeClient>) => route === 'import'
      ? client.importProjectGeometry(new Uint8Array([80, 75]), 'test.3mf')
      : client.loadProject(new Uint8Array([80, 75]), route, 'test.3mf');
    const patched = (payload: unknown) => {
      const module = createMockModule(), original = module.ccall;
      module.ccall = (name, ret, types, args) => {
        const pointer = original(name, ret, types, args);
        if (!['orc_load_project', 'orc_load_project_after_close', 'orc_import_project_geometry'].includes(name)) return pointer;
        const result = JSON.parse(module.UTF8ToString(Number(pointer)));
        module._free(Number(pointer));
        result.bed_type_normalization = payload;
        const bytes = new TextEncoder().encode(JSON.stringify(result) + '\0');
        const replacement = module._malloc(bytes.length); module.HEAPU8.set(bytes, replacement);
        return replacement;
      };
      return createClient(async () => module);
    };
    it.each([undefined, [], false, {}, { global_changed: 1, removed_plate_override_ids: [] },
      { global_changed: true }, { global_changed: true, removed_plate_override_ids: [1] },
      { global_changed: true, removed_plate_override_ids: [''] },
      { global_changed: false, removed_plate_override_ids: [] },
      { global_changed: false, removed_plate_override_ids: ['p', 'p'] },
    ])('rejects missing/malformed diagnostics %j', async (payload) => {
      expect(await load(patched(payload))).toMatchObject({ ok: false, error: 'invalid project bed type normalization' });
    });
    it('reports explicit null when no corrections occurred', async () => {
      expect(await load(patched(null))).toMatchObject({ ok: true, bedTypeNormalization: null });
    });
    it('preserves the complete correction report', async () => {
      expect(await load(patched({ global_changed: true, removed_plate_override_ids: ['p'] })))
        .toMatchObject({ ok: true, bedTypeNormalization: { globalChanged: true, removedPlateOverrideIds: ['p'] } });
    });
  });

  it('loads BBS projects with typed compatibility and warning metadata', async () => {
    const c = makeClient();
    await c.addModel(new Uint8Array(4), 'stl');
    const closed: string[] = [];
    const r = await c.loadProject(new Uint8Array([0x50, 0x4b]), 'project', 'saved.3mf', undefined,
      (plateSession) => closed.push(plateSession.currentPlateId));
    expect(r).toMatchObject({
      ok: true, mode: 'project', compatibility: 'bambu',
      projectSettingsAvailable: true, multiPlate: false, plateCount: 1,
    });
    expect(r.embeddedPresetWarnings?.requiresConfirmation).toBe(false);
    expect(closed).toHaveLength(1);
    expect(closed[0]).not.toBe(r.plateSession?.currentPlateId);
  });

  it('preserves independent embedded preset warning evidence', async () => {
    const c = createClient(async () => createMockModule({
      embeddedPresetWarnings: {
        modifiedPrinterGcode: true,
        modifiedFilamentGcode: true,
        missingSystemPreset: true,
        modifiedGcodeKeys: ['machine_start_gcode', 'filament_start_gcode'],
        missingSystemPresetTypes: ['printer', 'filament'],
        presetEvidence: [
          { type: 'printer', name: 'Custom printer', inherits: 'Missing printer', hasMatchingSystemPreset: false, modifiedGcodeKeys: [] },
          { type: 'filament', name: 'Custom filament', inherits: 'System filament', hasMatchingSystemPreset: true, modifiedGcodeKeys: ['filament_start_gcode'] },
        ],
      },
    }));
    await c.addModel(new Uint8Array(4), 'stl');
    const r = await c.loadProject(new Uint8Array([0x50, 0x4b]), 'project');
    expect(r.embeddedPresetWarnings).toMatchObject({
      modifiedPrinterGcode: true, modifiedFilamentGcode: true,
      missingSystemPreset: true,
      modifiedGcodeKeys: ['machine_start_gcode', 'filament_start_gcode'],
      missingSystemPresetTypes: ['printer', 'filament'],
    });
    expect(r.embeddedPresetWarnings?.presetEvidence?.[0]).toMatchObject({
      type: 'printer', hasMatchingSystemPreset: false,
    });
  });

  it('appends geometry-only project imports and exposes an explicit alias', async () => {
    const c = makeClient();
    await c.addModel(new Uint8Array(4), 'stl');
    const imported = await c.importProjectGeometry(new Uint8Array([0x50, 0x4b]), 'part.3mf');
    expect(imported).toMatchObject({ ok: true, mode: 'geometry-only', compatibility: 'bambu' });
    expect(imported.objects).toBe(2);
    const replaced = await c.loadProject(new Uint8Array([0x50, 0x4b]), 'project');
    expect(replaced.objects).toBe(1);
  });

  it('exports receipt-bound print artifacts without exposing paths or consuming the retained G-code', async () => {
    const module = createMockModule();
    const c = createClient(async () => module);
    await c.addModel(new Uint8Array(4), 'stl');
    const sliced = await c.slice({});
    const receipt = sliced.receipt!;
    const manifest = await c.describePrintPlate(receipt);
    expect(manifest).toMatchObject({ ok: true, receipt, manifest: { materials: [{ index: 0, toolIndex: 0 }] } });
    const result = await c.exportPrintPlate({ receipt, filenameBase: '' });
    expect(result).toMatchObject({ ok: true, receipt, plateIndex: 1, gcodePath: 'Metadata/plate_1.gcode' });
    expect(result).not.toHaveProperty('path');
    if (!result.ok) throw new Error(result.error);
    expect(result.bytes).not.toBe(result.configBytes);
    expect(() => module.FS.readFile('/tmp/mock-print.3mf')).toThrow();
    expect(() => module.FS.readFile('/tmp/mock-print-config.3mf')).toThrow();
    expect(await c.exportGcodePlate({ receipt, filenameBase: '' })).toMatchObject({ ok: true });
    await c.slice({});
    expect(await c.describePrintPlate(receipt)).toMatchObject({ ok: false, status: 'stale' });
    expect(await c.exportPrintPlate({ receipt, filenameBase: '' })).toMatchObject({ ok: false, status: 'stale' });
  });

  it('cleans both temporary print archives when reading the configuration fails', async () => {
    const module = createMockModule();
    const c = createClient(async () => module);
    await c.addModel(new Uint8Array(4), 'stl');
    const sliced = await c.slice({});
    const read = module.FS.readFile.bind(module.FS);
    vi.spyOn(module.FS, 'readFile').mockImplementation((path) => {
      if (path === '/tmp/mock-print-config.3mf') throw new Error('read failed');
      return read(path);
    });
    await expect(c.exportPrintPlate({ receipt: sliced.receipt!, filenameBase: '' })).rejects.toThrow('read failed');
    expect(() => read('/tmp/mock-print.3mf')).toThrow();
    expect(() => read('/tmp/mock-print-config.3mf')).toThrow();
  });

  it('exportProject returns a transferable BBS archive byte buffer', async () => {
    const c = makeClient();
    await c.addModel(new Uint8Array(4), 'stl');
    const r = await c.exportProject();
    expect(r.ok).toBe(true);
    expect(r.bytes.byteLength).toBeGreaterThan(0);
    expect(new TextDecoder().decode(r.bytes)).toContain('bbs-3mf');
  });

  it.each([
    { width: 512, height: 512, fail: false },
    { width: 512, height: 512, fail: true },
    { width: 300, height: 500, fail: false },
    { width: 300, height: 500, fail: true },
    { width: 64, height: 96, fail: false },
    { width: 1, height: 1, fail: false },
    { width: 65535, height: 1, fail: false },
    { width: 1, height: 65535, fail: false },
  ])('exports $width×$height thumbnails and frees buffers (native throw=$fail)', async ({ width, height, fail }) => {
    const module = createMockModule();
    const original = module.ccall;
    let pointer = 0;
    const rgba = new Uint8Array(width * height * 4).fill(137);
    module.ccall = (name, ret, types, args) => {
      if (name === 'orc_export_project') {
        const request = JSON.parse(String(args[0]));
        expect(request.expected_revision).toBe(7);
        expect(request.thumbnails[0]).toMatchObject({ width, height, pixels_length: rgba.length });
        pointer = request.thumbnails[0].pixels_ptr;
        const copied = module.HEAPU8.subarray(pointer, pointer + rgba.length);
        expect(copied.length).toBe(rgba.length);
        expect(copied.every((value, index) => value === rgba[index])).toBe(true);
        if (fail) throw new Error('native export failed');
      }
      return original(name, ret, types, args);
    };
    const client = createClient(async () => module);
    const result = client.exportProject({ expectedRevision: 7,
      thumbnails: [{ plateId: 'plate-1', width, height, rgba }] });
    if (fail) await expect(result).rejects.toThrow('native export failed');
    else expect((await result).ok).toBe(true);
    expect(pointer).toBeGreaterThan(0);
    expect(module._freedPointers).toContain(pointer);
  });

  it.each([
    [0, 1, 4], [-1, 1, 4], [1.5, 1, 4], [NaN, 1, 4], [Infinity, 1, 4],
    [1, 0, 4], [1, -1, 4], [1, 1.5, 4], [1, NaN, 4], [1, Infinity, 4],
    [65536, 1, 4], [1, 65536, 4], [32768, 16384, 4], [65535, 65535, 4],
    [512, 512, 4], [64, 96, 64 * 96 * 4 - 1], [64, 96, 64 * 96 * 4 + 1],
  ])('rejects invalid thumbnail %s×%s with %s bytes before allocation', async (width, height, length) => {
    const module = createMockModule();
    const call = vi.spyOn(module, 'ccall');
    const allocate = vi.spyOn(module, '_malloc');
    const client = createClient(async () => module);
    await expect(client.exportProject({ expectedRevision: 1,
      thumbnails: [{ plateId: 'plate-1', width, height, rgba: new Uint8Array(length) }] }))
      .rejects.toThrow('invalid RGBA thumbnail');
    expect(call).not.toHaveBeenCalled();
    expect(allocate).not.toHaveBeenCalled();
  });

  it('exportProject frees the native archive buffer when reading fails', async () => {
    let module: ReturnType<typeof createMockModule> | undefined;
    let archivePtr = 0;
    const c = createClient(async () => {
      module = createMockModule();
      const originalCcall = module.ccall;
      module.ccall = (name, ret, argTypes, args) => {
        const result = originalCcall(name, ret, argTypes, args);
        if (name === 'orc_export_project') {
          archivePtr = Number(JSON.parse(module!.UTF8ToString(Number(result))).bytes_ptr);
        }
        return result;
      };
      return module;
    });
    await c.addModel(new Uint8Array(4), 'stl');
    const heap = module!.HEAPU8;
    const originalSlice = heap.slice;
    Object.defineProperty(heap, 'slice', {
      configurable: true,
      value: () => { throw new Error('simulated archive read failure'); },
    });
    await expect(c.exportProject()).rejects.toThrow('simulated archive read failure');
    Object.defineProperty(heap, 'slice', { configurable: true, value: originalSlice });
    expect(module!._freedPointers).toContain(archivePtr);
  });

  it('reads bounded UTF-8 source chunks by completed result id', async () => {
    const sourceText = '; 注释\nG1 X1\nG1 X2\n';
    const c = createClient(async () => createMockModule({
      sliceFixture: {
        layers: 1, toolpathVertices: 2,
        features: [{ id: 0, role: 0, name: 'Perimeter', color: [255, 0, 0] }],
        resultId: 17, sourceText,
      },
    }));
    await c.addModel(new Uint8Array(4), 'stl');
    const slice = await c.slice({});
    const result = await c.getSliceResult(slice.receipt!);
    const encoded = new TextEncoder().encode(sourceText);
    const middle = await c.readTextChunk({ receipt: slice.receipt!, resultId: result.metadata.resultId, offset: 3, length: 5 });
    expect(middle.offset).toBe(2);
    expect(middle.text).toBe('注释');
    expect(middle.eof).toBe(false);
    const tail = await c.readTextChunk({ receipt: slice.receipt!, resultId: result.metadata.resultId, offset: encoded.length - 1, length: 1 });
    expect(tail.text).toBe('\n');
    await expect(c.readTextChunk({ receipt: slice.receipt!, resultId: 16, offset: 0, length: 1 }))
      .resolves.toMatchObject({ ok: false, text: '', eof: true });
    await expect(c.readTextChunk({ receipt: slice.receipt!, resultId: 17, offset: 0, length: 64 * 1024 + 1 })).rejects.toThrow('at most');
  });

  it('bounds both UTF-8 alignment edges for a maximum-size request', async () => {
    const sourceText = `😀${'a'.repeat(65534)}😀tail`;
    const c = createClient(async () => createMockModule({
      sliceFixture: {
        layers: 1, toolpathVertices: 2,
        features: [{ id: 0, role: 0, name: 'Perimeter', color: [255, 0, 0] }],
        resultId: 18, sourceText,
      },
    }));
    await c.addModel(new Uint8Array(4), 'stl');
    const slice = await c.slice({});
    const result = await c.getSliceResult(slice.receipt!);
    const chunk = await c.readTextChunk({
      receipt: slice.receipt!,
      resultId: result.metadata.resultId,
      offset: 3,
      length: PREVIEW_TEXT_CHUNK_MAX_BYTES,
    });
    expect(chunk.offset).toBe(0);
    expect(new TextEncoder().encode(chunk.text).byteLength).toBe(PREVIEW_TEXT_CHUNK_MAX_RESPONSE_BYTES);
    expect(chunk.eof).toBe(false);
  });

  it('reads a seekable bounded source-line page without a prefix request', async () => {
    const c = createClient(async () => createMockModule({
      sliceFixture: {
        layers: 1, toolpathVertices: 2,
        features: [{ id: 0, role: 0, name: 'Perimeter', color: [255, 0, 0] }],
        resultId: 19, sourceText: '; header\nG1 X1\nG1 X2\n',
      },
    }));
    await c.addModel(new Uint8Array(4), 'stl');
    const slice = await c.slice({});
    const result = await c.getSliceResult(slice.receipt!);
    const page = await c.readTextLines({ receipt: slice.receipt!, resultId: result.metadata.resultId, startLine: 3, lineCount: 1 });
    expect(page).toMatchObject({ startLine: 3, lineCount: 1, eof: true, text: 'G1 X2\n' });
    await expect(c.readTextLines({ receipt: slice.receipt!, resultId: 19, startLine: 1, lineCount: 129 })).rejects.toThrow('1-128');
  });

  it('cancel is safe', async () => {
    const c = makeClient();
    const r = await c.cancel();
    expect(r.ok).toBe(true);
  });

  it('init forwards globalThis.ORCA_LOG_LEVEL in the options JSON', async () => {
    let initJson = '';
    const c = createClient(async () => {
      const m = await createMockModule();
      const orig = m.ccall.bind(m);
      m.ccall = ((name: string, ret: string, argTypes: string[], args: unknown[]) => {
        if (name === 'orc_init') initJson = String(args[0]);
        return orig(name, ret, argTypes, args);
      }) as typeof m.ccall;
      return m;
    });
    const global = globalThis as { ORCA_LOG_LEVEL?: unknown };
    global.ORCA_LOG_LEVEL = 'debug';
    try {
      const r = await c.init(MOCK_PROFILE_ACTIVATION);
      expect(r.ok).toBe(true);
      expect(JSON.parse(initJson)).toEqual({ log_level: 'debug', profile_activation: MOCK_PROFILE_ACTIVATION });
    } finally {
      delete global.ORCA_LOG_LEVEL;
    }
  });

  it('init omits log_level when the global is unset', async () => {
    let initJson = '';
    const c = createClient(async () => {
      const m = await createMockModule();
      const orig = m.ccall.bind(m);
      m.ccall = ((name: string, ret: string, argTypes: string[], args: unknown[]) => {
        if (name === 'orc_init') initJson = String(args[0]);
        return orig(name, ret, argTypes, args);
      }) as typeof m.ccall;
      return m;
    });
    const global = globalThis as { ORCA_LOG_LEVEL?: unknown };
    delete global.ORCA_LOG_LEVEL;
    await c.init(MOCK_PROFILE_ACTIVATION);
    // The C++ bridge defaults to info when the key is absent.
    expect(JSON.parse(initJson)).toEqual({ profile_activation: MOCK_PROFILE_ACTIVATION });
  });

  it('readLog returns the MEMFS log file', async () => {
    const c = createClient(async () => {
      const m = await createMockModule();
      m.FS.writeFile('/tmp/orca.log', new TextEncoder().encode('[2026-08-21 10:00:00.000000] [info] orc_init: bridge ready\n'));
      return m;
    });
    const r = await c.readLog();
    expect(r.ok).toBe(true);
    expect(r.path).toBe('/tmp/orca.log');
    expect(new TextDecoder().decode(r.bytes)).toContain('[info] orc_init: bridge ready');
  });

  it('readLog reports (not throws) when no log file exists', async () => {
    const c = makeClient();
    const r = await c.readLog();
    expect(r.ok).toBe(false);
    expect(r.error).toContain('ENOENT');
    expect(r.bytes.length).toBe(0);
  });
  it('reads Print vectors and isolates indexed writes, atomic resets and native history', async () => {
    const c = makeClient(); await c.init(MOCK_PROFILE_ACTIVATION);
    const context = { selection: { mode: 'object' as const, objectIds: [], partIds: [], instanceIds: [] }, activePlateId: null, gizmo: null, nativeScopedConfig: {} };
    const initial = await c.getPrintConfigEditor();
    if (!initial.ok) throw new Error(initial.error);
    expect(initial.editorVectors.outer_wall_speed).toMatchObject({ indexCount: 3, effectiveValues: [200, 220, 240] });
    const editTx = await c.beginHistory('Edit Print element', 'project', context);
    const edit = await c.mutateNativeScopedConfig({ version: 1, operation: 'set-element', targets: [{ scope: 'project' }],
      key: 'outer_wall_speed', scalarType: 'float', index: 2, value: 175, expectedRevision: initial.revision });
    expect(edit.ok).toBe(true);
    await c.commitHistory(editTx, context);
    const edited = await c.getPrintConfigEditor(); if (!edited.ok) throw new Error(edited.error);
    expect(edited.editorVectors.outer_wall_speed.effectiveValues).toEqual([200, 220, 175]);
    await expect(c.mutateNativeScopedConfig({ version: 1, operation: 'set-element', targets: [{ scope: 'project' }],
      key: 'outer_wall_speed', scalarType: 'float', index: 1, value: 150, expectedRevision: initial.revision }))
      .resolves.toMatchObject({ ok: false, errorCode: 'stale_revision' });
    await expect(c.mutateNativeScopedConfig({ version: 1, operation: 'reset-fields', targets: [{ scope: 'project' }],
      fields: [{key: 'outer_wall_speed', kind: 'indexed', index: 2}, {key: 'layer_height', kind: 'indexed', index: 2}], expectedRevision: edited.revision }))
      .resolves.toMatchObject({ ok: false, errorCode: 'unsupported_option' });
    expect(await c.getPrintConfigEditor()).toEqual(edited);
    const resetTx = await c.beginHistory('Reset Print element', 'project', context);
    await expect(c.mutateNativeScopedConfig({ version: 1, operation: 'reset-fields', targets: [{ scope: 'project' }],
      fields: [{key: 'outer_wall_speed', kind: 'indexed', index: 2}], expectedRevision: edited.revision })).resolves.toMatchObject({ ok: true });
    await c.commitHistory(resetTx, context);
    await c.undoHistory();
    expect(await c.getPrintConfigEditor()).toMatchObject({ editorVectors: { outer_wall_speed: { effectiveValues: [200, 220, 175] } } });
    await c.redoHistory();
    expect(await c.getPrintConfigEditor()).toMatchObject({ editorVectors: { outer_wall_speed: { effectiveValues: [200, 220, 240] } } });
  });

});
