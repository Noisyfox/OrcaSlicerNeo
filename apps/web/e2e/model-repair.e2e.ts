import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test } from './browser-fixture';
import { ready, selectPrinter, history } from '../../desktop/e2e/arrangement-journey';
import { booleanMeshes } from '../../desktop/e2e/mesh-boolean-journey';

test.skip(process.env.ORCA_E2E_REAL !== '1', 'requires staged real WASM');
test.setTimeout(300_000);
test('repairs a selection, a plate, and all plates from the shared menus', async ({ page }, info) => {
  const cube = await readFile(resolve(import.meta.dirname, '../../../packages/slicer-wasm/fixtures/cube.stl'), 'utf8');
  const open = Buffer.from(cube.replace(/facet normal[\s\S]*?endfacet/, ''));
  const wasmPaths = new Set<string>();
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (path.endsWith('/orca_slice.wasm')) wasmPaths.add(path);
  });
  await page.goto('/');
  await ready(page);
  await selectPrinter(page);
  for (const name of ['First', 'Second']) {
    const choosing = page.waitForEvent('filechooser');
    await page.getByTestId('btn-add-model').click();
    await (await choosing).setFiles({ name: name + '.stl', mimeType: 'model/stl', buffer: open });
    await expect.poll(async () => (await booleanMeshes(page)).length).toBe(name === 'First' ? 1 : 2);
  }
  await page.getByTestId('config-mode-scoped').click();
  const list = page.getByTestId('object-list');
  const rows = list.locator('div[data-testid^="object-"]');
  const triangles = async () => (await booleanMeshes(page)).map(mesh => mesh.triangles);
  await expect(list.getByRole('button', { name: /Fix Model \(/ })).toHaveCount(2);
  await rows.first().getByRole('button').first().click();
  await rows.last().getByRole('button').first().click({ modifiers: ['ControlOrMeta'] });
  await rows.last().getByRole('button').first().click({ button: 'right' });
  let count = (await history(page)).undoEntries.length;
  await page.getByTestId('objectlist-fix-model').click();
  await expect.poll(triangles, { timeout: 30_000 }).toEqual([12, 12]);
  expect((await history(page)).undoEntries).toHaveLength(count + 1);
  await expect(list.getByRole('button', { name: /Fix Model \(/ })).toHaveCount(0);
  for (const command of ['objectlist-fix-plate', 'objectlist-fix-all-plates']) {
    await page.getByTestId('history-undo').click();
    await expect.poll(triangles).toEqual([11, 11]);
    count = (await history(page)).undoEntries.length;
    await list.locator('[data-testid^="plate-group-label-"]').first().click({ button: 'right' });
    await page.getByTestId(command).click();
    await expect.poll(triangles, { timeout: 30_000 }).toEqual([12, 12]);
    expect((await history(page)).undoEntries).toHaveLength(count + 1);
  }
  await page.getByTestId('history-undo').click();
  await expect.poll(triangles).toEqual([11, 11]);
  await list.getByRole('button', { name: /Fix Model \(/ }).first().click();
  await expect.poll(triangles).toEqual([12, 11]);
  const [threading, architecture] = (info.config.metadata.runtime as string).split('-');
  expect([...wasmPaths]).toEqual([`/wasm/${architecture === 'wasm32' ? 'wasm32/' : ''}${threading}/orca_slice.wasm`]);
});
