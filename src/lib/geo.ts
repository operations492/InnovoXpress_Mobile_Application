/**
 * Distance on the ground, and the arrival rule built on it.
 *
 * The SERVER is the authority on arrival — it refuses AT_PICKUP / AT_DELIVERY
 * from a driver who is too far away. This copy exists so the button can say so
 * before the driver taps it, and must stay in step with the backend's
 * `arrivalVerdict` (same allowance, same caps).
 */

export interface LatLng {
  lat: number;
  lng: number;
}

/** Used when the server does not send ARRIVAL_RADIUS_M (an older backend). */
export const DEFAULT_ARRIVAL_RADIUS_M = 300;

/** Never more than this, however weak the GPS fix. */
export const MAX_ARRIVAL_M = 500;

/** The most a poor fix's reported accuracy can add to the radius. */
const MAX_ACCURACY_SLACK_M = 100;

const EARTH_RADIUS_M = 6_371_000;

const rad = (deg: number) => (deg * Math.PI) / 180;

/** Great-circle distance in metres (haversine). */
export function distanceMetres(a: LatLng, b: LatLng): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** A stop with no usable pin: missing, or the 0,0 a failed geocode leaves behind. */
export function pinOf(lat: number | null | undefined, lng: number | null | undefined): LatLng | null {
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat === 0 && lng === 0) return null;
  return { lat, lng };
}

/**
 * How far away still counts as arrived.
 *
 * A weak fix gets the benefit of the doubt — its own reported error, up to
 * 100 m — so a driver at a dock with a ±60 m fix is not refused at 340 m. Capped
 * at 500 m so a terrible fix cannot stretch it further.
 */
export function allowedMetres(radiusM: number, accuracyM: number | null | undefined): number {
  const slack = Math.min(Math.max(accuracyM ?? 0, 0), MAX_ACCURACY_SLACK_M);
  return Math.min(radiusM + slack, MAX_ARRIVAL_M);
}

/** "450 m" under a kilometre, "1.4 km" above. */
export function formatDistance(m: number): string {
  if (m < 1000) return `${Math.max(10, Math.round(m / 10) * 10)} m`;
  return `${(m / 1000).toFixed(m < 10_000 ? 1 : 0)} km`;
}
