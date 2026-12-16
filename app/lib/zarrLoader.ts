/**
 * zarrLoader.ts
 * ─────────────
 * Reads coordinate arrays (depth, time) from a Zarr v2 store served as
 * static files.  The base URL comes from `layers.config.ts` so there is
 * exactly one place to change when switching local ↔ remote storage.
 */

import { HTTPStore, KeyError, openArray } from "zarr";
import { registerBloscWorkerCodec } from "./bloscWorkerCodec";
import { ZARR_BASE_URL } from "./layers.config";

registerBloscWorkerCodec();

/**
 * zarr's HTTPStore calls the bare global `fetch` per chunk with no retry —
 * a single transient 5xx (Wasabi does serve these intermittently) aborts
 * the whole multi-chunk read. That's most visible on requests that fan out
 * into many small chunk fetches (e.g. a full time-series-at-a-point query,
 * one request per timestep) — the more chunks, the more chances to hit a
 * blip. Patch the global fetch once with retry-with-backoff for transient
 * statuses so those reads recover instead of failing outright.
 */
if (typeof window !== "undefined" && !(window as { __retryFetchPatched?: boolean }).__retryFetchPatched) {
  const originalFetch = window.fetch.bind(window);
  const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
  const MAX_RETRIES = 5;
  const BASE_DELAY_MS = 300;
  const MAX_DELAY_MS = 4000;

  window.fetch = async (input, init) => {
    for (let attempt = 0; ; attempt++) {
      try {
        // "force-cache" replays a stored error response just like a good one,
        // so a retry has to bypass (and thereby overwrite) the cached copy.
        const attemptInit =
          attempt > 0 && init?.cache === "force-cache" ? { ...init, cache: "reload" as const } : init;
        const res = await originalFetch(input, attemptInit);
        if (res.ok || !RETRYABLE_STATUSES.has(res.status) || attempt >= MAX_RETRIES) return res;
      } catch (err) {
        // A deliberate cancellation isn't a blip — never retry it.
        const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
        if (signal?.aborted || attempt >= MAX_RETRIES) throw err;
      }
      await new Promise((r) => setTimeout(r, Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS)));
    }
  };
  (window as { __retryFetchPatched?: boolean }).__retryFetchPatched = true;
}

export const CROCO_DATASET = "d1_temp_salt_uv_z_all.zarr";

/* ------------------------------------------------------------------ */
/*  Store cache – avoid reopening the same dataset repeatedly          */
/* ------------------------------------------------------------------ */
const storeCache = new Map<string, HTTPStore>();

/**
 * Open (or reuse) an HTTPStore for a dataset under the zarr base URL.
 *
 * @param datasetName  
 * @param baseUrl      
 */
export function getStore(
  datasetName: string,
  baseUrl: string = ZARR_BASE_URL
): HTTPStore {
  // Guarantee exactly one slash between base and dataset name
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  // zarr.js's HTTPStore does `new URL(root)` with no base, so a root that's
  // just a path (e.g. "/niue-current/zarr-data/...") throws "Invalid URL".
  // Resolve it against the page origin first; absolute URLs pass through unchanged.
  const resolvedBase =
    typeof window !== "undefined" && window.location?.origin
      ? new URL(normalizedBase, window.location.origin).toString()
      : normalizedBase;
  const url = `${resolvedBase}${datasetName}`;
  let store = storeCache.get(url);
  if (!store) {
    // cache: "no-cache" forces a conditional revalidation (If-None-Match/
    // If-Modified-Since) on every request instead of trusting the browser's
    // HTTP cache freshness heuristics — without it, a forecast re-run that
    // overwrites the same S3 keys can sit invisible behind a stale cached
    // response until the user hard-refreshes. S3 honors conditional GETs, so
    // unchanged chunks still come back as a cheap 304.
    store = new HTTPStore(url, { fetchOptions: { mode: "cors", cache: "no-cache" } });
    storeCache.set(url, store);
  }
  return store;
}

