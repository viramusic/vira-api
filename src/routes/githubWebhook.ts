import crypto from "node:crypto";
import { env } from "../config/env.js";
import type {
    FastifyBaseLogger,
    FastifyInstance,
    RawReplyDefaultExpression,
    RawRequestDefaultExpression,
    RawServerDefault,
} from "fastify";

/**
 * POST /hooks/github: GitHub push webhooks → a message in #git-logs on the Vira Discord.
 *
 * Env: GITHUB_WEBHOOK_SECRET (same secret as in each repo's webhook settings),
 * DISCORD_BOT_TOKEN (the Vira Systems bot) and GIT_LOG_CHANNEL_ID.
 * The message is sent as the bot through Discord's REST API, using the components v2 layout.
 */

const REPOS: Record<string, { emoji: string; color: number }> = {
    "viramusic/vira-link": {
        emoji: "🔗",
        color: 0x12cfa0,
    },
    "viramusic/vira-browser": {
        emoji: "🌐",
        color: 0x3f72ec,
    },
    "viramusic/desktop": {
        emoji: "🖥️",
        color: 0xab4fb3,
    },
};
const FALLBACK = { emoji: "📦", color: 0x2a64e0 };
const MAX_SHOWN = 8;
const MAX_TITLE = 200;
const MAX_BODY_LINES = 3;
const MAX_BODY_LINE = 160;
const IS_COMPONENTS_V2 = 1 << 15;

interface PushCommit {
    id: string;
    message: string;
    url: string;
    timestamp: string;
    author?: { name?: string; username?: string };
    added?: string[];
    removed?: string[];
    modified?: string[];
}

interface PushEvent {
    ref: string;
    created?: boolean;
    forced?: boolean;
    compare?: string;
    repository: { full_name: string; name: string; html_url: string };
    commits?: PushCommit[];
}

