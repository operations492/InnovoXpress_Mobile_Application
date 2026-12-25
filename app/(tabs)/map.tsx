import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQueries } from '@tanstack/react-query';
import {
  MapView,
  Marker,
  Polyline,
  PROVIDER_DEFAULT,
  type MapViewHandle,
  type Region,
} from '@/components/maps';

import { getTask } from '@/api/endpoints';
import type { DriverRoute, DriverRouteStop, TaskDetail } from '@/api/types';
import { Icon } from '@/components/Icon';
import { EmptyState, ErrorState, LoadingState } from '@/components/States';
import { Body, Display, Tiny } from '@/components/Text';
import { withQueuedStatus } from '@/features/pod/queuedStatus';
import { usePendingProofIds, useQueuedStatuses } from '@/features/pod/usePendingProof';
import { RUN_GC_MS, useMyRoutes } from '@/features/route/queries';
import {
  currentRoute,
  nextStop,
  openRoutes,
  pickupList,
  routeOrderIds,
  routeTitle,
  stopsLeft,
} from '@/features/route/routeRun';
import { mainNumber, secondNumber } from '@/features/tasks/orderNumber';
import { isPickupDone, STATUS_LABELS } from '@/features/tasks/statusFlow';
import { keys, useMyTasks } from '@/features/tasks/queries';
import { useNow } from '@/lib/clock';
import { formatWindow } from '@/lib/format';
import { openNavigation } from '@/lib/navigate';
import { topBar } from '@/theme/bars';
import { color, font, radius, shadow } from '@/theme/tokens';

/**
 * The whole run on one map.
 *
 * Coordinates only exist on the DETAIL endpoint — the driver's list projection
 * omits them — so this fans out one read per job. That is deliberate rather than
 * wasteful: the reads are cached under the same keys the Task screen uses, so
 * opening a job from here is instant, and a driver's run is a handful of stops,
 * not a page of them.
 *
 * ## What this screen is FOR
 *
 * One question: where do I go next, and what do I do when I get there. Every
 * decision below follows from that.
 *
 * It shows ONE pin per job — the end the driver is heading to now, not both ends
 * of every job. Before the pickup proof that is the sender; after it, the
 * receiver. Drawing both would double the pins and put half of them at places
 * the driver has already been or has no reason to visit yet.
 *
 * ## Route mode
 *
 * When dispatch has SENT the driver planned routes, the orders of every
 * unfinished one leave the one-pin-per-job layer. One route is drawn at a time,
 * and a chip per route in the header switches between them: the shared pickup as
 * a "P" pin, one pin per drop numbered with its place in the sequence (done
 * grey, the next one highlighted, the rest in the delivery colour), and the
 * saved road line — or, when the plan has none, dashed straight segments in
 * sequence order, dashed because they are not roads. Every other job keeps its
 * usual pin, and so does an order of the drawn route collected away from the
 * shared pickup until it is on board — the route layer has no pin for its sender.
 * The sequence is a suggestion, so nothing here stops a driver from opening any
 * stop.
 */

/**
 * Collect or drop — the only distinction that changes what the driver does on
 * arrival.
 *
 * Green and red, and the same two on the pins as in the header, so the legend
 * teaches the map rather than sitting beside it.
 *
 * A pin carries ONE meaning: what the stop is. Nothing else is allowed to
 * repaint or outline it, because a late collection tinted red would simply read
 * as a delivery. Lateness is said in words on the card instead — "Late · 09:00
 * → 11:00" — where it cannot be confused with a category.
 */
const KIND = {
  pick: {
    label: 'P',
    color: color.success,
    soft: color.successSoft,
    text: color.successText,
    /*
     * "Collect from", not "Pickup". The word on the pin has to survive being
     * read at a junction by someone whose first language may not be English, and
     * a verb says what to do where a noun only names a category.
     */
    verb: 'Collect from',
    legend: 'Collect',
  },
  drop: {
    label: 'D',
    color: color.danger,
    soft: color.dangerSoft,
    text: color.dangerText,
    verb: 'Deliver to',
    legend: 'Deliver',
  },
};

