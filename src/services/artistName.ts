const PLACEHOLDER = /^(unknown( artist)?|local file|various artists)$/i;
const NOT_ARTIST = /^(?:vevo|topic|official|music|video|audio|lyrics?)$/i;
const PART_TITLE = /^(?:part|pt\.?|chapter|episode|ep\.?|track|disc|vol\.?|volume|side|act|scene)\b/i;
const CHANNEL_HINT =
    /\b(?:vevo|topic|official|records?|entertainment|music|media|tv|channel|label|studio|network|sound)\b/i;
const TITLE_EXTRA = /^(?:live|remix|remaster(?:ed)?|version|edit|mix|acoustic|instrumental|cover|sped up|slowed|nightcore|bonus|demo|snippet|teaser|trailer|interlude|intro|outro)\b/i;

const plain = (s: string) =>
    s
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[^\p{L}\p{N}]+/gu, "");

/** Drops bracketed extras from a video name, such as "(Official Video)" or "[HD]". */
function bareTitle(title: string): string {
    return title
        .replace(
            /[([][^)\]]*\b(official|video|audio|visuali[sz]er|lyrics?|explicit|hd|4k|remaster(?:ed)?)\b[^)\]]*[)\]]/gi,
            " ",
        )
        .replace(/[([]?\b(feat|ft|featuring)\b\.?[^)\]]*[)\]]?/gi, " ")
        .replace(/\p{Extended_Pictographic}/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
}

/** "Drake - God's Plan" gives the artist from the left of the dash when the channel is someone else. */
function artistFromTitle(title: string, artist: string): string {
    const clean = bareTitle(title);
    const dash = clean.match(/^(.+?)\s+[-–—]\s+(.+)$/);
    if (!dash) return "";
    const left = dash[1]!.trim();
    const right = dash[2]!.trim();
    const artistPlain = plain(artist);
    if (!left || !right || left.length > 60 || !artistPlain) return "";
    if (PART_TITLE.test(left)) return "";
    if (TITLE_EXTRA.test(right)) return "";
    if (/^(?:official|music|video|audio|lyrics?|hd|4k|visuali[sz]er)$/i.test(right))
        return "";
    // "Song - Artist" has the artist on the other side of the dash.
    if (plain(right) === artistPlain) return right;
    const leftPlain = plain(left);
    if (!leftPlain) return "";
    if (leftPlain === artistPlain) return left;
    const shorter = Math.min(leftPlain.length, artistPlain.length);
    if (
        shorter >= 4 &&
        (leftPlain.startsWith(artistPlain) ||
            artistPlain.startsWith(leftPlain) ||
            leftPlain.includes(artistPlain) ||
            artistPlain.includes(leftPlain))
    ) {
        return left;
    }
    // A label or network channel: the video name has the plain artist on the left.
    if (CHANNEL_HINT.test(artist)) return left;
    return "";
}

/**
 * The actual artist in a provider's artist name. YouTube channels carry extras such as
 * " - Topic", "VEVO" or "Official"; the video name often has the plain artist instead.
 */
export function cleanArtistName(name: string | null | undefined, title = ""): string {
    let artist = String(name || "")
        .replace(/\s+/g, " ")
        .trim();
    if (!artist) return artist;
    if (PLACEHOLDER.test(artist)) return artist;

    const original = artist;
    for (let i = 0; i < 4; i++) {
        const next = artist
            .replace(/\s*[-–—]\s*Topic$/i, "")
            .replace(/\s*[\[(][^)\]]*(?:official|video|audio|lyrics?|visuali[sz]er)[^)\]]*[)\]]$/i, "")
            .replace(/\s*(?:VEVO|Official(?:\s+(?:Artist\s+)?Channel)?|\s+Official\s+(?:Music|Audio|Video))$/i, "")
            .replace(/(?<=[a-z0-9])VEVO$/i, "")
            .replace(/[\s\-–—]+$/, "")
            .trim();
        if (next === artist) break;
        artist = next;
    }
    if (!artist) artist = original;
    if (NOT_ARTIST.test(artist)) return original;

    const fromTitle = artistFromTitle(title, original) || artistFromTitle(title, artist);
    if (fromTitle) artist = fromTitle;

    return artist.replace(/\s+/g, " ").trim() || original;
}

/** A title with video extras and the artist's name taken off, for matching the same song across providers. */
export function songTitleKey(title: string, artist: string): string {
    let text = bareTitle(title);
    const parts = text.split(/\s[-–—]\s/);
    if (parts.length > 1) {
        const wanted = plain(cleanArtistName(artist));
        if (plain(parts[0]!) === wanted) text = parts.slice(1).join(" - ");
        else if (plain(parts[parts.length - 1]!) === wanted)
            text = parts.slice(0, -1).join(" - ");
    }
    return text;
}
