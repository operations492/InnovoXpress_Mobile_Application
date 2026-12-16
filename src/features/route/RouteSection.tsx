import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useRouter } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { DriverRoute, DriverRouteStop, DriverTask, StatusBulkResult } from '@/api/types';
import { PrimaryButton, SecondaryButton } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { showDialog } from '@/components/Dialog';
import { Icon } from '@/components/Icon';
import { messageFor } from '@/components/States';
import { Body, Mono, Small, Tiny } from '@/components/Text';
import { freshFix } from '@/features/location/tracking';
import { usePendingProofIds } from '@/features/pod/usePendingProof';
import { routeKeys, useMyRoute, useStatusBulk } from '@/features/route/queries';
import { idsInStatus, nextStop, pickupList, stageOf, type RunStage } from '@/features/route/routeRun';
import { useChangeStatus } from '@/features/tasks/queries';
import { colorForStatus, STATUS_LABELS } from '@/features/tasks/statusFlow';
import { callNumber, openNavigation } from '@/lib/navigate';
import { color, font, radius } from '@/theme/tokens';

/**
 * The body of the Route tab: the planned route dispatch has sent.
 *
 * A route is a PLAN. Nothing here blocks anything — the sequence is a
 * suggestion, every stop still opens its own job screen, and the server's
 * lifecycle is exactly the one a single job walks. What this section adds is
 * the bulk steps (start, arrive, leave the pickup) for the shared pickup, and
 * the one stop the driver should be looking at next.
 *
 * Self-contained: it reads the same `['route', 'me']` query the Route and Tasks
 * tabs read, so react-query serves all of them from one request.
 */

/** Statuses at which the goods are already in the van, or past it. */
const ON_BOARD = new Set(['PICKED_UP', 'EN_ROUTE_TO_DELIVERY', 'AT_DELIVERY', 'DELIVERED']);

/** Statuses at which a stop can be worked towards its delivery proof. */
const isDeliverable = (status: string) =>
  status === 'EN_ROUTE_TO_DELIVERY' || status === 'AT_DELIVERY';

/*
 * The bulk status type is read off the mutation rather than imported by name,
 * so this file keeps compiling whichever name the shared types settle on.
 */
type BulkVars = Parameters<ReturnType<typeof useStatusBulk>['mutate']>[0];
type BulkStatus = BulkVars['status'];
type TaskStatus = DriverTask['status'];

