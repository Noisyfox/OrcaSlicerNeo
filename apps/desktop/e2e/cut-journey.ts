import { expect, type Page } from '@playwright/test';
import { camera, centers, history, ready, selectPrinter } from './arrangement-journey';

export async function openCutPrimitive(page: Page, primitive: 'cube' | 'torus' = 'cube') {
  await ready(page);
  await selectPrinter(page, 'Bambu Lab P1P 0.4 nozzle');
  const viewport = page.getByTestId('viewport');
  const canvas = await viewport.locator('canvas[data-engine^="three.js"]').boundingBox();
  if (!canvas) throw new Error('missing viewport');
  await page.mouse.click(canvas.x + canvas.width - 40, canvas.y + 80, { button: 'right' });
  await page.getByTestId('btn-add-primitive').click();
  await page.getByTestId(`btn-add-${primitive}`).click();
  await page.getByTestId('config-mode-scoped').click();
  const objects = page.getByTestId('object-list').locator('section[data-testid^="plate-group-"] > div[data-testid^="object-"]');
  await objects.first().getByRole('button').first().click();
  await viewport.focus();
  await page.keyboard.press('c');
  const panel = page.getByTestId('cut-panel');
  await expect(panel).toBeVisible();
  return { objects, viewport, panel };
}

export async function cutDraftJourney(page: Page) {
  const { viewport, panel } = await openCutPrimitive(page);
  const count = (await history(page)).undoEntries.length;
  const height = panel.getByRole('spinbutton', { name: 'Cut position Z' });
  const initial = Number(await height.inputValue());
  await height.fill('8'); await height.press('Enter');
  await viewport.focus(); await page.keyboard.press('ArrowUp');
  await expect(height).toHaveValue('9');
  await page.getByTestId('history-undo').click(); await expect(height).toHaveValue('8');
  await page.getByTestId('history-redo').click(); await expect(height).toHaveValue('9');
  await panel.getByRole('combobox', { name: 'Side A' }).click();
  await page.getByRole('option', { name: 'Discard', exact: true }).click();
  await panel.getByRole('checkbox', { name: 'Cut to parts' }).check();
  await expect(panel.getByText(/Shift-click a vertex to snap the plane/)).toBeVisible();
  await expect(panel.getByText(/Escape cancels Cut/)).not.toContainText('Right-click');
  await expect(panel.getByRole('combobox', { name: /^Side / })).toHaveCount(0);
  await page.getByTestId('gizmo-btn-move').click(); await page.getByTestId('gizmo-btn-cut').click();
  await expect(height).toHaveValue('9');
  await expect(panel.getByRole('checkbox')).not.toBeChecked();
  await expect(page.getByTestId('history-undo')).toBeDisabled();
  await panel.getByRole('button', { name: 'Reset plane' }).click();
  await expect(height).toHaveValue(String(initial));
  const [center] = await centers(page);
  await page.evaluate(c => (window as any).__orcaE2e.setCameraView([c[0], c[1], 300], [c[0], c[1], 0]), center);
  const point = await page.evaluate(c => (window as any).__orcaE2e.projectWorldToScreen(c), center);
  const rect = await viewport.locator('canvas[data-engine^="three.js"]').boundingBox();
  const corner = await page.evaluate(() => {
    const probe = (window as any).__orcaE2e;
    const { max } = probe.selectionBoundsWorld();
    return { ...probe.projectWorldToScreen(max), z: max[2] };
  });
  await page.mouse.click(rect!.x + corner.x, rect!.y + corner.y);
  await expect(height).toHaveValue(String(initial));
  const vertexPixels = () => page.screenshot({ scale: 'css', clip: {
    x: Math.round(rect!.x + corner.x) - 5, y: Math.round(rect!.y + corner.y) - 5, width: 10, height: 10,
  } });
  const plain = await vertexPixels();
  await page.keyboard.down('Shift');
  await expect.poll(async () => (await vertexPixels()).equals(plain)).toBe(false);
  await page.keyboard.up('Shift');
  await expect.poll(async () => (await vertexPixels()).equals(plain)).toBe(true);
  await page.keyboard.down('Shift');
  await page.mouse.click(rect!.x + corner.x, rect!.y + corner.y);
  await page.keyboard.up('Shift');
  await expect(height).toHaveValue(String(Number(corner.z.toFixed(4))));
  await page.getByTestId('history-undo').click();
  await page.keyboard.down('Shift');
  await page.mouse.move(rect!.x + corner.x, rect!.y + corner.y);
  await page.mouse.down(); await page.keyboard.up('Shift'); await page.mouse.up();
  await expect(height).toHaveValue(String(initial));
  await page.keyboard.down('Shift');
  await page.mouse.move(rect!.x + corner.x, rect!.y + corner.y);
  await page.mouse.down(); await page.mouse.move(rect!.x + point.x, rect!.y + point.y, { steps: 8 });
  await page.mouse.up(); await page.keyboard.up('Shift');
  const rotation = await page.evaluate(() => (window as any).__orcaE2e.cutGizmoEvidence().rotation);
  expect(rotation[8]).toBeCloseTo(0);
  await viewport.focus(); await page.keyboard.press('ArrowUp');
  // A line drawn in the top view defines a vertical plane. The normal step
  // moves that plane horizontally while the center Z field stays fixed.
  await expect(height).toHaveValue(String(initial));
  await panel.getByRole('button', { name: 'Flip plane' }).click();
  expect((await history(page)).undoEntries.length).toBe(count);
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(panel).toBeHidden();
  await page.getByTestId('gizmo-btn-cut').click();
  await expect(height).toHaveValue(String(initial));
}

