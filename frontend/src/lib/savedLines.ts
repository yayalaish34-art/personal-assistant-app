import type { Line } from './useVoiceSession';

// The thread on screen, cards and all, as it is kept between visits.
//
// The saved conversation (voice.ts) is words only: it is what the next session
// is told was said. The cards are what the user saw, and coming back to a
// thread whose budget or breakdown has vanished reads as the app having lost
// it. They are kept here as a picture of that moment — anything that would
// act on it is switched off on the way back, because the data behind it may
// have moved since (a task done on another screen, a debt already settled,
// an offered hour now taken).
//
// No React Native here, so the tests can load it as it is.

/** How many lines of the thread are kept. A little over the saved turns, for the card-only lines. */
export const KEEP_LINES = 80;

/** The card fields a line can carry; a line with none of them and no text has nothing to show. */
const VISUALS = [
  'offer', 'cards', 'checklist', 'confirmation', 'budget', 'timeline',
  'debtSummary', 'weather', 'summary', 'breakdown', 'deletePicker', 'approval', 'prep',
] as const;

/**
 * What goes into storage.
 *
 * Drawings are left out: the picture is a file that may be gone by the next
 * visit, and a placeholder still drawing would spin forever. Follow-up chips
 * are left out too — they were suggestions for that moment, and tapping one
 * later would ask for something nobody is talking about any more. A line left
 * with nothing to show is dropped rather than kept as an empty bubble.
 */
export function linesToSave(lines: Line[]): Line[] {
  const kept: Line[] = [];
  for (const line of lines) {
    const { drawing: _drawing, imageUri: _imageUri, quickActions: _quickActions, restored: _restored, ...rest } = line;
    if (!rest.text && !VISUALS.some((key) => rest[key] !== undefined)) continue;
    kept.push(rest);
  }
  return kept.slice(-KEEP_LINES);
}

/**
 * What comes back out, marked as restored so the screen shows its buttons
 * switched off. Null when what was stored is not a list of lines — the caller
 * then falls back to the words of the conversation.
 */
export function linesFromSaved(saved: unknown): Line[] | null {
  if (!Array.isArray(saved)) return null;
  const lines: Line[] = [];
  for (const entry of saved) {
    if (typeof entry !== 'object' || entry === null) return null;
    const line = entry as Partial<Line>;
    if (typeof line.id !== 'string' || typeof line.text !== 'string') return null;
    if (line.role !== 'user' && line.role !== 'assistant') return null;
    if (line.at !== undefined && typeof line.at !== 'number') return null;
    lines.push({ ...(line as Line), restored: true });
  }
  return lines;
}
