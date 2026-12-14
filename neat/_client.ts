import { z } from "npm:zod@4.3.6";

/**
 * Shared client, schema, and context types for the `@dougschaefer/neat` model.
 *
 * Wraps the Neat Pulse REST API (https://api.pulse.neat.no/v1/).
 * Authentication uses a bearer token set as `Authorization: Bearer <token>`.
 *
 * Credentials are resolved from vault — never hardcode. Create a vault named
 * `neat` with two keys before running any method:
 *
 *   api-token: ${{ vault.get(neat, api-token) }}
 *   org-id:    ${{ vault.get(neat, org-id) }}
 *
 * The org-id is the seven-character slug visible in the Neat Pulse portal URL,
 * e.g. https://pulse.neat.no/<org-id>/p/rooms
 *
 * Plain `fetch` is used throughout — no native-addon npm libs.
 */

/** Connection + credentials for one Neat Pulse tenant. */
export const NeatGlobalArgsSchema = z.object({
  apiToken: z.string().meta({ sensitive: true }).describe(
    "Neat Pulse API token. Use: ${{ vault.get(neat, api-token) }}",
  ),
  orgId: z.string().describe(
    "Neat Pulse organization ID (seven-character slug from the portal URL, " +
      "e.g. https://pulse.neat.no/<orgId>/p/rooms). Use: ${{ vault.get(neat, org-id) }}",
  ),
  baseUrl: z.string().default("https://api.pulse.neat.no/v1").describe(
    "Neat Pulse API base URL (default: https://api.pulse.neat.no/v1)",
  ),
  timeoutMs: z.number().int().default(30000).describe(
    "Per-request timeout in milliseconds (default: 30000)",
  ),
});

/** Resolved connection + credentials for one Neat Pulse tenant. */
export type NeatGlobalArgs = z.infer<typeof NeatGlobalArgsSchema>;

/** Trim trailing slashes from a URL string. */
function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/**
 * Build the scoped base URL for this org's API resources.
 * All Pulse API calls are scoped under `/v1/orgs/{orgId}/`.
 */
export function neatOrgUrl(g: NeatGlobalArgs): string {
  return `${trimSlash(g.baseUrl)}/orgs/${encodeURIComponent(g.orgId)}`;
}

/**
 * Retry policy for idempotent (GET/HEAD) requests answered with HTTP 429 or a
 * 5xx. `Retry-After` (seconds or an HTTP date) is honoured, capped at
 * `maxDelayMs`; without it the delay doubles from `baseDelayMs`. Exported so
 * tests can shorten the delays; production code never mutates it.
 */
export const retryPolicy = {
  maxRetries: 3,
  baseDelayMs: 1000,
  maxDelayMs: 60_000,
  sleep: (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Error thrown by {@link neatRequest} for a non-2xx response. */
export class NeatHttpError extends Error {
  /** HTTP status of the failed response. */
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "NeatHttpError";
    this.status = status;
  }
}

/** True for a status worth retrying on an idempotent request. */
function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/** Delay before retry `attempt` (0-based), honouring `Retry-After`. */
export function retryDelayMs(
  retryAfter: string | null,
  attempt: number,
  now: number = Date.now(),
): number {
  const cap = retryPolicy.maxDelayMs;
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(secs * 1000, cap);
    }
    const at = Date.parse(retryAfter);
    if (!Number.isNaN(at)) return Math.min(Math.max(0, at - now), cap);
  }
  return Math.min(retryPolicy.baseDelayMs * 2 ** attempt, cap);
}

/**
 * Low-level Neat Pulse REST request. Injects bearer auth, serializes JSON,
 * retries GET/HEAD on HTTP 429 and 5xx (see {@link retryPolicy}), turns a
 * timeout into a descriptive error, and throws a {@link NeatHttpError} on any
 * other non-2xx response.
 *
 * @param g     - resolved globalArgs
 * @param method - HTTP verb
 * @param path   - path relative to the org scope (e.g. `rooms`, `endpoints/sensor`)
 * @param opts   - optional JSON body and query params
 */
