/**
 * leave-activity-layout.test.tsx — the card's layout function runs (in the
 * widget extension on the phone) for every state without throwing, and its
 * buttons carry the targets leaveActivity.ts listens for. Components are
 * stand-ins: this checks the tree, not the pixels.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../frontend/node_modules/@expo/ui/src/swift-ui/index.tsx', () => {
  const C = (name: string) => (props: any) => ({ name, props });
  return { Button: C('Button'), HStack: C('HStack'), Image: C('Image'), ProgressView: C('ProgressView'), Spacer: C('Spacer'), Text: C('Text'), VStack: C('VStack') };
});
vi.mock('../../frontend/node_modules/@expo/ui/src/swift-ui/modifiers/index.ts', () => {
  const m = (name: string) => (...args: any[]) => ({ name, args });
  const names = ['activityBackgroundTint', 'buttonBorderShape', 'buttonStyle', 'font', 'foregroundStyle', 'frame', 'lineLimit', 'monospacedDigit', 'multilineTextAlignment', 'padding', 'scaleEffect', 'tint'];
  return Object.fromEntries(names.map((n) => [n, m(n)]));
});

import { leaveActivityLayout, type LeaveActivityProps } from '../../frontend/src/widgets/LeaveActivity.js';

/** Walks the tree the layout returned (elements are {type, props}). */
function walk(node: any, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    node.forEach((n) => walk(n, out));
    return out;
  }
  const el = typeof node.type === 'function' ? node.type(node.props) : node;
  out.push(el);
  walk(el.props?.children, out);
  return out;
}

const base: LeaveActivityProps = {
  rtl: true, brand: 'Planzi', headline: 'עוד מעט יוצאים', detail: 'לפגישה שלך עם אלירן · רמת גן',
  caption: 'עד היציאה · 22 דק׳ נסיעה', corner: 'יציאה ב-14:08', from: Date.now(), leaveAt: Date.now() + 9 * 60_000,
  late: false, goNow: 'יוצאים עכשיו', barStart: 'עכשיו', barEnd: '14:30 · רמת גן', onMyWay: 'אני בדרך', snooze: 'עוד 5 דק׳',
};

describe('the "time to leave" card layout', () => {
  for (const [name, props] of [
    ['Hebrew, counting down', base],
    ['English', { ...base, rtl: false }],
    ['time to go', { ...base, late: true, from: Date.now() - 60_000, leaveAt: Date.now() - 1000 }],
    ['an older app with no buttons or bar labels', { ...base, onMyWay: undefined, snooze: undefined, barStart: undefined, barEnd: undefined }],
  ] as const) {
    it(`${name}: every region renders`, () => {
      const layout = leaveActivityLayout(props as LeaveActivityProps, { colorScheme: 'dark' } as never);
      for (const region of ['banner', 'compactLeading', 'compactTrailing', 'minimal', 'expandedLeading', 'expandedTrailing', 'expandedCenter', 'expandedBottom'] as const) {
        expect(layout[region], region).toBeTruthy();
      }
      const nodes = walk(layout.banner);
      const buttons = nodes.filter((n) => n.name === 'Button').map((n) => n.props.target);
      if (props.onMyWay) expect(buttons).toContain('leave-on-my-way');
      if (props.snooze && !props.late) expect(buttons).toContain('leave-snooze');
      if (props.late) expect(buttons).not.toContain('leave-snooze');
      if (!props.onMyWay) expect(buttons).toEqual([]);
    });
  }
});
