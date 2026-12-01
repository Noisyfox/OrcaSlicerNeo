import { expect, type Page, type TestInfo } from '@playwright/test';
import { ready, selectPrinter } from './arrangement-journey';
import { booleanMeshes } from './mesh-boolean-journey';

// Each projected patch is inside a flat cabin pillar and straddles Z=24.
// Count columns crossed by a contrasting line, allowing isolated AA pixels.
async function seamColumns(page: Page, clip: { x: number; y: number; width: number; height: number }, path: string) {
  const image = await page.screenshot({ clip, scale: 'css', path });
  return page.evaluate(async encoded => {
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const { width, height, data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let columns = 0;
    for (let x = 0; x < width; x++) {
      const top = 4 * x;
      for (let y = 1; y < height; y++) {
        const i = top + 4 * y * width;
        if ([0, 1, 2].some(channel => Math.abs(data[i + channel] - data[top + channel]) > 6)) {
          columns++;
          break;
        }
      }
    }
    return columns;
  }, image.toString('base64'));
}

export async function benchyCutOutlineJourney(page: Page, info: TestInfo) {
  await ready(page);
  await selectPrinter(page);
  await page.getByTestId('btn-add-model').click();
  await expect.poll(async () => (await booleanMeshes(page)).length).toBe(1);
  await page.getByTestId('config-mode-scoped').click();
  const row = (id: number) => page.getByTestId('object-' + id).getByRole('button').first();
  const [original] = await booleanMeshes(page);
  await row(original.objectId).click();
  const viewport = page.getByTestId('viewport');
  const canvas = (await viewport.locator('canvas[data-engine^="three.js"]').boundingBox())!;
  const [x, y] = await page.evaluate(() => (window as any).__orcaE2e.selectionBoundsWorld().center);
  const view = () => page.evaluate(([x, y]) =>
    (window as any).__orcaE2e.setCameraView([x + 12, y - 95, 52], [x, y, 23]), [x, y]);
  const project = (point: number[]) => page.evaluate(p => (window as any).__orcaE2e.projectWorldToScreen(p), point);
  async function checkWalls(stage: string) {
    await view();
    await expect.poll(() => page.evaluate(() => (window as any).__orcaE2e.modelPaintResources()
      .filter((mesh: { selectionOutlines: unknown[] }) => mesh.selectionOutlines.length).length)).toBe(1);
    for (const dx of [-7, 8.5]) {
      const pillar = await project([x + dx, y - 8.5, 24]);
      const clip = { x: Math.round(canvas.x + pillar.x) - 6, y: Math.round(canvas.y + pillar.y) - 8,
        width: 12, height: 17 };
      const columns = await seamColumns(page, clip, info.outputPath(stage + '-pillar-' + dx + '.png'));
      expect(columns, stage + ' selected pillar ' + dx).toBeLessThan(clip.width / 3);
    }
  }
  await checkWalls('original');
  await viewport.focus();
  await page.keyboard.press('c');
  const panel = page.getByTestId('cut-panel');
  const height = panel.getByRole('spinbutton', { name: 'Cut position Z' });
  await height.fill('24');
  await height.press('Enter');
  await panel.getByRole('combobox', { name: 'Side A' }).click();
  await page.getByRole('option', { name: 'Place on cut', exact: true }).click();
  await expect(panel.getByRole('combobox', { name: 'Side B' })).toContainText('Keep orientation');
  await expect.poll(() => page.evaluate(() => (window as any).__orcaE2e.cutGizmoEvidence().sectionLoops ?? 0)).toBeGreaterThan(0);
  await view();
  const roof = await project([x - 3, y, 40]);
  await page.mouse.click(canvas.x + roof.x, canvas.y + roof.y, { button: 'right' });
  await expect(panel.getByTestId('cut-piece-count')).toHaveText('1 reassigned');
  await panel.getByRole('button', { name: 'Perform cut' }).click();
  await expect.poll(async () => (await booleanMeshes(page)).length).toBe(2);
  const hull = (await booleanMeshes(page)).sort((a, b) => b.volume - a.volume)[0];
  expect(hull.bounds.max[2], 'the hull still contains the roof and chimney').toBeCloseTo(original.bounds.max[2], 2);
  await row(hull.objectId).click();
  await checkWalls('regrouped');
  await page.screenshot({ clip: canvas, path: info.outputPath('selected-cut-benchy.png') });
}
