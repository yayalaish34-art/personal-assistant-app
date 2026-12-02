/**
 * e2e-round4-clash.test.ts — the two clash scenarios still open after device
 * round 4, run end to end the way the phone runs them: every tool call goes to
 * the real POST /voice/agent/tool route with the waiting card in `pending`,
 * and what comes back is put on the card with the phone's own card code
 * (describeChanges + mergeIntoCard). The model is the only part not real: its
 * calls are scripted, in each of the ways it might reasonably make them.
 *
 *   1. "תקבעי את אופק בעשר וחצי, זה דחוף, ותזיזי את ירון למאוחר יותר"
 *      → one card: Ofek 10:30 + Yaron later; one "לאשר הכל?".
 *   2. "לא, את ירון יותר מאוחר, אחרי 12"
 *      → only Yaron's row changes (12:00 or later); Ofek stays 10:30; no 9:00.
 */
process.env.TZ = 'Asia/Jerusalem';

import { describe, expect, it } from 'vitest';
import request from 'supertest';

import { app } from '../src/app.js';
import {
  actionsOf,
  describeChanges,
  heldResult,
  mergeIntoCard,
  WRITE_TOOLS,
  type PendingItem,
} from '../../frontend/src/lib/pendingChanges.js';
import { he } from '../../frontend/src/lib/i18n/he.js';

const ZONE = 'Asia/Jerusalem';
const NOW = '2026-12-01T18:00:00+02:00'; // Tuesday evening
const WED = '2026-12-02';
const at = (hhmm: string) => `${WED}T${hhmm}:00+02:00`;
const yaron = { id: 'yaron', title: 'פגישה עם ירון זאבי', startsAt: at('10:30'), endsAt: at('11:30') };
const ofek = { title: 'פגישה עם אופק פרנסס', startsAt: at('10:30'), endsAt: at('11:30') };

const SAY_1 = 'תקבעי את אופק בעשר וחצי, זה דחוף, ותזיזי את ירון למאוחר יותר';
const SAY_2 = 'לא, את ירון יותר מאוחר, אחרי 12';

const words = (key: string, vars?: Record<string, string | number>) => {
  const v = (he as Record<string, string>)[key] ?? key;
  return vars ? v.replace(/\{\{(\w+)\}\}/g, (_, n) => String(vars[n] ?? '')) : v;
};
let n = 0;
const key = () => `row${++n}`;

/** The phone: a card, and a tool call that goes to the server with the card in `pending`. */
class Phone {
  card: { items: PendingItem[]; selected: string[] } = { items: [], selected: [] };
  results: Array<Record<string, any>> = [];
  constructor(private events = [yaron]) {}

  async call(name: string, args: Record<string, unknown>, said: string) {
    const pending = actionsOf(this.card.items.filter((i) => this.card.selected.includes(i.key)));
    const res = await request(app)
      .post('/voice/agent/tool')
      .send({
        language: 'he',
        timezone: ZONE,
        now: NOW,
        snapshot: { tasks: [], events: this.events, shopping: [], money: [], debts: [] },
        name,
        arguments: args,
        request: said,
        ...(pending.length ? { pending } : {}),
      });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const writes = (res.body.actions as Array<{ tool: string; arguments: Record<string, unknown> }>).filter((a) =>
      WRITE_TOOLS.has(a.tool),
    );
    const known = Object.fromEntries(this.events.map((e) => [e.id, { title: e.title, startsAt: e.startsAt, endsAt: e.endsAt }]));
    const rows = describeChanges(writes, key, words, 'he-IL', known);
    if (rows.length) this.card = mergeIntoCard(this.card.items, this.card.selected, rows);
    const result = JSON.parse(res.body.result) as Record<string, any>;
    this.results.push(result);
    // What she is told once the card holds the change (the phone's heldResult).
    const told = rows.length ? JSON.parse(heldResult(res.body.result, this.ticked())) : result;
    return { result, told, writes };
  }

  ticked() {
    return this.card.items.filter((i) => this.card.selected.includes(i.key));
  }
  /** The card as the user sees it. */
  lines() {
    return this.ticked().map((i) => `${i.verb}: ${i.title}${i.detail ? ` (${i.detail})` : ''}`);
  }
  startOf(match: (a: Record<string, unknown>) => boolean): string | undefined {
    const a = actionsOf(this.ticked()).find((x) => match(x.arguments));
    return a?.arguments.startsAt as string | undefined;
  }
  ofekAt() {
    return this.startOf((a) => typeof a.title === 'string' && a.title.includes('אופק'));
  }
  yaronAt() {
    return this.startOf((a) => a.id === 'yaron');
  }
}

const show = (label: string, p: Phone) => console.log(`\n${label}\n  ${p.lines().join('\n  ')}`);

