import { expect, test } from '@playwright/test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from './electron-fixture';
import { centers, history, ready, selectPrinter } from './arrangement-journey';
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

test('Fix Model preserves the selected Benchy bottom lettering outline', async ({}, info) => {
  const temp = await mkdtemp(join(tmpdir(), 'neo-benchy-outline-'));
  const env = { ...process.env, ORCA_E2E: '1', ORCA_E2E_MODEL: resolve(__dirname,
    '../../../packages/slicer-wasm/cpp/resources/handy_models/3DBenchy.drc'),
    ORCA_E2E_PREFERENCES: join(temp, 'preferences.json') } as Record<string, string>;
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({ args: ['.'], cwd: resolve(__dirname, '..'), env });
  try {
    const page = await app.firstWindow();
    await ready(page);
    await selectPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect.poll(async () => (await booleanMeshes(page)).length).toBe(1);
    const [original] = await booleanMeshes(page);
    await page.getByTestId('config-mode-scoped').click();
    const row = page.getByTestId('object-' + original.objectId).getByRole('button').first();
    await row.click();
    const canvas = await page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]').boundingBox();
    if (!canvas) throw new Error('3D viewport is unavailable');
    const [centre] = await centers(page);
    await page.evaluate(([x, y]) => {
      (window as any).__orcaE2e.setCameraView([x + 14, y - 38, -120], [x, y, 0]);
    }, centre);
    // Keep notifications, menus and the selection bounds out of the comparison.
    const clip = { x: Math.round(canvas.x + canvas.width / 2) - 150,
      y: Math.round(canvas.y + canvas.height / 2) - 80, width: 300, height: 160 };
    const capture = (name: string) => page.screenshot({ clip, animations: 'disabled', path: info.outputPath(name + '.png') });
    const outlineCount = () => page.evaluate(() => (window as any).__orcaE2e.modelPaintResources()[0].selectionOutlines.length);
    await expect.poll(outlineCount).toBe(1);
    await capture('before');
    await row.click({ button: 'right' });
    await page.getByTestId('objectlist-fix-model').click();
    await expect.poll(async () => (await booleanMeshes(page))[0]?.volumeId, { timeout: 90_000 }).not.toBe(original.volumeId);
    // The closing progress dialog can still dim the framebuffer during its fade.
    await expect(page.locator('[data-slot="dialog-overlay"]')).toHaveCount(0);
    await expect.poll(outlineCount).toBe(1);
    const after = await capture('after-fix');
    await page.keyboard.press('Escape');
    await expect.poll(outlineCount).toBe(0);
    const unselected = await capture('unselected');
    await row.click();
    await expect.poll(outlineCount).toBe(1);
    const reselected = await capture('reselected');
    expect(unselected.equals(reselected), 'the bottom crop contains selection-dependent detail').toBe(false);
    expect(after.equals(reselected), 'the repaired lettering renders identically before and after reselection').toBe(true);
  } finally { await app.close(); }
});
