// Playlist transfer from other services: Apple Music, SoundCloud and YouTube Music.
// Every source returns the same shape, so the preview and matching steps are shared.
import {
    importAppleMusicPlaylist,
    parseAppleMusicPlaylistUrl,
    type AppleMusicImportedPlaylist,
    type AppleMusicImportedTrack,
} from "./appleMusicImport.js";
import { cleanArtistName } from "../services/artistName.js";

export type ImportSource = "apple_music" | "soundcloud" | "youtube_music";
export type ImportedTrack = AppleMusicImportedTrack;
export type ImportedPlaylist = Omit<AppleMusicImportedPlaylist, "source"> & {
    source: ImportSource;
};
/** Loads a YouTube link through Lavalink (the server's `lavalink.loadTracks`). */
export type TrackLoader = (url: string) => Promise<any>;

export const SOURCE_LABEL: Record<ImportSource, string> = {
    apple_music: "Apple Music",
    soundcloud: "SoundCloud",
    youtube_music: "YouTube Music",
};

const MAX_TRACKS = 1000;

function toUrl(input: string): URL {
    let raw = String(input || "").trim();
    if (!raw) throw new Error("Paste a playlist link.");
    if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new Error("That doesn't look like a valid URL.");
    }
    if (url.username || url.password || url.port)
        throw new Error("That link is not allowed.");
    return url;
}