export function RouteSection({ style }: { style?: StyleProp<ViewStyle> }) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const { data: route, refetch, isRefetching } = useMyRoute();
  const bulk = useStatusBulk();

  // Stops whose proof was captured offline and is still on the phone. The
  // server still has them short of DELIVERED until the outbox sends, so they
  // are skipped when choosing the next stop rather than offered again.
  const queuedIds = usePendingProofIds();

  const next =
    route && route.stops.length > 0
      ? nextStop({ stops: route.stops.filter((s) => !queuedIds.has(s.consignmentId)) })
      : null;
  // Keyed on the stop being looked at; only `mutate` sends anything.
  const arrive = useChangeStatus(next?.consignmentId ?? '');
  // Which stop `arrive` is keyed on now, for an arrival that waited on the GPS.
  // Synced after commit (refs may not be written during render).
  const nextConsignmentId = next?.consignmentId ?? null;
  const nextId = useRef<string | null>(nextConsignmentId);
  useEffect(() => {
    nextId.current = nextConsignmentId;
  }, [nextConsignmentId]);

  // A fix being taken before an arrival is sent (see `sendFreshFix`).
  const [locating, setLocating] = useState(false);
  const locatingRef = useRef(false);

  const view = useMemo(() => {
    if (!route || route.stops.length === 0) return null;

    const stops = [...route.stops].sort((a, b) => a.seq - b.seq);
    const pickups = pickupList(route);
    const byId = new Map(stops.map((s) => [s.consignmentId, s]));

    return {
      stops,
      pickups,
      byId,
      stage: stageOf(route) as RunStage,
      total: stops.length,
      pickedUp: stops.filter((s) => ON_BOARD.has(s.status)).length,
      delivered: stops.filter((s) => s.status === 'DELIVERED').length,
      elsewhere: stops.filter((s) => s.pickupMode === 'ELSEWHERE').length,
      toStart: idsInStatus(pickups, 'ASSIGNED'),
      toArrive: idsInStatus(pickups, 'EN_ROUTE_TO_PICKUP'),
      loaded: idsInStatus(stops, 'PICKED_UP'),
      queued: stops.filter((s) => s.status !== 'DELIVERED' && queuedIds.has(s.consignmentId))
        .length,
      // Every order still at the pickup is inside a signed batch queued on the
      // phone (Finish & sign offline), so there is nothing left to scan here.
      waiting: (() => {
        const atPickup = idsInStatus(pickups, 'AT_PICKUP');
        return atPickup.length > 0 && atPickup.every((id) => queuedIds.has(id));
      })(),
    };
  }, [route, queuedIds]);

  if (!route || !view) return null;

  const open = (id: string) => router.push(`/task/${id}`);

  /**
   * One bulk step over many orders, with whatever the server refused listed
   * rather than swallowed. Partial success is normal here (an order dispatch
   * reassigned a minute ago, say), so `then` still runs when anything moved.
   */
  const runBulk = (ids: string[], status: BulkStatus, then?: () => void) => {
    if (ids.length === 0 || bulk.isPending) return;

    bulk.mutate(
      { ids, status },
      {
        onSuccess: async (result) => {
          if (result.failed.length > 0) {
            await showDialog({
              title:
                result.failed.length === 1
                  ? 'One order was not updated'
                  : `${result.failed.length} orders were not updated`,
              tone: 'warn',
              message: failureMessage(result, view.byId),
            });
          }
          if (result.updated.length > 0) then?.();
        },
        onError: (e) =>
          void showDialog({
            title: 'Could not update the route',
            tone: 'danger',
            message: messageFor(e),
          }),
      },
    );
  };

  /**
   * Arrival is geofenced on the server against the last position it received,
   * and the background service is distance-filtered — a driver parked at the
   * stop may have sent nothing for minutes. Send a fix taken now first, as the
   * job screen does. No fix (GPS off, demo) is not fatal: the server's refusal
   * still reaches the driver. False when another tap is already waiting on one.
   */
  const sendFreshFix = async (): Promise<boolean> => {
    if (locatingRef.current) return false;
    locatingRef.current = true;
    setLocating(true);
    try {
      await freshFix();
    } finally {
      locatingRef.current = false;
      setLocating(false);
    }
    return true;
  };

  const arriveAtPickup = async () => {
    if (view.toArrive.length === 0 || bulk.isPending) return;
    if (!(await sendFreshFix())) return;
    runBulk(view.toArrive, 'AT_PICKUP');
  };

  const navigateToStart = () => void openNavigation(startDestination(route, view.pickups));

  const offerNavigation = async () => {
    const choice = await showDialog({
      title: 'Route started',
      tone: 'info',
      icon: 'navigation',
      message: 'Dispatch can see you are on the way. Open directions to the pickup?',
      actions: [
        { label: 'Navigate to pickup', style: 'primary', value: 'nav' },
        { label: 'Not now', style: 'cancel', value: 'cancel' },
      ],
    });
    if (choice === 'nav') navigateToStart();
  };

  const markArrived = async (stop: DriverRouteStop) => {
    if (arrive.isPending) return;
    if (!(await sendFreshFix())) return;
    // `arrive` follows whichever stop is next; that stop may have moved on while the GPS answered.
    if (nextId.current !== stop.consignmentId) return;
    arrive.mutate(
      { status: 'AT_DELIVERY' },
      {
        onError: (e) =>
          void showDialog({
            title: `Could not update ${stop.orderNo}`,
            tone: 'danger',
            message: messageFor(e),
          }),
        onSettled: () => void queryClient.invalidateQueries({ queryKey: routeKeys.all }),
      },
    );
  };

  const deliver = (stop: DriverRouteStop) =>
    router.push({ pathname: '/route/deliver', params: { id: stop.consignmentId } });

  const navigateToStop = (stop: DriverRouteStop) =>
    void openNavigation({
      lat: stop.lat,
      lng: stop.lng,
      address: receiverAddress(stop),
      label: stop.receiverName ?? stop.orderNo,
    });

  // The next-stop card also shows outside the delivering stage when a stop is
  // already deliverable, so a driver who left one parcel behind is not stuck.
  const showNext = Boolean(
    next && (view.stage === 'DELIVERING' || isDeliverable(next.status)),
  );

  return (
    <View style={[styles.section, style]}>
      <View style={styles.head}>
        <View style={styles.headTitle}>
          <Icon name="truck" size={15} color={color.primary} />
          <Body style={styles.title}>
            Route · {view.total} stop{view.total === 1 ? '' : 's'}
          </Body>
        </View>
        <Tiny style={styles.progress}>
          Picked up {view.pickedUp}/{view.total} · Delivered {view.delivered}/{view.total}
        </Tiny>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 24 }]}
        refreshControl={
          <RefreshControl
            refreshing={isRefetching}
            onRefresh={() => void refetch()}
            tintColor={color.primary}
            colors={[color.primary]}
          />
        }
      >
        <StageBanner
          stage={view.stage}
          busy={bulk.isPending || locating}
          toStart={view.toStart.length}
          toArrive={view.toArrive.length}
          loaded={view.loaded.length}
          elsewhere={view.elsewhere}
          waiting={view.waiting}
          onStart={() => runBulk(view.toStart, 'EN_ROUTE_TO_PICKUP', () => void offerNavigation())}
          onNavigateToStart={navigateToStart}
          onArrive={() => void arriveAtPickup()}
          onScan={() => router.push('/route/scan')}
          onStartDeliveries={() => runBulk(view.loaded, 'EN_ROUTE_TO_DELIVERY')}
        />

        {view.stage === 'DELIVERING' && !next && view.queued > 0 ? (
          <Banner
            icon="upload-cloud"
            title="Proofs waiting to send"
            hint={`${view.queued} proof${view.queued === 1 ? ' is' : 's are'} saved on this phone and will send as soon as you have signal. Nothing else to do here.`}
          />
        ) : null}

        {showNext && next ? (
          <NextStopCard
            stop={next}
            total={view.total}
            arriving={arrive.isPending || locating}
            onNavigate={() => navigateToStop(next)}
            onArrived={() => void markArrived(next)}
            onDeliver={() => deliver(next)}
            onOpen={() => open(next.consignmentId)}
          />
        ) : null}

        <Tiny style={styles.listLabel}>Stops in order</Tiny>
        <View style={styles.list}>
          {view.stops.map((stop, i) => (
            <StopRow
              key={stop.consignmentId}
              stop={stop}
              next={next?.consignmentId === stop.consignmentId}
              queued={stop.status !== 'DELIVERED' && queuedIds.has(stop.consignmentId)}
              last={i === view.stops.length - 1}
              onPress={() => open(stop.consignmentId)}
            />
          ))}
        </View>
      </ScrollView>
    </View>
  );
}

