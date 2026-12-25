import { useCallback, useEffect, useState } from 'react';
import * as Location from 'expo-location';

import type { TapFix } from '@/api/types';
import { showDialog, type DialogAction } from '@/components/Dialog';
import { asTapFix, tapFix } from '@/features/location/tracking';
import { env } from '@/lib/env';
import {
  allowedMetres,
  DEFAULT_ARRIVAL_RADIUS_M,
  distanceMetres,
  MAX_ARRIVAL_M,
  type LatLng,
} from '@/lib/geo';
import { callNumber } from '@/lib/navigate';
import { mainNumber } from './orderNumber';
import { useMe } from './queries';

/**
 * Whether the driver is close enough to the stop to mark arrival.
 *
 * Only a preview of the server's rule — the server refuses AT_PICKUP /
 * AT_DELIVERY from a driver outside the radius whatever this says. It exists so
 * the button can explain itself instead of the driver finding
 * out from an error, and so it unlocks by itself as they pull in.
 */
export type ArrivalGate =
  /** Not an arrival step, or demo mode: no rule applies. */
  | { state: 'off' }
  /** The stop has no map pin, so only dispatch can mark it. */
  | { state: 'no-pin' }
  /** This phone has not read the job yet, so it cannot tell whether there is a pin. */
  | { state: 'pin-unread' }
  /** Waiting for the first fix. */
  | { state: 'locating' }
  | { state: 'far'; distanceM: number; allowedM: number }
  | { state: 'near'; distanceM: number };

function judge(stop: LatLng, fix: TapFix, radiusM: number): ArrivalGate {
  const distanceM = distanceMetres(stop, fix);
  const allowedM = allowedMetres(radiusM, fix.accuracyM);
  return distanceM <= allowedM ? { state: 'near', distanceM } : { state: 'far', distanceM, allowedM };
}

/**
 * The same check for a tap that covers many orders, or one with no gate on the screen:
 * a position taken now, and each stop judged on its own pin, as the server does.
 *
 * It has to be right here. The tap may only reach the server hours later, when a refusal
 * finds the driver somewhere else.
 */
export async function checkArrival<T>(
  stops: readonly T[],
  pin: (stop: T) => LatLng | null,
  radiusM: number,
): Promise<{ fix?: TapFix; near: T[]; away: { stop: T; gate: ArrivalGate }[] }> {
  const fix = await tapFix();
  const judged = stops.map((stop) => {
    const at = pin(stop);
    const gate: ArrivalGate = !at
      ? { state: 'no-pin' }
      : !fix
        ? { state: 'locating' }
        : judge(at, fix, radiusM);
    return { stop, gate };
  });
  return {
    fix,
    near: judged.filter((j) => j.gate.state === 'near').map((j) => j.stop),
    away: judged.filter((j) => j.gate.state !== 'near'),
  };
}

export function useArrivalRadius(): number {
  const { data: me } = useMe();
  const r = me?.arrivalRadiusM;
  return typeof r === 'number' && r > 0 ? Math.min(r, MAX_ARRIVAL_M) : DEFAULT_ARRIVAL_RADIUS_M;
}

/**
 * @param active  true only while the next step is "Arrive at …"
 * @param stop    the stop's pin, null when it has none, undefined when that is not known here
 */
