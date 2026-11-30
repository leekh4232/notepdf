// Teacher mode: an instructor mark drawn at the top right of every page in
// place of the header text. The teacher commands ask which one to use.
import * as path from 'path';

export type Mark = 'hossam' | 'jussam' | 'all';

// Height of the mark: CSS px in the converter, reference pt in the note layout.
export const MARK_HEIGHT = 20;

export const MARKS: { mark: Mark; label: string; description: string }[] = [
  { mark: 'all', label: '통합', description: '주영아 · 이광호 강사' },
  { mark: 'hossam', label: '호쌤', description: '이광호 강사' },
  { mark: 'jussam', label: '쭈쌤', description: '주영아 강사' },
];

// Accepts a mark id or its label; undefined for anything else.
export function parseMark(value: string): Mark | undefined {
  return MARKS.find((m) => m.mark === value || m.label === value)?.mark;
}

export function markLabel(mark: Mark): string {
  return MARKS.find((m) => m.mark === mark)?.label ?? mark;
}

// mediaDir: the extension's media folder.
export function markPath(mediaDir: string, mark: Mark): string {
  return path.join(mediaDir, 'marks', `${mark}.png`);
}
