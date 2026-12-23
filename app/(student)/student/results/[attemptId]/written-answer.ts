/** An answer with no options to compare: text, code, or files. */
export type WrittenAnswer =
  | { kind: 'text'; text: string }
  | { kind: 'code'; language: string; source: string }
  | { kind: 'files'; count: number };

/** Reads a stored essay, coding or upload response. Null when nothing was handed in. */
export function writtenAnswer(value: unknown): WrittenAnswer | null {
  if (value === null || typeof value !== 'object') return null;
  const { text, source, language, artifactIds } = value as Record<string, unknown>;

  if (typeof text === 'string' && text.trim() !== '') return { kind: 'text', text };
  if (typeof source === 'string' && source.trim() !== '') {
    return { kind: 'code', language: typeof language === 'string' ? language : '', source };
  }
  if (Array.isArray(artifactIds) && artifactIds.length > 0) {
    return { kind: 'files', count: artifactIds.length };
  }
  return null;
}
