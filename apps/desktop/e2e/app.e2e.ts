import { assemblyJourney } from './assembly-journey';
import { _electron } from './electron-fixture';
import { selectFixturePrinter } from './printer-selection';
import { selectGcodeOutput, expectCurrentPlate, clickPlateControl } from './plate-controls.helpers';
import { openProjectMenu, waitForProjectLoad } from './project-menu';
// apps/desktop/e2e/app.e2e.ts — the full v1 flow against the built app.
// Mock mode (default): expects the mock gcode marker. Real mode
// (ORCA_E2E_REAL=1, CI e2e-real job): expects real extruder moves (G1).
// The ORCA_E2E env contract replaces native dialogs in main (see
// apps/desktop/src/main/index.ts) — Playwright cannot drive them.
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { unzipSync } from 'fflate';

const DESKTOP_ROOT = resolve(__dirname, '..');
const MODEL_PATH = process.env.ORCA_E2E_MODEL
  ? resolve(process.env.ORCA_E2E_MODEL)
  : resolve(DESKTOP_ROOT, '../../packages/slicer-wasm/fixtures/cube.stl');
const DRC_MODEL_PATH = resolve(
  DESKTOP_ROOT,
  '../../packages/slicer-wasm/fixtures/drc/test_nm.obj.edgebreaker.cl4.2.2.drc',
);
const STEP_MODEL_PATH = resolve(
  DESKTOP_ROOT,
  '../../packages/slicer-wasm/fixtures/step/step-box-20mm.step',
);
const REAL = process.env.ORCA_E2E_REAL === '1';
const MODEL_COUNT = Math.max(1, Number.parseInt(process.env.ORCA_E2E_MODEL_COUNT ?? '1', 10) || 1);
// Creality's bed has no Bambu exclusion zones, making cube.stl a stable
// real-module fixture while still exercising the genuine profile picker.
const PRINTER_PROFILE = process.env.ORCA_E2E_PRINTER ?? (
  REAL ? 'Creality Ender-3 0.4 nozzle' : 'Bambu Lab P1S 0.4 nozzle'
);
const PRESET_READY_TIMEOUT = REAL ? 300_000 : 30_000;
const SLICE_RESULT_TIMEOUT = REAL ? 60_000 : 5_000;
let ciDisplayLogged = false;

/** Captures renderer console/pageerror/crash/navigation evidence; dump() is
 *  called only on failure so CI logs carry the renderer's story when red. */
function attachRendererDiagnostics(page: Page) {
  const consoleMessages: string[] = [];
  const pageErrors: string[] = [];
  const navigations: string[] = [];
  const workerMessages: string[] = [];
  let crashed = false;
  page.on('console', (msg) => consoleMessages.push(`[${msg.type()}] ${msg.text()}`));
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('crash', () => { crashed = true; });
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) navigations.push(frame.url());
  });
  // The WASM module's C++ prints (libslic3r logging, exception text) land on
  // the WORKER console, which Playwright does NOT route to page.on('console')
  // — capture both the ones spawned later and any already running.
  for (const w of page.workers()) {
    w.on('console', (msg) => workerMessages.push(`[${msg.type()}] ${msg.text()}`));
  }
  page.on('worker', (worker) => {
    worker.on('console', (msg) => workerMessages.push(`[${msg.type()}] ${msg.text()}`));
  });
  return {
    async dump(): Promise<void> {
      console.log('--- renderer diagnostics (test failed) ---');
      console.log(`crashed: ${crashed}`);
      console.log(`main-frame navigations: ${navigations.join(' -> ') || '(none)'}`);
      console.log(`url at failure: ${page.url()}`);
      console.log(`console (${consoleMessages.length}):\n${consoleMessages.join('\n') || '(none)'}`);
      console.log(`worker console (${workerMessages.length}):\n${workerMessages.join('\n') || '(none)'}`);
      console.log(`pageerrors (${pageErrors.length}):\n${pageErrors.join('\n') || '(none)'}`);
      // The slice error message lives in the status bar's destructive span
      // (StatusBar.tsx); the status span alone only says "Error".
      await page
        .locator('.text-destructive')
        .allTextContents()
        .then((t) => console.log(`destructive spans: ${t.join(' | ') || '(none)'}`))
        .catch(() => console.log('destructive spans: (locator failed)'));
      // What the app actually showed at the moment of failure (e.g. the
      // "Loading presets…" splash distinguishes a slow module init from a
      // boot failure).
      await page
        .locator('body')
        .innerText()
        .then((t) => console.log(`body text: ${t.slice(0, 300).replace(/\n/g, ' | ')}`))
        .catch(() => console.log('body text: (locator failed)'));
    },
  };
}

/** Right-click empty scene space below the interactive FPS overlay. */
async function rightClickEmptyScene(page: Page, box: { x: number; y: number; width: number; height: number }) {
  const fps = await page.locator('.scene-stats').boundingBox();
  const y = Math.max(box.y + 40, fps ? fps.y + fps.height + 16 : box.y + 40);
  await page.mouse.click(box.x + box.width - 40, y, { button: 'right' });
}

test('renderer CSP allows Blob bed artwork decoding and canvas upload', async () => {
  const { app } = await launchApp({ initialTab: 'home' });
  try {
    const page = await app.firstWindow();
    await expect(page.getByTestId('home-page')).toBeAttached({ timeout: PRESET_READY_TIMEOUT });
    const result = await page.evaluate(async () => {
      const violations: string[] = [];
      const onViolation = (event: SecurityPolicyViolationEvent) => violations.push(event.effectiveDirective);
      document.addEventListener('securitypolicyviolation', onViolation);
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 2;
      const context = canvas.getContext('2d')!;
      context.fillStyle = '#ff0000';
      context.fillRect(0, 0, 2, 2);
      const png = await new Promise<Blob>((resolve, reject) => canvas.toBlob(
        (blob) => blob ? resolve(blob) : reject(new Error('PNG encoding failed')), 'image/png',
      ));
      const svg = new Blob([
        '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><path fill="#ff0000" d="M0 0h2v2H0z"/></svg>',
      ], { type: 'image/svg+xml' });
      try {
        const pixels: number[][] = [];
        for (const blob of [svg, png]) {
          const url = URL.createObjectURL(blob);
          try {
            const image = new Image();
            image.src = url;
            await image.decode();
            context.clearRect(0, 0, 2, 2);
            context.drawImage(image, 0, 0);
            pixels.push(Array.from(context.getImageData(0, 0, 1, 1).data));
          } finally { URL.revokeObjectURL(url); }
        }
        return { pixels, violations };
      } finally { document.removeEventListener('securitypolicyviolation', onViolation); }
    });
    expect(result.pixels).toEqual([[255, 0, 0, 255], [255, 0, 0, 255]]);
    expect(result.violations).toEqual([]);
  } finally { await app.close(); }
});

interface LaunchResult {
  app: ElectronApplication;
  exportPath: string;
}

async function launchApp({
  initialTab = 'prepare',
  modelPath = MODEL_PATH,
  nativeSaveDialog = false,
  projectSavePath,
  isolatePrinterServices = false,
}: {
  initialTab?: 'home' | 'prepare';
  modelPath?: string;
  nativeSaveDialog?: boolean;
  projectSavePath?: string;
  isolatePrinterServices?: boolean;
} = {}): Promise<LaunchResult> {
  const exportDir = mkdtempSync(join(tmpdir(), 'orca-e2e-'));
  const exportPath = join(exportDir, 'out.gcode');
  const printerConfigPath = join(exportDir, 'printer-config.json');
  const unavailableBambuDirectory = join(exportDir, 'bambu-unavailable');
  if (isolatePrinterServices) {
    writeFileSync(printerConfigPath, JSON.stringify({ version: 1, printers: [] }));
    // BambuRepository rejects this invalid local state before native plugin
    // loading or discovery. Keep the directory usable for download recovery.
    // This core journey does not qualify Bambu startup; the independent
    // provider fixtures and ABI smoke do.
    mkdirSync(unavailableBambuDirectory);
    writeFileSync(join(unavailableBambuDirectory, 'provider.json'), JSON.stringify({ version: 0 }));
  }
  const env = {
    ...process.env,
    ORCA_E2E: '1',
    ORCA_E2E_MODEL: modelPath,
    ORCA_E2E_EXPORT: exportPath,
    ...(projectSavePath ? { ORCA_E2E_PROJECT_SAVE: projectSavePath } : {}),
    ...(isolatePrinterServices ? {
      ORCA_E2E_PRINTER_CONFIG: printerConfigPath,
      ORCA_E2E_BAMBU_DIRECTORY: unavailableBambuDirectory,
    } : {}),
  } as Record<string, string>;
  // Ambient shells sometimes carry ELECTRON_RUN_AS_NODE=1, which forces
  // Electron to run as plain node (the app cannot boot) — never valid here.
  delete env.ELECTRON_RUN_AS_NODE;
  if (nativeSaveDialog) delete env.ORCA_E2E_EXPORT;
  // Headless CI Linux (xvfb): ANGLE-on-Mesa fails WebGL context creation
  // ("BindToCurrentSequence failed", llvmpipe) and three.js throws, unmounting
  // the React root (the Viewport error boundary keeps the app alive, but the
  // e2e asserts the GL viewport renders). Chromium's bundled SwiftShader
  // backend works there; Windows/macOS keep the real GPU path.
  const glFlag = process.platform === 'linux' ? ['--use-angle=swiftshader-webgl'] : [];
  const app = await _electron.launch({
    args: ['.', ...glFlag],
    cwd: DESKTOP_ROOT,
    env,
  });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1280, height: 800 });
  if (process.env.CI === 'true' && !ciDisplayLogged) {
    const display = await page.evaluate(() => ({
      screen: [screen.width, screen.height],
      viewport: [innerWidth, innerHeight],
      devicePixelRatio,
    }));
    console.log(`[e2e display] ${JSON.stringify(display)}`);
    ciDisplayLogged = true;
  }
  // The production app deliberately starts on the Home tab. Existing
  // flow tests exercise the workspace, so opt them into Prepare at the test
  // boundary rather than weakening the product default.
  if (initialTab === 'prepare') {
    await expect(page.getByTestId('slicer-status')).toHaveText('Ready', { timeout: PRESET_READY_TIMEOUT });
    await page.locator('#app-tab-prepare').click();
  }
  return { app, exportPath };
}

test('starts on Home and keeps the workspace DOM mounted across tabs', async () => {
  const { app } = await launchApp({ initialTab: 'home' });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#app-panel-home')).toHaveAttribute('aria-hidden', 'false', { timeout: PRESET_READY_TIMEOUT });
    await expect(page.getByTestId('home-page')).toBeAttached();
    await expect(page.locator('#app-panel-workspace')).toHaveAttribute('aria-hidden', 'true');

    await page.locator('#app-tab-prepare').click();
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    const sidebarIdentity = await page.evaluate(() => {
      const sidebar = document.querySelector('#app-panel-workspace aside:not(#preview-sidebar)');
      (window as unknown as { __orcaSidebar?: Element }).__orcaSidebar = sidebar ?? undefined;
      return Boolean(sidebar);
    });
    expect(sidebarIdentity).toBe(true);

    // Maximize the combined Printer + Material panel before leaving Prepare.
    // Navigation must not remount the rack or shrink its content-height cap.
    const devicePanel = page.getByTestId('sidebar-device-panel');
    const divider = (await page.getByTestId('sidebar-panel-resizer').boundingBox())!;
    await page.mouse.move(divider.x + divider.width / 2, divider.y + divider.height / 2);
    await page.mouse.down();
    await page.mouse.move(divider.x + divider.width / 2, divider.y + 500, { steps: 6 });
    await page.mouse.up();
    await expect.poll(() => devicePanel.evaluate((el) => Math.abs(el.clientHeight - el.firstElementChild!.getBoundingClientRect().height))).toBeLessThanOrEqual(1);
    await expect.poll(() => devicePanel.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
    const expandedHeight = (await devicePanel.boundingBox())!.height;
    const retainedElements = await page.evaluateHandle(() => [
      '#app-panel-workspace aside:not(#preview-sidebar)', '[data-testid="filament-rack"]',
      '[data-testid="toolbar-actions"]', '[data-testid="viewport"] canvas',
    ].map((selector) => ({ selector, node: document.querySelector(selector) })));
    await page.getByTestId('tab-device').click();
    expect(await retainedElements.evaluate((elements) => elements.every(({ selector, node }) =>
      node !== null && node.isConnected && document.querySelector(selector) === node))).toBe(true);

    await page.locator('#app-tab-preview').click();
    await expect(page.locator('#app-panel-workspace')).toHaveAttribute('aria-hidden', 'false');
    await expect.poll(async () => Math.abs((await devicePanel.boundingBox())!.height - expandedHeight)).toBeLessThanOrEqual(1);
    await expect.poll(() => devicePanel.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
    const previewStatus = await page.getByTestId('viewport').getByRole('status').elementHandle();
    expect(previewStatus).not.toBeNull();
    await page.locator('#app-tab-home').click();
    await expect(page.locator('#app-panel-home')).toHaveAttribute('aria-hidden', 'false');
    expect(await previewStatus!.evaluate((node) => node.isConnected)).toBe(true);
    await page.getByTestId('tab-device').click();
    expect(await retainedElements.evaluate((elements) => elements.every(({ selector, node }) =>
      node !== null && node.isConnected && document.querySelector(selector) === node))).toBe(true);
    expect(await previewStatus!.evaluate((node) => node.isConnected)).toBe(true);
    // Returning to a retained Preview must complete without waiting for a
    // second mode-change frame (its scene has already rendered).
    await page.locator('#app-tab-preview').click();
    await expect(page.locator('#app-panel-workspace')).toHaveAttribute('aria-hidden', 'false');
    expect(await previewStatus!.evaluate((node) => document.querySelector('[data-testid="viewport"] [role="status"]') === node)).toBe(true);
    await retainedElements.dispose();
    await previewStatus!.dispose();
    await page.locator('#app-tab-prepare').click();
    await expect(page.getByTestId('preset-select')).toBeVisible();
    await expect.poll(() => page.evaluate(() => {
      const current = document.querySelector('#app-panel-workspace aside:not(#preview-sidebar)');
      const original = (window as unknown as { __orcaSidebar?: Element }).__orcaSidebar;
      return current === original;
    })).toBe(true);
  } finally {
    await app.close();
  }
});

test('sidebar panels resize independently and configuration controls keep their alignment', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    const device = page.getByTestId('sidebar-device-panel');
    const settings = page.getByTestId('sidebar-settings-panel');
    const divider = page.getByTestId('sidebar-panel-resizer');
    const process = page.getByTestId('process-preset-select');
    await expect(device.getByTestId('preset-select')).toBeVisible();
    await expect(device.getByTestId('filament-rack')).toBeVisible();
    await expect(settings.getByTestId('object-list')).toBeHidden();
    await expect(settings.getByTestId('process-preset-select')).toBeVisible();
    await page.getByTestId('config-mode-scoped').click();
    await expect(settings.getByTestId('object-list')).toBeVisible();
    await expect(process).toHaveCount(0);
    await page.getByTestId('config-mode-project').click();

    const before = (await device.boundingBox())!;
    const handle = (await divider.boundingBox())!;
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2, handle.y - 60, { steps: 6 });
    await page.mouse.up();
    await expect.poll(async () => (await device.boundingBox())!.height).toBeLessThan(before.height - 20);
    const smallerHandle = (await divider.boundingBox())!;
    await page.mouse.move(smallerHandle.x + smallerHandle.width / 2, smallerHandle.y + smallerHandle.height / 2);
    await page.mouse.down();
    await page.mouse.move(smallerHandle.x + smallerHandle.width / 2, smallerHandle.y + 400, { steps: 6 });
    await page.mouse.up();
    await expect.poll(() => device.evaluate((el) => Math.abs(el.clientHeight - el.firstElementChild!.getBoundingClientRect().height))).toBeLessThanOrEqual(1);
    await divider.focus();
    const draggedHeight = (await device.boundingBox())!.height;
    await divider.press('ArrowUp');
    await expect.poll(async () => (await device.boundingBox())!.height).toBeLessThan(draggedHeight);
    await device.getByTestId('filament-rack-toggle').click();
    await expect(device.getByTestId('filament-slot-grid')).toHaveCount(0);
    await device.getByTestId('filament-rack-toggle').click();
    await expect(device.getByTestId('filament-slot-grid')).toBeVisible();
    await page.locator('#app-tab-preview').click();
    await expect(device.getByTestId('filament-rack')).toBeVisible();
    await page.locator('#app-tab-prepare').click();

    // Resizing can leave the pointer over a preset picker. Verify hover
    // deliberately, then leave the sidebar before checking its resting style.
    await process.hover();
    await expect(process).toHaveCSS('background-color', 'rgb(39, 39, 42)');
    await page.mouse.move(0, 0);

    const printerPreset = device.getByTestId('preset-select');
    const filamentPreset = page.getByTestId('filament-preset-1');
    for (const control of [printerPreset, process, filamentPreset]) {
      await expect(control).toHaveCSS('height', '24px');
      await expect(control).toHaveCSS('font-size', '13px');
      await expect(control).toHaveCSS('background-color', 'rgb(27, 27, 29)');
      await expect(control.locator('.sidebar-dropdown-arrow')).toHaveCSS('width', '20px');
    }
    for (const control of [printerPreset, process]) await expect(control).toHaveCSS('border-radius', '3px');
    await expect(filamentPreset).toHaveCSS('border-radius', '0px 3px 3px 0px');
    const tabs = settings.getByRole('tablist', { name: 'Settings category' });
    const quality = page.getByTestId('config-page-Quality');
    await expect(quality).toHaveCSS('font-size', '11px');
    await expect(page.getByTestId('config-mode-project')).toHaveCSS('font-size', '11px');
    await expect(device.locator('.sidebar-section-title').first()).toHaveCSS('font-size', '11px');
    await expect(page.locator('#app-tab-prepare')).toHaveCSS('font-size', '13px');
    const tabBefore = (await quality.boundingBox())!;
    await page.mouse.move(tabBefore.x + tabBefore.width / 2, tabBefore.y + tabBefore.height / 2);
    await page.mouse.down();
    try {
      expect((await quality.boundingBox())!.y).toBe(tabBefore.y);
      expect(await tabs.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
    } finally { await page.mouse.up(); }

    // The mock exposes fewer categories than real profiles. Constrain the
    // actual bar to exercise its native overflow and wheel listener.
    const originalMaxWidth = await tabs.evaluate((el) => {
      const previous = el.style.maxWidth;
      el.style.maxWidth = `${Math.floor(el.firstElementChild!.getBoundingClientRect().width / 2)}px`;
      return previous;
    });
    await expect.poll(() => tabs.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    await tabs.hover();
    await page.mouse.wheel(0, 100);
    await expect.poll(() => tabs.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    await page.mouse.wheel(0, -100);
    await expect.poll(() => tabs.evaluate((el) => el.scrollLeft)).toBe(0);
    await tabs.evaluate((el, previous) => { el.style.maxWidth = previous; }, originalMaxWidth);

    const options = page.getByTestId('configuration-options-scroll');
    // Search all mock keys to exercise overflow with the visible Orca
    // catalogue; Other no longer includes unmapped native metadata fields.
    await settings.getByRole('button', { name: 'Search settings', exact: true }).click();
    await page.getByTestId('scoped-config-search').fill('_');
    await page.setViewportSize({ width: 1280, height: 400 });
    await expect(options).toHaveAttribute('data-overflow-y', 'true');
    await expect(options).toHaveCSS('padding-right', '4px');
    const header = settings.getByRole('tablist', { name: 'Configuration mode' });
    const tabsBeforeScroll = (await header.boundingBox())!;
    await options.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    expect((await header.boundingBox())!.y).toBe(tabsBeforeScroll.y);
    await page.mouse.move(0, 0);
    const scrollbar = await options.evaluate((el) => ({
      width: getComputedStyle(el, '::-webkit-scrollbar').width,
      track: getComputedStyle(el, '::-webkit-scrollbar-track').backgroundColor,
      thumb: getComputedStyle(el, '::-webkit-scrollbar-thumb').backgroundColor,
    }));
    expect(scrollbar).toEqual({ width: '6px', track: 'rgb(29, 29, 31)', thumb: 'rgb(75, 75, 75)' });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByTestId('scoped-config-search').fill('layer_height');
    await expect(options).toHaveAttribute('data-overflow-y', 'false');
    await expect(options).toHaveCSS('padding-right', '0px');
    const group = options.locator('[data-testid^="config-category-toggle-"]').first();
    const label = page.getByTestId('config-field-layer_height').locator('label');
    await expect(label).toHaveCSS('font-size', '13px');
    await expect(page.getByTestId('config-input-layer_height')).toHaveCSS('font-size', '13px');
    await expect(group).toHaveCSS('font-size', '11px');
    const gutter=page.getByTestId('config-nozzle-gutter-layer_height');
    await expect(page.getByTestId('config-nozzle-icon-layer_height')).toHaveCount(0);
    const gutterBox=(await gutter.boundingBox())!;
    expect(gutterBox.x).toBeCloseTo((await group.boundingBox())!.x + 4, 2);
    expect((await label.boundingBox())!.x).toBeCloseTo(gutterBox.x + gutterBox.width + 2, 2);
    await expect(page.getByTestId('config-input-layer_height').locator('..')).toHaveCSS('background-color', 'rgb(27, 27, 29)');
    await page.getByTestId('config-input-layer_height').fill('0.3');
    await page.getByTestId('config-input-layer_height').press('Enter');
    await expect(group).toHaveAttribute('data-local-override-highlight', 'true');
    await settings.getByRole('button', { name: 'Clear search', exact: true }).click();
    await expect(page.getByTestId('scoped-config-search')).toHaveValue('');
    await expect(page.getByTestId('scoped-config-search')).toBeFocused();
    await expect(tabs).toBeVisible();
  } finally { await app.close(); }
});

test('shows total application memory and grouped details from the status bar', async () => {
  const { app } = await launchApp({ initialTab: 'home' });
  try {
    const page = await app.firstWindow();
    const indicator = page.getByTestId('memory-indicator');
    await expect(indicator).toHaveText(/^Memory: \d/, { timeout: PRESET_READY_TIMEOUT });
    await indicator.click();
    const popup = page.getByTestId('memory-indicator-popup');
    await expect(popup).toContainText('Platform memory');
    await expect(popup).toContainText('Shared runtime diagnostics');
    await expect(popup).toContainText('Included in total');
  } finally {
    await app.close();
  }
});

test('Prepare plate controls use the session snapshot and preserve the camera', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.getByTestId('config-mode-plates').click();
    await expect(page.getByTestId('plate-controls')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });

    await page.getByTestId('plate-menu').click();
    await expect(page.getByTestId('delete-plate')).toBeDisabled();
    await page.keyboard.press('Escape');
    const readBeds = () => page.evaluate(() =>
      (window as unknown as {
        __orcaE2e?: {
          bedPlateStates?: () => Array<{
            plateId?: string;
            current: boolean;
            outOfBounds: boolean;
            position: [number, number, number];
          }>;
        };
      }).__orcaE2e?.bedPlateStates?.() ?? [],
    );
    const readModels = () => page.evaluate(() =>
      (window as unknown as { __orcaE2e?: { modelWorldCenters?: () => Array<[number, number, number]> } })
        .__orcaE2e?.modelWorldCenters?.() ?? [],
    );
    const readCamera = () => page.evaluate(() => {
      const value = (window as unknown as { __orcaE2e?: { cameraState?: () => { position: number[]; target: number[] } } }).__orcaE2e?.cameraState?.();
      if (!value) return undefined;
      const round = (n: number) => Math.round(n * 100) / 100;
      return { position: value.position.map(round), target: value.target.map(round) };
    });
    const readCameraPlanes = () => page.evaluate(() => {
      const value = (window as unknown as {
        __orcaE2e?: { cameraState?: () => { near: number; far: number } }
      }).__orcaE2e?.cameraState?.();
      return value ? { near: value.near, far: value.far } : undefined;
    });
    const clickWorld = async (point: [number, number, number]) => {
      const projected = await page.evaluate((p) =>
        (window as unknown as { __orcaE2e?: { projectWorldToScreen?: (q: [number, number, number]) => { x: number; y: number } | null } })
          .__orcaE2e?.projectWorldToScreen?.(p) ?? null,
        point,
      );
      expect(projected).not.toBeNull();
      const canvas = page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]');
      const box = await canvas.boundingBox();
      if (!box || !projected) throw new Error('viewport projection is unavailable');
      await page.mouse.click(box.x + projected.x, box.y + projected.y);
    };

    // Prepare owns the grid. Preview keeps its original single fallback bed
    // and never exposes a plate-selection click target.
    await page.locator('#app-tab-preview').click();
    await expect.poll(readBeds).toHaveLength(1);
    await page.locator('#app-tab-prepare').click();
    await page.getByTestId('config-mode-plates').click();
    await expect(page.getByTestId('plate-controls')).toBeVisible();
    await expect.poll(readBeds).toHaveLength(1);

    // Load the first model while Plate 1 is current so the later model click
    // is explicitly a non-current-model interaction.
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled();
    await expect.poll(readModels).not.toHaveLength(0);

    await expect.poll(readCamera).not.toBeUndefined();
    const cameraBefore = await readCamera();
    await clickPlateControl(page, 'add-plate');
    await expectCurrentPlate(page, 'Plate 2', 2);
    await page.getByTestId('config-mode-plates').click();
    await page.getByTestId('plate-menu').click();
    await expect(page.getByTestId('delete-plate')).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect.poll(readCamera).toEqual(cameraBefore);

    // Empty-bed clicks are real viewport interactions. They select either
    // non-current plate while preserving the camera, whereas clicking the
    // model on Plate 1 only changes model selection and never changes plate.
    await clickWorld([110, 110, 0]);
    await expectCurrentPlate(page, 'Plate 1', 2);
    await clickWorld([350, 110, 0]);
    await expectCurrentPlate(page, 'Plate 2', 2);
    const modelCenter = (await readModels())[0];
    if (!modelCenter) throw new Error('model center is unavailable');
    await clickWorld(modelCenter);
    await expect.poll(() => page.evaluate(() =>
      (window as unknown as { __orcaE2e?: { selectionInstanceCount?: () => number } }).__orcaE2e?.selectionInstanceCount?.() ?? 0,
    )).toBeGreaterThan(0);
    await expectCurrentPlate(page, 'Plate 2', 2);
    await expect.poll(readCamera).toEqual(cameraBefore);

    await clickPlateControl(page, 'add-plate');
    await expectCurrentPlate(page, 'Plate 3', 3);
    const bedsBeforeReflow = await readBeds();
    expect(bedsBeforeReflow.map((bed) => bed.position.slice(0, 2))).toEqual([[0, 0], [240, 0], [0, -240]]);
    // Add a model to Plate 3 so deleting the middle plate must move its
    // authoritative world coordinates along with the reflowed bed.
    await page.getByTestId('btn-add-model').click();
    await expect.poll(readModels).toHaveLength(8);
    const modelsBeforeReflow = await readModels();
    const secondObjectModels = modelsBeforeReflow.slice(4);
    expect(secondObjectModels[0]?.[1]).toBeLessThan(modelsBeforeReflow[0]?.[1] ?? 0);
    await clickWorld([350, 110, 0]);
    await expectCurrentPlate(page, 'Plate 2', 3);
    await clickPlateControl(page, 'delete-plate');
    await expectCurrentPlate(page, 'Plate 2', 2);
    await expect.poll(readBeds).toHaveLength(2);
    const bedsAfterReflow = await readBeds();
    expect(bedsAfterReflow.map((bed) => bed.position.slice(0, 2))).toEqual([[0, 0], [240, 0]]);
    await expect.poll(readModels).toEqual([
      ...modelsBeforeReflow.slice(0, 4),
      ...secondObjectModels.map(([x, y, z]) => [x + 240, y + 240, z]),
    ]);
    await expect.poll(readCamera).toEqual(cameraBefore);

    // Exercise the runtime limit through the actual host UI, not just the
    // pure control predicate: the authoritative snapshot reaches Plate 36
    // and the Add control is disabled at the limit.
    for (let count = 3; count <= 36; count += 1) {
      await clickPlateControl(page, 'add-plate');
      await expectCurrentPlate(page, `Plate ${count}`, count);
    }
    await page.getByTestId('config-mode-plates').click();
    await expect(page.getByTestId('add-plate')).toBeDisabled();
    await expectCurrentPlate(page, 'Plate 36', 36);
    const listScroll = page.getByTestId('configuration-plate-list-scroll');
    const panel = page.getByTestId('scoped-configuration-panel');
    const panelBox = (await panel.boundingBox())!;
    const listBox = (await listScroll.boundingBox())!;
    const optionsBox = (await page.getByTestId('plate-options-section').boundingBox())!;
    expect(optionsBox.height).toBeLessThanOrEqual((panelBox.y + panelBox.height - listBox.y) / 2 + 1);
    expect(listBox.y + listBox.height).toBeLessThan(optionsBox.y);
    expect(listBox.y + listBox.height).toBeGreaterThan(panelBox.y + panelBox.height / 2);
    expect(await listScroll.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    const toolbarBox = (await page.getByTestId('plate-controls').boundingBox())!;
    await listScroll.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    expect((await page.getByTestId('plate-controls').boundingBox())!.y).toBe(toolbarBox.y);
    expect(await listScroll.evaluate((el) => Number.parseFloat(getComputedStyle(el).borderBottomWidth))).toBeGreaterThan(0);
    const clipping = await readCameraPlanes();
    expect(clipping).toBeDefined();
    expect(clipping!.near).toBeGreaterThan(0);
    expect(clipping!.far).toBeGreaterThanOrEqual(2000);
    expect(clipping!.far).toBeGreaterThan(clipping!.near);
  } finally {
    await app.close();
  }
});

