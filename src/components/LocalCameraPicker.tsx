import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  RefreshCw,
  Smartphone,
  Video,
} from 'lucide-react';
import {
  localMediaFileUrl,
  localMediaThumbUrl,
  type LocalMediaDateGroup,
  type LocalMediaIndex,
  type LocalMediaItem,
} from '../engine/localMedia';

interface LocalCameraPickerProps {
  localMedia: LocalMediaIndex | null;
  loadingIndex: boolean;
  importing: boolean;
  compact?: boolean;
  onRefresh: () => void;
  onImportLocalItems: (items: LocalMediaItem[]) => void;
}

function formatShortTime(item: LocalMediaItem): string {
  // Parse Pixel/Android filename timestamp e.g. PXL_20261227_121816664 -> 12:18
  const m = item.displayName.match(/20\d{6}[_-](\d{2})(\d{2})/);
  if (m) return `${m[1]}:${m[2]}`;
  const d = new Date(item.mtimeMs);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

const VIDEO_THUMB_CACHE = new Map<string, string>();
const MAX_VIDEO_THUMB_CACHE = 64;

interface VideoThumbJob {
  src: string;
  cancelled: boolean;
  resolve: (dataUrl: string | null) => void;
}

const videoThumbQueue: VideoThumbJob[] = [];
let videoThumbRunning = false;
let videoThumbPaused = false;

function releaseThumbVideo(v: HTMLVideoElement): void {
  try {
    v.pause();
    v.removeAttribute('src');
    v.load();
  } catch {
    // ignore cleanup error
  }
}

async function captureSingleVideoPoster(src: string): Promise<string | null> {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'metadata';
  video.crossOrigin = 'anonymous';
  const canvas = document.createElement('canvas');

  try {
    await new Promise<void>((resolve, reject) => {
      let done = false;
      const finish = (err?: Error) => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        video.removeEventListener('loadeddata', onReady);
        video.removeEventListener('seeked', onReady);
        video.removeEventListener('error', onErr);
        if (err) reject(err);
        else resolve();
      };
      const onReady = () => finish();
      const onErr = () => finish(new Error('video thumb error'));
      const timer = window.setTimeout(() => finish(new Error('video thumb timeout')), 3500);
      video.addEventListener('loadeddata', onReady, { once: true });
      video.addEventListener('error', onErr, { once: true });
      video.src = `${src}#t=0.3`;
      video.load();
    });

    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return null;

    const maxSide = 180;
    const scale = maxSide / Math.max(vw, vh);
    const w = Math.max(32, Math.round(vw * scale));
    const h = Math.max(32, Math.round(vh * scale));
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, w, h);
    return canvas.toDataURL('image/jpeg', 0.72);
  } catch {
    return null;
  } finally {
    releaseThumbVideo(video);
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function pumpVideoThumbQueue(): Promise<void> {
  if (videoThumbRunning || videoThumbPaused) return;
  videoThumbRunning = true;
  try {
    while (videoThumbQueue.length > 0 && !videoThumbPaused) {
      const job = videoThumbQueue.shift()!;
      if (job.cancelled) continue;
      const cached = VIDEO_THUMB_CACHE.get(job.src);
      if (cached) {
        job.resolve(cached);
        continue;
      }
      const poster = await captureSingleVideoPoster(job.src);
      if (poster) {
        if (VIDEO_THUMB_CACHE.size >= MAX_VIDEO_THUMB_CACHE) {
          const oldestKey = VIDEO_THUMB_CACHE.keys().next().value;
          if (oldestKey) VIDEO_THUMB_CACHE.delete(oldestKey);
        }
        VIDEO_THUMB_CACHE.set(job.src, poster);
      }
      job.resolve(poster);
      // Let Android reclaim MediaCodec decoder surfaces between thumbnails
      await new Promise((r) => window.setTimeout(r, 35));
    }
  } finally {
    videoThumbRunning = false;
  }
}

function setVideoThumbQueuePaused(paused: boolean): void {
  videoThumbPaused = paused;
  if (!paused && videoThumbQueue.length > 0) {
    void pumpVideoThumbQueue();
  }
}

/**
 * Extracts a tiny 180px JPEG poster using a single serialized video decoder queue
 * (never mounts concurrent live <video> decoders in the grid, avoiding Android OOM crashes).
 */
const LazyVideoThumb: React.FC<{ src: string }> = ({ src }) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [posterUrl, setPosterUrl] = useState<string | null>(() => VIDEO_THUMB_CACHE.get(src) ?? null);
  const [visible, setVisible] = useState(false);
  const effectivePoster = posterUrl ?? VIDEO_THUMB_CACHE.get(src) ?? null;

  useEffect(() => {
    const el = hostRef.current;
    if (!el || visible || effectivePoster) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          obs.disconnect();
        }
      },
      { rootMargin: '120px' }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [visible, effectivePoster]);

  useEffect(() => {
    if (!visible || effectivePoster) return;
    const job: VideoThumbJob = {
      src,
      cancelled: false,
      resolve: (url) => {
        if (!job.cancelled && url) setPosterUrl(url);
      },
    };
    videoThumbQueue.push(job);
    void pumpVideoThumbQueue();
    return () => {
      job.cancelled = true;
    };
  }, [visible, effectivePoster, src]);

  return (
    <div ref={hostRef} className="local-thumb-media-wrap">
      {effectivePoster ? (
        <img className="local-thumb-media" src={effectivePoster} alt="" decoding="async" />
      ) : (
        <div className="local-thumb-placeholder">
          <Video size={20} />
        </div>
      )}
    </div>
  );
};

