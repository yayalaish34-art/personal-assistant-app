import { useEffect, useMemo, useRef, useState } from 'react';
import {
  NavigationContainer,
  DarkTheme,
  DefaultTheme,
  type InitialState,
} from '@react-navigation/native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AppState, View } from 'react-native';
import {
  useFonts,
  Urbanist_400Regular,
  Urbanist_500Medium,
  Urbanist_600SemiBold,
  Urbanist_700Bold,
} from '@expo-google-fonts/urbanist';

import RootNavigator, { navigationRef } from './src/navigation';
import IntroScreen from './src/screens/IntroScreen';
import OnboardingScreen from './src/screens/OnboardingScreen';
import { FeatureTour } from './src/components/FeatureTour';
import { loadLanguage, isRTL, getLanguage, subscribeToLanguage } from './src/lib/i18n';
import { getAppearance, loadAppearance, subscribeToAppearance } from './src/lib/appearance';
import { configureOnce as configureNotifications, followSnoozedAlarm } from './src/lib/notifications';
import { listenToNotificationActions } from './src/lib/notificationActions';
import { listenToLeaveActivityButtons } from './src/lib/leaveActivity';
import { handleAlarmHandoff } from './src/lib/alarms';
import { syncLeaveActivity } from './src/lib/leaveActivity';
import { refreshGeofences } from './src/lib/geofencing';
import { startLocationTracking } from './src/lib/location';
import { registerProactiveTask } from './src/lib/proactive';
import { colors } from './src/theme';

configureNotifications();

