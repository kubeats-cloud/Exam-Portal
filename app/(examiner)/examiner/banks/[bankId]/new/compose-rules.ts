import { blankMarker, blankMarkersIn } from '@/lib/engine';

/** Small pure rules of the authoring form, kept here so they can be tested. */

/** The gap "Insert a gap" should write: the first one the sentence lacks, else a new one. */
export function nextGap(stem: string, gapCount: number): number {
  const present = new Set(blankMarkersIn(stem));
  for (let gap = 1; gap <= gapCount; gap += 1) {
    if (!present.has(gap)) return gap;
  }
  return gapCount + 1;
}

/** Takes gap `removed` out of the sentence and renumbers the ones after it. */
export function removeGapMarker(stem: string, removed: number): string {
  return stem
    .replace(/ ?\[\[(\d{1,2})\]\]/g, (marker, digits: string) => {
      const gap = Number(digits);
      if (gap === removed) return '';
      if (gap < removed) return marker;
      return marker.replace(/\[\[.*/, () => blankMarker(gap - 1));
    })
    .trimStart();
}

/** The author's sequence with every current item in it: new ones go to the end. */
export function completeOrder(sequence: readonly string[], ids: readonly string[]): string[] {
  return [
    ...sequence.filter((id) => ids.includes(id)),
    ...ids.filter((id) => !sequence.includes(id)),
  ];
}
