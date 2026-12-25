/**
 * Where a driver is in running their sent routes — pure helpers, no React, no I/O.
 *
 * A route is a plan: nothing here gates anything. These only answer "which button
 * does the Route section show next?", "which orders does it act on?" and "which of
 * my routes is this?" from the statuses the server already reports per stop.
 */
import type { DriverRoute, DriverRouteStop } from '@/api/types';
import { todayKey } from '@/lib/format';
import { pinOf, type LatLng } from '@/lib/geo';

/** Just the part of a route the stop helpers read. A full `DriverRoute` fits. */
type RouteLike = Pick<DriverRoute, 'stops'> & Partial<Pick<DriverRoute, 'status'>>;

/** The stages of a route run, in the order the driver meets them. */
export type RunStage =
  | 'NOT_STARTED'
  | 'TO_PICKUP'
  | 'AT_PICKUP'
  | 'LOADED'
  | 'DELIVERING'
  | 'DONE';

/** Statuses in which a stop can be driven to and delivered. */
export const DELIVERABLE: readonly string[] = ['EN_ROUTE_TO_DELIVERY', 'AT_DELIVERY'];

function bySeq(stops: DriverRouteStop[]): DriverRouteStop[] {
  return [...stops].sort((a, b) => a.seq - b.seq);
}

/**
 * The stops collected at the shared pickup (route.start), in sequence. An
 * order whose sender pin cannot be plotted (UNKNOWN) is counted in, because
 * leaving it out would strand it; ELSEWHERE orders are collected as normal jobs.
 */
export function pickupList(route: RouteLike): DriverRouteStop[] {
  return bySeq(route.stops).filter(
    (s) => s.pickupMode === 'START' || s.pickupMode === 'UNKNOWN',
  );
}

/** The pin the server judges each kind of arrival on. */
export const senderPin = (s: DriverRouteStop): LatLng | null => pinOf(s.sender.lat, s.sender.lng);
export const receiverPin = (s: DriverRouteStop): LatLng | null =>
  s.pin === undefined ? pinOf(s.lat, s.lng) : s.pin;

/**
 * Which stage the run is in, read from the stops' statuses.
 *
 * Arrival is geofenced per order, so one stop can be refused (an UNKNOWN
 * sender pin always is) and stay EN_ROUTE_TO_PICKUP while the rest arrived.
 * The run is at the pickup as soon as any pickup-list stop got there — the
 * stragglers keep their own Arrived button — rather than holding every other
 * order back behind the one refused.
 *
 * Dispatch can add orders to a route that is already running, so the stage says
 * what is left to COLLECT first, and parcels may be on board in every stage but the
 * last. NOT_STARTED and TO_PICKUP must therefore offer Start deliveries too when
 * something is loaded, and `pickupStarted` tells an added order from a fresh route.
 *
 * A route the server closed is DONE whatever its stops say: an order restarted
 * afterwards is no longer this route's work.
 */
export function stageOf(route: RouteLike): RunStage {
  if (route.status === 'COMPLETED') return 'DONE';

  const pickup = pickupList(route);
  if (pickup.some((s) => s.status === 'ASSIGNED')) return 'NOT_STARTED';
  if (pickup.some((s) => s.status === 'AT_PICKUP')) return 'AT_PICKUP';
  if (pickup.some((s) => s.status === 'EN_ROUTE_TO_PICKUP')) return 'TO_PICKUP';
  if (route.stops.some((s) => s.status === 'PICKED_UP')) return 'LOADED';
  if (route.stops.some((s) => s.status !== 'DELIVERED')) return 'DELIVERING';
  return 'DONE';
}

/** The consignment ids of the stops currently in `status`, in the order given. */
export function idsInStatus(stops: DriverRouteStop[], status: string): string[] {
  return stops.filter((s) => s.status === status).map((s) => s.consignmentId);
}

/**
 * The stop to drive to next: the first by sequence that is out for delivery
 * or already arrived; failing that the first not yet delivered; else null.
 * A suggestion only — the driver may deliver in any order.
 */
export function nextStop(route: RouteLike | null | undefined): DriverRouteStop | null {
  if (!route || route.status === 'COMPLETED') return null;
  const stops = bySeq(route.stops);
  return (
    stops.find((s) => DELIVERABLE.includes(s.status)) ??
    stops.find((s) => s.status !== 'DELIVERED') ??
    null
  );
}

