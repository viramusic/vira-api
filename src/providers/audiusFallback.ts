import { cleanArtistName } from "../services/artistName.js";
import type { NormalizedTrack } from "./types.js";

type AudiusTrack = {
    id: string;
    title: string;
    duration?: number;
    artwork?: { "480x480"?: string; "150x150"?: string } | null;
    user?: { name?: string; handle?: string };
};

let hostCache: string | null = null;

async function getHost(): Promise<string> {
    if (hostCache) return hostCache;
    const res = await fetch("https://api.audius.co", {
        signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error("Audius host discovery failed");
    const json = (await res.json()) as any;
    const host = json?.data?.[0];
    if (!host) throw new Error("No Audius host");
    hostCache = String(host).replace(/\/$/, "");
    return hostCache;
}

export async function searchOnlineTracks(
    query: string,
    limit = 5,
): Promise<NormalizedTrack[]> {
    const host = await getHost();
    const url = `${host}/v1/tracks/search?query=${encodeURIComponent(query)}&app_name=Vira&limit=${limit}`;
    const res = await fetch(url, {
        signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`Audius search failed ${res.status}`);
    const json = (await res.json()) as any;
    const data: AudiusTrack[] = Array.isArray(json?.data) ? json.data : [];
    return data.map((t) => ({
        id: `audius:${t.id}`,
        provider: "audius",
        title: t.title || "Untitled",
        artist: {
            id: "",
            name: cleanArtistName(t.user?.name || t.user?.handle || "Unknown Artist", t.title),
        },
        album: {
            id: null,
            title: "Audius",
            artwork: t.artwork?.["480x480"] || t.artwork?.["150x150"] || null,
        },
        duration: Math.round(t.duration || 0),
        artwork: t.artwork?.["480x480"] || t.artwork?.["150x150"] || null,
        isPlayable: true,
        playbackType: "full",
        playbackUrl: `${host}/v1/tracks/${encodeURIComponent(t.id)}/stream?app_name=Vira`,
        sourceUrl: null,
        attribution: "Stream from Audius",
    }));
}
