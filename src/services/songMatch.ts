import type { NormalizedTrack } from "../providers/types.js";

const words = (s: string) =>
    ` ${s
        .toLowerCase()
        .normalize("NFKD")
        .replace(/\p{M}+/gu, "")
        .replace(/['’.]/g, "")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim()} `;
const isDjMix = (t: NormalizedTrack) =>
    /\bdj mix\b|\[mixed\]|\(mixed\)/i.test(
        `${t.title} ${t.album?.title || ""}`,
    );

/** Video names carry extras a music catalog doesn't know: "(Official Video)", "feat. …", emoji, "VEVO". */
function stripExtras(s: string): string {
    return s
        .replace(
            /[([][^)\]]*\b(official|video|audio|visuali[sz]er|lyrics?|explicit|prod|hd|4k)\b[^)\]]*[)\]]/gi,
            " ",
        )
        .replace(/[([]?\b(feat|ft|featuring)\b\.?[^)\]]*[)\]]?/gi, " ")
        .replace(/\p{Extended_Pictographic}/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * Other ways to search for a song whose name came from a video, best first. The query is the channel
 * followed by the video name, such as "RapXtreme Lil M.U. - Top of Cars": the channel may be the artist,
 * the artist with "Official" stuck on, or someone else entirely.
 */
export function cleanedQueries(query: string): string[] {
    const text = stripExtras(query.replace(/\s-\sTopic\b/i, " "));
    const dash = text.search(/\s[-–—]\s/);
    const out: string[] = [];
    const add = (s: string) => {
        const q = s.replace(/[,&]/g, " ").replace(/\s+/g, " ").trim();
        if (
            q &&
            q.toLowerCase() !== query.trim().toLowerCase() &&
            !out.some((o) => o.toLowerCase() === q.toLowerCase())
        )
            out.push(q);
    };
    const tidy = (artist: string) => {
        const parts = artist
            .split(" ")
            .map((w) =>
                w.replace(/^(the)?official(?=.)|(official|vevo)$/gi, ""),
            )
            .filter(Boolean);
        // "Zeddy Will Zeddy Will" and "GloRilla GloRilla, Megan Thee Stallion" name the artist twice.
        for (let n = Math.floor(parts.length / 2); n > 0; n--) {
            if (
                words(parts.slice(0, n).join(" ")) ===
                words(parts.slice(n, 2 * n).join(" "))
            )
                return parts.slice(n).join(" ");
        }
        return parts.join(" ");
    };
    if (dash > 0) {
        const artist = text.slice(0, dash).trim();
        const song = text
            .slice(dash)
            .replace(/^\s[-–—]\s/, "")
            .replace(/[\s-]+$/, "");
        const tidied = tidy(artist);
        const lead = tidied.split(",")[0]!.trim();
        add(`${lead} ${song}`);
        const rest = lead.split(" ").slice(1).join(" ");
        if (rest) add(`${rest} ${song}`); // the channel wasn't the artist
    } else add(tidy(text));
    return out.slice(0, 3);
}

/** Whether a search result's title is in the name asked for, leaving out extras such as "(Remastered)". */
export function titleAsked(query: string, track: NormalizedTrack): boolean {
    const title =
        words(
            track.title
                .replace(/[([][^)\]]*[)\]]/g, " ")
                .replace(/\s[-–—]\s.*$/, ""),
        ).trim() || words(track.title).trim();
    return Boolean(title) && words(query).includes(` ${title} `);
}

/**
 * The search result that really is the song asked for: its title and artist both appear in the query.
 * The fullest title wins, so a remix is only picked when a remix was asked for, then the explicit release.
 */
export function pickVersion(
    query: string,
    tracks: NormalizedTrack[],
    cleanOnly = false,
): NormalizedTrack | null {
    const asked = words(query);
    const matches = tracks
        .map((t) => ({ t, title: words(stripExtras(t.title)) }))
        .filter(
            ({ t, title }) =>
                title.trim() &&
                !isDjMix(t) &&
                asked.includes(title) &&
                asked.includes(words(t.artist.name)),
        );
    if (!matches.length) return null;
    const fullest = Math.max(...matches.map((m) => m.title.length));
    const best = matches
        .filter((m) => m.title.length === fullest)
        .map((m) => m.t);
    return (
        best.find((t) => (cleanOnly ? t.explicit === false : t.explicit)) ??
        best[0]!
    );
}
