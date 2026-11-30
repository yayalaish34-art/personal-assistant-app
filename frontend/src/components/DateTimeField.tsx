import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  Keyboard,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { LinearGradient } from 'expo-linear-gradient';
import {
  Calendar as CalendarIcon,
  ChevronLeft,
  ChevronRight,
  Clock,
} from 'lucide-react-native';

import { Pressable, useReducedMotion } from './motion';
import { alignStart, isRTL, locale, ltr, t } from '../lib/i18n';
import { to12h } from '../lib/tasks';
import {
  commitInput,
  dateInputText,
  dateOrderFor,
  timeInputText,
} from '../lib/dateTimeInput';
import {
  addDays,
  formatDateLabel,
  formatMonthTitle,
  hourOptions,
  minuteOptions,
  monthCells,
  parseDateStr,
  parseTimeStr,
  shiftMonth,
  timeStr,
  todayStr,
  weekdayHeads,
} from '../lib/datePicker';
import { colors, font, NIGHT, radius, spacing, themed } from '../theme';

// A date or a time, picked or typed.
//
// The field is an input that looks like the form's other fields: tap the text
// and type — "14:30", "1430", "5.12", "05/12/2026" — or tap the icon at its
// start, which opens a sheet from the foot of the screen with a month calendar
// or two columns of hours and minutes.
//
// What is typed is read by lib/dateTimeInput. A value it understands goes to
// the form at once, as it is typed, so a Save tapped with the keys still up
// (the form's taps don't take focus away) saves what is on screen; text it
// can't read gets an inline error once the field is left, and is reported to
// the form through `onValidity` so Save can refuse rather than quietly keep
// the old value.
//
// Pure JS on purpose: a native date picker would need a new build of the app,
// and the installed dev build has to keep working as it is.
//
// The value is the form's own string — 'YYYY-MM-DD' or 'HH:MM', '' for none —
// so the form's state and save() don't change at all.
//
// Direction is laid out by hand. The sheet is a `Modal`, which on a phone is a
// window of its own that doesn't reliably inherit the page's `direction`, and
// `textAlign` means a different edge under a right-to-left layout on each
// platform. So the component pins itself to left-to-right and mirrors its rows
// and its text itself when the language reads right to left — the same result
// everywhere, whatever the page around it does.

/** Height of one row in the hour and minute columns. */
const TIME_ROW = 48;
/** Rows of the columns in view at once; odd, so the chosen one can sit in the middle. */
const TIME_ROWS_SHOWN = 5;

type Props = {
  mode: 'date' | 'time';
  /** 'YYYY-MM-DD' for a date, 'HH:MM' for a time, '' when there is none. */
  value: string;
  onChange: (next: string) => void;
  /** Shown, muted, while there is no value. */
  placeholder: string;
  /** The sheet's heading and the field's spoken name: "Due date", "End time". */
  label: string;
  /** Whether "Clear" is on offer — an undated task can lose its date; an event can't. */
  clearable?: boolean;
  /** Where the sheet starts when there is no value yet: a day, or a time. */
  fallback?: string;
  /** Edged in the delete red, for a field the form is warning about. */
  invalid?: boolean;
  /** The text field gained focus: the form scrolls it clear of the keyboard. */
  onFocus?: () => void;
  /** Whether the text typed in is something that can't be read as a date or time. */
  onValidity?: (bad: boolean) => void;
};