/**
 * The one thing to do next, as one primary button.
 *
 * The stage comes from `stageOf`; the secondary buttons are escape hatches for
 * the cases a plan does not survive contact with (a parcel left behind).
 */
function StageBanner({
  stage,
  busy,
  toStart,
  toArrive,
  loaded,
  elsewhere,
  waiting,
  onStart,
  onNavigateToStart,
  onArrive,
  onScan,
  onStartDeliveries,
}: {
  stage: RunStage;
  busy: boolean;
  toStart: number;
  toArrive: number;
  loaded: number;
  elsewhere: number;
  /** Every AT_PICKUP stop is inside a pickup batch queued on the phone. */
  waiting: boolean;
  onStart: () => void;
  onNavigateToStart: () => void;
  onArrive: () => void;
  onScan: () => void;
  onStartDeliveries: () => void;
}) {
  const elsewhereNote =
    elsewhere > 0
      ? ` ${elsewhere} order${elsewhere === 1 ? ' is' : 's are'} collected elsewhere — open ${elsewhere === 1 ? 'it' : 'them'} from the list.`
      : '';

  if (stage === 'NOT_STARTED') {
    return (
      <Banner
        icon="truck"
        title="Ready to start"
        hint={`${toStart} order${toStart === 1 ? '' : 's'} to collect at the pickup.${elsewhereNote}`}
      >
        <PrimaryButton label="Start route" icon="truck" loading={busy} onPress={onStart} />
      </Banner>
    );
  }

  if (stage === 'TO_PICKUP') {
    return (
      <Banner
        icon="navigation"
        title="On the way to the pickup"
        hint={`Tap Arrived when you reach it — waiting time starts then for all ${toArrive} order${toArrive === 1 ? '' : 's'}.`}
      >
        <PrimaryButton label="Arrived at pickup" icon="map-pin" loading={busy} onPress={onArrive} />
        <SecondaryButton label="Navigate to pickup" icon="navigation" onPress={onNavigateToStart} />
      </Banner>
    );
  }

  if (stage === 'AT_PICKUP') {
    if (waiting) {
      return (
        <Banner
          icon="upload-cloud"
          title="Pickup saved on phone"
          hint="The signed pickup sends as soon as you have signal. Start deliveries appears once it lands."
        />
      );
    }
    return (
      <Banner
        icon="package"
        title="At the pickup"
        hint="Scan each parcel as it goes into the van, then sign once for all of them."
      >
        <PrimaryButton label="Scan & load" icon="maximize" onPress={onScan} />
        {loaded > 0 ? (
          <SecondaryButton
            label={`Start deliveries (${loaded} loaded)`}
            icon="arrow-right"
            onPress={onStartDeliveries}
          />
        ) : null}
        {/* Arrival is geofenced per order; retry the ones the server refused. */}
        {toArrive > 0 ? (
          <SecondaryButton
            label={`Arrived at pickup (${toArrive} left)`}
            icon="map-pin"
            loading={busy}
            onPress={onArrive}
          />
        ) : null}
      </Banner>
    );
  }

  if (stage === 'LOADED') {
    return (
      <Banner
        icon="package"
        title="Loaded"
        hint={`${loaded} order${loaded === 1 ? '' : 's'} on board. Start deliveries as you leave.`}
      >
        <PrimaryButton
          label="Start deliveries"
          icon="arrow-right"
          loading={busy}
          onPress={onStartDeliveries}
        />
      </Banner>
    );
  }

  if (stage === 'DONE') {
    return (
      <Banner
        icon="check-circle"
        title="Route complete"
        hint="Every stop on this route is delivered."
        done
      />
    );
  }

  // DELIVERING: the next-stop card below carries the actions.
  return null;
}

