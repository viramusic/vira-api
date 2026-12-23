import { Redis } from "ioredis";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";

type CacheEntry = { value: string; expiresAt: number; staleUntil: number };
const MAX_ENTRIES = 2000;
// First stop for every lookup. Redis or Upstash, when available, share entries between servers and restarts.
const memory = new Map<string, CacheEntry>();

function memorySet(
    key: string,
    value: string,
    ttlSeconds: number,
    staleSeconds = 0,
) {
    memory.delete(key); // re-insert at the end, so the first key is always the oldest
    const expiresAt = Date.now() + ttlSeconds * 1000;
    memory.set(key, {
        value,
        expiresAt,
        staleUntil: expiresAt + staleSeconds * 1000,
    });
    if (memory.size > MAX_ENTRIES) memory.delete(memory.keys().next().value!);
}

let redis: Redis | null = null;
let redisReady = false;
let upstashReady = false;

function hasUpstash() {
    return Boolean(
        env.upstashRedisRestUrl &&
        env.upstashRedisRestToken &&
        !env.upstashRedisRestUrl.includes("YOUR_"),
    );
}

const UPSTASH_RETRY_MS = 60_000;
let upstashDownUntil = 0;

/** `ok: false` means Upstash can't be reached. It's then skipped for a minute instead of slowing every request. */
async function upstashCmd<T = unknown>(
    command: unknown[],
): Promise<{ ok: boolean; result: T | null }> {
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
        const json = (await res.json()) as any;
        if (!res.ok || json?.error)
            throw new Error(json?.error || `status ${res.status}`);
        return { ok: true, result: (json?.result ?? null) as T | null };
    } catch (err: any) {
        upstashDownUntil = Date.now() + UPSTASH_RETRY_MS;
        logger.warn(
            { err: err?.cause?.code || err?.message },
            "Upstash unavailable; using the in-memory cache",
        );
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
        redis = new Redis(env.redisUrl, {
            lazyConnect: true,
            maxRetriesPerRequest: 1,
        });
        redis.on("ready", () => {
            redisReady = true;
            logger.info("Redis connected");
        });
        redis.on("error", (err: Error) => {
            redisReady = false;
            logger.warn(
                { err: err.message },
                "Redis error; falling back to memory cache",
            );
        });
        void redis.connect().catch((err: Error) => {
            redisReady = false;
            logger.warn(
                { err: err.message },
                "Redis connect failed; using memory cache fallback",
            );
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

function hasRemote(): boolean {
    return upstashReady || Boolean(redis && redisReady);
}

async function remoteSet(key: string, value: string, ttlSeconds: number) {
    if (upstashReady)
        await upstashCmd(["SET", key, value, "EX", Math.ceil(ttlSeconds)]);
    else if (redis && redisReady)
        await redis
            .set(key, value, "EX", Math.ceil(ttlSeconds))
            .catch(() => {});
}

export async function cacheGet<T>(key: string): Promise<T | null> {
    const entry = memory.get(key);
    if (entry && Date.now() < entry.expiresAt) return parse<T>(entry.value);
    const remote = await remoteGet(key);
    if (typeof remote !== "string") return null;
    memorySet(key, remote, 60);
    return parse<T>(remote);
}

export async function cacheSet(
    key: string,
    value: unknown,
    ttlSeconds: number,
    options?: { local?: boolean },
): Promise<void> {
    const payload = JSON.stringify(value);
    // Security-sensitive values pass local:false when a shared cache is configured,
    // so another server can't replay a deleted value from its local memory.
    if (options?.local !== false || !hasRemote())
        memorySet(key, payload, ttlSeconds);
    await remoteSet(key, payload, ttlSeconds);
}

/** Reads a value without seeding the local memory cache when Redis/Upstash is available. */
export async function cacheGetSecure<T>(key: string): Promise<T | null> {
    if (hasRemote()) {
        const remote = await remoteGet(key);
        return typeof remote === "string" ? parse<T>(remote) : null;
    }
    const entry = memory.get(key);
    if (entry && Date.now() < entry.expiresAt) return parse<T>(entry.value);
    return null;
}

const TAKE_SCRIPT =
    "local v=redis.call('GET',KEYS[1]); if v then redis.call('DEL',KEYS[1]) end; return v";
const INCR_SCRIPT =
    "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return n";

async function remoteTake(key: string): Promise<string | null> {
    if (upstashReady)
        return (await upstashCmd<string>(["EVAL", TAKE_SCRIPT, "1", key])).result;
    if (redis && redisReady)
        return (await redis.eval(TAKE_SCRIPT, 1, key).catch(() => null)) as
            | string
            | null;
    return null;
}

/** Atomically reads and removes a one-time value. Concurrent callers only ever get one result. */
export async function cacheTake<T>(key: string): Promise<T | null> {
    if (hasRemote()) {
        memory.delete(key);
        const remote = await remoteTake(key);
        return typeof remote === "string" ? parse<T>(remote) : null;
    }
    const entry = memory.get(key);
    memory.delete(key);
    if (entry && Date.now() < entry.expiresAt) return parse<T>(entry.value);
    return null;
}

const counters = new Map<string, { count: number; expiresAt: number }>();

async function remoteIncrement(
    key: string,
    ttlSeconds: number,
): Promise<number | null> {
    if (upstashReady) {
        const result = await upstashCmd<number>([
            "EVAL",
            INCR_SCRIPT,
            "1",
            key,
            String(Math.ceil(ttlSeconds)),
        ]);
        return typeof result.result === "number" ? result.result : null;
    }
    if (redis && redisReady) {
        const result = await redis
            .eval(INCR_SCRIPT, 1, key, String(Math.ceil(ttlSeconds)))
            .catch(() => null);
        return typeof result === "number" ? result : null;
    }
    return null;
}

/** Atomic counter with expiry, used for rate limits/attempt limits shared between servers. */
export async function cacheIncrement(
    key: string,
    ttlSeconds: number,
): Promise<number> {
    if (hasRemote()) {
        const remote = await remoteIncrement(key, ttlSeconds);
        if (remote !== null) return remote;
    }
    const now = Date.now();
    const hit = counters.get(key);
    if (!hit || now >= hit.expiresAt) {
        counters.set(key, { count: 1, expiresAt: now + ttlSeconds * 1000 });
        if (counters.size > MAX_ENTRIES) {
            const oldest = counters.keys().next().value;
            if (oldest !== undefined) counters.delete(oldest);
        }
        return 1;
    }
    hit.count += 1;
    return hit.count;
}

/** Current value of an atomic counter without incrementing it. */
export async function cacheCount(key: string): Promise<number> {
    if (hasRemote()) {
        const remote = await remoteGet(key);
        const value = Number(remote);
        return Number.isFinite(value) && value > 0 ? value : 0;
    }
    const hit = counters.get(key);
    return hit && Date.now() < hit.expiresAt ? hit.count : 0;
}

/** Removes a one-time value everywhere, so a second server can't serve it again. */
export async function cacheDelete(key: string): Promise<void> {
    memory.delete(key);
    counters.delete(key);
    if (upstashReady) await upstashCmd(["DEL", key]);
    else if (redis && redisReady) await redis.del(key).catch(() => {});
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
export async function cached<T>(
    key: string,
    options: CachedOptions<T>,
    load: () => Promise<T>,
): Promise<T> {
    const {
        ttl,
        stale = 0,
        keep = () => true,
        local = false,
        refresh = false,
    } = options;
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
        const value =
            Date.now() < entry.staleUntil ? parse<T>(entry.value) : null;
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

export async function cacheStatus(): Promise<{
    type: "redis" | "memory" | "upstash";
    ok: boolean;
    detail?: string;
}> {
    if (upstashReady) {
        const pong = await upstashCmd<string>(["PING"]);
        if (pong.result === "PONG") return { type: "upstash", ok: true };
        return {
            type: "upstash",
            ok: false,
            detail: "Upstash unreachable, using memory fallback",
        };
    }
    if (redis && redisReady) {
        try {
            await redis.ping();
            return { type: "redis", ok: true };
        } catch (err) {
            return {
                type: "redis",
                ok: false,
                detail: err instanceof Error ? err.message : "ping failed",
            };
        }
    }
    return {
        type: "memory",
        ok: true,
        detail: env.redisUrl
            ? "redis not connected, using memory fallback"
            : "redis not configured",
    };
}

export async function closeCache(): Promise<void> {
    if (redis) {
        try {
            await redis.quit();
        } catch {
            try {
                redis.disconnect();
            } catch {}
        }
    }
}
