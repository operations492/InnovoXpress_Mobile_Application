/**
 * The load scan's memory: which parcels of a route have been scanned onto the
 * truck, kept on the phone so an app restart halfway through loading 25 orders
 * does not make the driver start again.
 *
 * One AsyncStorage key per route, `route-load:<routeId>`, holding
 * `Record<consignmentId, LoadEntry>`, rewritten on every change. Every
 * `useLoadScans` for the same route shares one in-memory copy, so the Tasks
 * section, the scan screen and the sign screen never disagree, and writes go
 * out one at a time in the order they were made.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useSyncExternalStore } from 'react';

import type { DriverRouteStop, ScanMethod } from '@/api/types';

import { normaliseScan } from './scanMatch';

/**
 * What was scanned for one order.
 *
 * - `codes`  every distinct code that matched it, as entered (trimmed), deduped
 *            on the normalised form. Each piece label adds one code *and* one
 *            entry in `pieces`; any other code (docket, client ref, item ref)
 *            adds a code only — so `codes.length > pieces.length` means a
 *            whole-order code was scanned.
 * - `pieces` the piece numbers scanned from our 4x6 labels, ascending.
 * - `method` how `codes[0]` was entered, so `{ scanCode: codes[0], scanMethod:
 *            method }` is always a true pair to send with the proof.
 * - `short`  set when the driver loads it knowing pieces are missing.
 */
export interface LoadEntry {
  codes: string[];
  pieces: number[];
  method: ScanMethod;
  short?: { count: number; reason: string };
}

export type LoadEntries = Record<string, LoadEntry>;

export interface LoadScans {
  entries: LoadEntries;
  /** False until this route's saved scans have been read back. */
  ready: boolean;
  addScan(consignmentId: string, code: string, piece: number | null, method: ScanMethod): void;
  markShort(consignmentId: string, count: number, reason: string): void;
  remove(consignmentId: string): void;
  clear(): void;
}

const EMPTY: LoadEntries = Object.freeze({}) as LoadEntries;
const METHODS: readonly ScanMethod[] = ['SCANNED', 'KEYED'];

const storageKey = (routeId: string) => `route-load:${routeId}`;

// ── shared store ─────────────────────────────────────────────────────────────

const cache = new Map<string, LoadEntries>();
const loading = new Map<string, Promise<LoadEntries>>();
const listeners = new Map<string, Set<() => void>>();
let writeChain: Promise<void> = Promise.resolve();

function isNumberArray(v: unknown): v is number[] {
  return Array.isArray(v) && v.every((n) => typeof n === 'number' && Number.isFinite(n));
}

function toEntry(v: unknown): LoadEntry | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (!Array.isArray(o.codes) || !o.codes.every((c) => typeof c === 'string')) return null;
  if (!isNumberArray(o.pieces)) return null;
  if (!METHODS.includes(o.method as ScanMethod)) return null;
  const entry: LoadEntry = {
    codes: o.codes as string[],
    pieces: o.pieces,
    method: o.method as ScanMethod,
  };
  const s = o.short as Record<string, unknown> | undefined;
  if (s && typeof s.count === 'number' && typeof s.reason === 'string') {
    entry.short = { count: s.count, reason: s.reason };
  }
  return entry;
}

function parseEntries(raw: string | null): LoadEntries {
  if (!raw) return {};
  try {
    const data = JSON.parse(raw) as unknown;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
    const out: LoadEntries = {};
    for (const [id, v] of Object.entries(data as Record<string, unknown>)) {
      const entry = toEntry(v);
      if (entry) out[id] = entry;
    }
    return out;
  } catch {
    return {};
  }
}

/** Read a route's saved scans once; later callers share the same answer. */
function load(routeId: string): Promise<LoadEntries> {
  const hit = cache.get(routeId);
  if (hit) return Promise.resolve(hit);
  let pending = loading.get(routeId);
  if (!pending) {
    // Behind the write chain, so a read never overtakes a write still in flight.
    pending = writeChain
      .then(() => AsyncStorage.getItem(storageKey(routeId)))
      .then(parseEntries)
      .catch(() => ({}) as LoadEntries)
      .then((stored) => {
        const fresh = !cache.has(routeId);
        const value = cache.get(routeId) ?? stored;
        cache.set(routeId, value);
        loading.delete(routeId);
        // A commit made while loading has already told everyone; otherwise
        // this is the first value the hooks waiting on this route can show.
        if (fresh) notify(routeId);
        return value;
      });
    loading.set(routeId, pending);
  }
  return pending;
}

function notify(routeId: string): void {
  listeners.get(routeId)?.forEach((fn) => fn());
}

/**
 * Listen for changes to one route's scans, starting the read from storage if
 * nobody has asked for it yet. Returns the unsubscribe.
 */
function subscribeRoute(routeId: string, onChange: () => void): () => void {
  let set = listeners.get(routeId);
  if (!set) {
    set = new Set();
    listeners.set(routeId, set);
  }
  set.add(onChange);
  if (!cache.has(routeId)) void load(routeId);
  const mine = set;
  return () => {
    mine.delete(onChange);
    if (mine.size === 0 && listeners.get(routeId) === mine) listeners.delete(routeId);
  };
}