async function selectStableRealPrinter(page: Page): Promise<void> {
  await selectFixturePrinter(page, PRINTER_PROFILE);
}

/** Model bounds reflect the local draft until the Worker publishes the settled transform. */
async function commitTransform(page: Page, action: () => Promise<unknown>): Promise<void> {
  const historyRevision = () => page.evaluate(() => {
    const status = (window as unknown as {
      __orcaE2e?: { historyNativeStatus?: () => { revision: number } | null };
    }).__orcaE2e?.historyNativeStatus?.();
    if (!status) throw new Error('native history status unavailable');
    return status.revision;
  });
  const beforeRevision = await historyRevision();
  await action();
  await expect.poll(historyRevision).toBeGreaterThan(beforeRevision);
}

/** Select a mock instance once the model's mock volumes are live (the Slice
 *  button enables on modelLoaded, which can precede the async mesh fetch, so a
 *  bare selectMockInstance can race the GL volume collection. It also waits
 *  for an in-flight project mutation to finish its final scene reset. */
async function selectMockInstance(page: Page, instanceIdx: number, additive = false): Promise<void> {
  await expect.poll(() => page.evaluate(([idx, add]) =>
    (window as unknown as {
      __orcaE2e?: { selectMockInstance?: (idx: number, additive?: boolean) => boolean };
    }).__orcaE2e?.selectMockInstance?.(idx, add) ?? false,
    [instanceIdx, additive] as [number, boolean],
  )).toBe(true);
}

/** Rendered aggregate selection-box brackets (mock builds only). */
function selectionBoxWorldSegments(page: Page) {
  return page.evaluate(() =>
    (window as unknown as {
      __orcaE2e?: {
        selectionBoxWorldSegments?: () => {
          min: [number, number, number];
          max: [number, number, number];
          segmentCount: number;
        } | null;
      };
    }).__orcaE2e?.selectionBoxWorldSegments?.() ?? null,
  );
}

test('camera orbits the selection or current plate without reframing and retains damping', async () => {
  test.skip(REAL, 'shared camera wiring uses deterministic mock instance geometry');
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.getByTestId('btn-add-model').click();
    await selectMockInstance(page, 0);
    await selectMockInstance(page, 1, true);
    const camera = () => page.evaluate(() => (window as any).__orcaE2e.cameraState() as {
      position: number[]; quaternion: number[]; target: number[];
    });
    const project = (point: number[]) => page.evaluate(p =>
      (window as any).__orcaE2e.projectWorldToScreen(p) as { x: number; y: number }, point);
    const canvas = page.locator('canvas[data-engine^="three.js"]');
    const box = (await canvas.boundingBox())!;
    const start = { x: box.x + box.width * 0.6, y: box.y + 90 };
    const settle = async () => {
      let previous = '', repeats = 0;
      await expect.poll(async () => {
        const pose = JSON.stringify((await camera()).position.map(n => Math.round(n * 1000)));
        repeats = pose === previous ? repeats + 1 : 0; previous = pose;
        return repeats;
      }, { intervals: [100], timeout: 10_000 }).toBeGreaterThanOrEqual(3);
    };
    const orbit = async (pivot: number[]) => {
      const before = await project(pivot), pose = await camera();
      await page.mouse.move(start.x, start.y); await page.mouse.down();
      await page.mouse.move(start.x + 55, start.y + 20, { steps: 4 });
      await page.mouse.up();
      const released = await camera();
      const frames = await page.evaluate(async p => {
        const values: Array<{ point: { x: number; y: number }; quaternion: number[] }> = [];
        for (let i = 0; i < 8; ++i) {
          await new Promise(requestAnimationFrame);
          const probe = (window as any).__orcaE2e;
          values.push({ point: probe.projectWorldToScreen(p), quaternion: probe.cameraState().quaternion });
        }
        return values;
      }, pivot);
      expect(released.quaternion).not.toEqual(pose.quaternion);
      expect(frames.at(-1)!.quaternion).not.toEqual(released.quaternion);
      await settle();
      frames.push({ point: await project(pivot), quaternion: (await camera()).quaternion });
      for (const frame of frames) {
        expect(frame.point.x).toBeCloseTo(before.x, 2); expect(frame.point.y).toBeCloseTo(before.y, 2);
      }
    };
    // Deliberately pan first: assigning selectionPivot to controls.target
    // would recenter here and fail the projected-position assertion.
    await page.mouse.move(start.x, start.y); await page.mouse.down({ button: 'right' });
    await page.mouse.move(start.x + 70, start.y - 25, { steps: 4 }); await page.mouse.up({ button: 'right' }); await settle();
    const selection = await page.evaluate(() => (window as any).__orcaE2e.selectionPivotWorld() as number[]);
    await orbit(selection);
    await page.getByTestId('viewport').focus(); await page.keyboard.press('Escape');
    const beforePlate = await camera();
    await clickPlateControl(page, 'add-plate'); await expectCurrentPlate(page, 'Plate 2', 2);
    // OrbitControls may consume a subpixel damping tail on the extra frames
    // caused by the plate UI. A plate change must not reframe the scene.
    const afterPlate = await camera();
    for (const key of ['position', 'target', 'quaternion'] as const) {
      afterPlate[key].forEach((n, i) => expect(n).toBeCloseTo(beforePlate[key][i], key === 'quaternion' ? 4 : 2));
    }
    const plateCenter = await page.evaluate(() => {
      const bed = (window as any).__orcaE2e.bedPlateStates().find((bed: any) => bed.current);
      return [bed.position[0] + (bed.bounds.minX + bed.bounds.maxX) / 2,
        bed.position[1] + (bed.bounds.minY + bed.bounds.maxY) / 2, 0];
    });
    await orbit(plateCenter);
    // Retained Prepare selection must not pull Preview's orbit to another plate.
    await selectMockInstance(page, 0);
    await page.locator('#app-tab-preview').click(); await settle();
    await orbit(plateCenter);
  } finally { await app.close(); }
});

test('native G-code Save As receives generated suggestion and supports cancellation before saving', async () => {
  const { app, exportPath } = await launchApp({ nativeSaveDialog: true });
  try {
    await app.evaluate(({ dialog }, filePath) => {
      const state = { calls: [] as Array<{ defaultPath?: string; filters?: unknown }> };
      (globalThis as unknown as { gcodeSaveTest: typeof state }).gcodeSaveTest = state;
      dialog.showSaveDialog = (async (_window: unknown, options: { defaultPath?: string; filters?: unknown }) => {
        state.calls.push(options);
        return state.calls.length === 1 ? { canceled: true } : { canceled: false, filePath };
      }) as typeof dialog.showSaveDialog;
    }, exportPath);
    const page = await app.firstWindow();
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled();
    await page.getByTestId('btn-slice').click();
    await selectGcodeOutput(page, 'export', { timeout: 120_000 });
    await expect(page.getByTestId('btn-export')).toBeEnabled({ timeout: 120_000 });
    await page.getByTestId('btn-export').click();
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { gcodeSaveTest: { calls: unknown[] } }).gcodeSaveTest.calls.length)).toBe(1);
    expect(existsSync(exportPath)).toBe(false);
    await expect(page.getByTestId('btn-export')).toBeEnabled();
    await page.getByTestId('btn-export').click();
    await expect.poll(() => existsSync(exportPath)).toBe(true);
    const calls = await app.evaluate(() => (globalThis as unknown as { gcodeSaveTest: { calls: Array<{ defaultPath: string; filters: unknown }> } }).gcodeSaveTest.calls);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.defaultPath).toMatch(/^[^/\\]+\.gcode$/);
      expect(call.filters).toEqual([{ name: 'G-code', extensions: ['gcode'] }]);
    }
    expect(readFileSync(exportPath, 'utf8')).toContain(';');
  } finally { await app.close(); }
});

