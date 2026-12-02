import { useEffect, useRef, useState } from 'react';
import {
  ScrollView,
  View,
  Text,
  TextInput,
  StyleSheet,
  Alert,
  Animated,
  Easing,
  Keyboard,
  Dimensions,
  Platform,
} from 'react-native';
import {
  Entrance,
  PopIn,
  Pressable,
  useBreathe,
  useReducedMotion,
} from '../components/motion';
import { useNavigation, useRoute, type RouteProp } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import * as Haptics from 'expo-haptics';
import { LinearGradient } from 'expo-linear-gradient';
import { X, Check, CalendarDays, ListTodo, Trash2, Repeat, Bell, BellRing, AlarmClock } from 'lucide-react-native';

import { Screen, Button, Field, LitDisc } from '../components/ui';
import { DateTimeField } from '../components/DateTimeField';
import { api, uuid } from '../lib/api';
import { alarmPermission, alarmsSupported, type AlarmPermission } from '../lib/alarms';
import { ALERT_LEVELS, readAlertLevel, type AlertLevel } from '../lib/alertLevel';
import { storage } from '../lib/storage';
import { describeRecurrence, type SeriesScope } from '../lib/series';
import { askSeriesScope } from '../lib/seriesUi';
import {
  withPriority,
  parsePriority,
  toDateStr,
  toTimeStr,
  toUtcIso,
  nowIso,
  plusHour,
  to12h,
} from '../lib/tasks';
import { findOverlapHits, type OverlapHit } from '../lib/overlap';
import { newEntryDefaults } from '../lib/newEntry';
import { projectContext } from '../lib/projects';
import type { RootStackParamList } from '../navigation';
import {
  colors,
  spacing,
  radius,
  font,
  NIGHT,
  PRIORITY_COLORS,
  type Priority,
  themed,
} from '../theme';
import { t, alignStart, isRTL, ltr, locale } from '../lib/i18n';

// The form behind the + and behind a tapped row: one screen for a task or an
// event, new or being edited. On the dark like Home — glass discs for the
// chrome, the title big under them, fields a step off the page, and the blue
// kept for the two things that save.

type Nav = NativeStackNavigationProp<RootStackParamList, 'EntryForm'>;
type Route = RouteProp<RootStackParamList, 'EntryForm'>;

/** The side padding `Screen` gives every page, which the scroll undoes. */
const SCREEN_PAD = spacing.md + 4;

/**
 * The gap between one piece of the form arriving and the next. Quicker than a
 * page of cards: this is somewhere you came to type, and the last field should
 * be standing before a thumb gets to it.
 */
const STAGGER_MS = 35;
/** Where the nth piece of the form, in reading order, starts arriving. */
const at = (n: number) => n * STAGGER_MS;
/** How far each piece rises. Short, for the same reason. */
const RISE = 14;

/** Room under the last field, for the button's glow. */
const SCROLL_FOOT = spacing.xl + spacing.sm;

/** Room left between the field being typed in and the top of the keyboard. */
const KEYBOARD_GAP = spacing.lg;

/**
 * What the person chose when the time they picked is already taken. `move`
 * saves this event and then opens the one in the way, to be moved.
 */
type OverlapChoice = 'save' | 'move' | 'cancel';

/**
 * "X is already at that time" as a choice the save can await: pick another
 * time (stay in the form), save anyway, or — when exactly one event is in the
 * way — save and go move that one. On the web, Alert has no buttons to press,
 * so the browser's own confirm stands in with just save-anyway or not, rather
 * than leaving the save waiting on a dialog that never shows.
 */
function askOverlapChoice(hits: OverlapHit[], movable: OverlapHit | null): Promise<OverlapChoice> {
  const title = t('form.overlapTitle');
  const titles = hits.map((h) => h.title).join(', ');
  if (Platform.OS === 'web') {
    const confirm = (globalThis as { confirm?: (m: string) => boolean }).confirm;
    const body = t('form.overlapBody', { titles });
    const ok = confirm ? confirm(`${title}\n\n${body}`) : true;
    return Promise.resolve(ok ? 'save' : 'cancel');
  }
  return new Promise((resolve) => {
    Alert.alert(
      title,
      t('form.overlapBodyChoose', { titles }),
      [
        ...(movable
          ? [
              {
                text: t('form.overlapMove', { title: movable.title }),
                onPress: () => resolve('move' as const),
              },
            ]
          : []),
        { text: t('form.saveAnyway'), onPress: () => resolve('save') },
        { text: t('form.overlapChooseTime'), style: 'cancel', onPress: () => resolve('cancel') },
      ],
      // Android lets the dialog be dismissed by tapping outside it; that counts
      // as choosing another time rather than leaving the save hanging.
      { cancelable: true, onDismiss: () => resolve('cancel') },
    );
  });
}

/**
 * The reminder lead times on offer, in minutes before the start. `null` is no
 * reminder and 0 rings on the start itself.
 */
const REMINDER_CHOICES: (number | null)[] = [null, 0, 5, 15, 30, 60, 1440];
/** A new event rings 15 minutes ahead — what events made by voice have always done. */
const DEFAULT_REMINDER = 15;

/** The label of one reminder chip. */
function reminderLabel(minutes: number | null): string {
  if (minutes === null) return t('form.reminder.none');
  if (minutes === 0) return t('form.reminder.atStart');
  if (minutes === 60) return t('form.reminder.hour');
  if (minutes === 1440) return t('form.reminder.day');
  return t('form.reminder.minutes', { minutes });
}

