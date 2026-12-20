import { Redis } from "ioredis";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";

type CacheEntry = { value: string; expiresAt: number; staleUntil: number };
const MAX_ENTRIES = 2000;
// First stop for every lookup. Redis or Upstash, when available, share entries between servers and restarts.
const memory = new Map<string, CacheEntry>();

function memorySet(key: string, value: string, ttlSeconds: number, staleSeconds = 0) {
  memory.delete(key); // re-insert at the end, so the first key is always the oldest
  const expiresAt = Date.now() + ttlSeconds * 1000;
  memory.set(key, { value, expiresAt, staleUntil: expiresAt + staleSeconds * 1000 });
  if (memory.size > MAX_ENTRIES) memory.delete(memory.keys().next().value!);
}

let redis: Redis | null = null;
let redisReady = false;
let upstashReady = false;

function hasUpstash() {
  return Boolean(env.upstashRedisRestUrl && env.upstashRedisRestToken && !env.upstashRedisRestUrl.includes("YOUR_"));
}

const UPSTASH_RETRY_MS = 60_000;
let upstashDownUntil = 0;

/** `ok: false` means Upstash can't be reached. It's then skipped for a minute instead of slowing every request. */
async function upstashCmd<T = unknown>(command: unknown[]): Promise<{ ok: boolean; result: T | null }> {
  if (Date.now() < upstashDownUntil) return { ok: false, result: null };
  try {
    const res = await fetch(env.upstashRedisRestUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.upstashRedisRestToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(1500),
    });
    const json = await res.json() as any;
    if (!res.ok || json?.error) throw new Error(json?.error || `status ${res.status}`);
    return { ok: true, result: (json?.result ?? null) as T | null };
  } catch (err: any) {
    upstashDownUntil = Date.now() + UPSTASH_RETRY_MS;
    logger.warn({ err: err?.cause?.code || err?.message }, "Upstash unavailable; using the in-memory cache");
    return { ok: false, result: null };
  }
}

export function initCache() {
  if (hasUpstash()) {
    upstashReady = true;
    logger.info("Upstash Redis REST configured");
    return;
  }
  if (!env.redisUrl) {
    logger.info("Redis not configured; using in-memory cache fallback");
    return;
  }
  try {
    redis = new Redis(env.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
    redis.on("ready", () => {
      redisReady = true;
      logger.info("Redis connected");
    });
    redis.on("error", (err: Error) => {
      redisReady = false;
      logger.warn({ err: err.message }, "Redis error; falling back to memory cache");
    });
    void redis.connect().catch((err: Error) => {
      redisReady = false;
      logger.warn({ err: err.message }, "Redis connect failed; using memory cache fallback");
    });
  } catch (err) {
    logger.warn({ err }, "Redis init failed; using memory cache fallback");
    redis = null;
  }
}

function parse<T>(value: string): T | null {
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

async function remoteGet(key: string): Promise<string | null> {
  if (upstashReady) return (await upstashCmd<string>(["GET", key])).result;
  if (redis && redisReady) return redis.get(key).catch(() => null);
  return null;
}

function remoteSet(key: string, value: string, ttlSeconds: number) {
  if (upstashReady) void upstashCmd(["SET", key, value, "EX", Math.ceil(ttlSeconds)]);
  else if (redis && redisReady) void redis.set(key, value, "EX", Math.ceil(ttlSeconds)).catch(() => {});
}

export async function cacheGet<T>(key: string): Promise<T | null> {
  const entry = memory.get(key);
  if (entry && Date.now() < entry.expiresAt) return parse<T>(entry.value);
  const remote = await remoteGet(key);
  if (typeof remote !== "string") return null;
  memorySet(key, remote, 60);
  return parse<T>(remote);
}

export async function cacheSet(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  const payload = JSON.stringify(value);
  memorySet(key, payload, ttlSeconds);
  remoteSet(key, payload, ttlSeconds); // nobody needs to wait for this
}

const inFlight = new Map<string, Promise<unknown>>();

type CachedOptions<T> = {
  /** Seconds the value is fresh, or a function of the value. */
  ttl: number | ((value: T) => number);
  /** For this many seconds after that, answer with the old value and refresh it in the background. */
  stale?: number;
  /** Return false for results not worth keeping, such as an empty search. */
  keep?: (value: T) => boolean;
  /** Never share with other servers. */
  local?: boolean;
  /** Ignore what's cached and replace it. */
  refresh?: boolean;
};

/** Cached result of `load`. Identical requests made at the same time share one call. */
export async function cached<T>(key: string, options: CachedOptions<T>, load: () => Promise<T>): Promise<T> {
  const { ttl, stale = 0, keep = () => true, local = false, refresh = false } = options;
  const run = (): Promise<T> => {
    const running = inFlight.get(key) as Promise<T> | undefined;
    if (running) return running;
    const job = load()
      .then((value) => {
        const seconds = typeof ttl === "function" ? ttl(value) : ttl;
        if (seconds > 0 && keep(value)) {
          const payload = JSON.stringify(value);
          memorySet(key, payload, seconds, stale);
          if (!local) remoteSet(key, payload, seconds);
        }
        return value;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, job);
    return job;
  };
  if (refresh) return run();

  const entry = memory.get(key);
  if (entry) {
    const value = Date.now() < entry.staleUntil ? parse<T>(entry.value) : null;
    if (value !== null && Date.now() < entry.expiresAt) return value;
    if (value !== null) {
      void run().catch(() => {});
      return value;
    }
    memory.delete(key);
  }
  if (!local && !inFlight.has(key)) {
    const remote = await remoteGet(key);
    const value = typeof remote === "string" ? parse<T>(remote) : null;
    if (value !== null) {
      memorySet(key, remote!, 60, stale);
      return value;
    }
  }
  return run();
}

export async function cacheStatus(): Promise<{ type: "redis" | "memory" | "upstash"; ok: boolean; detail?: string }> {
  if (upstashReady) {
    const pong = await upstashCmd<string>(["PING"]);
    if (pong.result === "PONG") return { type: "upstash", ok: true };
    return { type: "upstash", ok: false, detail: "Upstash unreachable, using memory fallback" };
  }
  if (redis && redisReady) {
    try {
      await redis.ping();
      return { type: "redis", ok: true };
    } catch (err) {
      return { type: "redis", ok: false, detail: err instanceof Error ? err.message : "ping failed" };
    }
  }
  return { type: "memory", ok: true, detail: env.redisUrl ? "redis not connected, using memory fallback" : "redis not configured" };
}

export async function closeCache(): Promise<void> {
  if (redis) {
    try {
      await redis.quit();
    } catch {
      try { redis.disconnect(); } catch {}
    }
  }
}
