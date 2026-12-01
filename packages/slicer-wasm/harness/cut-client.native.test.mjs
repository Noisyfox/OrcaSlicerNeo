import { beforeAll, describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { writeFile, readFile } from 'node:fs/promises';
import { loadModuleFactory } from './run-slice.mjs';
import { createNodeProfileSource, fixtureProfileOptions, installProfilePackages } from './profile-installer.mjs';
import { buildPaintingChannelProject } from './painted-facet-fixture-builder.mjs';
import { readZipEntries, writeStoredZip } from './native-3mf-parser.mjs';
import { createWorkerClient, startWorker } from '../src/client/worker.ts';

const artifact = process.env.ORCA_CUT_MODULE;
const context = { selection: { mode: 'object', objectIds: [], partIds: [], instanceIds: [] },
  activePlateId: null, gizmo: null, nativeScopedConfig: {} };
const decoder = new TextDecoder();
const encoder = new TextEncoder();
function models(bytes) {
  return readZipEntries(bytes).filter(e => e.name.endsWith('.model')).map(e => decoder.decode(e.content)).join('\n');
}
function boundaries(xml) {
  let open = 0;
  for (const [, mesh] of xml.matchAll(/<mesh>([\s\S]*?)<\/mesh>/g)) {
    const edges = new Map();
    for (const triangle of mesh.matchAll(/<triangle\b[^>]*>/g)) {
      const ids = ['v1','v2','v3'].map(key => triangle[0].match(new RegExp(key + '="(\\d+)"'))[1]);
      for (let i = 0; i < 3; ++i) {
        const edge = [ids[i], ids[(i+1)%3]].sort().join(',');
        edges.set(edge, (edges.get(edge) ?? 0) + 1);
      }
    }
    open += [...edges.values()].filter(count => count === 1).length;
  }
  return open;
}
describe.skipIf(!artifact)('Cut on a real Worker protocol and WASM module', () => {
  let client;
  beforeAll(async () => {
    const module = await (await loadModuleFactory(resolve(artifact)))({ noInitialRun: true, print: () => {}, printErr: () => {} });
    await installProfilePackages(module, createNodeProfileSource(resolve(import.meta.dirname, '../../profile-resources/dist')));
    const ptr = Number(module.ccall('orc_init', 'number', ['string'], [fixtureProfileOptions(module)]));
    try { expect(JSON.parse(module.UTF8ToString(ptr)).ok).toBe(true); } finally { module._free(ptr); }
    let receive, reply;
    startWorker(async () => module, message => reply(message), listener => { receive = listener; });
    client = createWorkerClient({ post: message => receive(message), onMessage: listener => { reply = listener; } });
  }, 120_000);
  async function apply(request) {
    return (await client.runProjectHistoryTransaction('Cut', 'project', context, () => client.applyCut(request), context)).result;
  }
  async function requestFor(object) {
    return { revision: (await client.getHistoryStatus()).revision, objectId: object.id, instanceId: object.instances[1].id,
      center: [100, 100, 10], rotation: [1,0,0,0,1,0,0,0,1], upper: 'place', lower: 'keep',
      keepPainting: true, openEdges: 'ask', asParts: false };
  }
  it('returns closed section loops in plane coordinates and rejects an obsolete model revision', async () => {
    expect(await client.loadProject(await buildPaintingChannelProject())).toMatchObject({ ok: true });
    const request = await requestFor((await client.getModelStructure()).objects[0]);
    const section = await client.getCutSection(request);
    expect(section, section.error).toMatchObject({ ok: true, loops: [{ hole: false }] });
    expect(section.xy.length).toBe(section.loops[0].count * 2);
    expect(section.xy.every(Number.isFinite)).toBe(true);
    expect(await client.getCutSection({ ...request, center: [100,100,1000] })).toMatchObject({ ok: true, loops: [] });
    expect(await client.getCutSection({ ...request, revision: request.revision+1 })).toMatchObject({ ok: false });
  }, 120_000);
  it('returns pickable connected pieces and rejects a grouping from another plane', async () => {
    expect(await client.loadProject(await buildPaintingChannelProject())).toMatchObject({ ok: true });
    const source = (await client.getModelStructure()).objects[0], request = await requestFor(source);
    const preview = await client.getCutPieces(request);
    expect(preview, preview.error).toMatchObject({ ok: true });
    expect(preview.pieces.map(p => p.upper).sort()).toEqual([false,true]);
    expect(preview.positions.length).toBe(preview.pieces.reduce((n,p) => n + p.triangles*9, 0));
    const grouping = { center: request.center, rotation: request.rotation, toggled: preview.pieces.map(p => p.id) };
    const joined = { ...grouping, toggled: grouping.toggled.slice(0,1) };
    expect(await client.getCutSection({ ...request, grouping: joined })).toMatchObject({ ok: true, loops: [] });
    expect((await client.getCutSection({ ...request, grouping })).loops).toHaveLength(1);
    await client.releaseCutPieces();
    expect(await apply({ ...request, center: [100,100,11], grouping })).toMatchObject({ ok: false });
    const result = await apply({ ...request, grouping });
    expect(result, result.error).toMatchObject({ ok: true, changed: true });
    expect(result.objects).toHaveLength(2);
  }, 120_000);
  it.each(['plug','dowel','snap'])('validates and roundtrips a %s connector using Orca cut metadata', async type => {
    expect(await client.loadProject(await buildPaintingChannelProject())).toMatchObject({ ok: true });
    const source = (await client.getModelStructure()).objects[0], request = await requestFor(source);
    const section = await client.getCutSection(request);
    const xs = Array.from(section.xy).filter((_,i) => i%2===0), ys = Array.from(section.xy).filter((_,i) => i%2===1);
    const position = [request.center[0]+(Math.min(...xs)+Math.max(...xs))/2,
      request.center[1]+(Math.min(...ys)+Math.max(...ys))/2, request.center[2]];
    const connector = { type, shape:'circle', style:'prism', depth:3, diameter:4,
      depthTolerance:0.2, diameterTolerance:0.3, angle:0, position };
    if (type === 'snap') {
      const initial = await client.getCutSection({ ...request, connectors:[connector] });
      request.snapProfile = { space:0.4, bulge:0.25 };
      const custom = await client.getCutSection({ ...request, connectors:[connector] });
      expect(custom.snapPositions.length).toBeGreaterThan(9);
      expect(custom.snapPositions).not.toEqual(initial.snapPositions);
      expect(custom.xy).toEqual(initial.xy);
      expect(await client.getCutSection({ ...request, connectors:[connector], snapProfile:{space:0.8,bulge:0.2} })).toMatchObject({ok:false});
    }
    const pair = [connector, { ...connector, position: [position[0]+4.1,position[1],position[2]] }];
    expect((await client.getCutSection({ ...request, connectors:pair })).invalidConnectors).toEqual([]);
    if (type === 'plug') {
      const preview = await client.getCutPieces(request);
      const grouping = { center:request.center, rotation:request.rotation, toggled:[preview.pieces[0].id] };
      expect((await client.getCutSection({ ...request, grouping, connectors:[connector] })).invalidConnectors).toEqual([0]);
      expect(await apply({ ...request, grouping, connectors:[connector] })).toMatchObject({ ok:false });
    }
    expect((await client.getCutSection({ ...request, connectors:[connector,connector] })).invalidConnectors).toEqual([0,1]);
    expect((await client.getCutSection({ ...request, connectors:[{ ...connector, depth:500 }] })).invalidConnectors).toEqual([0]);
    expect(await apply({ ...request, connectors:[{ ...connector, position:[999,999,10] }] })).toMatchObject({ ok:false });
    expect((await client.getModelStructure()).objects).toEqual([source]);
    const result = await apply({ ...request, connectors:[connector] });
    expect(result, result.error).toMatchObject({ ok:true, changed:true });
    expect(result.objects).toHaveLength(type === 'dowel' ? 3 : 2);
    expect(result.objects.filter(o => o.standaloneDowel)).toHaveLength(type === 'dowel' ? 1 : 0);
    const saved = await client.exportProject();
    const metadata = bytes => decoder.decode(readZipEntries(bytes).find(e => e.name === 'Metadata/cut_information.xml').content);
    const xml = metadata(saved.bytes);
    const ids = Array.from(xml.matchAll(/<cut_id[^>]* id="(\d+)"/g), m => m[1]);
    expect(ids.length).toBe(result.objects.length);
    expect(new Set(ids).size).toBe(1);
    expect(xml).toContain('connectors_cnt="1"');
    expect(xml).toContain('h_tolerance=');
    if (type === 'dowel' && process.env.ORCA_CUT_INTERCHANGE_OUT) await writeFile(process.env.ORCA_CUT_INTERCHANGE_OUT,saved.bytes);
    expect(await client.loadProject(saved.bytes)).toMatchObject({ ok:true });
    expect(metadata((await client.exportProject()).bytes)).toContain('connectors_cnt="1"');
    if (type === 'dowel') {
      const target = (await client.getModelStructure()).objects[1];
      const recut = await apply({ ...await requestFor(target), center:[100,100,5] });
      expect(recut, recut.error).toMatchObject({ ok:true, changed:true });
      const updated = metadata((await client.exportProject()).bytes);
      const checksums = Array.from(updated.matchAll(/check_sum="(\d+)"/g), m => Number(m[1]));
      expect(checksums).toHaveLength(4);
      expect(new Set(checksums).size).toBe(1);
      expect(checksums[0]).toBe(Number(xml.match(/check_sum="(\d+)"/)[1])+1);
    }
    const cutObjects = (await client.getModelStructure()).objects;
    const target = cutObjects.find(o => o.volumes.some(v => v.cutConnector));
    expect(target).toBeDefined();
    const edit = await client.runProjectHistoryTransaction('Invalidate cut info', 'project', context,
      () => client.invalidateCutInfo(target.id), context);
    expect(edit.result).toMatchObject({ ok: true });
    const released = (await client.getModelStructure()).objects;
    expect(released.map(o => o.id)).toEqual(cutObjects.map(o => o.id));
    expect(released.every(o => !o.isCut && !o.standaloneDowel && o.volumes.every(v => !v.cutConnector))).toBe(true);
    const undo = await client.undoHistory();
    expect(undo.ok).toBe(true);
    expect(undo.sceneDelta.retainedRendererObjectIds).toEqual([]);
    expect((await client.getModelStructure()).objects).toEqual(cutObjects);
    expect((await client.redoHistory()).ok).toBe(true);
    expect((await client.getModelStructure()).objects).toEqual(released);
    expect(await client.loadProject((await client.exportProject()).bytes)).toMatchObject({ ok: true });
    const reopened = (await client.getModelStructure()).objects;
    expect(reopened.every(o => !o.isCut && o.volumes.every(v => !v.cutConnector))).toBe(true);
    expect(reopened.map(o => o.volumes.map(v => v.type))).toEqual(released.map(o => o.volumes.map(v => v.type)));
  }, 120_000);
  it.skipIf(!process.env.ORCA_CUT_INTERCHANGE_IN)('opens the desktop Orca re-export with its detached pin and group', async () => {
    expect(await client.loadProject(await readFile(process.env.ORCA_CUT_INTERCHANGE_IN))).toMatchObject({ ok:true, objects:3 });
    expect((await client.getModelStructure()).objects.filter(o => o.standaloneDowel)).toHaveLength(1);
    expect(readZipEntries((await client.exportProject()).bytes).some(e => e.name === 'Metadata/cut_information.xml')).toBe(true);
  }, 120_000);
  it.each([1,2])('matches the exact %i-groove preview to applied triangles and clearances', async count => {
    expect(await client.loadProject(await buildPaintingChannelProject())).toMatchObject({ok:true});
    const source = (await client.getModelStructure()).objects[0];
    expect(await client.setObjectsAutoDrop([source.id],false)).toMatchObject({ok:true});
    const request = await requestFor(source);
    const local = (await client.getCutSection(request)).xy;
    for (let axis=0; axis<2; axis++) {
      const coords = Array.from(local).filter((_,i)=>i%2===axis);
      request.center[axis] += (Math.min(...coords)+Math.max(...coords))/2;
    }
    const groove = { count, gap:3, width:4, depth:2, flankAngle:90, angle:0, depthTolerance:0.2, widthTolerance:0.4 };
    expect(await client.getCutPieces({...request,groove:{...groove,count:100}})).toMatchObject({ok:false});
    expect(await client.getCutPieces({...request,groove:{...groove,angle:46}})).toMatchObject({ok:false});
    const preview = await client.getCutPieces({...request,groove});
    expect(preview,preview.error).toMatchObject({ok:true, pieces:[{upper:true},{upper:false}]});
    const result = await apply({...request,upper:'keep',lower:'keep',keepPainting:false,groove});
    expect(result,result.error).toMatchObject({ok:true,changed:true});
    const meshes = (await client.getModelMesh()).objects;
    let offset=0;
    const planes=[];
    for (let side=0; side<2; ++side) {
      const m = meshes.find(m=>m.objectId===result.newObjectIds[side] && m.instanceIdx===1);
      expect(m.indices.length).toBe(preview.pieces[side].triangles*3);
      const points=[];
      for (const id of m.indices) {
        const point=[0,1,2].map(axis=>m.positions[id*3+axis]+m.volumeTransform.offset[axis]+m.instanceTransform.offset[axis]);
        for (let axis=0; axis<3; axis++) expect(point[axis]).toBeCloseTo(preview.positions[offset++],4);
        points.push(point.map((v,axis)=>v-request.center[axis]));
      }
      planes.push(points);
    }
    const levels = points => [...new Set(points.map(p=>Number(p[2].toFixed(3))))];
    expect(levels(planes[0])).toContain(-1+groove.depthTolerance);
    expect(levels(planes[1])).toContain(-1);
    // At 90 degrees the flanks are vertical. Sample their actual X positions
    // on the lower socket and upper tongue on each side of each groove.
    for (let i=0;i<count;i++) {
      const center=(i-(count-1)/2)*(groove.width+groove.gap);
      for (const sign of [-1,1]) {
        const edge=center+sign*groove.width/2;
        expect(planes[1].some(p=>Math.abs(p[0]-edge)<1e-4)).toBe(true);
        expect(planes[0].some(p=>Math.abs(p[0]-(edge-sign*groove.widthTolerance/2))<1e-4)).toBe(true);
      }
    }
  },120_000);
  it.each([true, false])('preserves cross-plate instances, history and 3MF with painting %s', async keepPainting => {
    expect(await client.loadProject(await buildPaintingChannelProject())).toMatchObject({ ok: true });
    const source = (await client.getModelStructure()).objects[0];
    const added = await client.addPlate();
    expect(added.ok).toBe(true);
    const second = added.plates[1];
    expect(await client.setInstanceOffset(0, 1, second.origin[0] + 100, second.origin[1] + 100, 10)).toMatchObject({ ok: true });
    const before = await client.recomputePlateMembership();
    expect(before.plates.map(p => p.instanceIds.length)).toEqual([1, 1]);
    await client.resetHistory(context);
    const request = { ...await requestFor(source), keepPainting };
    const tx = await client.beginHistory('Stale Cut', 'project', context);
    expect(await client.applyCut({ ...request, revision: request.revision + 1 })).toMatchObject({ ok: false });
    await client.abortHistory(tx);
    expect((await client.getModelStructure()).objects).toEqual([source]);
    const result = await apply({ ...request, revision: (await client.getHistoryStatus()).revision });
    expect(result, result.error).toMatchObject({ ok: true, changed: true });
    expect(result.plateSession.affectedPlateIds.sort()).toEqual(before.plates.map(p => p.plateId).sort());
    expect(result.plateSession.plates.map(p => p.instanceIds.length)).toEqual([2, 2]);
    const outputs = (await client.getModelStructure()).objects;
    expect(outputs.map(o => o.id)).toEqual(result.newObjectIds);
    expect(outputs.map(o => o.instanceCount)).toEqual([2,2]);
    expect((await client.undoHistory()).ok).toBe(true);
    expect((await client.getModelStructure()).objects).toEqual([source]);
    expect((await client.getPlateSessionSnapshot()).plates.map(p => p.instanceIds.length)).toEqual([1,1]);
    expect((await client.redoHistory()).ok).toBe(true);
    expect((await client.getModelStructure()).objects).toEqual(outputs);
    const saved = await client.exportProject();
    expect(saved.ok).toBe(true);
    const xml = models(saved.bytes);
    for (const attr of ['paint_color','paint_supports','paint_seam','paint_fuzzy_skin'])
      expect(xml.includes(attr + '="'), attr).toBe(keepPainting);
    expect(await client.loadProject(saved.bytes)).toMatchObject({ ok: true, objects: 2, instances: 4 });
    expect((await client.getPlateSessionSnapshot()).plates.map(p => p.instanceIds.length)).toEqual([2,2]);
  }, 120_000);
  it.each(['apply', 'repair'])('offers one open-edge choice and executes %s', async action => {
    const entries = readZipEntries(await buildPaintingChannelProject());
    const entry = entries.find(e => e.name === '3D/3dmodel.model');
    entry.content = encoder.encode(decoder.decode(entry.content).replace(/<triangle\b[^>]*\/>/, ''));
    expect(await client.loadProject(writeStoredZip(entries))).toMatchObject({ ok: true });
    const source = (await client.getModelStructure()).objects[0];
    const request = await requestFor(source);
    const before = await client.getHistoryStatus();
    expect(await apply(request)).toEqual({ ok: true, changed: false, warning: 'open_edges' });
    expect((await client.getModelStructure()).objects).toEqual([source]);
    expect((await client.getHistoryStatus()).revision).toBe(before.revision);
    const applied = await apply({ ...request, openEdges: action });
    expect(applied, applied.error).toMatchObject({ ok: true, changed: true });
    const xml = models((await client.exportProject()).bytes);
    expect(xml).toContain('<mesh>');
    expect(boundaries(xml) > 0).toBe(action === 'apply');
    expect((await client.undoHistory()).ok).toBe(true);
    expect((await client.getModelStructure()).objects).toEqual([source]);
  }, 120_000);
});
