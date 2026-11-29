/**
 * The device's side of the monthly budget and planned payments, run against the
 * real api.ts and voice.ts with AsyncStorage in memory: what applyActions does
 * when the user approves, what is stored, and what the assistant is shown.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import ts from 'typescript';

// Modules that reach for native code. Their calls are no-ops here: nothing
// under test schedules a reminder or reads a position.
const STUBBED = new Set(['notifications', 'places', 'location', 'permissions', 'travel']);

function device(saved: Record<string, string> = {}) {
  const values = new Map<string, string>([
    // Already seeded, so the sample month does not land on top of the test rows.
    ['@pa/seeded', '5'],
    ['@pa/seededWeek', '1'],
    ...Object.entries(saved),
  ]);
  const store = {
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => { values.set(key, value); },
    multiSet: async (entries: [string, string][]) => { entries.forEach(([k, v]) => values.set(k, v)); },
    multiRemove: async (keys: string[]) => { keys.forEach((k) => values.delete(k)); },
    removeItem: async (key: string) => { values.delete(key); },
  };
  const noop: any = new Proxy(function () {}, {
    get: (_t, p) => (p === 'then' ? undefined : noop),
    apply: () => Promise.resolve(undefined),
  });
  const modules = new Map<string, any>();
  function load(file: string): any {
    const path = resolve(file);
    if (modules.has(path)) return modules.get(path);
    const exports: Record<string, unknown> = {};
    modules.set(path, exports);
    const code = ts.transpileModule(readFileSync(path, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const require = (name: string) => {
      if (name === '@react-native-async-storage/async-storage') return { default: store };
      if (name === 'react-native') return { Platform: { OS: 'web' }, I18nManager: { allowRTL() {} } };
      if (name.startsWith('.')) {
        const target = resolve(dirname(path), name);
        const base = basename(target);
        if (base === 'i18n') return { getVoiceLanguage: () => 'en', t: (k: string) => k, locale: () => 'en' };
        if (STUBBED.has(base)) return noop;
        return load(`${target}.ts`);
      }
      return noop; // expo-file-system and the like
    };
    new Function('require', 'exports', code)(require, exports);
    return exports;
  }
  const lib = (name: string) => load(resolve('../frontend/src/lib', `${name}.ts`));
  return { values, api: lib('api').api, voice: lib('voice') };
}

const entryRow = (over: Record<string, unknown>) => ({
  id: 'x',
  kind: 'expense',
  description: 'x',
  amount: 1,
  date: '2026-12-01',
  category: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  deletedAt: null,
  ...over,
});

describe('applyActions: set_monthly_budget', () => {
  it('stores the budget under its own key, leaves the category budgets alone, and can be undone', async () => {
    const app = device({ '@pa/budgets': JSON.stringify({ food: 900 }) });
    const [change] = await app.voice.applyActions([
      { tool: 'set_monthly_budget', arguments: { month: '2026-12', amount: 8000 } },
    ]);
    expect(JSON.parse(app.values.get('@pa/monthBudgets')!)).toEqual({ '2026-12': 8000 });
    expect(JSON.parse(app.values.get('@pa/budgets')!)).toEqual({ food: 900 });
    expect(await app.api.getMonthBudgets()).toEqual({ '2026-12': 8000 });

    await change.undo();
    expect(await app.api.getMonthBudgets()).toEqual({});
  });

  it('a second budget for the same month replaces the first; 0 removes it; junk is ignored', async () => {
    const app = device();
    await app.voice.applyActions([{ tool: 'set_monthly_budget', arguments: { month: '2026-12', amount: 8000 } }]);
    await app.voice.applyActions([{ tool: 'set_monthly_budget', arguments: { month: '2026-12', amount: 9000 } }]);
    expect(await app.api.getMonthBudgets()).toEqual({ '2026-12': 9000 });
    const bad = await app.voice.applyActions([
      { tool: 'set_monthly_budget', arguments: { month: 'December', amount: 1 } },
      { tool: 'set_monthly_budget', arguments: { month: '2026-11', amount: -3 } },
    ]);
    expect(bad).toEqual([]);
    await app.voice.applyActions([{ tool: 'set_monthly_budget', arguments: { month: '2026-12', amount: 0 } }]);
    expect(await app.api.getMonthBudgets()).toEqual({});
  });

  it('reads an install that has never stored one as no budgets', async () => {
    expect(await device().api.getMonthBudgets()).toEqual({});
    expect(await device({ '@pa/monthBudgets': 'not json' }).api.getMonthBudgets()).toEqual({});
  });
});

describe('applyActions: planned payments', () => {
  it('a planned payment is stored with its due date and status, and repeats nothing', async () => {
    const app = device();
    const [change] = await app.voice.applyActions([
      {
        tool: 'add_money_entry',
        arguments: { kind: 'expense', description: 'Supplier', amount: 600, date: '2026-12-03', status: 'planned' },
      },
    ]);
    const { entries } = await app.api.listMoney();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ description: 'Supplier', amount: 600, date: '2026-12-03', status: 'planned', recurring: false });
    // It is not "money that went in or out", so the breakdown card ignores it.
    expect(change.added).toBeUndefined();
    await change.undo();
    expect((await app.api.listMoney()).entries).toHaveLength(0);
  });

  it('a paid entry is stored exactly as before: no status key at all', async () => {
    const app = device();
    const [change] = await app.voice.applyActions([
      { tool: 'add_money_entry', arguments: { kind: 'expense', description: 'Lunch', amount: 40, date: '2026-11-29' } },
    ]);
    const stored = JSON.parse(app.values.get('@pa/money')!);
    expect(stored[0]).not.toHaveProperty('status');
    expect(change.added).toMatchObject({ section: 'money', amount: 40, direction: 'out' });
  });

  it('mark_paid makes it spending, dated today, and undo puts it back as planned on its due date', async () => {
    const app = device({
      '@pa/money': JSON.stringify([entryRow({ id: 'p', description: 'Supplier', amount: 600, date: '2026-12-03', status: 'planned' })]),
    });
    const today = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    const todayStr = `${today.getFullYear()}-${p(today.getMonth() + 1)}-${p(today.getDate())}`;

    const [change] = await app.voice.applyActions([{ tool: 'mark_paid', arguments: { id: 'p', matchTitle: 'Supplier' } }]);
    let [row] = (await app.api.listMoney()).entries;
    expect(row.status).toBeUndefined();
    expect(row.date).toBe(todayStr);
    expect(row.amount).toBe(600);

    await change.undo();
    [row] = (await app.api.listMoney()).entries;
    expect(row).toMatchObject({ status: 'planned', date: '2026-12-03' });
  });

  it('mark_paid takes the day the user gave, and does nothing for a payment that is already paid or unknown', async () => {
    const app = device({
      '@pa/money': JSON.stringify([
        entryRow({ id: 'p', description: 'Supplier', amount: 600, date: '2026-12-03', status: 'planned' }),
        entryRow({ id: 'q', description: 'Rent', amount: 3000, date: '2026-12-01' }),
      ]),
    });
    const done = await app.voice.applyActions([
      { tool: 'mark_paid', arguments: { id: 'p', matchTitle: 'Supplier', date: '2026-12-02' } },
      { tool: 'mark_paid', arguments: { id: 'q', matchTitle: 'Rent' } },
      { tool: 'mark_paid', arguments: { id: 'ghost', matchTitle: 'Nothing' } },
    ]);
    expect(done).toHaveLength(1);
    const { entries } = await app.api.listMoney();
    expect(entries.find((e: any) => e.id === 'p')).toMatchObject({ date: '2026-12-02' });
    expect(entries.find((e: any) => e.id === 'q').date).toBe('2026-12-01');
  });
});

describe('what the assistant is shown', () => {
  it("a payment planned for next month is in the snapshot, marked planned, with the month's budget", async () => {
    const now = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    const next = new Date(now.getFullYear(), now.getMonth() + 1, 3);
    const nextDay = `${next.getFullYear()}-${p(next.getMonth() + 1)}-03`;
    const nextMonth = nextDay.slice(0, 7);
    const old = entryRow({ id: 'old', date: '2020-01-01' });
    const app = device({
      '@pa/money': JSON.stringify([
        entryRow({ id: 'p', description: 'Supplier', amount: 600, date: nextDay, status: 'planned' }),
        entryRow({ id: 'now', description: 'Lunch', amount: 40, date: `${now.getFullYear()}-${p(now.getMonth() + 1)}-01` }),
        old,
      ]),
      '@pa/monthBudgets': JSON.stringify({ [nextMonth]: 8000 }),
    });
    const snap = await app.voice.buildSnapshot();
    expect(snap.monthBudgets).toEqual({ [nextMonth]: 8000 });
    expect(snap.money.map((m: any) => m.id)).toEqual(['p', 'now']);
    expect(snap.money[0]).toMatchObject({ status: 'planned', date: nextDay, amount: 600 });
    expect(snap.money[1]).not.toHaveProperty('status');
  });
});
