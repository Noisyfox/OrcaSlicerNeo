import { expect, type Page } from '@playwright/test';
import { openCutPrimitive } from './cut-journey';

export async function cutPlacementJourney(page: Page) {
  const { viewport, panel } = await openCutPrimitive(page);
  const height = panel.getByRole('spinbutton', { name: 'Cut position Z' });
  const initial = await height.inputValue();
  await height.fill('200'); await height.press('Enter');
  await expect(height).toHaveValue(initial);
  const isolation = () => page.evaluate(() => (window as any).__orcaE2e.instanceIsolationEvidence().target);
  expect(await isolation()).toMatchObject({ instanceId: expect.any(Number) });
  const rect = (await viewport.locator('canvas[data-engine^="three.js"]').boundingBox())!;
  const point = await page.evaluate(() => {
    const probe = (window as any).__orcaE2e, { center, max } = probe.selectionBoundsWorld();
    probe.setCameraView([center[0], center[1], 300], center);
    return probe.projectWorldToScreen([center[0], center[1], max[2]]);
  });
  const platePoint = await page.evaluate(() => {
    const probe = (window as any).__orcaE2e, { center, max } = probe.selectionBoundsWorld();
    return probe.projectWorldToScreen([max[0] + 3, center[1] + 4, center[2]]);
  });
  await page.mouse.click(rect.x + platePoint.x, rect.y + platePoint.y);
  await expect(page.getByTestId('history-undo')).toHaveAccessibleName('Undo Flip cut plane');
  await viewport.focus(); await page.keyboard.press('ArrowUp');
  await expect(height).toHaveValue(String(Number(initial) - 1));
  await panel.getByRole('button', { name: 'Reset plane' }).click();
  await page.mouse.click(rect.x + point.x, rect.y + point.y, { button: 'right' });
  await expect(panel.getByTestId('cut-piece-count')).toHaveText('1 reassigned');
  await expect(panel.getByRole('button', { name: 'Perform cut' })).toBeDisabled();
  await expect(panel.getByRole('button', { name: 'Connectors' })).toBeDisabled();
  await expect(panel.getByRole('combobox', { name: 'Cut mode' })).toBeEnabled();
  await panel.getByRole('button', { name: 'Reset Cut' }).click();
  await expect(panel.getByTestId('cut-piece-count')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Perform cut' })).toBeEnabled();
  await page.getByTestId('history-undo').click();
  await expect(panel.getByRole('button', { name: 'Perform cut' })).toBeDisabled();
  await panel.getByRole('button', { name: 'Cancel' }).click();
  await expect.poll(isolation).toBeNull();
}
