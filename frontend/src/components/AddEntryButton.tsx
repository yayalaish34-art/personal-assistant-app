import { useState } from 'react';
import { Modal, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import * as Haptics from 'expo-haptics';
import { LinearGradient } from 'expo-linear-gradient';
import { CalendarDays, ListTodo, Plus, X } from 'lucide-react-native';

import { LitDisc } from './ui';
import { Pressable } from './motion';
import type { RootStackParamList } from '../navigation';
import { colors, font, NIGHT, spacing, themed } from '../theme';
import { alignStart, isRTL, t } from '../lib/i18n';

type Nav = NativeStackNavigationProp<RootStackParamList>;

/**
 * The "+" that makes a new event or task by hand. A lit blue disc; pressing it
 * opens a small sheet asking which, then the entry form in create mode.
 * `day` (local YYYY-MM-DD) is the day the new entry starts on — the calendar's
 * chosen day; Home leaves it out and gets today.
 */
export function AddEntryButton({
  day,
  size = 40,
  style,
}: {
  day?: string;
  size?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const navigation = useNavigation<Nav>();
  const [open, setOpen] = useState(false);

  const pick = (kind: 'event' | 'task') => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setOpen(false);
    navigation.navigate('EntryForm', { kind, ...(day ? { date: day } : {}) });
  };

  const start = { textAlign: alignStart() } as const;
  const options = [
    {
      kind: 'event' as const,
      Glyph: CalendarDays,
      disc: NIGHT.discs.meetings,
      label: t('add.event'),
      hint: t('add.eventHint'),
    },
    {
      kind: 'task' as const,
      Glyph: ListTodo,
      disc: NIGHT.discs.tasks,
      label: t('add.task'),
      hint: t('add.taskHint'),
    },
  ];

  return (
    <>
      <Pressable
        onPress={() => {
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          setOpen(true);
        }}
        style={[styles.button, { width: size, height: size, borderRadius: size / 2 }, style]}
        accessibilityRole="button"
        accessibilityLabel={t('add.button')}
      >
        <LinearGradient
          colors={NIGHT.blue}
          start={{ x: 0, y: 0 }}
          end={{ x: 0, y: 1 }}
          style={[StyleSheet.absoluteFill, { borderRadius: size / 2 }]}
        />
        <View pointerEvents="none">
          <Plus color={colors.primaryText} size={Math.round(size * 0.52)} strokeWidth={2.6} />
        </View>
      </Pressable>

      <Modal visible={open} transparent animationType="slide" onRequestClose={() => setOpen(false)}>
        <Pressable
          style={styles.backdrop}
          onPress={() => setOpen(false)}
          accessibilityRole="button"
          accessibilityLabel={t('common.cancel')}
        />
        <View style={[styles.sheet, { direction: isRTL() ? 'rtl' : 'ltr' }]}>
          <View style={styles.grip} />
          <View style={styles.head}>
            <Text style={[styles.title, start]}>{t('add.title')}</Text>
            <Pressable
              onPress={() => setOpen(false)}
              style={styles.close}
              accessibilityRole="button"
              accessibilityLabel={t('common.cancel')}
            >
              <X color={colors.text} size={18} strokeWidth={2.4} />
            </Pressable>
          </View>
          {options.map(({ kind, Glyph, disc, label, hint }) => (
            <Pressable
              key={kind}
              onPress={() => pick(kind)}
              style={styles.option}
              accessibilityRole="button"
              accessibilityLabel={`${label}. ${hint}`}
            >
              <LitDisc colors={disc} size={44}>
                <Glyph color={NIGHT.glyph} size={21} strokeWidth={2.2} />
              </LitDisc>
              <View style={styles.optionText}>
                <Text style={[styles.optionLabel, start]}>{label}</Text>
                <Text style={[styles.optionHint, start]}>{hint}</Text>
              </View>
            </Pressable>
          ))}
        </View>
      </Modal>
    </>
  );
}

const styles = themed(() =>
  StyleSheet.create({
    button: { alignItems: 'center', justifyContent: 'center' },
    backdrop: { flex: 1, backgroundColor: NIGHT.backdrop },
    sheet: {
      backgroundColor: colors.surface,
      borderTopStartRadius: 28,
      borderTopEndRadius: 28,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: NIGHT.line,
      paddingHorizontal: spacing.md + 2,
      paddingTop: 10,
      paddingBottom: spacing.xl + spacing.md,
      gap: spacing.sm + 2,
    },
    grip: {
      alignSelf: 'center',
      width: 40,
      height: 4,
      borderRadius: 2,
      backgroundColor: NIGHT.grip,
      marginBottom: spacing.sm,
    },
    head: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 4 },
    title: { flex: 1, fontSize: 20, ...font(700), color: colors.text, letterSpacing: -0.4 },
    close: {
      width: 34,
      height: 34,
      borderRadius: 17,
      backgroundColor: colors.surfaceAlt,
      alignItems: 'center',
      justifyContent: 'center',
    },
    option: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 14,
      padding: 12,
      borderRadius: 18,
      backgroundColor: NIGHT.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: NIGHT.line,
    },
    optionText: { flex: 1, gap: 2 },
    optionLabel: { fontSize: 17, ...font(700), color: colors.text },
    optionHint: { fontSize: 13.5, ...font(500), color: colors.textMuted },
  }),
);