export async function cutProjectJourney(page: Page, roundtrip: () => Promise<void>) {
  const { objects, panel } = await openCutPrimitive(page);
  const initial = (await history(page)).undoEntries.length;
  const height = panel.getByRole('spinbutton', { name: 'Cut position Z' });
  await height.fill('8'); await height.press('Enter');
  await panel.getByRole('button', { name: 'Perform cut' }).click();
  await expect(panel).toBeHidden({ timeout: 60_000 });
  await expect(objects).toHaveCount(2);
  await expect.poll(async () => (await history(page)).undoEntries.length).toBe(initial+1);
  await page.getByTestId('history-undo').click(); await expect(objects).toHaveCount(1);
  await page.getByTestId('history-redo').click(); await expect(objects).toHaveCount(2);
  // Place both cut faces on the bed with enough clearance for independent toolpaths.
  await page.getByTestId('arrange-menu').click(); await page.getByTestId('arrange-all').click();
  await expect.poll(async () => (await history(page)).undoEntries.length, { timeout: 60_000 }).toBe(initial+2);
  const before = await centers(page);
  await roundtrip();
  await expect.poll(async () => (await centers(page)).length, { timeout: 60_000 }).toBe(2);
  const after = await centers(page);
  for (let i = 0; i < before.length; i++) {
    after[i].forEach((value, axis) => expect(value).toBeCloseTo(before[i][axis], 4));
  }
  await page.getByTestId('btn-slice').click();
  await expect(page.getByTestId('slicer-status')).toHaveText('Sliced', { timeout: 180_000 });
}

