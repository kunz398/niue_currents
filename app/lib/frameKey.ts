/** Identifies one rendered map frame: what is drawn, when, and how deep. */
export function getFrameKey(time: string | null, depth: number, layer: string | null): string {
  return `${time}|${depth}|${layer}`;
}
