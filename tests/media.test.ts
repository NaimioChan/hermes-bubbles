import { describe, expect, it } from "vitest";

import {
  createMediaBudget,
  createMediaStore,
  dataUrlBytes,
  fileNameOf,
  readDataUrl,
  MEDIA_AUTO_LIMIT,
  MEDIA_CACHE_LIMIT,
  MEDIA_MAX_BYTES,
} from "../src/core/media";

const PNG = "data:image/png;base64,iVBORw0KGgo=";

describe("core/media: per-message budget", () => {
  it("allows five images and defers the rest", () => {
    const budget = createMediaBudget();
    const verdicts = Array.from({ length: MEDIA_AUTO_LIMIT + 3 }, (_, i) => budget.take(`/tmp/${i}.png`));
    expect(verdicts.slice(0, MEDIA_AUTO_LIMIT).every(Boolean)).toBe(true);
    expect(verdicts.slice(MEDIA_AUTO_LIMIT).some(Boolean)).toBe(false);
    expect(budget.used).toBe(MEDIA_AUTO_LIMIT);
  });

  it("honours a custom limit", () => {
    const budget = createMediaBudget(1);
    expect(budget.take("/tmp/a.png")).toBe(true);
    expect(budget.take("/tmp/b.png")).toBe(false);
  });

  it("counts a repeated path once", () => {
    const budget = createMediaBudget(2);
    expect(budget.take("/tmp/a.png")).toBe(true);
    expect(budget.take("/tmp/a.png")).toBe(true);
    expect(budget.used).toBe(1);
    expect(budget.take("/tmp/b.png")).toBe(true);
    expect(budget.take("/tmp/c.png")).toBe(false);
  });
});

describe("core/media: alt text", () => {
  it("uses the last path segment", () => {
    expect(fileNameOf("C:\\Users\\dev\\my files\\a.png")).toBe("a.png");
    expect(fileNameOf("/home/user/cache/b.png")).toBe("b.png");
    expect(fileNameOf("c.png")).toBe("c.png");
  });
});

describe("core/media: data URL parsing", () => {
  it("accepts an image payload and nothing else", () => {
    expect(readDataUrl({ data_url: PNG })).toBe(PNG);
    expect(readDataUrl({ data_url: "data:text/html;base64,PGI+" })).toBeNull();
    expect(readDataUrl({ data_url: "" })).toBeNull();
    expect(readDataUrl({})).toBeNull();
    expect(readDataUrl(null)).toBeNull();
    expect(readDataUrl("nope")).toBeNull();
  });

  it("decodes the base64 length, padding included", () => {
    expect(dataUrlBytes("data:image/png;base64,AAAA")).toBe(3);
    expect(dataUrlBytes("data:image/png;base64,AAA=")).toBe(2);
    expect(dataUrlBytes("data:image/png;base64,AA==")).toBe(1);
    expect(dataUrlBytes("data:image/png,raw")).toBe(0);
    expect(dataUrlBytes("nope")).toBe(0);
  });
});