/** The glyph on each alert-level chip: a bell, a ringing bell, an alarm clock. */
const LEVEL_ICONS = { normal: Bell, important: BellRing, alarm: AlarmClock } as const;

export default function EntryFormScreen() {
  const navigation = useNavigation<Nav>();
  const { kind, id: editingId, date: startDay } = useRoute<Route>().params;
  const isTask = kind === 'task';
  const isEditing = Boolean(editingId);
  // A new entry opens on the day it was made from, at the next round hour. An
  // existing one is filled in from its row below, so these only seed the form.
  const [fresh] = useState(() => (editingId ? null : newEntryDefaults(new Date(), startDay)));

  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [priority, setPriority] = useState<Priority | null>('Medium');
  /** Tasks only: the project it belongs to and what it still waits for (read-only). */
  const [projectInfo, setProjectInfo] = useState<{ project: string | null; waitsFor: string[] } | null>(null);
  /** Tasks only: when work on it begins. Left blank if there is none. */
  const [startDate, setStartDate] = useState('');
  const [startTime, setStartTime] = useState('');
  const [date, setDate] = useState(fresh?.date ?? toDateStr(new Date()));
  const [time, setTime] = useState(fresh?.time ?? '');
  /** Events only. Left blank on a new event, which then runs an hour. */
  const [endTime, setEndTime] = useState('');
  /** Events only. Where it is, as typed; blank is no place. */
  const [address, setAddress] = useState('');
  /** Events only. Minutes ahead of the start to ring; null is no reminder. */
  const [reminder, setReminder] = useState<number | null>(DEFAULT_REMINDER);
  /** How hard the reminder rings: an ordinary notification, a Time Sensitive one, or an alarm. */
  const [alertLevel, setAlertLevel] = useState<AlertLevel>('normal');
  /** The answer to the alarm permission, once "alarm" has been picked here. */
  const [alarmAnswer, setAlarmAnswer] = useState<AlarmPermission | null>(null);
  /** Events only. Set when this event is one of a repeating series: how it repeats, in words. */
  const [repeatRule, setRepeatRule] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // The save disc breathes once there is something to save — a title is the
  // one thing the form insists on — and settles when there isn't. The breath
  // runs all along and `ready` fades it in and out, so it never snaps from the
  // middle of a swell back to rest.
  const reduce = useReducedMotion();
  const canSave = Boolean(title.trim()) && !saving;
  const breath = useBreathe(0, 0.06, 1400);
  const ready = useRef(new Animated.Value(canSave ? 1 : 0)).current;
  useEffect(() => {
    if (reduce) {
      ready.setValue(canSave ? 1 : 0);
      return;
    }
    const anim = Animated.timing(ready, {
      toValue: canSave ? 1 : 0,
      duration: 360,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    });
    anim.start();
    return () => anim.stop();
  }, [canSave, reduce, ready]);
  const saveScale = Animated.add(1, Animated.multiply(breath, ready));

  // ── Keeping the field being typed in above the keyboard, on Android ──
  //
  // iOS is handled by the scroll view itself (`automaticallyAdjustKeyboardInsets`,
  // below). Android has no such thing, and since SDK 57 draws edge to edge the
  // window is no longer shrunk for the keyboard either, so the keys simply sat
  // over the lower fields. Here the form measures the keyboard itself: while it
  // is up the form gets that much room under its last field, and the focused
  // input is scrolled until it clears the keyboard's top. `useKeyboardLift`
  // is iOS-only by design and is shared with sheets that need it that way, so
  // this stays local to the form.
  const scrollRef = useRef<ScrollView>(null);
  const scrollY = useRef(0);
  /** The keyboard's top edge in window coordinates, while it is up. */
  const keyboardTop = useRef<number | null>(null);
  const [keyboardRoom, setKeyboardRoom] = useState(0);

  const revealFocused = () => {
    const top = keyboardTop.current;
    const input = TextInput.State.currentlyFocusedInput?.();
    if (top == null || !input) return;
    input.measureInWindow((_x, y, _w, h) => {
      const below = y + h + KEYBOARD_GAP - top;
      // Never so far that the top of a tall field (the description) goes off
      // the top of the screen: its first line is where the caret usually is.
      const roomAbove = y - spacing.xl * 2;
      const by = Math.min(below, roomAbove);
      if (below > 0 && by > 0) {
        scrollRef.current?.scrollTo({ y: scrollY.current + by, animated: true });
      }
    });
  };

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const show = Keyboard.addListener('keyboardDidShow', (e) => {
      const screenH = Dimensions.get('screen').height;
      const top =
        e.endCoordinates.screenY > 0
          ? e.endCoordinates.screenY
          : screenH - e.endCoordinates.height;
      keyboardTop.current = top;
      // Measured from the foot of the screen, so it errs a little large when
      // the window *was* resized: some spare room under the button, never a
      // field left behind the keys.
      setKeyboardRoom(Math.max(screenH - top, 0));
      // After the room has been laid out, or there is nothing to scroll into.
      setTimeout(revealFocused, 60);
      setTimeout(revealFocused, 320);
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => {
      keyboardTop.current = null;
      setKeyboardRoom(0);
    });
    return () => {
      show.remove();
      hide.remove();
    };
    // revealFocused reads refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  /** Moving from one field to another with the keys already up fires no show. */
  const onFieldFocus = () => {
    if (keyboardTop.current != null) {
      setTimeout(revealFocused, 60);
      // Again once the keys have settled: the first pass can run mid-animation.
      setTimeout(revealFocused, 320);
    }
  };

  // Date and time fields whose typed text can't be read. Save refuses while any
  // is in that state, rather than quietly keeping the value from before.
  const badFields = useRef(new Set<string>());
  const watch = (key: string) => (bad: boolean) => {
    if (bad) badFields.current.add(key);
    else badFields.current.delete(key);
  };

  // Editing: pull the row in and fill the fields from it.
  useEffect(() => {
    if (!editingId) return;
    let active = true;
    (async () => {
      try {
        if (isTask) {
          const { tasks } = await api.listTasks();
          const row = tasks.find((r) => r.id === editingId);
          if (!row || !active) return;
          const parsed = parsePriority(row.notes);
          setTitle(row.title);
          setBody(parsed.text);
          // The field when the task has one; older tasks keep it in the note.
          setPriority(row.priority ?? parsed.priority);
          setAlertLevel(readAlertLevel(row.alertLevel));
          if (row.projectId || row.dependsOn?.length) {
            const { projects } = await api.listProjects();
            if (!active) return;
            setProjectInfo(projectContext(row, tasks, projects));
          }
          if (row.dueAt) {
            const d = new Date(row.dueAt);
            setDate(toDateStr(d));
            setTime(toTimeStr(d));
          } else {
            setDate('');
            setTime('');
          }
          if (row.startAt) {
            const s = new Date(row.startAt);
            setStartDate(toDateStr(s));
            setStartTime(toTimeStr(s));
          } else {
            setStartDate('');
            setStartTime('');
          }
        } else {
          const { events } = await api.listEvents();
          const row = events.find((r) => r.id === editingId);
          if (!row || !active) return;
          const parsed = parsePriority(row.note);
          const start = new Date(row.startsAt);
          setTitle(row.title);
          setBody(parsed.text);
          setPriority(parsed.priority);
          setDate(toDateStr(start));
          setTime(toTimeStr(start));
          setEndTime(toTimeStr(new Date(row.endsAt)));
          setAddress(row.location ?? '');
          setReminder(row.reminderMinutesBefore ?? null);
          setAlertLevel(readAlertLevel(row.alertLevel));
          setRepeatRule(
            row.seriesId && row.recurrence ? describeRecurrence(row.recurrence, t, locale()) : null,
          );
        }
      } catch {
        /* a row that vanished leaves an empty form rather than an error */
      }
    })();
    return () => {
      active = false;
    };
  }, [editingId, isTask]);

  const save = async () => {
    if (!title.trim()) {
      Alert.alert(t('form.missingTitle'), t('form.missingTitleBody'));
      return;
    }
    if (badFields.current.size > 0) {
      Alert.alert(t('input.fixFirstTitle'), t('input.fixFirstBody'));
      return;
    }
    // A task due before it starts. The same check the warning under the due
    // field shows, so the two never disagree.
    if (dueNotAfterStart) {
      Alert.alert(t('form.badDueTime'), t('form.badDueTimeBody'));
      return;
    }
    setSaving(true);
    try {
      // Ids are client-generated so creates work offline and replays are
      // idempotent server-side (200 on same-id replay, 409 across users).
      const id = editingId ?? uuid();
      const updatedAt = nowIso();
      // A task keeps its priority in a field of its own; saving one that still
      // has the old "[High]" note prefix moves it there. Events keep the prefix.
      const notes = withPriority(body, isTask ? null : priority);
      /** The clashing event to open once this one is saved, if asked. */
      let moveNext: string | null = null;

      if (isTask) {
        // An undated task is valid: startAt and dueAt are both nullable.
        const startAt = startDate.trim()
          ? toUtcIso(startDate.trim(), startTime.trim() || '09:00')
          : undefined;
        const dueAt = date.trim() ? toUtcIso(date.trim(), time.trim() || '09:00') : undefined;
        if (isEditing) {
          await api.updateTask(id, {
            title: title.trim(),
            notes,
            priority,
            startAt: startAt ?? null,
            dueAt: dueAt ?? null,
            alertLevel,
            updatedAt,
          });
        } else {
          await api.createTask({
            id,
            title: title.trim(),
            notes,
            startAt,
            dueAt,
            updatedAt,
            alertLevel,
            ...(priority ? { priority } : {}),
          });
        }
      } else {
        if (!date.trim()) {
          Alert.alert(t('form.missingDate'), t('form.missingDateBody'));
          setSaving(false);
          return;
        }
        const startTime = time.trim() || '09:00';
        // Events are UTC instants; convert from the local date + time.
        const startsAt = toUtcIso(date.trim(), startTime);
        // An hour from 23:xx would wrap to the next morning, before its own
        // start on the same date; it ends at 23:59 instead.
        const defaultEnd = plusHour(startTime) < startTime ? '23:59' : plusHour(startTime);
        const endsAt = toUtcIso(date.trim(), endTime.trim() || defaultEnd);
        if (new Date(endsAt) <= new Date(startsAt)) {
          Alert.alert(t('form.badEndTime'), t('form.badEndTimeBody'));
          setSaving(false);
          return;
        }
        // Something else already in that time is allowed — two things can
        // share an hour on purpose — but it should never happen by accident,
        // so ask first. A failed read of the day must not block the save.
        let clashes: OverlapHit[] = [];
        try {
          const day = await api.agendaForDate(date.trim());
          clashes = findOverlapHits(startsAt, endsAt, day.events, editingId, day.tasks);
        } catch {
          clashes = [];
        }
        // Only one event in the way can be offered to move; with several there
        // is no telling which the person means.
        const inTheWay = clashes.filter((c) => c.kind === 'event');
        if (clashes.length) {
          const choice = await askOverlapChoice(
            clashes,
            inTheWay.length === 1 ? inTheWay[0] : null,
          );
          if (choice === 'cancel') {
            setSaving(false);
            return;
          }
          if (choice === 'move') moveNext = inTheWay[0].id;
        }
        const place = address.trim();
        if (isEditing) {
          // One of a repeating series: which of its events does this reach?
          let scope: SeriesScope = 'one';
          if (repeatRule) {
            const choice = await askSeriesScope('edit');
            if (choice === 'cancel') {
              setSaving(false);
              return;
            }
            scope = choice;
          }
          // The place goes as typed: `updateEvent` forgets the saved
          // coordinates when it differs and looks the new ones up, and clearing
          // the field saves no place. It also reschedules the reminder.
          await api.updateEventScoped(
            id,
            {
              title: title.trim(),
              note: notes,
              location: place || null,
              startsAt,
              endsAt,
              reminderMinutesBefore: reminder,
              alertLevel,
              updatedAt,
            },
            scope,
          );
        } else {
          await api.createEvent({
            id,
            title: title.trim(),
            note: notes,
            location: place || undefined,
            startsAt,
            endsAt,
            reminderMinutesBefore: reminder,
            alertLevel,
            updatedAt,
          });
        }
      }
      if (!isEditing) await storage.bumpEntryCount();
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      // "Move that one": this form is swapped for the other event's, so back
      // from it lands on the calendar, not on a form that is already saved.
      if (moveNext) navigation.replace('EntryForm', { kind: 'event', id: moveNext });
      else navigation.goBack();
    } catch (e) {
      Alert.alert(t('form.saveFailed'), (e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const remove = () => {
    if (!editingId) return;
    // One of a repeating series: the question is which of them, and that
    // question is also the confirmation.
    if (!isTask && repeatRule) {
      void askSeriesScope('delete').then(async (scope) => {
        if (scope === 'cancel') return;
        try {
          await api.deleteEventScoped(editingId, scope);
          navigation.goBack();
        } catch (e) {
          Alert.alert(t('common.error'), (e as Error).message);
        }
      });
      return;
    }
    Alert.alert(t('common.deleteTitle'), t('common.deleteBody', { title: title || '—' }), [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('common.delete'),
        style: 'destructive',
        onPress: async () => {
          try {
            // Tasks and events are separate resources with separate ids.
            if (isTask) await api.deleteTask(editingId);
            else await api.deleteEvent(editingId);
            navigation.goBack();
          } catch (e) {
            Alert.alert(t('common.error'), (e as Error).message);
          }
        },
      },
    ]);
  };

  const close = () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    navigation.goBack();
  };

  const heading = isEditing
    ? isTask
      ? t('form.editTask')
      : t('form.editEvent')
    : isTask
      ? t('form.newTask')
      : t('form.newEvent');
  // Editing saves what is already there, so the button says so rather than
  // offering to create a second one.
  const cta = isEditing
    ? t('form.saveChanges')
    : isTask
      ? t('form.createTask')
      : t('form.createEvent');

  // The end-before-start check, shown while typing so it is not first heard
  // about on save. Only once both times are whole, valid HH:MM — a half-typed
  // "1" is not an error yet — and computed the same way save() does, so the
  // two never disagree. Save still refuses on its own.
  const endBeforeStart = (() => {
    if (isTask || !date.trim()) return false;
    const valid = (s: string) => {
      const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
      return Boolean(m) && Number(m![1]) <= 23 && Number(m![2]) <= 59;
    };
    if (!valid(time) || !valid(endTime)) return false;
    return (
      new Date(toUtcIso(date.trim(), endTime.trim())) <=
      new Date(toUtcIso(date.trim(), time.trim()))
    );
  })();

  // A task's due moment at or before its start — shown under the due field
  // while choosing, and refused by save(). Built the way save() builds both
  // instants, a missing time counting as 09:00, with one exception: a start
  // and a due on the same day and neither with a time is a task for that day,
  // not a task due the moment it starts.
  const dueNotAfterStart = (() => {
    if (!isTask || !startDate.trim() || !date.trim()) return false;
    if (!startTime.trim() && !time.trim() && startDate.trim() === date.trim()) return false;
    return (
      new Date(toUtcIso(date.trim(), time.trim() || '09:00')) <=
      new Date(toUtcIso(startDate.trim(), startTime.trim() || '09:00'))
    );
  })();

  // Rows are mirrored by hand — see the note on the scroll view's content.
  const rtl = isRTL();
  const row = { flexDirection: rtl ? 'row-reverse' : 'row' } as const;
  const align = { textAlign: alignStart() } as const;
  // The same glyphs Home's counts use for the two kinds, on the same discs —
  // except a task's is the to-do mark rather than the tick, which beside the
  // save disc would read as a second way to save.
  const KindGlyph = isTask ? ListTodo : CalendarDays;

  // The alert level only means something when there is a reminder to ring: a
  // task with a due date, an event with a reminder.
  const showLevel = isTask ? Boolean(date.trim()) : reminder !== null;
  const canAlarm = alarmsSupported();
  /** Picking "alarm" asks for the alarm permission there and then, with the reason on screen. */
  const chooseLevel = (level: AlertLevel) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setAlertLevel(level);
    if (level !== 'alarm' || !canAlarm) return;
    void alarmPermission(true).then((answer) => {
      setAlarmAnswer(answer);
      if (answer === 'denied') {
        Alert.alert(t('form.alertLevel.deniedTitle'), t('form.alertLevel.deniedBody'));
      }
    });
  };
  const levelHint =
    alertLevel === 'alarm'
      ? !canAlarm || alarmAnswer === 'unavailable'
        ? t('form.alertLevel.alarmFallback')
        : alarmAnswer === 'denied'
          ? t('form.alertLevel.alarmDenied')
          : t('form.alertLevel.alarmHint')
      : alertLevel === 'important'
        ? t('form.alertLevel.importantHint')
        : t('form.alertLevel.normalHint');

  return (
    <Screen clearTabBar={false}>
      {/* Keyboard-aware on iOS: while the keys are up the form gets room under
          its last field and the one being typed in is brought above them; when
          they go down that room goes with them and the form settles back to
          the top. Without it, iOS scrolled the form up to follow the caret into
          space that wasn't there, and left it there — the top of the form gone
          until it was dragged back down. A drag on the form takes the keys down.
          Android does the same by hand: `keyboardRoom` and `revealFocused`. */}
      <ScrollView
        ref={scrollRef}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        onScroll={(e) => {
          scrollY.current = e.nativeEvent.contentOffset.y;
        }}
        scrollEventThrottle={32}
        style={styles.scroll}
        // Pinned left-to-right, with every row and line mirrored by hand. Under
        // a right-to-left layout `textAlign: 'right'` is taken to mean the
        // line's *end* on a phone — the left — but the physical right on the
        // web, so the same style put the Hebrew heading on opposite sides on
        // the two. With the direction pinned, left and right mean left and
        // right everywhere, and `row` / `align` below do the mirroring.
        contentContainerStyle={[
          styles.scrollContent,
          { direction: 'ltr' },
          keyboardRoom > 0 && { paddingBottom: SCROLL_FOOT + keyboardRoom },
        ]}
      >
        {/* The form builds in reading order as the sheet comes up: the chrome,
            what this is, then each field, then the button. A task and an event
            have the same number of date groups, so the button lands on the same
            beat for both. */}

        {/* ── Chrome: close at the start, delete and save at the end — so in
            Hebrew the X is on the right over the heading, and save and delete
            are on the left. ── */}
        <View style={[styles.chromeRow, row]}>
          <Entrance delay={at(0)} from={RISE}>
            <Pressable
              onPress={close}
              style={({ pressed }) => [styles.chrome, pressed && styles.pressedDim]}
              accessibilityRole="button"
              accessibilityLabel={t('common.cancel')}
            >
              <X color={colors.text} size={20} />
            </Pressable>
          </Entrance>
          <Entrance delay={at(1)} from={RISE} style={[styles.chromeEnd, row]}>
            {isEditing ? (
              <Pressable
                onPress={remove}
                style={({ pressed }) => [styles.chrome, pressed && styles.pressedDim]}
                accessibilityRole="button"
                accessibilityLabel={t('common.delete')}
              >
                <Trash2 color={colors.danger} size={19} />
              </Pressable>
            ) : null}
            {/* The breath is on a wrapper, not the button: the press has its
                own spring on the button's scale, and the two would fight. */}
            <Animated.View style={{ transform: [{ scale: saveScale }] }}>
              <Pressable
                onPress={save}
                style={({ pressed }) => [
                  styles.chrome,
                  styles.chromeSave,
                  pressed && styles.pressedDim,
                ]}
                accessibilityRole="button"
                accessibilityLabel={cta}
              >
                <LinearGradient
                  colors={NIGHT.blue}
                  start={{ x: 0, y: 0 }}
                  end={{ x: 0, y: 1 }}
                  // Rounded itself rather than clipped by the disc: clipping on
                  // iOS takes the disc's glow with it.
                  style={[StyleSheet.absoluteFill, styles.chromeSaveFill]}
                />
                {/* In a View of its own: on the web the fill above is positioned and
                    a bare svg is not, so the fill would paint over the check. */}
                <View pointerEvents="none">
                  <Check color={colors.primaryText} size={20} strokeWidth={2.4} />
                </View>
              </Pressable>
            </Animated.View>
          </Entrance>
        </View>

        {/* ── What this is: the kind's disc, and the title, big — at the
            start of the line, the right in Hebrew, under the X. ── */}
        <Entrance delay={at(2)} from={RISE} style={[styles.titleRow, row]}>
          <LitDisc colors={isTask ? NIGHT.discs.tasks : NIGHT.discs.meetings} size={40}>
            <KindGlyph color={NIGHT.glyph} size={19} strokeWidth={2.2} />
          </LitDisc>
          <Text style={[styles.screenTitle, align]} accessibilityRole="header">
            {heading}
          </Text>
        </Entrance>

        {/* ── Title ── The label is drawn here rather than by `Field`, which
            has no say over its label's alignment. */}
        <Entrance delay={at(3)} from={RISE}>
          <Text style={[styles.label, align]}>
            {isTask ? t('form.taskTitle') : t('form.eventTitle')}
          </Text>
          <Field
            value={title}
            onChangeText={setTitle}
            onFocus={onFieldFocus}
            placeholder={isTask ? t('form.taskPlaceholder') : t('form.eventPlaceholder')}
            style={align}
          />
        </Entrance>

        {/* ── Description ── */}
        <Entrance delay={at(4)} from={RISE}>
          <Text style={[styles.label, align]}>{t('form.description')}</Text>
          <Field
            value={body}
            onChangeText={setBody}
            onFocus={onFieldFocus}
            placeholder={t('form.descriptionPlaceholder')}
            style={[styles.multiline, align]}
            multiline
            numberOfLines={4}
          />
        </Entrance>

        {/* ── Address (events only) ── Looked up in the background once saved,
            which is what lets the reminder work out when to leave. */}
        {!isTask ? (
          <Entrance delay={at(5)} from={RISE}>
            <Text style={[styles.label, align]}>{t('form.address')}</Text>
            <Field
              value={address}
              onChangeText={setAddress}
              onFocus={onFieldFocus}
              placeholder={t('form.addressPlaceholder')}
              style={align}
              returnKeyType="done"
            />
          </Entrance>
        ) : null}

        {/* Dates and times are picked from a sheet or typed in: the date at
            the start of the row, its time after it. A task can carry a start
            as well as a due date; an event's start lives in the next group. */}
        {isTask ? (
          <Entrance delay={at(5)} from={RISE}>
            <Text style={[styles.label, align]}>{t('form.startDate')}</Text>
            <View style={[styles.rowGap, row]}>
              <View style={styles.dateCol}>
                <DateTimeField
                  mode="date"
                  value={startDate}
                  onChange={setStartDate}
                  label={t('form.startDay')}
                  placeholder={t('form.pickDate')}
                  fallback={date || undefined}
                  clearable
                  onFocus={onFieldFocus}
                  onValidity={watch('startDate')}
                />
              </View>
              <View style={styles.timeCol}>
                <DateTimeField
                  mode="time"
                  value={startTime}
                  onChange={setStartTime}
                  label={t('form.startTime')}
                  placeholder={t('form.pickTime')}
                  fallback="09:00"
                  clearable
                  onFocus={onFieldFocus}
                  onValidity={watch('startTime')}
                />
              </View>
            </View>
          </Entrance>
        ) : null}

        {/* ── Due date & time for a task (dueAt), date & start for an event (startsAt) ── */}
        <Entrance delay={at(isTask ? 6 : 5)} from={RISE}>
          <Text style={[styles.label, align]}>
            {isTask ? t('form.dueDate') : t('form.eventWhen')}
          </Text>
          <View style={styles.fieldGap}>
            <View style={[styles.rowGapInner, row]}>
              <View style={styles.dateCol}>
                <DateTimeField
                  mode="date"
                  value={date}
                  onChange={setDate}
                  label={isTask ? t('form.dueDay') : t('form.eventDay')}
                  placeholder={t('form.pickDate')}
                  // A due date opens on the start's month; an undated task can
                  // lose its date, an event can't.
                  fallback={isTask ? startDate || undefined : undefined}
                  clearable={isTask}
                  invalid={isTask && dueNotAfterStart}
                  onFocus={onFieldFocus}
                  onValidity={watch('date')}
                />
              </View>
              <View style={styles.timeCol}>
                <DateTimeField
                  mode="time"
                  value={time}
                  onChange={setTime}
                  label={isTask ? t('form.dueTime') : t('form.startTime')}
                  placeholder={t('form.pickTime')}
                  fallback={
                    isTask && startTime && (!date || date === startDate)
                      ? plusHour(startTime)
                      : '09:00'
                  }
                  clearable={isTask}
                  invalid={isTask && dueNotAfterStart}
                  onFocus={onFieldFocus}
                  onValidity={watch('time')}
                />
              </View>
            </View>
            {isTask && dueNotAfterStart ? (
              <Text style={[styles.fieldError, align]} accessibilityLiveRegion="polite">
                {t('form.badDueTimeBody')}
              </Text>
            ) : null}
            {!isTask && repeatRule ? (
              <View style={[styles.repeatRow, row]}>
                <Repeat color={colors.textMuted} size={15} strokeWidth={2} />
                <Text style={[styles.repeatText, align]}>{t('series.repeats', { rule: repeatRule })}</Text>
              </View>
            ) : null}
          </View>
        </Entrance>

        {/* An event has an end as well as a start; a task only has a due
            moment, so this belongs to events alone. Left blank, it runs an hour. */}
        {!isTask ? (
          <Entrance delay={at(6)} from={RISE}>
            <Text style={[styles.label, align]}>{t('form.endTime')}</Text>
            <View style={styles.fieldGap}>
              <View style={[styles.rowGapInner, row]}>
                <View style={styles.timeCol}>
                  <DateTimeField
                    mode="time"
                    value={endTime}
                    onChange={setEndTime}
                    label={t('form.endTime')}
                    placeholder={ltr(to12h(plusHour(time || '09:00')))}
                    fallback={plusHour(time || '09:00')}
                    clearable
                    invalid={endBeforeStart}
                    onFocus={onFieldFocus}
                    onValidity={watch('endTime')}
                  />
                </View>
                {/* Holds the end time to the width of the start time above it. */}
                <View style={styles.dateCol} />
              </View>
              {endBeforeStart ? (
                <Text style={[styles.fieldError, align]} accessibilityLiveRegion="polite">
                  {t('form.badEndTimeBody')}
                </Text>
              ) : null}
            </View>
          </Entrance>
        ) : null}

        {/* ── Reminder (events only) ── How long before the start it rings. A
            value this list doesn't offer (set by voice, say) gets a chip of its
            own, so opening and saving never silently changes it. */}
        {!isTask ? (
          <Entrance delay={at(7)} from={RISE}>
            <Text style={[styles.label, align]}>{t('form.reminder')}</Text>
            <View style={[styles.reminderWrap, row]}>
              {(reminder !== null && !REMINDER_CHOICES.includes(reminder)
                ? [...REMINDER_CHOICES, reminder]
                : REMINDER_CHOICES
              ).map((m) => {
                const active = reminder === m;
                return (
                  <Pressable
                    key={m === null ? 'none' : m}
                    onPress={() => {
                      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                      setReminder(m);
                    }}
                    style={({ pressed }) => [
                      styles.reminderChip,
                      active && styles.reminderChipOn,
                      pressed && styles.pressedDim,
                    ]}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                  >
                    <Text style={[styles.reminderText, active && styles.reminderTextOn]}>
                      {reminderLabel(m)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </Entrance>
        ) : null}

        {/* ── How hard it rings ── An ordinary notification, an important one
            (through a Focus), or an alarm (full screen, through silent mode).
            Only where there is a reminder to ring. The line under the chips
            says what the choice does — and, for an alarm this phone can't
            set, that it will ring as important instead. */}
        {showLevel ? (
          <Entrance delay={at(isTask ? 7 : 8)} from={RISE}>
            <Text style={[styles.label, align]}>{t('form.alertLevel')}</Text>
            <View style={[styles.levelWrap, row]}>
              {ALERT_LEVELS.map((level) => {
                const active = alertLevel === level;
                const Icon = LEVEL_ICONS[level];
                return (
                  <Pressable
                    key={level}
                    onPress={() => chooseLevel(level)}
                    style={({ pressed }) => [
                      styles.reminderChip,
                      styles.levelChip,
                      row,
                      active && styles.reminderChipOn,
                      pressed && styles.pressedDim,
                    ]}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    accessibilityLabel={t(`form.alertLevel.${level}`)}
                  >
                    <Icon
                      size={15}
                      strokeWidth={2.2}
                      color={active ? colors.primaryText : colors.textMuted}
                    />
                    <Text style={[styles.reminderText, active && styles.reminderTextOn]}>
                      {t(`form.alertLevel.${level}`)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <Text style={[styles.levelHint, align]} accessibilityLiveRegion="polite">
              {levelHint}
            </Text>
          </Entrance>
        ) : null}

        {/* ── Project (tasks that belong to one) ── read-only: which plan it is
            part of and what it still waits for. */}
        {isTask && projectInfo && (projectInfo.project || projectInfo.waitsFor.length > 0) ? (
          <View style={styles.fieldGap}>
            {projectInfo.project ? (
              <Text style={[styles.projectNote, align]}>{t('project.formProject', { name: projectInfo.project })}</Text>
            ) : null}
            {projectInfo.waitsFor.length > 0 ? (
              <Text style={[styles.projectNote, align]}>
                {t('project.formWaits', { names: projectInfo.waitsFor.join(', ') })}
              </Text>
            ) : null}
          </View>
        ) : null}

        {/* ── Priority ── */}
        <Entrance delay={at(isTask ? 7 : 8)} from={RISE}>
          <Text style={[styles.label, align]}>{t('form.priority')}</Text>
          <View style={[styles.rowGap, row]}>
            {(Object.keys(PRIORITY_COLORS) as Priority[]).map((p) => {
              const pc = PRIORITY_COLORS[p];
              const active = priority === p;
              return (
                <Pressable
                  key={p}
                  onPress={() => {
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                    setPriority(active ? null : p);
                  }}
                  style={({ pressed }) => [
                    styles.priorityChip,
                    row,
                    active && styles.priorityChipOn,
                    pressed && styles.pressedDim,
                  ]}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                >
                  {/* The chosen one's tint and edge spring in rather than
                      switching on. The chip goes clear under them, so once
                      landed they sit on the page exactly as the chip's own
                      background did. The dot and label after it are positioned
                      views on the web too, so the fill stays under them. */}
                  {active ? (
                    <PopIn
                      from={0.8}
                      style={[
                        styles.priorityFill,
                        { backgroundColor: pc.bg, borderColor: pc.color },
                      ]}
                    />
                  ) : null}
                  <View style={[styles.priorityDot, { backgroundColor: pc.color }]} />
                  <Text
                    style={[
                      styles.priorityText,
                      active && [styles.priorityTextOn, { color: pc.color }],
                    ]}
                  >
                    {t(`form.priority.${p.toLowerCase()}`)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </Entrance>

        <View style={{ height: spacing.lg }} />
        <Entrance delay={at(isTask ? 8 : 9)} from={RISE}>
          <Button label={cta} onPress={save} loading={saving} />
        </Entrance>
      </ScrollView>
    </Screen>
  );
}

const styles = themed(() =>
  StyleSheet.create({
    /** A press that reads as a press without moving anything under the finger. */
    pressedDim: { opacity: 0.72 },

    /**
     * Out to the page's edges and down to its foot.
     *
     * The scroll clips to its own box, so inside the page's padding it would
     * shave the glow off the save disc and the button at the bottom. It undoes
     * the padding and carries the same amount inside, with room at the foot for
     * the button's glow.
     */
    scroll: { marginHorizontal: -SCREEN_PAD, marginBottom: -spacing.lg },
    scrollContent: {
      paddingHorizontal: SCREEN_PAD,
      paddingTop: spacing.sm,
      paddingBottom: SCROLL_FOOT,
    },

    // ── Chrome ──
    chromeRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    chromeEnd: { flexDirection: 'row', alignItems: 'center', gap: 10 },
    /** A round pane of glass, like the bell on Home. */
    chrome: {
      width: 44,
      height: 44,
      borderRadius: 22,
      backgroundColor: NIGHT.cardAlt,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: NIGHT.line,
      alignItems: 'center',
      justifyContent: 'center',
    },
    /** Save is the lit one: the button's blue, glowing the way the chosen day does. */
    chromeSave: {
      backgroundColor: NIGHT.blue[1],
      borderWidth: 0,
      shadowColor: NIGHT.blue[1],
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.5,
      shadowRadius: 10,
      elevation: 6,
    },
    chromeSaveFill: { borderRadius: 22 },

    // ── Title ──
    titleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 14,
      marginTop: spacing.lg,
      marginBottom: spacing.lg,
    },
    screenTitle: {
      flex: 1,
      fontSize: 32,
      lineHeight: 36,
      ...font(700),
      color: colors.text,
      letterSpacing: -1,
    },

    // ── Fields ──
    /** The label `Field` sets over its input, for the rows built here. */
    label: {
      ...font(600),
      fontSize: 15,
      color: colors.text,
      marginBottom: spacing.sm,
    },
    multiline: { minHeight: 104, textAlignVertical: 'top' },
    /** "Repeats every Tue/Thu 19:00", under an event's day and time. */
    repeatRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: spacing.sm },
    repeatText: { ...font(500), fontSize: 13, color: colors.textMuted, flexShrink: 1 },

    rowGap: { flexDirection: 'row', gap: 10, marginBottom: spacing.md },
    fieldGap: { marginBottom: spacing.md },
    /** A problem with the field above, said right under it, in the delete red. */
    fieldError: {
      ...font(500),
      fontSize: 13,
      color: colors.danger,
      marginTop: 6,
    },
    projectNote: { ...font(500), fontSize: 14, color: colors.textMuted, marginTop: 2 },
    /** A date and its time side by side: the date has the longer words. */
    dateCol: { flex: 1.5 },
    timeCol: { flex: 1 },
    /** `rowGap` without its margin, for a row with a warning under it. */
    rowGapInner: { flexDirection: 'row', gap: 10 },

    // ── Reminder ──
    /** The chips wrap onto a second line rather than squeezing seven into one. */
    reminderWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: spacing.md },
    /** Glass until chosen, then the app's blue. */
    reminderChip: {
      minHeight: 40,
      paddingHorizontal: 14,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: 14,
      backgroundColor: NIGHT.card,
      borderWidth: 1,
      borderColor: NIGHT.line,
    },
    reminderChipOn: { backgroundColor: NIGHT.blue[1], borderColor: NIGHT.blue[1] },
    reminderText: { ...font(600), fontSize: 14, color: colors.textMuted },
    reminderTextOn: { ...font(700), color: colors.primaryText },

    // ── Alert level ──
    /** Three chips that share the row, each with its glyph. */
    levelWrap: { flexDirection: 'row', gap: 8 },
    levelChip: { flex: 1, gap: 6, paddingHorizontal: 8 },
    /** What the chosen level does, under the chips. */
    levelHint: {
      ...font(500),
      fontSize: 13,
      color: colors.textMuted,
      marginTop: spacing.sm,
      marginBottom: spacing.md,
    },

    // ── Priority ──
    /**
     * Glass until chosen, then its own colour's tint and edge. The edge is a
     * full pixel either way, so choosing one doesn't nudge its label; the dot
     * keeps each one's colour in sight while it is still glass.
     */
    priorityChip: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 7,
      minHeight: 48,
      borderRadius: 14,
      backgroundColor: NIGHT.card,
      borderWidth: 1,
      borderColor: NIGHT.line,
    },
    /** Chosen: the chip steps aside for the fill, keeping its edge's width. */
    priorityChipOn: { backgroundColor: 'transparent', borderColor: 'transparent' },
    /**
     * The chosen chip's tint and edge. Out by the width of the chip's own edge on
     * every side — an absolute child starts inside its parent's border — so it
     * covers the chip exactly.
     */
    priorityFill: {
      position: 'absolute',
      top: -1,
      left: -1,
      right: -1,
      bottom: -1,
      borderRadius: 14,
      borderWidth: 1,
    },
    priorityDot: { width: 7, height: 7, borderRadius: 3.5 },
    priorityText: { ...font(600), fontSize: 15, color: colors.textMuted },
    priorityTextOn: { ...font(700) },
  }),
);
