"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Link2,
  Loader2,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import {
  RATING_SOURCE_LABELS,
  getErrorMessage,
  normalizeRatingPriority,
  saveStrmSettings,
  type StrmArtworkOptions,
  type StrmDeleteSyncMode,
  type StrmSettingsView,
} from "./library-strm-client";
import styles from "./library-strm-panel.module.css";

export interface LibraryStrmScraperConfigProps {
  settings: StrmSettingsView;
  onSettingsSaved: (next: StrmSettingsView) => void;
}

const CORE_ARTWORK_ITEMS: readonly {
  key: keyof Pick<
    StrmArtworkOptions,
    "poster" | "fanart" | "clearlogo" | "thumb" | "seasonPoster" | "episodeThumb"
  >;
  label: string;
  fileHint: string;
  desc: string;
}[] = [
  {
    key: "poster",
    label: "封面海报",
    fileHint: "poster.jpg",
    desc: "电影墙与剧集主页主海报。",
  },
  {
    key: "fanart",
    label: "详情页背景大图",
    fileHint: "fanart.jpg",
    desc: "优先挑选无字高分宽屏背景，仅下 1 张最清爽。",
  },
  {
    key: "clearlogo",
    label: "透明艺术字标题",
    fileHint: "clearlogo.png",
    desc: "爆米花与 Emby 详情页顶部电影艺术 LOGO。",
  },
  {
    key: "thumb",
    label: "横版卡片图",
    fileHint: "thumb.jpg",
    desc: "继续观看列表与横屏卡片封面。",
  },
  {
    key: "seasonPoster",
    label: "分季海报",
    fileHint: "seasonXX-poster.jpg",
    desc: "剧集每一季及特别篇专属封面。",
  },
  {
    key: "episodeThumb",
    label: "单集剧照",
    fileHint: "<单集同名>-thumb.jpg",
    desc: "选集列表每一集对应的横版预览剧照。",
  },
];

const DELETE_SYNC_MODES: readonly {
  id: StrmDeleteSyncMode;
  title: string;
  badge: string;
  desc: string;
}[] = [
  {
    id: "off",
    title: "仅删本地（关闭云端联动）",
    badge: "保守",
    desc: "你在 Emby 删除影片时只移除本地 STRM 文件，绝对不碰网盘原文件。",
  },
  {
    id: "approval",
    title: "人工审批后删云端",
    badge: "推荐",
    desc: "检测到 Emby 删片后先放入「删片审批」清单，由你点击确认才把网盘原文件移入回收站，手滑可一键恢复本地 STRM。",
  },
  {
    id: "auto_safe",
    title: "安全自动同步删云端",
    badge: "省心",
    desc: "完整通过挂载暗哨、15 秒防改名复核与批量熔断三道保险丝后自动删除网盘原文件；任何异常瞬间刹车转人工。",
  },
];

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 局域网非 HTTPS 场景回退到临时文本框复制
    }
  }
  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(textarea);
  }
  return ok;
}