describe("core/media: store", () => {
  it("shares one request between consumers and caches the result", async () => {
    const calls: string[] = [];
    const store = createMediaStore(async (path) => {
      calls.push(path);
      return { data_url: PNG };
    });

    const first = store.load("/tmp/a.png");
    const second = store.load("/tmp/a.png");
    await expect(first.promise).resolves.toBe(PNG);
    await expect(second.promise).resolves.toBe(PNG);
    expect(calls).toEqual(["/tmp/a.png"]);

    // A remount (streaming re-parse, tab switch) hits the cache, not the route.
    await expect(store.load("/tmp/a.png").promise).resolves.toBe(PNG);
    expect(calls).toHaveLength(1);
  });

  it("keeps the path on a transient failure and retries on the next mount", async () => {
    let calls = 0;
    const store = createMediaStore(async () => {
      calls += 1;
      if (calls === 1) throw new Error("401 Unauthorized");
      return { data_url: PNG };
    });

    await expect(store.load("/tmp/a.png").promise).resolves.toBeNull();
    // A 401 after a token rotation is transient: the next mount may succeed.
    await expect(store.load("/tmp/a.png").promise).resolves.toBe(PNG);
    expect(calls).toBe(2);
  });

  it("retries a missing file on the next mount", async () => {
    let calls = 0;
    const store = createMediaStore(async () => {
      calls += 1;
      // Named before it was written: the first look finds nothing.
      if (calls === 1) return { data_url: "" };
      return { data_url: PNG };
    });

    await expect(store.load("/tmp/a.png").promise).resolves.toBeNull();
    await expect(store.load("/tmp/a.png").promise).resolves.toBe(PNG);
    expect(calls).toBe(2);
  });

  it("aborts the transfer when the last consumer leaves", async () => {
    const seen: { signal: AbortSignal | null } = { signal: null };
    const store = createMediaStore((_path, signal) => {
      seen.signal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    });

    const ticket = store.load("/tmp/a.png");
    expect(seen.signal?.aborted).toBe(false);
    ticket.release();
    expect(seen.signal?.aborted).toBe(true);
    await expect(ticket.promise).resolves.toBeNull();
  });

  it("waits for every consumer before aborting", async () => {
    const state: { signal: AbortSignal | null } = { signal: null };
    const store = createMediaStore((_path, incoming) => {
      state.signal = incoming;
      return new Promise((_resolve, reject) => {
        incoming.addEventListener("abort", () => reject(new Error("aborted")));
      });
    });

    const a = store.load("/tmp/a.png");
    const b = store.load("/tmp/a.png");
    a.release();
    expect(state.signal?.aborted).toBe(false);
    b.release();
    expect(state.signal?.aborted).toBe(true);
  });

  it("lets a later mount retry after an abort", async () => {
    let calls = 0;
    const store = createMediaStore((_path, signal) => {
      calls += 1;
      if (calls === 1) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }
      return Promise.resolve({ data_url: PNG });
    });

    const first = store.load("/tmp/a.png");
    first.release();
    await expect(first.promise).resolves.toBeNull();

    // An aborted request is not a verdict on the file.
    await expect(store.load("/tmp/a.png").promise).resolves.toBe(PNG);
    expect(calls).toBe(2);
  });

  it("refuses an image above the memory cap", async () => {
    const oversized = `data:image/png;base64,${"A".repeat(Math.ceil((MEDIA_MAX_BYTES * 4) / 3) + 4)}`;
    expect(dataUrlBytes(oversized)).toBeGreaterThan(MEDIA_MAX_BYTES);

    let calls = 0;
    const store = createMediaStore(async () => {
      calls += 1;
      return { data_url: oversized };
    });

    await expect(store.load("/tmp/big.png").promise).resolves.toBeNull();
    await expect(store.load("/tmp/big.png").promise).resolves.toBeNull();
    expect(calls).toBe(1);
  });

  it("does not let a settling request drop a newer one for the same path", async () => {
    let calls = 0;
    const store = createMediaStore((_path, signal) => {
      calls += 1;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    });

    const first = store.load("/tmp/a.png");
    first.release(); // aborts #1; its rejection settles a microtask later
    const second = store.load("/tmp/a.png"); // #2 starts before #1 settles
    await first.promise; // let #1's cleanup run
    const third = store.load("/tmp/a.png");

    // #3 must join #2, not open a second transfer for the same path.
    expect(calls).toBe(2);
    second.release();
    third.release();
  });

  it("evicts by total bytes, not only by entry count", async () => {
    expect(dataUrlBytes(PNG)).toBe(8);
    let calls = 0;
    const store = createMediaStore(
      async () => {
        calls += 1;
        return { data_url: PNG };
      },
      { maxCacheBytes: 10 }, // one 8-byte image fits; two do not
    );

    await store.load("/tmp/a.png").promise;
    await store.load("/tmp/b.png").promise;
    await store.load("/tmp/a.png").promise; // evicted by the byte cap
    expect(calls).toBe(3);
  });

  it("keeps the cache bounded", async () => {
    let calls = 0;
    const store = createMediaStore(async () => {
      calls += 1;
      return { data_url: PNG };
    });

    for (let i = 0; i < MEDIA_CACHE_LIMIT + 1; i += 1) {
      await store.load(`/tmp/${i}.png`).promise;
    }
    expect(calls).toBe(MEDIA_CACHE_LIMIT + 1);

    // The oldest entry was evicted, so it is fetched again.
    await store.load("/tmp/0.png").promise;
    expect(calls).toBe(MEDIA_CACHE_LIMIT + 2);
  });
});