export const LocalCameraPicker: React.FC<LocalCameraPickerProps> = ({
  localMedia,
  loadingIndex,
  importing,
  compact = false,
  onRefresh,
  onImportLocalItems,
}) => {
  const [expandedDate, setExpandedDate] = useState<string | null>(null);
  const [selectedNames, setSelectedNames] = useState<Set<string>>(() => new Set());
  const [showAllDates, setShowAllDates] = useState(false);

  // Pause thumbnail decoding immediately during active media import so decoders never compete
  useEffect(() => {
    setVideoThumbQueuePaused(importing);
    return () => setVideoThumbQueuePaused(false);
  }, [importing]);

  if (!localMedia || (!localMedia.available && !localMedia.needsTermuxSetup)) {
    return null;
  }

  const toggleDateExpand = (group: LocalMediaDateGroup) => {
    if (expandedDate === group.date) {
      setExpandedDate(null);
      return;
    }
    setExpandedDate(group.date);
    setSelectedNames(new Set(group.files.map((f) => f.name)));
  };

  const toggleFile = (name: string) => {
    setSelectedNames((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const visibleGroups = showAllDates
    ? localMedia.groups
    : localMedia.groups.slice(0, compact ? 4 : 6);

  return (
    <div className={`local-camera-card ${compact ? 'compact' : ''}`} id="local-camera-picker">
      <div className="local-camera-header">
        <div className="local-camera-title-row">
          <Smartphone size={16} className="local-camera-ic" />
          <div>
            <div className="local-camera-title">Phone Camera · Raw GPS &amp; Compass</div>
            <div className="local-camera-sub">
              {localMedia.available
                ? `Direct from ${localMedia.dir?.split('/').slice(-2).join('/') || 'DCIM/Camera'} · tap a date to preview & pick`
                : 'Bypass Android photo picker GPS stripping in Termux'}
            </div>
          </div>
        </div>
        <button
          type="button"
          className="local-refresh-btn"
          onClick={onRefresh}
          disabled={loadingIndex || importing}
          title="Refresh camera folder"
          aria-label="Refresh camera folder"
        >
          <RefreshCw size={14} className={loadingIndex ? 'spin' : ''} />
        </button>
      </div>

      {localMedia.needsTermuxSetup ? (
        <div className="local-camera-setup-note">
          Run <code>termux-setup-storage</code> once in Termux and accept storage permission, then
          tap refresh so PeakPan can read <code>DCIM/Camera</code> directly with intact GPS &amp;
          compass data.
        </div>
      ) : localMedia.groups.length === 0 ? (
        <div className="local-camera-setup-note">
          <FolderOpen size={14} style={{ verticalAlign: '-2px', marginRight: 6 }} />
          No photos or videos found in <code>{localMedia.dir}</code> yet.
        </div>
      ) : (
        <div className="local-date-list">
          {visibleGroups.map((group) => {
            const isExpanded = expandedDate === group.date;
            const selectedInGroup = isExpanded
              ? group.files.filter((f) => selectedNames.has(f.name))
              : [];

            return (
              <div key={group.date} className={`local-date-group ${isExpanded ? 'expanded' : ''}`}>
                <div className="local-date-row">
                  <button
                    type="button"
                    className="local-date-expand-btn"
                    onClick={() => toggleDateExpand(group)}
                    aria-expanded={isExpanded}
                  >
                    {isExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                    <span className="local-date-label">{group.date}</span>
                    <span className="local-date-meta">
                      {group.photos > 0 ? `${group.photos} photo${group.photos === 1 ? '' : 's'}` : ''}
                      {group.photos > 0 && group.videos > 0 ? ' · ' : ''}
                      {group.videos > 0 ? `${group.videos} video${group.videos === 1 ? '' : 's'}` : ''}
                    </span>
                  </button>

                  <button
                    type="button"
                    className="local-load-day-btn"
                    disabled={importing}
                    onClick={() => onImportLocalItems(group.files)}
                  >
                    {importing ? 'Processing…' : `Load (${group.count})`}
                  </button>
                </div>

                {isExpanded && (
                  <div className="local-file-drawer">
                    <div className="local-file-filters">
                      <button
                        type="button"
                        className="local-filter-chip"
                        onClick={() => setSelectedNames(new Set(group.files.map((f) => f.name)))}
                      >
                        All ({group.count})
                      </button>
                      {group.photos > 0 && (
                        <button
                          type="button"
                          className="local-filter-chip"
                          onClick={() =>
                            setSelectedNames(
                              new Set(group.files.filter((f) => f.kind === 'photo').map((f) => f.name))
                            )
                          }
                        >
                          Photos ({group.photos})
                        </button>
                      )}
                      {group.videos > 0 && (
                        <button
                          type="button"
                          className="local-filter-chip"
                          onClick={() =>
                            setSelectedNames(
                              new Set(group.files.filter((f) => f.kind === 'video').map((f) => f.name))
                            )
                          }
                        >
                          Videos ({group.videos})
                        </button>
                      )}
                      <button
                        type="button"
                        className="local-filter-chip"
                        onClick={() => setSelectedNames(new Set())}
                      >
                        None
                      </button>
                    </div>

                    <div className="local-thumb-grid">
                      {group.files.map((item) => {
                        const checked = selectedNames.has(item.name);
                        return (
                          <button
                            key={item.name}
                            type="button"
                            className={`local-thumb-tile ${checked ? 'checked' : ''}`}
                            onClick={() => toggleFile(item.name)}
                            title={item.displayName}
                          >
                            {item.kind === 'video' ? (
                              <LazyVideoThumb src={localMediaFileUrl(item.name)} />
                            ) : (
                              <div className="local-thumb-media-wrap">
                                <img
                                  className="local-thumb-media"
                                  src={localMediaThumbUrl(item.name)}
                                  alt={item.displayName}
                                  loading="lazy"
                                  decoding="async"
                                />
                              </div>
                            )}

                            <span className={`local-thumb-check ${checked ? 'checked' : ''}`}>
                              {checked && <Check size={11} strokeWidth={3} />}
                            </span>

                            <span className="local-thumb-badge">
                              {item.kind === 'video' ? (
                                <Video size={10} className="local-kind-ic video" />
                              ) : (
                                <Camera size={10} className="local-kind-ic photo" />
                              )}
                              <span>{formatShortTime(item)}</span>
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    <button
                      type="button"
                      className="local-load-selected-btn"
                      disabled={importing || selectedInGroup.length === 0}
                      onClick={() => onImportLocalItems(selectedInGroup)}
                    >
                      {importing
                        ? 'Processing media…'
                        : `Load ${selectedInGroup.length} Selected File${selectedInGroup.length === 1 ? '' : 's'}`}
                    </button>
                  </div>
                )}
              </div>
            );
          })}

          {localMedia.groups.length > (compact ? 4 : 6) && (
            <button
              type="button"
              className="local-more-dates-btn"
              onClick={() => setShowAllDates((v) => !v)}
            >
              {showAllDates
                ? 'Show fewer dates'
                : `Show ${localMedia.groups.length - (compact ? 4 : 6)} older dates`}
            </button>
          )}
        </div>
      )}
    </div>
  );
};
