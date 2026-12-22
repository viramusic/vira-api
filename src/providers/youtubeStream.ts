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

async function resolveWithPiped(sourceUrl: string, quality: "auto" | "high" | "lossless" = "auto"): Promise<string | null> {
  const videoId = extractVideoId(sourceUrl);
  if (!videoId) return null;

  for (const base of PIPED_INSTANCES) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      const res = await fetch(`${base}/streams/${encodeURIComponent(videoId)}`, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      clearTimeout(timer);
      if (!res.ok) continue;
      const json = await res.json() as any;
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
      if (sorted[0]?.url) return String(sorted[0].url);
    } catch {
      // try next instance
    }
  }
  return null;
}

export async function resolveYouTubeAudio(sourceUrl: string, quality: "auto" | "high" | "lossless" = "auto"): Promise<string | null> {
  if (youtubeBlocked()) return null;
  // yt-dlp is most reliable for getting the correct track's audio.
  const viaYtDlp = await resolveWithWorker(sourceUrl, quality);
  if (viaYtDlp) return viaYtDlp;
  return await resolveWithPiped(sourceUrl, quality);
}
