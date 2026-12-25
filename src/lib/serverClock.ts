/**
 * The time of our server, on a phone whose own clock may be wrong.
 *
 * Waiting is billed from the times this phone sends, so a clock that is two hours behind would
 * turn forty minutes at a stop into none. Every answer of our API carries the server's time in
 * its `Date` header; `api/client.ts` hands it over here. Kept in memory only.
 */

/** A slow answer says too little about the moment it was given. */
const SLOWEST_ANSWER_MS = 10_000;

/** Below this the phone counts as right, and sends its own time. */
const SMALLEST_OFFSET_MS = 30_000;

/** Server time minus phone time, by the newest usable answer. */
let offsetMs = 0;

/** The phone's time when we last looked at it. */
let lastSeen = 0;

/**
 * An earlier time than at the last look: the phone's clock was set back. What we knew was about a
 * clock this phone no longer has, so it is forgotten. Called for every request as well, because
 * one look at the next tap can come too late to tell.
 */
export function checkPhoneClock(): void {
  const now = Date.now();
  if (lastSeen - now > SMALLEST_OFFSET_MS) offsetMs = 0;
  lastSeen = now;
}

/**
 * @param date the `Date` header; the next two are the phone's own time around the request
 * @param mayBeOld the answer may come from a cache. Its date is then too early, never too late, so
 *   it only counts when it puts the phone further behind than we knew.
 */
export function learnServerTime(
  date: string | null,
  sentAt: number,
  receivedAt: number,
  mayBeOld = false,
): void {
  checkPhoneClock();
  const serverMs = Date.parse(date ?? '');
  const tookMs = receivedAt - sentAt;
  // Below zero the phone's clock was set back while the request was on its way.
  if (Number.isNaN(serverMs) || tookMs < 0 || tookMs > SLOWEST_ANSWER_MS) return;
  const found = serverMs - (sentAt + receivedAt) / 2;
  if (!mayBeOld || found > offsetMs) offsetMs = found;
}

/** What to add to the phone's time now. */
export function clockOffset(): number {
  checkPhoneClock();
  return Math.abs(offsetMs) < SMALLEST_OFFSET_MS ? 0 : offsetMs;
}

/** A moment on the phone's clock as our server would write it down. Without one: now, for a tap. */
export function serverTime(phoneMs: number = Date.now(), offset: number = clockOffset()): string {
  return new Date(phoneMs + offset).toISOString();
}
