import { expect, type Page } from '@playwright/test';
import { openCutPrimitive } from './cut-journey';

type Variant = 'Plug prism' | 'Plug frustum' | 'Dowel' | 'Snap';
type Point = { x: number; y: number };

// Read the displayed pixels. A mesh that passes picking and geometry checks
// can still be hidden by the cut cap in the depth buffer.
async function samplePixels(page: Page, points: Point[]) {
  const x = Math.min(...points.map(p => p.x)), y = Math.min(...points.map(p => p.y));
  const width = Math.max(...points.map(p => p.x)) - x + 1, height = Math.max(...points.map(p => p.y)) - y + 1;
  const png = await page.screenshot({ scale: 'css', clip: { x, y, width, height } });
  return page.evaluate(async ({ encoded, points }) => {
    const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    return points.map(p => Array.from(ctx.getImageData(p.x, p.y, 1, 1).data).slice(0, 3));
  }, { encoded: png.toString('base64'), points: points.map(p => ({ x: p.x - x, y: p.y - y })) });
}

export async function cutConnectorVisibilityJourney(page: Page, variant: Variant) {
  const { viewport, panel } = await openCutPrimitive(page);
  const editor = page.getByTestId('cut-connectors');
  const rect = (await viewport.locator('canvas[data-engine^="three.js"]').boundingBox())!;
  const center: number[] = await page.evaluate(() => (window as any).__orcaE2e.selectionBoundsWorld().center);
  const above = [0, 0, 80], oblique = [0, -75, 52];
  async function aim(offset: number[]) {
    await page.evaluate(({ center, offset }) => {
      (window as any).__orcaE2e.setCameraView(center.map((v, i) => v + offset[i]), center);
    }, { center, offset });
  }
  async function project(positions: number[][]): Promise<Point[]> {
    const local: Point[] = await page.evaluate(points => points.map(p => (window as any).__orcaE2e.projectWorldToScreen(p)), positions);
    return local.map(p => ({ x: Math.round(rect.x + p.x), y: Math.round(rect.y + p.y) }));
  }
  const choose = async (label: string, value: string) => {
    const combo = editor.getByRole('combobox', { name: label, exact: true });
    if (await combo.textContent() === value) return;
    await combo.click();
    await page.getByRole('option', { name: value, exact: true }).click();
  };
  await panel.getByRole('button', { name: 'Connectors' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__orcaE2e.cutGizmoEvidence().visibleSides)).toEqual([false]);
  await choose('Type', variant.startsWith('Plug') ? 'Plug' : variant);
  if (variant === 'Plug frustum') await choose('Style', 'Frustum');
  const shapes = variant === 'Snap' ? ['Circle'] : ['Triangle', 'Square', 'Hexagon', 'Circle'];
  const anchors = shapes.map((_, i) => [center[0] + (i % 2 ? -5 : 5), center[1] + (i < 2 ? 5 : -5), center[2]]);
  await aim(above);
  const targets = await project(anchors);
  for (const [i, target] of targets.entries()) {
    await page.mouse.click(target.x, target.y);
    await expect(editor.getByRole('combobox', { name: 'Connector', exact: true })).toContainText(`${i + 1} ·`);
    if (variant !== 'Snap') await choose('Shape', shapes[i]);
  }
  if (variant === 'Snap') {
    await expect.poll(() => page.evaluate(() => (window as any).__orcaE2e.cutGizmoEvidence().snap?.triangles ?? 0)).toBeGreaterThan(100);
  }
  await page.mouse.move(0, 0);
  const samples = anchors.flatMap(([x, y, z]) => (variant === 'Snap' ? [-0.8, 0, 0.8] : [-0.25, 0, 0.25]).map(dx => [x + dx, y, z]));
  async function checkView(label: string, offset: number[], confirmed = false) {
    await aim(offset);
    const colors = await samplePixels(page, await project(samples));
    for (const [index, rgb] of colors.entries()) {
      const i = Math.floor(index / 3);
      const selected = !confirmed && i === shapes.length - 1;
      const [r, g, b] = rgb;
      const green = g > r + 20 && g > b + 20;
      const yellow = r >= g && r - g < 60 && g > b + 55;
      const gap = variant === 'Snap' && index % 3 === 1;
      const description = `${variant} ${shapes[i]}, ${label}, sample ${index % 3} RGB ${rgb}`;
      const displayed = green ? 'green' : yellow ? 'yellow' : 'background';
      expect(displayed, description).toBe(gap ? 'background' : selected ? 'yellow' : 'green');
    }
  }
  await checkView('front', above);
  await checkView('front oblique', oblique);
  await editor.getByRole('button', { name: 'Flip plane' }).click();
  await checkView('back', above);
  await checkView('back oblique', oblique);
  await editor.getByRole('button', { name: 'Flip plane' }).click();
  await editor.getByRole('button', { name: 'Confirm' }).click();
  await expect(panel.getByRole('button', { name: `Connectors (${shapes.length})` })).toBeVisible();
  await checkView('confirmed front', above, true);
  await checkView('confirmed oblique', oblique, true);
}
