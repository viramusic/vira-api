import { resolveWithWorker } from "./ytDlpWorker.js";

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

async function resolveWithPiped(sourceUrl: string): Promise<string | null> {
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
            let sc = 0;
            if (mime.includes("audio/mp4") || mime.includes("m4a")) sc += 10;
            if (mime.includes("audio/webm")) sc += 5;
            sc += Math.min(Number(s.bitrate) || 0, 512000) / 100000;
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

export async function resolveYouTubeAudio(sourceUrl: string): Promise<string | null> {
  // yt-dlp is most reliable for getting the correct track's audio.
  const viaYtDlp = await resolveWithWorker(sourceUrl);
  if (viaYtDlp) return viaYtDlp;
  return await resolveWithPiped(sourceUrl);
}