export async function cutGrooveJourney(page: Page) {
  const { panel, objects } = await openCutPrimitive(page);
  const source = await page.evaluate(() => (window as any).__orcaE2e.selectionBoundsWorld());
  // The assembled dovetail must preserve the outer faces of the original cube.
  const expectAssembled = () => expect.poll(() =>
    page.evaluate(() => (window as any).__orcaE2e.cutPreviewBounds())
  ).toEqual({ min: source.min.map((n: number) => expect.closeTo(n, 4)),
    max: source.max.map((n: number) => expect.closeTo(n, 4)) });
  const mode = panel.getByRole('combobox', { name: 'Cut mode' });
  await mode.focus();
  await mode.press('c');
  await expect(panel).toBeVisible();
  await mode.press('Enter');
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toBeHidden();
  await mode.click();
  await page.getByRole('option', { name: 'Dovetail', exact: true }).click();
  const status=panel.getByTestId('cut-groove-status'), count=panel.getByRole('spinbutton',{name:'Groove count'});
  const field = (name: string) => panel.getByRole('spinbutton', { name, exact: true });
  const depth = Number(await field('Depth (mm)').inputValue());
  expect(depth).toBeGreaterThanOrEqual(1);
  expect(Number(await field('Width (mm)').inputValue())).toBeCloseTo(depth*4);
  await expect(field('Clear gap (mm)')).toHaveValue('10');
  for (const [name, value] of [['Depth (mm)','1'],['Width (mm)','4']]) {
    await field(name).fill(value); await field(name).press('Enter');
  }
  await mode.click(); await page.getByRole('option', { name: 'Planar', exact: true }).click();
  await mode.click(); await page.getByRole('option', { name: 'Dovetail', exact: true }).click();
  await expect(field('Depth (mm)')).toHaveValue('1');
  const evidence = () => page.evaluate(() => (window as any).__orcaE2e.cutGizmoEvidence());
  await expect.poll(async () => (await evidence()).surface).toEqual({ depth: 1, color: '68b4ed' });
  expect((await evidence()).handles['move-y']).toBeUndefined();
  await field('Groove angle (°)').fill('2'); await field('Groove angle (°)').press('Enter');
  await expect.poll(async () => Object.keys((await evidence()).handles)).toContain('move-y');
  const canvas = (await page.getByTestId('viewport').locator('canvas[data-engine^="three.js"]').boundingBox())!;
  await page.evaluate(center => (window as any).__orcaE2e.setCameraView([center[0],center[1],300],center),source.center);
  for (const [handle, dx, dy] of [['move-x',5,0],['move-y',0,5],['z',7,0]] as const) {
    const before = await evidence();
    const point = await page.evaluate(v => (window as any).__orcaE2e.projectWorldToScreen(v), before.handles[handle]);
    await page.mouse.move(canvas.x+point.x, canvas.y+point.y); await page.mouse.down();
    await page.mouse.move(canvas.x+point.x+dx*2, canvas.y+point.y+dy*2, { steps: 4 }); await page.mouse.up();
    await expect.poll(async () => {
      const after = await evidence();
      return handle === 'z' ? after.rotation : after.center;
    }).not.toEqual(handle === 'z' ? before.rotation : before.center);
    await page.getByTestId('history-undo').click();
  }
  await field('Groove angle (°)').fill('0'); await field('Groove angle (°)').press('Enter');
  await expect(status).toHaveText('Mating surfaces ready',{timeout:60_000});
  await expectAssembled();
  await count.fill('100'); await expect(status).toHaveText('Editing groove'); await count.press('Enter');
  await expect(status).toContainText('outside',{timeout:30_000});
  await expect(panel.getByRole('button',{name:'Perform cut'})).toBeDisabled();
  await expect.poll(async () => (await evidence()).surface?.color).toBe('f65040');
  await field('Clear gap (mm)').fill('1'); await field('Clear gap (mm)').press('Enter');
  await count.fill('2'); await count.press('Enter');
  await expect(status).toHaveText('Mating surfaces ready',{timeout:60_000});
  await expectAssembled();
  await panel.getByRole('button',{name:'Perform cut'}).click();
  await expect(objects).toHaveCount(2,{timeout:60_000});
}