/* ------------------------------------------------------------------ */
/*  Array cache – avoid reopening the same array repeatedly            */
/* ------------------------------------------------------------------ */
const arrayCache = new Map<string, Promise<import("zarr").ZarrArray>>();

interface ConsolidatedMetadata {
  entries: Record<string, unknown>;
  /** Identifies the model run for cache-busting; null while it may still be uploading. */
  version: string | null;
}
const consolidatedMetadataCache = new Map<string, Promise<ConsolidatedMetadata | null>>();

/**
 * A run's `.zmetadata` can land well before its chunks do (Niue's upload was
 * observed to take ~2h with metadata first). Chunks fetched in that window may
 * still be the previous run's, so they must not be cached as belonging to this
 * one. Until the metadata is this old, chunks are revalidated on every read.
 */
const UPLOAD_SETTLE_MS = 4 * 60 * 60 * 1000;

function getRunVersion(headers: Headers): string | null {
  const modified = Date.parse(headers.get("Last-Modified") ?? "");
  if (!Number.isFinite(modified)) return null;
  // Prefer the server's clock over the visitor's, which may be wrong.
  const serverNow = Date.parse(headers.get("Date") ?? "");
  const now = Number.isFinite(serverNow) ? serverNow : Date.now();
  return now - modified > UPLOAD_SETTLE_MS ? modified.toString(36) : null;
}

/**
 * Open (or reuse) a Zarr array under a dataset.
 */
export function getArray(
  datasetName: string,
  variable: string,
  baseUrl?: string
) {
  const store = getStore(datasetName, baseUrl);
  const key = `${store.url}/${variable}`;
  let promise = arrayCache.get(key);
  if (!promise) {
    promise = getConsolidatedMetadataStore(store, variable)
      // Stores without consolidated metadata fall back to per-array files.
      .then(async (consolidated) => {
        if (!consolidated && (await loadConsolidatedMetadata(store))) {
          throw new Error("variable is not in the dataset");
        }
        return openArray({ store: consolidated ?? store, path: variable, mode: "r" });
      })
      .catch((e: Error) => {
        arrayCache.delete(key);
        throw new Error(
          `Failed to open "${variable}" array in "${datasetName}". ` +
          `Checked both direct metadata (${store.url}/${variable}/.zarray) and consolidated metadata (${store.url}/.zmetadata). ` +
          `Original: ${e.message}`
        );
      });
    arrayCache.set(key, promise);
  }
  return promise;
}

async function loadConsolidatedMetadata(store: HTTPStore): Promise<ConsolidatedMetadata | null> {
  const key = `${store.url}/.zmetadata`;
  let promise = consolidatedMetadataCache.get(key);
  if (!promise) {
    promise = fetch(key, { cache: "no-cache" })
      .then(async (response) => {
        if (!response.ok) return null;
        const parsed = (await response.json()) as { metadata?: unknown };
        if (!parsed || typeof parsed !== "object" || !parsed.metadata || typeof parsed.metadata !== "object") {
          return null;
        }
        return {
          entries: parsed.metadata as Record<string, unknown>,
          version: getRunVersion(response.headers),
        };
      })
      .catch(() => {
        // Network failure, not "absent" — let the next caller try again.
        consolidatedMetadataCache.delete(key);
        return null;
      });
    consolidatedMetadataCache.set(key, promise);
  }
  return promise;
}

function encodeJson(value: unknown): ArrayBuffer {
  return new TextEncoder().encode(JSON.stringify(value)).buffer;
}

function normalizeStoreKey(item: string): string {
  return item.replace(/^\/+/, "");
}

