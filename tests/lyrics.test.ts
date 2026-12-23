import { afterEach, expect, it, vi } from "vitest";
import { getLyrics } from "../src/services/lyricsService.js";

afterEach(() => {
    vi.unstubAllGlobals();
});

const json = (value: unknown) =>
    new Response(JSON.stringify(value), {
        headers: { "Content-Type": "application/json" },
    });

it("uses LRCLIB search directly and picks synced lyrics with the closest duration", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    vi.stubGlobal(
        "fetch",
        vi.fn(async (input: any, init?: RequestInit) => {
            const url = String(input);
            calls.push({
                url,
                headers: (init?.headers ?? {}) as Record<string, string>,
            });
            if (url.includes("lrc.red/search.json")) return json({ hits: [] });
            if (url.includes("lrclib.net/api/search")) {
                return json([
                    {
                        id: 1,
                        duration: 203,
                        plainLyrics: "wrong length",
                        syncedLyrics: null,
                        instrumental: false,
                    },
                    {
                        id: 2,
                        duration: 200,
                        plainLyrics: "plain",
                        syncedLyrics: "[00:01.00] hello\n[00:02.50] world",
                        instrumental: false,
                    },
                    {
                        id: 3,
                        duration: 260,
                        plainLyrics: "far away",
                        syncedLyrics: null,
                        instrumental: false,
                    },
                ]);
            }
            return new Response(null, { status: 404 });
        }),
    );

    const result = await getLyrics({
        title: "Primary Search Song",
        artist: "Test Artist",
        duration: 200,
    });

    expect(result?.source).toBe("lrclib");
    expect(result?.syncedLyrics).toEqual([
        { time: 1, text: "hello" },
        { time: 2.5, text: "world" },
    ]);
    expect(result?.plainLyrics).toBe("plain");
    const lrclibCalls = calls.filter((c) => c.url.includes("lrclib.net"));
    expect(lrclibCalls).toHaveLength(1);
    expect(lrclibCalls[0].url).toContain("/api/search?");
    expect(lrclibCalls[0].url).not.toContain("/api/get");
    expect(lrclibCalls[0].url).toContain("track_name=Primary+Search+Song");
    expect(lrclibCalls[0].url).toContain("artist_name=Test+Artist");
    expect(lrclibCalls[0].headers["User-Agent"]).toContain("Vira");
});

it("caches found lyrics and falls back to lyrics.ovh when LRCLIB has nothing", async () => {
    const fetchMock = vi.fn(async (input: any) => {
        const url = String(input);
        if (url.includes("lrclib.net/api/search"))
            return json([{ id: 1, duration: 0, plainLyrics: null, syncedLyrics: null, instrumental: false }]);
        if (url.includes("api.lyrics.ovh")) {
            return json({ lyrics: "Paroles de la chanson Test\n\nfirst line\nsecond line" });
        }
        return json({ hits: [] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const track = {
        title: "Ovh Fallback Song",
        artist: "Fallback Artist",
        duration: 120,
    };
    const first = await getLyrics(track);
    expect(first).toMatchObject({
        source: "lyrics.ovh",
        plainLyrics: "first line\nsecond line",
    });
    const before = fetchMock.mock.calls.length;
    const second = await getLyrics(track);
    expect(second).toEqual(first);
    expect(fetchMock.mock.calls.length).toBe(before);
});