function commit(routeId: string, next: LoadEntries): void {
  cache.set(routeId, next);
  notify(routeId);
  const key = storageKey(routeId);
  const empty = Object.keys(next).length === 0;
  writeChain = writeChain
    .then(() => (empty ? AsyncStorage.removeItem(key) : AsyncStorage.setItem(key, JSON.stringify(next))))
    .catch(() => undefined);
}

/** Apply `fn` to the route's current scans; returning the same object writes nothing. */
function update(routeId: string, fn: (all: LoadEntries) => LoadEntries): void {
  const apply = () => {
    const base = cache.get(routeId) ?? {};
    const next = fn(base);
    if (next !== base) commit(routeId, next);
  };
  if (cache.has(routeId)) apply();
  else void load(routeId).then(apply);
}

/**
 * Forget the scans of every stop that is not standing at the pickup. Kept, they would show the
 * parcel as loaded without a scan if dispatch puts its order back on this route.
 */
export function keepScansAtPickup(
  routeId: string,
  stops: readonly Pick<DriverRouteStop, 'consignmentId' | 'status'>[],
): void {
  const gone = new Set(stops.filter((s) => s.status !== 'AT_PICKUP').map((s) => s.consignmentId));
  update(routeId, (all) => {
    const kept = Object.entries(all).filter(([id]) => !gone.has(id));
    return kept.length === Object.keys(all).length ? all : Object.fromEntries(kept);
  });
}

// ── entry rules (pure) ───────────────────────────────────────────────────────

function withScan(
  entry: LoadEntry | undefined,
  code: string,
  piece: number | null,
  method: ScanMethod,
): LoadEntry | undefined {
  const trimmed = String(code ?? '').trim();
  const n = normaliseScan(trimmed);
  if (!n) return entry;
  const base: LoadEntry = entry ?? { codes: [], pieces: [], method };
  const hasCode = base.codes.some((c) => normaliseScan(c) === n);
  const hasPiece = piece == null || base.pieces.includes(piece);
  if (entry && hasCode && hasPiece) return entry;
  return {
    ...base,
    codes: hasCode ? base.codes : [...base.codes, trimmed],
    pieces: hasPiece ? base.pieces : [...base.pieces, piece as number].sort((a, b) => a - b),
    // The first code decides the method, keeping (codes[0], method) a true pair.
    method: base.codes.length === 0 ? method : base.method,
  };
}

/**
 * Is this order loaded? Every piece 1..pieces scanned, or any whole-order
 * code (docket, client ref, item ref) scanned, or marked short by the driver.
 */
export function isComplete(entry: LoadEntry | null | undefined, pieces: number): boolean {
  if (!entry) return false;
  if (entry.short) return true;
  if (entry.codes.length === 0) return false;
  if (entry.codes.length > entry.pieces.length) return true;
  const total = Math.max(1, Math.floor(pieces) || 1);
  for (let p = 1; p <= total; p += 1) {
    if (!entry.pieces.includes(p)) return false;
  }
  return true;
}

// ── hook ─────────────────────────────────────────────────────────────────────

const noopUnsubscribe = () => undefined;

/** The load scans of one route, persisted on every change. */
export function useLoadScans(routeId: string | undefined): LoadScans {
  // Read straight from the shared store rather than mirroring it into state:
  // the snapshot is the cached object itself (undefined until read back), so it
  // only changes when a commit or the first load replaces it, and a route
  // change can never show the previous route's scans for a render.
  const subscribe = useCallback(
    (onChange: () => void) => (routeId ? subscribeRoute(routeId, onChange) : noopUnsubscribe),
    [routeId],
  );
  const getSnapshot = useCallback(
    () => (routeId ? cache.get(routeId) : undefined),
    [routeId],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const addScan = useCallback(
    (consignmentId: string, code: string, piece: number | null, method: ScanMethod) => {
      if (!routeId) return;
      update(routeId, (all) => {
        const next = withScan(all[consignmentId], code, piece, method);
        return next === all[consignmentId] || !next ? all : { ...all, [consignmentId]: next };
      });
    },
    [routeId],
  );

  const markShort = useCallback(
    (consignmentId: string, count: number, reason: string) => {
      if (!routeId) return;
      update(routeId, (all) => {
        const base: LoadEntry = all[consignmentId] ?? { codes: [], pieces: [], method: 'KEYED' };
        const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
        return {
          ...all,
          [consignmentId]: { ...base, short: { count: safeCount, reason: reason.trim() } },
        };
      });
    },
    [routeId],
  );

  const remove = useCallback(
    (consignmentId: string) => {
      if (!routeId) return;
      update(routeId, (all) => {
        if (!(consignmentId in all)) return all;
        const { [consignmentId]: _gone, ...rest } = all;
        return rest;
      });
    },
    [routeId],
  );

  const clear = useCallback(() => {
    if (!routeId) return;
    update(routeId, (all) => (Object.keys(all).length === 0 ? all : {}));
  }, [routeId]);

  return {
    entries: snapshot ?? EMPTY,
    ready: snapshot !== undefined,
    addScan,
    markShort,
    remove,
    clear,
  };
}