test('full v1 flow: add models → slice → preview → export gcode', async ({}, testInfo) => {
  const projectSavePath = REAL ? join(mkdtempSync(join(tmpdir(), 'orca-real-flow-')), 'saved-cube.3mf') : undefined;
  if (REAL) {
    const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
    const artifacts: Record<string, string> = {};
    for (const name of ['orca_slice.js', 'orca_slice.wasm', 'orca_slice.data']) {
      const expected = hash(resolve(DESKTOP_ROOT, '../../packages/slicer-wasm/out/threaded', name));
      expect(hash(resolve(DESKTOP_ROOT, 'src/renderer/public/wasm/threaded', name))).toBe(expected);
      expect(hash(resolve(DESKTOP_ROOT, 'out/renderer/wasm/threaded', name))).toBe(expected);
      artifacts[name] = expected;
    }
    console.log('[real-flow-artifacts]', JSON.stringify({ variant: 'threaded', artifacts }));
  }
  const { app, exportPath } = await launchApp({ projectSavePath, isolatePrinterServices: REAL });
  let editedLayerHeight = '';
  let savedProjectByteLength = 0;
  let tracingStarted = false;
  try {
    if (REAL) {
      await app.context().tracing.start({ screenshots: true, snapshots: true, sources: true });
      tracingStarted = true;
    }
    const page = await app.firstWindow();
    const diag = attachRendererDiagnostics(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    try {

    if (REAL) {
      await expect.poll(() => page.evaluate(() => (window as unknown as {
        orca: import('../src/shared/ipc').ElectronBridge;
      }).orca.bambu.read('account.state'))).toMatchObject({ status: 'unavailable' });
    }

    // App ready: settings panel rendered from bridge metadata (mock presets).
    // Real mode: the module fetches the ~90 MB preload bundle, instantiates
    // wasm64 and parses the full vendor preset tree (6k+ filaments) before
    // the first get_presets answers — that has exceeded 30 s on shared CI
    // runners while finishing locally in ~20 s (run 10, e2e-real line 98).
    await expect(page.getByTestId('preset-select')).toBeVisible({
      timeout: PRESET_READY_TIMEOUT,
    });
    await expect(page.getByTestId('slicer-status')).toHaveText('Ready');

    // Preset picker (popup style, base-mira): the trigger is a button showing
    // the current value; opening shows a searchable popup; typing filters the
    // list; picking updates the trigger and the real bridge selection. The
    // mock starts on the X1 Carbon — switch to a known printer to prove a
    // change. The profile can be overridden for real-model regression runs.
    await selectStableRealPrinter(page);

    // The canvas reaches the chrome edges; the inset control frame preserves
    // floating-control positions and keeps the selector square.
    const viewportBox = await page.getByTestId('viewport').boundingBox();
    const actionBox = await page.getByTestId('btn-slice').boundingBox();
    const statsBox = await page.locator('.scene-stats').boundingBox();
    expect(viewportBox).not.toBeNull();
    expect(actionBox).not.toBeNull();
    expect(statsBox).not.toBeNull();
    expect(actionBox!.width).toBe(150);
    expect(actionBox!.x - viewportBox!.x).toBeCloseTo(4, 0);
    expect(actionBox!.y - viewportBox!.y).toBeCloseTo(4, 0);
    if (await page.getByTestId('output-mode-select').isVisible()) {
      await page.getByTestId('output-mode-select').click();
      await expect(page.getByRole('menuitemradio', { name: /^(Export|Send|Send & Print)$/ })).toHaveCount(0);
      await page.keyboard.press('Escape');
    }
    expect(statsBox!.x + statsBox!.width).toBeCloseTo(viewportBox!.x + viewportBox!.width - 4, 0);
    expect(statsBox!.y).toBeCloseTo(viewportBox!.y + 4, 0);

    const titlebarBox = await page.getByTestId('titlebar').boundingBox();
    const sidebarBox = await page.locator('#app-panel-workspace aside:not(#preview-sidebar)').boundingBox();
    const footerBox = await page.locator('footer').boundingBox();
    expect(viewportBox!.y).toBeCloseTo(titlebarBox!.y + titlebarBox!.height, 0);
    expect(viewportBox!.x).toBeCloseTo(sidebarBox!.x + sidebarBox!.width, 0);
    expect(viewportBox!.x + viewportBox!.width).toBeCloseTo(await page.evaluate(() => innerWidth), 0);
    expect(viewportBox!.y + viewportBox!.height).toBeCloseTo(footerBox!.y, 0);
    const surfaces = await page.evaluate(() => {
      const viewport = document.querySelector('[data-testid="viewport"]')!;
      const style = getComputedStyle(viewport.parentElement!);
      const shell = document.querySelector('[data-testid="titlebar"]')!.parentElement!;
      return { border: style.borderTopWidth, radius: style.borderTopLeftRadius, background: getComputedStyle(shell).backgroundColor };
    });
    expect(surfaces).toEqual({ border: '0px', radius: '0px', background: 'rgb(84, 84, 90)' });
    const resizer = page.getByTestId('sidebar-resizer');
    await resizer.hover();
    expect(await resizer.evaluate(el => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
    await resizer.focus();
    expect(await resizer.evaluate(el => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
    await resizer.press('ArrowRight');
    const resizedSidebar = await page.locator('#app-panel-workspace aside:not(#preview-sidebar)').boundingBox();
    expect(resizedSidebar!.width).toBeGreaterThan(sidebarBox!.width);
    await resizer.press('ArrowLeft');

    // Slice gated until a model is loaded.
    await expect(page.getByTestId('btn-slice')).toBeDisabled();
    await expect(page.getByTestId('btn-export')).toHaveCount(0);

    // Add model(s). ORCA_E2E returns MODEL_PATH for every dialog request;
    // MODEL_COUNT makes a local multi-model regression reproducible without
    // adding a large user model to the repository.
    for (let i = 0; i < MODEL_COUNT; i += 1) {
      await page.getByTestId('btn-add-model').click();
    }
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });

    if (REAL) {
      // Commit through the ordinary settings UI, then prove native Undo/Redo
      // restores that value before the existing slice and Preview journey.
      await page.getByTestId('config-mode-project').click();
      await page.getByTestId('config-page-Quality').click();
      const layerHeight = page.getByTestId('config-input-layer_height');
      await expect(layerHeight).toBeVisible();
      const originalHeight = await layerHeight.inputValue();
      editedLayerHeight = originalHeight === '0.21' ? '0.22' : '0.21';
      await layerHeight.fill(editedLayerHeight);
      await layerHeight.press('Enter');
      await expect(layerHeight).toHaveValue(editedLayerHeight);
      await page.getByTestId('history-undo').click();
      await expect(layerHeight).toHaveValue(originalHeight);
      await page.getByTestId('history-redo').click();
      await expect(layerHeight).toHaveValue(editedLayerHeight);
    }

    // Sharp edges must not interpolate shared vertex normals across faces.
    await expect.poll(() => page.evaluate(() => {
      const materials = (window as unknown as { __orcaE2e?: {
        modelMaterialColours?: () => Array<{ flatShading: boolean }>;
      } }).__orcaE2e?.modelMaterialColours?.() ?? [];
      return materials.length > 0 && materials.every(material => material.flatShading);
    })).toBe(true);

    // Slice → status flips to Sliced, preview + scrubber appear, export unlocks.
    if (!REAL) {
      await page.getByTestId('arrange-menu').click();
      await page.getByTestId('arrange-all').click();
      const stack = page.getByTestId('workspace-notifications');
      const arrangement = stack.getByTestId('arrangement-status');
      await expect(arrangement).toContainText('Arrangement complete');
      await expect(arrangement).toContainText('parked outside plates');
      await expect(arrangement).toHaveCount(1);
      await expect(arrangement.locator('[role="progressbar"]')).toHaveCount(0);
      const notificationBox = await stack.boundingBox();
      const sliceBox = await page.getByTestId('btn-slice').boundingBox();
      expect(notificationBox!.x).toBeCloseTo(sliceBox!.x, 0);
      expect(notificationBox!.y).toBeCloseTo(sliceBox!.y + sliceBox!.height + 4, 0);
      expect(notificationBox!.width).toBeCloseTo(320, 0);
      expect(await arrangement.evaluate(el => !!el.closest('fieldset[disabled]'))).toBe(false);
      await page.locator('#app-tab-home').click();
      await expect(stack).toBeHidden();
      await page.locator('#app-tab-prepare').click();
      await expect(arrangement).toBeVisible();
      await stack.hover();
      await arrangement.getByRole('button', { name: 'Dismiss notification' }).click();
      await expect(arrangement).toHaveCount(0);
    }
    await page.getByTestId('btn-slice').click();
    if (REAL) {
      // The threaded progress mailbox is polled by the renderer while the
      // module worker is busy in orc_slice. A real multi-model slice lasts
      // long enough to prove the status bar receives an in-flight update.
      await expect(page.getByTestId('slicer-progress')).toBeVisible();
      await expect.poll(async () => Number(await page.getByTestId('slicer-progress').getAttribute('data-progress')))
        .toBeGreaterThan(0);
    }
    await expect(page.getByTestId('slicer-status')).toHaveText('Sliced', { timeout: 60_000 });
    // The native SegmentTemplate renderer is the sole preview backend. A
    // capability/context failure is surfaced as an explicit diagnostic.
    await expect.poll(() => page.evaluate(() => {
      const hooks = (window as unknown as {
        __orcaE2e?: {
          gpuStreamingStatus?: () => string;
          gpuStreamingDiagnostic?: () => { reason?: string } | null;
        };
      }).__orcaE2e;
      const status = hooks?.gpuStreamingStatus?.();
      return status === 'ready' || (status === 'unavailable' && Boolean(hooks?.gpuStreamingDiagnostic?.()?.reason));
    }), { timeout: 20_000 }).toBe(true);
    await expect(page.getByTestId('viewport')).toBeVisible();
    await expect(page.getByTestId('layer-scrubber')).toBeVisible({ timeout: SLICE_RESULT_TIMEOUT });
    await expect(page.getByTestId('btn-send-and-print')).toBeEnabled();
    const selectorBox = await page.getByTestId('output-mode-select').boundingBox();
    expect(selectorBox).not.toBeNull();
    expect(selectorBox!.width).toBeCloseTo(28, 3);
    expect(selectorBox!.height).toBeCloseTo(28, 3);
    await page.getByTestId('output-mode-select').click();
    await expect(page.getByRole('menuitemradio', { name: /^(Export|Send|Send & Print)$/ })).toHaveText(['Send & Print', 'Send', 'Export']);
    await expect(page.getByRole('menuitemradio', { name: 'Send & Print', exact: true })).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('menuitemradio', { name: 'Export', exact: true }).click();
    await expect(page.getByTestId('btn-export')).toBeEnabled();

    // Slim cross-line thumbs must remain hit-testable outside the track.
    const thumbFullyVisible = await page
      .getByTestId('layer-scrubber')
      .evaluate((el) => {
        const thumb = el.querySelector('input[type="range"]')?.parentElement;
        if (!thumb) return false;
        const r = thumb.getBoundingClientRect();
        return (
          r.width === 22 &&
          r.height === 1 &&
          thumb.contains(document.elementFromPoint(r.x + 1, r.y + r.height / 2)) &&
          thumb.contains(document.elementFromPoint(r.right - 1, r.y + r.height / 2))
        );
      });
    expect(thumbFullyVisible).toBe(true);

    // Preview controls and layer selection survive leaving the workspace;
    // retaining only the outer sidebar/canvas would miss projection teardown.
    const previewControls = await page.evaluateHandle(() => [
      '[data-testid="layer-scrubber"]', '[data-testid="preview-controls"]',
    ].map((selector) => ({ selector, node: document.querySelector(selector) })));
    const layerEnd = page.getByTestId('layer-scrubber').locator('input[type="range"]').nth(1);
    const originalLayer = await layerEnd.inputValue();
    await layerEnd.focus();
    await layerEnd.press('ArrowDown');
    const retainedLayer = await layerEnd.inputValue();
    expect(retainedLayer).not.toBe(originalLayer);
    for (const tab of ['home', 'device'] as const) {
      await page.locator(`#app-tab-${tab}`).click();
      expect(await previewControls.evaluate((elements) => elements.every(({ selector, node }) =>
        node !== null && node.isConnected && document.querySelector(selector) === node))).toBe(true);
    }
    await page.locator('#app-tab-preview').click();
    await expect(page.getByTestId('layer-scrubber')).toBeVisible();
    await expect(layerEnd).toHaveValue(retainedLayer);
    expect(await previewControls.evaluate((elements) => elements.every(({ selector, node }) =>
      node !== null && document.querySelector(selector) === node))).toBe(true);
    await previewControls.dispose();
    // Restore the original range before the existing rendering assertions.
    await layerEnd.press('End');

    // Export → file on disk with the expected gcode contents.
    await page.getByTestId('btn-export').click();
    await expect.poll(() => existsSync(exportPath), { timeout: 30_000 }).toBe(true);
    // writeFile creates the destination before its asynchronous write finishes.
    // Export unlocks only after the host save promise resolves.
    await expect(page.getByTestId('btn-export')).toBeEnabled({ timeout: 30_000 });
    const gcode = readFileSync(exportPath, 'utf8');
    if (REAL) {
      expect(gcode).toContain('G1'); // real module: extruder moves
      expect(gcode).not.toContain('; mock gcode');
    } else {
      expect(gcode).toContain('; mock gcode (unit-test fixture)');
    }

    // Layer scrubber must invalidate the demand-mode frame: scrubbing from
    // layer 0 to the last layer changes the rendered canvas pixels (the
    // toolpath draw range follows the layer — ToolpathLines calls
    // invalidate() after setDrawRange). Clip the screenshot to the canvas
    // region ABOVE the scrubber overlay: the overlay is positioned over the
    // canvas, so a plain canvas-element screenshot would include its changing
    // label/thumb and pass even if the GL view never redrew.
    const canvas = page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]');
    const box = await canvas.boundingBox();
    if (!box) throw new Error('viewport canvas has no bounding box');
    const glRegion = { x: box.x, y: box.y, width: box.width, height: Math.max(0, box.height - 130) };
    const shot = () => page.screenshot({ clip: glRegion });
    const layer0Shot = await shot();
    // Base UI thumb = div wrapper + native input[type=range] (visually hidden,
    // full thumb size); the input owns keydown handling incl. Home/End.
    // The layer scrubber is a dual-value slider.  This assertion intentionally
    // moves the lower/start thumb to the last layer, matching the original
    // single-thumb scrubber behavior.
    await page.getByTestId('layer-scrubber').locator('input[type="range"]').nth(0).focus();
    await page.keyboard.press('End');
    await expect
      .poll(async () => (await shot()).equals(layer0Shot), { timeout: 10_000 })
      .toBe(false);

    // Drag must invalidate the demand-mode frame while the pointer is held:
    // the click at the canvas center is the projection of the mock cube's
    // corner vertex (the cube spans [0,20]³ at the origin) — a degenerate
    // hit at best — so the held drag is usually an orbit (camera rotates,
    // pixels change), or a gizmo free-move / body drag if the corner click
    // did select. Either way the assertion is pixels changed before
    // release; the move-gizmo test below covers the gizmo/body mechanics
    // in detail.
    const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await page.mouse.click(center.x, center.y);
    const beforeDrag = await shot();
    await page.mouse.down();
    await page.mouse.move(center.x + 80, center.y, { steps: 6 });
    await expect
      .poll(async () => (await shot()).equals(beforeDrag), { timeout: 10_000 })
      .toBe(false);
    await page.mouse.up();

    // A right-button scene drag is camera panning, not a context-menu
    // gesture, regardless of whether contextmenu arrives on press or release.
    const rightDragStart = { x: box.x + box.width - 120, y: box.y + 40 };
    await page.mouse.move(rightDragStart.x, rightDragStart.y);
    await page.mouse.down({ button: 'right' });
    await page.mouse.move(rightDragStart.x + 50, rightDragStart.y, { steps: 4 });
    await page.mouse.up({ button: 'right' });
    await expect(page.getByTestId('ctx-menu')).toBeHidden();

    if (projectSavePath) {
      // Wait for the completed host save before inspecting the native 3MF;
      // destination existence alone can precede the final close/rename.
      const save = page.getByTestId('titlebar-save-project');
      await expect(save).toBeEnabled();
      await save.click();
      await expect(save).toBeDisabled({ timeout: 30_000 });
      await expect(page.getByTestId('titlebar-project-name')).toHaveText('saved-cube');
      const bytes = readFileSync(projectSavePath);
      savedProjectByteLength = bytes.byteLength;
      const entries = unzipSync(bytes);
      expect(entries['3D/3dmodel.model'].byteLength).toBeGreaterThan(0);
      const savedConfig = JSON.parse(new TextDecoder().decode(entries['Metadata/project_settings.config']));
      expect(Number(savedConfig.layer_height)).toBe(Number(editedLayerHeight));
    }

    // Clear Scene now lives in the scene context menu: right-click empty
    // space is suppressed in Preview, so switch back to Prepare first. It
    // resets the model and invalidates the finished export.
    const emptySpace = { x: box.x + box.width - 40, y: box.y + 80 };
    await page.mouse.click(emptySpace.x, emptySpace.y, { button: 'right' });
    await expect(page.getByTestId('ctx-menu')).toBeHidden();
    await page.locator('#app-tab-prepare').click();
    await expect(page.locator('#app-panel-workspace')).toHaveAttribute('aria-hidden', 'false');
    await page.mouse.click(emptySpace.x, emptySpace.y, { button: 'right' });
    await expect(page.getByTestId('ctx-menu')).toBeVisible();
    await page.getByTestId('btn-clear-scene').click();
    await expect(page.getByTestId('btn-slice')).toBeDisabled();
    await expect(page.getByTestId('btn-export')).toHaveCount(0);
    if (projectSavePath) {
      // Only the existing test file-dialog override changes in the host;
      // project loading, dirty protection and settings stay on the UI path.
      await app.evaluate((_, path) => { process.env.ORCA_E2E_MODEL = path; }, projectSavePath);
      await openProjectMenu(page, app);
      await page.getByTestId('project-dirty-dont-save').click();
      await waitForProjectLoad(page);
      await expect.poll(() => page.evaluate(() => (window as unknown as {
        __orcaE2e?: { projectLoadEvidence?: () => unknown };
      }).__orcaE2e?.projectLoadEvidence?.()), { timeout: 300_000 }).toMatchObject({
        receipt: { sourceDisplayName: basename(projectSavePath), sourceByteLength: savedProjectByteLength,
          commitRoute: 'load-project', nativeResult: { ok: true, mode: 'project', objects: MODEL_COUNT } },
        session: { hasContent: true, scope: 'project', hasLocation: true },
      });
      await expect(page.getByTestId('btn-slice')).toBeEnabled();
      await expect(page.getByTestId('titlebar-save-project')).toBeDisabled();
      await page.getByTestId('config-mode-scoped').click();
      await expect(page.getByTestId('object-list').getByTestId(/^object-\d+$/)).toHaveCount(MODEL_COUNT);
      await page.getByTestId('config-mode-project').click();
      await page.getByTestId('config-page-Quality').click();
      await expect(page.getByTestId('config-input-layer_height')).toHaveValue(editedLayerHeight);
      const screenshot = testInfo.outputPath('reopened-project.png');
      await page.screenshot({ path: screenshot });
      await testInfo.attach('reopened-project', { path: screenshot, contentType: 'image/png' });
    }
    } catch (err) {
      await diag.dump();
      throw err;
    }
  } finally {
    if (tracingStarted) {
      try {
        const trace = testInfo.outputPath('electron-context-trace.zip');
        await app.context().tracing.stop({ path: trace });
        await testInfo.attach('electron-context-trace', { path: trace, contentType: 'application/zip' });
      } catch (error) {
        // Evidence cleanup must not replace a failure from the actual journey.
        console.warn('[real-flow-trace]', String(error));
      }
    }
    await app.close();
  }
});

test('shared titlebar history supports buttons, shortcuts, menu jumps, and native input undo', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    const undo = page.getByTestId('history-undo');
    const redo = page.getByTestId('history-redo');
    await expect(undo).toBeDisabled();
    await expect(redo).toBeDisabled();

    await page.getByTestId('btn-add-model').click();
    await expect(undo).toBeEnabled({ timeout: 30_000 });
    await expect(undo).toHaveText('');
    await expect(undo).toHaveAttribute('aria-label', /^Undo /);

    // Project history is an editing operation: it remains intact but cannot
    // be invoked through buttons or global shortcuts outside Prepare.
    await page.locator('#app-tab-preview').click();
    await expect(undo).toBeDisabled();
    await page.keyboard.press('Control+z');
    await expect(undo).toBeDisabled();
    await page.locator('#app-tab-prepare').click();
    await expect(undo).toBeEnabled({ timeout: 30_000 });

    // A focused settings editor keeps the browser's native text undo.
    const layerHeight = page.locator('#layer_height');
    if (await layerHeight.count()) {
      const before = await layerHeight.inputValue();
      await layerHeight.fill('0.21');
      await layerHeight.press('Control+z');
      await expect(layerHeight).toHaveValue(before);
    }

    await undo.click();
    await expect(page.getByTestId('btn-slice')).toBeDisabled();
    await page.keyboard.press('Control+y');
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });

    // Build a branch whose retained predecessor still has two models and two
    // plates. Selection, blank deselection, and plate switching are real
    // Prepare interactions; none may consume the redo for the third model.
    await page.getByTestId('btn-add-model').click();
    await clickPlateControl(page, 'add-plate');
    await expectCurrentPlate(page, 'Plate 2', 2);
    await page.getByTestId('btn-add-model').click();
    await page.getByTestId('config-mode-scoped').click();
    const objectRows = page.getByTestId('object-list')
      .locator('div[data-testid^="object-"]:not([data-testid="object-list"])');
    await expect(objectRows).toHaveCount(3, { timeout: 30_000 });
    await expect(undo).toBeEnabled({ timeout: 30_000 });
    await undo.click();
    await expect(objectRows).toHaveCount(2, { timeout: 30_000 });
    await expect(redo).toBeEnabled();

    const selectedInstances = () => page.evaluate(() =>
      (window as unknown as { __orcaE2e?: { selectionInstanceCount?: () => number } })
        .__orcaE2e?.selectionInstanceCount?.() ?? 0,
    );
    const clickWorld = async (point: [number, number, number]) => {
      const projected = await page.evaluate((p) =>
        (window as unknown as {
          __orcaE2e?: { projectWorldToScreen?: (q: [number, number, number]) => { x: number; y: number } | null };
        }).__orcaE2e?.projectWorldToScreen?.(p) ?? null,
        point,
      );
      const canvas = page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]');
      const box = await canvas.boundingBox();
      if (!box || !projected) throw new Error('viewport projection is unavailable');
      await page.mouse.click(box.x + projected.x, box.y + projected.y);
    };

    await objectRows.first().click();
    await expect.poll(selectedInstances).toBeGreaterThan(0);
    await expect(redo).toBeEnabled();

    await clickWorld([350, 110, 0]);
    await expect.poll(selectedInstances).toBe(0);
    await expectCurrentPlate(page, 'Plate 2', 2);
    await expect(redo).toBeEnabled();

    await clickWorld([110, 110, 0]);
    await expectCurrentPlate(page, 'Plate 1', 2);
    // The plate button is disabled while the authoritative switch is pending.
    // Waiting for it flushes the old selection/plate history queue as well, so
    // this assertion deterministically fails if context navigation killed Redo.
    await page.getByTestId('config-mode-plates').click();
    await expect(page.getByTestId('add-plate')).toBeEnabled();
    await expect(redo).toBeEnabled();

    await redo.click();
    await expect(objectRows).toHaveCount(3, { timeout: 30_000 });
    await expectCurrentPlate(page, 'Plate 2', 2);

    // One directional-menu command can cross the retained Add Model and Add
    // Plate entries. The Worker receives the selected opaque entry ID rather
    // than a sequence of renderer-side button clicks.
    await page.getByTestId('history-undo').click({ button: 'right' });
    const undoEntries = page.getByTestId(/history-undo-entry-/);
    await expect(undoEntries).toHaveCount(4);
    await undoEntries.last().click();
    await expect(objectRows).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByTestId('history-restore-error')).toHaveCount(0);

    await page.getByTestId('history-redo').click({ button: 'right' });
    const redoEntries = page.getByTestId(/history-redo-entry-/);
    await expect(redoEntries).toHaveCount(4);
    await redoEntries.last().click();
    await expect(objectRows).toHaveCount(3, { timeout: 30_000 });
    await expectCurrentPlate(page, 'Plate 2', 2);
  } finally {
    await app.close();
  }
});

