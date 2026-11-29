import { expect, type Page } from '@playwright/test';
import { openCutPrimitive } from './cut-journey';

export async function cutDowelVisibilityJourney(page: Page) {
  const { viewport, panel } = await openCutPrimitive(page);
  const canvas = viewport.locator('canvas[data-engine^="three.js"]');
  const editor = page.getByTestId('cut-connectors');
  const center: number[] = await page.evaluate(() => (window as any).__orcaE2e.selectionBoundsWorld().center);
  const position = [center[0]+6, center[1]+3, center[2]];
  const above = [0, 0, 120], oblique = [55, -100, 64];
  const aim = async (offset: number[]) => {
    const p = await page.evaluate(({ center, offset, position }) => {
      const scene = (window as any).__orcaE2e;
      scene.setCameraView(center.map((v,i) => v+offset[i]), center);
      return scene.projectWorldToScreen(position);
    }, { center, offset, position });
    const rect = (await canvas.boundingBox())!;
    return { x: Math.round(rect.x+p.x), y: Math.round(rect.y+p.y) };
  };
  // Sample the actual framebuffer where the pin should appear. A pickable
  // connector can still be completely hidden by the cap's depth buffer.
  const color = async (offset: number[]) => {
    const { x,y } = await aim(offset);
    const png = await page.screenshot({ scale:'css', clip:{ x:x-1, y:y-1, width:3, height:3 } });
    return page.evaluate(async encoded => {
      const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], {type:'image/png'}));
      const ctx = document.createElement('canvas').getContext('2d')!;
      ctx.drawImage(bitmap,0,0); bitmap.close();
      return Array.from(ctx.getImageData(1,1,1,1).data).slice(0,3);
    }, png.toString('base64'));
  };
  const contrast = (a: number[], b: number[]) => Math.max(...a.map((v,i) => Math.abs(v-b[i])));
  const bareModel = await color(oblique);
  await panel.getByRole('button',{name:'Connectors'}).click();
  await expect.poll(() => page.evaluate(() => (window as any).__orcaE2e.cutGizmoEvidence().visibleSides)).toEqual([false]);
  const bareTop = await color(above), bareSlope = await color(oblique);
  await editor.getByRole('combobox',{name:'Type',exact:true}).click();
  await page.getByRole('option',{name:'Dowel',exact:true}).click();
  const p = await aim(above); await page.mouse.click(p.x,p.y);
  await expect(editor.getByRole('combobox',{name:'Connector',exact:true})).toContainText('Dowel');
  await page.mouse.move(0,0);
  const top = await color(above), slope = await color(oblique);
  await editor.getByRole('button',{name:'Flip plane'}).click();
  const reverse = await color(oblique);
  await editor.getByRole('button',{name:'Flip plane'}).click();
  await editor.getByRole('button',{name:'Confirm'}).click();
  await expect(panel.getByRole('button',{name:'Connectors (1)'})).toBeVisible();
  const confirmed = await color(oblique);
  expect(contrast(top,bareTop), 'top of section').toBeGreaterThan(30);
  expect(contrast(slope,bareSlope), 'oblique section').toBeGreaterThan(30);
  expect(contrast(reverse,slope), 'selected marker after flipping the plane').toBeLessThan(30);
  expect(contrast(confirmed,bareModel), 'confirmed dowel').toBeGreaterThan(30);
}
