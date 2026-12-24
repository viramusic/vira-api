import { env } from "../config/env.js";
import { emailPath } from "../http/prefixes.js";

export type Mail = { subject: string; html: string; text: string };

const esc = (v: string) =>
    v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const FONT =
    "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const INK = "#0c2142";

/** Tables and inline styles, because Outlook and Gmail ignore most other things. */
function layout(o: {
    title: string;
    preview: string;
    body: string;
    footer: string;
}) {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${esc(o.title)}</title>
</head>
<body style="margin:0;padding:0;background:#ffffff">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(o.preview)}${"&#847;&zwnj;&nbsp;".repeat(60)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#ffffff">
<tr><td align="center" style="padding:32px 20px 48px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px">
<tr><td style="padding-bottom:36px"><img src="${env.publicUrl}${emailPath("/header.png")}" width="520" alt="Vira" style="display:block;width:100%;max-width:520px;height:auto;border:0;border-radius:12px;background:#b5d6ff;color:${INK};font:700 28px/110px ${FONT};text-align:center"></td></tr>
<tr><td style="font-family:${FONT};color:${INK}">
<h1 style="margin:0 0 12px;font-size:28px;line-height:34px;font-weight:700;letter-spacing:-0.6px">${esc(o.title)}</h1>
${o.body}
</td></tr>
<tr><td style="padding-top:36px;font-family:${FONT};font-size:13px;line-height:20px;color:#5d6b80">${o.footer}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

const p = (html: string) =>
    `<p style="margin:0 0 16px;font-size:16px;line-height:25px;color:#33435c">${html}</p>`;
const button = (label: string, href: string) =>
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:28px 0 28px"><tr><td style="border-radius:10px;background:${INK}"><a href="${esc(href)}" style="display:inline-block;padding:14px 26px;font-family:${FONT};font-size:16px;line-height:20px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:10px">${esc(label)}</a></td></tr></table>`;

export function verifyEmail(o: {
    link: string;
    email: string;
    hours: number;
}): Mail {
    return {
        subject: "Confirm your email for Vira",
        html: layout({
            title: "Confirm your email",
            preview: "Your account is ready as soon as you do.",
            body:
                p(
                    "Your account is ready as soon as you do. Vira will carry on by itself in the window you left open.",
                ) +
                button("Confirm email", o.link) +
                `<p style="margin:0;font-size:14px;line-height:22px;color:#5d6b80">Button not working? Open this link instead:<br><a href="${esc(o.link)}" style="color:#1f5fbf;word-break:break-all">${esc(o.link)}</a></p>`,
            footer: `This link works for ${o.hours} hours. Someone used ${esc(o.email)} to sign up for Vira. If that wasn't you, ignore this email and the account will stay locked.`,
        }),
        text: `Confirm your email

Your account is ready as soon as you do. Vira will carry on by itself in the window you left open.

${o.link}

This link works for ${o.hours} hours. Someone used ${o.email} to sign up for Vira. If that wasn't you, ignore this email and the account will stay locked.
`,
    };
}

export function resetEmail(o: { link: string; email: string }): Mail {
    const what = `Use this link to choose a new password for ${o.email}. It works once, for one hour.`;
    const ignore =
        "Didn't ask for this? Ignore this email and your password stays the same.";
    return {
        subject: "Reset your Vira password",
        html: layout({
            title: "Reset your password",
            preview: what,
            body:
                p(esc(what)) +
                button("Choose a new password", o.link) +
                `<p style="margin:0;font-size:14px;line-height:22px;color:#5d6b80">Button not working? Open this link instead:<br><a href="${esc(o.link)}" style="color:#1f5fbf;word-break:break-all">${esc(o.link)}</a></p>`,
            footer: ignore,
        }),
        text: `Reset your password\n\n${what}\n\n${o.link}\n\n${ignore}\n`,
    };
}

export function passwordEmail(o: { email: string; added: boolean }): Mail {
    const title = o.added
        ? "You added a password"
        : "Your password was changed";
    const what = o.added
        ? `You can now sign in to Vira with ${o.email} and your new password. Google and Discord still work too.`
        : `The password for ${o.email} was just changed, and your other devices were signed out.`;
    const wrong =
        "Wasn't you? Tell us on Discord and we'll help you get it back:";
    const help = "https://discord.gg/viramusic";
    return {
        subject: o.added
            ? "You added a password to Vira"
            : "Your Vira password was changed",
        html: layout({
            title,
            preview: what,
            body:
                p(esc(what)) +
                p(
                    `${esc(wrong)} <a href="${help}" style="color:#1f5fbf">discord.gg/viramusic</a>`,
                ),
            footer: "We send this whenever the password on a Vira account changes.",
        }),
        text: `${title}\n\n${what}\n\n${wrong} ${help}\n\nWe send this whenever the password on a Vira account changes.\n`,
    };
}
