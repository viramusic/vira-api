export type PlaybackType = "full" | "preview" | "lavalink" | "none";

export interface NormalizedArtist {
    id: string;
    name: string;
    artwork?: string | null;
}

export interface NormalizedAlbum {
    id: string | null;
    title: string | null;
    artwork?: string | null;
    releaseDate?: string | null;
}

export interface NormalizedTrack {
    id: string; // provider:id
    provider: string;
    title: string;
    artist: NormalizedArtist;
    album: NormalizedAlbum;
    duration: number; // seconds
    artwork: string | null;
    isPlayable: boolean;
    playbackType: PlaybackType;
    playbackUrl?: string | null;
    lavalinkEncoded?: string | null;
    sourceUrl?: string | null;
    isrc?: string | null;
    explicit?: boolean;
    genre?: string | null;
    tags?: string[];
    attribution?: string | null;
    license?: string | null;
}

export interface NormalizedArtistDetails extends NormalizedArtist {
    provider: string;
    website?: string | null;
    country?: string | null;
    disambiguation?: string | null;
    sourceUrl?: string | null;
}

export interface NormalizedAlbumDetails extends NormalizedAlbum {
    provider: string;
    artist?: NormalizedArtist | null;
    trackCount?: number | null;
    sourceUrl?: string | null;
}

export interface ProviderSearchResult {
    tracks: NormalizedTrack[];
    artists?: NormalizedArtistDetails[];
    albums?: NormalizedAlbumDetails[];
}

export interface MusicProvider {
    id: string;
    name: string;
    searchTracks(
        query: string,
        limit?: number,
        offset?: number,
    ): Promise<NormalizedTrack[]>;
    searchArtists?(
        query: string,
        limit?: number,
        offset?: number,
    ): Promise<NormalizedArtistDetails[]>;
    searchAlbums?(
        query: string,
        limit?: number,
        offset?: number,
    ): Promise<NormalizedAlbumDetails[]>;
    getTrack?(id: string): Promise<NormalizedTrack | null>;
    getArtist?(id: string): Promise<NormalizedArtistDetails | null>;
    getArtistTracks?(
        id: string,
        limit?: number,
        offset?: number,
    ): Promise<NormalizedTrack[]>;
    getArtistAlbums?(
        id: string,
        limit?: number,
        offset?: number,
    ): Promise<NormalizedAlbumDetails[]>;
    getAlbum?(id: string): Promise<NormalizedAlbumDetails | null>;
    getAlbumTracks?(
        id: string,
        limit?: number,
        offset?: number,
    ): Promise<NormalizedTrack[]>;
    resolvePlayback?(
        track: NormalizedTrack,
    ): Promise<{
        url: string;
        type: PlaybackType;
        duration?: number;
        headers?: Record<string, string>;
    } | null>;
    health(): Promise<{ online: boolean; degraded?: boolean; detail?: string }>;
}
