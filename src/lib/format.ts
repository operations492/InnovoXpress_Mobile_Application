import type { Decimalish } from '@/api/types';

/** Prisma `Decimal` reaches us as a string on some endpoints, a number on others. */
export function toNumber(value: Decimalish | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * The zone every time in the app is SHOWN in.
 *
 * The API sends every instant as UTC (`…Z`). Showing them in the phone's own
 * zone was wrong for this business: the work happens in Canada, and a phone set
 * to another zone (a driver's own, or a test handset abroad) showed every pickup
 * window hours off. So times are rendered in the business's zone, whatever the
 * phone says.
 *
 * `America/Toronto` is the default because that is where the work is. The server
 * may name a zone in `/api/auth/me`; `setDisplayTimeZone` adopts it, so a
 * company operating elsewhere needs a server setting rather than a new build.
 */
const DEFAULT_TIME_ZONE = 'America/Toronto';

function buildFormatters(timeZone: string) {
  return {
    /** 12-hour, because that is what the task mockups specify. */
    time: new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZone,
    }),
    day: new Intl.DateTimeFormat('en-US', { month: 'short', day: '2-digit', timeZone }),
    /**
     * A bare clock time — `3:13 AM` — for the job's progress steps, History and
     * chat. 12-hour with AM/PM, the same as `time` above and the same as the
     * dispatcher console: this used to be a 24-hour clock, and the app then
     * showed `03:13` on one line and `9:38 PM` on the next, which read as two
     * different conventions rather than one.
     */
    clock: new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZone,
    }),
    /** `9:02:13 AM`, for the start and end of a shift that is paid by the second. */
    seconds: new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
      timeZone,
    }),
    /*
     * The three parts of the calendar day in the display zone, one formatter
     * each. A single-field format is plain digits on every engine, where a
     * combined date's separators and order vary by locale data — and
     * `formatToParts` support varies between JS engines.
     */
    year: new Intl.DateTimeFormat('en-US', { year: 'numeric', timeZone }),
    month: new Intl.DateTimeFormat('en-US', { month: '2-digit', timeZone }),
    date: new Intl.DateTimeFormat('en-US', { day: '2-digit', timeZone }),
    dayName: new Intl.DateTimeFormat('en-GB', { weekday: 'long', timeZone }),
    dayDate: new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', timeZone }),
    dayDateYear: new Intl.DateTimeFormat('en-GB', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone,
    }),
    weekdayShort: new Intl.DateTimeFormat('en-GB', { weekday: 'short', timeZone }),
    dateShort: new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone }),
  };
}

let displayTimeZone = DEFAULT_TIME_ZONE;
let F = buildFormatters(displayTimeZone);

/**
 * Adopt the zone the server names. Ignores anything empty or not a real IANA
 * zone, so a bad value from the server can never break every date on screen.
 */
export function setDisplayTimeZone(next: string | null | undefined): void {
  if (!next || next === displayTimeZone) return;
  try {
    F = buildFormatters(next);
    displayTimeZone = next;
  } catch {
    // RangeError: not a zone this device knows. Keep showing the current one.
  }
}

/** `2026-12-05` for an instant, as the calendar day it falls on in the display zone. */
function keyOf(ms: number): string {
  const d = new Date(ms);
  const digits = (f: Intl.DateTimeFormat, width: number) =>
    f.format(d).replace(/\D/g, '').padStart(width, '0');
  return `${digits(F.year, 4)}-${digits(F.month, 2)}-${digits(F.date, 2)}`;
}

