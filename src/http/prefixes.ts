/**
 * Every URL Vira serves starts with one of these prefixes.
 * Route modules use paths relative to their scope; only server.ts mounts the prefixes.
 */
export const API_PREFIX = "/v1";
export const LEGACY_API_PREFIX = "/api";
export const EMAIL_PREFIX = "/email";
export const HOOKS_PREFIX = "/hooks";

const join = (prefix: string, path: string) =>
    `${prefix}${path.startsWith("/") ? path : `/${path}`}`;

/** Full public paths, for links and URLs returned in API responses. */
export const apiPath = (path: string) => join(API_PREFIX, path);
export const legacyApiPath = (path: string) => join(LEGACY_API_PREFIX, path);
export const emailPath = (path: string) => join(EMAIL_PREFIX, path);
