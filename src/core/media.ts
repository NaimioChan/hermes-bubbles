/**
 * Loading policy for `MEDIA:` images.
 *
 * A reply can name dozens of absolute paths, and every one of them costs a
 * gateway file read, a base64 encode, and a data URL held in tab memory. Four
 * guards live here, all decided without a DOM so they can be unit tested
 * (AGENTS.md 铁律 1) — the UI only asks this module for permission and tickets.
 *
 * 1. `MEDIA_AUTO_LIMIT` images per message load immediately; a long tail is
 *    collapsed behind a "show the rest" control, so a runaway reply cannot turn
 *    into 200 requests.
 * 2. Requests are deduplicated per path and shared between components. The last
 *    consumer to leave aborts the request, so a reply that scrolls past does not
 *    keep a transfer alive.
 * 3. A decoded image above `MEDIA_MAX_BYTES` is refused. The filesystem reader
 *    returns base64, which adds a third on top; a handful of large images can
 *    exhaust the tab. This cannot save the bandwidth already spent (the bytes
 *    arrive with the reply), but it keeps them out of the DOM and the cache.
 * 4. The cache is bounded by both entry count and total bytes, because a long
 *    transcript would otherwise pin every image it ever showed.
 */

/** Images loaded automatically per message; the rest render as their path. */
export const MEDIA_AUTO_LIMIT = 5;

/** Largest decoded image this plugin will hold in memory. */
export const MEDIA_MAX_BYTES = 8 * 1024 * 1024;

/** Distinct images kept for re-renders (scrolling, tab switches, streaming). */
export const MEDIA_CACHE_LIMIT = 24;

/** Total decoded bytes kept; entries are evicted oldest-first until it fits. */
export const MEDIA_CACHE_BYTES = 32 * 1024 * 1024;

/** Injected transport. The UI passes `SDK.fetchJSON`; tests pass a fake. */
export interface MediaFetcher {
  (path: string, signal: AbortSignal): Promise<unknown>;
}

/** One consumer's handle on a request; `release()` is called on unmount. */
export interface MediaTicket {
  /** Resolves the data URL, or null when the route refused / the image is too big. */
  promise: Promise<string | null>;
  release(): void;
}

export interface MediaStore {
  load(path: string): MediaTicket;
}

export interface MediaBudget {
  /**
   * May this path load? A path already admitted keeps its slot — the same file
   * named twice in one reply costs one image, not two.
   */
  take(path: string): boolean;
  readonly used: number;
}

/** A per-message budget; created once per render of one reply. */
export function createMediaBudget(limit = MEDIA_AUTO_LIMIT): MediaBudget {
  let used = 0;
  const admitted = new Set<string>();
  return {
    take(path) {
      if (admitted.has(path)) return true;
      if (used >= limit) return false;
      admitted.add(path);
      used += 1;
      return true;
    },
    get used() {
      return used;
    },
  };
}

/**
 * The data URL in an `/api/fs/read-data-url` reply, or null.
 *
 * Only `data:image/…` is accepted: the payload is handed to an `<img src>`, and
 * anything else is either a route change or a reply shape this plugin does not
 * understand. A missing `dataUrl` is the normal "file is gone" answer, not an
 * error.
 */
export function readDataUrl(reply: unknown): string | null {
  if (!reply || typeof reply !== "object") return null;
  const value = (reply as { dataUrl?: unknown }).dataUrl;
  if (typeof value !== "string" || !value.startsWith("data:image/")) return null;
  return value;
}