function Banner({
  icon,
  title,
  hint,
  done,
  children,
}: {
  icon: 'truck' | 'navigation' | 'package' | 'check-circle' | 'upload-cloud';
  title: string;
  hint: string;
  done?: boolean;
  children?: ReactNode;
}) {
  return (
    <View style={[styles.banner, done ? styles.bannerDone : null]}>
      <View style={styles.bannerHead}>
        <Icon name={icon} size={16} color={done ? color.success : color.primary} />
        <Body style={[styles.bannerTitle, done ? styles.bannerTitleDone : null]}>{title}</Body>
      </View>
      <Small style={styles.bannerHint}>{hint}</Small>
      {children ? <View style={styles.bannerActions}>{children}</View> : null}
    </View>
  );
}

function NextStopCard({
  stop,
  total,
  arriving,
  onNavigate,
  onArrived,
  onDeliver,
  onOpen,
}: {
  stop: DriverRouteStop;
  total: number;
  arriving: boolean;
  onNavigate: () => void;
  onArrived: () => void;
  onDeliver: () => void;
  onOpen: () => void;
}) {
  const address = receiverAddress(stop);
  const phone = stop.receiverPhone;

  return (
    <View style={styles.next}>
      <View style={styles.nextHead}>
        <SeqBadge seq={stop.seq} active />
        <View style={styles.nextHeadText}>
          <Tiny style={styles.nextLabel}>
            Next stop · {stop.seq} of {total}
          </Tiny>
          <Mono style={styles.nextOrder} numberOfLines={1}>
            {stop.orderNo}
          </Mono>
        </View>
        <Chip
          label={statusLabel(stop.status)}
          accent={colorForStatus(stop.status as TaskStatus)}
          dot
        />
      </View>

      <Body style={styles.nextName} numberOfLines={1}>
        {stop.receiverName ?? 'Receiver'}
      </Body>
      {address ? (
        <Small style={styles.nextAddress} numberOfLines={2}>
          {address}
        </Small>
      ) : null}

      {phone ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Call ${stop.receiverName ?? 'the receiver'}`}
          onPress={() => void callNumber(phone, 'the receiver')}
          hitSlop={6}
          style={({ pressed }) => [styles.call, pressed ? styles.pressed : null]}
        >
          <Icon name="phone" size={14} color={color.primary} />
          <Small style={styles.callText}>{phone}</Small>
        </Pressable>
      ) : null}

      <View style={styles.nextActions}>
        <View style={styles.half}>
          <SecondaryButton label="Navigate" icon="navigation" onPress={onNavigate} />
        </View>
        <View style={styles.half}>
          {stop.status === 'EN_ROUTE_TO_DELIVERY' ? (
            <PrimaryButton label="Arrived" icon="map-pin" loading={arriving} onPress={onArrived} />
          ) : stop.status === 'AT_DELIVERY' ? (
            <PrimaryButton label="Scan to deliver" icon="maximize" onPress={onDeliver} />
          ) : (
            <SecondaryButton label="Open job" icon="chevron-right" onPress={onOpen} />
          )}
        </View>
      </View>
    </View>
  );
}

function StopRow({
  stop,
  next,
  queued,
  last,
  onPress,
}: {
  stop: DriverRouteStop;
  next: boolean;
  /** A proof for this stop is captured but still on the phone. */
  queued?: boolean;
  last: boolean;
  onPress: () => void;
}) {
  const address = receiverAddress(stop);
  const done = stop.status === 'DELIVERED';
  const elsewhere =
    stop.pickupMode === 'ELSEWHERE'
      ? stop.sender.line1 ?? stop.sender.name ?? stop.sender.city ?? 'see the job'
      : null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Stop ${stop.seq}, ${stop.orderNo}, ${statusLabel(stop.status)}`}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        last ? styles.rowLast : null,
        next ? styles.rowNext : null,
        pressed ? styles.rowPressed : null,
      ]}
    >
      <SeqBadge seq={stop.seq} active={next} done={done} />
      <View style={styles.rowText}>
        <Body style={[styles.rowName, done ? styles.rowNameDone : null]} numberOfLines={1}>
          {stop.receiverName ?? stop.orderNo}
        </Body>
        {address ? (
          <Tiny style={styles.rowAddress} numberOfLines={1}>
            {address}
          </Tiny>
        ) : null}
        {elsewhere ? (
          <Tiny style={styles.rowElsewhere} numberOfLines={1}>
            Pickup elsewhere: {elsewhere}
          </Tiny>
        ) : null}
        <View style={styles.rowMeta}>
          <Mono style={styles.rowOrder} numberOfLines={1}>
            {stop.orderNo}
          </Mono>
          <View
            style={[styles.dot, { backgroundColor: colorForStatus(stop.status as TaskStatus) }]}
          />
          <Tiny style={styles.rowStatus} numberOfLines={1}>
            {statusLabel(stop.status)}
          </Tiny>
        </View>
        {queued ? (
          <View style={styles.rowQueued}>
            <Icon name="upload-cloud" size={12} color={color.warn} />
            <Tiny style={styles.rowQueuedText} numberOfLines={1}>
              Proof saved on phone, sending
            </Tiny>
          </View>
        ) : null}
      </View>
      <Icon name="chevron-right" size={16} color={color.faint} />
    </Pressable>
  );
}