/** Works out which service a link belongs to and normalizes it. Throws a friendly message for anything else. */
export function parseImportUrl(input: string): {
    source: ImportSource;
    url: string;
    playlistId: string;
} {
    const url = toUrl(input);
    const host = url.hostname.toLowerCase().replace(/^www\.|^m\./, "");

    if (host === "music.apple.com") {
        const p = parseAppleMusicPlaylistUrl(url.toString());
        return { source: "apple_music", url: p.url, playlistId: p.playlistId };
    }

    if (host === "soundcloud.com" || host === "on.soundcloud.com") {
        if (host === "soundcloud.com") {
            const parts = url.pathname.split("/").filter(Boolean);
            if (parts.length < 3 || parts[1] !== "sets")
                throw new Error(
                    "Paste a SoundCloud playlist link (soundcloud.com/artist/sets/name).",
                );
            const clean = `https://soundcloud.com/${parts.slice(0, 3).join("/")}`;
            const secret = url.pathname.split("/").filter(Boolean)[3];
            return {
                source: "soundcloud",
                url: secret ? `${clean}/${secret}` : clean,
                playlistId: parts.slice(0, 3).join("/").toLowerCase(),
            };
        }
        return {
            source: "soundcloud",
            url: url.toString(),
            playlistId: url.pathname.replace(/\//g, ""),
        };
    }

    if (host === "music.youtube.com" || host === "youtube.com") {
        const list = url.searchParams.get("list");
        if (!list || !/^[A-Za-z0-9_-]{10,}$/.test(list))
            throw new Error(
                "Paste a YouTube Music playlist link (it has ?list= in it).",
            );
        return {
            source: "youtube_music",
            url: `https://music.youtube.com/playlist?list=${list}`,
            playlistId: list,
        };
    }

    throw new Error(
        "Paste a playlist link from Apple Music, SoundCloud or YouTube Music.",
    );
}

function durationLabel(ms: number): string {
    const mins = Math.round(ms / 60000);
    if (mins < 60) return `${mins} min`;
    return `${Math.floor(mins / 60)} hr ${mins % 60} min`;
}

function finish(
    p: Omit<
        ImportedPlaylist,
        "trackCount" | "totalDurationMs" | "totalDurationLabel" | "storefront"
    >,
): ImportedPlaylist {
    const total = p.tracks.reduce((n, t) => n + (t.durationMs || 0), 0);
    return {
        ...p,
        storefront: "",
        trackCount: p.tracks.length,
        totalDurationMs: total,
        totalDurationLabel: durationLabel(total),
    };
}

// ---------- SoundCloud ----------

let scClientId: { id: string; at: number } | null = null;
const UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

async function fetchText(url: string, timeoutMs = 12000): Promise<string> {
    const res = await fetch(url, {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
}

/** SoundCloud's web player uses a public client id baked into its scripts; read it from there. */
async function soundCloudClientId(force = false): Promise<string> {
    if (!force && scClientId && Date.now() - scClientId.at < 6 * 60 * 60 * 1000)
        return scClientId.id;
    const html = await fetchText("https://soundcloud.com/");
    const scripts = [
        ...html.matchAll(
            /<script[^>]+src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g,
        ),
    ]
        .map((m) => m[1])
        .reverse();
    for (const src of scripts) {
        const js = await fetchText(src).catch(() => "");
        const m = js.match(/client_id\s*[:=]\s*"([A-Za-z0-9]{32})"/);
        if (m) {
            scClientId = { id: m[1], at: Date.now() };
            return m[1];
        }
    }
    throw new Error(
        "SoundCloud is not responding right now. Try again in a minute.",
    );
}

async function scApi(
    path: string,
    params: Record<string, string>,
): Promise<any> {
    for (let attempt = 0; attempt < 2; attempt++) {
        const id = await soundCloudClientId(attempt > 0);
        const qs = new URLSearchParams({ ...params, client_id: id });
        const res = await fetch(`https://api-v2.soundcloud.com${path}?${qs}`, {
            headers: { "User-Agent": UA },
            signal: AbortSignal.timeout(15000),
        });
        if (res.status === 401 || res.status === 403) continue; // stale client id: refresh once
        if (res.status === 404)
            throw new Error(
                "That SoundCloud playlist was not found or is private.",
            );
        if (!res.ok) throw new Error(`SoundCloud error (${res.status}).`);
        return res.json();
    }
    throw new Error("SoundCloud refused the request. Try again in a minute.");
}

function bigArtwork(url: string | null | undefined): string | null {
    return url ? url.replace("-large.", "-t500x500.") : null;
}

/** SoundCloud uploads often put "Artist - Title" in the title; split it when there is no artist field. */
function scTitleArtist(t: any): { title: string; artist: string } {
    const meta = t?.publisher_metadata || {};
    const rawTitle = String(t?.title || "Unknown").trim();
    const dash = rawTitle.match(/^(.+?)\s+[-–—]\s+(.+)$/);
    if (meta.artist) {
        const artist = String(meta.artist);
        // Drop a repeated "Artist - " prefix from the title.
        const same =
            dash && dash[1].trim().toLowerCase() === artist.toLowerCase();
        return { title: same ? dash![2].trim() : rawTitle, artist };
    }
    if (dash) return { artist: dash[1].trim(), title: dash[2].trim() };
    return {
        title: rawTitle,
        artist: String(t?.user?.username || "Unknown Artist"),
    };
}

export async function importSoundCloudPlaylist(
    url: string,
): Promise<ImportedPlaylist> {
    if (new URL(url).hostname === "on.soundcloud.com") {
        // Short share links redirect to the real playlist page.
        const res = await fetch(url, {
            headers: { "User-Agent": UA },
            redirect: "follow",
            signal: AbortSignal.timeout(10000),
        });
        url = parseImportUrl(res.url).url;
        if (!url.includes("/sets/"))
            throw new Error("That SoundCloud link is not a playlist.");
    }
    const set = await scApi("/resolve", { url });
    if (set?.kind !== "playlist")
        throw new Error("That SoundCloud link is not a playlist.");
    const listed: any[] = Array.isArray(set.tracks)
        ? set.tracks.slice(0, MAX_TRACKS)
        : [];
    // The playlist only includes full details for the first few tracks; fetch the rest by id.
    const missing = listed.filter((t) => !t.title).map((t) => t.id);
    const full = new Map<number, any>(
        listed.filter((t) => t.title).map((t) => [t.id, t]),
    );
    for (let i = 0; i < missing.length; i += 50) {
        const batch = await scApi("/tracks", {
            ids: missing.slice(i, i + 50).join(","),
        });
        for (const t of Array.isArray(batch) ? batch : []) full.set(t.id, t);
    }
    const warnings: string[] = [];
    const tracks: ImportedTrack[] = [];
    for (const item of listed) {
        const t = full.get(item.id);
        if (!t) continue;
        const { title, artist } = scTitleArtist(t);
        tracks.push({
            index: tracks.length + 1,
            title,
            artist,
            album: t.publisher_metadata?.album_title || null,
            artwork: bigArtwork(t.artwork_url || t.user?.avatar_url),
            songId: String(t.id),
            durationMs: Number(t.full_duration || t.duration || 0),
            explicit: Boolean(t.publisher_metadata?.explicit),
            url: t.permalink_url || null,
        });
    }
    if (tracks.length < listed.length)
        warnings.push(
            `${listed.length - tracks.length} songs are private or removed and were skipped.`,
        );
    if ((set.track_count || 0) > MAX_TRACKS)
        warnings.push(`Only the first ${MAX_TRACKS} songs were imported.`);
    return finish({
        source: "soundcloud",
        url: set.permalink_url || url,
        playlistId: String(set.id),
        title: set.title || "SoundCloud playlist",
        creator: set.user?.username || "",
        description: set.description || null,
        artwork: bigArtwork(
            set.artwork_url ||
                listed.find((t) => t.artwork_url)?.artwork_url ||
                set.user?.avatar_url,
        ),
        tracks,
        warnings,
    });
}

// ---------- YouTube Music ----------

/** "Artist - Topic" channels and "Artist - Title" video names are cleaned to a plain artist and title. */
function ytTitleArtist(info: any): { title: string; artist: string } {
    const rawTitle = String(info?.title || "Unknown").trim();
    let artist = cleanArtistName(String(info?.author || "Unknown Artist"), rawTitle);
    let title = rawTitle;
    const dash = title.match(/^(.+?)\s+[-–—]\s+(.+)$/);
    if (
        dash &&
        (dash[1].toLowerCase().includes(artist.toLowerCase().slice(0, 6)) ||
            artist.toLowerCase().includes(dash[1].toLowerCase().slice(0, 6)))
    ) {
        artist = cleanArtistName(dash[1].trim(), rawTitle);
        title = dash[2].trim();
    }
    title = title
        .replace(
            /\s*[([](official\s*)?(music\s*)?(video|audio|lyrics?|visualizer)[^)\]]*[)\]]/gi,
            "",
        )
        .trim();
    return { title: title || String(info?.title || "Unknown"), artist };
}

export async function importYouTubeMusicPlaylist(
    url: string,
    load: TrackLoader,
): Promise<ImportedPlaylist> {
    const list = new URL(url).searchParams.get("list") || "";
    // Lavalink reads the regular YouTube playlist page.
    const loaded = await load(
        `https://www.youtube.com/playlist?list=${list}`,
    ).catch(() => null);
    const data = loaded?.loadType === "playlist" ? loaded.data : null;
    if (!data || !Array.isArray(data.tracks) || data.tracks.length === 0) {
        throw new Error(
            "That YouTube Music playlist was not found, is private, or is empty.",
        );
    }
    const tracks: ImportedTrack[] = data.tracks
        .slice(0, MAX_TRACKS)
        .map((t: any, i: number) => {
            const info = t?.info || {};
            const { title, artist } = ytTitleArtist(info);
            return {
                index: i + 1,
                title,
                artist,
                album: null,
                artwork:
                    info.artworkUrl ||
                    (info.identifier
                        ? `https://i.ytimg.com/vi/${info.identifier}/hqdefault.jpg`
                        : null),
                songId: info.identifier || null,
                durationMs: Number(info.length || 0),
                explicit: false,
                url: info.identifier
                    ? `https://music.youtube.com/watch?v=${info.identifier}`
                    : null,
            };
        });
    return finish({
        source: "youtube_music",
        url,
        playlistId: list,
        title: data.info?.name || "YouTube Music playlist",
        creator: "",
        description: null,
        artwork: tracks[0]?.artwork || null,
        tracks,
        warnings:
            data.tracks.length > MAX_TRACKS
                ? [`Only the first ${MAX_TRACKS} songs were imported.`]
                : [],
    });
}

export async function importPlaylistFromUrl(
    input: string,
    load: TrackLoader,
): Promise<ImportedPlaylist> {
    const p = parseImportUrl(input);
    if (p.source === "soundcloud") return importSoundCloudPlaylist(p.url);
    if (p.source === "youtube_music")
        return importYouTubeMusicPlaylist(p.url, load);
    return importAppleMusicPlaylist(p.url);
}
