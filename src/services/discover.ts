import type { Album, Artist, Page, Song } from "./artistCatalog.js";
import { artist, catalog, findArtist, song } from "./artistCatalog.js";

/** Suggestions for someone from the artists they play: artists like them, new releases, and songs, with genres. */

const MAX_SEEDS = 5;
const MAX_SIMILAR = 18;
const NEW_FOR_DAYS = 120;
const DAY = 24 * 3600_000;

type Found = {
    artist: Artist;
    genre: string;
    albums: Album[];
};

/** The catalog allows about 50 requests every 5 seconds for the whole server, so they go a few at a time. */
async function inTurn<T, R>(
    items: T[],
    size: number,
    run: (item: T) => Promise<R>,
) {
    const out: R[] = new Array(items.length);
    let next = 0;
    await Promise.all(
        Array.from({ length: Math.min(size, items.length) }, async () => {
            while (next < items.length) {
                const i = next++;
                out[i] = await run(items[i]);
            }
        }),
    );
    return out;
}

async function genreNames(): Promise<Map<number, string>> {
    const { data } = await catalog<Page<{ id: number; name: string }>>("genre");
    // 0 is "All", which says nothing.
    return new Map(data.filter((g) => g.id > 0).map((g) => [g.id, g.name]));
}

/** An artist's releases, and the genre most of them are in. */
async function look(a: Artist, genres: Map<number, string>): Promise<Found> {
    const albums = await catalog<Page<Album>>(
        `artist/${a.id}/albums?limit=100`,
    ).then(
        (p) => p.data,
        () => [] as Album[],
    );
    const count = new Map<string, number>();
    for (const { genre_id } of albums) {
        const name = genres.get(genre_id ?? 0);
        if (name) count.set(name, (count.get(name) ?? 0) + 1);
    }
    const [genre = ""] =
        [...count].sort((x, y) => y[1] - x[1])[0] ?? ([] as string[]);
    return { artist: a, genre: String(genre), albums };
}

const plain = (s: string) =>
    s
        .toLowerCase()
        .replace(/\(.*?\)|\[.*?\]/g, "")
        .replace(/\s+/g, " ")
        .trim();

/** Released in the last few months, newest first. The same title comes back once per edition. */
function newest(found: Found, now: number) {
    const seen = new Set<string>();
    return found.albums
        .filter((r) => {
            const age = now - Date.parse(r.release_date || "");
            return age >= 0 && age < NEW_FOR_DAYS * DAY;
        })
        .sort((a, b) => b.release_date.localeCompare(a.release_date))
        .filter((r) => {
            const k = plain(r.title);
            return !seen.has(k) && !!seen.add(k);
        })
        .slice(0, 2)
        .map((r) => ({
            id: r.id,
            title: r.title,
            cover: r.cover_big || "",
            date: r.release_date,
            kind: r.record_type,
            artist: artist(found.artist),
            genre: found.genre,
        }));
}

export async function discover(names: string[], now = Date.now()) {
    const genres = await genreNames().catch(() => new Map<number, string>());
    const matches = await inTurn(names.slice(0, MAX_SEEDS), 3, (name) =>
        findArtist(name).catch(() => undefined),
    );
    const seeds = matches.filter(
        (a, i): a is Artist =>
            !!a && matches.findIndex((o) => o?.id === a.id) === i,
    );
    const mine = new Set(seeds.map((a) => a.id));
    const around = await inTurn(seeds, 2, async (a) => {
        const [found, related, radio] = await Promise.all([
            look(a, genres),
            catalog<Page<Artist>>(`artist/${a.id}/related?limit=12`).then(
                (p) => p.data,
                () => [] as Artist[],
            ),
            catalog<Page<Song>>(`artist/${a.id}/radio?limit=40`).then(
                (p) => p.data,
                () => [] as Song[],
            ),
        ]);
        return { found, related, radio };
    });

    // Artists close to several of the ones played come first, then each one's closest.
    const similar = new Map<
        number,
        { artist: Artist; score: number; like: string }
    >();
    for (const { found, related } of around) {
        related.forEach((a, i) => {
            if (mine.has(a.id)) return;
            const score = 1 - i / 24;
            const known = similar.get(a.id);
            if (known) known.score += score;
            else
                similar.set(a.id, {
                    artist: a,
                    score,
                    like: found.artist.name,
                });
        });
    }
    const picks = [...similar.values()]
        .sort((a, b) => b.score - a.score)
        .slice(0, MAX_SIMILAR);
    const looked = await inTurn(picks, 6, (p) => look(p.artist, genres));

    const songs = new Set<string>();
    return {
        genres: [
            ...new Set(around.map((s) => s.found.genre).filter(Boolean)),
        ],
        artists: picks.map((p, i) => ({
            ...artist(p.artist),
            like: p.like,
            genre: looked[i].genre,
        })),
        releases: [...around.map((s) => s.found), ...looked]
            .flatMap((f) => newest(f, now))
            .sort((a, b) => b.date.localeCompare(a.date))
            // A song by two of these artists is listed under both.
            .filter(
                (r, i, all) =>
                    all.findIndex(
                        (o) =>
                            o.id === r.id ||
                            (o.date === r.date &&
                                plain(o.title) === plain(r.title)),
                    ) === i,
            )
            .slice(0, 24),
        songs: around
            .map(({ found, radio }) => {
                const each = new Map<number, number>();
                return {
                    like: found.artist.name,
                    genre: found.genre,
                    // Other people's songs, two each at most, so the list stays varied.
                    tracks: radio
                        .filter((t) => {
                            const k = plain(t.title) + "|" + t.artist.id;
                            const n = each.get(t.artist.id) ?? 0;
                            if (mine.has(t.artist.id) || songs.has(k) || n >= 2)
                                return false;
                            songs.add(k);
                            each.set(t.artist.id, n + 1);
                            return true;
                        })
                        .slice(0, 12)
                        .map(song),
                };
            })
            .filter((s) => s.tracks.length),
    };
}