test('undoes the first Cube added after an empty-scene Add Plate', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.getByTestId('config-mode-scoped').click();
    const objectRows = page.getByTestId('object-list')
      .locator('div[data-testid^="object-"]:not([data-testid="object-list"])');
    await clickPlateControl(page, 'add-plate');
    await expectCurrentPlate(page, 'Plate 2', 2);
    await page.getByTestId('btn-add-model').click();
    await expect(objectRows).toHaveCount(1, { timeout: 30_000 });

    const restoreCounts = () => page.evaluate(() => {
      const diagnostics = (window as unknown as {
        __orcaE2e?: { historyDiagnostics?: () => {
          app: { directRestore: { count: number }; fullRestore: { count: number }; fullRestoreModelReloads: number };
        } };
      }).__orcaE2e?.historyDiagnostics?.();
      return diagnostics ? {
        direct: diagnostics.app.directRestore.count,
        full: diagnostics.app.fullRestore.count,
        fullModelReloads: diagnostics.app.fullRestoreModelReloads,
      } : null;
    });
    const beforeUndo = await restoreCounts();
    expect(beforeUndo).not.toBeNull();

    await page.getByTestId('history-undo').click();
    await expect(objectRows).toHaveCount(0, { timeout: 30_000 });
    await expectCurrentPlate(page, 'Plate 2', 2);
    await expect(page.getByTestId('history-restore-error')).toHaveCount(0);
    await expect.poll(restoreCounts).toEqual({
      direct: beforeUndo!.direct + 1,
      full: beforeUndo!.full,
      fullModelReloads: beforeUndo!.fullModelReloads,
    });

    await page.getByTestId('history-redo').click();
    await expect(objectRows).toHaveCount(1, { timeout: 30_000 });
    await expectCurrentPlate(page, 'Plate 2', 2);
    await expect.poll(restoreCounts).toEqual({
      direct: beforeUndo!.direct + 2,
      full: beforeUndo!.full,
      fullModelReloads: beforeUndo!.fullModelReloads,
    });
  } finally {
    await app.close();
  }
});

test('redoes a moved Cube after undoing both Move and Add Cube without stale identity errors', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByTestId('config-mode-scoped').click();
    const objectRows = page.getByTestId('object-list')
      .locator('div[data-testid^="object-"]:not([data-testid="object-list"])');
    const canvas = page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]');
    const box = await canvas.boundingBox();
    if (!box) throw new Error('viewport canvas has no bounding box');

    await rightClickEmptyScene(page, box);
    await expect(page.getByTestId('ctx-menu')).toBeVisible();
    await page.getByTestId('btn-add-primitive').click();
    await expect(page.getByTestId('ctx-primitive-menu')).toBeVisible();
    await page.getByTestId('btn-add-cube').click();
    await expect(objectRows).toHaveCount(1, { timeout: 30_000 });

    await objectRows.first().click();
    await page.getByTestId('gizmo-btn-move').click();
    const beforeMoveX = await page.getByTestId('move-x').inputValue();
    const movedX = (Number(beforeMoveX) + 15).toFixed(3);
    await page.getByTestId('move-x').fill(movedX);
    await page.getByTestId('move-x').press('Enter');
    await expect(page.getByTestId('move-x')).toHaveValue(movedX);
    const undo = page.getByTestId('history-undo');
    const redo = page.getByTestId('history-redo');
    await expect(undo).toHaveAttribute('aria-label', 'Undo Move');

    await undo.click();
    await expect(redo).toHaveAttribute('aria-label', 'Redo Move');
    // Restoring the native Move transaction restores model/selection state,
    // not the transient gizmo panel. Re-select the surviving object and enter
    // Move mode before asserting its restored coordinate.
    await objectRows.first().click();
    const restoredMoveButton = page.getByTestId('gizmo-btn-move');
    if (await restoredMoveButton.getAttribute('aria-pressed') !== 'true') await restoredMoveButton.click();
    await expect(page.getByTestId('move-x')).toHaveValue(beforeMoveX);
    await undo.click();
    await expect(objectRows).toHaveCount(0, { timeout: 30_000 });

    await redo.click();
    await expect(objectRows).toHaveCount(1, { timeout: 30_000 });
    await expect(redo).toHaveAttribute('aria-label', 'Redo Move');
    await expect(page.getByTestId('history-restore-error')).toHaveCount(0);
    await redo.click();
    await expect(page.getByTestId('history-restore-error')).toHaveCount(0);
    await expect(page.getByText(/stale.*identity|identity.*stale/i)).toHaveCount(0);
    await expect(objectRows).toHaveCount(1, { timeout: 30_000 });
    await objectRows.first().click();
    const moveButton = page.getByTestId('gizmo-btn-move');
    if (await moveButton.getAttribute('aria-pressed') !== 'true') await moveButton.click();
    await expect(page.getByTestId('move-x')).toHaveValue(movedX);
  } finally {
    await app.close();
  }
});

test('preview overlay: legend, layer range, move end, marker, and theme tokens', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await selectStableRealPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId('btn-slice').click();
    await expect(page.getByTestId('slicer-status')).toHaveText('Sliced', { timeout: 60_000 });
    await page.setViewportSize({ width: 720, height: 520 });
    await page.locator('#app-tab-preview').click();
    await expect(page.getByTestId('preview-controls')).toBeVisible({ timeout: SLICE_RESULT_TIMEOUT });
    await expect(page.getByTestId('preview-legend')).toBeVisible();
    await expect(page.getByTestId('preview-inspection-card')).toBeVisible();
    const feature = page.locator('[data-testid^="preview-feature-visibility-"]').first();
    await expect(feature).toBeVisible();
    await expect(feature).toHaveAttribute('aria-pressed', 'true');
    await feature.click();
    await expect(feature).toHaveAttribute('aria-pressed', 'false');
    await feature.click();
    await expect(feature).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('preview-travel-toggle').click();
    await expect(page.getByTestId('preview-travel-toggle')).toHaveAttribute('aria-pressed', 'false');
    await page.getByTestId('preview-travel-toggle').click();
    await expect(page.getByTestId('preview-travel-toggle')).toHaveAttribute('aria-pressed', 'true');

    const layerInputs = page.getByTestId('preview-layer-range').locator('input[type="range"]');
    await expect(layerInputs).toHaveCount(2);
    const overlayGeometry = await page.evaluate(() => {
      const controls = document.querySelector('[data-testid="preview-controls"]')?.getBoundingClientRect();
      const layer = document.querySelector('[data-testid="preview-layer-range"]')?.getBoundingClientRect();
      if (!controls || !layer) return null;
      return {
        intersects: controls.left < layer.right && controls.right > layer.left
          && controls.top < layer.bottom && controls.bottom > layer.top,
      };
    });
    expect(overlayGeometry).not.toBeNull();
    expect(overlayGeometry?.intersects).toBe(false);
    await layerInputs.nth(1).focus();
    await page.keyboard.press('Home');
    await expect(layerInputs.nth(1)).toHaveValue('0');
    const moveInputs = page.getByTestId('preview-move-range').locator('input[type="range"]');
    await expect(moveInputs).toHaveCount(1);
    await expect(page.getByTestId('preview-move-range').locator('[role="group"]')).toHaveAttribute('aria-label', 'Active layer move end');
    const moveInput = moveInputs.first();
    await moveInput.focus();
    await page.keyboard.press('Home');
    await expect(moveInput).toHaveValue('0');

    // Single-layer inspection keeps the vertical control dual-thumb. Starting
    // from a multi-layer range, both thumbs collapse to the active layer and
    // either thumb can then move that layer without reversing the range.
    const singleLayerToggle = page.getByTestId('preview-single-layer');
    await singleLayerToggle.click();
    await expect(singleLayerToggle).toHaveAttribute('aria-pressed', 'false');
    await expect(layerInputs.nth(0)).toHaveValue(await layerInputs.nth(1).inputValue());
    await layerInputs.nth(0).focus();
    await page.keyboard.press('Home');
    await expect(layerInputs.nth(0)).toHaveValue('0');
    await expect(layerInputs.nth(1)).toHaveValue('0');
    await layerInputs.nth(1).focus();
    await page.keyboard.press('ArrowUp');
    await expect.poll(() => layerInputs.nth(0).inputValue()).toBe('1');
    await expect(layerInputs.nth(1)).toHaveValue('1');
    await expect(singleLayerToggle).toHaveAttribute('aria-pressed', 'false');
    await singleLayerToggle.click();
    await expect(singleLayerToggle).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(async () => Number(await layerInputs.nth(0).inputValue()) <= Number(await layerInputs.nth(1).inputValue())).toBe(true);

    const layerBefore = await layerInputs.nth(1).inputValue();
    await layerInputs.nth(1).focus();
    await page.keyboard.press('Home');
    await expect.poll(() => layerInputs.nth(1).inputValue()).not.toBe(layerBefore);
    // Layer changes reset the single move-end thumb to the new layer's local
    // maximum; no move-start thumb remains to carry stale range state.
    await expect.poll(() => moveInput.inputValue()).toBe(await moveInput.getAttribute('max'));
    await expect.poll(() => page.evaluate(() => (window as unknown as { __orcaE2e?: { previewMarkerPresent?: () => boolean } }).__orcaE2e?.previewMarkerPresent?.() ?? false)).toBe(true);

    const token = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--color-card').trim());
    expect(token).not.toBe('');
    await page.evaluate(() => document.documentElement.classList.toggle('dark'));
    await expect(page.getByTestId('preview-controls')).toBeVisible();

    // Phase-C source inspection is a separate, virtualized read-only overlay.
    // It is toggled only while the viewport itself owns keyboard focus, so C
    // cannot hijack the sliders or any text input.
    const gcodeToggle = page.getByTestId('preview-gcode-text-toggle');
    await expect(gcodeToggle).toHaveAttribute('aria-pressed', 'false');
    await gcodeToggle.click();
    await expect(page.getByTestId('gcode-text-window')).toBeVisible();
    await expect(gcodeToggle).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('viewport').focus();
    await page.keyboard.press('c');
    await expect(page.getByTestId('gcode-text-window')).toBeHidden();
    await expect(gcodeToggle).toHaveAttribute('aria-pressed', 'false');
    await page.keyboard.press('c');
    await expect(page.getByTestId('gcode-text-window')).toBeVisible();
    await expect(gcodeToggle).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('gcode-text-scroll')).toBeVisible();
    const textWindow = page.getByTestId('gcode-text-window');
    expect(await textWindow.evaluate((el) => el.parentElement?.id)).toBe('app-panel-workspace');
    const workspaceBounds = (await page.locator('#app-panel-workspace').boundingBox())!;
    const headerBounds = (await page.getByTestId('gcode-text-header').boundingBox())!;
    await page.mouse.move(headerBounds.x + 30, headerBounds.y + headerBounds.height / 2);
    await page.mouse.down();
    await page.mouse.move(workspaceBounds.x + workspaceBounds.width + 100, workspaceBounds.y + workspaceBounds.height + 100, { steps: 6 });
    await page.mouse.up();
    const textBounds = (await textWindow.boundingBox())!;
    expect(textBounds.x + textBounds.width).toBeCloseTo(workspaceBounds.x + workspaceBounds.width, 0);
    expect(textBounds.y + textBounds.height).toBeCloseTo(workspaceBounds.y + workspaceBounds.height, 0);
    expect(await textWindow.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(rect.right - 12, rect.top + 18));
    })).toBe(true);
    const renderedSourceRows = await page.locator('[data-testid^="gcode-line-"]').count();
    expect(renderedSourceRows).toBeLessThan(2401);
    await page.getByTestId('gcode-text-close').click();
    await expect(page.getByTestId('gcode-text-window')).toBeHidden();
    await expect(gcodeToggle).toHaveAttribute('aria-pressed', 'false');
  } finally {
    await app.close();
  }
});

test('GPU streaming preview: native renderer is the default backend', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await selectStableRealPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId('btn-slice').click();
    await expect(page.getByTestId('slicer-status')).toHaveText('Sliced', { timeout: 60_000 });
    await expect.poll(() => page.evaluate(() => {
      const hooks = (window as unknown as {
        __orcaE2e?: {
          gpuStreamingStatus?: () => string;
          gpuStreamingDiagnostic?: () => { reason?: string } | null;
        };
      }).__orcaE2e;
      const status = hooks?.gpuStreamingStatus?.();
      return status === 'ready' || (status === 'unavailable' && Boolean(hooks?.gpuStreamingDiagnostic?.()?.reason));
    }), { timeout: 10_000 }).toBe(true);
  } finally {
    await app.close();
  }
});

// Keep the DRC regression independently scoped: this verifies the complete
// real Electron path without changing the 20 mm STL geometry assumptions in
// the broader desktop regression suite.
test('real DRC flow: import → slice → export gcode', async () => {
  test.skip(!REAL, 'the production DRC path needs real wasm64 artifacts');
  const { app, exportPath } = await launchApp({ modelPath: DRC_MODEL_PATH });
  try {
    const page = await app.firstWindow();
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await selectStableRealPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    await expect(page.getByTestId('viewport')).toBeVisible();
    await page.getByTestId('btn-slice').click();
    await expect(page.getByTestId('slicer-status')).toHaveText('Sliced', { timeout: 60_000 });
    await selectGcodeOutput(page, 'export');
    await page.getByTestId('btn-export').click();
    await expect.poll(() => existsSync(exportPath) ? readFileSync(exportPath, 'utf8') : '', { timeout: 30_000 }).toContain('G1');
  } finally {
    await app.close();
  }
});

test('real STEP flow: Add Model → renders named solid → slice → export G-code', async () => {
  test.skip(!REAL, 'the production STEP path needs real wasm64 artifacts');
  const { app, exportPath } = await launchApp({ modelPath: STEP_MODEL_PATH });
  try {
    const page = await app.firstWindow();
    const diag = attachRendererDiagnostics(page);
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
      await selectStableRealPrinter(page);
      await expect(page.getByTestId('btn-slice')).toBeDisabled();

      // ORCA_E2E supplies the exact STEP path to the native Electron picker;
      // this still exercises the renderer Add Model action and Worker bridge.
      await page.getByTestId('btn-add-model').click();
      await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 120_000 });
      await expect(page.getByTestId('object-list')).toContainText('step-box-20mm.step', { timeout: 30_000 });
      await expect(page.getByTestId('viewport')).toBeVisible();

      await page.getByTestId('btn-slice').click();
      await expect(page.getByTestId('slicer-status')).toHaveText('Sliced', { timeout: 120_000 });
      await selectGcodeOutput(page, 'export');
      await expect(page.getByTestId('btn-export')).toBeEnabled();
      await page.getByTestId('btn-export').click();
      await expect.poll(() => existsSync(exportPath) ? readFileSync(exportPath, 'utf8') : '', { timeout: 30_000 }).toContain('G1');
    } catch (error) {
      await diag.dump();
      throw error;
    }
  } finally {
    await app.close();
  }
});

test('object list Auto Drop supports menu, shortcut, undo and redo', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await selectStableRealPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId('config-mode-scoped').click();
    const row = page.getByTestId('object-list').locator('div[data-testid^="object-"]').first();
    const checkbox = page.getByTestId('objectlist-auto-drop');
    const open = async () => { await row.click({ button: 'right', position: { x: 40, y: 4 } }); };
    await open();
    await expect(checkbox).toHaveAttribute('aria-checked', 'true');
    await checkbox.click();
    await expect(page.getByTestId('history-undo')).toHaveAttribute('aria-label', 'Undo Disable Auto Drop');
    await open();
    await expect(checkbox).toHaveAttribute('aria-checked', 'false');
    await page.keyboard.press('Escape');
    const button = row.locator(':scope > div > button.object-list-row');
    await button.click({ position: { x: 40, y: 10 } });
    await button.press('d');
    await expect(page.getByTestId('history-undo')).toHaveAttribute('aria-label', 'Undo Enable Auto Drop');
    await open();
    await expect(checkbox).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');
    await page.getByTestId('history-undo').click();
    await open();
    await expect(checkbox).toHaveAttribute('aria-checked', 'false');
    await page.keyboard.press('Escape');
    await page.getByTestId('history-redo').click();
    await open();
    await expect(checkbox).toHaveAttribute('aria-checked', 'true');
  } finally { await app.close(); }
});

test('Auto Drop settles moves and enabling it restores bed contact', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await selectStableRealPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId('config-mode-scoped').click();
    const row = page.getByTestId('object-list').locator('div[data-testid^="object-"]:not([data-testid="object-list"])').first();
    await row.locator(':scope > div > button.object-list-row').click({ position: { x: 40, y: 10 } });
    await page.getByTestId('gizmo-btn-move').click();
    const z = page.getByTestId('move-z');
    const initial = Number(await z.inputValue());
    const initialText = initial.toFixed(3);
    const raisedText = (initial + 10).toFixed(3);
    const previousUndo = await page.getByTestId('history-undo').getAttribute('aria-label');
    await z.fill(raisedText); await z.press('Enter');
    await expect(z).toHaveValue(initialText);
    await expect(page.getByTestId('history-undo')).toHaveAttribute('aria-label', previousUndo!);
    const toggle = async () => {
      await row.click({ button: 'right', position: { x: 40, y: 4 } });
      await page.getByTestId('objectlist-auto-drop').click();
    };
    await toggle();
    await expect(page.getByTestId('history-undo')).toHaveAttribute('aria-label', 'Undo Disable Auto Drop');
    await z.fill(raisedText); await z.press('Enter');
    await expect(page.getByTestId('history-undo')).toHaveAttribute('aria-label', 'Undo Move');
    await expect(z).toHaveValue(raisedText);
    await toggle();
    await expect(page.getByTestId('history-undo')).toHaveAttribute('aria-label', 'Undo Enable Auto Drop');
    await expect(z).toHaveValue(initialText);
    await page.getByTestId('history-undo').click();
    await expect(z).toHaveValue(raisedText);
    await page.getByTestId('history-redo').click();
    await expect(z).toHaveValue(initialText);

    // Click Slice directly from the dirty field. Its first full-model sync
    // must see the bed correction, even when pointer blur just released Move.
    await z.fill(raisedText);
    await page.getByTestId('btn-slice').click();
    await expect(page.getByTestId('btn-send-and-print')).toBeEnabled({ timeout: SLICE_RESULT_TIMEOUT });
    await expect(page.getByTestId('history-undo')).toHaveAttribute('aria-label', 'Undo Enable Auto Drop');
  } finally { await app.close(); }
});

test('blurred Move precedes a toolbar Undo and a printable change', async () => {
  const projectSavePath = REAL ? join(mkdtempSync(join(tmpdir(), 'orca-blur-')), 'blur.3mf') : undefined;
  const { app } = await launchApp({ projectSavePath });
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await selectStableRealPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId('config-mode-scoped').click();
    const list = page.getByTestId('object-list');
    const row = list.locator('div[data-testid^="object-"]:not([data-testid="object-list"])').first();
    await row.locator('button.object-list-row').first().click({ position: { x: 40, y: 10 } });
    await page.getByTestId('gizmo-btn-move').click();
    const x = page.getByTestId('move-x');
    const start = await x.inputValue();
    const moved = (Number(start) + 3).toFixed(3);
    const undo = page.getByTestId('history-undo');
    const redo = page.getByTestId('history-redo');
    await x.fill(moved);
    await undo.click();
    await expect(redo).toHaveAttribute('aria-label', 'Redo Move');
    await expect(x).toHaveValue(start);

    const printable = list.getByRole('checkbox', { name: /^Object .* printable$/ }).first();
    await x.fill(moved);
    await printable.click();
    await expect(undo).toHaveAttribute('aria-label', 'Undo Change Printable');
    await undo.click();
    await expect(undo).toHaveAttribute('aria-label', 'Undo Move');
    await expect(printable).toBeChecked();
    await undo.click();
    await expect(x).toHaveValue(start);
    await redo.click();
    await expect(redo).toHaveAttribute('aria-label', 'Redo Change Printable');
    // The following printable command owns the context of this predecessor frame.
    if (!await x.isVisible()) {
      await row.locator('button.object-list-row').first().click({ position: { x: 40, y: 10 } });
      await page.getByTestId('gizmo-btn-move').click();
    }
    await expect(x).toHaveValue(moved);

    if (projectSavePath) {
      const savedX = (Number(start) + 7).toFixed(3);
      await x.fill(savedX);
      const save = page.getByTestId('titlebar-save-project');
      await save.click();
      await expect(page.getByTestId('titlebar-project-name')).toHaveText('blur');
      await expect(save).toBeDisabled();
      await app.evaluate((_, path) => { process.env.ORCA_E2E_MODEL = path; }, projectSavePath);
      await openProjectMenu(page, app);
      await waitForProjectLoad(page);
      await expect(undo).toBeDisabled();
      await page.getByTestId('config-mode-scoped').click();
      await row.locator('button.object-list-row').first().click({ position: { x: 40, y: 10 } });
      await page.getByTestId('gizmo-btn-move').click();
      await expect(x).toHaveValue(savedX);
    }
  } finally { await app.close(); }
});