async function getConsolidatedMetadataStore(
  store: HTTPStore,
  variable: string
): Promise<{
  url: string;
  getItem: (item: string, opts?: RequestInit) => Promise<ArrayBuffer>;
  setItem: (item: string, value: string | ArrayBuffer) => Promise<boolean>;
  deleteItem: (item: string) => Promise<boolean>;
  containsItem: (item: string) => Promise<boolean>;
} | null> {
  const consolidated = await loadConsolidatedMetadata(store);
  if (!consolidated || !(`${variable}/.zarray` in consolidated.entries)) return null;
  const { entries, version } = consolidated;

  const isMetadataKey = (key: string) => /(^|\/)\.z(array|group|attrs)$/.test(key);

  return {
    url: store.url,
    getItem: async (item, opts) => {
      const key = normalizeStoreKey(item);
      if (isMetadataKey(key)) {
        // .zmetadata is complete, so a missing key needs no network round-trip.
        if (!(key in entries)) throw new KeyError(key);
        return encodeJson(entries[key]);
      }
      // Once a run has settled its chunks never change, so the run version in
      // the URL lets the browser reuse them with no revalidation; the next run
      // gets new URLs. Before that, revalidate (cheap 304s when unchanged).
      const response = await fetch(`${store.url}/${key}${version ? `?v=${version}` : ""}`, {
        mode: "cors",
        cache: version ? "force-cache" : "no-cache",
        ...opts,
      });
      if (response.status === 404) throw new KeyError(key);
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
      return response.arrayBuffer();
    },
    setItem: async () => {
      throw new Error("Store is read-only");
    },
    deleteItem: async () => {
      throw new Error("Store is read-only");
    },
    containsItem: async (item) => {
      const key = normalizeStoreKey(item);
      return isMetadataKey(key) ? key in entries : store.containsItem(key);
    },
  };
}

/**
 * Decoded-data cache, keyed by store URL + variable. `getArray` only caches
 * the array *handle* (metadata) — without this, every call below would
 * re-fetch and re-decode every chunk of a coordinate array from scratch
 * (99 separate chunk requests for `time`, since its chunk size is 1).
 */
const dataCache = new Map<string, Promise<unknown>>();
const availabilityCache = new Map<string, Promise<boolean>>();

function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  let promise = dataCache.get(key) as Promise<T> | undefined;
  if (!promise) {
    promise = load().catch((e) => {
      dataCache.delete(key);
      throw e;
    });
    dataCache.set(key, promise);
  }
  return promise;
}

/**
 * Cache of in-flight and finished reads that several consumers can share
 * (e.g. the raster and the particles both need u/v). A download is cancelled
 * only when *every* consumer waiting on it has aborted. Least-recently-used
 * entries are dropped once the total weight passes `maxWeight`.
 */
class SharedReadCache<T> {
  private entries = new Map<
    string,
    { promise: Promise<T>; controller: AbortController; users: number; weight: number }
  >();
  private totalWeight = 0;

  constructor(private maxWeight: number, private weigh: (value: T) => number) {}

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string, load: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);

    let entry = this.entries.get(key);
    if (entry) {
      // Re-insert so Map order tracks recency.
      this.entries.delete(key);
      this.entries.set(key, entry);
    } else {
      const controller = new AbortController();
      const created = { promise: load(controller.signal), controller, users: 0, weight: 0 };
      entry = created;
      this.entries.set(key, created);
      created.promise.then(
        (value) => {
          if (this.entries.get(key) !== created) return;
          created.weight = this.weigh(value);
          this.totalWeight += created.weight;
          this.evict(key);
        },
        () => {
          if (this.entries.get(key) === created) this.entries.delete(key);
        }
      );
    }

    const shared = entry;
    shared.users++;
    if (!signal) return shared.promise;

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        shared.users--;
        if (shared.users === 0 && shared.weight === 0) {
          if (this.entries.get(key) === shared) this.entries.delete(key);
          shared.controller.abort();
        }
        reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      shared.promise
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  private evict(keep: string) {
    for (const [key, entry] of this.entries) {
      if (this.totalWeight <= this.maxWeight) return;
      if (key === keep || entry.weight === 0) continue; // weight 0 = still loading
      this.entries.delete(key);
      this.totalWeight -= entry.weight;
    }
  }
}

type JsonObject = Record<string, unknown>;

function parseIsoToMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Keep only millisecond precision so dates like ...000000000 parse reliably.
  const normalized = trimmed.replace(/\.(\d{3})\d+/, ".$1");
  // CF times are UTC, but Date.parse treats a zoneless date-time as local.
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(normalized) || !normalized.includes("T");
  const ms = Date.parse(hasZone ? normalized : `${normalized}Z`);
  return Number.isFinite(ms) ? ms : null;
}

async function fetchJson(path: string): Promise<JsonObject> {
  const response = await fetch(path, { cache: "no-cache" });
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}`);
  }
  return (await response.json()) as JsonObject;
}

async function loadDatasetAttrs(datasetName: string, baseUrl?: string): Promise<JsonObject> {
  const store = getStore(datasetName, baseUrl);
  const consolidated = await loadConsolidatedMetadata(store);
  if (consolidated?.entries[".zattrs"]) return consolidated.entries[".zattrs"] as JsonObject;
  const key = `${store.url}/.zattrs`;
  return cached(key, () => fetchJson(key));
}

interface ArrayMetadata {
  shape?: number[];
}

async function loadArrayMetadata(
  datasetName: string,
  variable: string,
  baseUrl?: string
): Promise<ArrayMetadata> {
  const store = getStore(datasetName, baseUrl);
  const consolidated = await loadConsolidatedMetadata(store);
  const entry = consolidated?.entries[`${variable}/.zarray`];
  if (entry) return entry as ArrayMetadata;
  const key = `${store.url}/${variable}/.zarray`;
  return cached(key, () => fetchJson(key)) as Promise<ArrayMetadata>;
}

async function inferTimeCountFromVariables(
  datasetName: string,
  baseUrl?: string
): Promise<number | null> {
  const candidates = ["temperature", "salinity", "current_speed"];
  for (const variable of candidates) {
    try {
      const meta = await loadArrayMetadata(datasetName, variable, baseUrl);
      const count = meta.shape?.[0];
      if (typeof count === "number" && Number.isFinite(count) && count > 0) {
        return count;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

async function buildFallbackTimeSteps(
  datasetName: string,
  baseUrl?: string
): Promise<string[]> {
  const attrs = await loadDatasetAttrs(datasetName, baseUrl);
  const startMs = parseIsoToMs(attrs.time_coverage_start);
  const endMs = parseIsoToMs(attrs.time_coverage_end);
  const count = await inferTimeCountFromVariables(datasetName, baseUrl);

  if (!startMs || !count || count <= 0) {
    throw new Error(
      `Dataset "${datasetName}" has no readable time coordinate and insufficient fallback metadata.`
    );
  }

  if (count === 1) {
    return [new Date(startMs).toISOString()];
  }

  const stepMs = endMs && endMs > startMs
    ? (endMs - startMs) / (count - 1)
    : 60 * 60 * 1000;

  return Array.from({ length: count }, (_, i) =>
    new Date(startMs + i * stepMs).toISOString()
  );
}

/** Number of time steps, from metadata alone; null if it isn't available. */
export async function loadTimeCount(datasetName: string, baseUrl?: string): Promise<number | null> {
  const meta = await loadArrayMetadata(datasetName, "time", baseUrl).catch(() => null);
  return meta?.shape?.[0] ?? null;
}

export function hasArray(
  datasetName: string,
  variable: string,
  baseUrl?: string
): Promise<boolean> {
  const store = getStore(datasetName, baseUrl);
  const url = `${store.url}/${variable}/.zarray`;
  let promise = availabilityCache.get(url);
  if (!promise) {
    promise = (async () => {
      const consolidated = await loadConsolidatedMetadata(store);
      if (consolidated) return `${variable}/.zarray` in consolidated.entries;
      try {
        const head = await fetch(url, { method: "HEAD", cache: "no-cache" });
        if (head.ok) return true;
      } catch {
        // Some hosts block HEAD; fall back to GET.
      }
      try {
        const get = await fetch(url, { cache: "no-cache" });
        return get.ok;
      } catch {
        // Unreachable, not necessarily absent — allow a later re-check.
        availabilityCache.delete(url);
        return false;
      }
    })();
    availabilityCache.set(url, promise);
  }
  return promise;
}

/**
 * Load a 1-D coordinate array (depth, lat, lon, ...) as plain numbers.
 */
function loadCoordinateArray(
  datasetName: string,
  variable: string,
  baseUrl?: string
): Promise<number[]> {
  const key = `${getStore(datasetName, baseUrl).url}/${variable}`;
  return cached(key, async () => {
    const arr = await getArray(datasetName, variable, baseUrl);
    const raw = await arr.get(null);

    // zarr.js returns a NestedArray — flatten to a plain number[]
    const data = raw.data as ArrayLike<number>;
    return Array.from(data);
  });
}

/* ------------------------------------------------------------------ */
/*  Depth loader                                                       */
/* ------------------------------------------------------------------ */

/**
 * Load the `depth` coordinate array from a Zarr dataset.
 * Returns an array of depth values in meters (negative = below surface).
 */
export async function loadDepthLevels(
  datasetName: string,
  baseUrl?: string
): Promise<number[]> {
  return loadCoordinateArray(datasetName, "depth", baseUrl);
}

/* ------------------------------------------------------------------ */
/*  Lat / lon loader                                                   */
/* ------------------------------------------------------------------ */

/**
 * Load the `lat`/`lon` rectilinear coordinate arrays from a Zarr dataset.
 * Datasets store `lon` in 0..360 (e.g. Niue is ~188-194°, entirely past the
 * antimeridian). We fold those down to -180..180 since map clicks/viewport
 * use that range — but only when the *whole* axis is past 180°. A domain
 * that straddles the antimeridian (e.g. Tuvalu, ~172-184°) is already
 * monotonic in raw 0..360; folding only its >180 tail would make it jump
 * from +180 to -180 mid-array and corrupt every linear-spacing calculation
 * downstream (lonStep, BitmapLayer bounds, etc.), so leave it unwrapped.
 */
export async function loadLatLon(
  datasetName: string,
  baseUrl?: string
): Promise<{ lat: number[]; lon: number[] }> {
  const [lat, lon] = await Promise.all([
    loadCoordinateArray(datasetName, "lat", baseUrl),
    loadCoordinateArray(datasetName, "lon", baseUrl),
  ]);
  const allPastAntimeridian = lon.every((v) => v > 180);
  return { lat, lon: allPastAntimeridian ? lon.map((v) => v - 360) : lon };
}

/**
 * Index of the value in `values` closest to `target`.
 */
export function findNearestIndex(values: number[], target: number): number {
  let bestIndex = 0;
  let bestDist = Infinity;
  for (let i = 0; i < values.length; i++) {
    const dist = Math.abs(values[i] - target);
    if (dist < bestDist) {
      bestDist = dist;
      bestIndex = i;
    }
  }
  return bestIndex;
}

/**
 * Like findNearestIndex, but for longitudes: `target` may arrive on a
 * different 360° wrap than the grid (e.g. -179.5 for a Tuvalu cell stored as
 * 180.5), so shift it onto the grid's range before comparing.
 */
export function findNearestLonIndex(lonValues: number[], target: number): number {
  const lonCenter = (lonValues[0] + lonValues[lonValues.length - 1]) / 2;
  return findNearestIndex(lonValues, target + Math.round((lonCenter - target) / 360) * 360);
}

/* ------------------------------------------------------------------ */
/*  Time loader                                                        */
/* ------------------------------------------------------------------ */

/**
 * Parse the CF-style `units` attribute ("hours since YYYY-MM-DD HH:MM:SS")
 * and return the epoch milliseconds of the reference date.
 */
function parseTimeUnits(units: string): { factor: number; epochMs: number } {
  // e.g. "hours since 2026-06-16 00:00:00"
  const match = units.match(
    /^(seconds|minutes|hours|days)\s+since\s+(.+)$/i
  );
  if (!match) {
    throw new Error(`Cannot parse time units: "${units}"`);
  }

  const unitStr = match[1].toLowerCase();
  // CF reference dates are UTC, but a space-separated "YYYY-MM-DD HH:MM:SS"
  // string (no "Z"/offset) is parsed by Date as *local* time — force UTC by
  // rewriting it into a proper ISO-8601 UTC string before parsing.
  const epochMs = new Date(`${match[2].trim().replace(" ", "T")}Z`).getTime();

  const FACTORS: Record<string, number> = {
    seconds: 1_000,
    minutes: 60_000,
    hours: 3_600_000,
    days: 86_400_000,
  };

  return { factor: FACTORS[unitStr], epochMs };
}

/**
 * Read the time variable's CF `units` attribute ("hours since <reference>")
 * and return that reference date as an ISO-8601 string — this is the
 * model's initialization/run time, not a forecast time step.
 */
export function loadModelInitTime(
  datasetName: string,
  baseUrl?: string
): Promise<string> {
  const key = `${getStore(datasetName, baseUrl).url}/time:init`;
  return cached(key, async () => {
    try {
      const arr = await getArray(datasetName, "time", baseUrl);
      const attrs = await arr.attrs.asObject();
      const units: string = attrs.units ?? "hours since 2026-06-16 00:00:00";
      const { epochMs } = parseTimeUnits(units);
      return new Date(epochMs).toISOString();
    } catch {
      const datasetAttrs = await loadDatasetAttrs(datasetName, baseUrl);
      const fallbackMs = parseIsoToMs(datasetAttrs.time_coverage_start);
      if (!fallbackMs) {
        throw new Error(
          `Failed to infer model init time for "${datasetName}" (missing time array and time_coverage_start).`
        );
      }
      return new Date(fallbackMs).toISOString();
    }
  });
}

/**
 * `time` is stored one step per chunk, so reading it all costs a request per
 * step. When the dataset's coverage attributes describe an evenly spaced axis,
 * derive it from those and spot-check two real values instead. Returns null
 * (caller reads the full array) if anything is missing or doesn't line up.
 */
async function deriveTimeAxis(
  arr: Awaited<ReturnType<typeof getArray>>,
  units: { factor: number; epochMs: number },
  datasetName: string,
  baseUrl?: string
): Promise<number[] | null> {
  const count = arr.shape[0];
  if (count < 4 || arr.chunks[0] >= count) return null;

  const attrs = await loadDatasetAttrs(datasetName, baseUrl).catch(() => null);
  const startMs = parseIsoToMs(attrs?.time_coverage_start);
  const endMs = parseIsoToMs(attrs?.time_coverage_end);
  if (startMs === null || endMs === null || endMs <= startMs) return null;

  const stepMs = (endMs - startMs) / (count - 1);
  const axis = Array.from({ length: count }, (_, i) => Math.round(startMs + i * stepMs));

  const samples = [1, Math.floor(count / 2)];
  const actual = await Promise.all(samples.map((i) => arr.get([i])));
  const matches = samples.every(
    (i, n) => Math.abs(units.epochMs + Number(actual[n]) * units.factor - axis[i]) < 1000
  );
  return matches ? axis : null;
}

/**
 * Load the `time` coordinate array and convert to ISO-8601 strings.
 */
export function loadTimeSteps(
  datasetName: string,
  baseUrl?: string
): Promise<string[]> {
  const key = `${getStore(datasetName, baseUrl).url}/time:iso`;
  return cached(key, async () => {
    try {
      const arr = await getArray(datasetName, "time", baseUrl);

      // Read the `units` attribute so we know the reference epoch
      const attrs = await arr.attrs.asObject();
      const units: string = attrs.units ?? "hours since 2026-06-16 00:00:00";
      const { factor, epochMs } = parseTimeUnits(units);

      const derived = await deriveTimeAxis(arr, { factor, epochMs }, datasetName, baseUrl);
      if (derived) return derived.map((ms) => new Date(ms).toISOString());

      const raw = await arr.get(null);
      const data = raw.data as ArrayLike<number>;

      return Array.from(data).map((offset) => {
        const ms = epochMs + offset * factor;
        return new Date(ms).toISOString();
      });
    } catch {
      return buildFallbackTimeSteps(datasetName, baseUrl);
    }
  });
}

/* ------------------------------------------------------------------ */
/*  Point readers – profile (all depths) / time series (all times)     */
/* ------------------------------------------------------------------ */

interface PointSelector {
  lon: number;
  lat: number;
  signal?: AbortSignal;
}

// Decoded profiles/series by grid cell, so re-inspecting a point is instant.
const pointCache = new SharedReadCache<number[]>(500, () => 1);

/** Chunks requested at once per read; more would only queue in the browser. */
const POINT_READ_CONCURRENCY = 10;

/**
 * Read every value along `axis` with the other indices fixed at `position`.
 *
 * Picks the values straight out of each decompressed chunk. zarr.js can do this
 * too, but get() first splits every chunk into per-row arrays (slow enough to
 * stall the page), and getRaw() returns wrong values when the trailing
 * dimensions are single indices.
 */
async function readAlongAxis(
  arr: Awaited<ReturnType<typeof getArray>>,
  position: number[],
  axis: number,
  storeOptions: RequestInit,
  onProgress?: (fraction: number) => void
): Promise<number[]> {
  const { shape, chunks } = arr;
  const values = new Array<number>(shape[axis]).fill(NaN);
  const chunkCount = Math.ceil(shape[axis] / chunks[axis]);
  let next = 0;
  let done = 0;

  const readNextChunks = async () => {
    while (next < chunkCount) {
      const chunkIndex = next++;
      const coords = position.map((p, d) => (d === axis ? chunkIndex : Math.floor(p / chunks[d])));
      try {
        const { data } = await arr.getRawChunk(coords, { storeOptions });
        const start = chunkIndex * chunks[axis];
        for (let i = start; i < Math.min(start + chunks[axis], shape[axis]); i++) {
          // Row-major offset of the value within its chunk.
          const offset = position.reduce((acc, p, d) => acc * chunks[d] + ((d === axis ? i : p) % chunks[d]), 0);
          values[i] = data[offset];
        }
      } catch (err) {
        // An absent chunk means "no data" in Zarr; leave those as NaN.
        if (!(err instanceof KeyError)) throw err;
      }
      onProgress?.(++done / chunkCount);
    }
  };
  await Promise.all(Array.from({ length: Math.min(POINT_READ_CONCURRENCY, chunkCount) }, readNextChunks));
  return values;
}

/**
 * Read a vertical profile (one value per depth level) of `variable` at the
 * grid cell nearest to `lon`/`lat`, for a single time step.
 */
export async function loadProfileAtPoint(
  datasetName: string,
  variable: string,
  { timeIndex, lon, lat, signal }: PointSelector & { timeIndex: number },
  baseUrl?: string
): Promise<number[]> {
  const [arr, { lat: latValues, lon: lonValues }] = await Promise.all([
    getArray(datasetName, variable, baseUrl),
    loadLatLon(datasetName, baseUrl),
  ]);
  const latIdx = findNearestIndex(latValues, lat);
  const lonIdx = findNearestLonIndex(lonValues, lon);

  const key = `${getStore(datasetName, baseUrl).url}/${variable}/${timeIndex}/:/${latIdx}/${lonIdx}`;
  return pointCache.get(
    key,
    (sharedSignal) => readAlongAxis(arr, [timeIndex, 0, latIdx, lonIdx], 1, { signal: sharedSignal }),
    signal
  );
}

/**
 * Read a full time series (one value per time step) of `variable` at the
 * grid cell nearest to `lon`/`lat`, for a single depth level.
 */
export async function loadTimeSeriesAtPoint(
  datasetName: string,
  variable: string,
  { depthIndex, lon, lat, signal, onProgress }: PointSelector & {
    depthIndex: number;
    onProgress?: (fraction: number) => void;
  },
  baseUrl?: string
): Promise<number[]> {
  const [arr, { lat: latValues, lon: lonValues }] = await Promise.all([
    getArray(datasetName, variable, baseUrl),
    loadLatLon(datasetName, baseUrl),
  ]);
  const latIdx = findNearestIndex(latValues, lat);
  const lonIdx = findNearestLonIndex(lonValues, lon);

  const key = `${getStore(datasetName, baseUrl).url}/${variable}/:/${depthIndex}/${latIdx}/${lonIdx}`;
  return pointCache.get(
    key,
    (sharedSignal) =>
      readAlongAxis(
        arr,
        [0, depthIndex, latIdx, lonIdx],
        0,
        // Hundreds of files: let the map and the quicker charts go first.
        { signal: sharedSignal, priority: "low" },
        onProgress
      ),
    signal
  );
}

/* ------------------------------------------------------------------ */
/*  Raster reader – full lat/lon slice for a single time (+ depth)     */
/* ------------------------------------------------------------------ */

export interface RasterSlice {
  data: Float32Array;
  height: number;
  width: number;
}

export interface SliceSelector {
  timeIndex: number;
  depthIndex: number;
  signal?: AbortSignal;
}

// Playback and the timeline scrubber revisit the same steps, so keep decoded
// slices — bounded by memory, since a Tuvalu slice is ~5 MB to Niue's ~1.8 MB.
const rasterSliceCache = new SharedReadCache<RasterSlice>(256 * 1024 * 1024, (s) => s.data.byteLength);

function rasterSliceKey(
  datasetName: string,
  variable: string,
  { timeIndex, depthIndex }: SliceSelector,
  baseUrl?: string
): string {
  return `${getStore(datasetName, baseUrl).url}/${variable}/${timeIndex}/${depthIndex}`;
}

/**
 * Read a full lat/lon grid slice of `variable` for one time step
 * (and, when the variable has a depth axis, one depth level).
 */
export function loadRasterSlice(
  datasetName: string,
  variable: string,
  selector: SliceSelector,
  baseUrl?: string
): Promise<RasterSlice> {
  const { timeIndex, depthIndex, signal } = selector;
  const key = rasterSliceKey(datasetName, variable, selector, baseUrl);
  return rasterSliceCache.get(key, async (sharedSignal) => {
    const arr = await getArray(datasetName, variable, baseUrl);
    const selection =
      arr.shape.length === 4
        ? [timeIndex, depthIndex, null, null]
        : [timeIndex, null, null];

    // getRaw gives one flat array; get() would split every chunk into an array
    // per row first, which costs more than decompressing it. (Safe for whole
    // lat/lon slices only — see readAlongAxis.)
    const raw = await arr.getRaw(selection, { storeOptions: { signal: sharedSignal } });
    const [height, width] = raw.shape;
    const data = raw.data instanceof Float32Array ? raw.data : Float32Array.from(raw.data);
    return { data, height, width };
  }, signal);
}

/**
 * Current speed for one time step and depth. It equals hypot(u, v), so when
 * the u/v slices are needed anyway (for the particles) or already in memory,
 * compute it rather than downloading `current_speed` as a third variable.
 */
export async function loadCurrentSpeedSlice(
  datasetName: string,
  selector: SliceSelector,
  componentsNeeded: boolean,
  baseUrl?: string
): Promise<RasterSlice> {
  const inMemory = (variable: string) =>
    rasterSliceCache.has(rasterSliceKey(datasetName, variable, selector, baseUrl));
  const useComponents =
    (componentsNeeded || (inMemory("u") && inMemory("v"))) &&
    (await Promise.all([hasArray(datasetName, "u", baseUrl), hasArray(datasetName, "v", baseUrl)])).every(Boolean);

  if (!useComponents) return loadRasterSlice(datasetName, "current_speed", selector, baseUrl);

  const [u, v] = await Promise.all([
    loadRasterSlice(datasetName, "u", selector, baseUrl),
    loadRasterSlice(datasetName, "v", selector, baseUrl),
  ]);
  const data = new Float32Array(u.data.length);
  for (let i = 0; i < data.length; i++) {
    data[i] = Math.sqrt(u.data[i] * u.data[i] + v.data[i] * v.data[i]);
  }
  return { data, height: u.height, width: u.width };
}
