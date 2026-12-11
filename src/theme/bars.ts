import { StyleSheet } from 'react-native';

import { color, radius } from './tokens';

/**
 * The top bar every tab shares: white with a hairline, as the app has always
 * had, plus a faint shadow so it stays distinct from the phone's own status bar.
 *
 * Screens add `paddingTop: insets.top + n` themselves.
 */
export const topBar = StyleSheet.create({
  bar: {
    backgroundColor: color.surface,
    paddingHorizontal: 18,
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: color.line,
    zIndex: 2,
    shadowColor: color.ink,
    shadowOpacity: 0.05,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  title: { fontSize: 20 },
  subtitle: { color: color.muted, marginTop: 2 },
  /** A round button on the bar: search, filter. */
  iconButton: {
    width: 40,
    height: 40,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: color.surfaceSoft,
    borderWidth: 1,
    borderColor: color.line,
  },
});