export function DateTimeField({
  mode,
  value,
  onChange,
  placeholder,
  label,
  clearable = false,
  fallback,
  invalid = false,
  onFocus,
  onValidity,
}: Props) {
  const [open, setOpen] = useState(false);
  /** The text being typed; null when the field is at rest and shows the value. */
  const [draft, setDraft] = useState<string | null>(null);
  /** The text was left unreadable: say so under the field. */
  const [bad, setBad] = useState(false);
  const focused = useRef(false);
  const inputRef = useRef<TextInput>(null);
  const reported = useRef(false);
  const rtl = isRTL();
  const order = dateOrderFor(locale());
  const Icon = mode === 'date' ? CalendarIcon : Clock;
  const shown = value
    ? mode === 'date'
      ? formatDateLabel(value, locale())
      : ltr(to12h(value))
    : '';

  const report = (next: boolean) => {
    if (reported.current === next) return;
    reported.current = next;
    onValidity?.(next);
  };
  // A field that goes away can't be holding Save back.
  useEffect(() => () => {
    if (reported.current) onValidity?.(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The value changed from outside — the picker, or the form loading a row —
  // and the field isn't being typed in: it goes back to showing the value.
  useEffect(() => {
    if (focused.current) return;
    setDraft(null);
    setBad(false);
    report(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const editText = value
    ? mode === 'date'
      ? dateInputText(value, order)
      : timeInputText(value)
    : '';

  /** Reads the text. A good value goes to the form now; returns what it was. */
  const read = (text: string) => {
    const r = commitInput(mode, text, { order });
    if (r.kind === 'ok' && r.value !== value) onChange(r.value);
    if (r.kind === 'empty' && clearable && value) onChange('');
    report(r.kind === 'invalid');
    return r;
  };

  const finish = () => {
    focused.current = false;
    if (draft === null) return;
    const r = read(draft);
    if (r.kind === 'invalid') {
      setBad(true);
      return;
    }
    // Empty on a field that can't be empty goes back to what it was.
    setBad(false);
    setDraft(null);
  };

  const hasError = invalid || bad;

  return (
    <View>
      <View
        style={[
          styles.field,
          { flexDirection: rtl ? 'row-reverse' : 'row' },
          hasError && styles.fieldInvalid,
        ]}
      >
        <Pressable
          onPress={() => {
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            inputRef.current?.blur();
            Keyboard.dismiss();
            setOpen(true);
          }}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          style={({ pressed }) => [styles.iconBtn, pressed && styles.pressedDim]}
          accessibilityRole="button"
          accessibilityLabel={`${label}: ${t('input.openPicker')}`}
        >
          <Icon color={colors.textMuted} size={17} />
        </Pressable>
        <TextInput
          ref={inputRef}
          value={draft ?? shown}
          onChangeText={(text) => {
            setDraft(text);
            setBad(false);
            read(text);
          }}
          onFocus={() => {
            focused.current = true;
            setDraft(editText);
            setBad(false);
            onFocus?.();
          }}
          onBlur={finish}
          onSubmitEditing={() => inputRef.current?.blur()}
          selectTextOnFocus
          placeholder={placeholder}
          placeholderTextColor={colors.textMuted}
          selectionColor={NIGHT.blue[0]}
          keyboardType={Platform.OS === 'ios' ? 'numbers-and-punctuation' : 'numeric'}
          returnKeyType="done"
          autoCorrect={false}
          autoCapitalize="none"
          style={[styles.fieldText, { textAlign: alignStart() }, !shown && !draft && styles.fieldPlaceholder]}
          accessibilityLabel={`${label}: ${shown || placeholder}`}
        />
      </View>
      {bad ? (
        <Text style={[styles.inputError, { textAlign: alignStart() }]} accessibilityLiveRegion="polite">
          {t(mode === 'date' ? 'input.badDate' : 'input.badTime')}
        </Text>
      ) : null}
      <PickerSheet
        open={open}
        mode={mode}
        value={value}
        label={label}
        clearable={clearable}
        fallback={fallback}
        onClose={() => setOpen(false)}
        onPick={(next) => {
          setOpen(false);
          if (next !== value) onChange(next);
          // Picked after typing something unreadable: the pick wins.
          setDraft(null);
          setBad(false);
          report(false);
        }}
      />
    </View>
  );
}

/**
 * The sheet itself. Mounted only while it is open or on its way out, so a form
 * with five of these doesn't carry five calendars around.
 *
 * The Modal's own slide moves the dimmed backdrop up with the sheet, which
 * reads as the whole screen lurching; here the backdrop fades in place and
 * only the sheet rises.
 */
function PickerSheet({
  open,
  mode,
  value,
  label,
  clearable,
  fallback,
  onClose,
  onPick,
}: {
  open: boolean;
  mode: 'date' | 'time';
  value: string;
  label: string;
  clearable: boolean;
  fallback?: string;
  onClose: () => void;
  onPick: (next: string) => void;
}) {
  const reduce = useReducedMotion();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [mounted, setMounted] = useState(open);
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (open) {
      setMounted(true);
      const anim = Animated.timing(progress, {
        toValue: 1,
        duration: reduce ? 0 : 280,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      });
      anim.start();
      return () => anim.stop();
    }
    const anim = Animated.timing(progress, {
      toValue: 0,
      duration: reduce ? 0 : 200,
      easing: Easing.in(Easing.cubic),
      useNativeDriver: true,
    });
    anim.start(({ finished }) => {
      if (finished) setMounted(false);
    });
    return () => anim.stop();
  }, [open, reduce, progress]);

  if (!mounted) return null;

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
                  translateY: progress.interpolate({
                    inputRange: [0, 1],
                    outputRange: [height, 0],
                  }),
                },
              ],
            },
          ]}
        >
          <View style={styles.grip} />
          <Text style={[styles.sheetTitle, { textAlign: alignStart() }]} accessibilityRole="header">
            {label}
          </Text>
          {mode === 'date' ? (
            <DateBody
              value={value}
              clearable={clearable}
              fallback={fallback}
              onCancel={onClose}
              onPick={onPick}
            />
          ) : (
            <TimeBody
              value={value}
              clearable={clearable}
              fallback={fallback}
              onCancel={onClose}
              onPick={onPick}
            />
          )}
        </Animated.View>
      </View>
    </Modal>
  );
}