export async function cutConnectorHistoryJourney(page: Page) {
  const { viewport, panel, objects } = await openCutPrimitive(page);
  const editor = page.getByTestId('cut-connectors');
  const undo = page.getByTestId('history-undo'), redo = page.getByTestId('history-redo');
  const menu = page.getByRole('menu');
  const before = (await history(page)).undoEntries;
  const height = panel.getByRole('spinbutton', { name: 'Cut position Z' });
  const originalHeight = await height.inputValue();
  await height.fill('8'); await height.press('Enter');
  await panel.getByRole('button', { name: 'Flip plane' }).click();
  await undo.click({ button: 'right' });
  await expect(menu.getByRole('menuitem')).toHaveText(['Flip cut plane', 'Set cut height']);
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(height).toHaveValue('8');
  await undo.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: 'Set cut height' }).click();
  await expect(height).toHaveValue(originalHeight);
  await expect(undo).toBeDisabled();
  await redo.click({ button: 'right' });
  await expect(menu.getByRole('menuitem')).toHaveText(['Set cut height', 'Flip cut plane']);
  await menu.getByRole('menuitem', { name: 'Flip cut plane' }).click();
  await expect(height).toHaveValue('8');
  await expect(redo).toBeDisabled();
  await panel.getByRole('button', { name: 'Connectors' }).click();
  const center = await page.evaluate(() => {
    const probe = (window as any).__orcaE2e, { center } = probe.selectionBoundsWorld();
    probe.setCameraView([center[0],center[1],300], center);
    return probe.projectWorldToScreen(center);
  });
  const rect = (await viewport.locator('canvas[data-engine^="three.js"]').boundingBox())!;
  await page.mouse.click(rect.x+center.x, rect.y+center.y);
  await editor.getByRole('combobox',{name:'Type',exact:true}).click();
  await page.getByRole('option', { name: 'Dowel', exact: true }).click();
  await undo.click({ button: 'right' });
  await expect(menu.getByRole('menuitem')).toHaveText(['Change connector type', 'Add connector']);
  await menu.getByRole('menuitem', { name: 'Add connector' }).click();
  await expect(undo).toBeDisabled();
  await expect(editor.getByRole('combobox', { name: 'Connector', exact: true })).toHaveCount(0);
  await redo.click({ button: 'right' });
  await expect(menu.getByRole('menuitem')).toHaveText(['Add connector', 'Change connector type']);
  await menu.getByRole('menuitem', { name: 'Change connector type' }).click();
  await expect(editor.getByRole('combobox', { name: 'Type', exact: true })).toContainText('Dowel');
  await editor.getByRole('button',{name:'Confirm'}).click();
  await panel.getByRole('button',{name:'Connectors (1)'}).click();
  await expect(undo).toBeDisabled();
  await editor.getByRole('button', { name: 'Remove all' }).click();
  await undo.click();
  await expect(editor.getByRole('combobox', { name: 'Type', exact: true })).toContainText('Dowel');
  await expect(undo).toBeDisabled();
  await editor.getByRole('button',{name:'Cancel'}).click();
  await expect(panel.getByRole('button',{name:'Connectors (1)'})).toBeVisible();
  await panel.getByRole('button', { name: 'Connectors (1)' }).click();
  await expect(page.getByTestId('history-redo')).toBeDisabled();
  await editor.getByRole('button', { name: 'Remove all' }).click();
  await undo.click();
  await page.getByTestId('history-redo').click();
  await expect(editor.getByRole('combobox', { name: 'Connector', exact: true })).toHaveCount(0);
  await editor.getByRole('button', { name: 'Cancel' }).click();
  await expect(panel.getByRole('button', { name: 'Connectors (1)' })).toBeVisible();
  await undo.click({ button: 'right' });
  await expect(menu.getByRole('menuitem')).toHaveText(['Confirm connectors', 'Flip cut plane', 'Set cut height']);
  await page.keyboard.press('Escape');
  expect((await history(page)).undoEntries).toEqual(before);
  await panel.getByRole('button',{name:'Perform cut'}).click();
  await expect(objects).toHaveCount(3, { timeout: 40_000 });
  await page.getByTestId('history-undo').click();
  await expect(objects).toHaveCount(1);
}

