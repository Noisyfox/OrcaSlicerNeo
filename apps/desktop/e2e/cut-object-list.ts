import { expect, type Page } from '@playwright/test';
import { openCutPrimitive } from './cut-journey';

export async function cutObjectListJourney(page: Page) {
  const { viewport, panel, objects } = await openCutPrimitive(page);
  await panel.getByRole('button', { name: 'Connectors' }).click();
  const editor = page.getByTestId('cut-connectors');
  await editor.getByRole('combobox', { name: 'Type', exact: true }).click();
  await page.getByRole('option', { name: 'Dowel', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__orcaE2e.cutGizmoEvidence().sectionLoops)).toBe(1);
  const rect = (await viewport.locator('canvas[data-engine^="three.js"]').boundingBox())!;
  const points = await page.evaluate(() => {
    const scene = (window as any).__orcaE2e, { center } = scene.selectionBoundsWorld();
    scene.setCameraView([center[0], center[1], center[2] + 100], center);
    return [-4, 4].map(dx => scene.projectWorldToScreen([center[0] + dx, center[1], center[2]]));
  });
  for (const p of points) await page.mouse.click(rect.x + p.x, rect.y + p.y);
  await editor.getByRole('button', { name: 'Confirm' }).click();
  await expect(panel.getByRole('button', { name: 'Connectors (2)' })).toBeVisible();
  await panel.getByRole('button', { name: 'Perform cut' }).click();
  await expect(objects).toHaveCount(4, { timeout: 60_000 });
  const groups = objects.getByRole('button', { name: 'Cut connectors', exact: true });
  await expect(groups).toHaveCount(2);
  await expect(objects.locator('[data-testid^="part-"]')).toHaveCount(0);
  for (const group of await groups.all()) {
    await group.click();
    await expect(group).toHaveAttribute('data-state', 'selected');
    const objectId = Number((await group.getAttribute('data-testid'))!.split('-').at(-1));
    const selected = await page.evaluate(() => (window as any).__orcaE2e.modelSelectionIdentities());
    expect(selected.map((v: { objectId: number }) => v.objectId)).toEqual([objectId, objectId]);
  }
}
