import { expect, test } from '@playwright/test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from './electron-fixture';
import { history, ready, selectPrinter } from './arrangement-journey';
import { booleanMeshes } from './mesh-boolean-journey';

test.skip(process.env.ORCA_E2E_REAL !== '1', 'requires the real threaded WASM artifact');
test('Fix Model repairs an open cube and restores its original part on Undo', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'neo-model-repair-'));
  const model = join(temp, 'Open cube.stl');
  const cube = await readFile(resolve(__dirname, '../../../packages/slicer-wasm/fixtures/cube.stl'), 'utf8');
  await writeFile(model, cube.replace(/facet normal[\s\S]*?endfacet/, ''));
  const env = { ...process.env, ORCA_E2E: '1', ORCA_E2E_MODEL: model,
    ORCA_E2E_PREFERENCES: join(temp, 'preferences.json') } as Record<string, string>;
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({ args: ['.'], cwd: resolve(__dirname, '..'), env });
  try {
    const page = await app.firstWindow();
    await ready(page);
    await selectPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect.poll(async () => (await booleanMeshes(page))[0]?.triangles).toBe(11);
    const [original] = await booleanMeshes(page);
    await page.getByTestId('config-mode-scoped').click();
    const row = page.getByTestId('object-' + original.objectId).getByRole('button').first();
    await row.click({ button: 'right' });
    await page.getByTestId('objectlist-fix-model').click();
    await expect.poll(async () => (await booleanMeshes(page))[0]?.triangles).toBe(12);
    const [repaired] = await booleanMeshes(page);
    expect(repaired.volumeId).not.toBe(original.volumeId);
    expect((await history(page)).undoEntries[0]?.label).toBe('Fix Model');
    await page.getByTestId('history-undo').click();
    await expect.poll(async () => (await booleanMeshes(page))[0]).toMatchObject({ volumeId: original.volumeId, triangles: 11 });
    await page.getByTestId('history-redo').click();
    await expect.poll(async () => (await booleanMeshes(page))[0]).toMatchObject({ volumeId: repaired.volumeId, triangles: 12 });
  } finally { await app.close(); }
});
