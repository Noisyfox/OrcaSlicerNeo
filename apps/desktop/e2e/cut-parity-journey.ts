import { expect, type Page } from '@playwright/test';
import { Matrix3, Vector3 } from 'three';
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
  await expect.poll(() => page.evaluate(() => (window as any).__orcaE2e.cutGizmoEvidence().sectionLoops ?? 0),
    { timeout: 30_000 }).toBeGreaterThan(0);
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

export async function cutConnectorSelectionJourney(page: Page) {
  const { viewport, panel } = await openCutPrimitive(page);
  await panel.getByRole('button', { name: 'Connectors' }).click();
  const editor = page.getByTestId('cut-connectors');
  await expect(editor.getByText(/Ctrl\/Cmd\+A selects all/)).toBeVisible();
  const shortcuts = editor.getByText(/Escape cancels connector edits/);
  await shortcuts.scrollIntoViewIfNeeded();
  await expect(shortcuts).toBeInViewport();
  const diameter = editor.getByRole('spinbutton', { name: 'Diameter (mm)', exact: true });
  await expect(diameter).toHaveValue('2.5');
  await expect(editor.getByRole('spinbutton',{name:'Diameter tolerance (mm)'})).toHaveValue('0');
  await editor.getByRole('combobox',{name:'Type',exact:true}).click();
  await page.getByRole('option',{name:'Dowel',exact:true}).click();
  await expect(editor.getByRole('combobox',{name:'Style'})).toBeDisabled();
  const rect = (await viewport.locator('canvas[data-engine^="three.js"]').boundingBox())!;
  const pos = await page.evaluate(() => {
    const p = (window as any).__orcaE2e, {center} = p.selectionBoundsWorld();
    p.setCameraView([center[0],center[1],160],center);
    return [-7,0,7].map(dx => p.projectWorldToScreen([center[0]+dx,center[1],center[2]]));
  });
  const click = async (i: number, button: 'left' | 'right' = 'left') => page.mouse.click(rect.x+pos[i].x, rect.y+pos[i].y, { button });
  const items = () => page.evaluate(() => (window as any).__orcaE2e.cutGizmoEvidence().connectors);
  for (let i=0; i<3; i++) await click(i);
  expect((await items()).map((c: any) => c.type)).toEqual(['dowel','dowel','dowel']);
  await page.keyboard.down('Shift'); await click(0); await page.keyboard.up('Shift');
  await expect(editor.getByText('2 connectors selected')).toBeVisible();
  await diameter.fill('3'); await diameter.press('Enter');
  expect((await items()).map((c: any) => c.diameter)).toEqual([3,2.5,3]);
  await page.keyboard.down('Alt'); await click(0); await page.keyboard.up('Alt');
  await expect(editor.getByText('2 connectors selected')).toHaveCount(0);
  await page.keyboard.down('Shift');
  await page.mouse.move(rect.x+pos[0].x-10,rect.y+pos[0].y-12); await page.mouse.down();
  await page.mouse.move(rect.x+pos[1].x+4,rect.y+pos[1].y+12,{steps:5});
  await expect(page.getByTestId('box-select-marquee')).toBeVisible();
  await page.mouse.up(); await page.keyboard.up('Shift');
  await expect(editor.getByText('3 connectors selected')).toBeVisible();
  await click(1,'right');
  await expect.poll(async () => (await items()).length).toBe(2);
  await expect(page.getByRole('menu')).toHaveCount(0);
  await page.getByTestId('history-undo').click();
  expect((await items()).length).toBe(3);
  await click(0);
  await expect(editor.getByText('3 connectors selected')).toHaveCount(0);
  await viewport.focus();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
  await expect(editor.getByText('3 connectors selected')).toBeVisible();
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await items()).length).toBe(0);
}