/** Decoded size of a base64 data URL; 0 when the string is not one. */
export function dataUrlBytes(value: unknown): number {
  if (typeof value !== "string" || !value.startsWith("data:")) return 0;
  const comma = value.indexOf(",");
  if (comma < 0) return 0;
  const meta = value.slice(5, comma);
  if (!meta.includes(";base64")) return 0;
  const payload = value.slice(comma + 1).replace(/\s+/g, "");
  if (!payload) return 0;
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

/** The last path segment, for an `<img alt>` that a screen reader can say. */
export function fileNameOf(path: string): string {
  const parts = path.split(/[\\/]/);
  const last = parts[parts.length - 1] ?? "";
  return last || path;
}

/**
 * A per-SDK image store: cache + in-flight sharing + abort.
 *
 * `refs` counts live consumers rather than mounting components, so two bubbles
 * (or a re-render and a remount) never issue the same request twice; the request
 * is only aborted when nothing on screen wants it any more.
 */
export function createMediaStore(
  fetchImpl: MediaFetcher,
  options: { maxCacheBytes?: number } = {},
): MediaStore {
  const maxCacheBytes = options.maxCacheBytes ?? MEDIA_CACHE_BYTES;
  const cache = new Map<string, { dataUrl: string; bytes: number }>();
  let cachedBytes = 0;
  /**
   * Paths whose answer is final: the image exists but is too large to hold.
   * A missing file and a transport failure are both retryable — an agent can
   * write a path after naming it, and a 401 can follow a token rotation. This
   * set intentionally lives for the store's lifetime; the WeakMap owner drops
   * the whole store when its SDK instance is replaced.
   */
  const settled = new Set<string>();
  const inflight = new Map<string, { promise: Promise<string | null>; controller: AbortController; refs: number }>();

  const remember = (path: string, dataUrl: string) => {
    const bytes = dataUrlBytes(dataUrl);
    cache.set(path, { dataUrl, bytes });
    cachedBytes += bytes;
    // Oldest-first eviction: a hint from an earlier scroll does not outrank the
    // images the user is looking at now.
    while (cache.size > 1 && (cache.size > MEDIA_CACHE_LIMIT || cachedBytes > maxCacheBytes)) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      const evicted = cache.get(oldest);
      cache.delete(oldest);
      cachedBytes -= evicted?.bytes ?? 0;
    }
  };

  /** Cache hit, refreshed to the young end so eviction is LRU rather than FIFO. */
  const recall = (path: string): string | null => {
    const hit = cache.get(path);
    if (!hit) return null;
    cache.delete(path);
    cache.set(path, hit);
    return hit.dataUrl;
  };

  const load = (path: string): MediaTicket => {
    const cached = recall(path);
    if (cached !== null) return { promise: Promise.resolve(cached), release() {} };
    if (settled.has(path)) return { promise: Promise.resolve(null), release() {} };

    let entry = inflight.get(path);
    if (!entry) {
      const controller = new AbortController();
      // `created` is referenced from its own settle handlers, so a request that
      // finishes after its entry was replaced must not delete the replacement.
      const created: { promise: Promise<string | null>; controller: AbortController; refs: number } = {
        promise: Promise.resolve(null),
        controller,
        refs: 0,
      };
      created.promise = fetchImpl(path, controller.signal)
        .then(
          (reply) => {
            const dataUrl = readDataUrl(reply);
            if (!dataUrl) {
              // Missing *now*. An agent can name a path before writing it, and a
              // later step can overwrite the same scratch file, so this is not a
              // verdict — the next mount is allowed to look again.
              return null;
            }
            if (dataUrlBytes(dataUrl) > MEDIA_MAX_BYTES) {
              // Too big is a property of this file, not of this moment.
              settled.add(path);
              return null;
            }
            remember(path, dataUrl);
            return dataUrl;
          },
          () => {
            // Transient: a 401, a dropped socket, or our own abort. The path
            // stays eligible, so the next mount can ask again.
            return null;
          },
        )
        .finally(() => {
          if (inflight.get(path) === created) inflight.delete(path);
        });
      inflight.set(path, created);
      entry = created;
    }

    const current = entry;
    current.refs += 1;
    return {
      promise: current.promise,
      release() {
        current.refs -= 1;
        if (current.refs > 0) return;
        current.controller.abort();
        if (inflight.get(path) === current) inflight.delete(path);
      },
    };
  };

  return { load };
}
