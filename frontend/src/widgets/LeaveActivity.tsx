import { HStack, Image, ProgressView, Spacer, Text, VStack } from '@expo/ui/swift-ui';
import {
  activityBackgroundTint,
  font,
  foregroundStyle,
  frame,
  monospacedDigit,
  multilineTextAlignment,
  padding,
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
  /** "Time to leave for the meeting" — or, before the moment, "Leaving soon". */
  headline: string;
  /** The meeting itself, and where. */
  detail: string;
  /** Under the countdown: "until you leave", or "the meeting starts at 09:30". */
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
};

export function leaveActivityLayout(
  props: LeaveActivityProps,
  environment: LiveActivityEnvironment,
): LiveActivityLayout {
  'widget';
  const lavender = '#B5A8FF';
  const muted = '#A1A1AA';
  const bright = environment.colorScheme === 'light' ? '#111114' : '#FFFFFF';
  const edge = props.rtl ? 'trailing' : 'leading';
  // A range must not run backwards: SwiftUI stops the extension on one that does.
  const start = new Date(Math.min(props.from, props.leaveAt));
  const end = new Date(props.leaveAt);
  const range = { lower: start, upper: end };

  const countdown = props.late ? (
    <Text modifiers={[font({ size: 40, weight: 'bold', design: 'rounded' }), foregroundStyle(lavender)]}>
      {props.goNow}
    </Text>
  ) : (
    <Text
      timerInterval={range}
      countsDown
      modifiers={[
        font({ size: 44, weight: 'bold', design: 'rounded' }),
        monospacedDigit(),
        foregroundStyle(bright),
        multilineTextAlignment(edge),
      ]}
    />
  );
  const clock = <Image systemName="clock" size={30} color={lavender} />;
  const topRow = props.rtl ? (
    <HStack>
      <Text modifiers={[font({ size: 13 }), foregroundStyle(muted)]}>{props.corner}</Text>
      <Spacer />
      <Text modifiers={[font({ size: 13, weight: 'semibold' }), foregroundStyle(muted)]}>{props.brand}</Text>
    </HStack>
  ) : (
    <HStack>
      <Text modifiers={[font({ size: 13, weight: 'semibold' }), foregroundStyle(muted)]}>{props.brand}</Text>
      <Spacer />
      <Text modifiers={[font({ size: 13 }), foregroundStyle(muted)]}>{props.corner}</Text>
    </HStack>
  );
  const timeRow = props.rtl ? (
    <HStack alignment="center">
      {clock}
      <Spacer />
      {countdown}
    </HStack>
  ) : (
    <HStack alignment="center">
      {countdown}
      <Spacer />
      {clock}
    </HStack>
  );
  const lines = [props.headline, props.detail];

  return {
    banner: (
      <VStack
        alignment={edge}
        spacing={6}
        modifiers={[padding({ all: 16 }), activityBackgroundTint('#17171C')]}
      >
        {topRow}
        {lines.map((line, i) => (
          <Text
            key={i}
            modifiers={[
              font({ size: i === 0 ? 17 : 14, weight: i === 0 ? 'semibold' : 'regular' }),
              foregroundStyle(i === 0 ? bright : muted),
              multilineTextAlignment(edge),
              frame({ maxWidth: 10000, alignment: edge }),
            ]}
          >
            {line}
          </Text>
        ))}
        {timeRow}
        <Text
          modifiers={[
            font({ size: 13 }),
            foregroundStyle(muted),
            frame({ maxWidth: 10000, alignment: edge }),
          ]}
        >
          {props.caption}
        </Text>
        {props.late ? null : (
          <ProgressView timerInterval={range} countsDown={false} modifiers={[tint(lavender)]} />
        )}
      </VStack>
    ),
    compactLeading: <Image systemName="figure.walk" color={lavender} />,
    compactTrailing: props.late ? (
      <Text modifiers={[foregroundStyle(lavender)]}>{props.goNow}</Text>
    ) : (
      <Text timerInterval={range} countsDown modifiers={[monospacedDigit(), frame({ maxWidth: 56 })]} />
    ),
    minimal: <Image systemName="figure.walk" color={lavender} />,
    expandedLeading: <Image systemName="clock" size={22} color={lavender} />,
    expandedTrailing: countdown,
    expandedCenter: (
      <Text modifiers={[font({ size: 15, weight: 'semibold' }), multilineTextAlignment(edge)]}>{props.headline}</Text>
    ),
    expandedBottom: (
      <VStack alignment={edge} spacing={4}>
        <Text modifiers={[font({ size: 13 }), foregroundStyle(muted)]}>{props.detail}</Text>
        {props.late ? null : (
          <ProgressView timerInterval={range} countsDown={false} modifiers={[tint(lavender)]} />
        )}
      </VStack>
    ),
  };
}