export async function cutSnapJourney(page: Page) {
  const { viewport, panel, objects } = await openCutPrimitive(page);
  await panel.getByRole('button',{name:'Connectors'}).click();
  const editor = page.getByTestId('cut-connectors');
  const type = editor.getByRole('combobox',{name:'Type',exact:true});
  await type.click(); await page.getByRole('option',{name:'Snap',exact:true}).click();
  const rect = (await viewport.locator('canvas[data-engine^="three.js"]').boundingBox())!;
  const center = await page.evaluate(() => {
    const p = (window as any).__orcaE2e, {center} = p.selectionBoundsWorld();
    p.setCameraView([center[0],center[1],180],center); return p.projectWorldToScreen(center);
  });
  await page.mouse.click(rect.x+center.x,rect.y+center.y);
  const snap = () => page.evaluate(() => (window as any).__orcaE2e.cutGizmoEvidence().snap);
  await expect.poll(async () => (await snap())?.triangles ?? 0).toBeGreaterThan(100);
  const before = await snap();
  const field = async (name: string, value: string) => {
    const input = editor.getByRole('spinbutton',{name,exact:true});
    await input.fill(value); await input.press('Enter');
  };
  await field('Space (%)','40'); await field('Bulge (%)','25');
  await expect.poll(async () => (await snap())?.minGap ?? 0).toBeGreaterThan(before.minGap);
  await expect.poll(async () => (await snap())?.width ?? 0).toBeGreaterThan(before.width);
  await field('Depth (mm)','300');
  await expect(editor.getByRole('alert')).toBeVisible();
  await editor.getByRole('button',{name:'Confirm'}).click();
  await expect(panel.getByRole('button',{name:'Perform cut'})).toBeDisabled();
  await panel.getByRole('button',{name:'Connectors (1)'}).click();
  await expect(editor.getByRole('spinbutton',{name:'Bulge (%)'})).toHaveValue('25');
  await field('Depth (mm)','3'); await expect(editor.getByRole('alert')).toHaveCount(0);
  await editor.getByRole('button',{name:'Confirm'}).click();
  await panel.getByRole('button',{name:'Perform cut'}).click();
  await expect(objects).toHaveCount(2,{timeout:60_000});
}

export async function cutGrooveGestureJourney(page: Page) {
  const { viewport, panel } = await openCutPrimitive(page);
  const mode = async (name: string) => {
    await panel.getByRole('combobox',{name:'Cut mode'}).click();
    await page.getByRole('option',{name,exact:true}).click();
  };
  const evidence = () => page.evaluate(() => (window as any).__orcaE2e.cutGizmoEvidence());
  const shortcuts = panel.getByText(/Escape cancels Cut/);
  await expect(shortcuts).toContainText('Right-click a piece to switch sides');
  await mode('Dovetail');
  await shortcuts.scrollIntoViewIfNeeded();
  await expect(shortcuts).toBeInViewport();
  await expect(shortcuts).not.toContainText('Right-click');
  const depth = panel.getByRole('spinbutton',{name:'Depth (mm)',exact:true});
  const initial = await depth.inputValue(), undo = page.getByTestId('history-undo');
  await depth.fill('1.234'); await depth.press('Enter');
  await mode('Planar');
  for (let i=0; i<3; i++) await undo.click();
  await expect(undo).toBeDisabled();
  await mode('Dovetail'); await expect(depth).toHaveValue(initial);
  const rect = (await viewport.locator('canvas[data-engine^="three.js"]').boundingBox())!;
  const { center, size } = await page.evaluate(() => {
    const p = (window as any).__orcaE2e, bounds = p.selectionBoundsWorld();
    p.setCameraView([bounds.center[0],bounds.center[1],140],bounds.center);
    return bounds;
  });
  const point = async (world: number[]) => {
    const p = await page.evaluate(v => (window as any).__orcaE2e.projectWorldToScreen(v), world);
    return {x:rect.x+p.x, y:rect.y+p.y};
  };
  await expect.poll(async () => (await evidence()).sectionLoops).toBe(1);
  const interior = await point([center[0]+5,center[1]+4,center[2]]);
  await page.mouse.click(interior.x,interior.y);
  await expect(undo).toHaveAccessibleName('Undo Change cut mode');
  const arm = Math.hypot(...size)/4;
  for (const [radius, angle, expected] of [[0.45,34,45],[1,35,35]]) {
    const start = await point((await evidence()).handles.z);
    const theta = angle*Math.PI/180;
    const end = await point([center[0]+arm*radius*Math.sin(theta),center[1]-arm*radius*Math.cos(theta),center[2]]);
    await page.mouse.move(start.x,start.y); await page.mouse.down();
    await page.mouse.move(end.x,end.y,{steps:8}); await page.mouse.up();
    const r = (await evidence()).rotation;
    expect(Math.atan2(r[1],r[0])*180/Math.PI).toBeCloseTo(expected,3);
    await undo.click();
  }
  const start = await point((await evidence()).handles['move-x']);
  await page.mouse.move(start.x,start.y); await page.mouse.down(); await page.keyboard.down('Shift');
  await page.mouse.move(start.x+19,start.y,{steps:5}); await page.mouse.up(); await page.keyboard.up('Shift');
  const distance = (await evidence()).center[0]-center[0];
  expect(Math.abs(distance)).toBeGreaterThan(0);
  expect(distance).toBeCloseTo(Math.round(distance),6);
}

