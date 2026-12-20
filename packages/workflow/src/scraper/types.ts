/**
 * TMM 级多源刮削、Emby NFO 与实用 6 图下载引擎核心类型定义。
 * 字段命名与 STRM 账本配置（StrmScraperConfig / StrmArtworkOptions）严格对齐，便于上层零转换集成。
 */

export type ScraperMediaType = "movie" | "tv";

export type ScraperRatingSource =
  | "themoviedb"
  | "imdb"
  | "douban"
  | "bangumi"
  | "rottentomatoes"
  | "metacritic";

export interface ScraperRatingEntry {
  source: ScraperRatingSource;
  /** 评分值（10 分制或 100 分制，由 max 字段标明）。 */
  value: number;
  /** 满分值：TMDB/IMDb/豆瓣/Bangumi 为 10，烂番茄/Metacritic 为 100。 */
  max: number;
  /** 评分人数；若来源未提供则为 null。 */
  votes: number | null;
  /** 是否为默认主评分（按 ratingPriority 命中首个可用源）。 */
  isDefault: boolean;
}

export interface ScraperExternalIds {
  tmdbId: number;
  imdbId: string | null;
  tvdbId: number | null;
  doubanId: string | null;
  bangumiId: string | null;
}

export interface ScraperActor {
  id: number | null;
  name: string;
  role: string;
  order: number;
  profilePath: string | null;
  thumbUrl: string | null;
  profileUrl: string | null;
}

export interface ScraperCrewMember {
  id: number | null;
  name: string;
  job: string;
}

export interface ScraperCollection {
  /** TMDB 合集 ID；若为用户在 NFO 中自定义的合集则为 null。 */
  id: number | null;
  name: string;
  overview: string | null;
}

export interface ScraperArtworkOptions {
  /** 默认实用 6 图：主海报 poster.jpg */
  poster: boolean;
  /** 默认实用 6 图：单张主背景 fanart.jpg */
  fanart: boolean;
  /** 默认实用 6 图：透明标题 clearlogo.png */
  clearlogo: boolean;
  /** 默认实用 6 图：横版缩略图 thumb.jpg */
  thumb: boolean;
  /** 默认实用 6 图：季海报 seasonXX-poster.jpg / season-specials-poster.jpg */
  seasonPoster: boolean;
  /** 默认实用 6 图：单集剧照 <视频同名>-thumb.jpg */
  episodeThumb: boolean;
  /** 高级图种（默认关闭）：横幅 banner.jpg */
  banner: boolean;
  /** 高级图种（默认关闭）：碟面图 disc.png（仅电影） */
  disc: boolean;
  /** 高级图种（默认关闭）：额外背景图张数 fanart1..N.jpg */
  extraFanartCount: number;
  /** 高级图种（默认关闭）：本地演员头像 .actors/*.jpg */
  downloadActors: boolean;
}

export const DEFAULT_SCRAPER_ARTWORK_OPTIONS: Readonly<ScraperArtworkOptions> = Object.freeze({
  poster: true,
  fanart: true,
  clearlogo: true,
  thumb: true,
  seasonPoster: true,
  episodeThumb: true,
  banner: false,
  disc: false,
  extraFanartCount: 0,
  downloadActors: false,
});

export const DEFAULT_RATING_PRIORITY: readonly ScraperRatingSource[] = Object.freeze([
  "douban",
  "imdb",
  "themoviedb",
  "bangumi",
  "rottentomatoes",
  "metacritic",
]);

export interface ScraperArtworkCandidates {
  posterUrl: string | null;
  fanartUrl: string | null;
  clearlogoUrl: string | null;
  thumbUrl: string | null;
  bannerUrl: string | null;
  discUrl: string | null;
  extraFanartUrls: string[];
  /** 季号（含 0 表示特别篇）到季海报 URL 的映射。 */
  seasonPosters: Record<number, string>;
}

export interface TmdbImageItem {
  filePath: string;
  iso6391: string | null;
  voteAverage: number;
  voteCount: number;
  width: number;
  height: number;
  aspectRatio: number;
}

export interface TmdbSeasonSummary {
  id: number | null;
  seasonNumber: number;
  name: string;
  overview: string;
  airDate: string | null;
  episodeCount: number;
  posterPath: string | null;
  posterUrl: string | null;
}

export interface TmdbEnrichedEpisode {
  /** 单集自身的 TMDB ID（写入单集 NFO 时严禁误用整剧 ID）。 */
  episodeTmdbId: number | null;
  seasonNumber: number;
  episodeNumber: number;
  name: string;
  overview: string;
  airDate: string | null;
  runtimeMinutes: number | null;
  voteAverage: number | null;
  voteCount: number | null;
  stillPath: string | null;
  stillUrl: string | null;
  directors: ScraperCrewMember[];
  writers: ScraperCrewMember[];
  guestStars: ScraperActor[];
}

export interface TmdbEnrichedSeason {
  id: number | null;
  seasonNumber: number;
  name: string;
  overview: string;
  airDate: string | null;
  posterPath: string | null;
  posterUrl: string | null;
  episodes: TmdbEnrichedEpisode[];
}