export default function App() {
  // The language must resolve before the first render: I18nManager sets the
  // layout direction, and a tree already mounted left-to-right will not flip.
  //
  // `loadLanguage` falls back to the device's own language, which is what lets
  // the questionnaire ask "choose your language" in a language the reader
  // already understands — the first question arrives pre-answered with a good
  // guess rather than in English for everybody.
  const [langReady, setLangReady] = useState(false);

  /**
   * The language the tree is currently rendered in.
   *
   * It is state, and it is also the root's `key`, which is the whole point:
   * `t()` is a plain function reading a module variable, so a component that
   * has already rendered keeps the strings it rendered with. Changing the key
   * throws the tree away and builds it again, so every string, every
   * `alignStart()`, and the root's own `direction` are read fresh.
   *
   * This is what replaced restarting the app. It is a far cheaper way to get
   * the same guarantee, and it does not lose whatever the person was in the
   * middle of.
   */
  const [renderLang, setRenderLang] = useState(getLanguage());
  useEffect(() => subscribeToLanguage(() => setRenderLang(getLanguage())), []);

  /**
   * Light or dark — the same trick as the language. The tokens are rewritten
   * in place, so the tree is thrown away and built again to read them.
   */
  const [scheme, setScheme] = useState(getAppearance());
  useEffect(() => subscribeToAppearance(() => setScheme(getAppearance())), []);

  /**
   * Where the person is in the app, carried across that rebuild.
   *
   * Without it a rebuilt navigator starts from its first screen, so switching
   * to the light scheme from Settings closed Settings and dropped you on Home —
   * right as you looked to see what you had just changed.
   */
  const navState = useRef<InitialState | undefined>(undefined);

  const navTheme = useMemo(() => {
    const base = scheme === 'dark' ? DarkTheme : DefaultTheme;
    return {
      ...base,
      colors: {
        ...base.colors,
        background: colors.bg,
        card: colors.surface,
        text: colors.text,
        border: colors.border,
        primary: colors.primary,
      },
    };
  }, [scheme]);
  /**
   * The animated opening, shown once per cold start. Deliberately not stored:
   * it is the app's front door, not a tutorial — a launch without it feels
   * like walking in through a wall.
   */
  const [introDone, setIntroDone] = useState(false);
  /**
   * Whether the questionnaire is behind us on this launch.
   *
   * By explicit product choice it opens on every cold launch, like the tour.
   * It comes up filled in with the answers already given, so going through it
   * again — or skipping it — changes nothing unless something is changed.
   */
  const [onboarded, setOnboarded] = useState(false);

  /**
   * Whether the feature tour opens on this launch.
   *
   * By explicit product choice the tour opens on every cold launch, full
   * stop — the stored opt-out is ignored. Closing the tour (skip or the
   * dismiss button) ends it for this session only; the next launch brings
   * it back. One trip through the six slides takes a few seconds.
   */
  const [showTour, setShowTour] = useState<boolean>(true);

  useEffect(() => {
    // Both before the first frame: the direction a tree is laid out in, and
    // the scheme it is painted in, are read once when it mounts.
    Promise.all([loadLanguage(), loadAppearance()]).finally(() => {
      setScheme(getAppearance());
      setRenderLang(getLanguage());
      setLangReady(true);
    });
    void refreshGeofences();
    void registerProactiveTask();
    // Begin location tracking so the "time to leave" reminder has a fresh
    // position to measure travel from. Silent at launch — only starts if
    // the user has already granted foreground location. The voice session
    // calls the asking variant later; the module is idempotent.
    void startLocationTracking({ requireExistingPermission: true }).catch(() => undefined);
  }, []);

  // On launch and on every return to the screen:
  // - an alarm's "snooze 5 minutes" opens the app, and the app is what sets
  //   the alarm again (alarms.ts);
  // - the "time to leave" Live Activity can only be started with the app on
  //   screen, so this is when it appears for a meeting coming up.
  // The buttons on a meeting's notifications: move a task to the freed
  // minutes, tell the next meeting you're late, or end the meeting.
  useEffect(() => listenToNotificationActions(), []);
  // The two buttons on the "time to leave" card: on my way, five more minutes.
  useEffect(() => listenToLeaveActivityButtons(), []);

  useEffect(() => {
    const onActive = () => {
      void handleAlarmHandoff(followSnoozedAlarm);
      void syncLeaveActivity();
    };
    onActive();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') onActive();
    });
    return () => sub.remove();
  }, []);

  const [fontsLoaded] = useFonts({
    Urbanist_400Regular,
    Urbanist_500Medium,
    Urbanist_600SemiBold,
    Urbanist_700Bold,
  });

  // Hold the first frame until Urbanist is ready, so text doesn't flash in the
  // system font and reflow once the real metrics land.
  if (!fontsLoaded || !langReady) {
    return <View style={{ flex: 1, backgroundColor: colors.bg }} />;
  }

  return (
    <SafeAreaProvider>
      {/* One direction for the whole tree. Individual screens used to declare
          it themselves, which left anything outside a `Screen` — modals, the
          tab bar, navigator chrome — laid out left-to-right in Hebrew and
          Arabic. Declaring it here also means mirroring does not wait for the
          native I18nManager flag, which only takes effect after a restart. */}
      <View
        key={`${renderLang}-${scheme}`}
        style={{ flex: 1, direction: isRTL() ? 'rtl' : 'ltr', backgroundColor: colors.bg }}
      >
        {/* The clock and battery in the opposite of the page. */}
        <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
        {/* The questionnaire sits outside the navigator: it is not somewhere
            you can navigate to or back out of, it is what happens before the
            app exists. Picking a right-to-left language inside it can restart
            the whole surface, which is survivable precisely because language
            is asked first and nothing else has been answered yet. */}
        {!introDone ? (
          <IntroScreen onDone={() => setIntroDone(true)} />
        ) : onboarded ? (
          <>
            <NavigationContainer
              direction={isRTL() ? 'rtl' : 'ltr'}
              ref={navigationRef}
              theme={navTheme}
              initialState={navState.current}
              onStateChange={(state) => {
                navState.current = state;
              }}
            >
              <RootNavigator />
            </NavigationContainer>
            {/* The tour rides above the navigator so its slides sit over
                whatever the reader has left open. By design it reopens on
                every cold launch; the dismiss here only closes it for the
                current session. */}
            <FeatureTour visible={showTour} onDone={() => setShowTour(false)} />
          </>
        ) : (
          <OnboardingScreen onDone={() => setOnboarded(true)} />
        )}
      </View>
    </SafeAreaProvider>
  );
}