/* ---------------------------------------------------------- several routes */

/** By day, then number: the order dispatch planned them in. */
function byNumber(a: DriverRoute, b: DriverRoute): number {
  if (a.routeDate !== b.routeDate) return a.routeDate < b.routeDate ? -1 : 1;
  return a.routeNo - b.routeNo;
}

/** Closed on the server, or every stop delivered and the server not caught up yet. */
export function isFinished(route: DriverRoute): boolean {
  return stageOf(route) === 'DONE';
}

/** The unfinished routes, by day and number. */
export function openRoutes(routes: readonly DriverRoute[]): DriverRoute[] {
  return routes.filter((r) => !isFinished(r)).sort(byNumber);
}

/** For the list: unfinished first, finished at the bottom. */
export function sortedRoutes(routes: readonly DriverRoute[]): DriverRoute[] {
  return [...openRoutes(routes), ...routes.filter(isFinished).sort(byNumber)];
}

/** The driver has begun it: some stop is past ASSIGNED. */
export function hasStarted(route: RouteLike): boolean {
  return route.stops.some((s) => s.status !== 'ASSIGNED');
}

/**
 * The shared pickup has been begun, so orders still to start there were added later. A stop
 * collected elsewhere says nothing about it: that order can be on its way before the route is.
 */
export function pickupStarted(route: RouteLike): boolean {
  return pickupList(route).some((s) => s.status !== 'ASSIGNED');
}

/** Stops still to deliver. One whose delivery proof waits on this phone is done. */
export function stopsLeft(route: RouteLike, queuedIds: ReadonlySet<string>): number {
  return route.stops.filter(
    (s) =>
      s.status !== 'DELIVERED' && !(s.status === 'AT_DELIVERY' && queuedIds.has(s.consignmentId)),
  ).length;
}

/** The route to show first on the map: the one being worked, else the first unfinished. */
export function currentRoute(routes: readonly DriverRoute[]): DriverRoute | null {
  const open = openRoutes(routes);
  return open.find(hasStarted) ?? open[0] ?? null;
}

/**
 * Unfinished routes to ask about before starting this one: already begun, or
 * planned before it. Starting Route 1 while 2 and 3 are untouched asks nothing. What is
 * already begun on this route makes no difference: a new one can hold a job that was.
 */
export function routesBefore(
  route: DriverRoute,
  routes: readonly DriverRoute[],
): DriverRoute[] {
  return openRoutes(routes).filter(
    (r) => r.id !== route.id && (hasStarted(r) || byNumber(r, route) < 0),
  );
}

/** The route that holds an order, for links that carry only the order id. Unfinished first. */
export function routeOfOrder(
  routes: readonly DriverRoute[],
  consignmentId: string,
): DriverRoute | null {
  return (
    sortedRoutes(routes).find((r) => r.stops.some((s) => s.consignmentId === consignmentId)) ?? null
  );
}

/**
 * Every order on an unfinished route — used to keep them out of the jobs list.
 *
 * Not the finished routes: an order dispatch restarted still sits on the one it was
 * delivered on, and hiding it there would leave the driver no way to reach it.
 */
export function routeOrderIds(routes: readonly DriverRoute[]): Set<string> {
  return new Set(openRoutes(routes).flatMap((r) => r.stops.map((s) => s.consignmentId)));
}

// Read and printed in UTC: a calendar date has no zone, so none may shift it.
const SHORT_DATE = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});

/** "Route 2", or "Route 2 · 23 Dec" when its number belongs to another day. */
export function routeTitle(route: Pick<DriverRoute, 'routeNo' | 'routeDate'>): string {
  const name = `Route ${route.routeNo}`;
  if (route.routeDate === todayKey()) return name;
  return `${name} · ${SHORT_DATE.format(new Date(`${route.routeDate}T00:00:00Z`))}`;
}

/** Where the route is collected, in as few words as dispatch gave us. */
export function pickupLabel(route: Pick<DriverRoute, 'start' | 'stops'>): string {
  const pickups = pickupList(route);
  const first = pickups.find((s) => s.pickupMode === 'START') ?? pickups[0];
  return (
    route.start.label?.trim() || first?.sender.line1?.trim() || first?.sender.name?.trim() || 'Pickup'
  );
}
