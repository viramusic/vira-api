import { promises as dns } from "node:dns";

type Inbox = { name: string; url: string };
const inbox = (
    name: string,
    url: string,
    domains: string,
    servers?: RegExp,
) => ({ name, url, domains: domains.split(" "), servers });

/** Well-known providers: where their inbox is, their addresses, and their mail servers for people using their own domain. */
const PROVIDERS = [
    inbox(
        "Gmail",
        "https://mail.google.com/mail/",
        "gmail.com googlemail.com",
        /(^|\.)(google|googlemail)\.com$/,
    ),
    inbox(
        "Outlook",
        "https://outlook.live.com/mail/",
        "outlook.com hotmail.com live.com msn.com passport.com outlook.fr outlook.de outlook.es outlook.it outlook.jp outlook.com.br hotmail.co.uk hotmail.fr hotmail.de hotmail.es hotmail.it live.co.uk live.fr live.nl live.ca live.com.au",
    ),
    inbox(
        "Outlook",
        "https://outlook.office.com/mail/",
        "",
        /\.mail\.protection\.outlook\.com$|\.mx\.microsoft$/,
    ),
    inbox(
        "Yahoo Mail",
        "https://mail.yahoo.com/",
        "yahoo.com ymail.com rocketmail.com yahoo.co.uk yahoo.fr yahoo.de yahoo.es yahoo.it yahoo.ca yahoo.in yahoo.co.in yahoo.com.br yahoo.com.au yahoo.co.jp",
        /\.yahoodns\.net$/,
    ),
    inbox(
        "iCloud Mail",
        "https://www.icloud.com/mail/",
        "icloud.com me.com mac.com",
        /\.mail\.icloud\.com$/,
    ),
    inbox(
        "Proton Mail",
        "https://mail.proton.me/",
        "proton.me protonmail.com pm.me",
        /\.protonmail\.ch$/,
    ),
    inbox("AOL Mail", "https://mail.aol.com/", "aol.com"),
    inbox(
        "GMX",
        "https://www.gmx.com/",
        "gmx.com gmx.net gmx.de gmx.at gmx.ch",
    ),
    inbox(
        "Zoho Mail",
        "https://mail.zoho.com/",
        "zoho.com zohomail.com",
        /(^|\.)zoho\.(com|eu|in)$/,
    ),
    inbox(
        "Fastmail",
        "https://app.fastmail.com/",
        "fastmail.com fastmail.fm",
        /\.messagingengine\.com$/,
    ),
];

const domainOf = (email: string) =>
    email.trim().toLowerCase().split("@").pop() ?? "";

/** Gmail, Outlook and the like check addresses themselves, so Google or Discord vouching for one is enough. */
export const isPopularEmail = (email: string) =>
    PROVIDERS.some((p) => p.domains.includes(domainOf(email)));

const soon = <T>(work: Promise<T>) =>
    Promise.race([
        work,
        new Promise<never>((_, reject) =>
            setTimeout(
                () =>
                    reject(
                        Object.assign(new Error("DNS timeout"), {
                            code: "ETIMEOUT",
                        }),
                    ),
                3000,
            ).unref(),
        ),
    ]);
const missing = (err: any) =>
    err?.code === "ENOTFOUND" || err?.code === "ENODATA";

/** The domain's mail servers, best first. Empty when it can't get email, null when we couldn't find out. */
async function mailServers(domain: string): Promise<string[] | null> {
    try {
        const mx = await soon(dns.resolveMx(domain));
        return mx
            .sort((a, b) => a.priority - b.priority)
            .map((m) => m.exchange.toLowerCase().replace(/\.$/, ""))
            .filter(Boolean);
    } catch (err) {
        if (!missing(err)) return null;
    }
    // Without mail servers listed, mail goes to the domain itself.
    return soon(dns.resolve4(domain)).then(
        () => [domain],
        (err) => (missing(err) ? [] : null),
    );
}

/** False only when the address certainly can't get email, such as a typo in the domain. */
export async function canGetEmail(email: string): Promise<boolean> {
    return (
        isPopularEmail(email) ||
        (await mailServers(domainOf(email)))?.length !== 0
    );
}

const known = new Map<string, Inbox | null>();

/** Where this person reads their email, for the "Open Gmail" button. Null when it isn't a provider we know. */
export async function inboxFor(email: string): Promise<Inbox | null> {
    const domain = domainOf(email);
    const direct = PROVIDERS.find((p) => p.domains.includes(domain));
    if (direct) return { name: direct.name, url: direct.url };
    if (known.has(domain)) return known.get(domain)!;
    const servers = await mailServers(domain);
    const found =
        servers &&
        PROVIDERS.find(
            (p) => p.servers && servers.some((s) => p.servers!.test(s)),
        );
    const result = found ? { name: found.name, url: found.url } : null;
    if (servers) {
        if (known.size > 1000) known.clear();
        known.set(domain, result);
    }
    return result;
}
