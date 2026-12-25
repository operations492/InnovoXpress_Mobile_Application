import { isAuthRetryableFetchError } from '@supabase/supabase-js';
import { Platform } from 'react-native';

import { UPGRADE_REQUIRED, markUpdateRequired, versionHeaders } from '@/lib/appUpdate';
import { env } from '@/lib/env';
import { checkPhoneClock, learnServerTime } from '@/lib/serverClock';
import { supabase } from '@/lib/supabase';

/**
 * The one place a request to the Express API is made.
 *
 * Two rules it exists to enforce:
 *  - every call carries a fresh Supabase access token, and
 *  - a 401 gets exactly ONE refresh-and-retry before the session is dropped.
 *    Retrying forever on a genuinely revoked account would spin, and not
 *    retrying at all would sign a driver out mid-run every time a token aged out
 *    while the phone was in a tunnel.
 */

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  /** A 409 is the status machine refusing, not a fault — worth saying plainly. */
  get isConflict(): boolean {
    return this.status === 409;
  }

  get isOffline(): boolean {
    return this.status === 0;
  }
}

/** Raised so the auth layer can drop the session without every caller checking. */
export class SessionExpiredError extends ApiError {
  constructor() {
    super(401, 'UNAUTHORIZED', 'Your session has expired. Please sign in again.');
    this.name = 'SessionExpiredError';
  }
}

function unreachable(cause: string): ApiError {
  return new ApiError(
    0,
    'NETWORK',
    'Cannot reach the InnovoXpress server. Your work is saved and will send when you are back online.',
    { cause },
  );
}

/** Longest a request waits for its token. */
const TOKEN_TIMEOUT_MS = 20_000;

/**
 * Ask the sign-in library for the token, but not for ever.
 *
 * It answers from the phone's storage until the token has aged, and from the network after that.
 * Nothing gets through without a token, so no answer is reported as no connection, which ends a
 * pass of the queue. A refresh that only failed on the way must never become a request without a
 * token: its 401 would sign the driver out.
 */
async function tokenInTime<T extends { error: unknown }>(ask: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(unreachable('no answer about the session')), TOKEN_TIMEOUT_MS);
  });
  try {
    const answer = await Promise.race([ask(), late]);
    if (isAuthRetryableFetchError(answer.error)) throw unreachable(answer.error.message);
    return answer;
  } finally {
    clearTimeout(timer);
  }
}

async function accessToken(): Promise<string | null> {
  const { data } = await tokenInTime(() => supabase.auth.getSession());
  return data.session?.access_token ?? null;
}

/** The backend answers `{ error: { code, message, details } }` on every failure. */
async function toApiError(res: Response): Promise<ApiError> {
  let code = 'HTTP_ERROR';
  let message = `Request failed (${res.status})`;
  let details: unknown;

  try {
    const body = (await res.json()) as {
      error?: { code?: string; message?: string; details?: unknown };
    };
    if (body?.error) {
      code = body.error.code ?? code;
      message = body.error.message ?? message;
      details = body.error.details;
    }
  } catch {
    // A proxy or a crashed process can answer with HTML; the status still tells
    // the driver something useful, so do not let the parse failure mask it.
  }

  return new ApiError(res.status, code, message, details);
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** JSON body. Mutually exclusive with `form`. */
  body?: unknown;
  /** Multipart body, for proof-of-delivery uploads. */
  form?: FormData;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Set false for calls that must not trigger a sign-out (e.g. a background flush). */
  retryOn401?: boolean;
  timeoutMs?: number;
}

async function once<T>(path: string, options: RequestOptions, token: string | null): Promise<T> {
  const { method = 'GET', body, form, headers = {}, signal, timeoutMs = 20_000 } = options;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort);

  try {
    const sentAt = Date.now();
    const res = await fetch(`${env.apiUrl}${path}`, {
      method,
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        // The server's minimum-version gate reads these (see lib/appUpdate.ts).
        ...versionHeaders,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        // Content-Type is set by fetch for FormData (it has to add the multipart
        // boundary); setting it by hand produces a body multer cannot parse.
        ...(form ? {} : body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });
    // The network cache of iOS may answer a GET, with the date of an older answer.
    const mayBeOld = Platform.OS === 'ios' && method === 'GET';
    learnServerTime(res.headers.get('Date'), sentAt, Date.now(), mayBeOld);

    if (!res.ok) {
      const error = await toApiError(res);
      // This build is too old for the server. Flip the app to the update screen
      // from whichever request noticed first — screen, outbox or location task.
      if (error.status === 426 || error.code === UPGRADE_REQUIRED) markUpdateRequired();
      throw error;
    }
    if (res.status === 204) return undefined as T;

    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    // Not by the error itself: expo's fetch rejects a stopped request with a plain `Error`.
    if (timedOut) {
      throw new ApiError(0, 'TIMEOUT', 'The server took too long to answer. Check your signal.');
    }
    /*
     * Keep the underlying reason.
     *
     * React Native reports every transport failure as the same opaque
     * "Network request failed", and throwing that away here is what makes a
     * multipart upload dying on an unreadable file URI indistinguishable from
     * the phone genuinely being in a tunnel — both surface as "cannot reach the
     * server", and neither is debuggable from the screen.
     *
     * The user-facing copy is unchanged; the cause rides along in `details` and
     * is logged in development, where somebody is watching.
     */
    const cause = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    if (__DEV__) {
      /*
       * The BASE URL, not just the path.
       *
       * In development the host is derived from Metro rather than configured
       * (see `apiUrlFromMetro`), so "cannot reach the server" has two very
       * different causes — the server is down, or the app resolved a host that
       * is not the one running it. A path alone cannot tell those apart, and a
       * machine with VMware, Hyper-V and Wi-Fi adapters has several plausible
       * wrong answers.
       */
      console.warn(
        `[api] ${method} ${env.apiUrl}${path} failed at the transport layer — ${cause}`,
      );
    }

    throw unreachable(cause);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { retryOn401 = true } = options;
  // Before the token: once that has aged, a request without signal ends there.
  checkPhoneClock();
  const token = await accessToken();

  try {
    return await once<T>(path, options, token);
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 401) throw e;
    if (!retryOn401) throw e;

    const { data, error } = await tokenInTime(() => supabase.auth.refreshSession());
    if (error || !data.session) throw new SessionExpiredError();

    try {
      return await once<T>(path, options, data.session.access_token);
    } catch (retryError) {
      if (retryError instanceof ApiError && retryError.status === 401) {
        throw new SessionExpiredError();
      }
      throw retryError;
    }
  }
}

export const api = {
  get: <T>(path: string, options?: Omit<RequestOptions, 'method' | 'body' | 'form'>) =>
    request<T>(path, { ...options, method: 'GET' }),
  post: <T>(path: string, body?: unknown, options?: Omit<RequestOptions, 'method' | 'body'>) =>
    request<T>(path, { ...options, method: 'POST', body }),
  patch: <T>(path: string, body?: unknown, options?: Omit<RequestOptions, 'method' | 'body'>) =>
    request<T>(path, { ...options, method: 'PATCH', body }),
  delete: <T>(path: string, options?: Omit<RequestOptions, 'method' | 'body' | 'form'>) =>
    request<T>(path, { ...options, method: 'DELETE' }),
  upload: <T>(path: string, form: FormData, options?: Omit<RequestOptions, 'method' | 'form'>) =>
    // Proof photos are up to 10 MB over a mobile uplink; the default 20s timeout
    // would abort a perfectly healthy upload on a weak signal.
    request<T>(path, { ...options, method: 'POST', form, timeoutMs: options?.timeoutMs ?? 90_000 }),
};
