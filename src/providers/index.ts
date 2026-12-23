import { jamendoProvider } from "./jamendo.js";
import { musicBrainzProvider } from "./musicbrainz.js";
import { lavalinkProvider } from "./lavalink.js";
import { monochromeProvider } from "./monochrome.js";
import * as coverArt from "./coverArt.js";
import type { MusicProvider } from "./types.js";

export const providers: MusicProvider[] = [
    monochromeProvider,
    jamendoProvider,
    musicBrainzProvider,
    lavalinkProvider,
];

export function getProvider(id: string): MusicProvider | undefined {
    return providers.find((p) => p.id === id);
}

export function getProvidersByIds(ids?: string[] | null): MusicProvider[] {
    if (!ids || ids.length === 0) return providers;
    const set = new Set(ids.map((s) => s.toLowerCase()));
    return providers.filter((p) => set.has(p.id));
}

export async function providersStatus() {
    const statuses = await Promise.all(
        providers.map(async (p) => {
            try {
                const h = await p.health();
                return {
                    id: p.id,
                    name: p.name,
                    status: h.online
                        ? h.degraded
                            ? "degraded"
                            : "online"
                        : "offline",
                    detail: h.detail ?? null,
                };
            } catch (err) {
                return {
                    id: p.id,
                    name: p.name,
                    status: "offline" as const,
                    detail: err instanceof Error ? err.message : "error",
                };
            }
        }),
    );

    const caa = await coverArt
        .health()
        .catch((err) => ({
            online: false,
            detail: err instanceof Error ? err.message : "error",
        }));
    statuses.push({
        id: "coverartarchive",
        name: "Cover Art Archive",
        status: caa.online ? "online" : "offline",
        detail: caa.detail ?? null,
    });

    return statuses;
}