export async function cutRotationScaleJourney(page: Page) {
  const { viewport, panel } = await openCutPrimitive(page);
  const rect = (await viewport.locator('canvas[data-engine^="three.js"]').boundingBox())!;
  const bounds = await page.evaluate(() => (window as any).__orcaE2e.selectionBoundsWorld());
  const arm = Math.hypot(...bounds.size)/4;
  const center = new Vector3().fromArray(bounds.center);
  const evidence = () => page.evaluate(() => (window as any).__orcaE2e.cutGizmoEvidence());
  const movePointer = async (world: Vector3) => {
    const p = await page.evaluate(v => (window as any).__orcaE2e.projectWorldToScreen(v), world.toArray());
    await page.mouse.move(rect.x+p.x, rect.y+p.y, {steps: 4});
  };

  // Keep each rotation so the next scale must start in the new, tilted frame.
  for (const axis of ['x', 'y', 'z'] as const) {
    if (axis === 'z') {
      await panel.getByRole('combobox', {name:'Cut mode'}).click();
      await page.getByRole('option', {name:'Dovetail', exact:true}).click();
    }
    const before = await evidence();
    const basis = new Matrix3().fromArray(before.rotation);
    const normal = new Vector3().setComponent({x:0, y:1, z:2}[axis], 1).applyMatrix3(basis);
    const eye = center.clone().addScaledVector(normal, 140);
    await page.evaluate(([eye, target]) => (window as any).__orcaE2e.setCameraView(eye,target), [eye.toArray(),center.toArray()]);
    const radial = axis === 'z' ? new Vector3(0,-1,0)
      : axis === 'x' ? new Vector3(0,0.6,0.8) : new Vector3(0.6,0,0.8);
    radial.applyMatrix3(basis);
    await movePointer(center.clone().addScaledVector(radial, arm * (axis === 'z' ? 1.75 : 0.85)));
    await page.mouse.down();
    const scale = (await evidence()).rotationScale;
    expect(scale, axis).not.toBeNull();
    // Local Z of the rendered tick geometry is its world-space rotation axis.
    expect(Math.abs(new Vector3().fromArray(scale,8).normalize().dot(normal))).toBeCloseTo(1,6);
    let lastRotation = before.rotation;
    for (const degrees of [20, 40]) {
      const to = radial.clone().applyAxisAngle(normal, degrees*Math.PI/180);
      await movePointer(center.clone().addScaledVector(to, arm));
      await expect.poll(async () => (await evidence()).rotation).not.toEqual(lastRotation);
      const during = await evidence();
      expect(during.rotationScale, axis).toEqual(scale);
      lastRotation = during.rotation;
    }
    await page.mouse.up();
  }
}
