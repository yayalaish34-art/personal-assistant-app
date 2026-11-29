import { useEffect, useRef, useState } from 'react';
import { Dimensions, Keyboard, LayoutAnimation, Platform } from 'react-native';

/**
 * How far the keyboard reaches up into the page, in points; 0 while it is down.
 *
 * For a page that ends at the bottom of the screen — the assistant's sheet, or
 * a transparent `Modal` — the overlap is simply how far the keyboard's top sits
 * above the screen's foot.
 *
 * Not `KeyboardAvoidingView`: in an iOS sheet that starts below the top of the
 * screen, KAV compares the sheet's own frame against the keyboard's screen
 * position, so it falls short by exactly that gap and the field stays under
 * the keys. It also overwrites the view's bottom padding.
 *
 * Android drawn edge to edge no longer resizes the window, so there the lift
 * is the keyboard's height less whatever the window shrank by.
 *
 * `enabled` is for a screen that only needs it while one of its sheets is
 * open: off, it listens to nothing and stays at 0, so the keys coming up for
 * the page's own fields don't re-render the page.
 */
export function useKeyboardLift(onShow?: () => void, enabled = true): number {
  const [lift, setLift] = useState(0);
  const onShowRef = useRef(onShow);
  onShowRef.current = onShow;

  useEffect(() => {
    if (!enabled) {
      setLift(0);
      return;
    }
    if (Platform.OS === 'android') {
      // Android used to shrink the window for the keyboard on its own. Drawn
      // edge to edge (SDK 57), it no longer does, and the keys sat over the
      // text box. Whatever the window did shrink by is taken off, so a build
      // where resizing still works is not lifted twice.
      let before = Dimensions.get('window').height;
      const show = Keyboard.addListener('keyboardDidShow', (e) => {
        const shrunk = Math.max(before - Dimensions.get('window').height, 0);
        const next = Math.max(e.endCoordinates.height - shrunk, 0);
        if (__DEV__) {
          console.log('[keyboard]', JSON.stringify({
            kb: e.endCoordinates,
            windowBefore: before,
            windowNow: Dimensions.get('window').height,
            screen: Dimensions.get('screen').height,
            lift: next,
          }));
        }
        LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
        setLift(next);
        onShowRef.current?.();
      });
      const hide = Keyboard.addListener('keyboardDidHide', () => {
        LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
        setLift(0);
        before = Dimensions.get('window').height;
      });
      return () => {
        show.remove();
        hide.remove();
      };
    }
    if (Platform.OS !== 'ios') {
      setLift(0);
      return;
    }
    const follow = (next: number, duration: number) => {
      // Move with the keyboard, on its own curve, rather than jumping after it.
      if (duration > 0) {
        LayoutAnimation.configureNext({
          duration,
          update: { type: LayoutAnimation.Types.keyboard },
        });
      }
      setLift(next);
    };
    const change = Keyboard.addListener('keyboardWillChangeFrame', (e) => {
      const overlap = Math.max(Dimensions.get('screen').height - e.endCoordinates.screenY, 0);
      follow(overlap, e.duration);
      if (overlap > 0) onShowRef.current?.();
    });
    const hide = Keyboard.addListener('keyboardWillHide', (e) => follow(0, e.duration));
    return () => {
      change.remove();
      hide.remove();
    };
  }, [enabled]);

  return lift;
}
