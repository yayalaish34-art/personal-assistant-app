import { View, Text, StyleSheet } from 'react-native';

import { PRIORITY_COLORS, font, type Priority } from '../theme';
import { t } from '../lib/i18n';

const LABEL: Record<Priority, string> = {
  Low: 'form.priority.low',
  Medium: 'form.priority.medium',
  High: 'form.priority.high',
};

/**
 * Priority on a task row: a small coloured dot, with its word when there is
 * room. The colours are the form's own priority chips, so a task reads the
 * same in the list as where it was set. `PRIORITY_COLORS` is a live token that
 * changes with the scheme, so it is read at render, never held.
 */
export function PriorityDot({ priority, label = false }: { priority?: Priority | null; label?: boolean }) {
  if (!priority) return null;
  const color = PRIORITY_COLORS[priority].color;
  const word = t(LABEL[priority]);
  return (
    <View
      style={styles.wrap}
      accessible
      accessibilityLabel={`${t('form.priority')}: ${word}`}
    >
      <View style={[styles.dot, { backgroundColor: color }]} />
      {label ? <Text style={[styles.text, { color }]}>{word}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  dot: { width: 9, height: 9, borderRadius: 5 },
  text: { fontSize: 12, ...font(600) },
});