test('split floating parts offers preserving positions or placing on bed', async () => {
  test.skip(REAL, 'uses the deterministic multi-part mock fixture');
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId('config-mode-scoped').click();
    const list = page.getByTestId('object-list');
    const rows = list.locator('div[data-testid^="object-"]:not([data-testid="object-list"])');
    await list.locator('[data-testid^="object-expand-"]').first().click();
    await list.locator('[data-testid^="part-"]').nth(1).locator('button.object-list-row').click({ position: { x: 40, y: 10 } });
    await page.getByTestId('gizmo-btn-move').click();
    await page.getByTestId('move-z').fill('25');
    await page.getByTestId('move-z').press('Enter');
    await expect(page.getByTestId('history-undo')).toHaveAttribute('aria-label', 'Undo Move');
    await page.getByTestId('gizmo-btn-move').click();
    const split = async () => {
      await rows.first().click({ button: 'right', position: { x: 40, y: 4 } });
      await page.getByTestId('objectlist-split-objects').click();
      await expect(page.getByTestId('split-auto-drop-confirmation')).toBeVisible();
    };
    await split();
    await page.getByTestId('split-auto-drop-confirmation').getByRole('button', { name: 'Cancel' }).click();
    await expect(rows).toHaveCount(1);
    await split();
    await page.getByTestId('split-auto-drop-preserve').click();
    await expect(rows).toHaveCount(2);
    await expect(page.getByTestId('history-undo')).toHaveAttribute('aria-label', 'Undo Split to Objects');
    await rows.first().click({ button: 'right', position: { x: 40, y: 4 } });
    await expect(page.getByTestId('objectlist-auto-drop')).toHaveAttribute('aria-checked', 'false');
    await page.keyboard.press('Escape');
    await page.getByTestId('history-undo').click();
    await expect(rows).toHaveCount(1);
    await split();
    await page.getByTestId('split-auto-drop-place').click();
    await expect(rows).toHaveCount(2);
    await rows.first().click({ button: 'right', position: { x: 40, y: 4 } });
    await expect(page.getByTestId('objectlist-auto-drop')).toHaveAttribute('aria-checked', 'true');
  } finally { await app.close(); }
});

// Ctrl+clicking an object then a part of another object must not create a
// Mixed selection (Orca's mixed type is invalid).
test('object list: refuses mixing object and part selection (mock)', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await selectStableRealPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    if (REAL) return;

    await page.getByTestId('config-mode-scoped').click();
    const list = page.getByTestId('object-list');
    await expect(list).toBeVisible();
    await list.locator('[data-testid^="object-expand-"]').first().click();
    const selectedInstances = () => page.evaluate(() =>
      (window as unknown as {
        __orcaE2e?: { selectionInstanceCount?: () => number };
      }).__orcaE2e?.selectionInstanceCount?.() ?? 0,
    );

    const objectRow = list.locator('div[data-testid^="object-"]').first();
    await objectRow.locator(':scope > div > button[data-slot="button"]').click({ position: { x: 40, y: 12 } });
    const before = await selectedInstances();
    expect(before).toBeGreaterThan(1);

    // Ctrl+click a part of the same object (object + part is Orca Mixed) — refused.
    await list.locator('[data-testid^="part-"]').first().locator('button[data-slot="button"]').first().click({ position: { x: 40, y: 12 }, modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] });
    await expect.poll(selectedInstances).toBe(before);
  } finally {
    await app.close();
  }
});

// Object list drag reorder. Mock-only: add two objects, drag the second
// onto the first, and assert the object order changes.
test('object list: drag reorder objects (mock)', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await selectStableRealPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    if (REAL) return;

    await page.getByTestId('config-mode-scoped').click();
    const list = page.getByTestId('object-list');
    await expect(list).toBeVisible();
    const rows = list.locator('div[data-testid^="object-"]');
    await expect(rows).toHaveCount(2);

    // A row with an active rename editor is not draggable.
    await rows.nth(1).click({ button: 'right' });
    await page.getByTestId('objectlist-rename').click();
    await expect(rows.nth(1)).toHaveAttribute('draggable', 'false');
    await page.keyboard.press('Enter');
    await expect(rows.nth(1)).toHaveAttribute('draggable', 'true');

    // Renaming a part freezes the part row AND its enclosing object row: a
    // non-draggable part's drag source is the ancestor object row, which would
    // otherwise still reorder the object. (The menu follows the selection —
    // left-click the part first, or the still-fully-selected object promotes
    // the menu to the object menu and renames the object instead.)
    await rows.nth(1).locator('[data-testid^="object-expand-"]').click();
    const partRow = rows.nth(1).locator('[data-testid^="part-"]').first();
    await partRow.click();
    await partRow.click({ button: 'right' });
    await page.getByTestId('objectlist-rename').click();
    await expect(partRow).toHaveAttribute('draggable', 'false');
    await expect(rows.nth(1)).toHaveAttribute('draggable', 'false');
    await page.keyboard.press('Enter');
    await expect(partRow).toHaveAttribute('draggable', 'true');
    await expect(rows.nth(1)).toHaveAttribute('draggable', 'true');
    // Collapse again so the drop target below is the bare object row.
    await rows.nth(1).locator('[data-testid^="object-expand-"]').click();

    const firstBefore = (await rows.nth(0).innerText());
    await rows.nth(1).dragTo(rows.nth(0));
    await expect.poll(() => rows.nth(0).innerText()).not.toBe(firstBefore);
  } finally {
    await app.close();
  }
});

// Add instance via the object-row context menu (Step: add/remove instance).
test('object list: add instance via the context menu (mock)', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await selectStableRealPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    if (REAL) return;

    await page.getByTestId('config-mode-scoped').click();
    const list = page.getByTestId('object-list');
    await expect(list).toBeVisible();
    const objectRow = list.locator('div[data-testid^="object-"]').first();
    // Expand to reveal the Instances group (the mock object starts with 2 instances).
    await list.locator('[data-testid^="object-expand-"]').first().click();
    await expect(list.locator('[data-testid^="instances-toggle-"]')).toHaveCount(1);
    await expect.poll(() => list.locator('[data-testid^="instance-"]').count()).toBe(2);

    // Add an instance via the object-row context menu (top-left of the row).
    await objectRow.click({ button: 'right', position: { x: 10, y: 4 } });
    await page.getByTestId('objectlist-add-instance').click();

    // The instance count grows from 2 to 3.
    await expect.poll(() => list.locator('[data-testid^="instance-"]').count()).toBe(3);
    await expect(list.locator('[data-testid^="instances-toggle-"]')).toHaveCount(1);
  } finally {
    await app.close();
  }
});

// Object list multi-select: Ctrl toggles a row; Shift selects a contiguous range.
test('object list: ctrl and shift multi-select (mock)', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await selectStableRealPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    if (REAL) return;

    await page.getByTestId('config-mode-scoped').click();
    const list = page.getByTestId('object-list');
    await expect(list).toBeVisible();
    await list.locator('[data-testid^="object-expand-"]').first().click();
    const instanceRows = list.locator('[data-testid^="instance-"]');
    await expect(instanceRows).toHaveCount(2);
    const instanceCount = () => page.evaluate(() =>
      (window as unknown as {
        __orcaE2e?: { selectionInstanceCount?: () => number };
      }).__orcaE2e?.selectionInstanceCount?.() ?? 0,
    );

    // Ctrl+click both instances -> both selected (additive toggle).
    await instanceRows.nth(0).click();
    await instanceRows.nth(1).click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] });
    await expect.poll(instanceCount).toBe(2);
    // Ctrl+click the first again -> toggled off.
    await instanceRows.nth(0).click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] });
    await expect.poll(instanceCount).toBe(1);

    // Shift-range between the two instance rows selects both.
    await instanceRows.nth(0).click();
    await instanceRows.nth(1).click({ modifiers: ['Shift'] });
    await expect.poll(instanceCount).toBe(2);

    // Right-click on an already-selected row keeps the whole selection
    // (scene-matching guard: never collapse a multi-selection).
    await instanceRows.nth(1).click({ button: 'right' });
    await expect.poll(instanceCount).toBe(2);
    await page.keyboard.press('Escape');
  } finally {
    await app.close();
  }
});

test('object list: Assemble selected instances preserves unselected copies and restores in one undo', async () => {
  const { app } = await launchApp({ isolatePrinterServices: true });
  try {
    const page = await app.firstWindow();
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await selectStableRealPrinter(page);
    if (REAL) {
      await expect.poll(() => page.evaluate(() => (window as any).__orcaE2e.runtimeExecutionForAcceptance().threaded)).toBe(true);
      expect(page.workers()).toHaveLength(0);
      expect(await app.evaluate(({ app }) => app.getAppMetrics().filter(metric => metric.name === 'Orca Slicer Runtime'))).toHaveLength(1);
    }
    let imports = 0;
    await assemblyJourney(page, async () => {
      await page.getByTestId('btn-add-model').click();
      if (REAL && ++imports === 1)
        await expect.poll(() => page.evaluate(() => (window as any).__orcaE2e.meshBooleanMeshes().length)).toBe(1);
    });
  } finally { await app.close(); }
});

// Object list structural actions: clone, assemble, delete. Mock-only.
test('object list: clone, assemble, delete (structural, mock)', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await selectStableRealPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    if (REAL) return;

    await page.getByTestId('config-mode-scoped').click();
    const list = page.getByTestId('object-list');
    await expect(list).toBeVisible();
    const objectCount = () => list.locator('[data-testid^="object-expand-"]').count();
    const objectRow = () => list.locator('div[data-testid^="object-"]').first();

    // Clone via the row context menu.
    await objectRow().click({ button: 'right' });
    await page.getByTestId('objectlist-clone').click();
    await expect.poll(objectCount).toBeGreaterThan(1);

    // Right-click selection mirrors the scene: a right-click on an unselected
    // row selects it exactly like a left-click would, so the row highlights.
    const rows = list.locator('div[data-testid^="object-"]');
    await page.keyboard.press('Escape');
    await rows.nth(0).click({ button: 'right', position: { x: 40, y: 4 } });
    await expect(rows.nth(0).locator(':scope > div > button[data-state="selected"]')).toBeVisible();
    await expect(rows.nth(1).locator(':scope > div > button[data-state="selected"]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await rows.nth(1).click({ button: 'right', position: { x: 40, y: 4 } });
    await expect(rows.nth(1).locator(':scope > div > button[data-state="selected"]')).toBeVisible();
    await expect(rows.nth(0).locator(':scope > div > button[data-state="selected"]')).toHaveCount(0);
    await page.keyboard.press('Escape');

    // Orca offers Assemble for cross-object selections only, even when a
    // selected whole object contains multiple instances.
    await objectRow().click({ button: 'right' });
    await expect(page.getByTestId('objectlist-assemble')).toBeHidden();
    // Base UI context menus are modal while open; dismiss the menu before
    // beginning the next pointer-driven selection sequence.
    await page.keyboard.press('Escape');

    // Select both objects, then Assemble via the row context menu — only the
    // selected objects are merged, not the whole list.
    const objectRows = list.locator('div[data-testid^="object-"]');
    await objectRows.nth(0).click();
    await objectRows.nth(1).click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] });
    await objectRows.nth(1).click({ button: 'right' });
    // Rename is hidden while multiple objects are selected (the single-object
    // rename flow is covered by the rename test).
    await expect(page.getByTestId('objectlist-rename')).toBeHidden();
    // Printable applies to the whole selection when the clicked row is part of
    // it: one toggle flips both objects, and each row's menu then reads
    // "Mark printable". (Escape also clears the selection, so re-select
    // before Assemble below.)
    await page.getByTestId('objectlist-printable').click();
    await objectRows.nth(0).click({ button: 'right' });
    await expect(page.getByTestId('objectlist-printable')).toHaveText('Mark printable');
    await page.keyboard.press('Escape');
    await objectRows.nth(1).click({ button: 'right' });
    await expect(page.getByTestId('objectlist-printable')).toHaveText('Mark printable');
    await page.keyboard.press('Escape');
    await objectRows.nth(0).click();
    await objectRows.nth(1).click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] });
    await objectRows.nth(1).click({ button: 'right' });
    await page.getByTestId('objectlist-assemble').click();
    await expect(list).toContainText('Assembly');
    await expect.poll(objectCount).toBe(1);

    // Delete the single object via the row context menu.
    await objectRow().click({ button: 'right' });
    await page.getByTestId('objectlist-delete').click();
    await expect(list).toContainText('No objects');
  } finally {
    await app.close();
  }
});

// The list context menu follows the selection, not the clicked line: with the
// whole object selected, right-clicking a part/instance row or the Instances
// group opens the object menu (matching the scene), not the part/instance
// menu; a part-level selection opens the part menu again.
test('object list: context menu follows the selection (mock)', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await selectStableRealPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    if (REAL) return;

    await page.getByTestId('config-mode-scoped').click();
    const list = page.getByTestId('object-list');
    await expect(list).toBeVisible();
    const objectRows = list.locator('div[data-testid^="object-"]:not([data-testid="object-list"])');
    const menu = page.locator('[data-testid="objectlist-ctx-menu"][data-open]');
    await list.locator('[data-testid^="object-expand-"]').first().click();
    const objectButton = objectRows.first().getByRole('button').first();

    // Select the whole object, then right-click one of its instance rows: the
    // menu is the object's menu, not the clicked line's instance menu.
    await objectButton.click();
    await list.locator('[data-testid^="instance-"]').first().click({ button: 'right' });
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId('objectlist-clone')).toBeVisible();
    await expect(menu.getByTestId('objectlist-separate')).toHaveCount(0);
    await expect(menu.getByTestId('objectlist-assemble')).toHaveCount(0);
    await page.keyboard.press('Escape');

    // A part row has its own selection level. Even a fully selected parent
    // must switch to the clicked part and show the part menu.
    await objectButton.click();
    await list.locator('[data-testid^="part-"]').first().click({ button: 'right' });
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId('objectlist-clone')).toHaveCount(0);
    await expect(menu.getByTestId('objectlist-split-parts')).toBeVisible();
    await page.keyboard.press('Escape');

    // And from the Instances group line (right-click selects all instances,
    // then shows the selection's object menu).
    await list.locator('[data-testid^="instances-select-"]').first().click({ button: 'right' });
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId('objectlist-clone')).toBeVisible();
    await page.keyboard.press('Escape');

    // A part-level selection restores the part menu.
    await list.locator('[data-testid^="part-"]').first().click();
    await list.locator('[data-testid^="part-"]').first().click({ button: 'right' });
    await expect(menu.getByTestId('objectlist-split-parts')).toBeVisible();
    await expect(menu.getByTestId('objectlist-clone')).toHaveCount(0);
  } finally {
    await app.close();
  }
});

// Object list metadata actions: rename, part-type control, printable
// toggle, then a successful slice — all through the row context menu.
test('object list: rename, printable, and slice (mock)', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await selectStableRealPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    if (REAL) return;

    const settingsEditorKeepsNativeContextMenu = await page.locator('[data-slot="input"]').first().evaluate((element) => {
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      element.dispatchEvent(event);
      return !event.defaultPrevented;
    });
    expect(settingsEditorKeepsNativeContextMenu).toBe(true);

    await page.getByTestId('config-mode-scoped').click();
    const list = page.getByTestId('object-list');
    await expect(list).toBeVisible();
    const objectRow = list.locator('div[data-testid^="object-"]').first();

    // Rename via the row context menu (the menu closes and an inline input appears).
    await objectRow.click({ button: 'right' });
    await page.getByTestId('objectlist-rename').click();
    const nameInput = list.locator('[data-testid^="object-name-input-"]').first();
    const editorKeepsNativeContextMenu = await nameInput.evaluate((element) => {
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      element.dispatchEvent(event);
      return !event.defaultPrevented;
    });
    expect(editorKeepsNativeContextMenu).toBe(true);
    await nameInput.fill('My Cube');
    await nameInput.press('Enter');
    await expect(list).toContainText('My Cube');

    // Expand to reveal part rows.
    await list.locator('[data-testid^="object-expand-"]').first().click();

    // The object rename must not leak into its parts: the e2e mock fixture is
    // a two-volume cube, and Orca syncs the part name only for single-volume
    // objects (covered by the actions unit tests).
    await expect(list.locator('[data-testid^="part-"]').first()).toContainText('Part 1');

    // The part row's context menu carries the type-change control (a successful
    // multi-part change is covered by the unit tests + live harness). The menu
    // follows the selection: left-click the part first, or the still-fully-
    // selected object promotes the menu to the object menu.
    const partRow = list.locator('[data-testid^="part-"]').first();
    await partRow.click();
    await partRow.click({ button: 'right' });
    await expect(page.getByTestId('objectlist-split-parts')).toBeVisible();
    await expect(page.locator('[data-testid^="objectlist-type-"]').first()).toBeVisible();
    await page.keyboard.press('Escape');

    // Toggle the object printable off, then back on, via the context menu.
    // Click near the row's top-left (the object name button) — once expanded,
    // the row box spans the part rows, so its center would right-click a part.
    await objectRow.click({ button: 'right', position: { x: 10, y: 4 } });
    await page.getByTestId('objectlist-printable').click();
    await objectRow.click({ button: 'right', position: { x: 10, y: 4 } });
    await expect(page.getByTestId('objectlist-printable')).toHaveText('Mark printable');
    await page.getByTestId('objectlist-printable').click();
    await expect(page.locator('[data-testid="objectlist-ctx-menu"][data-open]')).toBeHidden();

    // The metadata edits invalidate any prior slice; a fresh slice succeeds.
    await page.getByTestId('btn-slice').click();
    await expect(page.getByTestId('slicer-status')).toHaveText('Sliced', { timeout: 60_000 });
    await selectGcodeOutput(page, 'export');
    await expect(page.getByTestId('btn-export')).toBeEnabled();
  } finally {
    await app.close();
  }
});

// The scene right-click menu's Add Primitive submenu appends OrcaSlicer's
// engine-built shapes through the regular model pipeline: Slice unlocks
// immediately and (mock mode) the added instance is a selectable 20 mm body.
test('scene context menu: Add Primitive submenu appends engine-built shapes', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    const diag = attachRendererDiagnostics(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    const openContextMenu = async () => {
      const canvas = page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]');
      const box = await canvas.boundingBox();
      if (!box) throw new Error('viewport canvas has no bounding box');
      await rightClickEmptyScene(page, box);
      await expect(page.getByTestId('ctx-menu')).toBeVisible();
    };
    const addPrimitive = async (testId: string) => {
      await expect(page.getByTestId('btn-add-primitive')).toBeEnabled();
      await page.getByTestId('btn-add-primitive').click();
      await expect(page.getByTestId('ctx-primitive-menu')).toBeVisible();
      await page.getByTestId(testId).click();
      await expect(page.getByTestId('ctx-menu')).toBeHidden();
    };
    const assertInstanceBounds = async (instanceIdx: number, label: string) => {
      // Mock mode: select the added instance through the e2e hook and read
      // its world bounds; both shape types must report 20 mm across.
      await expect.poll(() => page.evaluate((idx) =>
        (window as unknown as {
          __orcaE2e?: { selectMockInstance?: (idx: number, additive?: boolean) => boolean };
        }).__orcaE2e?.selectMockInstance?.(idx, false) ?? false, instanceIdx,
      )).toBe(true);
      await expect.poll(() => page.evaluate(() => {
        const bounds = (window as unknown as {
          __orcaE2e?: { selectionBoundsWorld?: () => { size: [number, number, number] } | null };
        }).__orcaE2e?.selectionBoundsWorld?.();
        return bounds ? bounds.size : null;
      })).toEqual([20, 20, 20]);
      // The engine names the primitive's object and part after the label, so
      // the object list shows it like OrcaSlicer's Add Primitive. Scope to the
      // list's row elements so the object-list container itself can't count
      // as a row (same :not exclusion as the other row selections above).
      await expect(
        page.getByTestId('object-list')
          .locator('div[data-testid^="object-"]:not([data-testid="object-list"])')
          .nth(instanceIdx),
      ).toContainText(label);
    };
    try {
      await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
      await expect(page.getByTestId('btn-slice')).toBeDisabled();

      await openContextMenu();
      await addPrimitive('btn-add-cube');
      await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
      if (!REAL) await assertInstanceBounds(0, 'Cube');

      // The submenu also offers the rest of OrcaSlicer's primitive set.
      await openContextMenu();
      await addPrimitive('btn-add-sphere');
      if (!REAL) await assertInstanceBounds(1, 'Sphere');
      await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    } catch (err) {
      await diag.dump();
      throw err;
    }
  } finally {
    await app.close();
  }
});