function SeqBadge({ seq, active, done }: { seq: number; active?: boolean; done?: boolean }) {
  return (
    <View
      style={[
        styles.seq,
        active ? styles.seqActive : null,
        done ? styles.seqDone : null,
      ]}
    >
      {done ? (
        <Icon name="check" size={13} color={color.successText} />
      ) : (
        <Mono style={[styles.seqText, active ? styles.seqTextActive : null]}>{seq}</Mono>
      )}
    </View>
  );
}

/** The app's own wording for a status, falling back to the raw value for one it does not know. */
function statusLabel(status: string): string {
  return STATUS_LABELS[status as TaskStatus] ?? status;
}

function joinParts(...parts: (string | null | undefined)[]): string {
  return parts.filter((p): p is string => Boolean(p && p.trim())).join(', ');
}

function receiverAddress(stop: DriverRouteStop): string {
  return joinParts(stop.receiverLine1, stop.receiverCity, stop.receiverProvince);
}

/**
 * Where "Navigate to pickup" goes: the route's start pin, described by the
 * sender address of the first order collected there.
 */
function startDestination(route: DriverRoute, pickups: DriverRouteStop[]) {
  const at = pickups.find((s) => s.pickupMode === 'START') ?? pickups[0];
  const label = route.start.label ?? at?.sender.name ?? 'Pickup';
  return {
    lat: route.start.lat,
    lng: route.start.lng,
    address: joinParts(at?.sender.line1, at?.sender.city) || label,
    label,
  };
}

