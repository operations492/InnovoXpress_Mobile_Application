import { useCallback, useEffect, useState } from 'react';
import { BackHandler, StyleSheet, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SecondaryButton } from '@/components/Button';
import { ScreenHeader } from '@/components/ScreenHeader';
import { EmptyState, ErrorState, LoadingState } from '@/components/States';
import { useMyRoute } from '@/features/route/queries';
import { RouteSection } from '@/features/route/RouteSection';
import { routeTitle } from '@/features/route/routeRun';
import { color } from '@/theme/tokens';

/**
 * One route, opened from the Routes tab or from its push.
 *
 * Everything from here on (scan, sign) is told which route it is for, so a second
 * route arriving can never change the one the driver is working.
 *
 * `scan`, `sign` and `deliver` beside this file are fixed names and win over it.
 */
export default function RouteScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { routeId } = useLocalSearchParams<{ routeId: string }>();
  const { route, isLoading, isError, error, refetch } = useMyRoute(routeId);

  /*
   * Always the Routes tab, for the header's arrow and the phone's own back button.
   *
   * This screen is pushed OUTSIDE the tab group, so popping it lets the group open
   * its first tab and the driver lands on Tasks. `dismissTo` names the destination
   * instead, as the chat thread does.
   */
  const toList = useCallback(() => {
    if (router.canDismiss()) router.dismissTo('/routes');
    else router.replace('/routes');
  }, [router]);

  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        toList();
        return true;
      });
      return () => sub.remove();
    }, [toList]),
  );

  /*
   * A tapped push can get here before the list does: the phone still holds
   * yesterday's answer, in which this route does not exist. Ask once more before
   * saying it is gone. Not after an error, or a phone with no signal would keep
   * asking; that has its own screen with Try again.
   */
  const unknown = !isLoading && !isError && !route;
  const [checkedId, setCheckedId] = useState<string | null>(null);
  useEffect(() => {
    if (!unknown || !routeId) return;
    let live = true;
    void refetch().finally(() => {
      if (live) setCheckedId(routeId);
    });
    return () => {
      live = false;
    };
  }, [unknown, routeId, refetch]);

  let body;
  if (route && route.stops.length > 0) {
    body = <RouteSection key={route.id} routeId={route.id} style={styles.section} />;
  } else if (isLoading || (unknown && routeId && checkedId !== routeId)) {
    body = <LoadingState label="Loading your route…" />;
  } else if (isError && !route) {
    body = <ErrorState error={error} onRetry={() => void refetch()} />;
  } else {
    body = (
      <>
        <EmptyState
          icon="truck"
          title="This route is no longer on your phone"
          message="Dispatch cancelled or changed it, or it was finished on an earlier day. Parcels you still have are on the Tasks tab or on another route."
        />
        <View style={[styles.action, { paddingBottom: insets.bottom + 16 }]}>
          <SecondaryButton label="Back to routes" icon="arrow-left" onPress={toList} />
        </View>
      </>
    );
  }

  return (
    <View style={[styles.screen, { paddingTop: insets.top }]}>
      <ScreenHeader title={route ? routeTitle(route) : 'Route'} onBack={toList} />
      {body}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: color.bgCanvas },
  // The header already draws the line above it.
  section: { flex: 1, borderTopWidth: 0 },
  action: { paddingHorizontal: 18 },
});