type Kind = keyof typeof KIND;

interface Stop {
  id: string;
  /** The order's main number, as shown everywhere else. */
  number: string;
  status: TaskDetail['status'];
  kind: Kind;
  name: string;
  line: string;
  window: string;
  late: boolean;
  coordinate: { latitude: number; longitude: number };
}

/** Route pins: done recedes, sent or not, the next stop stands out, the rest read as drops. */
const ROUTE_PIN = {
  done: color.muted,
  sending: color.muted,
  next: color.primary,
  rest: KIND.drop.color,
} as const;

type RouteState = keyof typeof ROUTE_PIN;

/** Statuses before the pickup proof — the goods are still at the sender. */
const NOT_COLLECTED: ReadonlySet<string> = new Set([
  'ASSIGNED',
  'EN_ROUTE_TO_PICKUP',
  'AT_PICKUP',
]);

interface RoutePin {
  stop: DriverRouteStop;
  state: RouteState;
  coordinate: { latitude: number; longitude: number };
}

/** What to call the state of a route stop. */
function stopLabel(stop: DriverRouteStop, state: RouteState): string {
  if (state === 'sending') return 'Sending';
  return STATUS_LABELS[stop.status as TaskDetail['status']] ?? stop.status;
}

export default function MapScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const mapRef = useRef<MapViewHandle>(null);
  const now = useNow();

  /*
   * Card width follows the screen instead of being a fixed 236.
   *
   * On a 320dp phone a fixed card left almost no map visible beside it; on a
   * tablet it looked like a stamp. Reading from `useWindowDimensions` also means
   * this re-runs on rotation, which a constant cannot. Clamped at both ends so
   * the card never becomes unreadably narrow or absurdly wide.
   */
  const { width: screenW } = useWindowDimensions();
  const cardWidth = Math.round(Math.min(280, Math.max(210, screenW * 0.68)));

  const { data: tasks, isLoading: listLoading, isError, error, refetch } = useMyTasks(false);

  // Route mode only while a sent route is unfinished; a failed route read simply
  // leaves the map as it always was.
  const { data: myRoutes, isLoading: routeLoading } = useMyRoutes();
  const open = useMemo(() => openRoutes(myRoutes ?? []), [myRoutes]);
  // Delivered, with the proof still on the phone: nothing to drive to any more.
  const queuedIds = usePendingProofIds();
  const [pickedRouteId, setPickedRouteId] = useState<string | null>(null);
  // The route the driver tapped, until it is finished; else the one being worked.
  const route =
    open.find((r) => r.id === pickedRouteId) ??
    currentRoute(open.filter((r) => stopsLeft(r, queuedIds) > 0)) ??
    currentRoute(open);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const drawRoute = (routeId: string) => {
    setPickedRouteId(routeId);
    setSelectedId(null);
  };

  // Orders of EVERY unfinished route get no job pin — and no detail read either,
  // which on a 25-drop route is most of the fan-out. The routes that are not drawn
  // count too, or their stops would cover the drawn one as loose jobs. The
  // exception is an order of the drawn route collected somewhere other than its
  // shared pickup (ELSEWHERE) that is not on board yet: the route layer has no pin
  // for its sender, so it keeps its usual "Collect from" job pin until picked up.
  const routeIds = useMemo(() => {
    const ids = routeOrderIds(open);
    for (const s of route?.stops ?? []) {
      if (s.pickupMode === 'ELSEWHERE' && NOT_COLLECTED.has(s.status)) {
        ids.delete(s.consignmentId);
      }
    }
    return ids;
  }, [open, route]);
  const left = useMemo(
    () => (tasks ?? []).filter((t) => !queuedIds.has(t.id)),
    [tasks, queuedIds],
  );
  const jobTasks = useMemo(() => left.filter((t) => !routeIds.has(t.id)), [left, routeIds]);

  const details = useQueries({
    queries: jobTasks.map((t) => ({
      queryKey: keys.task(t.id),
      queryFn: () => getTask(t.id),
      staleTime: 60_000,
      gcTime: RUN_GC_MS,
    })),
  });

  const queued = useQueuedStatuses();
  const loaded = details.flatMap((d) =>
    d.data ? [withQueuedStatus(d.data, queued.get(d.data.id))] : [],
  );
  const loading = listLoading || details.some((d) => d.isLoading);

  /** The stop the driver is heading to next on each job — not both ends of each. */
  const stops = useMemo<Stop[]>(
    () =>
      loaded
        .map((task): Stop | null => {
          const goingToDelivery = isPickupDone(task.status);
          const end = goingToDelivery ? task.receiver : task.sender;
          if (end.lat == null || end.lng == null) return null;

          // The deadline that applies to the leg being driven, not the job's
          // outer span — a driver on the pickup leg is judged on the pickup.
          const due = goingToDelivery ? task.deliverBefore : task.pickupBefore;

          return {
            id: task.id,
            number: mainNumber(task),
            status: task.status,
            kind: goingToDelivery ? 'drop' : 'pick',
            name: end.name,
            line: `${end.line1}, ${end.city}`,
            window: goingToDelivery
              ? formatWindow(task.deliverAfter, task.deliverBefore)
              : formatWindow(task.pickupAfter, task.pickupBefore),
            late: new Date(due).getTime() < now,
            coordinate: { latitude: end.lat, longitude: end.lng },
          };
        })
        .filter((s): s is Stop => s !== null),
    [loaded, now],
  );

  const counts = useMemo(
    () => ({
      pick: stops.filter((s) => s.kind === 'pick').length,
      drop: stops.filter((s) => s.kind === 'drop').length,
      late: stops.filter((s) => s.late).length,
    }),
    [stops],
  );

  /** The route's shared pickup, when its coordinate is usable. */
  const routeStart = useMemo(() => {
    if (!route || !Number.isFinite(route.start.lat) || !Number.isFinite(route.start.lng)) {
      return null;
    }
    return { latitude: route.start.lat, longitude: route.start.lng };
  }, [route]);

  /** One pin per route drop that has a coordinate, in sequence order. */
  const routePins = useMemo<RoutePin[]>(() => {
    if (!route) return [];
    const nextId =
      nextStop({ ...route, stops: route.stops.filter((s) => !queuedIds.has(s.consignmentId)) })
        ?.consignmentId ?? null;
    return [...route.stops]
      .sort((a, b) => a.seq - b.seq)
      .map((stop): RoutePin | null => {
        if (stop.lat == null || stop.lng == null) return null;
        return {
          stop,
          state:
            stop.status === 'DELIVERED'
              ? 'done'
              : queuedIds.has(stop.consignmentId)
                ? 'sending'
                : stop.consignmentId === nextId
                  ? 'next'
                  : 'rest',
          coordinate: { latitude: stop.lat, longitude: stop.lng },
        };
      })
      .filter((p): p is RoutePin => p !== null);
  }, [route, queuedIds]);

  /**
   * The saved road line when the plan has one (`[lat, lng]` pairs, as the
   * backend stores it), else straight segments start → drops in sequence.
   */
  const routePath = useMemo(() => {
    if (!route) return null;
    if (route.line && route.line.length >= 2) {
      return {
        road: true,
        coordinates: route.line.map(([lat, lng]) => ({ latitude: lat, longitude: lng })),
      };
    }
    const coordinates = [
      ...(routeStart ? [routeStart] : []),
      ...routePins.map((p) => p.coordinate),
    ];
    return coordinates.length >= 2 ? { road: false, coordinates } : null;
  }, [route, routeStart, routePins]);

  const selected = routePins.find((p) => p.stop.consignmentId === selectedId) ?? null;

  /** Frames every stop. Recomputed from the stops so "Show all" always fits them. */
  const region = useMemo<Region | null>(() => {
    const points = [
      ...stops.map((s) => s.coordinate),
      ...(routeStart ? [routeStart] : []),
      ...routePins.map((p) => p.coordinate),
    ];
    if (points.length === 0) return null;

    const lats = points.map((p) => p.latitude);
    const lngs = points.map((p) => p.longitude);
    const minLat = Math.min(...lats);
    const maxLat = Math.max(...lats);
    const minLng = Math.min(...lngs);
    const maxLng = Math.max(...lngs);

    return {
      latitude: (minLat + maxLat) / 2,
      longitude: (minLng + maxLng) / 2,
      // A floor on the span so one stop, or two in the same block, does not zoom
      // in to a texture-less grey square.
      latitudeDelta: Math.max((maxLat - minLat) * 1.5, 0.03),
      longitudeDelta: Math.max((maxLng - minLng) * 1.5, 0.03),
    };
  }, [stops, routeStart, routePins]);

  /*
   * `initialRegion` only applies on mount, so a route that arrives after the map
   * is already up (or another one the driver switched to) is framed once here.
   * Refetches of the same route never move the map under the driver.
   */
  const framedRouteId = useRef<string | null>(null);
  useEffect(() => {
    if (!route || !region || framedRouteId.current === route.id) return;
    framedRouteId.current = route.id;
    mapRef.current?.animateToRegion(region, 350);
  }, [route, region]);

  const header = (
    <View style={[topBar.bar, styles.head, { paddingTop: insets.top + 8 }]}>
      <Display style={topBar.title}>My run</Display>
      {/*
        Counted in the two words that mean something on arrival, rather than "5
        stops with map pins" — which tells a driver nothing they can act on.
      */}
      <View style={styles.legend}>
        {!route || counts.pick > 0 ? <LegendChip kind="pick" count={counts.pick} /> : null}
        {!route || counts.drop > 0 ? <LegendChip kind="drop" count={counts.drop} /> : null}
        {open.map((r) => (
          <RouteChip
            key={r.id}
            route={r}
            drawn={r.id === route?.id}
            onPress={open.length > 1 ? () => drawRoute(r.id) : undefined}
          />
        ))}
        {counts.late > 0 ? (
          <View style={[styles.chip, styles.lateChip]}>
            <Icon name="alert-triangle" size={12} color={color.warn} />
            <Tiny style={styles.lateChipText} numberOfLines={1}>
              {counts.late} late
            </Tiny>
          </View>
        ) : null}
      </View>
    </View>
  );

  // Only when there is nothing to show: a failed poll must not take the route away.
  if (isError && !tasks && !route) {
    return (
      <View style={styles.screen}>
        {header}
        <ErrorState error={error} onRetry={() => void refetch()} />
      </View>
    );
  }

  if ((loading || routeLoading) && stops.length === 0 && !route) {
    return (
      <View style={styles.screen}>
        {header}
        <LoadingState label="Plotting your stops…" />
      </View>
    );
  }

  if (!region) {
    return (
      <View style={styles.screen}>
        {header}
        <EmptyState
          icon="map"
          title={left.length > 0 ? 'No stops to plot' : 'Nothing on your run'}
          message={
            left.length > 0
              ? 'None of your open jobs have map pins yet. Open a job and use Navigate — it falls back to the address.'
              : 'Jobs appear here as soon as dispatch assigns them to you.'
          }
        />
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      {header}

      <MapView
        ref={mapRef}
        provider={PROVIDER_DEFAULT}
        style={styles.map}
        initialRegion={region}
        showsUserLocation
        showsMyLocationButton
      >
        {/* The route line first, so every pin sits on top of it. */}
        {routePath ? (
          <Polyline
            coordinates={routePath.coordinates}
            strokeColor={color.primary}
            strokeWidth={routePath.road ? 4 : 3}
            // Dashed only when it is the straight-line fallback: solid would
            // imply a road that is not there.
            lineDashPattern={routePath.road ? undefined : [8, 8]}
          />
        ) : null}
        {route && routeStart ? (
          <Marker
            key="route-start"
            coordinate={routeStart}
            label={KIND.pick.label}
            pinColor={KIND.pick.color}
            title={route.start.label ? `Pickup · ${route.start.label}` : 'Pickup'}
            // Counts only the orders collected HERE; one picked up elsewhere
            // keeps its own "Collect from" pin.
            description={`Route pickup · ${pickupList(route).length} orders`}
          />
        ) : null}
        {/*
          A route pin selects its stop on the first tap (`onPress`); the callout
          does the same, so a tap that lands on the popup is not lost.
        */}
        {routePins.map((pin) => (
          <Marker
            key={`route-${pin.stop.consignmentId}`}
            coordinate={pin.coordinate}
            label={String(pin.stop.seq)}
            pinColor={ROUTE_PIN[pin.state]}
            title={`${pin.stop.seq}. ${pin.stop.receiverName ?? mainNumber(pin.stop)}`}
            description={`${mainNumber(pin.stop)} · ${stopLabel(pin.stop, pin.state)}`}
            onPress={() => setSelectedId(pin.stop.consignmentId)}
            onCalloutPress={() => setSelectedId(pin.stop.consignmentId)}
          />
        ))}
        {stops.map((stop) => {
          const kind = KIND[stop.kind];
          return (
            <Marker
              key={stop.id}
              coordinate={stop.coordinate}
              label={kind.label}
              pinColor={kind.color}
              title={`${kind.verb} ${stop.name}`}
              description={`${stop.line}\n${stop.number} · ${STATUS_LABELS[stop.status]}`}
              onCalloutPress={() => router.push(`/task/${stop.id}`)}
            />
          );
        })}
      </MapView>

      {/*
        One stacked overlay, so "Show all" sits above the cards by LAYOUT rather
        than by a guessed offset. It used to be pinned at `bottom: 186`, a number
        that only held while a card happened to be that tall — turn the OS text
        size up and the button landed on top of the strip.

        `box-none` lets taps fall through the empty area to the map underneath;
        without it this transparent container would swallow every pan and pin
        tap in the bottom third of the screen.
      */}
      <View style={styles.overlay} pointerEvents="box-none">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Show all stops"
          onPress={() => mapRef.current?.animateToRegion(region, 350)}
          style={({ pressed }) => [styles.showAll, pressed ? { opacity: 0.8 } : null]}
          hitSlop={6}
        >
          <Icon name="maximize" size={15} color={color.ink} />
          <Tiny style={styles.showAllText}>Show all</Tiny>
        </Pressable>

        {/*
          A selected route stop takes the place of the job strip until it is
          closed, so the overlay never stacks two rows of cards over the map.
        */}
        {selected ? (
          <RouteStopCard
            stop={selected.stop}
            state={selected.state}
            onClose={() => setSelectedId(null)}
            onNavigate={() =>
              void openNavigation({
                lat: selected.stop.lat,
                lng: selected.stop.lng,
                address: [
                  selected.stop.receiverLine1,
                  selected.stop.receiverCity,
                  selected.stop.receiverProvince,
                ]
                  .filter(Boolean)
                  .join(', '),
                label: selected.stop.receiverName ?? mainNumber(selected.stop),
              })
            }
            onOpen={() => router.push(`/task/${selected.stop.consignmentId}`)}
          />
        ) : stops.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.strip}
            style={styles.stripWrap}
          >
            {stops.map((stop) => (
              <StopCard
                key={stop.id}
                stop={stop}
                width={cardWidth}
                onLocate={() =>
                  mapRef.current?.animateToRegion(
                    {
                      ...stop.coordinate,
                      latitudeDelta: 0.01,
                      longitudeDelta: 0.01,
                    },
                    350,
                  )
                }
                onOpen={() => router.push(`/task/${stop.id}`)}
              />
            ))}
          </ScrollView>
        ) : null}
      </View>
    </View>
  );
}