export async function neatRequest(
  g: NeatGlobalArgs,
  method: string,
  path: string,
  opts: {
    /** Query params; an array value is sent as a repeated parameter. */
    query?: Record<string, string | string[] | undefined>;
    json?: unknown;
  } = {},
): Promise<{ status: number; data: unknown }> {
  const base = neatOrgUrl(g);
  const url = new URL(`${base}/${path}`);
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (Array.isArray(v)) {
        for (const item of v) url.searchParams.append(k, item);
      } else if (v !== undefined && v !== "") {
        url.searchParams.set(k, String(v));
      }
    }
  }
  const headers: Record<string, string> = {
    "Authorization": `Bearer ${g.apiToken}`,
    "Accept": "application/json",
    "User-Agent": "swamp-neat-extension",
  };
  let body: string | undefined;
  if (opts.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.json);
  }
  const idempotent = method === "GET" || method === "HEAD";
  for (let attempt = 0;; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), g.timeoutMs);
    let res: Response;
    let text: string;
    try {
      res = await fetch(url.toString(), {
        method,
        headers,
        body,
        signal: ctrl.signal,
      });
      text = await res.text();
    } catch (err) {
      if (ctrl.signal.aborted) {
        throw new Error(
          `Neat ${method} ${path} timed out after ${g.timeoutMs} ms`,
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
    if (
      !res.ok && idempotent && isRetryableStatus(res.status) &&
      attempt < retryPolicy.maxRetries
    ) {
      await retryPolicy.sleep(
        retryDelayMs(res.headers.get("retry-after"), attempt),
      );
      continue;
    }
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!res.ok) {
      const msg = neatErrorMessage(data) ?? text.slice(0, 400);
      throw new NeatHttpError(
        `Neat ${method} ${path} -> HTTP ${res.status}: ${msg}`,
        res.status,
      );
    }
    return { status: res.status, data };
  }
}

/** Extract Neat API error message from a response body. */
function neatErrorMessage(data: unknown): string | undefined {
  if (data && typeof data === "object") {
    const d = data as Record<string, unknown>;
    if (typeof d.error === "string") return d.error;
    if (typeof d.message === "string") return d.message;
  }
  return undefined;
}

/**
 * Parse a Neat Pulse sensor reading from the raw API response.
 * The sensor endpoint returns `{ data: [...readings], shutterClosed?: boolean }`.
 * Readings contain a Unix timestamp (seconds) that we convert to ISO 8601.
 */
export function parseSensorReading(
  raw: unknown,
): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const dataArr = Array.isArray(r.data) ? r.data : [];
  const reading = dataArr[0] as Record<string, unknown> | undefined;
  if (!reading) return null;
  const ts = Number(reading.timestamp ?? 0);
  return {
    ...reading,
    timestamp: ts ? new Date(ts * 1000).toISOString() : null,
    shutterClosed: r.shutterClosed ?? null,
  };
}

/**
 * True when an error thrown by {@link neatRequest} is an HTTP 404. Pulse
 * answers 404 for "no sensor data" (never reported, or — since Pulse 2-23 —
 * hidden because every device in the room has been offline for over ten
 * minutes), so callers treat it as an absent reading, not a failure.
 */
export function isNotFound(err: unknown): boolean {
  if (err instanceof NeatHttpError) return err.status === 404;
  const msg = err instanceof Error ? err.message : String(err);
  return /-> HTTP 404\b/.test(msg);
}

/** Why a sensor reading is absent; null when a reading is present. */
export type SensorAbsenceReason =
  | "no-sensor-data"
  | "all-devices-offline"
  | "no-devices"
  | null;

/**
 * Normalized sensor fields, as written to every sensor resource. Pulse's
 * `SensorData` schema names the fields `people`, `temp`, `voc`, `vocIndex`,
 * `illumination`, `co2`, `humidity`, and `timestamp` (epoch seconds); this
 * maps them onto the model's stable names. `occupancy` is derived as
 * `people > 0` because Pulse has no occupancy field. `ambientNoise` is not in
 * the published schema and is kept only if a payload carries it.
 *
 * `available` is false when there is no reading at all — callers must treat
 * that as "unknown", never as an empty room. `stale` is true when a reading
 * exists but is older than `staleAfterSeconds`.
 */
