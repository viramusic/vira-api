import { describe, expect, it } from "vitest";
import { buildPushMessage } from "../src/routes/githubWebhook.js";

const repo = {
    full_name: "viramusic/vira-link",
    name: "vira-link",
    html_url: "https://github.com/viramusic/vira-link",
};

const commit = (
    id: string,
    message: string,
    extra: Record<string, unknown> = {},
) => ({
    id,
    message,
    url: `https://github.com/viramusic/vira-link/commit/${id}`,
    timestamp: "2026-12-23T12:00:00Z",
    author: { username: "alice", name: "Alice" },
    added: ["src/new.ts"],
    modified: ["src/old.ts"],
    removed: [],
    ...extra,
});

type Component = {
    type: number;
    content?: string;
    components?: Component[];
    accessory?: { type: number; media?: { url?: string } };
    accent_color?: number;
    label?: string;
    url?: string;
};

function children(message: Record<string, unknown> | null): Component[] {
    const top = (message?.components as Component[] | undefined)?.[0];
    expect(top?.type).toBe(17);
    return top?.components ?? [];
}

describe("GitHub push message", () => {
    it("skips pushes without commits", () => {
        expect(
            buildPushMessage({ ref: "refs/heads/main", repository: repo }),
        ).toBeNull();
    });

    it("shows one commit with its body, avatar, and links", () => {
        const message = buildPushMessage({
            ref: "refs/heads/main",
            compare: "https://github.com/viramusic/vira-link/compare/a...b",
            repository: repo,
            commits: [
                commit("abcdef1234567890", "Add preview cache\n\nKeep covers local\nCo-authored-by: Bob <bob@example.com>"),
            ],
        });
        const items = children(message);
        const top = (message?.components as Component[])[0];

        expect(message?.flags).toBe(1 << 15);
        expect(message?.allowed_mentions).toEqual({ parse: [] });
        expect(top.accent_color).toBe(0x12cfa0);
        expect(items[0].content).toContain("## 🔗 vira-link");
        expect(items[0].content).toContain(
            "[viramusic/vira-link](https://github.com/viramusic/vira-link)",
        );
        expect(items[0].content).toContain("1 commit to `main`");

        const section = items.find((item) => item.type === 9);
        expect(section).toBeTruthy();
        const body = section?.components?.[0].content ?? "";
        expect(body).toContain("**Add preview cache**");
        expect(body).toContain("> Keep covers local");
        expect(body).not.toContain("Co-authored-by");
        expect(body).toContain(
            "[`abcdef1`](https://github.com/viramusic/vira-link/commit/abcdef1234567890)",
        );
        expect(body).toContain("alice");
        expect(body).toContain("2 files (+1 ~1)");
        expect(section?.accessory?.media?.url).toBe(
            "https://avatars.githubusercontent.com/alice?size=128",
        );

        const row = items.find((item) => item.type === 1);
        expect(row?.components?.map((button) => button.label)).toEqual([
            "View commit",
            "Repository",
        ]);
        expect(row?.components?.[0].url).toBe(
            "https://github.com/viramusic/vira-link/commit/abcdef1234567890",
        );
    });

    it("keeps multi-commit pushes compact and newest first", () => {
        const message = buildPushMessage({
            ref: "refs/heads/main",
            created: true,
            forced: true,
            compare: "https://github.com/viramusic/vira-link/compare/a...c",
            repository: repo,
            commits: [
                commit("aaaaaaa1111111", "First", {
                    author: { username: "Alice" },
                }),
                commit("bbbbbbb2222222", "Second\n\nBody hidden in compact view", {
                    author: { username: "alice" },
                }),
                commit("ccccccc3333333", "Third", {
                    author: { username: "bob", name: "Bob" },
                }),
            ],
        });
        const items = children(message);
        const texts = items
            .filter((item) => item.type === 10)
            .map((item) => item.content ?? "");

        expect(texts[0]).toContain("3 commits to `main` by bob and alice");
        expect(texts[0]).toContain("new branch · force push");
        expect(items.some((item) => item.type === 9)).toBe(false);
        expect(texts[1]).toContain("**Third**");
        expect(texts[2]).toContain("**Second**");
        expect(texts[3]).toContain("**First**");
        expect(texts[2]).not.toContain("Body hidden");
        expect(texts.join("\n").indexOf("**Third**")).toBeLessThan(
            texts.join("\n").indexOf("**First**"),
        );

        const row = items.find((item) => item.type === 1);
        expect(row?.components?.map((button) => button.label)).toEqual([
            "View changes",
            "Repository",
        ]);
        expect(row?.components?.[0].url).toBe(
            "https://github.com/viramusic/vira-link/compare/a...c",
        );
    });

    it("escapes markdown, handles CRLF, and skips bad timestamps", () => {
        const message = buildPushMessage({
            ref: "refs/heads/main",
            compare: "",
            repository: {
                full_name: "viramusic/other",
                name: "other",
                html_url: "https://github.com/viramusic/other",
            },
            commits: [
                commit("ddddddd4444444", "*Fix* [link]\r\n\r\n> quoted\r\nSigned-off-by: Alice <a@b.c>", {
                    timestamp: "not-a-date",
                    author: { name: "Alice *A*" },
                    added: [],
                    modified: [],
                    removed: ["old.ts"],
                }),
            ],
        });
        const items = children(message);
        const top = (message?.components as Component[])[0];

        expect(top.accent_color).toBe(0x2a64e0);
        expect(items[0].content).toContain("## 📦 other");
        const section = items.find((item) => item.type === 9);
        expect(section).toBeFalsy();
        const content =
            items.find((item) => item.content?.includes("Fix"))?.content ?? "";
        expect(content).toContain("**\\*Fix\\* \\[link\\]**");
        expect(content).toContain("> \\> quoted");
        expect(content).not.toContain("Signed-off-by");
        expect(content).not.toContain("<t:NaN");
        expect(content).toContain("Alice \\*A\\*");
        expect(content).toContain("1 file (−1)");
    });

    it("caps long author lists and follows up on hidden commits", () => {
        const commits = Array.from({ length: 10 }, (_, index) =>
            commit(
                `${String(index).padStart(7, "0")}abcdef`,
                `Commit ${index}`,
                { author: { username: `user${index}` } },
            ),
        );
        const message = buildPushMessage({
            ref: "refs/heads/main",
            repository: repo,
            commits,
        });
        const texts = children(message)
            .filter((item) => item.type === 10)
            .map((item) => item.content ?? "");

        expect(texts[0]).toContain(
            "10 commits to `main` by user9, user8, user7 and 7 more",
        );
        expect(texts.some((content) => content.includes("and 2 more"))).toBe(
            true,
        );
    });
});
