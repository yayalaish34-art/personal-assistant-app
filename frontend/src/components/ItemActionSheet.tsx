import { useEffect, useRef, useState } from 'react';
import { Animated, Easing, Modal, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { LinearGradient } from 'expo-linear-gradient';
import { CalendarDays, ChevronLeft, ChevronRight, ListTodo, Pencil, Repeat, Trash2 } from 'lucide-react-native';

import { LitDisc } from './ui';
import { Pressable, useReducedMotion } from './motion';
import type { SeriesScope } from '../lib/series';
import { alignStart, isRTL, t } from '../lib/i18n';
import { colors, font, NIGHT, spacing, themed } from '../theme';

// What a long press on an event or a task opens: the item (its title and when),
// and what can be done with it — edit, delete, or back out. It stands where a
// plain Alert used to, and says the same thing with more care.
//
// A repeating event is asked which of its occurrences a delete means, right in
// the sheet: only this one, this and the ones after, or the whole series.
// Editing a series needs no question here — the form asks when it saves.
//
// Direction is laid out by hand, as in DateTimeField's sheet: the Modal is a
// window of its own that doesn't reliably inherit the page's direction.

export type ActionSheetItem = {
  title: string;
  kind: 'event' | 'task';
  /** Its day and time, already worded: "Tue, Dec 1 · 10:00–11:30". */
  when?: string;
  /** One occurrence of a repeating event. */
  repeats?: boolean;
};

export function ItemActionSheet({
  item,
  onClose,
  onEdit,
  onDelete,
}: {
  /** The item to act on; null closes the sheet. */
  item: ActionSheetItem | null;
  onClose: () => void;
  onEdit: () => void;
  /** The sheet has closed itself by now; `scope` is 'one' for anything that isn't a series. */
  onDelete: (scope: SeriesScope) => void;
}) {
  const reduce = useReducedMotion();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const open = item !== null;
  // The last item stays on screen while the sheet slides away.
  const shown = useRef<ActionSheetItem | null>(item);
  if (item) shown.current = item;
  const [mounted, setMounted] = useState(open);
  const [step, setStep] = useState<'main' | 'scope'>('main');
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (open) {
      setMounted(true);
      setStep('main');
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      const anim = Animated.timing(progress, {
        toValue: 1,
        duration: reduce ? 0 : 260,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      });
      anim.start();
      return () => anim.stop();
    }
    const anim = Animated.timing(progress, {
      toValue: 0,
      duration: reduce ? 0 : 180,
      easing: Easing.in(Easing.cubic),
      useNativeDriver: true,
    });
    anim.start(({ finished }) => {
      if (finished) setMounted(false);
    });
    return () => anim.stop();
  }, [open, reduce, progress]);

  const current = shown.current;
  if (!mounted || !current) return null;

  const rtl = isRTL();
  const row = { flexDirection: rtl ? 'row-reverse' : 'row' } as const;
  const align = { textAlign: alignStart() } as const;
  const Glyph = current.kind === 'task' ? ListTodo : CalendarDays;
  const disc = current.kind === 'task' ? NIGHT.discs.tasks : NIGHT.discs.meetings;
  const BackGlyph = rtl ? ChevronRight : ChevronLeft;

  const close = () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    onClose();
  };
  const del = (scope: SeriesScope) => {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    onClose();
    onDelete(scope);
  };
  const askDelete = () => {
    if (current.repeats && current.kind === 'event') {
      Haptics.selectionAsync();
      setStep('scope');
    } else {
      del('one');
    }
  };

  return (
    <Modal
      visible
      transparent
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
    >
      <View style={styles.modalRoot}>
        <Animated.View style={[StyleSheet.absoluteFill, { opacity: progress }]}>
          <Pressable
            style={styles.backdrop}
            onPress={onClose}
            pressScale={1}
            accessibilityRole="button"
            accessibilityLabel={t('common.cancel')}
          />
        </Animated.View>
        <Animated.View
          style={[
            styles.sheet,
            { paddingBottom: Math.max(insets.bottom, spacing.md) + spacing.sm },
            {
              transform: [
                {
                  translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [height, 0] }),
                },
              ],
            },
          ]}
        >
          <View style={styles.grip} />

          {/* What it is: the kind's disc, the title, and when. */}
          <View style={[styles.head, row]}>
            <LitDisc colors={disc} size={46}>
              <Glyph color={NIGHT.glyph} size={22} strokeWidth={2.2} />
            </LitDisc>
            <View style={styles.headText}>
              <Text style={[styles.title, align]} numberOfLines={2} accessibilityRole="header">
                {current.title}
              </Text>
              {current.when ? (
                <Text style={[styles.when, align]} numberOfLines={2}>
                  {current.when}
                </Text>
              ) : null}
              {current.repeats ? (
                <View style={[styles.repeatRow, row]}>
                  <Repeat color={colors.textMuted} size={13} strokeWidth={2.2} />
                  <Text style={[styles.repeatText, align]}>{t('itemSheet.repeats')}</Text>
                </View>
              ) : null}
            </View>
          </View>

          {step === 'main' ? (
            <View style={styles.actions}>
              <Pressable
                onPress={() => {
                  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  onClose();
                  onEdit();
                }}
                style={({ pressed }) => [styles.button, pressed && styles.pressedDim]}
                accessibilityRole="button"
              >
                <LinearGradient
                  colors={NIGHT.blue}
                  start={{ x: 0, y: 0 }}
                  end={{ x: 0, y: 1 }}
                  style={[StyleSheet.absoluteFill, styles.fill]}
                />
                <View style={[styles.buttonInner, row]} pointerEvents="none">
                  <Pencil color={colors.primaryText} size={18} strokeWidth={2.2} />
                  <Text style={[styles.buttonText, { color: colors.primaryText }]}>
                    {t('itemSheet.edit')}
                  </Text>
                </View>
              </Pressable>

              <Pressable
                onPress={askDelete}
                style={({ pressed }) => [styles.button, styles.danger, pressed && styles.pressedDim]}
                accessibilityRole="button"
              >
                <View style={[styles.buttonInner, row]} pointerEvents="none">
                  <Trash2 color={colors.danger} size={18} strokeWidth={2.2} />
                  <Text style={[styles.buttonText, { color: colors.danger }]}>
                    {t('common.delete')}
                  </Text>
                </View>
              </Pressable>

              <Pressable
                onPress={close}
                style={({ pressed }) => [styles.button, styles.plain, pressed && styles.pressedDim]}
                accessibilityRole="button"
              >
                <Text style={[styles.buttonText, { color: colors.text }]}>{t('common.cancel')}</Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.actions}>
              <Text style={[styles.scopeTitle, align]}>{t('series.scopeDeleteBody')}</Text>
              {(
                [
                  ['one', t('series.onlyThis')],
                  ['following', t('series.thisAndFollowing')],
                  ['all', t('series.allInSeries')],
                ] as const
              ).map(([scope, label]) => (
                <Pressable
                  key={scope}
                  onPress={() => del(scope)}
                  style={({ pressed }) => [styles.button, styles.danger, pressed && styles.pressedDim]}
                  accessibilityRole="button"
                >
                  <View style={[styles.buttonInner, row]} pointerEvents="none">
                    <Trash2 color={colors.danger} size={18} strokeWidth={2.2} />
                    <Text style={[styles.buttonText, { color: colors.danger }]}>{label}</Text>
                  </View>
                </Pressable>
              ))}
              <Pressable
                onPress={() => {
                  Haptics.selectionAsync();
                  setStep('main');
                }}
                style={({ pressed }) => [styles.button, styles.plain, pressed && styles.pressedDim]}
                accessibilityRole="button"
              >
                <View style={[styles.buttonInner, row]} pointerEvents="none">
                  <BackGlyph color={colors.text} size={18} strokeWidth={2.2} />
                  <Text style={[styles.buttonText, { color: colors.text }]}>{t('itemSheet.back')}</Text>
                </View>
              </Pressable>
            </View>
          )}
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = themed(() =>
  StyleSheet.create({
    pressedDim: { opacity: 0.72 },
    modalRoot: { flex: 1, justifyContent: 'flex-end', direction: 'ltr' },
    backdrop: { flex: 1, backgroundColor: NIGHT.backdrop },
    sheet: {
      backgroundColor: colors.surface,
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: NIGHT.line,
      paddingHorizontal: spacing.md + 2,
      paddingTop: 10,
    },
    grip: {
      alignSelf: 'center',
      width: 40,
      height: 4,
      borderRadius: 2,
      backgroundColor: NIGHT.grip,
      marginBottom: spacing.md,
    },

    head: { alignItems: 'center', gap: 14, marginBottom: spacing.md + 2 },
    headText: { flex: 1, minWidth: 0, gap: 3 },
    title: { fontSize: 20, lineHeight: 25, ...font(700), color: colors.text, letterSpacing: -0.4 },
    when: { fontSize: 14.5, ...font(500), color: colors.textMuted },
    repeatRow: { alignItems: 'center', gap: 6, marginTop: 1 },
    repeatText: { fontSize: 13, ...font(500), color: colors.textMuted },

    actions: { gap: spacing.sm + 2 },
    scopeTitle: { fontSize: 15, ...font(600), color: colors.text, marginBottom: 2 },
    button: {
      minHeight: 52,
      borderRadius: 26,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: spacing.md,
    },
    fill: { borderRadius: 26 },
    buttonInner: { alignItems: 'center', justifyContent: 'center', gap: 9 },
    buttonText: { fontSize: 16, ...font(700) },
    /** Delete: the red, as an edge and a wash, never a solid slab. */
    danger: {
      backgroundColor: `${colors.danger}1F`,
      borderWidth: 1,
      borderColor: `${colors.danger}66`,
    },
    plain: {
      backgroundColor: NIGHT.cardAlt,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: NIGHT.line,
    },
  }),
);
