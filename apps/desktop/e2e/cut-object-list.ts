import { expect, type Page } from '@playwright/test';
import { history } from './arrangement-journey';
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

  const before = await history(page);
  const meshes = () => page.evaluate(() => (window as any).__orcaE2e.meshBooleanMeshes());
  const geometry = await meshes();
  await groups.first().click({ button: 'right' });
  const invalidate = page.getByRole('menuitem', { name: 'Invalidate cut info', exact: true });
  await invalidate.click();
  const parts = objects.locator('[data-testid^="part-"]');
  await expect(groups).toHaveCount(0);
  await expect(parts).toHaveCount(6); // Both solids and the two connector holes on each.
  await expect(objects).toHaveCount(4);
  await expect.poll(async () => (await history(page)).undoEntries.length).toBe(before.undoEntries.length + 1);
  expect((await history(page)).undoEntries.filter(entry => entry.label === 'Invalidate cut info')).toHaveLength(1);
  expect(await meshes()).toEqual(geometry);
  await page.getByTestId('history-undo').click();
  await expect(groups).toHaveCount(2);
  await expect(parts).toHaveCount(0);
  await page.getByTestId('history-redo').click();
  await expect(groups).toHaveCount(0);
  await expect(parts).toHaveCount(6);
  expect(await meshes()).toEqual(geometry);

  // The detached pins share the cut family even though they never had a group row.
  await page.getByTestId('history-undo').click();
  await expect(groups).toHaveCount(2);
  const pins = objects.filter({ hasNot: page.getByRole('button', { name: 'Cut connectors', exact: true }) });
  await expect(pins).toHaveCount(2);
  const pin = page.getByTestId((await pins.first().getAttribute('data-testid'))!);
  await pin.getByRole('button').first().click({ button: 'right' });
  await invalidate.click();
  await expect(groups).toHaveCount(0);
  await pin.getByRole('button').first().click({ button: 'right' });
  await expect(page.getByTestId('objectlist-ctx-menu')).toBeVisible();
  await expect(invalidate).toHaveCount(0);
}
