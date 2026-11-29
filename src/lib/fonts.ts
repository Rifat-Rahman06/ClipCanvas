/**
 * Curated typefaces for note text. Web fonts are self-hosted through
 * Fontsource so the editor keeps working offline inside the extension.
 * `stack` is written directly into the `--font-note` custom property.
 */
export const EDITOR_FONT_FAMILIES = [
  {
    id: 'literata',
    label: 'Literata',
    stack: "'Literata Variable', Georgia, 'Times New Roman', serif",
  },
  {
    id: 'source-serif-4',
    label: 'Source Serif 4',
    stack: "'Source Serif 4 Variable', 'Iowan Old Style', Georgia, Cambria, serif",
  },
  {
    id: 'nunito',
    label: 'Nunito',
    stack: "'Nunito', 'Segoe UI', Arial, sans-serif",
  },
  {
    id: 'inter',
    label: 'Inter',
    stack: "'Inter Variable', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif",
  },
] as const;

export type EditorFontFamily = (typeof EDITOR_FONT_FAMILIES)[number]['id'];

export const EDITOR_FONT_FAMILY_DEFAULT: EditorFontFamily = 'inter';

export function isEditorFontFamily(value: unknown): value is EditorFontFamily {
  return (
    typeof value === 'string' && EDITOR_FONT_FAMILIES.some((font) => font.id === value)
  );
}

export function editorFontStack(id: EditorFontFamily): string {
  return (
    EDITOR_FONT_FAMILIES.find((font) => font.id === id)?.stack ??
    EDITOR_FONT_FAMILIES[0].stack
  );
}

/** Applies the saved typeface without touching any other part of the palette. */
export function applyEditorFontFamily(id: EditorFontFamily): void {
  if (typeof document === 'undefined') return;
  document.documentElement.style.setProperty('--font-note', editorFontStack(id));
}
