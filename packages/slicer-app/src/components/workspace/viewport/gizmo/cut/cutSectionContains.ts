import type { CutSectionResult } from '@slicer/client';

export type CutSection = Extract<CutSectionResult, { ok: true }>;

/** Native section rings bound the solid in plane-local XY, including holes
 * and disconnected islands. Count crossings over all rings using even–odd fill. */
export function cutSectionContains({ loops, xy }: CutSection, x: number, y: number): boolean {
  let inside = false;
  let offset = 0;
  for (const { count } of loops) {
    const end = offset + 2 * count;
    for (let a = end - 2, b = offset; b < end; a = b, b += 2) {
      const ax = xy[a], ay = xy[a + 1], bx = xy[b], by = xy[b + 1];
      if ((ay > y) !== (by > y) && x < ax + (bx - ax) * (y - ay) / (by - ay)) inside = !inside;
    }
    offset = end;
  }
  return inside;
}