// ── Date ────────────────────────────────────────────────────────────────────

function DateBody({
  value,
  clearable,
  fallback,
  onCancel,
  onPick,
}: {
  value: string;
  clearable: boolean;
  fallback?: string;
  onCancel: () => void;
  onPick: (next: string) => void;
}) {
  const rtl = isRTL();
  const tag = locale();
  const today = todayStr();
  // The sheet opens on the chosen day, or on the fallback (a due date opens on
  // the start date's month), or on today.
  const initial = parseDateStr(value) ? value : fallback && parseDateStr(fallback) ? fallback : today;
  const [draft, setDraft] = useState(initial);
  const start = parseDateStr(initial)!;
  const [view, setView] = useState({ y: start.y, m: start.m - 1 });

  const cells = useMemo(() => monthCells(view.y, view.m), [view]);
  const weeks: (string | null)[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  const heads = useMemo(() => weekdayHeads(tag), [tag]);

  // In Hebrew the week runs from the right, so Sunday is the rightmost column
  // and the way back in time is the arrow on the right, pointing right.
  const row = { flexDirection: rtl ? 'row-reverse' : 'row' } as const;
  const BackGlyph = rtl ? ChevronRight : ChevronLeft;
  const OnGlyph = rtl ? ChevronLeft : ChevronRight;

  const go = (delta: number) => {
    Haptics.selectionAsync();
    setView((v) => shiftMonth(v.y, v.m, delta));
  };
  // A quick chip is the whole choice, so it applies straight away rather than
  // asking for Confirm as well.
  const quick = (next: string) => {
    Haptics.selectionAsync();
    onPick(next);
  };

  return (
    <View>
      <View style={[styles.monthRow, row]}>
        <Pressable
          onPress={() => go(-1)}
          style={({ pressed }) => [styles.navBtn, pressed && styles.pressedDim]}
          accessibilityRole="button"
          accessibilityLabel={t('picker.prevMonth')}
        >
          <BackGlyph color={colors.text} size={22} />
        </Pressable>
        <Text style={styles.monthTitle} accessibilityLiveRegion="polite">
          {formatMonthTitle(view.y, view.m, tag)}
        </Text>
        <Pressable
          onPress={() => go(1)}
          style={({ pressed }) => [styles.navBtn, pressed && styles.pressedDim]}
          accessibilityRole="button"
          accessibilityLabel={t('picker.nextMonth')}
        >
          <OnGlyph color={colors.text} size={22} />
        </Pressable>
      </View>

      <View style={[styles.week, row]}>
        {heads.map((h, i) => (
          <Text key={i} style={styles.weekHead}>
            {h}
          </Text>
        ))}
      </View>
      {weeks.map((week, wi) => (
        <View key={wi} style={[styles.week, row]}>
          {week.map((day, di) => {
            if (!day) return <View key={di} style={styles.dayCell} />;
            const selected = day === draft;
            const isToday = day === today;
            return (
              <Pressable
                key={di}
                onPress={() => {
                  Haptics.selectionAsync();
                  setDraft(day);
                }}
                pressScale={0.9}
                style={styles.dayCell}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                accessibilityLabel={formatDateLabel(day, tag)}
              >
                <View
                  style={[
                    styles.dayDisc,
                    isToday && !selected && styles.dayToday,
                    selected && styles.daySelected,
                  ]}
                >
                  <Text
                    style={[
                      styles.dayText,
                      isToday && styles.dayTextToday,
                      selected && styles.dayTextSelected,
                    ]}
                  >
                    {Number(day.slice(8))}
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </View>
      ))}

      <View style={[styles.chips, row]}>
        <Chip label={t('picker.today')} onPress={() => quick(today)} />
        <Chip label={t('picker.tomorrow')} onPress={() => quick(addDays(today, 1))} />
        {clearable && value ? (
          <Chip label={t('picker.clear')} onPress={() => quick('')} danger />
        ) : null}
      </View>

      <Footer onCancel={onCancel} onConfirm={() => onPick(draft)} />
    </View>
  );
}

// ── Time ────────────────────────────────────────────────────────────────────

function TimeBody({
  value,
  clearable,
  fallback,
  onCancel,
  onPick,
}: {
  value: string;
  clearable: boolean;
  fallback?: string;
  onCancel: () => void;
  onPick: (next: string) => void;
}) {
  const rtl = isRTL();
  const existing = parseTimeStr(value);
  const start = existing ?? parseTimeStr(fallback ?? '') ?? { h: 9, m: 0 };
  const [h, setH] = useState(start.h);
  const [m, setM] = useState(start.m);
  const hours = hourOptions();
  // A saved minute off the five-minute steps stays in the column, so opening
  // the sheet and confirming never moves a 09:07 to 09:05.
  const minutes = useMemo(() => minuteOptions(start.m), [start.m]);
  const row = { flexDirection: rtl ? 'row-reverse' : 'row' } as const;

  return (
    <View>
      {/* The time reads left to right in every language — hours, then minutes —
          so the columns keep that order in Hebrew too, like the clock above them. */}
      <Text style={styles.timePreview}>{ltr(timeStr(h, m))}</Text>
      <View style={styles.timeCols}>
        <TimeColumn
          label={t('picker.hour')}
          options={hours}
          value={h}
          onChange={setH}
        />
        <Text style={styles.timeColon}>:</Text>
        <TimeColumn
          label={t('picker.minute')}
          options={minutes}
          value={m}
          onChange={setM}
        />
      </View>
      {clearable && value ? (
        <View style={[styles.chips, row]}>
          <Chip label={t('picker.clear')} onPress={() => onPick('')} danger />
        </View>
      ) : null}
      <Footer onCancel={onCancel} onConfirm={() => onPick(timeStr(h, m))} />
    </View>
  );
}

/**
 * One scrolling column of numbers. Opens with the chosen one in the middle;
 * a tap chooses. Plain taps rather than snapping to a centre line, so it works
 * the same with a screen reader and on the web.
 */
function TimeColumn({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: number[];
  value: number;
  onChange: (n: number) => void;
}) {
  const ref = useRef<ScrollView>(null);
  const centre = () => {
    const i = Math.max(options.indexOf(value), 0);
    const y = Math.max(0, (i - Math.floor(TIME_ROWS_SHOWN / 2)) * TIME_ROW);
    ref.current?.scrollTo({ y, animated: false });
  };

  return (
    <View style={styles.timeCol}>
      <Text style={styles.timeColLabel}>{label}</Text>
      <ScrollView
        ref={ref}
        style={styles.timeScroll}
        showsVerticalScrollIndicator={false}
        // Once laid out, not on every change: moving the column under a finger
        // that just tapped would put a different number under it.
        onLayout={centre}
        nestedScrollEnabled
      >
        {options.map((n) => {
          const on = n === value;
          return (
            <Pressable
              key={n}
              onPress={() => {
                Haptics.selectionAsync();
                onChange(n);
              }}
              pressScale={0.96}
              style={[styles.timeItem, on && styles.timeItemOn]}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              accessibilityLabel={`${label} ${n}`}
            >
              <Text style={[styles.timeItemText, on && styles.timeItemTextOn]}>
                {String(n).padStart(2, '0')}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

// ── Shared pieces ───────────────────────────────────────────────────────────

function Chip({ label, onPress, danger }: { label: string; onPress: () => void; danger?: boolean }) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.chip, pressed && styles.pressedDim]}
      accessibilityRole="button"
    >
      <Text style={[styles.chipText, danger && { color: colors.danger }]}>{label}</Text>
    </Pressable>
  );
}

/**
 * Cancel and Confirm side by side. Confirm is at the end of the line — the
 * right in English, the left in Hebrew — where the form's own save sits.
 */
function Footer({ onCancel, onConfirm }: { onCancel: () => void; onConfirm: () => void }) {
  const row = { flexDirection: isRTL() ? 'row-reverse' : 'row' } as const;
  return (
    <View style={[styles.footer, row]}>
      <Pressable
        onPress={onCancel}
        style={({ pressed }) => [styles.footerBtn, styles.cancelBtn, pressed && styles.pressedDim]}
        accessibilityRole="button"
      >
        <Text style={styles.cancelText}>{t('common.cancel')}</Text>
      </Pressable>
      <Pressable
        onPress={() => {
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          onConfirm();
        }}
        style={({ pressed }) => [styles.footerBtn, pressed && styles.pressedDim]}
        accessibilityRole="button"
      >
        <LinearGradient
          colors={NIGHT.blue}
          start={{ x: 0, y: 0 }}
          end={{ x: 0, y: 1 }}
          style={[StyleSheet.absoluteFill, styles.confirmFill]}
        />
        <View pointerEvents="none">
          <Text style={styles.confirmText}>{t('picker.confirm')}</Text>
        </View>
      </Pressable>
    </View>
  );
}

const styles = themed(() =>
  StyleSheet.create({
    pressedDim: { opacity: 0.72 },

    // ── The field ──
    /** The form's `Field` look: same ground, edge, corner and height. */
    field: {
      alignItems: 'center',
      gap: 6,
      minHeight: 52,
      backgroundColor: colors.surfaceAlt,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      borderRadius: radius.md,
      paddingHorizontal: 14,
      // Pinned, see the note at the top: the row is mirrored by hand.
      direction: 'ltr',
    },
    fieldInvalid: { borderColor: colors.danger, borderWidth: 1 },
    /** The picker's button: the icon, with a thumb's worth of room around it. */
    iconBtn: { width: 28, height: 40, alignItems: 'center', justifyContent: 'center' },
    fieldText: {
      flex: 1,
      minWidth: 0,
      paddingVertical: 16,
      paddingHorizontal: 0,
      fontSize: 15,
      ...font(500),
      color: colors.text,
    },
    /** What is wrong with the text typed, said under the field. */
    inputError: { ...font(500), fontSize: 13, color: colors.danger, marginTop: 6 },
    fieldPlaceholder: { ...font(400), color: colors.textMuted },

    // ── The sheet ──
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
    sheetTitle: {
      fontSize: 20,
      ...font(700),
      color: colors.text,
      letterSpacing: -0.4,
      marginBottom: spacing.sm,
    },

    // ── Calendar ──
    monthRow: { alignItems: 'center', marginBottom: spacing.sm },
    navBtn: {
      width: 44,
      height: 44,
      borderRadius: 22,
      backgroundColor: NIGHT.cardAlt,
      alignItems: 'center',
      justifyContent: 'center',
    },
    monthTitle: {
      flex: 1,
      textAlign: 'center',
      fontSize: 17,
      ...font(700),
      color: colors.text,
    },
    week: { alignItems: 'center' },
    weekHead: {
      flex: 1,
      textAlign: 'center',
      fontSize: 13,
      ...font(600),
      color: colors.textMuted,
      paddingVertical: 6,
    },
    /** A seventh of the width and 46 tall: a thumb-sized target for every day. */
    dayCell: { flex: 1, height: 46, alignItems: 'center', justifyContent: 'center' },
    dayDisc: {
      width: 40,
      height: 40,
      borderRadius: 20,
      alignItems: 'center',
      justifyContent: 'center',
    },
    /** Today is ringed; the chosen day is filled. Both at once is just filled. */
    dayToday: { borderWidth: 1.5, borderColor: NIGHT.blue[1] },
    daySelected: { backgroundColor: NIGHT.blue[1] },
    dayText: { fontSize: 16, ...font(500), color: colors.text },
    dayTextToday: { ...font(700) },
    dayTextSelected: { ...font(700), color: colors.primaryText },

    // ── Time ──
    timePreview: {
      textAlign: 'center',
      fontSize: 34,
      ...font(700),
      color: colors.text,
      letterSpacing: -0.5,
      marginBottom: spacing.sm,
    },
    timeCols: { flexDirection: 'row', alignItems: 'flex-end', gap: spacing.sm },
    timeCol: { flex: 1 },
    timeColLabel: {
      textAlign: 'center',
      fontSize: 13,
      ...font(600),
      color: colors.textMuted,
      marginBottom: 6,
    },
    timeScroll: {
      height: TIME_ROW * TIME_ROWS_SHOWN,
      borderRadius: radius.sm,
      backgroundColor: NIGHT.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: NIGHT.line,
    },
    timeColon: {
      fontSize: 28,
      ...font(700),
      color: colors.textMuted,
      alignSelf: 'center',
      marginTop: spacing.lg,
    },
    timeItem: {
      height: TIME_ROW,
      alignItems: 'center',
      justifyContent: 'center',
      marginHorizontal: 6,
      borderRadius: 12,
    },
    timeItemOn: { backgroundColor: NIGHT.blue[1] },
    timeItemText: { fontSize: 19, ...font(500), color: colors.text },
    timeItemTextOn: { ...font(700), color: colors.primaryText },

    // ── Chips and footer ──
    chips: { gap: spacing.sm, marginTop: spacing.md, flexWrap: 'wrap' },
    chip: {
      minHeight: 44,
      paddingHorizontal: 18,
      borderRadius: 22,
      backgroundColor: NIGHT.cardAlt,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: NIGHT.line,
      alignItems: 'center',
      justifyContent: 'center',
    },
    chipText: { fontSize: 15, ...font(600), color: colors.text },
    footer: { gap: spacing.sm + 2, marginTop: spacing.lg },
    footerBtn: {
      flex: 1,
      minHeight: 52,
      borderRadius: 26,
      alignItems: 'center',
      justifyContent: 'center',
    },
    cancelBtn: {
      backgroundColor: NIGHT.cardAlt,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: NIGHT.line,
    },
    cancelText: { fontSize: 16, ...font(600), color: colors.text },
    confirmFill: { borderRadius: 26 },
    confirmText: { fontSize: 16, ...font(700), color: colors.primaryText },
  }),
);