// Regression: replacing the renderer collection twice must not expose the
// e2e selection hook before SceneInteractionController's model reset. Before
// the effect ordering fix, the second selection could be cleared immediately
// and selectionBoundsWorld stayed null indefinitely.
test('scene context menu: selection remains live after consecutive primitive replacements', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    const canvas = page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]');
    const addPrimitive = async (testId: string) => {
      const box = await canvas.boundingBox();
      if (!box) throw new Error('viewport canvas has no bounding box');
      await rightClickEmptyScene(page, box);
      await expect(page.getByTestId('ctx-menu')).toBeVisible();
      await page.getByTestId('btn-add-primitive').click();
      await expect(page.getByTestId('ctx-primitive-menu')).toBeVisible();
      await page.getByTestId(testId).click();
      await expect(page.getByTestId('ctx-menu')).toBeHidden();
    };
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await addPrimitive('btn-add-cube');
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    await addPrimitive('btn-add-sphere');
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    if (!REAL) {
      await expect.poll(() => page.evaluate(() =>
        (window as unknown as { __orcaE2e?: { selectMockInstance?: (idx: number, additive?: boolean) => boolean } }).__orcaE2e?.selectMockInstance?.(1, false) ?? false,
      )).toBe(true);
      await expect.poll(() => page.evaluate(() => {
        const bounds = (window as unknown as { __orcaE2e?: { selectionBoundsWorld?: () => { size: [number, number, number] } | null } }).__orcaE2e?.selectionBoundsWorld?.();
        return bounds ? bounds.size : null;
      })).toEqual([20, 20, 20]);
    }
  } finally {
    await app.close();
  }
});

// OrcaSlicer's bundled samples are available from their own scene-menu
// flyout.  3DBenchy remains one choice, not the whole catalogue; selecting it
// still uses the standard append-model path in both mock and real runs.
test('scene context menu: Add Handy models imports the bundled catalogue', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    const diag = attachRendererDiagnostics(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    try {
      await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
      const canvas = page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]');
      const box = await canvas.boundingBox();
      if (!box) throw new Error('viewport canvas has no bounding box');
      await rightClickEmptyScene(page, box);
      await expect(page.getByTestId('ctx-menu')).toBeVisible();
      await page.getByTestId('btn-add-handy-models').click();
      const handyMenu = page.getByTestId('ctx-handy-models-menu');
      await expect(handyMenu).toBeVisible();
      await expect(handyMenu.getByRole('menuitem')).toHaveCount(10);
      await expect(handyMenu).toContainText('Orca Cube');
      await expect(handyMenu).toContainText('3DBenchy');
      await expect(handyMenu).toContainText('Orca String Hell');

      await page.getByTestId('btn-add-handy-3dbenchy').click();
      await expect(page.getByTestId('ctx-menu')).toBeHidden();
      await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    } catch (err) {
      await diag.dump();
      throw err;
    }
  } finally {
    await app.close();
  }
});

// The scene right-click menu's Add Model routes through the same host file
// picker as the gizmo toolbar (ORCA_E2E_MODEL in e2e): Slice unlocks
// immediately and (mock mode) the imported fixture is a selectable 20 mm box.
test('scene context menu: Add Model imports through the host picker', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    const diag = attachRendererDiagnostics(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    try {
      await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
      await expect(page.getByTestId('btn-slice')).toBeDisabled();

      const canvas = page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]');
      const box = await canvas.boundingBox();
      if (!box) throw new Error('viewport canvas has no bounding box');
      const emptySpace = { x: box.x + box.width - 40, y: box.y + 80 };
      await page.mouse.click(emptySpace.x, emptySpace.y, { button: 'right' });
      await expect(page.getByTestId('ctx-menu')).toBeVisible();
      await expect(page.getByTestId('btn-ctx-add-model')).toBeEnabled();
      await page.getByTestId('btn-ctx-add-model').click();
      await expect(page.getByTestId('ctx-menu')).toBeHidden();
      await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });

      if (!REAL) {
        // The mock's addModel fixture is the 20 mm cube: selecting the new
        // instance must report 20 mm world bounds.
        await expect.poll(() => page.evaluate(() =>
          (window as unknown as {
            __orcaE2e?: { selectMockInstance?: (idx: number, additive?: boolean) => boolean };
          }).__orcaE2e?.selectMockInstance?.(0, false) ?? false,
        )).toBe(true);
        await expect.poll(() => page.evaluate(() => {
          const bounds = (window as unknown as {
            __orcaE2e?: { selectionBoundsWorld?: () => { size: [number, number, number] } | null };
          }).__orcaE2e?.selectionBoundsWorld?.();
          return bounds ? bounds.size : null;
        })).toEqual([20, 20, 20]);
      }
    } catch (err) {
      await diag.dump();
      throw err;
    }
  } finally {
    await app.close();
  }
});

// Right-clicking a model body opens the object context menu (the same menu as
// the object list's object rows) — never the empty-scene menu. The empty menu
// staying closed guards against the scenario where an always-on-top overlay
// (e.g. toolpath) or a back-facing part makes the topmost body hit get
// misclassified as empty space. The right-click also selects the clicked
// instance (the same granularity as a plain left-click), but leaves the
// selection untouched when the clicked volume is already selected.
for (const contextTiming of ['press', 'release'] as const) {
  test(`scene context menu: right-drag suppresses ${contextTiming}-phase menus and retains panning`, async () => {
    const { app } = await launchApp();
    try {
      const page = await app.firstWindow();
      await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
      const canvas = page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]');
      const box = await canvas.boundingBox();
      if (!box) throw new Error('viewport canvas has no bounding box');
      const point = { x: box.x + box.width - 120, y: box.y + 40 };
      const dispatchContextMenu = () => canvas.evaluate((element, p) => {
        element.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, cancelable: true, button: 2, clientX: p.x, clientY: p.y,
        }));
      }, point);
      const readCamera = () => page.evaluate(() => {
        const state = (window as unknown as { __orcaE2e: {
          cameraState: () => { position: number[]; target: number[] };
        } }).__orcaE2e.cameraState();
        return { position: state.position, target: state.target };
      });
      await expect.poll(readCamera).toBeTruthy();
      // A tool claims the next completed click. A pan must leave it pending.
      await canvas.evaluate(element => {
        element.addEventListener('orca-viewport-right-click', event => {
          element.dataset.toolReceivedClick = 'yes';
          event.preventDefault();
        }, { once: true });
      });
      const before = await readCamera();
      await page.mouse.move(point.x, point.y);
      await page.mouse.down({ button: 'right' });
      if (contextTiming === 'press') await dispatchContextMenu();
      await expect(page.getByTestId('ctx-menu')).toBeHidden();
      await page.mouse.move(point.x + 50, point.y + 20, { steps: 4 });
      await page.mouse.up({ button: 'right' });
      if (contextTiming === 'release') await dispatchContextMenu();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await expect(page.getByTestId('ctx-menu')).toBeHidden();
      await expect(page.locator('[data-testid="objectlist-ctx-menu"][data-open]')).toHaveCount(0);
      await expect.poll(readCamera).not.toEqual(before);

      expect(await canvas.getAttribute('data-tool-received-click')).toBeNull();
      await page.mouse.move(point.x, point.y);
      await page.mouse.down({ button: 'right' });
      if (contextTiming === 'press') await dispatchContextMenu();
      await page.mouse.up({ button: 'right' });
      if (contextTiming === 'release') await dispatchContextMenu();
      await expect(canvas).toHaveAttribute('data-tool-received-click', 'yes');
      await expect(page.getByTestId('ctx-menu')).toBeHidden();

      // A plain click still opens after release.
      await page.mouse.move(point.x, point.y);
      await page.mouse.down({ button: 'right' });
      if (contextTiming === 'press') await dispatchContextMenu();
      await expect(page.getByTestId('ctx-menu')).toBeHidden();
      await page.mouse.up({ button: 'right' });
      if (contextTiming === 'release') await dispatchContextMenu();
      await expect(page.getByTestId('ctx-menu')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('ctx-menu')).toBeHidden();

      // Cancellation discards an early contextmenu and suppresses a late one.
      await canvas.evaluate((element) => element.addEventListener('pointerdown', (event) => {
        element.dataset.rightPointerId = String((event as PointerEvent).pointerId);
      }, { once: true }));
      await page.mouse.down({ button: 'right' });
      if (contextTiming === 'press') await dispatchContextMenu();
      await canvas.evaluate((element) => element.dispatchEvent(new PointerEvent('pointercancel', {
        bubbles: true, pointerId: Number(element.dataset.rightPointerId), button: 2,
      })));
      await page.mouse.up({ button: 'right' });
      if (contextTiming === 'release') await dispatchContextMenu();
      await expect(page.getByTestId('ctx-menu')).toBeHidden();
      await page.mouse.click(point.x, point.y, { button: 'right' });
      await expect(page.getByTestId('ctx-menu')).toBeVisible();
    } finally {
      await app.close();
    }
  });
}

test('scene context menu: right-click on a model body opens the object menu', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await selectStableRealPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    if (REAL) return;

    const canvas = page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]');
    const box = await canvas.boundingBox();
    if (!box) throw new Error('viewport canvas has no bounding box');
    const pt = await page.evaluate(() =>
      (window as unknown as {
        __orcaE2e?: { projectWorldToScreen?: (p: [number, number, number]) => { x: number; y: number } | null };
      }).__orcaE2e?.projectWorldToScreen?.([10, 10, 10]) ?? null,
    );
    if (!pt) throw new Error('world→screen projection unavailable');
    await page.getByTestId('config-mode-scoped').click();
    const list = page.getByTestId('object-list');
    // The list container's own testid ("object-list") also matches the `object-`
    // prefix, so exclude it — row locators must target the actual rows.
    const objectRows = list.locator('div[data-testid^="object-"]:not([data-testid="object-list"])');
    // Expand the object row to reveal the Instances group (the mock object
    // starts with 2 instances; instance rows render only while expanded).
    await list.locator('[data-testid^="object-expand-"]').first().click();
    await page.mouse.click(box.x + pt.x, box.y + pt.y, { button: 'right' });
    // The empty-scene menu must not appear over a model body; the object menu
    // (same testid as the list's) carries the object-row actions instead.
    await expect(page.getByTestId('ctx-menu')).toHaveCount(0);
    const objectMenu = page.locator('[data-testid="objectlist-ctx-menu"][data-open]');
    await expect(objectMenu).toBeVisible();
    // Rename is not offered in the scene menu (the viewport has no inline
    // editor; the object list still has it).
    await expect(objectMenu.getByTestId('objectlist-rename')).toHaveCount(0);
    await expect(objectMenu.getByTestId('objectlist-printable')).toBeVisible();
    await expect(objectMenu.getByTestId('objectlist-clone')).toBeVisible();
    // The e2e mock fixture is a two-volume, two-instance object — splittable.
    await expect(objectMenu.getByTestId('objectlist-split-objects')).toBeVisible();
    await expect(objectMenu.getByTestId('objectlist-add-instance')).toBeVisible();
    await expect(objectMenu.getByTestId('objectlist-remove-instance')).toBeEnabled();
    // The right-click selected only the clicked instance (instance-level, the
    // same granularity as a plain left-click): exactly one instance row in the
    // Instances group shows selected, and the object row itself does not.
    // The object's own button is inside its first row wrapper; descendants
    // also contain part/instance buttons with independent selection states.
    await expect(list.locator('[data-testid^="instance-"] button[data-state="selected"]')).toHaveCount(1);
    await expect(objectRows.first().locator(':scope > div > button[data-state="selected"]')).toHaveCount(0);
    // With a single object selected the selection-driven Assemble item is
    // absent (needs at least two complete instances).
    await expect(objectMenu.getByTestId('objectlist-assemble')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(objectMenu).toBeHidden();

    // List rows right-click-select with the same granularity as the scene:
    // right-clicking an instance row selects only that instance (exactly one
    // instance row highlights, the object row stays unselected).
    await list.locator('[data-testid^="instance-"]').first().click({ button: 'right' });
    await expect(list.locator('[data-testid^="instance-"] button[data-state="selected"]')).toHaveCount(1);
    await expect(objectRows.first().locator(':scope > div > button[data-state="selected"]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(objectMenu).toBeHidden();

    // An instance geometrically contains every part, but right-clicking an
    // ordinary part row must replace that instance selection with the part.
    // Keep the second-instance anchor rather than silently jumping to the first.
    await list.locator('[data-testid^="instance-"]').nth(1).getByRole('button').first().click();
    const firstPart = list.locator('[data-testid^="part-"]').first();
    await firstPart.click({ button: 'right' });
    await expect(list.locator('[data-testid^="instance-"] button[data-state="selected"]')).toHaveCount(0);
    await expect(list.locator('[data-testid^="part-"] button[data-state="selected"]')).toHaveCount(1);
    await expect(firstPart.locator('button[data-state="selected"]')).toBeVisible();
    await expect(objectMenu.getByTestId('objectlist-printable')).toHaveCount(0);
    await expect(objectMenu.getByTestId('objectlist-add-model_part')).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => (window as unknown as {
      __orcaE2e?: { selectionBoundsWorld?: () => { center: number[] } | null };
    }).__orcaE2e?.selectionBoundsWorld?.()?.center[0])).toBe(60);
    await page.keyboard.press('Escape');

    // Right-clicking a body that is already selected must not change the
    // selection: with two objects fully selected, a right-click on a body
    // keeps both rows selected and Assemble is offered.
    // (All row clicks are positioned on the row's own line — the row div's
    // center lands on the expanded parts/instances rows, and the left ~12px
    // are the expand-toggle span.)
    await objectRows.nth(0).click({ button: 'right', position: { x: 40, y: 4 } });
    await page.getByTestId('objectlist-clone').click();
    await expect.poll(() => objectRows.count()).toBeGreaterThan(1);
    await objectRows.nth(0).locator(':scope > div > button').click({ position: { x: 40, y: 4 } });
    await objectRows.nth(1).locator(':scope > div > button').click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'], position: { x: 40, y: 4 } });
    await expect(objectRows.nth(0).locator(':scope > div > button[data-state="selected"]')).toBeVisible();
    await expect(objectRows.nth(1).locator(':scope > div > button[data-state="selected"]')).toBeVisible();
    // Clone and sidebar expansion can change the camera framing and canvas
    // bounds. Project a current selected body instead of reusing the old hit.
    const currentPoint = await page.evaluate(() => {
      const hook = (window as unknown as { __orcaE2e: {
        modelWorldCenters: () => Array<[number, number, number]>;
        projectWorldToScreen: (point: [number, number, number]) => { x: number; y: number };
      } }).__orcaE2e;
      return hook.projectWorldToScreen(hook.modelWorldCenters()[0]);
    });
    const currentBox = await canvas.boundingBox();
    if (!currentBox) throw new Error('current viewport canvas has no bounding box');
    await page.mouse.click(currentBox.x + currentPoint.x, currentBox.y + currentPoint.y, { button: 'right' });
    await expect(objectMenu).toBeVisible();
    await expect(objectRows.nth(0).locator(':scope > div > button[data-state="selected"]')).toBeVisible();
    await expect(objectRows.nth(1).locator(':scope > div > button[data-state="selected"]')).toBeVisible();
    await expect(objectMenu.getByTestId('objectlist-assemble')).toBeVisible();
  } finally {
    await app.close();
  }
});


test('scene selection: overlapping bodies retain their position on mouse release', async () => {
  test.skip(REAL, 'uses deterministic mock scene projection hooks');
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await page.getByTestId('btn-add-model').click();
    const centers = () => page.evaluate(() => (window as unknown as {
      __orcaE2e: { modelWorldCenters(): Array<[number, number, number]> };
    }).__orcaE2e.modelWorldCenters());
    await expect.poll(centers).toHaveLength(4);
    const canvas = page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]');
    const box = (await canvas.boundingBox())!;
    const project = (p: [number, number, number]) => page.evaluate((point) => (window as unknown as {
      __orcaE2e: { projectWorldToScreen(p: [number, number, number]): { x: number; y: number } };
    }).__orcaE2e.projectWorldToScreen(point), p);
    const second = await project((await centers())[1]);
    await page.mouse.click(box.x + second.x, box.y + second.y);
    await page.getByTestId('gizmo-btn-move').click();
    await page.getByTestId('move-x').fill('15');
    await page.getByTestId('move-x').press('Enter');
    await expect.poll(centers).toEqual([[10, 10, 10], [15, 10, 10], [10, 10, 10], [15, 10, 10]]);
    await page.getByTestId('gizmo-btn-move').click();
    const before = await centers();
    const start = await project([12.5, 10, 10]);
    await page.mouse.move(box.x + start.x, box.y + start.y);
    await page.mouse.down();
    await page.mouse.move(box.x + start.x + 8, box.y + start.y + 4);
    await page.mouse.move(box.x + start.x + 16, box.y + start.y + 8);
    await expect.poll(centers).not.toEqual(before);
    const held = await centers();
    // Exactly one overlapping instance (two volumes) moves, and release must not introduce
    // another delta from a second captured DragControls gesture.
    expect(held.filter((center, index) => JSON.stringify(center) !== JSON.stringify(before[index]))).toHaveLength(2);
    await page.mouse.up();
    await expect(page.getByTestId('history-undo')).toHaveAttribute('aria-label', 'Undo Move');
    await expect.poll(centers).toEqual(held);
    await page.getByTestId('history-undo').click();
    await expect.poll(centers).toEqual(before);
  } finally {
    await app.close();
  }
});

test('scene selection: an unselected body keeps its first drag gesture', async () => {
  test.skip(REAL, 'the real fixture does not expose deterministic canvas projection hooks');
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('history-undo')).toBeEnabled({ timeout: 30_000 });

    const canvas = page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]');
    const box = await canvas.boundingBox();
    if (!box) throw new Error('viewport canvas has no bounding box');
    await expect.poll(() => page.evaluate(() =>
      (window as unknown as {
        __orcaE2e?: { selectionPivotWorld?: () => [number, number, number] | null };
      }).__orcaE2e?.selectionPivotWorld?.(),
    )).toBeNull();
    const center = await page.evaluate(() =>
      (window as unknown as {
        __orcaE2e?: { projectWorldToScreen(q: [number, number, number]): { x: number; y: number } | null };
      }).__orcaE2e?.projectWorldToScreen([10, 10, 10]),
    );
    if (!center) throw new Error('cube-center projection unavailable');
    const historyBefore = await page.getByTestId('history-undo').getAttribute('aria-label');
    const arrange = page.getByTestId('arrange-menu');
    await expect(arrange).toBeEnabled();
    await expect(arrange).toHaveCSS('opacity', '1');

    // Send both native events inside one main-process task. Unlike parallel
    // Playwright calls, this leaves no renderer turn in which React can first
    // publish selection before the threshold-crossing movement arrives.
    await page.mouse.move(box.x + center.x, box.y + center.y);
    await page.waitForTimeout(0);
    await app.evaluate(({ BrowserWindow }, { x, y }) => {
      const contents = BrowserWindow.getAllWindows()[0]?.webContents;
      if (!contents) throw new Error('window missing');
      contents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
      contents.sendInputEvent({ type: 'mouseMove', x: x + 8, y: y + 4, button: 'left' });
    }, { x: box.x + center.x, y: box.y + center.y });
    await expect
      .poll(() => page.evaluate(() =>
        (window as unknown as { __orcaE2e?: { pointerOwner?: () => string } }).__orcaE2e?.pointerOwner?.(),
      ))
      .toBe('body');
    await expect(arrange).toBeEnabled();
    await expect(arrange).toHaveCSS('opacity', '1');
    // DragControls can use the threshold-crossing move to claim ownership
    // before publishing a translation. Continue the same held pointer gesture
    // so the position assertion does not depend on an extra synthetic frame.
    await app.evaluate(({ BrowserWindow }, { x, y }) => {
      BrowserWindow.getAllWindows()[0]?.webContents.sendInputEvent({ type: 'mouseMove', x, y, button: 'left' });
    }, { x: box.x + center.x + 16, y: box.y + center.y + 8 });
    await expect
      .poll(() => page.evaluate(() =>
        (window as unknown as {
          __orcaE2e?: { selectionPivotWorld?: () => [number, number, number] | null };
        }).__orcaE2e?.selectionPivotWorld?.(),
      ))
      .not.toEqual([10, 10, 10]);
    await app.evaluate(({ BrowserWindow }, { x, y }) => {
      BrowserWindow.getAllWindows()[0]?.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    }, { x: box.x + center.x + 16, y: box.y + center.y + 8 });

    await expect
      .poll(() => page.evaluate(() =>
        (window as unknown as {
          __orcaE2e?: { selectionPivotWorld?: () => [number, number, number] | null };
        }).__orcaE2e?.selectionPivotWorld?.(),
      ))
      .not.toEqual([10, 10, 10]);
    await expect.poll(() => page.getByTestId('history-undo').getAttribute('aria-label'))
      .not.toBe(historyBefore);
    const undo = page.getByTestId('history-undo');
    await expect(undo).toHaveAttribute('aria-label', 'Undo Move');
    await expect(arrange).toBeEnabled();
    await expect(arrange).toHaveCSS('opacity', '1');
    await undo.hover();
    await expect(page.locator('[data-slot="tooltip-content"][data-open]')).toContainText('Undo Move');
  } finally {
    await app.close();
  }
});

