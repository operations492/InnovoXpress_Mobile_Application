import { useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { APP_VERSION, openStorePage } from '@/lib/appUpdate';
import { color, radius } from '@/theme/tokens';
import { PrimaryButton } from './Button';
import { Icon } from './Icon';
import { Body, Display, Small } from './Text';

/**
 * Full-screen and not dismissible, like the location gate: the server refuses
 * every request from this build, so anything behind this screen would only fail.
 * Drawn over the whole app (sign-in included) by the root layout.
 */
export function UpdateRequired() {
  const insets = useSafeAreaInsets();
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  const store = Platform.OS === 'ios' ? 'App Store' : 'Google Play';

  const open = async () => {
    setOpening(true);
    const ok = await openStorePage();
    setOpening(false);
    setFailed(!ok);
  };

  return (
    <View
      style={[
        StyleSheet.absoluteFill,
        styles.screen,
        { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24 },
      ]}
    >
      <View style={styles.badge}>
        <Icon name="download" size={30} color={color.primary} />
      </View>

      <Display style={styles.title}>Update required</Display>
      <Body style={styles.body}>
        This version of the InnovoXpress driver app is no longer supported. Install the latest
        version from {store} to keep working — your jobs and anything waiting to send are kept.
      </Body>

      <View style={styles.actions}>
        <PrimaryButton
          label={`Open ${store}`}
          icon="download"
          loading={opening}
          onPress={() => void open()}
        />
      </View>

      {failed ? (
        <Small style={styles.foot}>
          Could not open {store}. Open it yourself and search for InnovoXpress.
        </Small>
      ) : null}
      <Small style={styles.foot}>Installed version {APP_VERSION}</Small>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    backgroundColor: color.bgCanvas,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
    gap: 14,
    zIndex: 1000,
    elevation: 1000,
  },
  badge: {
    width: 68,
    height: 68,
    borderRadius: radius.card,
    backgroundColor: color.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 6,
  },
  title: { textAlign: 'center' },
  body: { textAlign: 'center', color: color.muted, lineHeight: 21 },
  actions: { alignSelf: 'stretch', marginTop: 10 },
  foot: { textAlign: 'center', color: color.faint, marginTop: 4 },
});
