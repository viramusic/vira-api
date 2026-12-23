import { resolveWithWorker, youtubeBlocked } from "./ytDlpWorker.js";

// Best-effort YouTube audio URL resolver for browser playback.
// Tries local yt-dlp first (reliable), then public Piped instances as fallback.

const PIPED_INSTANCES = [
    "https://pipedapi.kavin.rocks",
    "https://pipedapi.reallyaweso.me",
    "https://pipedapi.adminforge.de",
    "https://api.piped.private.coffee",
];

export function extractVideoId(urlOrId: string): string | null {
    if (/^[a-zA-Z0-9_-]{11}$/.test(urlOrId)) return urlOrId;
    try {
        const u = new URL(urlOrId);
        if (u.hostname.includes("youtu.be")) return u.pathname.slice(1) || null;
        const v = u.searchParams.get("v");
        if (v) return v;
    } catch {}
    return null;
}

function pickPipedAudio(json: any, quality: "auto" | "high" | "lossless"): string | null {
    const audioStreams: any[] = Array.isArray(json?.audioStreams) ? json.audioStreams : [];
    const sorted = audioStreams
        .filter((s) => s?.url)
        .sort((a, b) => {
            const score = (s: any) => {
                const mime = String(s.mimeType || "");
                const bitrate = Math.min(Number(s.bitrate) || 0, 2048000);
                let sc = bitrate / 1000;
                if (mime.includes("audio/mp4") || mime.includes("m4a")) sc += 20;
                if (mime.includes("audio/webm")) sc += 10;
                if (quality === "lossless" || quality === "high") sc += bitrate / 500;
                return sc;
            };
            return score(b) - score(a);
        });
    return sorted[0]?.url ? String(sorted[0].url) : null;
}

/** Public instances sometimes hand out links that are already dead; only accept sound that answers. */
async function linkAnswers(url: string): Promise<boolean> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 3000);
    try {
        const res = await fetch(url, {
            headers: { Range: "bytes=0-" },
            signal: abort.signal,
        });
        const type = res.headers?.get("content-type") || "";
        return res.ok && !/text\/html/i.test(type);
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
        abort.abort();
    }
}

async function resolveWithPipedInstance(
    base: string,
    sourceUrl: string,
    quality: "auto" | "high" | "lossless" = "auto",
): Promise<string | null> {
    const videoId = extractVideoId(sourceUrl);
    if (!videoId) return null;
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 6000);
        try {
            const res = await fetch(
                `${base}/streams/${encodeURIComponent(videoId)}`,
                {
                    signal: controller.signal,
                    headers: { Accept: "application/json" },
                },
            );
            if (!res.ok) return null;
            const url = pickPipedAudio(await res.json(), quality);
            return url && (await linkAnswers(url)) ? url : null;
        } finally {
            clearTimeout(timer);
        }
    } catch {
        return null;
    }
}

/** Runs lookups together and returns the first real audio link. */
function firstUrl(attempts: Promise<string | null>[]): Promise<string | null> {
    return new Promise((resolve) => {
        let left = attempts.length;
        let done = false;
        if (!left) {
            resolve(null);
            return;
        }
        for (const attempt of attempts) {
            void attempt
                .catch(() => null)
                .then((url) => {
                    if (done) return;
                    if (url) {
                        done = true;
                        resolve(url);
                        return;
                    }
                    if (--left === 0) {
                        done = true;
                        resolve(null);
                    }
                });
        }
    });
}

export async function resolveYouTubeAudio(
    sourceUrl: string,
    quality: "auto" | "high" | "lossless" = "auto",
): Promise<string | null> {
    if (youtubeBlocked()) return null;
    // yt-dlp is the most reliable; public Piped instances can answer sooner, so race them all.
    const attempts: Promise<string | null>[] = [
        resolveWithWorker(sourceUrl, quality).catch(() => null),
        ...PIPED_INSTANCES.map((base) => resolveWithPipedInstance(base, sourceUrl, quality)),
    ];
    return await firstUrl(attempts);
}