export function normalizeSensor(
  reading: Record<string, unknown> | null,
  opts: {
    reason?: SensorAbsenceReason;
    staleAfterSeconds: number;
    now?: Date;
  },
): Record<string, unknown> {
  const r = reading ?? {};
  const num = (...keys: string[]): number | null => {
    for (const k of keys) {
      if (r[k] != null && r[k] !== "" && !Number.isNaN(Number(r[k]))) {
        return Number(r[k]);
      }
    }
    return null;
  };
  const people = num("people", "peopleCount");
  const ts = r.timestamp != null ? String(r.timestamp) : null;
  const tsMs = ts ? Date.parse(ts) : NaN;
  const now = (opts.now ?? new Date()).getTime();
  const ageSeconds = Number.isNaN(tsMs)
    ? null
    : Math.max(0, Math.round((now - tsMs) / 1000));
  const available = reading != null;
  return {
    available,
    reason: available ? null : (opts.reason ?? "no-sensor-data"),
    stale: available && ageSeconds != null &&
      ageSeconds > opts.staleAfterSeconds,
    ageSeconds,
    peopleCount: people,
    temperature: num("temp", "temperature"),
    humidity: num("humidity"),
    co2: num("co2"),
    tvoc: num("voc", "tvoc"),
    vocIndex: num("vocIndex"),
    illumination: num("illumination"),
    ambientNoise: num("ambientNoise"),
    occupancy: people != null
      ? people > 0
      : r.occupancy != null
      ? Boolean(r.occupancy)
      : null,
    shutterClosed: r.shutterClosed != null ? Boolean(r.shutterClosed) : null,
    timestamp: ts,
  };
}

/**
 * Follow Pulse `pageToken` pagination for a log endpoint (`audit/logs`,
 * `endpoints/logs`). Both return `{ entries, nextPageToken }`, where the
 * token is present only while more pages remain. Stops at `maxPages`.
 *
 * Throttling and 5xx answers are retried inside {@link neatRequest}. If a
 * later page still fails after those retries, the pages already fetched are
 * kept: the result carries `error` and the token of the page that failed, so
 * callers mark it truncated instead of discarding it. A failure on the first
 * page has nothing to keep and is thrown.
 */
export async function paginateEntries(
  g: NeatGlobalArgs,
  path: string,
  query: Record<string, string | string[] | undefined>,
  maxPages: number,
): Promise<
  {
    entries: unknown[];
    pages: number;
    nextPageToken: string | null;
    error: string | null;
  }
> {
  const entries: unknown[] = [];
  let token: string | undefined;
  let pages = 0;
  do {
    let data: unknown;
    try {
      ({ data } = await neatRequest(g, "GET", path, {
        query: { ...query, pageToken: token },
      }));
    } catch (err) {
      if (pages === 0 || !token) throw err;
      return {
        entries,
        pages,
        nextPageToken: token,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    const d = (data ?? {}) as { entries?: unknown; nextPageToken?: unknown };
    if (Array.isArray(d.entries)) entries.push(...d.entries);
    token = typeof d.nextPageToken === "string" && d.nextPageToken
      ? d.nextPageToken
      : undefined;
    pages++;
  } while (token && pages < maxPages);
  return { entries, pages, nextPageToken: token ?? null, error: null };
}

/**
 * Resolve the required Pulse `from`/`to` window. Pulse rejects a request
 * without both, so blanks default to the last 24 hours. Throws on an
 * unparseable or inverted window rather than sending it.
 */
export function resolveWindow(
  from: string,
  to: string,
  now: Date = new Date(),
): { from: string; to: string } {
  const toD = to ? new Date(to) : now;
  const fromD = from ? new Date(from) : new Date(toD.getTime() - 86_400_000);
  if (Number.isNaN(toD.getTime()) || Number.isNaN(fromD.getTime())) {
    throw new Error(`Invalid time window: from=${from} to=${to}`);
  }
  if (fromD.getTime() >= toD.getTime()) {
    throw new Error("Time window must have from < to");
  }
  const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
  return { from: iso(fromD), to: iso(toD) };
}

/** Minimal shape of the swamp method context this model uses. */
export interface MethodContext {
  globalArgs: NeatGlobalArgs;
  logger: {
    info: (msg: string, props?: Record<string, unknown>) => void;
    warning: (msg: string, props?: Record<string, unknown>) => void;
  };
  writeResource: (
    spec: string,
    instance: string,
    data: Record<string, unknown>,
  ) => Promise<DataHandle>;
}

/** Reference returned by `writeResource`, returned from a method's execute. */
export interface DataHandle {
  name: string;
  specName: string;
}