// Scene-owned selection: a TransformControls handle wins over an overlapping
// DragControls body, and the move panel edits the aggregate pivot for every
// selected instance. The mock e2e fixture has two 20 mm instances at X=0/50.
test('scene selection: gizmo priority, multi-instance move, slice sync, reset', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    const diag = attachRendererDiagnostics(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    try {
      await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
      // Keep the real geometry fixture away from vendor exclusion zones. The
      // default profile is user/preset dependent (and can be Bambu), so this
      // scene test must establish the same printable profile as the full flow
      // before importing and slicing the cube.
      await selectStableRealPrinter(page);
      // Add two real model instances so aggregate-pivot and multi-selection
      // assertions exercise the actual GL volume collection.
      await page.getByTestId('btn-add-model').click();
      if (REAL) await page.getByTestId('btn-add-model').click();
      await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });

      const canvas = page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]');
      const box = await canvas.boundingBox();
      if (!box) throw new Error('viewport canvas has no bounding box');
      if (REAL) {
        // Real builds intentionally do not expose mock projection hooks. Use
        // the actual rendered canvas and camera interaction as the stable
        // contract: slice real geometry, then prove orbiting changes pixels.
        await page.getByTestId('btn-slice').click();
        await expect(page.getByTestId('slicer-status')).toHaveText('Sliced', { timeout: 120_000 });
        const before = await canvas.screenshot();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2, { steps: 6 });
        await page.mouse.up();
        await expect.poll(async () => (await canvas.screenshot()).equals(before), { timeout: 10_000 }).toBe(false);
        return;
      }
      const project = (p: [number, number, number]) =>
        page
          .evaluate(
            (pt) =>
              (window as unknown as {
                __orcaE2e?: { projectWorldToScreen(q: [number, number, number]): { x: number; y: number } | null };
              }).__orcaE2e?.projectWorldToScreen(pt),
            p,
          )
          .then((s) => (s ? { x: box.x + s.x, y: box.y + s.y } : null));

      // The Move toggle can only arm with a non-empty selection: it stays
      // disabled while nothing is selected.
      await expect(page.getByTestId('gizmo-btn-move')).toBeDisabled();

      // Select the first instance. The move panel is part of the gizmo, so
      // nothing appears yet: no panel, no gizmo, and the toolbar button stays
      // unpressed.
      const cubeCenter = await project([10, 10, 10]);
      if (!cubeCenter) throw new Error('cube-center projection unavailable');
      await page.mouse.click(cubeCenter.x, cubeCenter.y);
      await expect(page.getByTestId('move-panel')).toBeHidden();
      // A plain click selection is framed by the white bracket box.
      await expect.poll(() => selectionBoxWorldSegments(page), { timeout: 10_000 })
        .toEqual({ min: [0, 0, 0], max: [20, 20, 20], segmentCount: 24 });

      // The gizmo never auto-activates on selection (gizmo toolbar design):
      // hovering where the move-gizmo X shaft would sit still reads no axis,
      // and the toolbar button stays unpressed.
      const shaftPoint = await project([20, 10, 10]);
      if (!shaftPoint) throw new Error('shaft projection unavailable');
      await page.mouse.move(shaftPoint.x, shaftPoint.y);
      await expect(page.getByTestId('gizmo-btn-move')).toHaveAttribute('aria-pressed', 'false');
      await expect
        .poll(() => page.evaluate(() =>
          (window as unknown as { __orcaE2e?: { gizmoAxis?: () => string | null } }).__orcaE2e?.gizmoAxis?.() ?? null,
        ), { timeout: 10_000 })
        .toBeNull();

      // Arm the gizmo from the toolbar — the move panel appears with it. The
      // panel shows the aggregate bounding-box center, rather than the
      // instance offset, because it is an aggregate pivot.
      await page.getByTestId('gizmo-btn-move').click();
      await expect(page.getByTestId('gizmo-btn-move')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('move-panel')).toBeVisible();
      await expect(page.getByTestId('move-x')).toHaveValue('10.000');
      // An opened gizmo takes over the selection visual — the box hides.
      await expect.poll(() => selectionBoxWorldSegments(page)).toBeNull();

      // Ctrl-select the second instance, then body-drag the first mesh away
      // from the aggregate gizmo. The panel proves the live DragControls path
      // moved the aggregate pivot; controller tests pin equal member deltas.
      const secondCubeCenter = await project([60, 10, 10]);
      if (!secondCubeCenter) throw new Error('second cube projection unavailable');
      await selectMockInstance(page, 1, true);
      await expect(page.getByTestId('move-x')).toHaveValue('35.000');
      // Still hidden while the gizmo stays armed.
      await expect.poll(() => selectionBoxWorldSegments(page)).toBeNull();
      const bodyPivotBefore = await Promise.all(['x', 'y', 'z'].map((axis) =>
        page.getByTestId(`move-${axis}`).inputValue(),
      ));
      await page.mouse.move(cubeCenter.x, cubeCenter.y);
      await page.mouse.down();
      await page.mouse.move(cubeCenter.x + 8, cubeCenter.y + 4);
      await expect
        .poll(() => page.evaluate(() =>
          (window as unknown as { __orcaE2e?: { pointerOwner?: () => string } }).__orcaE2e?.pointerOwner?.(),
        ))
        .toBe('body');
      await page.mouse.move(cubeCenter.x + 40, cubeCenter.y + 20, { steps: 4 });
      await commitTransform(page, () => page.mouse.up());
      await expect
        .poll(async () => Promise.all(['x', 'y', 'z'].map((axis) =>
          page.getByTestId(`move-${axis}`).inputValue(),
        )))
        .not.toEqual(bodyPivotBefore);
      await commitTransform(page, () => page.getByTestId('move-reset').click());
      await expect(page.getByTestId('move-x')).toHaveValue('35.000');

      // A plain click on a selected member retains the group. Toggle the
      // second instance explicitly to return to one instance, so the
      // X-grabber overlaps its mesh below.
      await selectMockInstance(page, 1, true);
      await expect(page.getByTestId('move-x')).toHaveValue('10.000');

      // The X shaft is at the first selection's pivot (10,10,10) plus
      // [10,0,0]. That point is also on the cube, exercising the collision
      // that must belong to TransformControls rather than DragControls.
      const xStart = await project([20, 10, 10]);
      const xEnd = await project([65, 10, 10]);
      if (!xStart || !xEnd) throw new Error('X-arrow projection unavailable');
      // The gizmo has been armed from the toolbar since the first selection.
      // TransformControls.axis only refreshes on a fresh pointermove, so
      // re-approach the shaft until one lands on the rendered gizmo; the
      // cursor always ends at xStart for the drag below.
      await expect
        .poll(
          async () => {
            await page.mouse.move(xStart.x, xStart.y);
            return page.evaluate(
              () =>
                (window as unknown as {
                  __orcaE2e?: { gizmoAxis?: () => string | null };
                }).__orcaE2e?.gizmoAxis?.() ?? null,
            );
          },
          { timeout: 10_000 },
        )
        .toBe('X');
      await page.mouse.down();
      // This is the explicit arbitration assertion: even though the shaft
      // overlaps the mesh, no body drag may start or mutate state.
      await expect
        .poll(() => page.evaluate(() =>
          (window as unknown as { __orcaE2e?: { pointerOwner?: () => string } }).__orcaE2e?.pointerOwner?.(),
        ))
        .toBe('gizmo');
      await page.mouse.move(xEnd.x, xEnd.y, { steps: 5 });
      await commitTransform(page, () => page.mouse.up());
      await expect(page.getByTestId('move-x')).toHaveValue('55.000', { timeout: 10_000 });

      // Reset restores the source transform, then select the second instance
      // additively. Its union bounds are [0,70], pivot X=35.
      await commitTransform(page, () => page.getByTestId('move-reset').click());
      await expect(page.getByTestId('move-x')).toHaveValue('10.000');
      const secondCenter = await project([60, 10, 10]);
      if (!secondCenter) throw new Error('second cube projection unavailable');
      await selectMockInstance(page, 1, true);
      await expect(page.getByTestId('move-x')).toHaveValue('35.000');

      // Numeric edits translate the whole selection by the pivot delta.
      await page.getByTestId('move-x').fill('45');
      await commitTransform(page, () => page.getByTestId('move-x').press('Enter'));
      await expect(page.getByTestId('move-x')).toHaveValue('45.000');

      // Garbage input is rejected and the aggregate pivot remains intact.
      await page.getByTestId('move-y').fill('nope');
      await page.getByTestId('move-y').press('Enter');
      await expect(page.getByTestId('move-y')).toHaveValue('10.000');

      // Disable automatic placement so this explicit Drop to Bed exercise can
      // first lift the selection and then return its aggregate minimum to 0.
      await page.getByTestId('config-mode-scoped').click();
      await page.getByTestId('object-list').locator('div[data-testid^="object-"]:not([data-testid="object-list"])')
        .first().click({ button: 'right', position: { x: 40, y: 4 } });
      await page.getByTestId('objectlist-auto-drop').click();
      await expect(page.getByTestId('history-undo')).toHaveAttribute('aria-label', 'Undo Disable Auto Drop');
      await page.getByTestId('move-z').fill('20');
      await commitTransform(page, () => page.getByTestId('move-z').press('Enter'));
      await expect(page.getByTestId('move-z')).toHaveValue('20.000');
      await commitTransform(page, () => page.getByTestId('move-drop-bed').click());
      await expect(page.getByTestId('move-z')).toHaveValue('10.000');

      // Slice consumes the committed native transforms.
      await page.getByTestId('btn-slice').click();
      await expect(page.getByTestId('slicer-status')).toHaveText('Sliced');
      // Slicing enters passive Preview. Return to Prepare before asserting
      // transform fields: entering Preview closes the gizmo by design.
      await page.locator('#app-tab-prepare').click();
      await page.getByTestId('gizmo-btn-move').click();
      await expect(page.getByTestId('move-x')).toHaveValue('45.000');
    } catch (err) {
      await diag.dump();
      throw err;
    }
  } finally {
    await app.close();
  }
});

// Rotate/scale gizmos (M11): exclusive toolbar toggles, the rotate/scale
// panels, the scale world/local coord toggle, and the multi-selection display
// rules (0° rotate, 100% scale, coord toggle disabled). Gizmo drags use the
// same axis-poll pattern as the move test; the rotate Z ring sits at the
// gizmo radius (~63 mm at the default camera for the first cube's pivot).
test('scene selection: rotate/scale gizmos, panels, coord toggle', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    const diag = attachRendererDiagnostics(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    try {
      await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
      await selectStableRealPrinter(page);
      await page.getByTestId('btn-add-model').click();
      if (REAL) await page.getByTestId('btn-add-model').click();
      await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });

      const canvas = page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]');
      const box = await canvas.boundingBox();
      if (!box) throw new Error('viewport canvas has no bounding box');
      if (REAL) {
        // Real-artifact runs only prove the toolbar/panel surface; the mock
        // path below owns the deterministic gizmo-drag assertions.
        for (const id of ['gizmo-btn-move', 'gizmo-btn-rotate', 'gizmo-btn-scale']) {
          await expect(page.getByTestId(id)).toBeVisible();
          await expect(page.getByTestId(id)).toBeDisabled();
        }
        return;
      }
      const project = (p: [number, number, number]) =>
        page
          .evaluate(
            (pt) =>
              (window as unknown as {
                __orcaE2e?: { projectWorldToScreen(q: [number, number, number]): { x: number; y: number } | null };
              }).__orcaE2e?.projectWorldToScreen(pt),
            p,
          )
          .then((s) => (s ? { x: box.x + s.x, y: box.y + s.y } : null));
      const readAxis = () => page.evaluate(() =>
        (window as unknown as { __orcaE2e?: { gizmoAxis?: () => string | null } }).__orcaE2e?.gizmoAxis?.() ?? null,
      );
      const pollAxisAt = async (points: Array<{ x: number; y: number }>, axis: string) => {
        await expect
          .poll(async () => {
            for (const point of points) {
              await page.mouse.move(point.x, point.y);
              if ((await readAxis()) === axis) return axis;
            }
            return null;
          }, { timeout: 10_000 })
          .toBe(axis);
      };

      // All three gizmo toggles need a selection to arm.
      for (const id of ['gizmo-btn-move', 'gizmo-btn-rotate', 'gizmo-btn-scale']) {
        await expect(page.getByTestId(id)).toBeDisabled();
      }

      const cubeCenter = await project([10, 10, 10]);
      if (!cubeCenter) throw new Error('cube-center projection unavailable');
      await page.mouse.click(cubeCenter.x, cubeCenter.y);
      // Selection alone opens nothing — panels ride with their gizmos.
      for (const panel of ['move-panel', 'rotate-panel', 'scale-panel']) {
        await expect(page.getByTestId(panel)).toBeHidden();
      }

      // Arm Scale first (before any rotation), so the world-axis shaft drag
      // and the size/factor relationship stay axis-aligned.
      await page.getByTestId('gizmo-btn-scale').click();
      await expect(page.getByTestId('gizmo-btn-scale')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('gizmo-btn-move')).toHaveAttribute('aria-pressed', 'false');
      await expect(page.getByTestId('scale-panel')).toBeVisible();
      await expect(page.getByTestId('rotate-panel')).toBeHidden();
      await expect(page.getByTestId('scale-factor-x')).toHaveValue('100.0');
      await expect(page.getByTestId('scale-size-x')).toHaveValue('20.000');

      // Drag the X shaft like the move test: pivot + [10,0,0] → [45,10,10].
      const xStart = await project([20, 10, 10]);
      const xEnd = await project([45, 10, 10]);
      if (!xStart || !xEnd) throw new Error('scale X-arrow projection unavailable');
      await pollAxisAt([xStart], 'X');
      await page.mouse.down();
      await page.mouse.move(xEnd.x, xEnd.y, { steps: 5 });
      await commitTransform(page, () => page.mouse.up());
      await expect
        .poll(async () => page.getByTestId('scale-factor-x').inputValue(), { timeout: 10_000 })
        .not.toBe('100.0');
      // Size = 20 mm × factor/100 — both inputs move together.
      const factorPct = Number.parseFloat(await page.getByTestId('scale-factor-x').inputValue());
      const sizeMm = Number.parseFloat(await page.getByTestId('scale-size-x').inputValue());
      expect(Math.abs(sizeMm - factorPct / 5)).toBeLessThan(1);

      // World/Local toggle: local is available for a single selection and
      // flips back; both buttons keep the armed state in sync.
      await page.getByTestId('scale-space-local').click();
      await expect(page.getByTestId('scale-space-local')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('scale-space-world')).toHaveAttribute('aria-pressed', 'false');
      await page.getByTestId('scale-space-world').click();
      await expect(page.getByTestId('scale-space-world')).toHaveAttribute('aria-pressed', 'true');

      // Multi-selection forces world space and disables the coord toggle; the
      // factor inputs fall back to the neutral 100%.
      await selectMockInstance(page, 1, true);
      await expect(page.getByTestId('scale-space-world')).toBeDisabled();
      await expect(page.getByTestId('scale-space-local')).toBeDisabled();
      await expect(page.getByTestId('scale-factor-x')).toHaveValue('100.0');
      await selectMockInstance(page, 1, true);
      await expect(page.getByTestId('scale-space-local')).toBeEnabled();

      // Panel edits: factor input sets the absolute percent, size input sets
      // the target dimension, Reset restores the original.
      await page.getByTestId('scale-factor-x').fill('200');
      await commitTransform(page, () => page.getByTestId('scale-factor-x').press('Enter'));
      await expect(page.getByTestId('scale-factor-x')).toHaveValue('200.0');
      await expect(page.getByTestId('scale-size-x')).toHaveValue('40.000');
      await page.getByTestId('scale-size-y').fill('60');
      await commitTransform(page, () => page.getByTestId('scale-size-y').press('Enter'));
      await expect(page.getByTestId('scale-size-y')).toHaveValue('60.000');
      await expect(page.getByTestId('scale-factor-y')).toHaveValue('300.0');
      await commitTransform(page, () => page.getByTestId('scale-reset').click());
      await expect(page.getByTestId('scale-factor-x')).toHaveValue('100.0');
      await expect(page.getByTestId('scale-size-x')).toHaveValue('20.000');

      // Rotate gizmo: exclusive with scale — arming rotate hides the scale
      // panel. The Z ring (X-Y plane) projects to a screen ellipse around the
      // CURRENT selection pivot (scale edits can move the anchor relative to
      // a fixed world point, so aim at the live pivot, not the initial cube
      // center).
      await page.getByTestId('gizmo-btn-rotate').click();
      await expect(page.getByTestId('gizmo-btn-rotate')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('gizmo-btn-scale')).toHaveAttribute('aria-pressed', 'false');
      await expect(page.getByTestId('rotate-panel')).toBeVisible();
      await expect(page.getByTestId('scale-panel')).toBeHidden();
      await expect(page.getByTestId('rotate-x')).toHaveValue('0.0');
      const pivotScreen = await page.evaluate(() =>
        (window as unknown as {
          __orcaE2e?: { projectSelectionPivot?: () => { x: number; y: number } | null };
        }).__orcaE2e?.projectSelectionPivot?.() ?? null,
      );
      if (!pivotScreen) throw new Error('selection-pivot projection unavailable');
      const pivotX = box.x + pivotScreen.x;
      const pivotY = box.y + pivotScreen.y;

      // Re-approach the Z ring in SCREEN space until a pointermove lands on
      // it, then drag along the ring. The invisible picker rings sit at
      // 0.5× the handle scale; with the default camera the Z ring projects
      // to a screen ellipse around the pivot (about 100 px wide and 75–100 px
      // tall in the current viewport) — projecting world-space ring points
      // misses it because the perspective mapping is not uniform.
      const ringCandidates = [
        // The picker ring is an ellipse in this perspective camera. Probe
        // points around its live screen-space perimeter, rather than the
        // center/right-edge points that can resolve to XYZE/Y handles.
        { dx: 0, dy: -75 },
        { dx: 50, dy: -75 },
        { dx: 100, dy: -50 },
        { dx: 100, dy: 25 },
        { dx: 50, dy: 75 },
        { dx: 0, dy: 100 },
        { dx: -50, dy: 100 },
        { dx: -100, dy: 75 },
        { dx: -100, dy: 25 },
        { dx: -100, dy: -50 },
        { dx: -50, dy: -75 },
      ];
      const ringStart = ringCandidates.map(({ dx, dy }) => ({
        x: pivotX + dx,
        y: pivotY + dy,
      }));
      await pollAxisAt(ringStart, 'Z');
      // The hover reference axis line must pass through the live selection
      // pivot, not the scene origin — three-stdlib anchors it at
      // worldPositionStart (only captured at pointerdown), which the gizmo
      // keeps synced to the pivot between drags.
      await expect
        .poll(async () => {
          const line = await page.evaluate(() =>
            (window as unknown as {
              __orcaE2e?: { gizmoAxisLineWorldPosition?: () => [number, number, number] | null };
            }).__orcaE2e?.gizmoAxisLineWorldPosition?.() ?? null,
          );
          const pivot = await page.evaluate(() =>
            (window as unknown as {
              __orcaE2e?: { selectionPivotWorld?: () => [number, number, number] | null };
            }).__orcaE2e?.selectionPivotWorld?.() ?? null,
          );
          if (!line || !pivot) return false;
          return line.every((component, axis) => Math.abs(component - pivot[axis]) < 1);
        }, { timeout: 10_000 })
        .toBe(true);
      await page.mouse.down();
      // Drag to a second point on the Z ring (left arc) for a substantial
      // rotation; the axis is locked once the drag starts, so the path
      // between the two ring points only affects the rotation angle.
      await page.mouse.move(pivotX - 84, pivotY + 14, { steps: 5 });
      await commitTransform(page, () => page.mouse.up());
      await expect
        .poll(async () => page.getByTestId('rotate-z').inputValue(), { timeout: 10_000 })
        .not.toBe('0.0');

      // Panel edits set absolute degrees (single selection); garbage reverts.
      await page.getByTestId('rotate-x').fill('90');
      await commitTransform(page, () => page.getByTestId('rotate-x').press('Enter'));
      await expect(page.getByTestId('rotate-x')).toHaveValue('90.0');
      await page.getByTestId('rotate-y').fill('nope');
      await page.getByTestId('rotate-y').press('Enter');
      await expect(page.getByTestId('rotate-y')).toHaveValue('0.0');
      await commitTransform(page, () => page.getByTestId('rotate-reset').click());
      await expect(page.getByTestId('rotate-x')).toHaveValue('0.0');

      // Closing the gizmo (toggle off) restores the selection box.
      await page.getByTestId('gizmo-btn-rotate').click();
      await expect(page.getByTestId('gizmo-btn-rotate')).toHaveAttribute('aria-pressed', 'false');
      await expect(page.getByTestId('rotate-panel')).toBeHidden();
      // It frames the CURRENT selection bounds (the gizmo edits above can
      // legitimately move the pivot), still as one 24-segment box.
      await expect
        .poll(async () => {
          const box = await selectionBoxWorldSegments(page);
          const bounds = await page.evaluate(() =>
            (window as unknown as {
              __orcaE2e?: { selectionBoundsWorld?: () => { min: number[]; max: number[] } | null };
            }).__orcaE2e?.selectionBoundsWorld?.() ?? null,
          );
          if (!box || !bounds) return false;
          return box.segmentCount === 24
            && box.min.every((v, i) => Math.abs(v - bounds.min[i]) < 1e-6)
            && box.max.every((v, i) => Math.abs(v - bounds.max[i]) < 1e-6);
        }, { timeout: 10_000 })
        .toBe(true);
    } catch (err) {
      await diag.dump();
      throw err;
    }
  } finally {
    await app.close();
  }
});

