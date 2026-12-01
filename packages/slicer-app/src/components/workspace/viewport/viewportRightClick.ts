/** A completed right click on this viewport. Returning true claims the click
 * before another tool or the ordinary context menu can act on it. */
const eventName = 'orca-viewport-right-click';

export function onViewportRightClick(canvas: HTMLCanvasElement, handle: (pointer: PointerEvent) => boolean) {
  const listener = (event: Event) => {
    if (handle((event as CustomEvent<PointerEvent>).detail)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  canvas.addEventListener(eventName, listener);
  return () => canvas.removeEventListener(eventName, listener);
}

export function dispatchViewportRightClick(canvas: HTMLCanvasElement, pointer: PointerEvent): boolean {
  return !canvas.dispatchEvent(new CustomEvent(eventName, { detail: pointer, cancelable: true }));
}
