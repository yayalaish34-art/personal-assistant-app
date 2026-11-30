import { StyleSheet, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { LinearGradient } from 'expo-linear-gradient';
import { Check } from 'lucide-react-native';

import { Pressable, PopIn } from './motion';
import { NIGHT, themed } from '../theme';
import { t } from '../lib/i18n';

/**
 * The round tick on a task: an open ring, or the lit disc with a check once it
 * is done. The same mark the debts list uses. Pressing it is the person's own
 * action on their own data, so it just flips the task (the caller does that);
 * the card or row around it keeps opening the form.
 */
export function TaskTick({
  done,
  onToggle,
  size = 24,
}: {
  done: boolean;
  onToggle: () => void;
  size?: number;
}) {
  const round = { width: size, height: size, borderRadius: size / 2 };
  return (
    <Pressable
      onPress={() => {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        onToggle();
      }}
      hitSlop={12}
      accessibilityRole="button"
      accessibilityState={{ checked: done }}
      accessibilityLabel={t(done ? 'task.markUndone' : 'task.markDone')}
    >
      {done ? (
        <PopIn>
          <LinearGradient
            colors={NIGHT.discs.tasks}
            start={{ x: 0.15, y: 0.1 }}
            end={{ x: 0.85, y: 0.95 }}
            style={[styles.tick, round]}
          >
            <Check color={NIGHT.glyph} size={Math.round(size * 0.58)} strokeWidth={3} />
          </LinearGradient>
        </PopIn>
      ) : (
        <View style={[styles.tick, styles.open, round]} />
      )}
    </Pressable>
  );
}

const styles = themed(() =>
  StyleSheet.create({
    tick: { alignItems: 'center', justifyContent: 'center' },
    open: { borderWidth: 2, borderColor: NIGHT.tickRing },
  }),
);
