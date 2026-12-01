import { describe, expect, it } from 'vitest';

import { executeToolCall, type Snapshot, type VoiceAction, type VoiceTurnInput } from '../src/modules/voice/agent.js';
import { mergeIntoCard, type PendingItem } from '../../frontend/src/lib/pendingChanges.js';

// Device-testing round 4, second pass: "Ofek at 10:30 over Yaron Zeevi, move
// Yaron later" has to come out as ONE plan, prepared by the server in one call —
// a live session sends each tool call on its own, so the second half can't
// depend on what she did a call earlier — and a revision ("Yaron a bit later,
// after twelve") changes Yaron only: Ofek stays at 10:30, never 9:00.

const ZONE = 'Asia/Jerusalem';
const NOW = new Date('2026-11-30T20:00:00+02:00');
const TUE = '2026-12-01';
const at = (hhmm: string) => `${TUE}T${hhmm}:00+02:00`;
type Ev = Snapshot['events'][number];

const yaron: Ev = { id: 'yaron', title: 'פגישה עם ירון זאבי', startsAt: at('10:30'), endsAt: at('11:30') };
const snap = (events: Ev[]): Snapshot =>
  ({ tasks: [], events, shopping: [], money: [], debts: [], budgets: {}, currency: 'ILS' }) as Snapshot;
const turn = (over: Partial<VoiceTurnInput>): VoiceTurnInput => ({
  text: '',
  language: 'he',
  timezone: ZONE,
  now: NOW,
  history: [],
  snapshot: snap([yaron]),
  ...over,
});
const ofek = { title: 'פגישה עם אופק פרנסס', startsAt: at('10:30'), endsAt: at('11:30') };

async function run(name: string, args: Record<string, unknown>, input: VoiceTurnInput) {
  const actions: VoiceAction[] = [];
  const { content } = await executeToolCall(name, JSON.stringify(args), input, actions);
  return { result: JSON.parse(content) as Record<string, any>, actions };
}

describe('a clash the user already decided is prepared whole, in one call', () => {
  it('"urgent, move Yaron later": Ofek at 10:30 and Yaron moved later, both on the card', async () => {
    const { result, actions } = await run(
      'create_event',
      ofek,
      turn({ request: 'תקבעי לי מחר בעשר וחצי פגישה עם אופק פרנסס, זה דחוף, ותזיזי את ירון למאוחר יותר' }),
    );
    expect(result.ok).toBe(true);
    expect(result.planPrepared).toBe(true);
    expect(actions.map((a) => a.tool)).toEqual(['create_event', 'update_event']);
    expect(actions[0]!.arguments.startsAt).toBe(at('10:30'));
    expect(actions[1]!.arguments.id).toBe('yaron');
    expect(Date.parse(actions[1]!.arguments.startsAt as string)).toBeGreaterThan(Date.parse(at('11:30')));
    expect(result.instruction).toContain('לאשר הכל?');
    expect(result.instruction).toContain('Do NOT call update_event for it yourself');
  });

  it('"after twelve" puts Yaron at twelve or later', async () => {
    const { actions } = await run(
      'create_event',
      ofek,
      turn({ request: 'אופק יותר חשוב, ירון אחרי 12' }),
    );
    expect(Date.parse(actions[1]!.arguments.startsAt as string)).toBeGreaterThanOrEqual(Date.parse(at('12:00')));
  });

  it('no priority in the words and no confirmedClash: nothing is written, plan B is offered', async () => {
    const { result, actions } = await run('create_event', ofek, turn({ request: 'תקבעי פגישה עם אופק בעשר וחצי' }));
    expect(result.ok).toBe(false);
    expect(actions.map((a) => a.tool)).toEqual(['offer_times']);
  });

  it('a move whose own words say "move" does not drag the entry in its way along unless it is named', async () => {
    const dentist: Ev = { id: 'dent', title: 'רופא שיניים', startsAt: at('15:00'), endsAt: at('16:00') };
    const { actions } = await run(
      'update_event',
      { id: 'dent', matchTitle: 'רופא שיניים', startsAt: at('10:30'), endsAt: at('11:30') },
      turn({ snapshot: snap([yaron, dentist]), request: 'תזיזי את רופא השיניים לעשר וחצי' }),
    );
    expect(actions.map((a) => a.tool)).toEqual(['offer_times']);
  });

  it('Yaron moved first, then Ofek: the move on the card counts, so Ofek is booked at 10:30, not 9:00', async () => {
    const request = 'תקבעי לי בעשר וחצי את אופק ותזיזי את ירון למאוחר יותר';
    const moved = await run(
      'update_event',
      { id: 'yaron', matchTitle: 'פגישה עם ירון זאבי', startsAt: at('12:00'), endsAt: at('13:00') },
      turn({ request }),
    );
    expect(moved.actions.map((a) => a.tool)).toEqual(['update_event']);
    const booked = await run('create_event', ofek, turn({ request, pending: moved.actions }));
    expect(booked.result.ok, JSON.stringify(booked.result)).toBe(true);
    expect(booked.actions.map((a) => a.tool)).toEqual(['create_event']);
    expect(booked.actions[0]!.arguments.startsAt).toBe(at('10:30'));
  });

  it('a move with no hour at all, in a request that books someone in its place, points her to the booking', async () => {
    const { result, actions } = await run(
      'update_event',
      { id: 'yaron', matchTitle: 'פגישה עם ירון זאבי', startsAt: at('12:00'), endsAt: at('13:00') },
      turn({ request: 'תכניסי את אופק במקום ירון ותזיזי את ירון למאוחר' }),
    );
    expect(actions).toEqual([]);
    expect(result.needsAnswer).toBe(true);
  });
});