export async function cutConnectorPointerJourney(page: Page) {
  const { viewport, panel } = await openCutPrimitive(page, 'torus');
  await panel.getByRole('button', { name: 'Connectors' }).click();
  const editor = page.getByTestId('cut-connectors');
  const rect = (await viewport.locator('canvas[data-engine^="three.js"]').boundingBox())!;
  const points = async () => {
    const projected = await page.evaluate(() => {
      const probe = (window as any).__orcaE2e;
      const { center, max } = probe.selectionBoundsWorld();
      probe.setCameraView([center[0], center[1] - 50, center[2] + 95], center);
      // The torus tube radius is half its Z extent.
      const solid = [max[0] - (max[2] - center[2]), center[1], center[2]];
      const exterior = [max[0] + 3, center[1], center[2]];
      return [solid, exterior, center].map(p => probe.projectWorldToScreen(p));
    });
    return projected.map((p: { x: number; y: number }) => ({ x: rect.x + p.x, y: rect.y + p.y }));
  };
  const undo = page.getByTestId('history-undo');
  const [, outside, hole] = await points();
  const evidence = () => page.evaluate(() => (window as any).__orcaE2e.cutGizmoEvidence());
  await expect.poll(async () => (await evidence()).visibleSides).toEqual([false]);
  expect((await evidence()).handles).toEqual({});
  await page.evaluate(() => {
    const probe = (window as any).__orcaE2e, {center} = probe.selectionBoundsWorld();
    probe.setCameraView([center[0],center[1],center[2]-95],center);
  });
  await expect.poll(async () => (await evidence()).visibleSides).toEqual([true]);
  await points();
  for (const p of [outside, hole]) {
    await page.mouse.click(p.x, p.y);
    await expect(editor).toBeVisible();
    await expect(undo).toBeDisabled();
  }
  const cameraTravel = async (from: number[]) =>
    Math.hypot(...(await camera(page)).position.map((v, axis) => v - from[axis]));
  for (const index of [1, 0]) {
    const start = (await points())[index];
    const before = await camera(page);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + 46, start.y + 27, { steps: 8 });
    await page.mouse.up();
    await expect.poll(() => cameraTravel(before.position)).toBeGreaterThan(1);
    await expect(undo).toBeDisabled();
    await expect(editor).toBeVisible();
  }
  const [inside] = await points();
  await page.mouse.click(inside.x, inside.y);
  await expect(undo).toHaveAccessibleName('Undo Add connector');
  const beforeDrag = await camera(page);
  await page.mouse.move(inside.x, inside.y);
  await page.mouse.down();
  await page.mouse.move(inside.x + 14, inside.y + 6, { steps: 6 });
  const lastValid = (await evidence()).connectors[0].position;
  await page.mouse.move(hole.x,hole.y); await page.mouse.up();
  expect((await evidence()).connectors[0].position).toEqual(lastValid);
  await expect(undo).toHaveAccessibleName('Undo Move connector');
  expect(await cameraTravel(beforeDrag.position)).toBeLessThan(0.00001);
  await undo.click();
  await expect(undo).toHaveAccessibleName('Undo Add connector');
  // Use a connector that fits through the curved wall of this torus.
  for (const name of ['Diameter (mm)', 'Depth (mm)']) {
    const input = editor.getByRole('spinbutton', { name, exact: true });
    await input.fill('1'); await input.press('Enter');
  }
  await expect(editor.getByRole('button', { name: 'Confirm' })).toBeEnabled();
  await editor.getByRole('button', { name: 'Confirm' }).click();
  await panel.getByRole('button', { name: 'Connectors (1)' }).click();
  const rotation = (await evidence()).rotation;
  await editor.getByRole('button',{name:'Flip plane'}).click();
  await expect.poll(async () => (await evidence()).rotation).not.toEqual(rotation);
  await undo.click();
  expect((await evidence()).rotation).toEqual(rotation);
  await editor.getByRole('button',{name:'Flip plane'}).click();
  await editor.getByRole('button',{name:'Cancel'}).click();
  expect((await evidence()).rotation).toEqual(rotation);
}
