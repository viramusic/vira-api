import { z } from "zod";

export const APPLE_MUSIC_HOST = "music.apple.com";
const PLAYLIST_ID_RE = /^pl\.[A-Za-z0-9-]+$/;
const STOREFRONT_RE = /^[a-z]{2}(?:-[a-z]{2})?$/i;

export type AppleMusicImportedTrack = {
    index: number;
    title: string;
    artist: string;
    album: string | null;
    artwork: string | null;
    songId: string | null;
    durationMs: number;
    explicit: boolean;
    url: string | null;
};

export type AppleMusicImportedPlaylist = {
    source: "apple_music";
    url: string;
    playlistId: string;
    storefront: string;
    title: string;
    creator: string;
    description: string | null;
    artwork: string | null;
    trackCount: number;
    totalDurationMs: number;
    totalDurationLabel: string;
    tracks: AppleMusicImportedTrack[];
    warnings: string[];
};

export function parseAppleMusicPlaylistUrl(input: string): {
    url: string;
    playlistId: string;
    storefront: string;
} {
    let raw = String(input || "").trim();
    if (!raw) throw new Error("Paste an Apple Music playlist URL.");
    // Allow users to paste without protocol.
    if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;

    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new Error("That doesn't look like a valid URL.");
    }

    if (url.protocol !== "https:")
        throw new Error("Only https Apple Music URLs are supported.");
    if (url.hostname.toLowerCase() !== APPLE_MUSIC_HOST) {
        throw new Error(
            "Only public music.apple.com playlist URLs are supported.",
        );
    }
    // Disallow credentials/ports/weirdness.
    if (url.username || url.password || url.port)
        throw new Error("That Apple Music URL is not allowed.");

    const parts = url.pathname.split("/").filter(Boolean);
    // Expected: /{storefront}/playlist/{slug}/{pl.id} or /{storefront}/playlist/{pl.id}
    if (parts.length < 3)
        throw new Error("That doesn't look like an Apple Music playlist link.");
    const storefront = parts[0].toLowerCase();
    if (!STOREFRONT_RE.test(storefront))
        throw new Error("That doesn't look like an Apple Music playlist link.");
    if (parts[1].toLowerCase() !== "playlist")
        throw new Error("Only Apple Music playlist URLs are supported.");

    const playlistId = parts[parts.length - 1];
    if (!PLAYLIST_ID_RE.test(playlistId))
        throw new Error("That doesn't look like an Apple Music playlist link.");

    // Canonicalize to a clean public URL (no query/hash/tracking).
    const canonical = `https://${APPLE_MUSIC_HOST}/${storefront}/playlist/${encodeURIComponent(parts.length >= 4 ? parts[2] : playlistId)}/${encodeURIComponent(playlistId)}`;
    return { url: canonical, playlistId, storefront };
}