/** Scenario 1, checked the same way whichever path the model took. */
function expectPlan(p: Phone, told: Record<string, any>) {
  expect(p.ticked()).toHaveLength(2);
  expect(p.ofekAt()).toBe(at('10:30'));
  expect(Date.parse(p.yaronAt()!)).toBeGreaterThan(Date.parse(at('10:30')));
  // Not overlapping Ofek.
  expect(Date.parse(p.yaronAt()!)).toBeGreaterThanOrEqual(Date.parse(at('11:30')));
  expect(JSON.stringify(told)).toContain('לאשר הכל?');
}

describe('scenario 1: "Ofek at 10:30, urgent, move Yaron later" → one card, one question', () => {
  it('path A: she books Ofek at 10:30 (no flag) — the server builds the whole plan', async () => {
    const p = new Phone();
    const { result, told } = await p.call('create_event', ofek, SAY_1);
    show('1A card', p);
    expect(result.planPrepared).toBe(true);
    expectPlan(p, told);
    expect(p.results).toHaveLength(1); // one call, no questions
  });

  it('path B: she books Ofek with confirmedClash — same plan', async () => {
    const p = new Phone();
    const { told } = await p.call('create_event', { ...ofek, confirmedClash: true }, SAY_1);
    show('1B card', p);
    expectPlan(p, told);
  });

  it('path C: she follows the instruction and also moves Yaron herself — still two rows, not three', async () => {
    const p = new Phone();
    const first = await p.call('create_event', ofek, SAY_1);
    const moved = first.writes.find((w) => w.tool === 'update_event')!;
    const { told } = await p.call('update_event', { ...moved.arguments }, SAY_1);
    show('1C card', p);
    expectPlan(p, told);
  });

  it('path D: she moves Yaron first (picks 12:00), then books Ofek — card checked, no clash, no 9:00', async () => {
    const p = new Phone();
    await p.call('update_event', { id: 'yaron', matchTitle: yaron.title, startsAt: at('12:00'), endsAt: at('13:00') }, SAY_1);
    const { result, told } = await p.call('create_event', ofek, SAY_1);
    show('1D card', p);
    expect(result.ok).toBe(true);
    expectPlan(p, told);
  });
});

describe('scenario 2: "No, Yaron later, after 12" → only Yaron changes', () => {
  async function planned() {
    const p = new Phone();
    await p.call('create_event', ofek, SAY_1);
    return p;
  }

  for (const hour of ['12:00', '12:30', '13:30']) {
    it(`she moves Yaron to ${hour}: replaced in place, Ofek stays 10:30`, async () => {
      const p = await planned();
      const ofekRowKey = p.ticked().find((i) => i.title.includes('אופק'))!.key;
      const { result, told } = await p.call(
        'update_event',
        { id: 'yaron', matchTitle: yaron.title, startsAt: at(hour), endsAt: at(`${String(Number(hour.slice(0, 2)) + 1)}${hour.slice(2)}`) },
        SAY_2,
      );
      show(`2 (${hour}) card`, p);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(p.ticked()).toHaveLength(2);
      expect(p.yaronAt()).toBe(at(hour));
      expect(p.ofekAt()).toBe(at('10:30'));
      expect(p.ticked().some((i) => i.key === ofekRowKey)).toBe(true); // Ofek's row untouched
      expect(JSON.stringify(told)).toContain('לאשר הכל?');
      expect(JSON.stringify(p.results)).not.toContain(at('09:00'));
    });
  }

  it('if she also re-books Ofek at 10:30 while revising, it is not a clash (Yaron is moving) and no 9:00', async () => {
    const p = await planned();
    await p.call('update_event', { id: 'yaron', matchTitle: yaron.title, startsAt: at('13:00'), endsAt: at('14:00') }, SAY_2);
    const { result } = await p.call('create_event', ofek, SAY_2);
    show('2 (re-book) card', p);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(p.ticked()).toHaveLength(2);
    expect(p.ofekAt()).toBe(at('10:30'));
    expect(JSON.stringify(p.results)).not.toContain(at('09:00'));
  });

  it('if she cancels the card and rebuilds it, "after 12" still puts Yaron at 12:00 or later and Ofek at 10:30', async () => {
    const p = await planned();
    p.card = { items: [], selected: [] }; // confirm_changes(false)
    const { told } = await p.call('create_event', { ...ofek, confirmedClash: true }, SAY_2);
    show('2 (rebuilt) card', p);
    expect(p.ofekAt()).toBe(at('10:30'));
    expect(Date.parse(p.yaronAt()!)).toBeGreaterThanOrEqual(Date.parse(at('12:00')));
    expect(JSON.stringify(told)).toContain('לאשר הכל?');
  });
});