/** The calendar day before a `YYYY-MM-DD` key — date arithmetic, so DST cannot skew it. */
function previousKey(key: string): string {
  const [y = 0, m = 1, d = 1] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

/** `2:32 PM` — the clock time of a message or a step. */
export function formatClock(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : F.clock.format(d);
}

/** "10:11 PM Jul 07", the format the mockups use throughout. */
export function formatStamp(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${F.time.format(d)} ${F.day.format(d)}`;
}

/** `9:02:13 AM`, with the day behind it when that is not today: `10:02:13 PM Jul 07`. */
export function formatSeconds(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const time = F.seconds.format(d);
  return dayKey(iso) === todayKey() ? time : `${time} ${F.day.format(d)}`;
}

/** `8:08:05`. Never rounded; hours are not turned into days. */
export function formatHms(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

/** "10:11 PM Jul 07 → 11:30 PM Jul 07", collapsing to one side when the other is absent. */
export function formatWindow(from: string | null, to: string | null): string {
  if (!from && !to) return 'No time window';
  if (from && !to) return `From ${formatStamp(from)}`;
  if (!from && to) return `By ${formatStamp(to)}`;
  return `${formatStamp(from)} → ${formatStamp(to)}`;
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : F.time.format(d);
}

/** "in 25 min" / "12 min late" — a courier cares about the gap, not the clock. */
export function formatRelative(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const target = new Date(iso).getTime();
  if (Number.isNaN(target)) return null;

  const diffMin = Math.round((target - Date.now()) / 60_000);
  const abs = Math.abs(diffMin);

  if (abs < 1) return 'now';
  const label =
    abs < 60
      ? `${abs} min`
      : abs < 1440
        ? `${Math.round(abs / 60)} h`
        : `${Math.round(abs / 1440)} d`;

  return diffMin >= 0 ? `in ${label}` : `${label} late`;
}

export function formatWeight(kg: number | null): string {
  if (kg === null || kg === 0) return '—';
  return kg < 1 ? `${(kg * 1000).toFixed(0)} g` : `${kg.toFixed(kg % 1 === 0 ? 0 : 2)} kg`;
}

/** "1050 W Pender St, Unit 200 · Downtown, Vancouver" */
export function formatAddress(parts: {
  line1?: string | null;
  area?: string | null;
  city?: string | null;
}): string {
  const tail = [parts.area, parts.city].filter(Boolean).join(', ');
  return [parts.line1, tail].filter(Boolean).join(' · ');
}

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('');
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1_048_576) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

/**
 * When something happened, in the shorthand every messaging app uses. Used for
 * both chat messages and the steps of a job.
 *
 * Deliberately NOT `formatRelative`, which answers a different question: that
 * one is for delivery windows, where the interesting fact is whether a deadline
 * has passed, so it renders "in 4 min" and "28 min late". Pointed at something
 * that has already happened it claims the past is late, which means nothing.
 *
 * The scale coarsens with age because that is how the information is used:
 * today is a clock time, this week is a weekday, older is a date. Nobody needs
 * "9,412 min" for any of them.
 */
/**
 * The calendar day something happened on, in the display zone (`2026-12-05`).
 *
 * Used as a grouping key, so it must be the DISPLAY zone's day rather than the
 * UTC date: a delivery at 21:00 in Toronto is `…T02:00Z` the next day, and
 * grouping on the UTC date would file a driver's evening work under tomorrow.
 * Keys compare correctly as plain strings, earlier < later.
 */
export function dayKey(iso: string | null | undefined): string {
  if (!iso) return '';
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? '' : keyOf(ms);
}

/** Today's calendar day in the display zone, as a `dayKey`. */
export function todayKey(now: number = Date.now()): string {
  return keyOf(now);
}

/** "Today" · "Yesterday" · "Tuesday" · "3 September" · "3 September 2025". */
export function formatDayLabel(iso: string | null | undefined): string {
  if (!iso) return '';
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return '';

  const now = Date.now();
  const key = dayKey(iso);
  const today = keyOf(now);
  if (key === today) return 'Today';
  if (key === previousKey(today)) return 'Yesterday';

  // Named days only while the name is unambiguous. Past a week, "Tuesday" makes
  // the reader work out which Tuesday, so the date is kinder.
  const days = Math.floor((now - then.getTime()) / 86_400_000);
  if (days < 7) return F.dayName.format(then);

  return key.slice(0, 4) === today.slice(0, 4)
    ? F.dayDate.format(then)
    : F.dayDateYear.format(then);
}

/** "Today" · "Yesterday" · "5 Dec" — the short divider label chat uses. */
export function formatShortDayLabel(iso: string | null | undefined): string {
  if (!iso) return '';
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return '';

  const key = dayKey(iso);
  const today = keyOf(Date.now());
  if (key === today) return 'Today';
  if (key === previousKey(today)) return 'Yesterday';
  return F.dateShort.format(then);
}

/**
 * How long something took, at the coarseness anyone actually reads.
 *
 * Minutes below an hour, hours and minutes above it, and days beyond that —
 * nobody has ever wanted "487 min".
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} min`;

  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;

  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

export function formatEventStamp(iso: string | null | undefined): string {
  if (!iso) return '';
  const then = new Date(iso);
  const ms = then.getTime();
  if (Number.isNaN(ms)) return '';

  const key = keyOf(ms);
  const today = keyOf(Date.now());
  const sameDay = key === today;

  /*
   * Today is always a clock time — never '12m ago'.
   *
   * A relative figure has to be read and then converted before it means
   * anything, and it goes stale the moment the row stops re-rendering. '2:32 PM'
   * answers the question a driver is actually asking — was that before or after
   * I left the depot — and is still true an hour later.
   */
  if (sameDay) return F.clock.format(then);

  if (key === previousKey(today)) return 'Yesterday';

  // Inside a week a weekday is easier to place than a date.
  if (Date.now() - ms < 7 * 24 * 60 * 60_000) return F.weekdayShort.format(then);

  return F.dateShort.format(then);
}
