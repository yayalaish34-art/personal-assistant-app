import { Alert, Platform } from 'react-native';

import type { SeriesScope } from './series';
import { t } from './i18n';

/**
 * "Only this event / This and following / All in the series", as a choice a
 * save or a delete can await. `cancel` means the person backed out.
 *
 * Three buttons, because an Android Alert holds no more; tapping outside it is
 * the way out there. iOS has room for a Cancel as well. On the web an Alert
 * has no buttons to press, so the browser's confirm stands in and the answer
 * is "only this one" or nothing.
 */
export function askSeriesScope(action: 'edit' | 'delete'): Promise<SeriesScope | 'cancel'> {
  const title = t('series.scopeTitle');
  const body = t(action === 'edit' ? 'series.scopeEditBody' : 'series.scopeDeleteBody');
  if (Platform.OS === 'web') {
    const confirm = (globalThis as { confirm?: (m: string) => boolean }).confirm;
    const ok = confirm ? confirm(`${title}\n\n${body}\n\n${t('series.onlyThis')}?`) : true;
    return Promise.resolve(ok ? 'one' : 'cancel');
  }
  const destructive = action === 'delete';
  return new Promise((resolve) => {
    Alert.alert(
      title,
      body,
      [
        { text: t('series.onlyThis'), style: destructive ? 'destructive' : 'default', onPress: () => resolve('one') },
        {
          text: t('series.thisAndFollowing'),
          style: destructive ? 'destructive' : 'default',
          onPress: () => resolve('following'),
        },
        { text: t('series.allInSeries'), style: destructive ? 'destructive' : 'default', onPress: () => resolve('all') },
        ...(Platform.OS === 'ios'
          ? [{ text: t('common.cancel'), style: 'cancel' as const, onPress: () => resolve('cancel' as const) }]
          : []),
      ],
      { cancelable: true, onDismiss: () => resolve('cancel') },
    );
  });
}
