/** Colours offered when creating or editing a category (also the seed colours). */
export const PALETTE = [
  '#5DCAA5', '#7F77DD', '#5AA9E6', '#EF9F27',
  '#F09595', '#C77DDB', '#6FCF97', '#9A9A9A',
  '#F28B5B', '#E86FA8', '#4FD1D9', '#B8C94A',
] as const;

export const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

/** The `pc-<n>` class (colours from /categories.css) for a palette colour; '' for any other. */
export function paletteClass(hex: string): string {
  const i = PALETTE.findIndex((p) => p.toLowerCase() === hex.toLowerCase());
  return i < 0 ? '' : `pc-${i}`;
}
