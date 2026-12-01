import { benchyCutOutlineJourney } from './cut-benchy-outline';
import { cutObjectListJourney } from './cut-object-list';
import { cutConnectorTypeChangesJourney, cutConnectorVisibilityJourney } from './cut-connector-visibility';
import { cutConnectorSelectionJourney, cutGrooveGestureJourney, cutPlacementJourney, cutRotationScaleJourney, cutSnapJourney } from './cut-parity-journey';
import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { stat } from 'node:fs/promises';
import { _electron } from './electron-fixture';
import { cutDraftJourney, cutConnectorPointerJourney, cutConnectorHistoryJourney, cutProjectJourney, cutGrooveJourney } from './cut-journey';
import { openProjectMenu, waitForProjectLoad } from './project-menu';

test.skip(process.env.ORCA_E2E_REAL !== '1', 'requires staged Cut WASM');
test.setTimeout(300_000);
test('applied Cut survives project history, Electron 3MF save, reopen and slicing', async ({}, info) => {
  const path = info.outputPath('desktop-cut.3mf');
  const env = { ...process.env, ORCA_E2E: '1', ORCA_E2E_MODEL: path, ORCA_E2E_PROJECT_SAVE: path,
    ORCA_E2E_PREFERENCES: info.outputPath('preferences.json') } as Record<string,string>;
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({ args: ['.'], cwd: resolve(__dirname, '..'), env });
  try {
    const page = await app.firstWindow();
    await cutProjectJourney(page, async () => {
      if (process.platform === 'darwin')
        await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('file-save-project-as')!.click());
      else await page.keyboard.press('Control+Shift+s');
      await expect.poll(async () => (await stat(path).catch(() => null))?.size ?? 0, { timeout: 60_000 }).toBeGreaterThan(0);
      await openProjectMenu(page, app); await waitForProjectLoad(page);
      await expect.poll(() => page.evaluate(() => (window as any).__orcaE2e.projectLoadEvidence().receipt))
        .toMatchObject({ sourceDisplayName: 'desktop-cut.3mf', nativeResult: { ok: true, objects: 2 } });
    });
  } finally { await app.close(); }
});

test('exact dovetail array in the Electron utility Worker', async ({},info) => {
  const env = { ...process.env, ORCA_E2E:'1', ORCA_E2E_PREFERENCES:info.outputPath('preferences.json') } as Record<string,string>;
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({ args:['.'], cwd:resolve(__dirname,'..'), env });
  try { await cutGrooveJourney(await app.firstWindow()); }
  finally { await app.close(); }
});

test('Undo restores the removed dowel and Cancel preserves the confirmed layout', async ({}, info) => {
  const env = { ...process.env, ORCA_E2E: '1', ORCA_E2E_PREFERENCES: info.outputPath('preferences.json') } as Record<string, string>;
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({ args: ['.'], cwd: resolve(__dirname, '..'), env });
  try { await cutConnectorHistoryJourney(await app.firstWindow()); }
  finally { await app.close(); }
});

test('connector placement respects the section and leaves canvas drags to the camera', async ({}, info) => {
  const env = { ...process.env, ORCA_E2E: '1', ORCA_E2E_PREFERENCES: info.outputPath('preferences.json') } as Record<string, string>;
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({ args: ['.'], cwd: resolve(__dirname, '..'), env });
  try { await cutConnectorPointerJourney(await app.firstWindow()); }
  finally { await app.close(); }
});

test('plane gestures require Shift for vertex snapping and distinguish click from drawing', async ({}, info) => {
  const env = { ...process.env, ORCA_E2E:'1', ORCA_E2E_PREFERENCES:info.outputPath('preferences.json') };
  const app = await _electron.launch({ args:['.'], cwd:resolve(__dirname,'..'), env });
  try { await cutDraftJourney(await app.firstWindow()); }
  finally { await app.close(); }
});

async function runCutJourney(info: import('@playwright/test').TestInfo, journey: (page: import('@playwright/test').Page) => Promise<void>) {
  const env = { ...process.env, ORCA_E2E: '1', ORCA_E2E_PREFERENCES: info.outputPath('preferences.json') } as Record<string, string>;
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({ args: ['.'], cwd: resolve(__dirname, '..'), env });
  try { await journey(await app.firstWindow()); }
  finally { await app.close(); }
}

test('plane bounds, isolation and one-sided regrouping', async ({}, info) => {
  await runCutJourney(info, cutPlacementJourney);
});

test('connector presets, multi-selection, rectangular selection and right-click deletion', async ({}, info) => {
  await runCutJourney(info, cutConnectorSelectionJourney);
});

test('Snap preview matches its editable profile and invalid layouts can be confirmed', async ({}, info) => {
  await runCutJourney(info, cutSnapJourney);
});

test('dovetail snaps in both rotation bands and restores mode history', async ({}, info) => {
  await runCutJourney(info, cutGrooveGestureJourney);
});

test('rotation scale stays fixed throughout each X, Y and dovetail rotation', async ({}, info) => {
  await runCutJourney(info, cutRotationScaleJourney);
});

for (const variant of ['Plug prism', 'Plug frustum', 'Dowel', 'Snap'] as const) {
  test(`${variant} stays visible from both sides of the cut and after confirmation`, async ({}, info) => {
    await runCutJourney(info, page => cutConnectorVisibilityJourney(page, variant));
  });
}

test('cut object list groups connectors and invalidates the complete cut family in one undo step', async ({}, info) => {
  await runCutJourney(info, cutObjectListJourney);
});

test('placed connector changes shape for all six type transitions', async ({}, info) => {
  await runCutJourney(info, cutConnectorTypeChangesJourney);
});

test('reassigned Benchy roof leaves no selection outline across the cabin walls', async ({}, info) => {
  const env = { ...process.env, ORCA_E2E: '1', ORCA_E2E_MODEL: resolve(__dirname,
    '../../../packages/slicer-wasm/cpp/resources/handy_models/3DBenchy.drc'),
    ORCA_E2E_PREFERENCES: info.outputPath('preferences.json') } as Record<string, string>;
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({ args: ['.'], cwd: resolve(__dirname, '..'), env });
  try { await benchyCutOutlineJourney(await app.firstWindow(), info); }
  finally { await app.close(); }
});
