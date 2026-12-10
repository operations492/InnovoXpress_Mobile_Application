import { useCallback, useEffect, useState } from 'react';
import * as Location from 'expo-location';

import { freshFix } from '@/features/location/tracking';
import { env } from '@/lib/env';
import {
  allowedMetres,
  DEFAULT_ARRIVAL_RADIUS_M,
  distanceMetres,
  MAX_ARRIVAL_M,
  type LatLng,
} from '@/lib/geo';
import { useMe } from './queries';

/**
 * Whether the driver is close enough to the stop to mark arrival.
 *
 * Only a preview of the server's rule — the server refuses AT_PICKUP /
 * AT_DELIVERY from a driver outside the radius whatever this says. It exists so
 * the button can explain itself ("1.4 km away") instead of the driver finding
 * out from an error, and so it unlocks by itself as they pull in.
 */
export type ArrivalGate =
  /** Not an arrival step, or demo mode: no rule applies. */
  | { state: 'off' }
  /** The stop has no map pin, so only dispatch can mark it. */
  | { state: 'no-pin' }
  /** Waiting for the first fix. */
  | { state: 'locating' }
  | { state: 'far'; distanceM: number; allowedM: number }
  | { state: 'near'; distanceM: number };

function judge(stop: LatLng, fix: Location.LocationObject, radiusM: number): ArrivalGate {
  const distanceM = distanceMetres(stop, {
    lat: fix.coords.latitude,
    lng: fix.coords.longitude,
  });
  const allowedM = allowedMetres(radiusM, fix.coords.accuracy);
  return distanceM <= allowedM ? { state: 'near', distanceM } : { state: 'far', distanceM, allowedM };
}

export function useArrivalRadius(): number {
  const { data: me } = useMe();
  const r = me?.arrivalRadiusM;
  return typeof r === 'number' && r > 0 ? Math.min(r, MAX_ARRIVAL_M) : DEFAULT_ARRIVAL_RADIUS_M;
}

/**
 * @param active  true only while the next step is "Arrive at …"
 * @param stop    the stop's pin, or null when it has none
 */
export function useArrivalGate(active: boolean, stop: LatLng | null) {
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

  let gate: ArrivalGate;
  if (!enabled) gate = { state: 'off' };
  else if (lat === undefined || lng === undefined) gate = { state: 'no-pin' };
  else if (judged?.key === key) gate = judged.gate;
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
        if (!cancelled && !gotLive && last) setJudged({ key: tag, gate: judge(pin, last, radiusM) });
      })
      .catch(() => undefined);

    void Location.watchPositionAsync(
      { accuracy: Location.Accuracy.High, timeInterval: 5000, distanceInterval: 10 },
      (fix) => {
        if (cancelled) return;
        gotLive = true;
        setJudged({ key: tag, gate: judge(pin, fix, radiusM) });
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
   * Judged again on a fix taken at the moment of the tap — which is also sent
   * to the server, so the server measures the same position this did.
   */
  const confirm = useCallback(async (): Promise<ArrivalGate> => {
    if (!enabled) return { state: 'off' };
    if (lat === undefined || lng === undefined) return { state: 'no-pin' };
    const fix = await freshFix();
    if (!fix) return { state: 'locating' };
    const verdict = judge({ lat, lng }, fix, radiusM);
    setJudged({ key: `${lat},${lng},${radiusM}`, gate: verdict });
    return verdict;
  }, [enabled, lat, lng, radiusM]);

  return { gate, radiusM, confirm };
}