/** The refusals, named by order number — the server leaves it null on a "not yours". */
function failureMessage(result: StatusBulkResult, byId: Map<string, DriverRouteStop>): string {
  const shown = result.failed.slice(0, 6).map((f) => {
    const orderNo = f.orderNo ?? byId.get(f.id)?.orderNo ?? 'An order';
    return `${orderNo}: ${f.message}`;
  });
  const more = result.failed.length - shown.length;

  return [
    `${result.counts.updated} of ${result.counts.requested} updated.`,
    ...shown,
    more > 0 ? `…and ${more} more.` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

const styles = StyleSheet.create({
  section: {
    backgroundColor: color.bgCanvas,
    borderTopWidth: 1,
    borderTopColor: color.line,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 10,
    backgroundColor: color.surface,
    borderBottomWidth: 1,
    borderBottomColor: color.line,
  },
  headTitle: { flexDirection: 'row', alignItems: 'center', gap: 7, flexShrink: 1 },
  title: { fontFamily: font.bold, color: color.ink },
  progress: { fontFamily: font.monoMedium, fontSize: 11, color: color.muted },

  scroll: { flex: 1 },
  content: { padding: 14, gap: 12 },

  banner: {
    padding: 14,
    gap: 6,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: color.primaryBorder,
    backgroundColor: color.primarySoft,
  },
  bannerDone: { borderColor: color.successBorder, backgroundColor: color.successSoft },
  bannerHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  bannerTitle: { fontFamily: font.bold, color: color.primary },
  bannerTitleDone: { color: color.successText },
  bannerHint: { color: color.body, lineHeight: 18 },
  bannerActions: { gap: 8, marginTop: 6 },

  next: {
    padding: 14,
    gap: 6,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: color.line,
    backgroundColor: color.surface,
  },
  nextHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  nextHeadText: { flex: 1 },
  nextLabel: { fontFamily: font.semibold, color: color.muted },
  nextOrder: { fontSize: 12, color: color.body },
  nextName: { fontFamily: font.semibold, color: color.ink, marginTop: 4 },
  nextAddress: { color: color.body },
  call: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', paddingVertical: 2 },
  callText: { color: color.primary, fontFamily: font.semibold },
  nextActions: { flexDirection: 'row', gap: 8, marginTop: 6 },
  half: { flex: 1 },
  pressed: { opacity: 0.7 },

  listLabel: { fontFamily: font.semibold, color: color.muted, marginTop: 2 },
  list: {
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: color.line,
    backgroundColor: color.surface,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: color.line,
  },
  rowLast: { borderBottomWidth: 0 },
  rowNext: { backgroundColor: color.primarySoft },
  rowPressed: { backgroundColor: color.surfaceSoft },
  rowText: { flex: 1, gap: 2 },
  rowName: { fontFamily: font.semibold, color: color.ink },
  rowNameDone: { color: color.muted },
  rowAddress: { color: color.body },
  rowElsewhere: { color: color.warn, fontFamily: font.medium },
  rowMeta: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 1 },
  rowOrder: { fontSize: 11, color: color.muted },
  rowStatus: { fontSize: 11, color: color.muted, flexShrink: 1 },
  rowQueued: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 1 },
  rowQueuedText: { fontSize: 11, color: color.warn, fontFamily: font.medium, flexShrink: 1 },
  dot: { width: 7, height: 7, borderRadius: 4 },

  seq: {
    width: 28,
    height: 28,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: color.line,
    backgroundColor: color.surfaceSoft,
  },
  seqActive: { backgroundColor: color.primary, borderColor: color.primary },
  seqDone: { backgroundColor: color.successSoft, borderColor: color.successBorder },
  seqText: { fontFamily: font.monoBold, fontSize: 12, color: color.body },
  seqTextActive: { color: color.onPrimary },
});