export interface TmdbEnrichedMedia {
  mediaType: ScraperMediaType;
  tmdbId: number;
  title: string;
  originalTitle: string;
  year: number | null;
  premiered: string | null;
  lastAirDate: string | null;
  status: string | null;
  tagline: string | null;
  overview: string;
  runtimeMinutes: number | null;
  mpaa: string | null;
  voteAverage: number | null;
  voteCount: number | null;
  genreIds: number[];
  genres: string[];
  studios: string[];
  countries: string[];
  originCountries: string[];
  collection: ScraperCollection | null;
  imdbId: string | null;
  tvdbId: number | null;
  posterPath: string | null;
  posterUrl: string | null;
  backdropPath: string | null;
  backdropUrl: string | null;
  clearlogoPath: string | null;
  clearlogoUrl: string | null;
  thumbUrl: string | null;
  extraBackdropUrls: string[];
  actors: ScraperActor[];
  directors: ScraperCrewMember[];
  writers: ScraperCrewMember[];
  seasons: TmdbSeasonSummary[];
}

export interface DoubanDetailResult {
  id: string;
  mediaType: ScraperMediaType;
  title: string;
  year: number | null;
  rating: number | null;
  votes: number | null;
  intro: string | null;
  tags: string[];
  imdbId: string | null;
  url: string;
}

export interface OmdbRatingsResult {
  imdbId: string;
  imdbRating: number | null;
  imdbVotes: number | null;
  /** 烂番茄新鲜度百分制整数（0~100）。 */
  rottenTomatoes: number | null;
  /** Metacritic 百分制整数（0~100）。 */
  metacritic: number | null;
}

export interface FanartImagesResult {
  posterUrl: string | null;
  fanartUrl: string | null;
  extraFanartUrls: string[];
  clearlogoUrl: string | null;
  thumbUrl: string | null;
  bannerUrl: string | null;
  discUrl: string | null;
  seasonPosters: Record<number, string>;
}

export interface ScrapedEpisodeMetadata {
  /** 单集自身的 TMDB ID（严禁填入整剧 ID）。 */
  episodeTmdbId: number | null;
  seasonNumber: number;
  episodeNumber: number;
  /** 多集单文件时按升序记录全部集号（如 [25, 26]）。 */
  episodeNumbers?: number[];
  title: string;
  overview: string;
  outline?: string | null;
  airDate: string | null;
  runtimeMinutes: number | null;
  rating: number | null;
  votes: number | null;
  stillPath: string | null;
  stillUrl: string | null;
  directors: ScraperCrewMember[];
  writers: ScraperCrewMember[];
  guestStars: ScraperActor[];
}

export interface ScrapedSeasonMetadata {
  id: number | null;
  seasonNumber: number;
  name: string;
  overview: string;
  outline?: string | null;
  airDate: string | null;
  posterPath: string | null;
  posterUrl: string | null;
  episodes: ScrapedEpisodeMetadata[];
}

export interface AggregatedMediaMetadata {
  mediaType: ScraperMediaType;
  tmdbId: number;
  title: string;
  originalTitle: string;
  sortTitle: string;
  year: number | null;
  premiered: string | null;
  /** 仅完结剧集（Ended/Canceled）且存在最新播出日时填充 YYYY-MM-DD。 */
  endDate: string | null;
  status: string | null;
  tagline: string | null;
  outline: string | null;
  plot: string;
  plotSource: "tmdb" | "douban" | "none";
  runtimeMinutes: number | null;
  mpaa: string | null;
  genres: string[];
  tags: string[];
  studios: string[];
  countries: string[];
  collection: ScraperCollection | null;
  externalIds: ScraperExternalIds;
  ratings: ScraperRatingEntry[];
  /** Emby 红番茄图标评分（0~100 整数）。 */
  criticRating: number | null;
  actors: ScraperActor[];
  directors: ScraperCrewMember[];
  writers: ScraperCrewMember[];
  artwork: ScraperArtworkCandidates;
  seasons: ScrapedSeasonMetadata[];
  sourcesUsed: string[];
  warnings: string[];
}

export interface ScraperEngineConfig {
  enableTmdb?: boolean;
  enableDouban?: boolean;
  enableImdb?: boolean;
  enableBangumi?: boolean;
  enableOmdb?: boolean;
  omdbApiKey?: string | null;
  enableFanart?: boolean;
  fanartApiKey?: string | null;
  ratingPriority?: readonly string[];
  writeLockdata?: boolean;
  respectExistingLockdata?: boolean;
  forceOverwrite?: boolean;
  artwork?: Partial<ScraperArtworkOptions>;
}

export type NfoWriteStatus = "written" | "unchanged" | "locked_skipped";

export interface NfoWriteResult {
  status: NfoWriteStatus;
  filePath: string;
  bytesWritten: number;
}

export type ArtworkDownloadStatus =
  | "downloaded"
  | "skipped_exists"
  | "skipped_disabled"
  | "skipped_missing"
  | "failed";

export interface ArtworkDownloadItemResult {
  kind:
    | "poster"
    | "fanart"
    | "clearlogo"
    | "thumb"
    | "season_poster"
    | "episode_thumb"
    | "banner"
    | "disc"
    | "extra_fanart"
    | "actor_thumb";
  filePath: string;
  sourceUrl: string | null;
  status: ArtworkDownloadStatus;
  bytesWritten: number;
  warning?: string;
}

export interface ArtworkDownloadSummary {
  items: ArtworkDownloadItemResult[];
  downloadedCount: number;
  skippedCount: number;
  failedCount: number;
  warnings: string[];
}
