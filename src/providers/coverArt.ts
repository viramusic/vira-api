const BASE = "https://coverartarchive.org";

export async function getReleaseFrontArt(
    releaseId: string,
    size: 250 | 500 | 1200 = 500,
): Promise<string | null> {
    // Cover Art Archive supports direct front image URLs; no key needed.
    const url = `${BASE}/release/${encodeURIComponent(releaseId)}/front-${size}`;
    // We return the URL directly (it's a stable redirect/image endpoint). Caller can use it.
    return url;
}

export async function getReleaseGroupFrontArt(
    releaseGroupId: string,
    size: 250 | 500 | 1200 = 500,
): Promise<string | null> {
    return `${BASE}/release-group/${encodeURIComponent(releaseGroupId)}/front-${size}`;
}

export async function health(): Promise<{ online: boolean; detail?: string }> {
    try {
        // CAA has no simple ping endpoint; use a known release-group front (HEAD) as a lightweight check.
        const res = await fetch(
            `${BASE}/release-group/f529b476-6e62-324f-b0aa-1f3e33d313fc/front-250`,
            { method: "HEAD", signal: AbortSignal.timeout(5_000) },
        );
        // 200 or 307 redirect are both signs the service is up
        if (res.ok || res.status === 307 || res.status === 308)
            return { online: true };
        return { online: false, detail: `status ${res.status}` };
    } catch (err) {
        return {
            online: false,
            detail:
                err instanceof Error
                    ? err.message
                    : "Cover Art Archive unreachable",
        };
    }
}
