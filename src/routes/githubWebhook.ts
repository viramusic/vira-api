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

const REPOS: Record<string, { label: string; emoji: string; color: number }> = {
    "viramusic/vira-link": {
        label: "Links Repo",
        emoji: "🔗",
        color: 0x12cfa0,
    },
    "viramusic/vira-browser": {
        label: "Web Repo",
        emoji: "🌐",
        color: 0x3f72ec,
    },
    "viramusic/desktop": {
        label: "Desktop Repo",
        emoji: "🖥️",
        color: 0xab4fb3,
    },
};
const FALLBACK = { emoji: "📦", color: 0x2a64e0 };
const MAX_SHOWN = 8;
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
    forced?: boolean;
    compare: string;
    repository: { full_name: string; name: string; html_url: string };
    commits?: PushCommit[];
}

const esc = (text: string) => text.replace(/([*_`~|>\\[\]])/g, "\\$1");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const text = (content: string) => ({ type: 10, content });
const separator = { type: 14, divider: true, spacing: 1 };
const linkButton = (label: string, emoji: string, url: string) => ({
    type: 2,
    style: 5,
    label,
    emoji: { name: emoji },
    url,
});

/** The Discord message body for a push, or null when it has no commits (tags, branch deletes). */
export function buildPushMessage(
    event: PushEvent,
): Record<string, unknown> | null {
    const commits = [...(event.commits ?? [])].reverse(); // newest first
    if (!commits.length) return null;

    const repo = event.repository;
    const style = REPOS[repo.full_name] ?? { label: repo.name, ...FALLBACK };
    const branch = event.ref.replace(/^refs\/(heads|tags)\//, "");
    const authors = [
        ...new Set(
            commits.map(
                (c) => c.author?.username ?? c.author?.name ?? "unknown",
            ),
        ),
    ];

    const components: unknown[] = [
        text(
            [
                `## ${style.emoji} ${style.label}`,
                `-# [${repo.full_name}](${repo.html_url}) · \`${branch}\` · ${plural(commits.length, "new commit")} by ${authors.map(esc).join(", ")}${event.forced ? " · ⚠️ force push" : ""}`,
            ].join("\n"),
        ),
        separator,
    ];

    for (const c of commits.slice(0, MAX_SHOWN)) {
        const [title, ...rest] = c.message.split("\n");
        const body = rest
            .map((l) => l.trim())
            .filter((l) => l && !/^co-authored-by:/i.test(l))
            .slice(0, 3);
        const added = c.added?.length ?? 0;
        const modified = c.modified?.length ?? 0;
        const removed = c.removed?.length ?? 0;
        const files = added + modified + removed;
        const changes = [
            added && `\`+${added}\``,
            modified && `\`~${modified}\``,
            removed && `\`−${removed}\``,
        ]
            .filter(Boolean)
            .join(" ");
        const who = c.author?.username ?? c.author?.name ?? "unknown";
        const when = `<t:${Math.floor(new Date(c.timestamp).getTime() / 1000)}:R>`;
        const content = [
            `**${esc(title.slice(0, 200))}**`,
            ...body.map((l) => `> ${esc(l.slice(0, 160))}`),
            [
                `[\`${c.id.slice(0, 7)}\`](${c.url})`,
                esc(who),
                when,
                files ? `${plural(files, "file")} ${changes}` : "",
            ]
                .filter(Boolean)
                .join(" · "),
        ].join("\n");

        components.push(
            c.author?.username
                ? {
                      type: 9,
                      components: [text(content)],
                      accessory: {
                          type: 11,
                          media: {
                              url: `https://avatars.githubusercontent.com/${encodeURIComponent(c.author.username)}?size=128`,
                          },
                      },
                  }
                : text(content),
        );
    }
    if (commits.length > MAX_SHOWN)
        components.push(text(`-# …and ${commits.length - MAX_SHOWN} more`));

    components.push(separator, {
        type: 1,
        components: [
            commits.length > 1
                ? linkButton("View changes", "🔍", event.compare)
                : linkButton("View commit", "🔍", commits[0].url),
            linkButton("Repository", "📁", repo.html_url),
        ],
    });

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
