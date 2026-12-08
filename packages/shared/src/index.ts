import { z } from "zod";

/** A track snapshot, normalized from the official Web API. */
export const TrackSchema = z.object({
  id: z.string(),
  name: z.string(),
  artists: z.array(z.string()),
  primaryArtistId: z.string().nullish(),
  isrc: z.string().nullable(),
  popularity: z.number().int(),
  isPlayable: z.boolean(),
  addedAt: z.string().nullable(),
  album: z.string(),
  albumId: z.string(),
  releaseDate: z.string().nullable(),
  durationMs: z.number().int(),
});
export type Track = z.infer<typeof TrackSchema>;

export const PlaylistSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  itemCount: z.number().int().nonnegative().nullable(),
});
export type PlaylistSummary = z.infer<typeof PlaylistSummarySchema>;

export const PlaylistEntrySchema = z.object({
  position: z.number().int().positive(),
  track: TrackSchema,
});
export type PlaylistEntry = z.infer<typeof PlaylistEntrySchema>;

export const PlaylistContentsSchema = z.object({
  entries: z.array(PlaylistEntrySchema),
  skipped: z.number().int().nonnegative(),
});
export type PlaylistContents = z.infer<typeof PlaylistContentsSchema>;

export const HUMMING_SAMPLE_RATE = 8000;
export const HUMMING_MIN_SECONDS = 2;
export const HUMMING_MAX_SECONDS = 30;
export const HummingLanguageSchema = z.enum(["zh", "en", "unknown"]);
export type HummingLanguage = z.infer<typeof HummingLanguageSchema>;
export const HummingModelStatusSchema = z.object({
  state: z.enum(["absent", "installing", "installed", "error"]),
  downloadedBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().positive(),
  error: z.string().optional(),
  name: z.string().optional(),
  description: z.string().optional(),
});
export type HummingModelStatus = z.infer<typeof HummingModelStatusSchema>;
export const SearchModelIdSchema = z.enum(["humming", "lyrics", "music"]);
export type SearchModelId = z.infer<typeof SearchModelIdSchema>;

export const HummingCoverageSchema = z.object({
  totalTracks: z.number().int().nonnegative(),
  coveredTracks: z.number().int().nonnegative(),
});
export const HummingSearchResponseSchema = HummingCoverageSchema.extend({
  eligibleTracks: z.number().int().nonnegative(),
  unavailableTracks: z.number().int().nonnegative().default(0),
  unknownLanguageTracks: z.number().int().nonnegative().default(0),
  results: z.array(z.object({
    track: TrackSchema,
    positions: z.array(z.number().int().positive()).min(1),
    offsetSeconds: z.number().finite().nonnegative(),
    score: z.number().finite(),
    language: HummingLanguageSchema,
  })).max(5),
});
export type HummingSearchResponse = z.infer<typeof HummingSearchResponseSchema>;

/** Catalog metadata needed to verify a playable replacement. */
export const SearchResultSchema = TrackSchema.pick({
  id: true, name: true, artists: true, primaryArtistId: true, isrc: true, album: true, durationMs: true,
});
export type SearchResult = z.infer<typeof SearchResultSchema>;

export const HistoryTrackSchema = TrackSchema.pick({ id: true, name: true, artists: true, album: true }).extend({
  name: z.string().nullable(),
});
export type HistoryTrack = z.infer<typeof HistoryTrackSchema>;

/** One batch in the operation history (a single user action). */
export const HistoryBatchSchema = z.object({
  batchId: z.string(),
  action: z.enum(["add", "delete"]),
  ts: z.string(),
  count: z.number().int(),
  undone: z.boolean(),
  tracks: z.array(HistoryTrackSchema),
});
export type HistoryBatch = z.infer<typeof HistoryBatchSchema>;

/** Snapshot of the user's saved tracks. */
export const LibrarySchema = z.object({
  tracks: z.array(TrackSchema),
  fetchedAt: z.string(),
});
export type Library = z.infer<typeof LibrarySchema>;

const VolumePercent = z.number().int().min(0).max(100);

export const PlaybackStateSchema = z.object({
  item: z.object({
    id: z.string().nullable(),
    name: z.string(),
    artists: z.array(z.string()),
    durationMs: z.number().int().nonnegative(),
  }).nullable(),
  device: z.object({
    id: z.string().nullable(),
    name: z.string(),
    volumePercent: VolumePercent.nullable(),
    supportsVolume: z.boolean(),
  }),
  isPlaying: z.boolean(),
  positionMs: z.number().int().nonnegative(),
  canPause: z.boolean(),
  canResume: z.boolean(),
  canSkipPrevious: z.boolean(),
  canSkipNext: z.boolean(),
  canSeek: z.boolean(),
});
export type PlaybackState = z.infer<typeof PlaybackStateSchema>;

