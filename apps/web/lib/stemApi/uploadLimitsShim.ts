// TEMPORARY SHIM: these names are coming to @stem-player-web/core. Delete this
// file and import them from there once they exist.
export const MAX_UPLOAD_BYTES = 100_000_000;
export const MAX_SONG_SECONDS = 600;
export const UPLOAD_URL_TTL_SECONDS = 300;
export const UPLOAD_EXTENSIONS = ["mp3", "wav", "flac", "m4a", "mp4"] as const;
export const UPLOAD_CONTENT_TYPES = ["audio/mpeg", "audio/wav", "audio/flac", "audio/mp4", "video/mp4"] as const;
