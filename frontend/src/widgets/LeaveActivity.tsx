import { Button, HStack, Image, ProgressView, Spacer, Text, VStack } from '@expo/ui/swift-ui';
import {
  activityBackgroundTint,
  buttonBorderShape,
  buttonStyle,
  font,
  foregroundStyle,
  frame,
  lineLimit,
  monospacedDigit,
  multilineTextAlignment,
  padding,
  scaleEffect,
  tint,
} from '@expo/ui/swift-ui/modifiers';
import type { LiveActivityEnvironment, LiveActivityLayout } from 'expo-widgets';

// The "time to leave" Live Activity: on the lock screen and in the Dynamic
// Island, a countdown to the moment to walk out of the door, with a bar that
// fills as it comes. The countdown and the bar run by themselves (SwiftUI
// timers), so the app does not have to be awake to keep them moving.
//
// This function does not run in the app. The `'widget'` directive below turns
// it into a string that the widget extension runs on its own: it can't import
// anything, can't read anything declared outside it, and gets every word it
// shows through its props — the strings are translated by the app before they
// are sent. See leaveActivity.ts for when it starts, changes and ends.

export type LeaveActivityProps = {
  /** Hebrew and Arabic read from the right; the extension's own layout runs left to right. */
  rtl: boolean;
  brand: string;
  /** "Time to leave" — or, before the moment, "Leaving soon". */
  headline: string;
  /** The meeting itself, and where: "לפגישה שלך עם אלירן · רמת גן". */
  detail: string;
  /** Under the countdown: "until you leave · 22 min drive", or "the meeting starts at 09:30". */
  caption: string;
  /** Top corner: the leave time, "now" once it has passed. */
  corner: string;
  /** Epoch ms the countdown and the bar run from. */
  from: number;
  /** Epoch ms of the moment to leave. */
  leaveAt: number;
  /** The leave moment has passed: no countdown to show, just "go". */
  late: boolean;
  /** Shown instead of the countdown once it is time. */
  goNow: string;
  /** Under the bar, at its start and its end: "בית", "14:30 · רמת גן". Absent on an older app. */
  barStart?: string;
  barEnd?: string;
  /** The two buttons: "אני בדרך" ends it; "עוד 5 דק׳" moves the leave moment on. */
  onMyWay?: string;
  snooze?: string;
};

/** Button targets, read back by leaveActivity.ts. */
export const LEAVE_ON_MY_WAY = 'leave-on-my-way';
export const LEAVE_SNOOZE = 'leave-snooze';