export function LibraryStrmScraperConfig({
  settings,
  onSettingsSaved,
}: LibraryStrmScraperConfigProps) {
  const [scraperEnabled, setScraperEnabled] = useState(settings.scraper.enabled);
  const [enableTmdb, setEnableTmdb] = useState(settings.scraper.enableTmdb);
  const [enableDouban, setEnableDouban] = useState(settings.scraper.enableDouban);
  const [enableImdb, setEnableImdb] = useState(settings.scraper.enableImdb);
  const [enableBangumi, setEnableBangumi] = useState(settings.scraper.enableBangumi);
  const [enableOmdb, setEnableOmdb] = useState(settings.scraper.enableOmdb);
  const [omdbApiKey, setOmdbApiKey] = useState("");
  const [enableFanart, setEnableFanart] = useState(settings.scraper.enableFanart);
  const [fanartApiKey, setFanartApiKey] = useState("");
  const [ratingPriority, setRatingPriority] = useState<string[]>(() =>
    normalizeRatingPriority(settings.scraper.ratingPriority),
  );
  const [respectExistingLockdata, setRespectExistingLockdata] = useState(
    settings.scraper.respectExistingLockdata,
  );
  const [writeLockdata, setWriteLockdata] = useState(settings.scraper.writeLockdata);
  const [forceOverwrite, setForceOverwrite] = useState(settings.scraper.forceOverwrite);
  const [artwork, setArtwork] = useState<StrmArtworkOptions>({ ...settings.scraper.artwork });
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [dailyReconcileEnabled, setDailyReconcileEnabled] = useState(settings.dailyReconcileEnabled);
  const [dailyReconcileHour, setDailyReconcileHour] = useState(settings.dailyReconcileHour);
  const [cloudMissingCountText, setCloudMissingCountText] = useState(
    String(settings.cloudMissingAbortThresholdCount),
  );
  const [cloudMissingPercentText, setCloudMissingPercentText] = useState(
    String(Math.round(settings.cloudMissingAbortThresholdRatio * 100)),
  );

  const [deleteSyncMode, setDeleteSyncMode] = useState<StrmDeleteSyncMode>(settings.deleteSyncMode);
  const [deleteDelaySecondsText, setDeleteDelaySecondsText] = useState(
    String(settings.deleteDelaySeconds),
  );
  const [deleteBatchFuseCountText, setDeleteBatchFuseCountText] = useState(
    String(settings.deleteBatchFuseCount),
  );
  const [embyWebhookSecret, setEmbyWebhookSecret] = useState("");
  const [origin, setOrigin] = useState("");
  const [copiedWebhook, setCopiedWebhook] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const syncFromSettings = (src: StrmSettingsView) => {
    setScraperEnabled(src.scraper.enabled);
    setEnableTmdb(src.scraper.enableTmdb);
    setEnableDouban(src.scraper.enableDouban);
    setEnableImdb(src.scraper.enableImdb);
    setEnableBangumi(src.scraper.enableBangumi);
    setEnableOmdb(src.scraper.enableOmdb);
    setOmdbApiKey("");
    setEnableFanart(src.scraper.enableFanart);
    setFanartApiKey("");
    setRatingPriority(normalizeRatingPriority(src.scraper.ratingPriority));
    setRespectExistingLockdata(src.scraper.respectExistingLockdata);
    setWriteLockdata(src.scraper.writeLockdata);
    setForceOverwrite(src.scraper.forceOverwrite);
    setArtwork({ ...src.scraper.artwork });
    setDailyReconcileEnabled(src.dailyReconcileEnabled);
    setDailyReconcileHour(src.dailyReconcileHour);
    setCloudMissingCountText(String(src.cloudMissingAbortThresholdCount));
    setCloudMissingPercentText(String(Math.round(src.cloudMissingAbortThresholdRatio * 100)));
    setDeleteSyncMode(src.deleteSyncMode);
    setDeleteDelaySecondsText(String(src.deleteDelaySeconds));
    setDeleteBatchFuseCountText(String(src.deleteBatchFuseCount));
    setEmbyWebhookSecret("");
  };

  const settingsSig = useMemo(
    () =>
      JSON.stringify([
        settings.dailyReconcileEnabled,
        settings.dailyReconcileHour,
        settings.cloudMissingAbortThresholdCount,
        settings.cloudMissingAbortThresholdRatio,
        settings.deleteSyncMode,
        settings.deleteDelaySeconds,
        settings.deleteBatchFuseCount,
        settings.hasEmbyWebhookSecret,
        settings.embyWebhookSecretMask,
        settings.scraper,
      ]),
    [settings],
  );
  const prevSettingsSigRef = useRef(settingsSig);

  useEffect(() => {
    if (prevSettingsSigRef.current === settingsSig) return;
    prevSettingsSigRef.current = settingsSig;
    syncFromSettings(settings);
  }, [settingsSig, settings]);

  useEffect(() => {
    if (typeof window !== "undefined") {
      setOrigin(window.location.origin);
    }
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const advancedEnabledCount = useMemo(() => {
    let count = 0;
    if (artwork.banner) count += 1;
    if (artwork.disc) count += 1;
    if (artwork.extraFanartCount > 0) count += 1;
    if (artwork.downloadActors) count += 1;
    return count;
  }, [artwork]);

  const webhookPath = settings.embyWebhookPath || "/api/strm/emby-webhook";
  const webhookFullUrl = origin ? `${origin}${webhookPath}` : webhookPath;

  const moveRatingSource = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= ratingPriority.length) return;
    setRatingPriority((prev) => {
      const next = [...prev];
      const current = next[index];
      const swap = next[target];
      if (current === undefined || swap === undefined) return prev;
      next[index] = swap;
      next[target] = current;
      return next;
    });
  };

  const handleCopyWebhook = async () => {
    setCopyError(null);
    const ok = await copyTextWithFallback(webhookFullUrl);
    if (ok) {
      setCopiedWebhook(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedWebhook(false);
      }, 2_200);
    } else {
      setCopyError("浏览器拦截了自动复制，请手动选中上方地址复制。");
    }
  };

  const clampInt = (raw: string, fallback: number, min: number, max: number): number => {
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(min, Math.min(max, parsed));
  };

  const parsedCloudMissingCount = clampInt(cloudMissingCountText, 10, 1, 1000);
  const parsedCloudMissingPercent = clampInt(cloudMissingPercentText, 15, 1, 100);
  const parsedDeleteDelaySeconds = clampInt(deleteDelaySecondsText, 15, 5, 300);
  const parsedDeleteBatchFuseCount = clampInt(deleteBatchFuseCountText, 10, 1, 500);

  const handleSave = async () => {
    setSaving(true);
    setNotice(null);
    setError(null);
    try {
      const clampedCount = parsedCloudMissingCount;
      const clampedPercent = parsedCloudMissingPercent;
      const clampedDelay = parsedDeleteDelaySeconds;
      const clampedFuse = parsedDeleteBatchFuseCount;

      const updated = await saveStrmSettings({
        dailyReconcileEnabled,
        dailyReconcileHour,
        cloudMissingAbortThresholdCount: clampedCount,
        cloudMissingAbortThresholdRatio: Number((clampedPercent / 100).toFixed(2)),
        deleteSyncMode,
        deleteDelaySeconds: clampedDelay,
        deleteBatchFuseCount: clampedFuse,
        embyWebhookSecret,
        scraper: {
          enabled: scraperEnabled,
          enableTmdb,
          enableDouban,
          enableImdb,
          enableBangumi,
          enableOmdb,
          omdbApiKey,
          enableFanart,
          fanartApiKey,
          ratingPriority,
          respectExistingLockdata,
          writeLockdata,
          forceOverwrite,
          artwork,
        },
      });
      syncFromSettings(updated);
      onSettingsSaved(updated);
      setNotice("刮削规则、定时校对与防误删保护配置已保存。");
    } catch (cause) {
      setError(getErrorMessage(cause, "保存刮削与安全配置失败，请重试。"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={styles.root}>
      {/* 一、TMM 级多源刮削与评分排序 */}
      <section className={styles.panel} aria-labelledby="strm-scraper-heading">
        <div className={styles.sectionHeader}>
          <div>
            <h3 id="strm-scraper-heading">多源资料刮削与评分排序（Emby / 爆米花专属规范）</h3>
            <p>
              内置 TMDB、豆瓣、IMDb 与番组计划多源融合，自动择优补全高质量中文简介，并严格按 Emby 规范生成 NFO（支持合集保留与单集防覆盖）。
            </p>
          </div>
          <div className={styles.headerActions}>
            <button
              type="button"
              className="secondary-button"
              onClick={() => {
                syncFromSettings(settings);
                setNotice(null);
                setError(null);
              }}
              disabled={saving}
            >
              <RotateCcw size={13} />
              恢复已保存
            </button>
            <button
              type="button"
              className={`primary-button ${styles.compactButton}`}
              data-testid="btn-strm-save-scraper"
              onClick={() => void handleSave()}
              disabled={saving}
            >
              {saving ? <Loader2 size={14} className={styles.spin} /> : <Save size={14} />}
              {saving ? "保存中…" : "保存全部规则"}
            </button>
          </div>
        </div>

        <label className={styles.checkboxRow}>
          <input
            type="checkbox"
            checked={scraperEnabled}
            onChange={(event) => setScraperEnabled(event.target.checked)}
          />
          <div className={styles.checkboxCopy}>
            <strong>开启自动刮削（生成 NFO 与海报图）</strong>
            <span>关闭后仅生成 .strm 播放文件，不下载海报和 NFO，交由 Emby 自行刮削。</span>
          </div>
        </label>

        {notice && (
          <div className={styles.noticeOk} role="status">
            <CheckCircle2 size={16} />
            <span>{notice}</span>
          </div>
        )}

        {error && (
          <div className={styles.noticeError} role="alert">
            <AlertTriangle size={16} />
            <span>{error}</span>
          </div>
        )}

        <div className={styles.formGrid}>
          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={enableTmdb}
              onChange={(event) => setEnableTmdb(event.target.checked)}
            />
            <div className={styles.checkboxCopy}>
              <strong>TMDB 主资料库（必选推荐）</strong>
              <span>提供标准片名、年份、演职员表、分集信息、分级与合集编号。</span>
            </div>
          </label>

          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={enableDouban}
              onChange={(event) => setEnableDouban(event.target.checked)}
            />
            <div className={styles.checkboxCopy}>
              <strong>豆瓣中文资料与评分（免密钥）</strong>
              <span>TMDB 简介过短或缺中文时自动补全豆瓣长简介，并写入豆瓣高分与标签。</span>
            </div>
          </label>

          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={enableImdb}
              onChange={(event) => setEnableImdb(event.target.checked)}
            />
            <div className={styles.checkboxCopy}>
              <strong>IMDb 国际评分（免密钥）</strong>
              <span>自动匹配 IMDb 编号并写入全球观众评分与投票人数。</span>
            </div>
          </label>

          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={enableBangumi}
              onChange={(event) => setEnableBangumi(event.target.checked)}
            />
            <div className={styles.checkboxCopy}>
              <strong>番组计划 Bangumi（动漫增强）</strong>
              <span>识别到动画 / 番剧时自动拉取 Bangumi 评分与条目编号。</span>
            </div>
          </label>
        </div>

        {/* 评分源顺序 */}
        <div className={styles.field}>
          <span className={styles.fieldLabel}>
            <span>评分优先顺序（排在第一且有分的源会作为 Emby 封面主评分）</span>
          </span>
          <div className={styles.priorityList} data-testid="strm-rating-priority-list">
            {ratingPriority.map((source, index) => (
              <div key={source} className={styles.priorityRow}>
                <div className={styles.priorityLeft}>
                  <span
                    className={`${styles.priorityRank} ${index === 0 ? styles.priorityRankTop : ""}`}
                  >
                    {index + 1}
                  </span>
                  <span className={styles.priorityName}>
                    {RATING_SOURCE_LABELS[source] ?? source}
                  </span>
                  {index === 0 && (
                    <span className={`${styles.tag} ${styles.tagAccent}`}>主评分优先</span>
                  )}
                </div>
                <div className={styles.priorityMoveGroup}>
                  <button
                    type="button"
                    className={styles.iconButton}
                    onClick={() => moveRatingSource(index, -1)}
                    disabled={index === 0}
                    aria-label={`上移 ${RATING_SOURCE_LABELS[source] ?? source}`}
                  >
                    <ArrowUp size={13} />
                  </button>
                  <button
                    type="button"
                    className={styles.iconButton}
                    onClick={() => moveRatingSource(index, 1)}
                    disabled={index === ratingPriority.length - 1}
                    aria-label={`下移 ${RATING_SOURCE_LABELS[source] ?? source}`}
                  >
                    <ArrowDown size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
          <span className={styles.fieldHint}>
            所有已拉取到的评分都会完整写入 NFO 的多源评分块，调整顺序只决定封面优先展示哪一家。
          </span>
        </div>

        <div className={styles.divider} />

        {/* 可选增强密钥 OMDb / Fanart */}
        <div className={styles.formGrid}>
          <div className={styles.field}>
            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={enableOmdb}
                onChange={(event) => setEnableOmdb(event.target.checked)}
              />
              <div className={styles.checkboxCopy}>
                <strong>启用 OMDb（点亮 Emby 烂番茄与 Metacritic 评分）</strong>
                <span>免费申请 API Key 后即可在 Emby 详情页显示红番茄图标和专业影评评分。</span>
              </div>
            </label>
            <label htmlFor="strm-omdb-api-key" className={styles.fieldLabel}>
              <span>OMDb API 密钥（可选）</span>
              {settings.scraper.hasOmdbApiKey && (
                <span className={styles.secretBadge}>
                  已保存
                  {settings.scraper.omdbApiKeyMask ? `（${settings.scraper.omdbApiKeyMask}）` : ""}
                </span>
              )}
            </label>
            <input
              id="strm-omdb-api-key"
              type="password"
              autoComplete="new-password"
              className={`${styles.input} ${styles.inputMono}`}
              value={omdbApiKey}
              onChange={(event) => setOmdbApiKey(event.target.value)}
              placeholder={
                settings.scraper.hasOmdbApiKey
                  ? "已保存密钥，留空表示继续使用原密钥"
                  : "可选，填入 OMDb API Key"
              }
            />
          </div>

          <div className={styles.field}>
            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={enableFanart}
                onChange={(event) => setEnableFanart(event.target.checked)}
              />
              <div className={styles.checkboxCopy}>
                <strong>启用 Fanart.tv（高清透明标题与精选艺术图）</strong>
                <span>剧集自动优先按 TVDB 编号匹配，杜绝张冠李戴串图。</span>
              </div>
            </label>
            <label htmlFor="strm-fanart-api-key" className={styles.fieldLabel}>
              <span>Fanart.tv API 密钥（可选）</span>
              {settings.scraper.hasFanartApiKey && (
                <span className={styles.secretBadge}>
                  已保存
                  {settings.scraper.fanartApiKeyMask
                    ? `（${settings.scraper.fanartApiKeyMask}）`
                    : ""}
                </span>
              )}
            </label>
            <input
              id="strm-fanart-api-key"
              type="password"
              autoComplete="new-password"
              className={`${styles.input} ${styles.inputMono}`}
              value={fanartApiKey}
              onChange={(event) => setFanartApiKey(event.target.value)}
              placeholder={
                settings.scraper.hasFanartApiKey
                  ? "已保存密钥，留空表示继续使用原密钥"
                  : "可选，填入 Fanart.tv API Key"
              }
            />
          </div>
        </div>

        {/* NFO 锁定与覆写规则 */}
        <div className={styles.formGridThree}>
          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={respectExistingLockdata}
              onChange={(event) => setRespectExistingLockdata(event.target.checked)}
            />
            <div className={styles.checkboxCopy}>
              <strong>尊重 Emby 手动锁定（推荐）</strong>
              <span>若你在 Emby 里锁定了某部片子的资料，巡影自动跳过绝不覆盖。</span>
            </div>
          </label>

          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={writeLockdata}
              onChange={(event) => setWriteLockdata(event.target.checked)}
            />
            <div className={styles.checkboxCopy}>
              <strong>刮削后写入锁定标记</strong>
              <span>阻止 Emby 后续自动覆盖巡影写好的中文简介和豆瓣评分。</span>
            </div>
          </label>

          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={forceOverwrite}
              onChange={(event) => setForceOverwrite(event.target.checked)}
            />
            <div className={styles.checkboxCopy}>
              <strong>默认覆盖已有 NFO 和图片</strong>
              <span>日常建议关闭（内容无变化时不改写文件，避免 Emby 反复重扫）。</span>
            </div>
          </label>
        </div>
      </section>

      {/* 二、实用 6 图与高级图种 */}
      <section className={styles.panel} aria-labelledby="strm-artwork-heading">
        <div className={styles.sectionHeader}>
          <div>
            <h3 id="strm-artwork-heading">海报与配图下载策略</h3>
            <p>默认仅下 Emby 与爆米花展示的 6 种实用图，不堆冗余小文件，兼顾高颜值与轻巧磁盘占用。</p>
          </div>
          <span className={`${styles.tag} ${styles.tagAccent}`}>
            <Sparkles size={12} />
            已推荐实用 6 图
          </span>
        </div>

        <div className={styles.noticeInfo}>
          <Sparkles size={16} />
          <span>
            <strong>默认仅下 Emby 与爆米花展示的 6 种实用图，不堆冗余小文件。</strong>
            已有且非空的图片会自动跳过，不重复下载。
          </span>
        </div>

        <div className={styles.formGridThree}>
          {CORE_ARTWORK_ITEMS.map((item) => (
            <label key={item.key} className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={artwork[item.key]}
                onChange={(event) =>
                  setArtwork((prev) => ({ ...prev, [item.key]: event.target.checked }))
                }
              />
              <div className={styles.checkboxCopy}>
                <strong>
                  {item.label} <code className={styles.pathCode}>{item.fileHint}</code>
                </strong>
                <span>{item.desc}</span>
              </div>
            </label>
          ))}
        </div>

        <button
          type="button"
          className={styles.advancedToggle}
          data-testid="btn-strm-toggle-advanced-artwork"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((prev) => !prev)}
        >
          <span>
            高级图种（默认关闭）
            {advancedEnabledCount > 0 ? ` · 当前已开启 ${advancedEnabledCount} 项` : " · 保持目录极简清爽"}
          </span>
          {advancedOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>

        {advancedOpen && (
          <div className={styles.formGrid}>
            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={artwork.banner}
                onChange={(event) =>
                  setArtwork((prev) => ({ ...prev, banner: event.target.checked }))
                }
              />
              <div className={styles.checkboxCopy}>
                <strong>横幅图（banner.jpg）</strong>
                <span>部分 Kodi 皮肤使用的细长横幅条，Emby 与爆米花一般不展示。</span>
              </div>
            </label>

            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={artwork.disc}
                onChange={(event) =>
                  setArtwork((prev) => ({ ...prev, disc: event.target.checked }))
                }
              />
              <div className={styles.checkboxCopy}>
                <strong>光盘碟面图（disc.png）</strong>
                <span>圆形光碟艺术图，默认关闭以减少无用图片文件。</span>
              </div>
            </label>

            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={artwork.downloadActors}
                onChange={(event) =>
                  setArtwork((prev) => ({ ...prev, downloadActors: event.target.checked }))
                }
              />
              <div className={styles.checkboxCopy}>
                <strong>本地下载演员头像（.actors 目录）</strong>
                <span>
                  Emby 本身支持通过 NFO 里的演员链接自动展示头像；开启此项会在每部电影目录产生十几个小头像文件。
                </span>
              </div>
            </label>

            <label className={styles.field}>
              <span className={styles.fieldLabel}>额外轮播背景图数量（fanart1..N）</span>
              <input
                type="number"
                min={0}
                max={5}
                className={styles.input}
                value={artwork.extraFanartCount}
                onChange={(event) => {
                  const val = Math.max(0, Math.min(5, Number.parseInt(event.target.value, 10) || 0));
                  setArtwork((prev) => ({ ...prev, extraFanartCount: val }));
                }}
              />
              <span className={styles.fieldHint}>
                设为 0 表示只下 1 张精选主背景图（推荐），最多可额外多下 5 张轮播图。
              </span>
            </label>
          </div>
        )}
      </section>

      {/* 三、定时校对与双向删片防误删保护 */}
      <section className={styles.panel} aria-labelledby="strm-safety-heading">
        <div className={styles.sectionHeader}>
          <div>
            <h3 id="strm-safety-heading">定时校对与 Emby 反向删片保护</h3>
            <p>自动同步云端新增与清理失效文件，并用三道防误删保险丝守住你的网盘原片安全。</p>
          </div>
        </div>

        {/* 定时校对 */}
        <div className={styles.formGridThree}>
          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={dailyReconcileEnabled}
              onChange={(event) => setDailyReconcileEnabled(event.target.checked)}
            />
            <div className={styles.checkboxCopy}>
              <strong>
                <Clock size={13} style={{ verticalAlign: "middle", marginRight: 4 }} />
                每日定时校对云端变动
              </strong>
              <span>每天在低峰时段自动补齐新片 STRM 并清理云端已删条目。</span>
            </div>
          </label>

          <label className={styles.field}>
            <span className={styles.fieldLabel}>每日定时校对时间</span>
            <select
              className={styles.select}
              value={dailyReconcileHour}
              onChange={(event) => setDailyReconcileHour(Number.parseInt(event.target.value, 10) || 0)}
              disabled={!dailyReconcileEnabled}
            >
              {HOURS.map((hour) => (
                <option key={hour} value={hour}>
                  每天 {String(hour).padStart(2, "0")}:00
                </option>
              ))}
            </select>
            <span className={styles.fieldHint}>建议选凌晨 03:00–05:00，避开晚间观影高峰。</span>
          </label>

          <div className={styles.field}>
            <span className={styles.fieldLabel}>云端消失清理熔断保护</span>
            <div className={styles.inputRow}>
              <input
                type="number"
                min={1}
                max={1000}
                className={styles.input}
                value={cloudMissingCountText}
                onChange={(event) => setCloudMissingCountText(event.target.value)}
                aria-label="单次消失文件熔断数量"
              />
              <input
                type="number"
                min={1}
                max={100}
                className={styles.input}
                value={cloudMissingPercentText}
                onChange={(event) => setCloudMissingPercentText(event.target.value)}
                aria-label="单次消失比例熔断百分比"
              />
            </div>
            <span className={styles.fieldHint}>
              左：至少消失 {parsedCloudMissingCount} 个文件，且右：占比 ≥ {parsedCloudMissingPercent}% 时，自动熔断中止清理，防网盘抖动误清空本地库。
            </span>
          </div>
        </div>

        <div className={styles.divider} />

        {/* 三层防误删保护解释 */}
        <div className={styles.shieldGrid} aria-label="三层防误删保护说明">
          <div className={styles.shieldCard}>
            <div className={styles.shieldTitle}>
              <ShieldCheck size={15} className={styles.iconDone} />
              <span>第一层 · 挂载暗哨校验</span>
            </div>
            <p className={styles.shieldDesc}>
              巡影在 STRM 根目录放置专属暗哨标记；若磁盘掉线或容器映射失效，暗哨不可读会立刻锁死所有云端删除，绝不误伤网盘。
            </p>
          </div>
          <div className={styles.shieldCard}>
            <div className={styles.shieldTitle}>
              <Clock size={15} className={styles.iconRunning} style={{ animation: "none" }} />
              <span>第二层 · {parsedDeleteDelaySeconds} 秒防改名复核</span>
            </div>
            <p className={styles.shieldDesc}>
              发现本地 .strm 消失后先冷静观察 {parsedDeleteDelaySeconds} 秒，确认不是重命名或挪动文件夹后，才进入审批或删除流程。
            </p>
          </div>
          <div className={styles.shieldCard}>
            <div className={styles.shieldTitle}>
              <ShieldAlert size={15} className={styles.iconWarn} />
              <span>第三层 · 批量异常熔断</span>
            </div>
            <p className={styles.shieldDesc}>
              5 分钟内删除数量超过 {parsedDeleteBatchFuseCount} 个，或整个片库目录突然变空时瞬间拉闸停机并报警，必须等你手动放行。
            </p>
          </div>
        </div>

        {/* Emby 反向删片模式 */}
        <div className={styles.field}>
          <span className={styles.fieldLabel}>Emby / 本地删片反向联动模式</span>
          <div className={styles.choiceCardGrid} role="radiogroup" aria-label="Emby 反向删片模式">
            {DELETE_SYNC_MODES.map((mode) => {
              const active = deleteSyncMode === mode.id;
              return (
                <button
                  key={mode.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  data-testid={`strm-delete-mode-${mode.id}`}
                  className={`${styles.choiceCard} ${active ? styles.choiceCardActive : ""}`}
                  onClick={() => setDeleteSyncMode(mode.id)}
                >
                  <div className={styles.choiceCardHeader}>
                    <span>{mode.title}</span>
                    <span className={`${styles.tag} ${active ? styles.tagAccent : ""}`}>
                      {mode.badge}
                    </span>
                  </div>
                  <p className={styles.choiceCardDesc}>{mode.desc}</p>
                </button>
              );
            })}
          </div>
        </div>

        <div className={styles.formGrid}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>防改名复核等待时间（秒）</span>
            <input
              type="number"
              min={5}
              max={300}
              className={styles.input}
              value={deleteDelaySecondsText}
              onChange={(event) => setDeleteDelaySecondsText(event.target.value)}
            />
            <span className={styles.fieldHint}>默认 15 秒，足够过滤整理工具或手动改名瞬间。</span>
          </label>

          <label className={styles.field}>
            <span className={styles.fieldLabel}>5 分钟批量删除熔断上限（个）</span>
            <input
              type="number"
              min={1}
              max={500}
              className={styles.input}
              value={deleteBatchFuseCountText}
              onChange={(event) => setDeleteBatchFuseCountText(event.target.value)}
            />
            <span className={styles.fieldHint}>超过该数量自动熔断暂停，防止异常批量误删。</span>
          </label>
        </div>

        {/* Emby Webhook 一键复制区 */}
        <div className={styles.webhookBox}>
          <div className={styles.fieldLabel}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Link2 size={14} className={styles.iconDone} />
              Emby 删片通知 Webhook 地址（可选，免 Emby 会员也能用本地巡检）
            </span>
          </div>
          <div className={styles.webhookUrlRow}>
            <code className={styles.webhookUrlCode} data-testid="strm-emby-webhook-url">
              {webhookFullUrl}
            </code>
            <button
              type="button"
              className="secondary-button"
              data-testid="btn-strm-copy-webhook"
              onClick={() => void handleCopyWebhook()}
            >
              {copiedWebhook ? <Check size={14} className={styles.iconDone} /> : <Copy size={14} />}
              {copiedWebhook ? "已复制地址" : "一键复制地址"}
            </button>
          </div>
          {copyError && (
            <div className={styles.noticeWarn} role="status">
              <AlertTriangle size={14} />
              <span>{copyError}</span>
            </div>
          )}
          <p className={styles.fieldHint}>
            有 Emby 会员时：在 Emby 后台「通知 / Webhooks」添加以上地址并勾选「媒体项已删除」，删片后可秒级触发审批或同步；没有会员也不用配，巡影内置的本地目录巡检会自动检测本地删片。
          </p>

          <label className={styles.field}>
            <span className={styles.fieldLabel}>
              <span>Emby Webhook 校验密钥（可选）</span>
              {settings.hasEmbyWebhookSecret && (
                <span className={styles.secretBadge}>
                  已保存
                  {settings.embyWebhookSecretMask ? `（${settings.embyWebhookSecretMask}）` : ""}
                </span>
              )}
            </span>
            <input
              type="password"
              autoComplete="new-password"
              className={`${styles.input} ${styles.inputMono}`}
              value={embyWebhookSecret}
              onChange={(event) => setEmbyWebhookSecret(event.target.value)}
              placeholder={
                settings.hasEmbyWebhookSecret
                  ? "已设置校验密钥，留空保存则保持原密钥不变"
                  : "可选，设置后可在地址后附 ?secret=你的密钥 防外部误触发"
              }
            />
          </label>
        </div>

        {notice && (
          <div className={styles.noticeOk} role="status">
            <CheckCircle2 size={16} />
            <span>{notice}</span>
          </div>
        )}

        {error && (
          <div className={styles.noticeError} role="alert">
            <AlertTriangle size={16} />
            <span>{error}</span>
          </div>
        )}

        <div className={styles.headerActions}>
          <button
            type="button"
            className={`primary-button ${styles.compactButton}`}
            onClick={() => void handleSave()}
            disabled={saving}
          >
            {saving ? <Loader2 size={14} className={styles.spin} /> : <Save size={14} />}
            {saving ? "保存中…" : "保存刮削与安全规则"}
          </button>
        </div>
      </section>
    </div>
  );
}
