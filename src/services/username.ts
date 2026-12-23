export const USERNAME_MAX = 40;

/** Case-insensitive key stored alongside the display name for uniqueness and lookups. */
export function normalizeUsernameKey(name: string): string {
    return name.trim().toLowerCase();
}

export function cleanUsername(
    raw: string | undefined | null,
    fallback: string,
): string {
    const sanitize = (value: string) =>
        value
            .trim()
            .replace(/\s+/g, " ")
            .replace(/[^\p{L}\p{N} ._-]/gu, "")
            .replace(/^[^\p{L}\p{N}]+/u, "")
            .slice(0, USERNAME_MAX)
            .trim();
    const base = sanitize(raw ?? "");
    if (base) return base;
    const fromFallback = sanitize(fallback);
    return fromFallback || "user";
}

/** Letters, numbers, spaces (inside), dots, dashes and underscores. No control or invisible characters. */
export const usernamePattern = /^[\p{L}\p{N}](?:[\p{L}\p{N} ._-]{0,38}[\p{L}\p{N}._-])?$/u;

export const USERNAME_HINT =
    "Use 1 to 40 letters, numbers, spaces, dots, dashes or underscores.";
export const USERNAME_TAKEN = "That username is already taken.";