// The look is the "night and glass" design chosen on 02.12: a dark card, the
// countdown in Planzi's sweep (blue into green into yellow), the bar filling
// from home towards the meeting, and the main button in the same sweep.
export function leaveActivityLayout(
  props: LeaveActivityProps,
  environment: LiveActivityEnvironment,
): LiveActivityLayout {
  'widget';
  const sweep = ['#8FC7FF', '#A8D98C', '#FFD98A'];
  const blue = '#8FC7FF';
  const muted = '#9AA3B2';
  const bright = '#F5F7FA';
  const ink = '#0C1726';
  const edge = props.rtl ? 'trailing' : 'leading';
  const far = props.rtl ? 'leading' : 'trailing';
  // A range must not run backwards: SwiftUI stops the extension on one that does.
  const start = new Date(Math.min(props.from, props.leaveAt));
  const end = new Date(props.leaveAt);
  const range = { lower: start, upper: end };
  const gradient = {
    type: 'linearGradient' as const,
    colors: sweep,
    startPoint: { x: 0, y: 0.5 },
    endPoint: { x: 1, y: 0.5 },
  };
  // Hebrew reads from the right: the bar fills from the right (home) leftwards.
  const flip = props.rtl ? [scaleEffect({ x: -1, y: 1 })] : [];

  const countdown = props.late ? (
    <Text modifiers={[font({ size: 34, weight: 'heavy', design: 'rounded' }), foregroundStyle(gradient)]}>
      {props.goNow}
    </Text>
  ) : (
    <Text
      timerInterval={range}
      countsDown
      modifiers={[
        font({ size: 40, weight: 'heavy', design: 'rounded' }),
        monospacedDigit(),
        foregroundStyle(gradient),
        multilineTextAlignment(far),
      ]}
    />
  );
  const counter = (
    <VStack alignment={far} spacing={2}>
      {countdown}
      <Text modifiers={[font({ size: 11, weight: 'medium' }), foregroundStyle(muted)]}>{props.caption}</Text>
    </VStack>
  );
  const words = (
    <VStack alignment={edge} spacing={3}>
      <Text modifiers={[font({ size: 16, weight: 'semibold' }), foregroundStyle(bright), multilineTextAlignment(edge)]}>
        {props.headline}
      </Text>
      <Text modifiers={[font({ size: 13 }), foregroundStyle(muted), multilineTextAlignment(edge), lineLimit(2)]}>
        {props.detail}
      </Text>
    </VStack>
  );
  const head = (
    <HStack>
      {props.rtl ? <Text modifiers={[font({ size: 12 }), foregroundStyle(muted)]}>{props.corner}</Text> : null}
      {props.rtl ? <Spacer /> : null}
      <HStack spacing={5}>
        {props.rtl ? null : <Image systemName="clock.fill" size={12} color={blue} />}
        <Text modifiers={[font({ size: 12, weight: 'semibold' }), foregroundStyle(bright)]}>{props.brand}</Text>
        {props.rtl ? <Image systemName="clock.fill" size={12} color={blue} /> : null}
      </HStack>
      {props.rtl ? null : <Spacer />}
      {props.rtl ? null : <Text modifiers={[font({ size: 12 }), foregroundStyle(muted)]}>{props.corner}</Text>}
    </HStack>
  );
  const body = props.rtl ? (
    <HStack alignment="bottom">
      {counter}
      <Spacer />
      {words}
    </HStack>
  ) : (
    <HStack alignment="bottom">
      {words}
      <Spacer />
      {counter}
    </HStack>
  );
  const bar = props.late ? null : (
    <VStack spacing={4}>
      <ProgressView timerInterval={range} countsDown={false} modifiers={[tint('#A8D98C'), ...flip]} />
      {props.barStart || props.barEnd ? (
        <HStack>
          <Text modifiers={[font({ size: 11 }), foregroundStyle(muted)]}>{props.rtl ? props.barEnd ?? '' : props.barStart ?? ''}</Text>
          <Spacer />
          <Text modifiers={[font({ size: 11 }), foregroundStyle(muted)]}>{props.rtl ? props.barStart ?? '' : props.barEnd ?? ''}</Text>
        </HStack>
      ) : null}
    </VStack>
  );
  const go = props.onMyWay ? (
    <Button
      target="leave-on-my-way"
      modifiers={[buttonStyle('borderedProminent'), buttonBorderShape('roundedRectangle', 14), tint('#A8D98C'), frame({ maxWidth: 10000 })]}
    >
      <Text modifiers={[font({ size: 14, weight: 'semibold' }), foregroundStyle(ink), frame({ maxWidth: 10000 })]}>{props.onMyWay}</Text>
    </Button>
  ) : null;
  const later = props.snooze && !props.late ? (
    <Button
      target="leave-snooze"
      modifiers={[buttonStyle('bordered'), buttonBorderShape('roundedRectangle', 14), tint('#FFFFFF'), frame({ maxWidth: 10000 })]}
    >
      <Text modifiers={[font({ size: 14, weight: 'semibold' }), foregroundStyle(bright), frame({ maxWidth: 10000 })]}>{props.snooze}</Text>
    </Button>
  ) : null;
  const buttons =
    go || later ? (
      <HStack spacing={8}>
        {props.rtl ? later : go}
        {props.rtl ? go : later}
      </HStack>
    ) : null;

  return {
    banner: (
      <VStack alignment={edge} spacing={10} modifiers={[padding({ all: 16 }), activityBackgroundTint('#12161F')]}>
        {head}
        {body}
        {bar}
        {buttons}
      </VStack>
    ),
    compactLeading: <Image systemName="car.fill" color={blue} />,
    compactTrailing: props.late ? (
      <Text modifiers={[foregroundStyle(gradient)]}>{props.goNow}</Text>
    ) : (
      <Text timerInterval={range} countsDown modifiers={[monospacedDigit(), foregroundStyle(gradient), frame({ maxWidth: 56 })]} />
    ),
    minimal: <Image systemName="car.fill" color={blue} />,
    expandedLeading: <Image systemName="car.fill" size={22} color={blue} />,
    expandedTrailing: countdown,
    expandedCenter: (
      <Text modifiers={[font({ size: 15, weight: 'semibold' }), multilineTextAlignment(edge)]}>{props.headline}</Text>
    ),
    expandedBottom: (
      <VStack alignment={edge} spacing={6}>
        <Text modifiers={[font({ size: 13 }), foregroundStyle(muted)]}>{props.detail}</Text>
        {props.late ? null : (
          <ProgressView timerInterval={range} countsDown={false} modifiers={[tint('#A8D98C'), ...flip]} />
        )}
        {buttons}
      </VStack>
    ),
  };
}
