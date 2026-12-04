/**
 * HTTP transport for the active device database: base URL + fetch implementation + the
 * in-memory access token (never persisted). Tests register a fake fetch per simulated device.
 */
import type { ApiErrorCode } from "@/domain/schemas";
import { currentDbName } from "../db/dexie";

export interface Transport {
  baseUrl: string;
  fetch: typeof fetch;
}

interface TokenState {
  token: string | null;
  expiresAt: number;
}

const transports = new Map<string, Transport>();
const tokens = new Map<string, TokenState>();

export function setTransport(t: Transport, dbName: string = currentDbName()): void {
  transports.set(dbName, t);
}

export function transport(): Transport {
  return (
    transports.get(currentDbName()) ?? {
      baseUrl: "",
      fetch: (...args) => globalThis.fetch(...args),
    }
  );
}

/**
 * Keep the access token in memory. `serverTimeIso` (the server's clock when it issued the token)
 * turns the expiry into THIS device's clock, so a phone whose clock is wrong neither treats a
 * fresh token as expired nor keeps using a dead one (D60).
 */
export function setAccessToken(
  token: string | null,
  expiresAtIso?: string,
  serverTimeIso?: string,
  dbName: string = currentDbName(),
): void {
  const exp = expiresAtIso ? Date.parse(expiresAtIso) : NaN;
  const server = serverTimeIso ? Date.parse(serverTimeIso) : NaN;
  const expiresAt = !Number.isFinite(exp)
    ? 0
    : Number.isFinite(server)
      ? Date.now() + (exp - server)
      : exp;
  tokens.set(dbName, { token, expiresAt });
}

/** Default time limit of one request: a hung connection becomes a NetworkError (D60). */
export const REQUEST_TIMEOUT_MS = 60_000;

export function accessToken(): TokenState {
  return tokens.get(currentDbName()) ?? { token: null, expiresAt: 0 };
}

/** The request never reached the server or got no usable answer (offline, DNS, 5xx…). */
export class NetworkError extends Error {
  constructor(cause?: unknown) {
    super("NETWORK", { cause });
    this.name = "NetworkError";
  }
}

/** The server answered with an error code. */
export class ApiCallError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ApiErrorCode,
    /** Server detail (a code, never a sentence), e.g. "HAS_TRANSACTIONS". */
    public readonly detail?: string,
  ) {
    super(code);
    this.name = "ApiCallError";
  }
}

export interface CallOptions {
  method?: "GET" | "POST";
  body?: unknown;
  auth?: boolean;
  signal?: AbortSignal;
  /** Give up after this long (default `REQUEST_TIMEOUT_MS`) with a NetworkError. */
  timeoutMs?: number;
}

/** Raw call; maps transport failures to NetworkError and error bodies to ApiCallError. */
export async function apiCall<T>(path: string, opts: CallOptions = {}): Promise<T> {
  const t = transport();
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (opts.auth) {
    const tok = accessToken().token;
    if (!tok) throw new ApiCallError(401, "UNAUTHORIZED");
    headers.Authorization = `Bearer ${tok}`;
  }
  // A request that hangs (a stalled mobile connection, a cold server) ends as a NetworkError:
  // the app stays signed in and sync retries later.
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? REQUEST_TIMEOUT_MS);
  const onAbort = () => ctl.abort();
  if (opts.signal) {
    if (opts.signal.aborted) ctl.abort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }
  let res: Response;
  let data: unknown;
  try {
    try {
      res = await t.fetch(`${t.baseUrl}${path}`, {
        method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
        headers,
        credentials: "same-origin",
        cache: "no-store",
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        signal: ctl.signal,
      });
    } catch (e) {
      throw new NetworkError(e);
    }
    if (res.status === 429) throw new ApiCallError(429, "RATE_LIMITED");
    if (res.status >= 500) throw new NetworkError(res.status);
    try {
      data = await res.json();
    } catch (e) {
      throw new NetworkError(e);
    }
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
  if (!res.ok) {
    const code = (data as { error?: ApiErrorCode }).error ?? "SERVER_ERROR";
    throw new ApiCallError(res.status, code, (data as { detail?: string }).detail);
  }
  return data as T;
}