/**
 * One legend entry, as a self-contained chip.
 *
 * Previously a bare coloured circle beside loose text, which had no padding of
 * its own and sat at whatever height the line box gave it. A chip owns its
 * spacing, so it cannot drift out of line with the one next to it, and it wraps
 * as a single unit when the row runs out of width.
 */
function LegendChip({ kind, count }: { kind: Kind; count: number }) {
  const k = KIND[kind];
  return (
    <View style={[styles.chip, { backgroundColor: k.soft }]}>
      <View style={[styles.chipPin, { backgroundColor: k.color }]}>
        <Tiny style={styles.chipPinText} maxFontSizeMultiplier={1}>
          {k.label}
        </Tiny>
      </View>
      <Tiny style={[styles.chipText, { color: k.text }]} numberOfLines={1}>
        {count} to {k.legend.toLowerCase()}
      </Tiny>
    </View>
  );
}

/**
 * One unfinished route, and how far along it is.
 *
 * With several, tapping a chip draws that route and the filled chip is the one on
 * the map. With one there is nothing to choose, so it is not a button.
 */
function RouteChip({
  route,
  drawn,
  onPress,
}: {
  route: DriverRoute;
  drawn: boolean;
  onPress?: () => void;
}) {
  const filled = drawn && onPress !== undefined;
  const { delivered, total } = route.progress;
  const label = `${routeTitle(route)} · ${delivered} of ${total} delivered`;

  const content = (
    <>
      <View style={[styles.chipPin, { backgroundColor: filled ? color.onPrimary : ROUTE_PIN.next }]}>
        <Icon name="truck" size={11} color={filled ? ROUTE_PIN.next : color.onPrimary} />
      </View>
      <Tiny
        style={[styles.routeChipText, filled ? styles.routeChipTextOn : null]}
        numberOfLines={1}
      >
        {label}
      </Tiny>
    </>
  );

  if (!onPress) return <View style={[styles.chip, styles.routeChip]}>{content}</View>;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: drawn }}
      accessibilityLabel={`${label}. Shows this route on the map.`}
      onPress={onPress}
      style={({ pressed }) => [
        styles.chip,
        styles.routeChip,
        styles.routeChipTap,
        filled ? styles.routeChipOn : null,
        pressed && !filled ? styles.routeChipPressed : null,
      ]}
      hitSlop={3}
    >
      {content}
    </Pressable>
  );
}