const esc = (value: string) => value.replace(/([*_`~|>\\[\]])/g, "\\$1");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const text = (content: string) => ({ type: 10, content });
const separator = { type: 14, divider: true, spacing: 1 };
const linkButton = (label: string, url: string) => ({
    type: 2,
    style: 5,
    label,
    url,
});
const httpUrl = (value: string | undefined) =>
    value && /^https?:\/\//i.test(value) ? value : null;

function authorName(commit: PushCommit): string {
    return (
        commit.author?.username?.trim() ||
        commit.author?.name?.trim() ||
        "unknown"
    );
}

function authorList(commits: PushCommit[]): string {
    const seen = new Map<string, string>();
    for (const commit of commits) {
        const name = authorName(commit);
        const key = name.toLowerCase();
        if (!seen.has(key)) seen.set(key, name);
    }
    const names = [...seen.values()];
    if (!names.length) return "unknown";
    const shown = names.slice(0, 3).map(esc);
    if (names.length > 3) {
        return `${shown.join(", ")} and ${names.length - 3} more`;
    }
    if (shown.length > 1) {
        const last = shown.pop();
        return `${shown.join(", ")} and ${last}`;
    }
    return shown.join(", ");
}

function formatBranch(ref: string): string {
    const raw = ref.replace(/^refs\/(heads|tags)\//, "").replace(/`/g, "'");
    return raw.length > 80 ? `${raw.slice(0, 79)}…` : raw;
}

function commitLines(message: string): { title: string; body: string[] } {
    const [rawTitle = "", ...rest] = message
        .replace(/\r\n?/g, "\n")
        .split("\n");
    const title =
        rawTitle.trim().slice(0, MAX_TITLE) || "(no commit message)";
    const body = rest
        .map((line) => line.trim())
        .filter(
            (line) =>
                line &&
                !/^(co-authored-by|signed-off-by|reviewed-by|tested-by|acked-by|helped-by):/i.test(
                    line,
                ),
        )
        .slice(0, MAX_BODY_LINES)
        .map((line) =>
            line.length > MAX_BODY_LINE
                ? `${line.slice(0, MAX_BODY_LINE - 1)}…`
                : line,
        );
    return { title, body };
}

function relativeTime(timestamp: string): string {
    const ms = Date.parse(timestamp);
    return Number.isFinite(ms) ? `<t:${Math.floor(ms / 1000)}:R>` : "";
}

function changeSummary(commit: PushCommit): string {
    const added = commit.added?.length ?? 0;
    const modified = commit.modified?.length ?? 0;
    const removed = commit.removed?.length ?? 0;
    const files = added + modified + removed;
    if (!files) return "";
    const parts = [
        added ? `+${added}` : "",
        modified ? `~${modified}` : "",
        removed ? `−${removed}` : "",
    ].filter(Boolean);
    return `${plural(files, "file")} (${parts.join(" ")})`;
}

function commitMeta(commit: PushCommit): string {
    const url = httpUrl(commit.url);
    const sha = commit.id ? commit.id.slice(0, 7) : "";
    const link = sha
        ? url
            ? `[\`${sha}\`](${url})`
            : `\`${sha}\``
        : "";
    return [
        link,
        esc(authorName(commit)),
        relativeTime(commit.timestamp),
        changeSummary(commit),
    ]
        .filter(Boolean)
        .join(" · ");
}

/** The Discord message body for a push, or null when it has no commits (tags, branch deletes). */
export function buildPushMessage(
    event: PushEvent,
): Record<string, unknown> | null {
    const commits = [...(event.commits ?? [])].reverse(); // GitHub sends oldest first.
    if (!commits.length) return null;

    const repo = event.repository;
    const style = REPOS[repo.full_name] ?? FALLBACK;
    const branch = formatBranch(event.ref);
    const latest = commits[0];
    const summary = [
        commits.length === 1
            ? `1 commit to \`${branch}\``
            : `${commits.length} commits to \`${branch}\` by ${authorList(commits)}`,
        event.created ? "new branch" : "",
        event.forced ? "force push" : "",
    ].filter(Boolean);

    const repoUrl = httpUrl(repo.html_url);
    const repoLine = repoUrl
        ? `[${esc(repo.full_name)}](${repoUrl})`
        : esc(repo.full_name);

    const components: unknown[] = [
        text(
            [
                `## ${style.emoji} ${esc(repo.name)}`,
                `-# ${repoLine} · ${summary.join(" · ")}`,
            ].join("\n"),
        ),
        separator,
    ];

    if (commits.length === 1) {
        const commit = latest;
        const { title, body } = commitLines(commit.message);
        const content = text(
            [
                `**${esc(title)}**`,
                ...body.map((line) => `> ${esc(line)}`),
                commitMeta(commit),
            ].join("\n"),
        );
        const username = commit.author?.username?.trim();
        components.push(
            username
                ? {
                      type: 9,
                      components: [content],
                      accessory: {
                          type: 11,
                          media: {
                              url: `https://avatars.githubusercontent.com/${encodeURIComponent(username)}?size=128`,
                          },
                      },
                  }
                : content,
        );
    } else {
        for (const commit of commits.slice(0, MAX_SHOWN)) {
            const { title } = commitLines(commit.message);
            components.push(
                text(`**${esc(title)}**\n-# ${commitMeta(commit)}`),
            );
        }
        if (commits.length > MAX_SHOWN) {
            components.push(
                text(`-# and ${commits.length - MAX_SHOWN} more`),
            );
        }
    }

    const buttons: unknown[] = [];
    if (commits.length > 1) {
        const compareUrl = httpUrl(event.compare) ?? httpUrl(latest.url);
        if (compareUrl) buttons.push(linkButton("View changes", compareUrl));
    } else {
        const commitUrl = httpUrl(latest.url);
        if (commitUrl) buttons.push(linkButton("View commit", commitUrl));
    }
    if (repoUrl) buttons.push(linkButton("Repository", repoUrl));
    if (buttons.length) {
        components.push(separator, { type: 1, components: buttons });
    }

    return {
        flags: IS_COMPONENTS_V2,
        components: [{ type: 17, accent_color: style.color, components }],
        allowed_mentions: { parse: [] },
    };
}

function validSignature(
    secret: string,
    body: Buffer,
    header: unknown,
): boolean {
    if (typeof header !== "string" || !header.startsWith("sha256="))
        return false;
    const expected = Buffer.from(
        `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`,
    );
    const given = Buffer.from(header);
    return (
        expected.length === given.length &&
        crypto.timingSafeEqual(expected, given)
    );
}

export async function registerGitHubWebhook<L extends FastifyBaseLogger>(
    app: FastifyInstance<
        RawServerDefault,
        RawRequestDefaultExpression<RawServerDefault>,
        RawReplyDefaultExpression<RawServerDefault>,
        L
    >,
): Promise<void> {
    await app.register(async (scope) => {
        // The signature is over the exact bytes GitHub sent, so keep the raw body in this scope only.
        scope.addContentTypeParser(
            "application/json",
            { parseAs: "buffer", bodyLimit: 25 * 1024 * 1024 },
            (_req, body, done) => done(null, body),
        );

        scope.post(
            "/hooks/github",
            { config: { rateLimit: false } },
            async (req, reply) => {
                const secret = env.github.webhookSecret;
                const token = env.github.botToken;
                const channelId = env.github.logChannelId;
                if (!secret || !token || !channelId) {
                    return reply
                        .code(503)
                        .send({
                            error: {
                                code: "NOT_CONFIGURED",
                                message: "GitHub webhook is not configured.",
                            },
                        });
                }

                const body = req.body as Buffer;
                if (
                    !Buffer.isBuffer(body) ||
                    !validSignature(
                        secret,
                        body,
                        req.headers["x-hub-signature-256"],
                    )
                ) {
                    return reply
                        .code(401)
                        .send({
                            error: {
                                code: "BAD_SIGNATURE",
                                message: "Signature does not match.",
                            },
                        });
                }

                const kind = req.headers["x-github-event"];
                if (kind === "ping") return { ok: true, pong: true };
                if (kind !== "push")
                    return reply.code(202).send({ ok: true, ignored: kind });

                const message = buildPushMessage(
                    JSON.parse(body.toString("utf8")) as PushEvent,
                );
                if (!message) return { ok: true, posted: false };

                const response = await fetch(
                    `https://discord.com/api/v10/channels/${channelId}/messages`,
                    {
                        method: "POST",
                        headers: {
                            Authorization: `Bot ${token}`,
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify(message),
                        signal: AbortSignal.timeout(10_000),
                    },
                );
                if (!response.ok) {
                    req.log.error(
                        {
                            status: response.status,
                            body: (await response.text()).slice(0, 500),
                        },
                        "Git log post to Discord failed",
                    );
                    return reply
                        .code(502)
                        .send({
                            error: {
                                code: "DISCORD_FAILED",
                                message: "Could not post to Discord.",
                            },
                        });
                }
                return { ok: true, posted: true };
            },
        );
    });
}