function formatDuration(msTotal: number): string {
    const totalSeconds = Math.max(0, Math.round(msTotal / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const parts: string[] = [];
    if (hours > 0) parts.push(`${hours} ${hours === 1 ? "hour" : "hours"}`);
    parts.push(`${minutes} ${minutes === 1 ? "minute" : "minutes"}`);
    if (hours === 0 && minutes < 10)
        parts.push(`${seconds} ${seconds === 1 ? "second" : "seconds"}`);
    return parts.join(" ");
}

function artworkUrl(raw: unknown, size = 600): string | null {
    if (!raw || typeof raw !== "object") return null;
    const dict = (raw as any).dictionary || raw;
    const template = typeof dict?.url === "string" ? dict.url : null;
    if (!template) return null;
    // Apple templates look like .../{w}x{h}bb.{f}
    const url = template
        .replace("{w}", String(size))
        .replace("{h}", String(size))
        .replace("{f}", "jpg");
    // Only allow Apple artwork hosts.
    try {
        const u = new URL(url);
        if (u.protocol !== "https:") return null;
        const host = u.hostname.toLowerCase();
        if (
            !(
                host === "mzstatic.com" ||
                host.endsWith(".mzstatic.com") ||
                host.endsWith(".apple.com")
            )
        )
            return null;
        return u.toString();
    } catch {
        return null;
    }
}

function textFromLinks(links: unknown): string {
    if (!Array.isArray(links)) return "";
    const names = links
        .map((l: any) => (typeof l?.title === "string" ? l.title.trim() : ""))
        .filter(Boolean);
    // de-dupe while preserving order
    const seen = new Set<string>();
    const out: string[] = [];
    for (const n of names) {
        const k = n.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(n);
    }
    return out.join(", ");
}

function extractSongId(item: any): string | null {
    const candidates = [
        item?.contentDescriptor?.identifiers?.storeAdamID,
        item?.contentDescriptor?.identifiers?.storeAdamId,
        item?.playAction?.actionMetrics?.data?.[0]?.fields?.contentId,
    ];
    for (const c of candidates) {
        if (c === null || c === undefined) continue;
        const s = String(c).trim();
        if (/^\d+$/.test(s)) return s;
    }
    // Fallback: parse from URL (...?i=123 or /album/.../123)
    const url = String(item?.contentDescriptor?.url || "");
    const m = url.match(/[?&]i=(\d+)/) || url.match(/\/(\d+)(?:\?|$)/);
    return m ? m[1] : null;
}

function extractTrackUrl(item: any): string | null {
    const raw = item?.contentDescriptor?.url;
    if (typeof raw !== "string" || !raw.trim()) return null;
    try {
        const u = new URL(raw);
        if (
            u.protocol !== "https:" ||
            u.hostname.toLowerCase() !== APPLE_MUSIC_HOST
        )
            return null;
        return u.toString();
    } catch {
        return null;
    }
}

function pickDescription(headerItem: any, footerItem: any): string | null {
    const candidates = [
        headerItem?.modalPresentationDescriptor?.paragraphText,
        headerItem?.description,
        headerItem?.editorialNotes?.standard,
        headerItem?.editorialNotes?.short,
    ];
    for (const c of candidates) {
        if (typeof c === "string" && c.trim()) return c.trim();
    }
    // Footer description is like "300 songs, 13 hours 7 minutes" - not a playlist description.
    const footer =
        typeof footerItem?.description === "string"
            ? footerItem.description.trim()
            : "";
    if (footer && !/^\d+\s+songs?,/i.test(footer)) return footer;
    return null;
}

function parseSerializedServerData(html: string): any {
    const m = html.match(
        /<script[^>]*\bid="serialized-server-data"[^>]*>([\s\S]*?)<\/script>/i,
    );
    if (!m) {
        throw new Error(
            "Could not find Apple Music playlist data on the page. The playlist may be private or unavailable.",
        );
    }
    const raw = m[1].trim();
    if (!raw) throw new Error("Apple Music playlist data was empty.");
    try {
        return JSON.parse(raw);
    } catch {
        throw new Error("Failed to parse Apple Music playlist data.");
    }
}

function findSections(json: any): any[] {
    // Observed shape: { data: [ { data: { sections: [...] } } ] }
    const d = json?.data;
    if (Array.isArray(d)) {
        for (const entry of d) {
            const sections = entry?.data?.sections;
            if (Array.isArray(sections)) return sections;
        }
    }
    // Fallbacks for shape drift.
    if (Array.isArray(json?.sections)) return json.sections;
    if (Array.isArray(json?.data?.sections)) return json.data.sections;
    return [];
}

export async function importAppleMusicPlaylist(
    inputUrl: string,
    opts?: { timeoutMs?: number },
): Promise<AppleMusicImportedPlaylist> {
    const { url, playlistId, storefront } =
        parseAppleMusicPlaylistUrl(inputUrl);
    const controller = new AbortController();
    const timeout = setTimeout(
        () => controller.abort(),
        opts?.timeoutMs ?? 15000,
    );
    let res: Response;
    try {
        res = await fetch(url, {
            signal: controller.signal,
            redirect: "manual",
            headers: {
                "User-Agent":
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                "Accept-Language": "en-US,en;q=0.9",
                "Cache-Control": "no-cache",
            },
        });
    } catch (err: any) {
        if (err?.name === "AbortError")
            throw new Error(
                "Apple Music took too long to respond. Please try again.",
            );
        throw new Error("Could not reach Apple Music. Please try again.");
    } finally {
        clearTimeout(timeout);
    }

    // Prevent redirect-based SSRF / detect moved pages.
    if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location") || "";
        if (loc) {
            try {
                const u = new URL(loc, url);
                if (u.hostname.toLowerCase() !== APPLE_MUSIC_HOST) {
                    throw new Error(
                        "The playlist URL redirected to an unsupported location.",
                    );
                }
            } catch (e: any) {
                if (e?.message?.includes("unsupported location")) throw e;
            }
        }
        throw new Error(
            "The playlist URL redirected. Please paste the final public Apple Music playlist URL.",
        );
    }

    if (res.status === 404)
        throw new Error(
            "Playlist not found. Make sure the link is a public Apple Music playlist.",
        );
    if (!res.ok)
        throw new Error(
            `Apple Music returned an error (${res.status}). Please try again.`,
        );

    const contentType = String(
        res.headers.get("content-type") || "",
    ).toLowerCase();
    if (contentType && !contentType.includes("text/html")) {
        throw new Error(
            "Unexpected response from Apple Music. Please check the playlist URL.",
        );
    }

    const html = await res.text();
    const json = parseSerializedServerData(html);
    const sections = findSections(json);
    if (!sections.length)
        throw new Error("Could not read playlist data from Apple Music.");

    const headerSection = sections.find(
        (s: any) =>
            String(s?.id || "").startsWith("playlist-detail-header-section") ||
            s?.itemKind === "containerDetailHeaderLockup",
    );
    const trackSection = sections.find(
        (s: any) =>
            String(s?.id || "").startsWith("track-list") &&
            s?.itemKind === "trackLockup",
    );
    const footerSection = sections.find(
        (s: any) =>
            String(s?.id || "").startsWith("track-list-footer-section") ||
            s?.itemKind === "containerDetailTracklistFooterLockup",
    );

    const headerItem = headerSection?.items?.[0] || null;
    const footerItem = footerSection?.items?.[0] || null;
    const trackItems: any[] = Array.isArray(trackSection?.items)
        ? trackSection.items
        : [];

    const title =
        typeof headerItem?.title === "string" && headerItem.title.trim()
            ? headerItem.title.trim()
            : "Imported Apple Music Playlist";
    const creator =
        String(
            headerItem?.modalPresentationDescriptor?.headerSubtitle || "",
        ).trim() || "Unknown creator";
    const description = pickDescription(headerItem, footerItem);
    const artwork =
        artworkUrl(headerItem?.artwork, 1200) ||
        artworkUrl(headerItem?.tallArtwork, 1200);
    const expectedCount = Number(headerItem?.trackCount) || 0;

    const warnings: string[] = [];
    const tracks: AppleMusicImportedTrack[] = trackItems.map(
        (item: any, i: number) => {
            const songTitle =
                typeof item?.title === "string" && item.title.trim()
                    ? item.title.trim()
                    : "Unknown Title";
            const artist =
                typeof item?.artistName === "string" && item.artistName.trim()
                    ? item.artistName.trim()
                    : textFromLinks(item?.subtitleLinks) || "Unknown Artist";
            const album = textFromLinks(item?.tertiaryLinks) || null;
            const durationMs =
                Number.isFinite(Number(item?.duration)) &&
                Number(item.duration) > 0
                    ? Math.round(Number(item.duration))
                    : 0;
            return {
                index: i + 1,
                title: songTitle,
                artist,
                album,
                artwork: artworkUrl(item?.artwork, 600),
                songId: extractSongId(item),
                durationMs,
                explicit: item?.showExplicitBadge === true,
                url: extractTrackUrl(item),
            };
        },
    );

    const totalDurationMs = tracks.reduce(
        (sum, t) => sum + (t.durationMs || 0),
        0,
    );
    const totalDurationLabel = formatDuration(totalDurationMs);

    // Detect incomplete / inconsistent playlist data.
    if (expectedCount > 0 && tracks.length !== expectedCount) {
        warnings.push(
            `This playlist reports ${expectedCount} songs, but only ${tracks.length} could be read from the page. The playlist may be incomplete or Apple Music changed the page layout.`,
        );
    }
    if (tracks.length === 0) {
        throw new Error(
            "No songs were found in this playlist. It may be private, empty, or unavailable.",
        );
    }
    // Heuristic: if footer states a count and it mismatches.
    const footerDesc =
        typeof footerItem?.description === "string"
            ? footerItem.description
            : "";
    const footerCountMatch = footerDesc.match(/(\d[\d,]*)\s+songs?/i);
    if (footerCountMatch) {
        const footerCount = Number(footerCountMatch[1].replace(/,/g, ""));
        if (
            Number.isFinite(footerCount) &&
            footerCount > 0 &&
            tracks.length !== footerCount
        ) {
            const msg = `The playlist page says ${footerCount} songs, but ${tracks.length} were extracted. Some songs may be missing.`;
            if (!warnings.includes(msg)) warnings.push(msg);
        }
    }

    return {
        source: "apple_music",
        url,
        playlistId,
        storefront,
        title,
        creator,
        description,
        artwork,
        trackCount: tracks.length,
        totalDurationMs,
        totalDurationLabel,
        tracks,
        warnings,
    };
}

export function normalizeMatchText(value: string): string {
    return String(value || "")
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/&/g, " and ")
        .replace(/['’`]/g, "")
        .replace(
            /\(([^)]*(feat|ft\.|featuring|remaster|deluxe|edit|version|live|mono|stereo)[^)]*)\)/gi,
            " ",
        )
        .replace(
            /\[([^\]]*(feat|ft\.|featuring|remaster|deluxe|edit|version|live|mono|stereo)[^\]]*)\]/gi,
            " ",
        )
        .replace(/\b(feat\.?|ft\.?|featuring)\b.*$/i, " ")
        .replace(/[^a-z0-9]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

export function trackMatchKey(title: string, artist: string): string {
    return `${normalizeMatchText(title)}::${normalizeMatchText(artist)}`;
}
