import { RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { EmptyState, ErrorState, LoadingState } from '@/components/States';
import { Display, Small } from '@/components/Text';
import { useMyRoute } from '@/features/route/queries';
import { RouteSection } from '@/features/route/RouteSection';
import { topBar } from '@/theme/bars';
import { color } from '@/theme/tokens';

/**
 * The Route tab: the planned route dispatch has sent, on a screen of its own.
 *
 * It used to sit under the job list on the Tasks tab. The section itself is
 * unchanged — it reads the same `['route', 'me']` query this screen does, so
 * react-query serves both from one request, and it carries its own scroll and
 * pull-to-refresh. The route's orders stay out of the Tasks tab's Active and
 * Carrying lanes, and a search there still finds them.
 *
 * The file is `routes`, not `route`, so `/routes` cannot clash with the
 * `app/route/` stack of scan, sign and deliver screens.
 */
export default function RouteScreen() {
  const insets = useSafeAreaInsets();
  const { data: route, isLoading, isError, error, refetch, isRefetching } = useMyRoute();
  const hasRoute = Boolean(route && route.stops.length > 0);

  const header = (
    <View style={[topBar.bar, { paddingTop: insets.top + 8 }]}>
      <Display style={topBar.title}>Route</Display>
      <Small style={topBar.subtitle}>
        {hasRoute ? 'Work the stops in the order dispatch planned' : 'Nothing sent yet'}
      </Small>
    </View>
  );

  if (isLoading) {
    return (
      <View style={styles.screen}>
        {header}
        <LoadingState label="Loading your route…" />
      </View>
    );
  }

  // A failed background refresh keeps the route already on screen.
  if (isError && !hasRoute) {
    return (
      <View style={styles.screen}>
        {header}
        <ErrorState error={error} onRetry={() => void refetch()} />
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      {header}

      {hasRoute ? (
        // Own scroll and pull-to-refresh, so it takes the whole height.
        <RouteSection style={styles.section} />
      ) : (
        <ScrollView
          contentContainerStyle={[styles.empty, { paddingBottom: insets.bottom + 24 }]}
          refreshControl={
            <RefreshControl
              refreshing={isRefetching}
              onRefresh={() => void refetch()}
              tintColor={color.primary}
              colors={[color.primary]}
            />
          }
        >
          <EmptyState
            icon="truck"
            title="No route yet"
            message="When dispatch sends you a route, its stops appear here."
          />
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: color.bgCanvas },
  // The top bar already draws the line above it.
  section: { flex: 1, borderTopWidth: 0 },
  empty: { flexGrow: 1 },
});
