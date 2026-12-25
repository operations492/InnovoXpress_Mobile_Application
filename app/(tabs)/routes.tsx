import { useMemo } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { DriverRoute } from '@/api/types';
import { Card } from '@/components/Card';
import { Chip } from '@/components/Chip';
import { Icon } from '@/components/Icon';
import { EmptyState, ErrorState, LoadingState } from '@/components/States';
import { Body, Display, Small } from '@/components/Text';
import { usePendingProofIds } from '@/features/pod/usePendingProof';
import { useMyRoutes } from '@/features/route/queries';
import {
  isFinished,
  pickupLabel,
  routeTitle,
  sortedRoutes,
  stopsLeft,
} from '@/features/route/routeRun';
import { topBar } from '@/theme/bars';
import { color, font } from '@/theme/tokens';

/**
 * The Routes tab: one card per route dispatch has sent, unfinished ones first.
 *
 * A route is worked on its own screen (`app/route/[routeId].tsx`), so two routes
 * can never mix: each keeps its own pickup, scans, signature and progress. A
 * finished one stays at the bottom until the end of the day. The routes' orders
 * stay out of the Tasks tab's Active and Carrying lanes, and a search there still
 * finds them.
 *
 * The file is `routes`, not `route`, so `/routes` cannot clash with the
 * `app/route/` stack of route, scan, sign and deliver screens.
 */
export default function RoutesScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { data, isLoading, isError, error, refetch, isRefetching } = useMyRoutes();
  // Deliveries whose proof still waits on this phone count as done here.
  const queuedIds = usePendingProofIds();

  // A route whose orders were all taken away is about to close: nothing to open.
  const routes = useMemo(
    () => sortedRoutes((data ?? []).filter((r) => r.stops.length > 0)),
    [data],
  );
  const hasRoutes = routes.length > 0;

  const header = (
    <View style={[topBar.bar, { paddingTop: insets.top + 8 }]}>
      <Display style={topBar.title}>Routes</Display>
      <Small style={topBar.subtitle}>{hasRoutes ? 'Tap a route to open it' : 'Nothing sent yet'}</Small>
    </View>
  );

  if (isLoading) {
    return (
      <View style={styles.screen}>
        {header}
        <LoadingState label="Loading your routes…" />
      </View>
    );
  }

  // A failed background refresh keeps the routes already on screen.
  if (isError && !hasRoutes) {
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

      <ScrollView
        contentContainerStyle={[
          hasRoutes ? styles.list : styles.empty,
          { paddingBottom: insets.bottom + 24 },
        ]}
        refreshControl={
          <RefreshControl
            refreshing={isRefetching}
            onRefresh={() => void refetch()}
            tintColor={color.primary}
            colors={[color.primary]}
          />
        }
      >
        {hasRoutes ? (
          routes.map((route) => (
            <RouteCard
              key={route.id}
              route={route}
              left={stopsLeft(route, queuedIds)}
              onPress={() =>
                router.push({ pathname: '/route/[routeId]', params: { routeId: route.id } })
              }
            />
          ))
        ) : (
          <EmptyState
            icon="truck"
            title="No route yet"
            message="When dispatch sends you a route, it appears here."
          />
        )}
      </ScrollView>
    </View>
  );
}

function RouteCard({
  route,
  left,
  onPress,
}: {
  route: DriverRoute;
  /** Stops still to deliver. */
  left: number;
  onPress: () => void;
}) {
  const title = routeTitle(route);
  const finished = isFinished(route);
  const total = route.stops.length;
  const pickup = `Pickup: ${pickupLabel(route)}`;
  const progress = `${total} stop${total === 1 ? '' : 's'} · ${total - left} done`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}${finished ? ', complete' : ''}, ${pickup}, ${progress}`}
      onPress={onPress}
      style={({ pressed }) => (pressed ? styles.pressed : null)}
    >
      <Card style={styles.card}>
        <View style={styles.cardText}>
          <View style={styles.cardHead}>
            <Body style={[styles.cardTitle, finished ? styles.cardTitleDone : null]}>{title}</Body>
            {finished ? <Chip label="Complete" accent={color.success} /> : null}
          </View>
          <Small style={styles.cardPickup} numberOfLines={2}>
            {pickup}
          </Small>
          <Small style={styles.cardProgress}>{progress}</Small>
        </View>
        <Icon name="chevron-right" size={18} color={color.faint} />
      </Card>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: color.bgCanvas },
  list: { padding: 14, gap: 12 },
  empty: { flexGrow: 1 },

  card: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 14 },
  cardText: { flex: 1, gap: 4 },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  cardTitle: { fontFamily: font.bold, fontSize: 16, color: color.ink },
  cardTitleDone: { color: color.muted },
  cardPickup: { color: color.body },
  cardProgress: { fontFamily: font.semibold, color: color.ink },
  pressed: { opacity: 0.7 },
});