export function useArrivalGate(active: boolean, stop: LatLng | null | undefined) {
  const radiusM = useArrivalRadius();

  const enabled = active && !env.demo;
  const lat = stop?.lat;
  const lng = stop?.lng;

  /*
   * Only fix-derived verdicts are state, tagged with the stop and radius they
   * were judged against. Everything else (off, no pin, waiting for a fix) is
   * worked out during render, so a stale verdict for the previous stop is never
   * shown for the next one.
   */
  const key = `${lat},${lng},${radiusM}`;
  const [judged, setJudged] = useState<{ key: string; gate: ArrivalGate } | null>(null);

  const unread = stop === undefined;
  let gate: ArrivalGate;
  if (!enabled) gate = { state: 'off' };
  else if (lat === undefined || lng === undefined) {
    gate = { state: unread ? 'pin-unread' : 'no-pin' };
  } else if (judged?.key === key) gate = judged.gate;
  else gate = { state: 'locating' };

  /*
   * Watched only while it matters. A foreground subscription on top of the
   * shift's background service costs little, and it is gone the moment the
   * driver leaves the screen or marks the arrival.
   */
  useEffect(() => {
    if (!enabled || lat === undefined || lng === undefined) return;

    const pin = { lat, lng };
    const tag = `${lat},${lng},${radiusM}`;
    let cancelled = false;
    let gotLive = false;
    let sub: Location.LocationSubscription | null = null;

    void Location.getLastKnownPositionAsync()
      .then((last) => {
        // A last-known fix only seeds the display; the watcher below replaces it.
        if (!cancelled && !gotLive && last) setJudged({ key: tag, gate: judge(pin, asTapFix(last), radiusM) });
      })
      .catch(() => undefined);

    void Location.watchPositionAsync(
      { accuracy: Location.Accuracy.High, timeInterval: 5000, distanceInterval: 10 },
      (fix) => {
        if (cancelled) return;
        gotLive = true;
        setJudged({ key: tag, gate: judge(pin, asTapFix(fix), radiusM) });
      },
    )
      .then((s) => {
        if (cancelled) s.remove();
        else sub = s;
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      sub?.remove();
    };
  }, [enabled, lat, lng, radiusM]);

  /**
   * Judged again on a fix taken at the moment of the tap. The step carries that fix,
   * so the server measures the same position this did.
   */
  const confirm = useCallback(async (): Promise<{ verdict: ArrivalGate; fix?: TapFix }> => {
    if (!enabled) return { verdict: { state: 'off' } };
    if (lat === undefined || lng === undefined) {
      return { verdict: { state: unread ? 'pin-unread' : 'no-pin' } };
    }
    const fix = await tapFix();
    if (!fix) return { verdict: { state: 'locating' } };
    const verdict = judge({ lat, lng }, fix, radiusM);
    setJudged({ key: `${lat},${lng},${radiusM}`, gate: verdict });
    return { verdict, fix };
  }, [enabled, unread, lat, lng, radiusM]);

  return { gate, radiusM, confirm };
}

/** Why an arrival cannot be marked. Moved here from the job screen: the route screens say it too. */
export function arrivalMessage(gate: ArrivalGate, stopName: string): string {
  switch (gate.state) {
    case 'far':
      return (
        `You are not at the ${stopName} (${Math.round(gate.distanceM)} m away) yet. You can mark arrival once you get there. ` +
        'If you are already there and it will not let you, call dispatch to mark it.'
      );
    case 'no-pin':
      return (
        `This ${stopName} has no map pin, so your arrival cannot be checked. ` +
        'Call dispatch to mark it.'
      );
    case 'pin-unread':
      return (
        `The map pin of this ${stopName} is not on this phone yet, so your arrival cannot be ` +
        'checked. Try again when you have signal, or call dispatch to mark it.'
      );
    case 'locating':
      return (
        'Your location could not be found. Make sure location is on and try again, ' +
        'or call dispatch to mark it.'
      );
    default:
      return '';
  }
}

/**
 * Tell the driver which orders were not marked as arrived, and why.
 *
 * `asked` is how many the tap was for. One refused out of twenty-five is named, or the driver
 * reads that he has not arrived at all.
 */
export function showNotArrived(
  away: readonly { stop: Parameters<typeof mainNumber>[0]; gate: ArrivalGate }[],
  stopName: string,
  asked: number,
): Promise<string | null> {
  const [first] = away;
  if (!first) return Promise.resolve(null);

  // No position is one problem, however many orders it holds up. It hides behind an order without
  // a pin, which is refused without looking at the position.
  const lost = away.find(({ gate }) => gate.state === 'locating');
  const single = lost ?? (asked === 1 ? first : null);
  const marked = asked - away.length;

  const lines = away.slice(0, 6).map(({ stop, gate }) => {
    const why = gate.state === 'far' ? `${Math.round(gate.distanceM)} m away` : 'no map pin';
    return `• ${mainNumber(stop)}: ${why}`;
  });
  if (away.length > lines.length) lines.push(`…and ${away.length - lines.length} more.`);
  if (marked > 0) lines.push(`\nThe other ${marked} ${marked === 1 ? 'is' : 'are'} marked.`);

  return showDialog({
    title: lost
      ? 'Location not found'
      : single
        ? 'Not at the stop yet'
        : `${away.length} ${away.length === 1 ? 'order is' : 'orders are'} not marked as arrived`,
    tone: 'warn',
    icon: 'map-pin',
    message: single ? arrivalMessage(single.gate, stopName) : lines.join('\n'),
    actions: dispatchActions(),
  });
}

/** "Call dispatch" first when a number is set, always with a way out. */
export function dispatchActions(): DialogAction[] {
  const close: DialogAction = { label: 'OK', style: 'cancel' };
  if (!env.dispatchPhone) return [close];
  return [
    {
      label: 'Call dispatch',
      style: 'primary',
      onPress: () => callNumber(env.dispatchPhone, 'dispatch'),
    },
    close,
  ];
}