const DeviceId = z.string().min(1).max(256).nullable();

export const PlaybackCommandSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.enum(["pause", "resume", "previous", "next"]),
    deviceId: DeviceId,
  }),
  z.object({
    action: z.literal("volume"),
    deviceId: DeviceId,
    volumePercent: VolumePercent,
  }),
  z.object({
    action: z.literal("seek"),
    deviceId: DeviceId,
    positionMs: z.number().int().nonnegative().safe(),
  }),
]);
export type PlaybackCommand = z.infer<typeof PlaybackCommandSchema>;

export const SpotifyIdSchema = z.string().min(1).max(64).regex(/^[a-zA-Z0-9]+$/);
export const CLAP_AUDIO_SPACE = "music_audioset_epoch_15_esc_90.14";
export const CLAP_AUDIO_REVISION = "772c685804712a0063557561d57af1f1056d6d96";
export const CLAP_AUDIO_DIMENSIONS = 512;
export const CLAP_AUDIO_BATCH_SIZE = 100;
export const ClapAudioVectorRequestSchema = z.object({
  ids: z.array(SpotifyIdSchema).min(1).max(CLAP_AUDIO_BATCH_SIZE),
}).strict();
export const ClapAudioVectorsSchema = z.object({
  space: z.literal(CLAP_AUDIO_SPACE),
  revision: z.literal(CLAP_AUDIO_REVISION),
  vectors: z.array(z.object({ id: SpotifyIdSchema, vector: z.string().regex(/^[A-Za-z0-9+/]{2731}=$/) })),
  missingIds: z.array(SpotifyIdSchema),
  pendingIds: z.array(SpotifyIdSchema),
  unavailableIds: z.array(SpotifyIdSchema),
  retryAfterMs: z.number().int().nonnegative(),
});
export type ClapAudioVectors = z.infer<typeof ClapAudioVectorsSchema>;
export const SongSearchSourceSchema = z.string().regex(/^(?:library|playlist:[a-zA-Z0-9]{1,64})$/);
export const SemanticSearchModeSchema = z.enum(["all", "music", "lyrics"]);
export type SemanticSearchMode = z.infer<typeof SemanticSearchModeSchema>;
const SemanticHit = z.object({ trackId: SpotifyIdSchema, score: z.number().finite() });
const SemanticChannel = z.object({
  installed: z.boolean(), coveredTracks: z.number().int().nonnegative(),
  pendingTracks: z.number().int().nonnegative().optional(), error: z.string().optional(),
});
export const SongSemanticSearchResponseSchema = z.object({
  music: SemanticChannel.extend({ results: z.array(SemanticHit) }),
  lyrics: SemanticChannel.extend({ results: z.array(SemanticHit.extend({ snippet: z.string() })) }),
});
export type SongSemanticSearchResponse = z.infer<typeof SongSemanticSearchResponseSchema>;
export const SongSearchProgressSchema = z.object({
  totalTracks: z.number().int().nonnegative(),
  indexedTracks: z.number().int().nonnegative(),
  missingTracks: z.number().int().nonnegative(),
  unavailableTracks: z.number().int().nonnegative(),
  pendingTracks: z.number().int().nonnegative(),
  running: z.boolean(),
});
export type SongSearchProgress = z.infer<typeof SongSearchProgressSchema>;
export const SongSearchResponseSchema = z.object({
  results: z.array(z.object({ trackId: SpotifyIdSchema, snippet: z.string() })),
});
export type SongSearchResponse = z.infer<typeof SongSearchResponseSchema>;
export const MAX_UPCOMING_TRACKS = 99;

export const PlayTrackSchema = z.object({
  id: SpotifyIdSchema,
  deviceId: DeviceId.optional(),
  positionMs: z.number().int().nonnegative().safe().optional(),
  context: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("playlist"),
      playlistId: SpotifyIdSchema,
      position: z.number().int().positive(),
    }),
    z.object({
      type: z.literal("tracks"),
      following: z.array(SpotifyIdSchema).max(MAX_UPCOMING_TRACKS),
    }),
  ]).optional(),
});
export type PlayTrackRequest = z.infer<typeof PlayTrackSchema>;
export type PlayTrackContext = NonNullable<PlayTrackRequest["context"]>;

export const WebPlaybackTokenSchema = z.object({ accessToken: z.string().min(1) });