describe('revising the plan on the card', () => {
  const card = [
    { tool: 'create_event', arguments: { ...ofek, confirmedClash: true } },
    { tool: 'update_event', arguments: { id: 'yaron', matchTitle: 'פגישה עם ירון זאבי', startsAt: at('12:00'), endsAt: at('13:00'), confirmedTime: true } },
  ];

  it('"Yaron a bit later" moves Yaron again without a question, and only Yaron', async () => {
    const { result, actions } = await run(
      'update_event',
      { id: 'yaron', matchTitle: 'פגישה עם ירון זאבי', startsAt: at('13:30'), endsAt: at('14:30') },
      turn({ request: 'לא, את ירון קצת יותר מאוחר', pending: card }),
    );
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(actions.map((a) => a.tool)).toEqual(['update_event']);
  });

  it('preparing Ofek again at 10:30 is not a clash with Yaron, who the card already moves', async () => {
    const { result, actions } = await run(
      'create_event',
      ofek,
      turn({ request: 'ואת אופק בעשר וחצי', pending: [card[1]!] }),
    );
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(actions.map((a) => a.tool)).toEqual(['create_event']);
    expect(actions[0]!.arguments.startsAt).toBe(at('10:30'));
  });

  it('a new entry on the card is busy for anything else', async () => {
    const { result } = await run(
      'create_event',
      { title: 'שיחה עם רואה חשבון', startsAt: at('10:30'), endsAt: at('11:00') },
      turn({ snapshot: snap([]), request: 'שיחה עם רואה חשבון בעשר וחצי', pending: [card[0]!] }),
    );
    expect(result.ok).toBe(false);
  });
});

describe('the card merges a revision', () => {
  const row = (key: string, tool: string, args: Record<string, unknown>): PendingItem => ({
    key,
    action: { tool, arguments: args },
    section: 'calendar',
    verb: tool,
    title: String(args.title ?? args.matchTitle ?? ''),
  });

  it('replaces the row for the same entry and keeps the rest ticked', () => {
    const items = [
      row('a', 'create_event', { title: 'פגישה עם אופק', startsAt: at('10:30') }),
      row('b', 'update_event', { id: 'yaron', startsAt: at('12:00') }),
    ];
    const merged = mergeIntoCard(items, ['a', 'b'], [row('c', 'update_event', { id: 'yaron', startsAt: at('13:30') })]);
    expect(merged.items.map((i) => i.key)).toEqual(['a', 'c']);
    expect(merged.selected).toEqual(['a', 'c']);
  });

  it('two new entries with one title on different days stay two rows', () => {
    const items = [row('a', 'create_event', { title: 'אימון', startsAt: '2026-12-01T07:00:00+02:00' })];
    const merged = mergeIntoCard(items, ['a'], [row('b', 'create_event', { title: 'אימון', startsAt: '2026-12-03T07:00:00+02:00' })]);
    expect(merged.items.map((i) => i.key)).toEqual(['a', 'b']);
  });

  it('adds a row for a different entry', () => {
    const items = [row('a', 'create_event', { title: 'פגישה עם אופק', startsAt: at('10:30') })];
    const merged = mergeIntoCard(items, [], [row('b', 'delete_event', { id: 'x' })]);
    expect(merged.items.map((i) => i.key)).toEqual(['a', 'b']);
    expect(merged.selected).toEqual(['b']);
  });
});

describe('every label the screens ask for has a translation', () => {
  it('no t("…") key is missing from English (it would show as "form.eventWhen")', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { en } = await import('../../frontend/src/lib/i18n/en.js');
    const root = path.resolve(__dirname, '../../frontend/src');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, f.name);
        if (f.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(f.name)) files.push(p);
      }
    };
    walk(root);
    const missing = new Set<string>();
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      for (const m of src.matchAll(/\bt\(\s*'([a-zA-Z]+\.[a-zA-Z0-9_.]*[a-zA-Z0-9_])'/g)) {
        if (!(m[1]! in en)) missing.add(`${path.basename(file)}: ${m[1]}`);
      }
    }
    expect([...missing]).toEqual([]);
  });
});
