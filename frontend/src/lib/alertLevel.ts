// How hard a reminder tries to be noticed. Three levels, chosen per task or
// event, in the form or by voice:
//
//   normal    — the ordinary notification, as reminders have always been.
//   important — iOS "Time Sensitive": it breaks through a Focus and stays up
//               on the lock screen. On Android the reminder channel is already
//               high-importance, so it pops up over whatever is open.
//   alarm     — a real alarm, like the Clock app's: full screen, rings through
//               silent mode, with "snooze 5 minutes". AlarmKit on iOS 26+, an
//               alarm-clock alarm on Android. Where neither exists (an older
//               iPhone, or the alarm permission refused) it rings as important.
//
// Pure: no React Native here, so the rules can be tested on their own.

export type AlertLevel = 'normal' | 'important' | 'alarm';

export const ALERT_LEVELS: readonly AlertLevel[] = ['normal', 'important', 'alarm'];

/** Whatever is stored on a row (or sent by the assistant), as a level. Unknown is normal. */
export function readAlertLevel(value: unknown): AlertLevel {
  return value === 'important' || value === 'alarm' ? value : 'normal';
}

/**
 * The "time to leave" buzz is important by nature — missing it is what makes
 * someone late — so it never rings quieter than important. An event the user
 * made an alarm keeps its alarm for leaving, too.
 */
export function leaveLevel(eventLevel: unknown): AlertLevel {
  return readAlertLevel(eventLevel) === 'alarm' ? 'alarm' : 'important';
}

/** What to store on a row: nothing for normal, so old and new rows read the same. */
export function storedAlertLevel(level: unknown): { alertLevel?: AlertLevel } {
  const l = readAlertLevel(level);
  return l === 'normal' ? {} : { alertLevel: l };
}