// Rotated transforms must still behave correctly: a world-axis scale has to
// change the WORLD dimension (not a permuted local axis), and Drop to bed has
// to land the rotated object's lowest point on the plate. Uses panel inputs
// (deterministic) plus the mock bounds hook; the REAL path is a smoke check.
test('scene transforms: rotated world-scale and drop-to-bed', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    const diag = attachRendererDiagnostics(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    try {
      await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
      await selectStableRealPrinter(page);
      await page.getByTestId('btn-add-model').click();
      if (REAL) await page.getByTestId('btn-add-model').click();
      await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
      if (REAL) return;

      await selectMockInstance(page, 0, false);
      const bounds = () => page.evaluate(() =>
        (window as unknown as {
          __orcaE2e?: { selectionBoundsWorld?: () => {
            min: [number, number, number];
            max: [number, number, number];
            center: [number, number, number];
            size: [number, number, number];
          } | null };
        }).__orcaE2e?.selectionBoundsWorld?.() ?? null,
      );

      // Rotate to the reported general angle. A world scale on this must now
      // store an exact sheared affine matrix: world-X doubles, world-Y/Z stay.
      await page.getByTestId('gizmo-btn-rotate').click();
      await page.getByTestId('rotate-x').fill('-16');
      await commitTransform(page, () => page.getByTestId('rotate-x').press('Enter'));
      await page.getByTestId('rotate-y').fill('41.8');
      await commitTransform(page, () => page.getByTestId('rotate-y').press('Enter'));
      await page.getByTestId('rotate-z').fill('163.8');
      await commitTransform(page, () => page.getByTestId('rotate-z').press('Enter'));
      const rotated = await bounds();
      if (!rotated) throw new Error('selection bounds unavailable');

      // World scale ×2 on X must double the world-X width and leave Y/Z alone.
      await page.getByTestId('gizmo-btn-scale').click();
      await page.getByTestId('scale-space-world').click();
      await page.getByTestId('scale-factor-x').fill('200');
      await commitTransform(page, () => page.getByTestId('scale-factor-x').press('Enter'));
      const scaled = await bounds();
      if (!scaled) throw new Error('scaled bounds unavailable');
      expect(scaled.size[0]).toBeCloseTo(rotated.size[0] * 2, 5);
      expect(scaled.size[1]).toBeCloseTo(rotated.size[1], 5);
      expect(scaled.size[2]).toBeCloseTo(rotated.size[2], 5);
      // The object stays centered on its pivot.
      expect(scaled.center[0]).toBeCloseTo(rotated.center[0], 5);
      expect(scaled.center[1]).toBeCloseTo(rotated.center[1], 5);
      expect(scaled.center[2]).toBeCloseTo(rotated.center[2], 5);
    } catch (err) {
      await diag.dump();
      throw err;
    }
  } finally {
    await app.close();
  }
});

// Gizmo keyboard shortcuts (OrcaSlicer bindings): M / R / S toggle
// move/rotate/scale (refusing with an empty selection), Esc deselects all
// (which also closes the gizmo).
test('scene gizmo cards share navigator clearance and Arrange closes on tool or scene input', async () => {
  test.skip(REAL, 'shared DOM layout and interaction use the mock runtime');
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('preset-select')).toBeVisible();
    await selectStableRealPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled();
    await selectMockInstance(page, 0);
    await page.getByTestId('gizmo-btn-rotate').click();
    await expect(page.getByTestId('gizmo-options').getByTestId('rotate-panel')).toBeVisible();
    await page.getByTestId('arrange-menu').click();
    await expect(page.getByTestId('rotate-panel')).toBeHidden();
    await expect(page.getByTestId('arrangement-panel')).toBeVisible();
    await page.getByTestId('arrange-distance').click();
    await expect(page.getByTestId('arrangement-panel')).toBeVisible();
    const assertClearance = async () => {
      const viewport = (await page.getByTestId('viewport').boundingBox())!;
      const toolbar = (await page.getByTestId('gizmo-toolbar').boundingBox())!;
      const options = (await page.getByTestId('gizmo-options').boundingBox())!;
      expect(options.x).toBeGreaterThanOrEqual(toolbar.x + toolbar.width);
      for (const card of [toolbar, options]) {
        expect(card.y).toBeGreaterThanOrEqual(viewport.y + 56);
        expect(card.y + card.height).toBeLessThanOrEqual(viewport.y + viewport.height - 160);
      }
    };
    await assertClearance();
    await page.setViewportSize({ width: 1280, height: 600 });
    await assertClearance();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByTestId('gizmo-btn-move').click();
    await expect(page.getByTestId('arrangement-panel')).toBeHidden();
    await expect(page.getByTestId('move-panel')).toBeVisible();
    await page.getByTestId('arrange-menu').click();
    await expect(page.getByTestId('move-panel')).toBeHidden();
    await expect(page.getByTestId('arrangement-panel')).toBeVisible();
    const viewport = (await page.getByTestId('viewport').boundingBox())!;
    await page.mouse.click(viewport.x + viewport.width - 40, viewport.y + 80);
    await expect(page.getByTestId('arrangement-panel')).toBeHidden();
    await page.getByTestId('arrange-menu').click();
    await selectMockInstance(page, 0);
    await page.getByTestId('viewport').focus();
    await page.keyboard.press('r');
    await expect(page.getByTestId('arrangement-panel')).toBeHidden();
    await expect(page.getByTestId('rotate-panel')).toBeVisible();
  } finally { await app.close(); }
});

test('scene transforms: gizmo keyboard shortcuts', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    const diag = attachRendererDiagnostics(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    try {
      await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
      await selectStableRealPrinter(page);
      await page.getByTestId('btn-add-model').click();
      if (REAL) await page.getByTestId('btn-add-model').click();
      await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
      if (REAL) return;

      await selectMockInstance(page, 0, false);

      // R arms the rotate gizmo.
      await page.keyboard.press('r');
      await expect(page.getByTestId('rotate-panel')).toBeVisible();
      await expect(page.getByTestId('gizmo-btn-rotate')).toHaveAttribute('aria-pressed', 'true');

      // Esc deselects all, which closes the gizmo and empties the selection.
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('rotate-panel')).toBeHidden();
      await expect(page.getByTestId('gizmo-btn-rotate')).toHaveAttribute('aria-pressed', 'false');
      await expect(page.getByTestId('gizmo-btn-move')).toBeDisabled();
      await expect.poll(() => selectionBoxWorldSegments(page)).toBeNull();

      // Re-select, then S arms scale, M switches to move, Esc deselects.
      await selectMockInstance(page, 0, false);
      await page.keyboard.press('s');
      await expect(page.getByTestId('scale-panel')).toBeVisible();
      await page.keyboard.press('m');
      await expect(page.getByTestId('move-panel')).toBeVisible();
      await expect(page.getByTestId('scale-panel')).toBeHidden();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('move-panel')).toBeHidden();
      await expect(page.getByTestId('gizmo-btn-move')).toBeDisabled();

      // Del deletes the complete object behind the selection. The mock fixture
      // holds a single object, so the plate empties and slice/clear disable.
      await selectMockInstance(page, 0, false);
      await page.keyboard.press('Delete');
      // Clear Scene moved into the scene right-click menu; after the plate
      // empties the item is present but disabled.
      const canvas = page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]');
      const box = await canvas.boundingBox();
      if (!box) throw new Error('viewport canvas has no bounding box');
      await rightClickEmptyScene(page, box);
      await expect(page.getByTestId('ctx-menu')).toBeVisible();
      await expect(page.getByTestId('btn-clear-scene')).toBeDisabled();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('btn-slice')).toBeDisabled();
    } catch (err) {
      await diag.dump();
      throw err;
    }
  } finally {
    await app.close();
  }
});

// Box selection (Shift+drag): a marquee selects the complete instances whose
// projected bounds intersect it; Shift+Ctrl/Cmd unions; a Shift+drag over
// empty space clears. The marquee element tracks the drag and disappears on
// release, and plain clicks keep their existing semantics.
test('scene selection: shift+drag box selection (replace, additive, clear)', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    const diag = attachRendererDiagnostics(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    try {
      await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
      await selectStableRealPrinter(page);
      await page.getByTestId('btn-add-model').click();
      if (REAL) await page.getByTestId('btn-add-model').click();
      await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });

      const canvas = page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]');
      const box = await canvas.boundingBox();
      if (!box) throw new Error('viewport canvas has no bounding box');
      const selectionCount = () => page.evaluate(() =>
        (window as unknown as {
          __orcaE2e?: { selectionInstanceCount?: () => number };
        }).__orcaE2e?.selectionInstanceCount?.() ?? 0,
      );
      if (REAL) {
        // Real-artifact runs only prove the gesture does not break the
        // viewport; the mock path below owns the deterministic assertions.
        await page.keyboard.down('Shift');
        await page.mouse.move(box.x + box.width / 2 - 100, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width / 2 + 100, box.y + box.height / 2, { steps: 6 });
        await page.mouse.up();
        await page.keyboard.up('Shift');
        return;
      }
      const project = (p: [number, number, number]) =>
        page
          .evaluate(
            (pt) =>
              (window as unknown as {
                __orcaE2e?: { projectWorldToScreen(q: [number, number, number]): { x: number; y: number } | null };
              }).__orcaE2e?.projectWorldToScreen(pt),
            p,
          )
          .then((s) => (s ? { x: box.x + s.x, y: box.y + s.y } : null));

      await expect(page.getByTestId('gizmo-btn-move')).toBeDisabled();

      // Shift+drag around both fixture cubes (X∈[0,20] and X∈[50,70]).
      const marqueeStart = await project([-2, -2, 10]);
      const marqueeEnd = await project([72, 22, 10]);
      if (!marqueeStart || !marqueeEnd) throw new Error('marquee projection unavailable');
      await page.keyboard.down('Shift');
      await page.mouse.move(marqueeStart.x, marqueeStart.y);
      await page.mouse.down();
      await page.mouse.move(marqueeEnd.x, marqueeEnd.y, { steps: 8 });
      await expect(page.getByTestId('box-select-marquee')).toBeVisible();
      await page.mouse.up();
      await page.keyboard.up('Shift');
      await expect(page.getByTestId('box-select-marquee')).toBeHidden();
      await expect.poll(selectionCount, { timeout: 10_000 }).toBe(2);
      await expect(page.getByTestId('gizmo-btn-move')).toBeEnabled();
      // ONE aggregate bracket box frames the union of both cubes, never a
      // per-instance box — OrcaSlicer's selection renders a single bounds box.
      await expect.poll(() => selectionBoxWorldSegments(page), { timeout: 10_000 })
        .toEqual({ min: [0, 0, 0], max: [70, 20, 20], segmentCount: 24 });

      // A plain click on a member of the group keeps the complete selection —
      // the marquee gesture must not change click semantics.
      const firstCenter = await project([10, 10, 10]);
      if (!firstCenter) throw new Error('first cube projection unavailable');
      await page.mouse.click(firstCenter.x, firstCenter.y);
      await expect.poll(selectionCount).toBe(2);

      // Shift+drag over empty space clears the selection.
      await page.keyboard.down('Shift');
      await page.mouse.move(box.x + box.width - 60, box.y + 90);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width - 100, box.y + 140, { steps: 6 });
      await page.mouse.up();
      await page.keyboard.up('Shift');
      await expect.poll(selectionCount).toBe(0);
      await expect(page.getByTestId('gizmo-btn-move')).toBeDisabled();
      await expect.poll(() => selectionBoxWorldSegments(page)).toBeNull();

      // Shift+Ctrl+drag over the second cube unions it with the first.
      await page.mouse.click(firstCenter.x, firstCenter.y);
      await expect.poll(selectionCount).toBe(1);
      await expect.poll(() => selectionBoxWorldSegments(page))
        .toEqual({ min: [0, 0, 0], max: [20, 20, 20], segmentCount: 24 });
      const secondStart = await project([52, -2, 10]);
      const secondEnd = await project([68, 22, 10]);
      if (!secondStart || !secondEnd) throw new Error('second-cube marquee projection unavailable');
      await page.keyboard.down(process.platform === 'darwin' ? 'Meta' : 'Control');
      await page.keyboard.down('Shift');
      await page.mouse.move(secondStart.x, secondStart.y);
      await page.mouse.down();
      await page.mouse.move(secondEnd.x, secondEnd.y, { steps: 6 });
      await page.mouse.up();
      await page.keyboard.up('Shift');
      await page.keyboard.up(process.platform === 'darwin' ? 'Meta' : 'Control');
      await expect.poll(selectionCount).toBe(2);
      await expect.poll(() => selectionBoxWorldSegments(page))
        .toEqual({ min: [0, 0, 0], max: [70, 20, 20], segmentCount: 24 });

      // A plain Shift+drag over the second cube replaces the selection.
      await page.keyboard.down('Shift');
      await page.mouse.move(secondStart.x, secondStart.y);
      await page.mouse.down();
      await page.mouse.move(secondEnd.x, secondEnd.y, { steps: 6 });
      await page.mouse.up();
      await page.keyboard.up('Shift');
      await expect.poll(selectionCount).toBe(1);
      await expect.poll(() => selectionBoxWorldSegments(page))
        .toEqual({ min: [50, 0, 0], max: [70, 20, 20], segmentCount: 24 });

      // A primary click on empty canvas still clears after the right-button
      // missed-pointer guard; no marquee or keyboard modifier is involved.
      await page.mouse.click(box.x + box.width - 60, box.y + 90);
      await expect.poll(selectionCount).toBe(0);
      await expect(page.getByTestId('gizmo-btn-move')).toBeDisabled();
      await expect.poll(() => selectionBoxWorldSegments(page)).toBeNull();
    } catch (err) {
      await diag.dump();
      throw err;
    }
  } finally {
    await app.close();
  }
});


test('preview actions: real seam and retraction markers have independent GPU visibility', async () => {
  test.skip(!REAL, 'Requires native GCodeProcessor event vertices');
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    const shaderErrors: string[] = [];
    page.on('console', (message) => { if (/Shader Error|VALIDATE_STATUS|Error compiling shader/i.test(message.text())) shaderErrors.push(message.text()); });
    await selectStableRealPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId('btn-slice').click();
    await expect(page.getByTestId('slicer-status')).toHaveText('Sliced', { timeout: 60_000 });
    await page.locator('#app-tab-preview').click();
    const counts = () => page.evaluate(() => (window as unknown as { __orcaE2e?: { gpuStreamingMoveCounts?(): Record<number, number> } }).__orcaE2e?.gpuStreamingMoveCounts?.() ?? {});
    await expect.poll(async () => (await counts())[3] ?? 0).toBeGreaterThan(0);
    await expect.poll(async () => (await counts())[1] ?? 0).toBeGreaterThan(0);
    const initial = await counts();
    for (const type of [9, 1, 2, 3, 4]) {
      if (!(initial[type] > 0)) continue;
      const toggle = page.getByTestId(`preview-move-visibility-${type}`);
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-pressed', 'false');
      await expect.poll(async () => (await counts())[type] ?? 0).toBe(0);
      await toggle.click();
      await expect.poll(async () => (await counts())[type] ?? 0).toBe(initial[type]);
    }
    for (const feature of await page.locator('[data-testid^="preview-feature-visibility-"]').all()) await feature.click();
    await expect.poll(async () => (await counts())[10] ?? 0).toBe(0);
    expect((await counts())[3]).toBe(initial[3]);
    await page.evaluate(() => {
      const hooks = (window as unknown as { __orcaE2e?: {
        modelWorldCenters?(): number[][];
        setCameraView?(position: number[], target: number[]): void;
      } }).__orcaE2e;
      const center = hooks?.modelWorldCenters?.()[0];
      if (!center) throw new Error('Missing preview model centre');
      hooks?.setCameraView?.([center[0] + 38, center[1] - 48, center[2] + 44], center);
    });
    const screenshot = test.info().outputPath('independent-seam-markers.png');
    await page.screenshot({ path: screenshot });
    await test.info().attach('independent-seam-markers', { path: screenshot, contentType: 'image/png' });
    expect(shaderErrors).toEqual([]);
  } finally { await app.close(); }
});


test('object add menus follow Orca selection rules and undo redo added parts', async () => {
  const { app } = await launchApp();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId('preset-select')).toBeVisible({ timeout: PRESET_READY_TIMEOUT });
    await selectStableRealPrinter(page);
    await page.getByTestId('btn-add-model').click();
    await expect(page.getByTestId('btn-slice')).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId('config-mode-scoped').click();
    const list = page.getByTestId('object-list');
    const objectRows = list.locator('div[data-testid^="object-"]:not([data-testid="object-list"])');
    await list.locator('[data-testid^="object-expand-"]').first().click();
    const button = objectRows.first().getByRole('button').first();
    const parts = list.locator('[data-testid^="part-"]');
    const before = await parts.count();
    await button.click({ button: 'right' });
    for (const type of ['model_part', 'negative_volume', 'parameter_modifier', 'support_blocker', 'support_enforcer'])
      await expect(page.getByTestId(`objectlist-add-${type}`)).toBeVisible();
    await page.getByTestId('objectlist-add-negative_volume').click();
    const submenu = page.getByTestId('objectlist-add-negative_volume-menu');
    await expect(submenu.getByRole('menuitem')).toHaveText(['Load...', 'Cube', 'Cylinder', 'Sphere', 'Cone', 'Disc', 'Torus']);
    await page.getByTestId('objectlist-add-negative_volume-Cube').click();
    await expect(parts).toHaveCount(before + 1);
    const added = parts.filter({ hasText: 'Generic-Cube' });
    await added.click({ button: 'right' });
    await expect(page.getByTestId('objectlist-add-model_part')).toHaveCount(0);
    await expect(page.getByTestId('objectlist-change-filament')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.getByTestId('history-undo').click();
    await expect(parts).toHaveCount(before);
    await page.getByTestId('history-redo').click();
    await expect(parts).toHaveCount(before + 1);
    await added.click({ button: 'right' });
    await expect(page.getByTestId('objectlist-add-model_part')).toHaveCount(0);
    await page.keyboard.press('Escape');
    if (!REAL) {
      // Preserve a multiple-object selection on right-click: no Add Part menus.
      await button.click({ button: 'right' });
      await page.getByTestId('objectlist-clone').click();
      await expect(objectRows).toHaveCount(2);
      await objectRows.first().getByRole('button').first().click();
      await objectRows.last().getByRole('button').first().click({ modifiers: ['ControlOrMeta'] });
      await objectRows.last().getByRole('button').first().click({ button: 'right' });
      await expect(page.getByTestId('objectlist-assemble')).toBeVisible();
      await expect(page.getByTestId('objectlist-add-model_part')).toHaveCount(0);
    }
  } finally { await app.close(); }
});