/**
 * One stop, as a card under the map.
 *
 * The whole card opens the job and a separate button centres the map. That is
 * the reverse of what this screen did before, where tapping centred the map and
 * a LONG PRESS opened the job — a gesture with no affordance, which a driver
 * would have to be told about to ever find.
 */
function StopCard({
  stop,
  width,
  onLocate,
  onOpen,
}: {
  stop: Stop;
  width: number;
  onLocate: () => void;
  onOpen: () => void;
}) {
  const kind = KIND[stop.kind];

  return (
    <View style={[styles.card, { width }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${kind.verb} ${stop.name}, ${stop.number}. Opens the job.`}
        onPress={onOpen}
        style={({ pressed }) => [styles.cardBody, pressed ? styles.cardPressed : null]}
      >
        <View style={styles.cardHead}>
          <View style={[styles.cardPin, { backgroundColor: kind.color }]}>
            <Tiny style={styles.cardPinText} maxFontSizeMultiplier={1}>
              {kind.label}
            </Tiny>
          </View>
          <Tiny style={[styles.cardVerb, { color: kind.text }]} numberOfLines={1}>
            {kind.verb.toUpperCase()}
          </Tiny>
          <Icon name="chevron-right" size={15} color={color.faint} />
        </View>

        <Body style={styles.cardName} numberOfLines={1}>
          {stop.name}
        </Body>
        <Tiny style={styles.cardLine} numberOfLines={1}>
          {stop.line}
        </Tiny>

        <View style={styles.cardFoot}>
          <Icon name="clock" size={12} color={stop.late ? color.warn : color.muted} />
          <Tiny style={[styles.cardWindow, stop.late ? styles.cardLate : null]} numberOfLines={1}>
            {stop.late ? 'Late · ' : ''}
            {stop.window}
          </Tiny>
        </View>
      </Pressable>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Centre the map on ${stop.name}`}
        onPress={onLocate}
        style={({ pressed }) => [styles.locate, pressed ? styles.cardPressed : null]}
        hitSlop={4}
      >
        <Icon name="crosshair" size={14} color={color.primary} />
        <Tiny style={styles.locateText}>Show on map</Tiny>
      </Pressable>
    </View>
  );
}

/**
 * The route stop the driver tapped on the map.
 *
 * Two plain buttons rather than a whole-card press: Navigate hands off to the
 * maps app, Open goes to the job, and a driver should never get one when they
 * meant the other.
 */
function RouteStopCard({
  stop,
  state,
  onClose,
  onNavigate,
  onOpen,
}: {
  stop: DriverRouteStop;
  state: RouteState;
  onClose: () => void;
  onNavigate: () => void;
  onOpen: () => void;
}) {
  const orderNumber = mainNumber(stop);
  const ourNumber = secondNumber(stop);
  const name = stop.receiverName ?? orderNumber;
  const line = [stop.receiverLine1, stop.receiverCity].filter(Boolean).join(', ');
  // Either bound alone is still worth showing ("By 14:00"); formatWindow words it.
  const slot =
    stop.deliverAfter || stop.deliverBefore
      ? formatWindow(stop.deliverAfter, stop.deliverBefore)
      : null;
  const heading =
    state === 'next' ? 'NEXT STOP' : state === 'done' ? 'DELIVERED' : `STOP ${stop.seq}`;

  return (
    <View style={[styles.card, styles.routeCard]}>
      <View style={styles.cardBody}>
        <View style={styles.cardHead}>
          <View style={[styles.cardPin, { backgroundColor: ROUTE_PIN[state] }]}>
            <Tiny style={styles.cardPinText} maxFontSizeMultiplier={1}>
              {stop.seq}
            </Tiny>
          </View>
          <Tiny
            style={[styles.cardVerb, { color: state === 'done' ? color.muted : color.primary }]}
            numberOfLines={1}
          >
            {heading}
          </Tiny>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close this stop"
            onPress={onClose}
            hitSlop={10}
          >
            <Icon name="x" size={16} color={color.muted} />
          </Pressable>
        </View>

        <Body style={styles.cardName} numberOfLines={1}>
          {name}
        </Body>
        {line ? (
          <Tiny style={styles.cardLine} numberOfLines={1}>
            {line}
          </Tiny>
        ) : null}
        <Tiny style={styles.cardLine} numberOfLines={1}>
          {orderNumber} · {stopLabel(stop, state)}
        </Tiny>
        {ourNumber ? (
          <Tiny style={styles.cardSmall} numberOfLines={1}>
            {ourNumber}
          </Tiny>
        ) : null}

        {slot ? (
          <View style={styles.cardFoot}>
            <Icon name="clock" size={12} color={color.muted} />
            <Tiny style={styles.cardWindow} numberOfLines={1}>
              {slot}
            </Tiny>
          </View>
        ) : null}
      </View>

      <View style={styles.routeActions}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Navigate to ${name}`}
          onPress={onNavigate}
          style={({ pressed }) => [styles.routeAction, pressed ? styles.cardPressed : null]}
          hitSlop={4}
        >
          <Icon name="navigation" size={14} color={color.primary} />
          <Tiny style={styles.locateText}>Navigate</Tiny>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Open ${orderNumber}`}
          onPress={onOpen}
          style={({ pressed }) => [
            styles.routeAction,
            styles.routeActionSplit,
            pressed ? styles.cardPressed : null,
          ]}
          hitSlop={4}
        >
          <Icon name="arrow-right" size={14} color={color.primary} />
          <Tiny style={styles.locateText}>Open</Tiny>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: color.bgCanvas },
  head: { gap: 8 },

  // `flexWrap` is the whole responsiveness story here: three chips fit a modern
  // phone, wrap to a second line on a small one or with the OS text size raised,
  // and never push the row past the edge.
  legend: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 7,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    // Padding on the chip, not on its contents — the old version had the circle
    // and the text as loose siblings, so neither owned the spacing and they sat
    // at whatever height the line box happened to give them.
    paddingLeft: 5,
    paddingRight: 10,
    paddingVertical: 4,
    borderRadius: radius.pill,
    // Shrinks rather than overflowing when three chips meet a narrow screen.
    flexShrink: 1,
  },
  chipPin: {
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    // Fixed, because a circle that grows with the OS text size stops being a
    // circle — the glyph inside is capped to match.
    flexShrink: 0,
  },
  chipPinText: {
    color: color.onPrimary,
    fontFamily: font.extrabold,
    fontSize: 10,
    lineHeight: 12,
  },
  chipText: { fontSize: 12, fontFamily: font.bold, flexShrink: 1 },

  lateChip: { backgroundColor: color.warnSoft, paddingLeft: 9 },
  lateChipText: {
    color: color.warn,
    fontFamily: font.bold,
    fontSize: 12,
    flexShrink: 1,
  },

  routeChip: { backgroundColor: color.primarySoft },
  routeChipText: { color: color.primary, fontFamily: font.bold, fontSize: 12, flexShrink: 1 },
  // Taller than the chips that only report, because this one is pressed.
  routeChipTap: { paddingVertical: 7 },
  routeChipOn: { backgroundColor: color.primary },
  routeChipTextOn: { color: color.onPrimary },
  routeChipPressed: { backgroundColor: color.primaryPressed },

  map: { flex: 1 },

  // Anchored to the bottom and laid out as a column, so the button sits above
  // the cards because of the stacking order rather than a magic offset.
  overlay: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  showAll: {
    alignSelf: 'flex-end',
    marginRight: 14,
    marginBottom: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 11,
    paddingVertical: 8,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(255,255,255,0.95)',
    ...shadow.float,
  },
  showAllText: { fontFamily: font.bold, fontSize: 11.5, color: color.ink },

  // flexGrow:0 — a ScrollView is a flex child, and in this column it would
  // otherwise stretch to fill everything above the cards.
  stripWrap: { flexGrow: 0 },
  strip: { paddingHorizontal: 14, paddingBottom: 12, gap: 10 },
  card: {
    backgroundColor: color.surface,
    borderRadius: radius.card,
    borderWidth: 1,
    borderColor: color.line,
    overflow: 'hidden',
    ...shadow.card,
  },
  cardBody: { padding: 12, gap: 2 },
  cardPressed: { backgroundColor: color.surfaceSoft },
  cardHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    marginBottom: 3,
  },
  cardPin: {
    width: 20,
    height: 20,
    borderRadius: 10,
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cardPinText: {
    color: color.onPrimary,
    fontFamily: font.extrabold,
    fontSize: 10,
    lineHeight: 12,
  },
  cardVerb: {
    flex: 1,
    fontFamily: font.extrabold,
    fontSize: 10,
    letterSpacing: 0.6,
  },
  cardName: { fontFamily: font.semibold, fontSize: 14.5, color: color.ink },
  cardLine: { fontSize: 11.5, color: color.muted },
  cardSmall: { fontSize: 10.5, color: color.muted },
  cardFoot: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: 5,
  },
  cardWindow: {
    flex: 1,
    fontFamily: font.mono,
    fontSize: 10.5,
    color: color.muted,
  },
  cardLate: { color: color.warn, fontFamily: font.monoBold },

  locate: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 9,
    borderTopWidth: 1,
    borderTopColor: color.line2,
    backgroundColor: color.primarySoft,
  },
  locateText: { fontFamily: font.bold, fontSize: 11.5, color: color.primary },

  // Full width under the map, like the strip it stands in for.
  routeCard: { marginHorizontal: 14, marginBottom: 12 },
  routeActions: {
    flexDirection: 'row',
    borderTopWidth: 1,
    borderTopColor: color.line2,
    backgroundColor: color.primarySoft,
  },
  routeAction: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 10,
  },
  routeActionSplit: { borderLeftWidth: 1, borderLeftColor: color.line2 },
});
