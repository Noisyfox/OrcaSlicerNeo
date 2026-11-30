// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MeshBooleanPanel, MeshBooleanWait } from './MeshBooleanControls';
import { DEFAULT_USER_PREFERENCES, PlatformProvider, type PlatformCapabilities } from '@orca/platform-contract';
import { useNotificationStore } from '@/stores/useNotificationStore';
import type { SceneInteractionController } from '../../SceneInteractionController';
import { useMeshBooleanStore } from '@/stores/useMeshBooleanStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('PointerEvent', MouseEvent);
  useMeshBooleanStore.setState({ busy: false });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove();
  useMeshBooleanStore.setState({ busy: false }); vi.unstubAllGlobals();
});

it('keeps a non-dismissible indeterminate modal and blocks keyboard, camera and navigation input until publication ends', async () => {
  const navigated = vi.fn(), keyboard = vi.fn(), wheel = vi.fn();
  await act(async () => root.render(<><button data-testid="navigation" onClick={navigated}>Home</button><MeshBooleanWait /></>));
  const navigation = container.querySelector('[data-testid="navigation"]')!;
  window.addEventListener('keydown', keyboard); window.addEventListener('wheel', wheel);
  await act(async () => useMeshBooleanStore.setState({ busy: true }));
  const popup = document.querySelector('[data-testid="mesh-boolean-wait"]')!;
  expect(popup).not.toBe(null);
  expect(popup.querySelector('[role="progressbar"]')?.hasAttribute('aria-valuenow')).toBe(false);
  expect(popup.querySelector('button')).toBe(null);
  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  window.dispatchEvent(escape);
  navigation.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  window.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true }));
  expect(escape.defaultPrevented).toBe(true);
  expect(keyboard).not.toHaveBeenCalled(); expect(wheel).not.toHaveBeenCalled(); expect(navigated).not.toHaveBeenCalled();
  expect(useMeshBooleanStore.getState().busy).toBe(true);
  await act(async () => useMeshBooleanStore.setState({ busy: false }));
  await act(async () => navigation.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
  expect(navigated).toHaveBeenCalledOnce();
  window.removeEventListener('keydown', keyboard); window.removeEventListener('wheel', wheel);
});

it('closes the Gizmo empty-result warning with the tool while preserving the object fallback notification', async () => {
  useNotificationStore.getState().reset();
  const notifications = useNotificationStore.getState();
  const empty = notifications.beginOperation({ key: 'mesh-boolean-empty', title: 'Mesh Boolean', message: 'Empty', severity: 'warning', plateId: '' });
  const object = notifications.beginOperation({ key: 'mesh-boolean', title: 'Mesh Boolean', message: 'Positive Parts only', severity: 'error', plateId: '' });
  const scene = { gizmo: 'mesh-boolean', subscribe: () => () => {}, meshBoolean: {
    getSnapshot: () => ({ target: { objectId: 1, instanceId: 2 }, a: null, b: null, picking: 'a', operation: 'union' }),
    request: () => null,
  } } as unknown as SceneInteractionController;
  const platform = { preferences: { load: async () => DEFAULT_USER_PREFERENCES, save: async () => {} } } as unknown as PlatformCapabilities;
  const render = () => root.render(<PlatformProvider value={platform}><MeshBooleanPanel sceneInteraction={scene} /></PlatformProvider>);
  await act(async () => render());
  Object.assign(scene, { gizmo: null });
  await act(async () => render());
  expect(useNotificationStore.getState().notifications.find(item => item.id === empty.id)?.dismissed).toBe(true);
  expect(useNotificationStore.getState().notifications.find(item => item.id === object.id)?.dismissed).toBe(false);
});

it('lets Cancel reach the repair dialog while other project controls remain blocked', async () => {
  const cancel = vi.fn(), navigate = vi.fn();
  try {
    await act(async () => root.render(<><button onClick={navigate}>Home</button><MeshBooleanWait /></>));
    await act(async () => useMeshBooleanStore.setState({ busy: true, repairProgress: 'Part 2', cancelRepair: cancel }));
    const button = document.querySelector('[data-testid="cancel-model-repair"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(cancel).toHaveBeenCalledOnce();
    await act(async () => container.querySelector('button')!.click());
    expect(navigate).not.toHaveBeenCalled();
  } finally {
    await act(async () => useMeshBooleanStore.setState({ busy: false, repairProgress: null, cancelRepair: null }));
  }
});
