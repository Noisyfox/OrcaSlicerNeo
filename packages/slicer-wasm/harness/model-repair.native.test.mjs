// Exercise the real repair bridge with a cube missing its first triangle.
import { beforeAll, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createClient } from '../src/client/client.ts';
import { loadModuleFactory } from './run-slice.mjs';
import { installProfilePackages, createNodeProfileSource, fixtureProfileOptions } from './profile-installer.mjs';

import { readZipEntries, writeStoredZip } from './native-3mf-parser.mjs';

const artifact = process.env.ORCA_MODEL_REPAIR_MODULE;
const context = { selection: { mode: 'object', objectIds: [], partIds: [], instanceIds: [] },
  activePlateId: null, gizmo: null, nativeScopedConfig: {} };

describe.skipIf(!artifact)('native Fix Model', () => {
  let client, cube;
  beforeAll(async () => {
    const module = await (await loadModuleFactory(resolve(artifact)))({ noInitialRun: true, print: () => {}, printErr: () => {} });
    await installProfilePackages(module, createNodeProfileSource(resolve(import.meta.dirname, '../../profile-resources/dist')));
    const ptr = Number(module.ccall('orc_init', 'number', ['string'], [fixtureProfileOptions(module)]));
    try { expect(JSON.parse(module.UTF8ToString(ptr)).ok).toBe(true); } finally { module._free(ptr); }
    client = createClient(async () => module);
    cube = await readFile(resolve(import.meta.dirname, '../fixtures/cube.stl'), 'utf8');
  }, 120_000);

  it('keeps repair private until apply, restores the mesh and IDs on undo/redo, and omits no-op history', async () => {
    const openCube = new TextEncoder().encode(cube.replace(/facet normal[\s\S]*?endfacet/, ''));
    expect((await client.addModel(openCube, 'stl', 'open cube')).ok).toBe(true);
    const object = (await client.getModelStructure()).objects[0];
    const original = object.volumes[0].id;
    expect(object.volumes[0].meshWarning?.openEdges).toBeGreaterThan(0);
    expect((await client.setNativeScopedConfig({ scope: 'part', id: String(original) }, 'wall_loops', '4')).ok).toBe(true);
    const added = await client.addInstance(object.id);
    const addedPlate = await client.addPlate();
    const plate2 = addedPlate.plates.at(-1);
    const moved = (await client.getModelMesh()).objects.find(item => item.instanceId === added.instanceId);
    const trs = { offset: [plate2.origin[0] + 50, plate2.origin[1] + 50, 10],
      rotation: [0, 0, 0], scale: [1, 1, 1], mirror: [1, 1, 1] };
    expect((await client.setModelTransform(moved.objectIdx, moved.volumeIdx, moved.instanceIdx, trs, moved.volumeTransform)).ok).toBe(true);
    await client.recomputePlateMembership();
    await client.resetHistory(context);
    const tx = (work) => client.runProjectHistoryTransaction('Fix Model', 'project', context, work, context);
    const mesh = async () => (await client.getModelMesh()).objects[0];
    expect((await mesh()).indices.length).toBe(33);
    const committed = await tx(async () => {
      const prepared = await client.prepareModelRepair(object.id, original, true);
      expect(prepared).toMatchObject({ ok: true, outcome: 'repaired', paintingRemoved: false });
      expect((await mesh()).indices.length).toBe(33);
      const result = await client.applyModelRepairs([original]);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result.objects[0].volumes[0].id).toBe(prepared.volumeId);
      expect(result.plateSession.affectedPlateIds).toHaveLength(2);
      expect(result.objects[0].volumes[0].meshWarning?.openEdges ?? 0).toBe(0);
      const scoped = await client.getNativeScopedConfig();
      expect(scoped.nativeScopedConfig.snapshot.parts[String(prepared.volumeId)].wall_loops).toBe('4');
      return prepared.volumeId;
    });
    expect((await mesh()).indices.length).toBe(36);
    expect(committed.status.undoEntries).toHaveLength(1);
    const noop = await tx(() => client.prepareModelRepair(object.id, committed.result, false));
    expect(noop.result).toEqual({ ok: true, outcome: 'unchanged' });
    expect(noop.status.undoEntries).toHaveLength(1);
    expect((await client.undoHistory()).ok).toBe(true);
    expect(await mesh()).toMatchObject({ volumeId: original, indices: { length: 33 } });
    expect((await client.redoHistory()).ok).toBe(true);
    expect(await mesh()).toMatchObject({ volumeId: committed.result, indices: { length: 36 } });
    const project = await client.exportProject();
    expect(project.ok).toBe(true);
    expect((await client.loadProject(project.bytes, 'project', 'repaired.3mf')).ok).toBe(true);
    expect((await mesh()).indices.length).toBe(36);
  }, 120_000);
  it.each([true, false])('repairs shared instances with Keep painting = %s', async keepPainting => {
    const entries = readZipEntries(await readFile(resolve(import.meta.dirname, '../fixtures/painted-facet/painted-facet-instances.3mf')));
    const model = entries.find(entry => entry.name.endsWith('.model'));
    const xml = new TextDecoder().decode(model.content).replace(/<triangle\b[^>]*\/>/, '');
    model.content = new TextEncoder().encode(xml);
    expect((await client.loadProject(writeStoredZip(entries), 'project', 'open-painted.3mf')).ok).toBe(true);
    const object = (await client.getModelStructure()).objects[0];
    expect(object.instances.length).toBeGreaterThan(1);
    const id = object.volumes[0].id;
    await client.resetHistory(context);
    await client.runProjectHistoryTransaction('Fix Model', 'project', context, async () => {
      const repair = await client.prepareModelRepair(object.id, id, keepPainting);
      expect(repair).toMatchObject({ ok: true, outcome: 'repaired', paintingRemoved: !keepPainting });
      expect((await client.applyModelRepairs([id])).ok).toBe(true);
    }, context);
    const repaired = (await client.getModelStructure()).objects[0];
    expect(repaired.instances).toEqual(object.instances);
    const saved = await client.exportProject();
    expect(saved.ok).toBe(true);
    const models = readZipEntries(saved.bytes).filter(entry => entry.name.endsWith('.model'))
      .map(entry => new TextDecoder().decode(entry.content)).join('');
    expect(models.includes('paint_color=')).toBe(keepPainting);
  }, 120_000);

  it('keeps earlier repairs when a sibling fails and the in-flight result is canceled', async () => {
    await client.clearModel();
    await client.resetPlateSession();
    const facet = /facet normal[\s\S]*?endfacet/;
    const encode = text => new TextEncoder().encode(text);
    const open = encode(cube.replace(facet, ''));
    expect((await client.addModel(open, 'stl', 'Partial repair')).ok).toBe(true);
    const object = (await client.getModelStructure()).objects[0];
    const original = object.volumes[0].id;
    const addPart = async (name, ext, bytes) => {
      const result = await client.addVolume({ objectId: object.id, instanceId: object.instances[0].id,
        volumeType: 'model_part', name, ext }, bytes);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      return result.volumeId;
    };
    const flat = await addPart('Flat.obj', 'obj', encode('v 0 0 0\nv 10 0 0\nv 10 10 0\nv 0 10 0\nf 1 2 3\nf 1 3 4\n'));
    const pending = await addPart('Second open cube.stl', 'stl', open);
    const before = (await client.getModelStructure()).objects[0].volumes;
    await client.resetHistory(context);
    const batch = await client.runProjectHistoryTransaction('Fix Model', 'project', context, async () => {
      const first = await client.prepareModelRepair(object.id, original, false);
      expect(first.outcome).toBe('repaired');
      const failed = await client.prepareModelRepair(object.id, flat, false);
      expect(failed).toMatchObject({ ok: true, outcome: 'failed', reason: expect.any(String) });
      expect((await client.prepareModelRepair(object.id, pending, false)).outcome).toBe('repaired');
      // The renderer observed Cancel while waiting for the last reply.
      const applied = await client.applyModelRepairs([original]);
      expect(applied.ok).toBe(true);
      expect(applied.objects[0].volumes.map(part => part.id)).toEqual(
        before.map(part => part.id === original ? first.volumeId : part.id));
    }, context);
    expect(batch.status.undoEntries).toHaveLength(1);
    expect((await client.undoHistory()).ok).toBe(true);
    expect((await client.getModelStructure()).objects[0].volumes).toEqual(before);
  }, 120_000);

});
