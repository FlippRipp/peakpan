import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import {
  Clock,
  Layers,
  Mountain,
  Pause,
  Play,
  RotateCcw,
  Route,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { HikeRoute, HorizonProfile, Viewpoint } from '../types';
import { computeHorizonProfile, type ElevationField } from '../engine/dem';
import { evaluateCameraPose } from '../engine/geo';
import {
  buildReplayTimeline,
  evaluateReplayFrame,
  lerp,
  lerpAngleDeg,
  offsetLatLon,
  type ReplayCameraState,
  type ReplayFrameState,
  type ReplayStopItem,
} from '../engine/replayTimeline';
import { drawAtmosphericDemoFrame } from '../engine/demoRenderer';

maplibregl.setWorkerUrl(maplibreWorkerUrl);

interface HikeReplayModalProps {
  viewpoints: Viewpoint[];
  hikeRoute: HikeRoute;
  demField: ElevationField;
  terrainExaggeration: number;
  onClose: () => void;
}

const REPLAY_SPEEDS = [0.5, 1, 2];

function formatHudDistance(distM: number): string {
  if (distM >= 1000) return `${(distM / 1000).toFixed(2)} km`;
  return `${Math.round(distM)} m`;
}

function formatHudDuration(elapsedSec: number): string {
  const totalMin = Math.max(0, Math.round(elapsedSec / 60));
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, '0')}m`;
  return `${mins}m`;
}

function formatClockTime(clockMs: number | null): string | null {
  if (clockMs === null || !Number.isFinite(clockMs)) return null;
  const d = new Date(clockMs);
  if (Number.isNaN(d.getTime())) return null;
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    promise.then(
      (val) => {
        window.clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        window.clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * Downscales a full-resolution camera JPEG (e.g. 14MB 50MP Pixel photo) to fit inside
 * a single <=1920px GPU texture, exports a lightweight Blob URL, and runs img.decode()
 * ahead of playback. Uses subsampled `createImageBitmap` + hard timeouts so huge photos
 * never OOM or deadlock playback on Android Chrome.
 */
async function predecodePhotoAsset(
  sourceUrl: string,
  maxLongEdge: number,
  knownW?: number,
  knownH?: number,
  timeoutMs = 4500
): Promise<{ url: string; objectUrl: boolean; warmImg: HTMLImageElement | null }> {
  const controller = new AbortController();
  const abortTimer = window.setTimeout(() => controller.abort(), timeoutMs);

  const canvas = document.createElement('canvas');
  let bitmap: ImageBitmap | null = null;

  try {
    // Fast low-RAM path: let Skia subsample-decode directly to <= maxLongEdge!
    if (typeof createImageBitmap === 'function') {
      const res = await fetch(sourceUrl, { signal: controller.signal });
      if (res.ok) {
        const srcBlob = await res.blob();
        const needsKnownShrink =
          knownW && knownH && Math.max(knownW, knownH) > maxLongEdge;
        const resizeOpts: ImageBitmapOptions | undefined = needsKnownShrink
          ? knownW >= knownH
            ? { resizeWidth: maxLongEdge, resizeQuality: 'medium' }
            : { resizeHeight: maxLongEdge, resizeQuality: 'medium' }
          : undefined;

        bitmap = await withTimeout(
          resizeOpts ? createImageBitmap(srcBlob, resizeOpts) : createImageBitmap(srcBlob),
          timeoutMs,
          'createImageBitmap'
        );

        const bw = bitmap.width || maxLongEdge;
        const bh = bitmap.height || maxLongEdge;
        const longEdge = Math.max(bw, bh);
        const scale = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1;
        const tw = Math.max(2, Math.round(bw * scale));
        const th = Math.max(2, Math.round(bh * scale));

        canvas.width = tw;
        canvas.height = th;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(bitmap, 0, 0, tw, th);
          bitmap.close();
          bitmap = null;

          const outBlob = await withTimeout(
            new Promise<Blob | null>((resolve) =>
              canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.9)
            ),
            2500,
            'canvas.toBlob'
          );
          canvas.width = 0;
          canvas.height = 0;

          if (outBlob) {
            const blobUrl = URL.createObjectURL(outBlob);
            const warmImg = new Image();
            warmImg.decoding = 'sync';
            warmImg.src = blobUrl;
            try {
              await withTimeout(warmImg.decode(), 1500, 'warmImg.decode');
            } catch {
              // Blob URL is already local & tiny; render immediately
            }
            return { url: blobUrl, objectUrl: true, warmImg };
          }
        }
      }
    }

    // Fallback HTMLImageElement path with strict timeout
    const rawImg = new Image();
    rawImg.decoding = 'async';
    rawImg.src = sourceUrl;
    await withTimeout(
      rawImg.decode().catch(
        () =>
          new Promise<void>((resolve, reject) => {
            rawImg.onload = () => resolve();
            rawImg.onerror = () => reject(new Error('Image load failed'));
          })
      ),
      timeoutMs,
      'rawImg.decode'
    );

    const nw = rawImg.naturalWidth || 1920;
    const nh = rawImg.naturalHeight || 1080;
    const longEdge = Math.max(nw, nh);
    if (longEdge <= maxLongEdge) {
      return { url: sourceUrl, objectUrl: false, warmImg: rawImg };
    }

    const scale = maxLongEdge / longEdge;
    const tw = Math.max(2, Math.round(nw * scale));
    const th = Math.max(2, Math.round(nh * scale));
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return { url: sourceUrl, objectUrl: false, warmImg: rawImg };
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(rawImg, 0, 0, tw, th);

    const outBlob = await withTimeout(
      new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.9)
      ),
      2500,
      'canvas.toBlob'
    );
    if (!outBlob) {
      return { url: sourceUrl, objectUrl: false, warmImg: rawImg };
    }
    rawImg.src = '';

    const blobUrl = URL.createObjectURL(outBlob);
    const warmImg = new Image();
    warmImg.decoding = 'sync';
    warmImg.src = blobUrl;
    try {
      await withTimeout(warmImg.decode(), 1500, 'warmImg.decode');
    } catch {
      // ignore
    }
    return { url: blobUrl, objectUrl: true, warmImg };
  } finally {
    window.clearTimeout(abortTimer);
    bitmap?.close();
    canvas.width = 0;
    canvas.height = 0;
  }
}

function smoothstep01(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-6, edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Computes exact viewport-pixel radius/stroke/opacity for a stop dot at true 3D Euclidean
 * distance `dist3DM` from the camera eye.
 * - Far stops (>300m) shrink gently with distance for realistic 3D depth.
 * - Close stops (<180m) shrink smoothly down to 0px before eye-level arrival so they never
 *   oversize or obscure terrain between nearby photos.
 */
function computeStopDotMetrics(dist3DM: number): { r: number; sw: number; op: number } {
  if (dist3DM <= 22) return { r: 0, sw: 0, op: 0 };
  const near = smoothstep01(22, 185, dist3DM);
  const far = Math.max(0.5, Math.min(1, Math.pow(260 / Math.max(260, dist3DM), 0.3)));
  const scale = near * far;
  const op = 0.88 * smoothstep01(22, 85, dist3DM) * (0.72 + 0.28 * far);
  return {
    r: Math.round(4.0 * scale * 20) / 20,
    sw: Math.round(1.5 * scale * 20) / 20,
    op: Math.round(op * 25) / 25,
  };
}

/**
 * Computes exact viewport-pixel metrics for the moving trail beacon at true 3D distance `dist3DM`.
 */
function computeBeaconMetrics(dist3DM: number): {
  r: number;
  sw: number;
  op: number;
  hr: number;
  hop: number;
} {
  if (dist3DM <= 22) return { r: 0, sw: 0, op: 0, hr: 0, hop: 0 };
  const near = smoothstep01(22, 175, dist3DM);
  const far = Math.max(0.55, Math.min(1, Math.pow(265 / Math.max(265, dist3DM), 0.26)));
  const scale = near * far;
  const fade = smoothstep01(22, 80, dist3DM);
  return {
    r: Math.round(4.8 * scale * 20) / 20,
    sw: Math.round(2.0 * scale * 20) / 20,
    op: Math.round(fade * 25) / 25,
    hr: Math.round(9.8 * scale * 20) / 20,
    hop: Math.round(0.48 * fade * 25) / 25,
  };
}

function buildConeGeoJson(
  lat: number,
  lon: number,
  yawDeg: number,
  hfovDeg: number,
  pulse: number,
  maxRadiusM = 280
) {
  const radiusM = Math.max(14, maxRadiusM * (0.42 + 0.58 * pulse));
  const steps = 18;
  const start = yawDeg - hfovDeg / 2;
  const ring: Array<[number, number]> = [[lon, lat]];
  for (let i = 0; i <= steps; i++) {
    const az = start + (hfovDeg * i) / steps;
    const pt = offsetLatLon(lat, lon, az, radiusM);
    ring.push([pt.lon, pt.lat]);
  }
  ring.push([lon, lat]);

  const tip = offsetLatLon(lat, lon, yawDeg, radiusM * 1.06);

  return {
    cone: {
      type: 'FeatureCollection' as const,
      features: [
        {
          type: 'Feature' as const,
          properties: {},
          geometry: { type: 'Polygon' as const, coordinates: [ring] },
        },
      ],
    },
    ray: {
      type: 'FeatureCollection' as const,
      features: [
        {
          type: 'Feature' as const,
          properties: {},
          geometry: {
            type: 'LineString' as const,
            coordinates: [
              [lon, lat],
              [tip.lon, tip.lat],
            ],
          },
        },
      ],
    },
  };
}

function createReplayMapStyle(exaggeration: number): maplibregl.StyleSpecification {
  return {
    version: 8,
    transition: { duration: 0, delay: 0 },
    sources: {
      'esri-satellite': {
        type: 'raster',
        tiles: [
          'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        ],
        tileSize: 256,
        maxzoom: 18,
        attribution: '© Esri',
      },
      'open-topo': {
        type: 'raster',
        tiles: ['https://a.tile.opentopomap.org/{z}/{x}/{y}.png'],
        tileSize: 256,
        maxzoom: 16,
        attribution: '© OpenStreetMap · OpenTopoMap',
      },
      'mapterhorn-dem': {
        type: 'raster-dem',
        url: 'https://tiles.mapterhorn.com/tilejson.json',
        encoding: 'terrarium',
        tileSize: 512,
      },
      'mapterhorn-hillshade': {
        type: 'raster-dem',
        url: 'https://tiles.mapterhorn.com/tilejson.json',
        encoding: 'terrarium',
        tileSize: 512,
      },
    },
    layers: [
      {
        id: 'bg',
        type: 'background',
        paint: { 'background-color': '#0b1017' },
      },
      {
        id: 'layer-satellite',
        type: 'raster',
        source: 'esri-satellite',
        paint: {
          'raster-opacity': 1,
          'raster-fade-duration': 0,
        },
      },
      {
        id: 'layer-topo',
        type: 'raster',
        source: 'open-topo',
        layout: { visibility: 'none' },
        paint: {
          'raster-opacity': 1,
          'raster-fade-duration': 0,
        },
      },
      {
        id: 'layer-hillshade',
        type: 'hillshade',
        source: 'mapterhorn-hillshade',
        layout: { visibility: 'none' },
        paint: {
          'hillshade-method': 'standard',
          'hillshade-exaggeration': 0.2,
          'hillshade-shadow-color': 'rgba(14, 20, 30, 0.42)',
          'hillshade-highlight-color': 'rgba(255, 255, 255, 0)',
          'hillshade-accent-color': 'rgba(14, 20, 30, 0.22)',
        },
      },
    ],
    terrain: {
      source: 'mapterhorn-dem',
      exaggeration,
    },
    sky: {
      'sky-color': '#183459',
      'sky-horizon-blend': 0.44,
      'horizon-color': '#c7ae95',
      'horizon-fog-blend': 0.46,
      'fog-color': '#5d6e80',
      'fog-ground-blend': 0.14,
    },
  };
}

/**
 * Lightweight animated canvas renderer for Gran Canaria Demo stops during Replay mode.
 */
const DemoReplayFrame: React.FC<{
  stop: ReplayStopItem;
  demField: ElevationField;
  elapsedSec: number;
  durationSec: number;
}> = ({ stop, demField, elapsedSec, durationSec }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const horizon: HorizonProfile = useMemo(
    () =>
      computeHorizonProfile(demField, stop.viewpoint.location, stop.viewpoint.cameraHeightM, {
        stepDeg: 0.5,
        maxDistanceM: 38000,
      }),
    [demField, stop.viewpoint.location, stop.viewpoint.cameraHeightM]
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(320, Math.round(canvas.clientWidth * dpr));
    const h = Math.max(200, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const frac = durationSec > 0 ? Math.max(0, Math.min(1, elapsedSec / durationSec)) : 0;
    const demoTime = frac * stop.viewpoint.durationSec;
    const pose = evaluateCameraPose(
      stop.viewpoint.calibration,
      demoTime,
      stop.viewpoint.durationSec,
      w / h
    );
    drawAtmosphericDemoFrame(
      ctx,
      w,
      h,
      pose,
      horizon,
      stop.viewpoint.demoTheme ?? 'golden',
      demoTime
    );
  }, [stop, horizon, elapsedSec, durationSec]);

  return <canvas ref={canvasRef} className="replay-media-canvas" />;
};

/**
 * Isolated <video> host for Replay slots. Keeps an outgoing video frozen on its last decoded
 * frame while the next stop crossfades directly over it (zero fade-to-black!), and releases
 * the HTTP stream & Android MediaCodec decoder cleanly only when the slot actually unmounts.
 */
const ReplayVideoEl: React.FC<{
  src: string;
  isPrimary: boolean;
  isMuted: boolean;
  videoRef: React.MutableRefObject<HTMLVideoElement | null>;
  onCanPlay: (vid: HTMLVideoElement) => void;
}> = ({ src, isPrimary, isMuted, videoRef, onCanPlay }) => {
  const localRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const vid = localRef.current;
    if (isPrimary) {
      videoRef.current = vid;
    } else if (vid && !vid.paused) {
      vid.pause();
    }
    return () => {
      if (isPrimary && videoRef.current === vid) {
        videoRef.current = null;
      }
    };
  }, [isPrimary, videoRef]);

  useEffect(() => {
    const vid = localRef.current;
    return () => {
      if (!vid) return;
      try {
        vid.pause();
        vid.removeAttribute('src');
        vid.load();
      } catch {
        // ignore cleanup error
      }
    };
  }, []);

  return (
    <video
      ref={localRef}
      src={src}
      className="replay-media-el"
      playsInline
      preload="auto"
      muted={!isPrimary || isMuted}
      onCanPlay={(e) => onCanPlay(e.currentTarget)}
    />
  );
};

function dampCameraPose(
  prev: ReplayCameraState,
  target: ReplayCameraState,
  dt: number
): ReplayCameraState {
  // Continuously blend stiffness from silky aerial gimbal follow (firstPersonWeight = 0)
  // into crisp eye-level precision lock (firstPersonWeight = 1) with zero step jump at phase seams
  const fp = Math.max(0, Math.min(1, Math.max(prev.firstPersonWeight, target.firstPersonWeight)));
  const s = fp * fp * (3 - 2 * fp);
  const posRate = lerp(4.0, 12.0, s);
  const angRate = lerp(3.0, 12.0, s);
  const aPos = 1 - Math.exp(-posRate * dt);
  const aAng = 1 - Math.exp(-angRate * dt);

  return {
    eyeLat: lerp(prev.eyeLat, target.eyeLat, aPos),
    eyeLon: lerp(prev.eyeLon, target.eyeLon, aPos),
    eyeAltM: lerp(prev.eyeAltM, target.eyeAltM, aPos),
    groundAltM: lerp(prev.groundAltM, target.groundAltM, aPos),
    bearing: lerpAngleDeg(prev.bearing, target.bearing, aAng),
    pitch: lerp(prev.pitch, target.pitch, aAng),
    roll: lerp(prev.roll, target.roll, aAng),
    vfovDeg: lerp(prev.vfovDeg, target.vfovDeg, aAng),
    firstPersonWeight: lerp(prev.firstPersonWeight, target.firstPersonWeight, aPos),
  };
}

export const HikeReplayModal: React.FC<HikeReplayModalProps> = ({
  viewpoints,
  hikeRoute,
  demField,
  terrainExaggeration,
  onClose,
}) => {
  const mapHostRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const plan = useMemo(
    () => buildReplayTimeline(viewpoints, hikeRoute),
    [viewpoints, hikeRoute]
  );

  const [mapReady, setMapReady] = useState(false);
  const [isPlaying, setIsPlaying] = useState(true);
  const [speedIdx, setSpeedIdx] = useState(1); // 1x default
  const [isMuted, setIsMuted] = useState(false);
  const [basemap, setBasemap] = useState<'satellite' | 'topo'>('satellite');
  const [controlsVisible, setControlsVisible] = useState(true);
  const [frame, setFrame] = useState<ReplayFrameState>(() => evaluateReplayFrame(plan, 0));
  const [decodedPhotoMap, setDecodedPhotoMap] = useState<Record<string, string>>({});

  const replayTimeRef = useRef<number>(0);
  const isPlayingRef = useRef<boolean>(true);
  const speedRef = useRef<number>(1);
  const dampedCamRef = useRef<ReplayCameraState | null>(null);
  const lastVfovRef = useRef<number>(42);
  const lastAppliedBgKeyRef = useRef<string>('');
  const lastTrailSyncMsRef = useRef<number>(0);
  const lastTrailSyncDistRef = useRef<number>(-999);
  const lastBeaconSyncMsRef = useRef<number>(0);
  const lastStopsSyncMsRef = useRef<number>(0);
  const lastBeaconVisibleRef = useRef<boolean | null>(null);
  const lastConeGeoKeyRef = useRef<string>('');
  const lastConeOpacityRef = useRef<number>(-1);
  const lastIconScaleRef = useRef<number>(-1);
  const lastGroundQueryRef = useRef<{ ms: number; lat: number; lon: number; alt: number | null }>({
    ms: 0,
    lat: 0,
    lon: 0,
    alt: null,
  });
  const lastStructKeyRef = useRef<string>('');
  const lastHudSyncMsRef = useRef<number>(0);
  const lastScrubSyncMsRef = useRef<number>(0);

  // Direct DOM refs for 60fps opacity, Ken Burns scale, HUD text, and scrubber without 60Hz React re-renders
  const mediaLayerRef = useRef<HTMLDivElement | null>(null);
  const primaryMediaSlotRef = useRef<HTMLDivElement | null>(null);
  const hudPillRef = useRef<HTMLDivElement | null>(null);
  const hudDistRef = useRef<HTMLElement | null>(null);
  const hudTimeRef = useRef<HTMLElement | null>(null);
  const hudClockRef = useRef<HTMLSpanElement | null>(null);
  const hudAltRef = useRef<HTMLElement | null>(null);
  const finaleWrapRef = useRef<HTMLDivElement | null>(null);
  const scrubberInputRef = useRef<HTMLInputElement | null>(null);

  const decodedPhotoRef = useRef<Record<string, string>>({});
  const decodedAssetsRef = useRef<
    Map<string, { url: string; objectUrl: boolean; warmImg: HTMLImageElement | null }>
  >(new Map());
  const photoQueueRef = useRef<ReplayStopItem[]>([]);
  const photoInFlightRef = useRef<Set<string>>(new Set());
  const activeClusterRef = useRef<number>(0);
  const photoGateWaitRef = useRef<{ id: string | null; sec: number }>({ id: null, sec: 0 });
  const videoGateWaitRef = useRef<{ id: string | null; sec: number }>({ id: null, sec: 0 });
  const activeGenRef = useRef<{ active: boolean }>({ active: true });
  const hideTimerRef = useRef<number | null>(null);

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  useEffect(() => {
    speedRef.current = REPLAY_SPEEDS[speedIdx];
    if (videoRef.current) {
      videoRef.current.playbackRate = REPLAY_SPEEDS[speedIdx];
    }
  }, [speedIdx]);

  // Priority-front, concurrency-2, LRU-bounded (max 6) photo pre-decoder:
  // - Prioritizes the current & upcoming stops immediately (including after Next/Prev/Scrub!)
  // - Never lets one slow/corrupt photo block subsequent photos
  // - Evicts old blobs so 40-photo hikes stay well within mobile GPU RAM limits
  const pumpPhotoDecodeQueue = useCallback(() => {
    const MAX_CONCURRENT = 2;
    const MAX_CACHED_PHOTOS = 6;
    const isMobileViewport = Math.min(window.innerWidth, window.innerHeight) <= 700;
    const dpr = Math.min(window.devicePixelRatio || 1, isMobileViewport ? 1.5 : 2);
    const maxLongEdge = Math.min(
      isMobileViewport ? 1440 : 1920,
      Math.max(1080, Math.round(Math.max(window.innerWidth, window.innerHeight) * dpr))
    );

    const drain = () => {
      while (photoInFlightRef.current.size < MAX_CONCURRENT && photoQueueRef.current.length > 0) {
        const stop = photoQueueRef.current.shift()!;
        const vp = stop.viewpoint;
        if (vp.source !== 'photo' || !vp.imageUrl) continue;
        if (decodedPhotoRef.current[vp.id] || photoInFlightRef.current.has(vp.id)) continue;

        const token = activeGenRef.current;
        const srcUrl = vp.imageUrl;
        photoInFlightRef.current.add(vp.id);

        void predecodePhotoAsset(srcUrl, maxLongEdge, vp.width, vp.height, 4500)
          .then((asset) => {
            if (!token.active) {
              if (asset.objectUrl) URL.revokeObjectURL(asset.url);
              if (asset.warmImg) asset.warmImg.src = '';
              return;
            }
            const cache = decodedAssetsRef.current;
            cache.delete(vp.id);
            cache.set(vp.id, asset);

            // Evict oldest photos outside current cluster when cache exceeds MAX_CACHED_PHOTOS
            const activeCluster = plan.clusters[activeClusterRef.current];
            const protectedIds = new Set(activeCluster?.stops.map((s) => s.viewpoint.id) ?? []);
            protectedIds.add(vp.id);
            for (const [oldId, oldAsset] of cache) {
              if (cache.size <= MAX_CACHED_PHOTOS) break;
              if (protectedIds.has(oldId)) continue;
              if (oldAsset.objectUrl) URL.revokeObjectURL(oldAsset.url);
              if (oldAsset.warmImg) oldAsset.warmImg.src = '';
              cache.delete(oldId);
            }

            const nextMap: Record<string, string> = {};
            for (const [k, v] of cache) nextMap[k] = v.url;
            decodedPhotoRef.current = nextMap;
            setDecodedPhotoMap(nextMap);
          })
          .catch(() => {
            if (!token.active) return;
            // Graceful fallback to original URL so a bad/slow photo never stalls playback or skips
            const cache = decodedAssetsRef.current;
            cache.set(vp.id, { url: srcUrl, objectUrl: false, warmImg: null });
            const nextMap: Record<string, string> = {};
            for (const [k, v] of cache) nextMap[k] = v.url;
            decodedPhotoRef.current = nextMap;
            setDecodedPhotoMap(nextMap);
          })
          .finally(() => {
            photoInFlightRef.current.delete(vp.id);
            if (token.active && photoQueueRef.current.length > 0) {
              drain();
            }
          });
      }
    };

    drain();
  }, [plan]);

  const enqueuePhotoDecode = useCallback(
    (stop: ReplayStopItem, highPriority = false) => {
      const vp = stop.viewpoint;
      if (vp.source !== 'photo' || !vp.imageUrl) return;
      if (decodedPhotoRef.current[vp.id]) {
        // Refresh LRU recency
        const existing = decodedAssetsRef.current.get(vp.id);
        if (existing) {
          decodedAssetsRef.current.delete(vp.id);
          decodedAssetsRef.current.set(vp.id, existing);
        }
        return;
      }
      if (photoInFlightRef.current.has(vp.id)) return;
      const existingIdx = photoQueueRef.current.findIndex((s) => s.viewpoint.id === vp.id);
      if (existingIdx >= 0) {
        if (!highPriority || existingIdx === 0) return;
        photoQueueRef.current.splice(existingIdx, 1);
      }
      if (highPriority) {
        photoQueueRef.current.unshift(stop);
      } else {
        photoQueueRef.current.push(stop);
      }
      pumpPhotoDecodeQueue();
    },
    [pumpPhotoDecodeQueue]
  );

  const prewarmAroundCluster = useCallback(
    (clusterIdx: number) => {
      activeClusterRef.current = clusterIdx;
      const upcoming: ReplayStopItem[] = [];
      for (let c = clusterIdx; c < Math.min(plan.clusters.length, clusterIdx + 3); c++) {
        for (const s of plan.clusters[c].stops) {
          if (s.viewpoint.source === 'photo' && s.viewpoint.imageUrl) {
            upcoming.push(s);
            if (upcoming.length >= 4) break;
          }
        }
        if (upcoming.length >= 4) break;
      }
      // Enqueue in reverse with highPriority so the immediate target stop lands at index 0
      for (let i = upcoming.length - 1; i >= 0; i--) {
        enqueuePhotoDecode(upcoming[i], true);
      }
    },
    [plan.clusters, enqueuePhotoDecode]
  );

  // Clean up all cached photo blobs whenever Replay unmounts or plan changes
  useEffect(() => {
    const token = { active: true };
    activeGenRef.current = token;
    const assets = decodedAssetsRef.current;
    const queue = photoQueueRef.current;
    const inFlight = photoInFlightRef.current;
    prewarmAroundCluster(0);

    return () => {
      token.active = false;
      queue.length = 0;
      inFlight.clear();
      for (const a of assets.values()) {
        if (a.objectUrl) URL.revokeObjectURL(a.url);
        if (a.warmImg) a.warmImg.src = '';
      }
      assets.clear();
      decodedPhotoRef.current = {};
    };
  }, [plan, prewarmAroundCluster]);

  // Keep upcoming window pre-decoded as Replay progresses through clusters
  useEffect(() => {
    prewarmAroundCluster(frame.activeClusterIndex);
  }, [frame.activeClusterIndex, prewarmAroundCluster]);

  // Auto-hide controls after 3.2s while playing
  const scheduleAutoHide = useCallback(() => {
    if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      if (isPlayingRef.current) setControlsVisible(false);
    }, 3200);
  }, []);

  const bumpControls = useCallback(() => {
    setControlsVisible(true);
    scheduleAutoHide();
  }, [scheduleAutoHide]);

  useEffect(() => {
    if (isPlaying) {
      scheduleAutoHide();
    } else if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
    }
    return () => {
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    };
  }, [isPlaying, scheduleAutoHide]);

  // Escape & Spacebar keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === ' ') {
        e.preventDefault();
        setIsPlaying((p) => !p);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  // Initialize locked fullscreen MapLibre 3D stage with first-person 3D virtual camera support
  useEffect(() => {
    const host = mapHostRef.current;
    if (!host) return;

    const initialCam = plan.overviewCamera;
    const map = new maplibregl.Map({
      container: host,
      style: createReplayMapStyle(terrainExaggeration),
      center: [initialCam.eyeLon, initialCam.eyeLat],
      zoom: 12.8,
      pitch: initialCam.pitch,
      bearing: initialCam.bearing,
      maxPitch: 115,
      centerClampedToGround: false, // Allows true first-person horizon & upward peak tilts (>90°)
      pixelRatio: Math.min(window.devicePixelRatio || 1, 1.5),
      interactive: false,
      attributionControl: false,
    });

    mapRef.current = map;

    const setupReplayLayers = () => {
      if (map.getSource('replay-ghost')) {
        setMapReady(true);
        return;
      }
      const fullRouteCoords = plan.samples.map((s) => [s.lon, s.lat]);

      map.addSource('replay-ghost', {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features:
            fullRouteCoords.length >= 2
              ? [
                  {
                    type: 'Feature',
                    properties: {},
                    geometry: { type: 'LineString', coordinates: fullRouteCoords },
                  },
                ]
              : [],
        },
      });

      map.addSource('replay-traveled', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });

      map.addSource('replay-stops', {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: plan.clusters.map((c) => ({
            type: 'Feature',
            properties: { distM: c.distM, r: 3.4, sw: 1.3, op: 0.8 },
            geometry: { type: 'Point', coordinates: [c.lon, c.lat] },
          })),
        },
      });

      map.addSource('replay-fov-cone', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });

      map.addSource('replay-fov-ray', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });

      map.addSource('replay-beacon', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });

      // All terrain-draped RTT layers are kept contiguous (single FBO stack -> 2x faster on mobile!)
      map.addLayer({
        id: 'replay-ghost-line',
        type: 'line',
        source: 'replay-ghost',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': 'rgba(255, 255, 255, 0.34)',
          'line-width': 2.0,
          'line-dasharray': [2.2, 2.2],
        },
      });

      map.addLayer({
        id: 'replay-traveled-glow',
        type: 'line',
        source: 'replay-traveled',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#f97316',
          'line-width': 8.5,
          'line-blur': 4.0,
          'line-opacity': 0.5,
        },
      });

      map.addLayer({
        id: 'replay-traveled-casing',
        type: 'line',
        source: 'replay-traveled',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#18100a',
          'line-width': 4.8,
          'line-opacity': 0.72,
        },
      });

      map.addLayer({
        id: 'replay-traveled-core',
        type: 'line',
        source: 'replay-traveled',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#ffa852',
          'line-width': 3.0,
          'line-opacity': 0.96,
        },
      });

      map.addLayer({
        id: 'replay-fov-fill',
        type: 'fill',
        source: 'replay-fov-cone',
        paint: {
          'fill-color': '#ffb648',
          'fill-opacity': 0,
        },
      });

      map.addLayer({
        id: 'replay-fov-outline',
        type: 'line',
        source: 'replay-fov-cone',
        paint: {
          'line-color': '#ffe2a6',
          'line-width': 1.8,
          'line-opacity': 0,
        },
      });

      map.addLayer({
        id: 'replay-fov-ray-line',
        type: 'line',
        source: 'replay-fov-ray',
        layout: { 'line-cap': 'round' },
        paint: {
          'line-color': '#ffffff',
          'line-width': 2.0,
          'line-opacity': 0,
        },
      });

      // Live GPU vector circle layers rendered AFTER all RTT layers:
      // 'circle-pitch-scale': 'viewport' prevents MapLibre's (camera_to_center / gl_Position.w)
      // shader from blowing up close dots by 50-200x on pitched horizon cameras, while per-feature
      // ['get', ...] expressions drive exact 3D Euclidean distance scaling with zero RTT flushes!
      map.addLayer({
        id: 'replay-stop-dots',
        type: 'circle',
        source: 'replay-stops',
        paint: {
          'circle-pitch-scale': 'viewport',
          'circle-pitch-alignment': 'viewport',
          'circle-radius': ['coalesce', ['get', 'r'], 3.4],
          'circle-color': '#fff4e6',
          'circle-stroke-color': '#ea580c',
          'circle-stroke-width': ['coalesce', ['get', 'sw'], 1.3],
          'circle-opacity': ['coalesce', ['get', 'op'], 0.8],
          'circle-stroke-opacity': ['coalesce', ['get', 'op'], 0.8],
        },
      });

      map.addLayer({
        id: 'replay-beacon-halo',
        type: 'circle',
        source: 'replay-beacon',
        paint: {
          'circle-pitch-scale': 'viewport',
          'circle-pitch-alignment': 'viewport',
          'circle-radius': ['coalesce', ['get', 'hr'], 9.0],
          'circle-color': '#f97316',
          'circle-blur': 0.65,
          'circle-opacity': ['coalesce', ['get', 'hop'], 0.45],
        },
      });

      map.addLayer({
        id: 'replay-beacon-core',
        type: 'circle',
        source: 'replay-beacon',
        paint: {
          'circle-pitch-scale': 'viewport',
          'circle-pitch-alignment': 'viewport',
          'circle-radius': ['coalesce', ['get', 'r'], 4.5],
          'circle-color': '#ffffff',
          'circle-stroke-color': '#ea580c',
          'circle-stroke-width': ['coalesce', ['get', 'sw'], 2.0],
          'circle-opacity': ['coalesce', ['get', 'op'], 1],
          'circle-stroke-opacity': ['coalesce', ['get', 'op'], 1],
        },
      });

      setMapReady(true);
    };

    if (map.isStyleLoaded()) {
      setupReplayLayers();
    } else {
      map.on('styledata', setupReplayLayers);
      map.on('style.load', setupReplayLayers);
      map.on('load', setupReplayLayers);
    }

    const ro = new ResizeObserver(() => map.resize());
    ro.observe(host);

    return () => {
      ro.disconnect();
      map.remove();
      mapRef.current = null;
      dampedCamRef.current = null;
      setMapReady(false);
    };
  }, [plan, terrainExaggeration]);

  // Toggle Sat / Topo basemap cleanly inside Replay
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const showTopo = basemap === 'topo';
    if (map.getLayer('layer-topo')) {
      map.setLayoutProperty('layer-topo', 'visibility', showTopo ? 'visible' : 'none');
    }
    if (map.getLayer('layer-hillshade')) {
      map.setLayoutProperty('layer-hillshade', 'visibility', showTopo ? 'visible' : 'none');
    }
    map.triggerRepaint();
  }, [basemap, mapReady]);

  // Compute a compact structural key so React only re-renders on phase/stop/media changes (~0.5Hz),
  // while smooth 60fps opacity, Ken Burns scale, HUD text, and scrubber run via direct DOM refs!
  const getStructuralFrameKey = useCallback((f: ReplayFrameState): string => {
    const activeId = f.media.activeStop?.viewpoint.id ?? '';
    const prevId = f.media.prevStop?.viewpoint.id ?? '';
    const demoTick =
      f.media.activeStop?.viewpoint.source === 'demo'
        ? Math.round(f.media.stopElapsedSec * 24)
        : 0;
    return `${f.phase}|${f.activeClusterIndex}|${activeId}|${prevId}|${f.finaleOpacity > 0.02 ? 1 : 0}|${f.finaleOpacity > 0.4 ? 1 : 0}|${demoTick}`;
  }, []);

  const latestFrameRef = useRef<ReplayFrameState>(frame);

  // Direct 60fps DOM animation (opacity, Ken Burns scale3d, HUD telemetry, scrubber) — zero React renders!
  const syncDomToFrame = useCallback((f: ReplayFrameState, nowMs: number, force = false) => {
    latestFrameRef.current = f;
    if (mediaLayerRef.current) {
      const layerOpacity = f.media.activeStop ? f.media.opacity : 0;
      mediaLayerRef.current.style.opacity = layerOpacity <= 0.001 ? '0' : layerOpacity >= 0.999 ? '1' : layerOpacity.toFixed(3);
    }

    if (primaryMediaSlotRef.current) {
      const slotStopId = primaryMediaSlotRef.current.dataset.stopId;
      const activeStopId = f.media.activeStop?.viewpoint.id;
      if (!activeStopId || !slotStopId || slotStopId === activeStopId) {
        const slotOpacity = f.media.prevStop ? f.media.crossfadeAlpha : 1;
        const scale = f.media.activeStop ? f.media.kenBurnsScale : 1;
        primaryMediaSlotRef.current.style.opacity =
          slotOpacity <= 0.001 ? '0' : slotOpacity >= 0.999 ? '1' : slotOpacity.toFixed(3);
        primaryMediaSlotRef.current.style.transform =
          Math.abs(scale - 1) > 0.0002 ? `scale3d(${scale.toFixed(4)}, ${scale.toFixed(4)}, 1)` : 'none';
      }
    }

    if (hudPillRef.current) {
      const hOp = f.hud.opacity;
      hudPillRef.current.style.opacity = hOp <= 0.01 ? '0' : hOp >= 0.995 ? '1' : hOp.toFixed(3);
      hudPillRef.current.style.visibility = hOp > 0.01 ? 'visible' : 'hidden';
    }

    if (finaleWrapRef.current) {
      const fOp = f.finaleOpacity;
      finaleWrapRef.current.style.opacity = fOp <= 0.01 ? '0' : fOp >= 0.995 ? '1' : fOp.toFixed(3);
    }

    if (force || nowMs - lastHudSyncMsRef.current >= 100) {
      lastHudSyncMsRef.current = nowMs;
      if (hudDistRef.current) {
        const distTxt = formatHudDistance(f.hud.distM);
        if (hudDistRef.current.textContent !== distTxt) hudDistRef.current.textContent = distTxt;
      }
      if (hudTimeRef.current) {
        const durTxt = formatHudDuration(f.hud.elapsedSec);
        if (hudTimeRef.current.textContent !== durTxt) hudTimeRef.current.textContent = durTxt;
      }
      if (hudClockRef.current) {
        const clk = formatClockTime(f.hud.clockTimeMs);
        const clkTxt = clk ? ` (${clk})` : '';
        if (hudClockRef.current.textContent !== clkTxt) hudClockRef.current.textContent = clkTxt;
      }
      if (hudAltRef.current) {
        const altTxt = `${Math.round(f.hud.altM).toLocaleString()} m`;
        if (hudAltRef.current.textContent !== altTxt) hudAltRef.current.textContent = altTxt;
      }
    }

    if (scrubberInputRef.current && (force || nowMs - lastScrubSyncMsRef.current >= 60)) {
      lastScrubSyncMsRef.current = nowMs;
      scrubberInputRef.current.value = f.timeSec.toFixed(2);
    }
  }, []);

  // Re-apply latest 60fps DOM styles before paint after any discrete React render (prevents 1-frame flickers!)
  useLayoutEffect(() => {
    syncDomToFrame(latestFrameRef.current, performance.now(), true);
  });

  // Apply physical 3D virtual eye camera pose & throttled dynamic trail/FOV layers to MapLibre v6
  const syncMapToFrame = useCallback(
    (f: ReplayFrameState, dt = 0.016, snapCamera = false, nowMs = performance.now()) => {
      const map = mapRef.current;
      if (!map) return;

      const mediaFullyOpaque = f.phase === 'media' && f.media.opacity >= 0.995;

      // Real-time critically-damped gimbal smoothing during continuous playback; exact snap when scrubbing or opaque
      let cam: ReplayCameraState;
      if (snapCamera || mediaFullyOpaque || !dampedCamRef.current) {
        cam = f.camera;
      } else {
        cam = dampCameraPose(dampedCamRef.current, f.camera, Math.max(0.001, dt));
      }
      dampedCamRef.current = cam;

      const bgKey = `${cam.eyeLat.toFixed(5)},${cam.eyeLon.toFixed(5)},${cam.eyeAltM.toFixed(1)},${cam.bearing.toFixed(1)},${cam.pitch.toFixed(1)},${f.fovCone.isExitCone ? '1' : '0'}`;

      let groundSurfaceM = cam.groundAltM * terrainExaggeration;
      let safeEyeAltM = lerp(
        Math.max(groundSurfaceM + 55, cam.eyeAltM * terrainExaggeration),
        groundSurfaceM + 5.0,
        cam.firstPersonWeight
      );

      if (!mediaFullyOpaque || snapCamera || lastAppliedBgKeyRef.current !== bgKey) {
        lastAppliedBgKeyRef.current = bgKey;
        try {
          if (Math.abs(cam.vfovDeg - lastVfovRef.current) > 0.35 || snapCamera) {
            map.setVerticalFieldOfView(cam.vfovDeg);
            lastVfovRef.current = cam.vfovDeg;
          }

          let queriedGround: number | null = null;
          if (mapReady) {
            const gCache = lastGroundQueryRef.current;
            const reuseCache =
              !snapCamera &&
              cam.firstPersonWeight < 0.15 &&
              nowMs - gCache.ms < 65 &&
              Math.abs(cam.eyeLat - gCache.lat) < 0.0005 &&
              Math.abs(cam.eyeLon - gCache.lon) < 0.0005;
            if (reuseCache) {
              queriedGround = gCache.alt;
            } else {
              const q = map.queryTerrainElevation([cam.eyeLon, cam.eyeLat]);
              queriedGround = q !== null && Number.isFinite(q) ? q : null;
              lastGroundQueryRef.current = {
                ms: nowMs,
                lat: cam.eyeLat,
                lon: cam.eyeLon,
                alt: queriedGround,
              };
            }
          }

          groundSurfaceM =
            queriedGround !== null ? queriedGround : cam.groundAltM * terrainExaggeration;

          // First-person stop lock sits right at hiker eye height (~5m above rendered DEM surface)
          // while aerial chase/overview keeps >= 55m clearance above ridges under the camera.
          const firstPersonAltM = groundSurfaceM + 5.0;
          const aerialAltM = Math.max(groundSurfaceM + 55, cam.eyeAltM * terrainExaggeration);
          safeEyeAltM = lerp(aerialAltM, firstPersonAltM, cam.firstPersonWeight);

          const camOpts = map.calculateCameraOptionsFromCameraLngLatAltRotation(
            [cam.eyeLon, cam.eyeLat],
            safeEyeAltM,
            cam.bearing,
            cam.pitch,
            cam.roll
          );

          if (camOpts && camOpts.center && Number.isFinite(camOpts.zoom)) {
            map.jumpTo(camOpts);
          }
        } catch {
          // Graceful fallback before style finishes initial setup
          map.jumpTo({
            center: [cam.eyeLon, cam.eyeLat],
            zoom: 14.5,
            pitch: Math.min(82, cam.pitch),
            bearing: cam.bearing,
          });
        }
      }

      if (!mapReady) return;

      // True 3D physical distance scaling for ALL map UI elements:
      // 1) Each stop dot & the trail beacon use viewport-scaled GPU circles driven by their own
      //    exact 3D Euclidean distance from the camera eye (zero MapLibre pitch-scale blowup,
      //    zero terrain RTT flushes!).
      // 2) Draped RTT trail lines & FOV outline use perspective-ratio correction (D_trail / D_mapCenter)
      //    so horizon-pitched or low cameras never magnify tile-baked line pixels!
      const cosLat = Math.max(0.2, Math.cos((cam.eyeLat * Math.PI) / 180));
      const dist3DM = (lat: number, lon: number, altM: number) => {
        const horizM = Math.hypot((lat - cam.eyeLat) * 111320, (lon - cam.eyeLon) * 111320 * cosLat);
        const dzM = safeEyeAltM - altM * terrainExaggeration;
        return Math.hypot(horizM, dzM);
      };

      const beaconDist3D = dist3DM(f.beacon.lat, f.beacon.lon, f.beacon.altM);
      const camAboveTrailM = Math.max(0, safeEyeAltM - f.beacon.altM * terrainExaggeration);

      // Compute MapLibre's map-center distance at current zoom & vfov so we can cancel
      // the exact 3D perspective magnification (mapCenterDistM / trailDist3D) on RTT lines!
      const currentZoom = map.getZoom();
      const mpp = (78271.51696 * cosLat) / Math.pow(2, currentZoom);
      const viewH = Math.max(240, mapHostRef.current?.clientHeight || window.innerHeight || 720);
      const focalPx = viewH / (2 * Math.tan(((cam.vfovDeg * Math.PI) / 180) * 0.5));
      const mapCenterDistM = Math.max(20, focalPx * mpp);

      const perspRatio = Math.max(0.06, Math.min(1.15, beaconDist3D / mapCenterDistM));
      const closeDistM = Math.min(beaconDist3D, Math.max(camAboveTrailM * 1.6, 14));
      const closeTrailTaper = smoothstep01(24, 155, closeDistM);
      const rawLineScale = perspRatio * (0.2 + 0.8 * closeTrailTaper);
      const lineScale = Math.round(rawLineScale * 16) / 16;
      const trailFade = Math.round(smoothstep01(26, 78, closeDistM) * 16) / 16;
      const scaleKey = lineScale * 100 + trailFade;

      if (snapCamera || lastIconScaleRef.current !== scaleKey) {
        lastIconScaleRef.current = scaleKey;
        if (map.getLayer('replay-traveled-glow')) {
          map.setPaintProperty('replay-traveled-glow', 'line-width', Math.max(0.4, 8.0 * lineScale));
          map.setPaintProperty('replay-traveled-glow', 'line-blur', Math.max(0.4, 3.6 * lineScale));
          map.setPaintProperty('replay-traveled-glow', 'line-opacity', 0.46 * trailFade);
        }
        if (map.getLayer('replay-traveled-casing')) {
          map.setPaintProperty('replay-traveled-casing', 'line-width', Math.max(0.4, 4.6 * lineScale));
          map.setPaintProperty('replay-traveled-casing', 'line-opacity', 0.72 * trailFade);
        }
        if (map.getLayer('replay-traveled-core')) {
          map.setPaintProperty('replay-traveled-core', 'line-width', Math.max(0.35, 2.9 * lineScale));
          map.setPaintProperty('replay-traveled-core', 'line-opacity', 0.96 * trailFade);
        }
        if (map.getLayer('replay-ghost-line')) {
          map.setPaintProperty('replay-ghost-line', 'line-width', Math.max(0.35, 1.9 * lineScale));
          map.setPaintProperty('replay-ghost-line', 'line-opacity', 0.8 * trailFade);
        }
        if (map.getLayer('replay-fov-outline')) {
          const fovWidth = Math.max(0.4, 1.8 * lineScale);
          map.setPaintProperty('replay-fov-outline', 'line-width', fovWidth);
          map.setPaintProperty('replay-fov-ray-line', 'line-width', fovWidth * 1.05);
        }
      }

      // Per-stop true 3D distance-scaled dots (~15Hz; live circle layer so zero RTT flushes!)
      if (snapCamera || nowMs - lastStopsSyncMsRef.current >= 66) {
        lastStopsSyncMsRef.current = nowMs;
        const stopsSrc = map.getSource('replay-stops') as maplibregl.GeoJSONSource | undefined;
        if (stopsSrc) {
          stopsSrc.setData({
            type: 'FeatureCollection',
            features: plan.clusters.map((c) => {
              const d = dist3DM(c.lat, c.lon, c.altM);
              const m = computeStopDotMetrics(d);
              return {
                type: 'Feature',
                properties: { distM: c.distM, r: m.r, sw: m.sw, op: m.op },
                geometry: { type: 'Point', coordinates: [c.lon, c.lat] },
              };
            }),
          });
        }
      }

      // Throttle full polyline GeoJSON worker serialization (~11Hz / >=14m during travel,
      // tighter >=1.5m flush during zoom-in arrival so the trail visually touches the stop!)
      const distDelta = Math.abs(f.traveledDistM - lastTrailSyncDistRef.current);
      const shouldSyncTrail =
        snapCamera ||
        (f.phase === 'zoom-in' && distDelta >= 1.5 && nowMs - lastTrailSyncMsRef.current >= 45) ||
        (f.phase === 'media' && distDelta >= 0.5) ||
        (distDelta >= 14 && nowMs - lastTrailSyncMsRef.current >= 90);
      if (shouldSyncTrail) {
        lastTrailSyncMsRef.current = nowMs;
        lastTrailSyncDistRef.current = f.traveledDistM;
        const traveledSrc = map.getSource('replay-traveled') as maplibregl.GeoJSONSource | undefined;
        if (traveledSrc) {
          const coords: Array<[number, number]> = [];
          for (const s of plan.samples) {
            if (s.distM <= f.traveledDistM) {
              coords.push([s.lon, s.lat]);
            } else {
              break;
            }
          }
          if (f.traveledDistM > 0.5) {
            coords.push([f.beacon.lon, f.beacon.lat]);
          }
          traveledSrc.setData({
            type: 'FeatureCollection',
            features:
              coords.length >= 2
                ? [
                    {
                      type: 'Feature',
                      properties: {},
                      geometry: { type: 'LineString', coordinates: coords },
                    },
                  ]
                : [],
          });
        }
      }

      // Update tiny 1-point moving beacon smoothly at ~30Hz with exact 3D distance-scaled viewport radius
      const beaconVisChanged = lastBeaconVisibleRef.current !== f.beacon.visible;
      if (snapCamera || beaconVisChanged || (f.beacon.visible && nowMs - lastBeaconSyncMsRef.current >= 33)) {
        lastBeaconSyncMsRef.current = nowMs;
        lastBeaconVisibleRef.current = f.beacon.visible;
        const beaconSrc = map.getSource('replay-beacon') as maplibregl.GeoJSONSource | undefined;
        if (beaconSrc) {
          const bm = computeBeaconMetrics(beaconDist3D);
          beaconSrc.setData({
            type: 'FeatureCollection',
            features:
              f.beacon.visible && bm.op > 0.01
                ? [
                    {
                      type: 'Feature',
                      properties: { r: bm.r, sw: bm.sw, op: bm.op, hr: bm.hr, hop: bm.hop },
                      geometry: { type: 'Point', coordinates: [f.beacon.lon, f.beacon.lat] },
                    },
                  ]
                : [],
          });
        }
      }

      // Directional FOV orientation cone: distance-scale radius & fade cleanly at very close range
      const activeCluster = plan.clusters[f.activeClusterIndex];
      const coneAltM = activeCluster ? activeCluster.altM : f.beacon.altM;
      const coneDist3D = dist3DM(f.fovCone.lat, f.fovCone.lon, coneAltM);
      const coneMaxRadiusM = Math.round(Math.max(18, Math.min(260, coneDist3D * 0.58)) / 10) * 10;
      const coneDistFade = smoothstep01(24, 72, coneDist3D);
      const coneActive = f.fovCone.visible && f.fovCone.opacity * coneDistFade > 0.01;
      const quantizedPulse = Math.round(f.fovCone.pulse * 10) / 10;
      const coneGeoKey = coneActive
        ? `1:${f.fovCone.lat.toFixed(5)},${f.fovCone.lon.toFixed(5)},${f.fovCone.yawDeg.toFixed(1)},${quantizedPulse.toFixed(1)},${coneMaxRadiusM}`
        : '0';

      if (snapCamera || lastConeGeoKeyRef.current !== coneGeoKey) {
        lastConeGeoKeyRef.current = coneGeoKey;
        const coneSrc = map.getSource('replay-fov-cone') as maplibregl.GeoJSONSource | undefined;
        const raySrc = map.getSource('replay-fov-ray') as maplibregl.GeoJSONSource | undefined;
        if (coneSrc && raySrc) {
          if (coneActive) {
            const built = buildConeGeoJson(
              f.fovCone.lat,
              f.fovCone.lon,
              f.fovCone.yawDeg,
              f.fovCone.hfovDeg,
              quantizedPulse,
              coneMaxRadiusM
            );
            coneSrc.setData(built.cone);
            raySrc.setData(built.ray);
          } else {
            coneSrc.setData({ type: 'FeatureCollection', features: [] });
            raySrc.setData({ type: 'FeatureCollection', features: [] });
          }
        }
      }

      const coneOp = coneActive ? Math.round(f.fovCone.opacity * coneDistFade * 25) / 25 : 0;
      if (snapCamera || lastConeOpacityRef.current !== coneOp) {
        lastConeOpacityRef.current = coneOp;
        if (map.getLayer('replay-fov-fill')) {
          map.setPaintProperty('replay-fov-fill', 'fill-opacity', 0.3 * coneOp);
          map.setPaintProperty('replay-fov-outline', 'line-opacity', 0.88 * coneOp);
          map.setPaintProperty('replay-fov-ray-line', 'line-opacity', 0.82 * coneOp);
        }
      }
    },
    [mapReady, plan.samples, plan.clusters, terrainExaggeration]
  );

  // Sync static frame whenever mapReady flips true so paused/scrubbed views paint immediately
  useEffect(() => {
    if (!mapReady) return;
    const f0 = evaluateReplayFrame(plan, replayTimeRef.current);
    const now = performance.now();
    syncMapToFrame(f0, 0.016, true, now);
    syncDomToFrame(f0, now, true);
  }, [mapReady, plan, syncMapToFrame, syncDomToFrame]);

  // Manage real <video> element playback synchronization (mount, onCanPlay, and rAF self-healing)
  const activeVideoStop =
    frame.media.activeStop?.viewpoint.source === 'video' ? frame.media.activeStop : null;
  const activeVideoId = activeVideoStop?.viewpoint.id ?? null;
  const playPendingRef = useRef<boolean>(false);

  const tryPlayVideo = useCallback((vid: HTMLVideoElement | null) => {
    if (!vid || !isPlayingRef.current || !vid.paused || vid.ended || playPendingRef.current) {
      return;
    }
    playPendingRef.current = true;
    vid.muted = isMuted;
    vid.playbackRate = speedRef.current;
    const promise = vid.play();
    if (promise && typeof promise.then === 'function') {
      promise
        .then(() => {
          playPendingRef.current = false;
        })
        .catch(() => {
          // Fallback to muted playback if mobile autoplay policy blocks unmuted play
          vid.muted = true;
          setIsMuted(true);
          vid
            .play()
            .catch(() => {})
            .finally(() => {
              playPendingRef.current = false;
            });
        });
    } else {
      playPendingRef.current = false;
    }
  }, [isMuted]);

  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !activeVideoStop) return;

    vid.muted = isMuted;
    vid.playbackRate = speedRef.current;

    if (frame.phase === 'media' && isPlaying) {
      if (Math.abs(vid.currentTime - frame.media.stopElapsedSec) > 0.45 && !vid.ended) {
        try {
          vid.currentTime = Math.max(0, frame.media.stopElapsedSec);
        } catch {
          // ignore if metadata still loading
        }
      }
      tryPlayVideo(vid);
    } else if ((!isPlaying || frame.phase !== 'media') && !vid.paused) {
      vid.pause();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeVideoId, frame.phase, isPlaying, isMuted, tryPlayVideo]);

  // Pre-mount upcoming video OR already-decoded photo at opacity 0 during zoom-in so its
  // GPU texture / video frame 0 is uploaded & composited BEFORE the fade-in even begins!
  const prewarmEntryStop =
    frame.phase === 'zoom-in'
      ? (() => {
          const entry = plan.clusters[frame.activeClusterIndex]?.entryStop;
          if (!entry) return null;
          if (entry.viewpoint.source === 'video') return entry;
          if (entry.viewpoint.source === 'photo' && decodedPhotoMap[entry.viewpoint.id]) return entry;
          return null;
        })()
      : null;
  const displayedPrimaryStop = frame.media.activeStop ?? prewarmEntryStop;

  const videoProgressRef = useRef<{ id: string | null; lastTime: number; stalledSec: number }>({
    id: null,
    lastTime: -1,
    stalledSec: 0,
  });

  // Main 60fps deterministic choreography loop — drives WebGL & DOM directly at 60fps
  // while triggering React renders ONLY on discrete phase/stop structural changes (~0.5Hz)!
  useEffect(() => {
    if (!isPlaying) return;

    let rafId = 0;
    let lastTs = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(0.08, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;

      if (!isPlayingRef.current) return;

      let finished = false;
      try {
        const curEval = evaluateReplayFrame(plan, replayTimeRef.current);
        const curSeg = plan.segments.find(
          (s) => replayTimeRef.current >= s.startSec && replayTimeRef.current < s.endSec
        );
        const vid = videoRef.current;
        const isRealVideoMedia =
          curEval.phase === 'media' &&
          curEval.media.activeStop?.viewpoint.source === 'video' &&
          curSeg &&
          vid;

        // Zero-snap photo gate: if about to fade in a photo (during zoom-in aligning or cluster
        // crossfade) that is still decoding, prioritize it immediately and hold cleanly up to 1.8s.
        const nextTimeCandidate = replayTimeRef.current + dt * speedRef.current;
        const nextEvalPreview = evaluateReplayFrame(plan, nextTimeCandidate);
        const upcomingPhoto =
          (nextEvalPreview.phase === 'media' || nextEvalPreview.phase === 'zoom-in') &&
          nextEvalPreview.media.opacity > 0.002 &&
          nextEvalPreview.media.activeStop?.viewpoint.source === 'photo'
            ? nextEvalPreview.media.activeStop
            : null;
        const photoStillDecoding =
          upcomingPhoto !== null && !decodedPhotoRef.current[upcomingPhoto.viewpoint.id];

        if (photoStillDecoding && upcomingPhoto) {
          enqueuePhotoDecode(upcomingPhoto, true);
          if (photoGateWaitRef.current.id !== upcomingPhoto.viewpoint.id) {
            photoGateWaitRef.current = { id: upcomingPhoto.viewpoint.id, sec: 0 };
          }
          photoGateWaitRef.current.sec += dt;
          if (photoGateWaitRef.current.sec < 1.8) {
            const holdFrame = evaluateReplayFrame(plan, replayTimeRef.current);
            syncMapToFrame(holdFrame, dt, false, now);
            syncDomToFrame(holdFrame, now, false);
            return;
          }
          // Timed out waiting for predecode -> fall back to direct src immediately and continue!
          if (upcomingPhoto.viewpoint.imageUrl) {
            decodedPhotoRef.current = {
              ...decodedPhotoRef.current,
              [upcomingPhoto.viewpoint.id]: upcomingPhoto.viewpoint.imageUrl,
            };
          }
        } else if (!upcomingPhoto) {
          photoGateWaitRef.current = { id: null, sec: 0 };
        }

        if (isRealVideoMedia && vid && curSeg) {
          const vidId = curEval.media.activeStop?.viewpoint.id ?? null;
          const nearRealEof =
            Number.isFinite(vid.duration) &&
            vid.duration > 0.2 &&
            vid.currentTime >= vid.duration - 0.06;

          if (vid.ended || vid.error || nearRealEof) {
            videoGateWaitRef.current = { id: null, sec: 0 };
            videoProgressRef.current = { id: null, lastTime: -1, stalledSec: 0 };
            replayTimeRef.current = curSeg.endSec + 0.001;
          } else {
            // Self-healing play kick in case video mounted or finished buffering after segment start
            if (vid.paused && !playPendingRef.current) {
              tryPlayVideo(vid);
            }
            if (!vid.paused && vid.readyState >= 2) {
              videoGateWaitRef.current = { id: null, sec: 0 };
              const vpState = videoProgressRef.current;
              if (vpState.id !== vidId) {
                videoProgressRef.current = {
                  id: vidId,
                  lastTime: vid.currentTime,
                  stalledSec: 0,
                };
              } else if (Math.abs(vid.currentTime - vpState.lastTime) > 0.005) {
                vpState.lastTime = vid.currentTime;
                vpState.stalledSec = 0;
              } else {
                vpState.stalledSec += dt;
              }

              if (videoProgressRef.current.stalledSec >= 2.2) {
                // Video decoder stalled (even with readyState >= 2) -> advance timeline smoothly
                replayTimeRef.current += dt * speedRef.current;
              } else {
                const targetT = curSeg.startSec + vid.currentTime;
                replayTimeRef.current = Math.min(
                  curSeg.endSec - 0.01,
                  Math.max(replayTimeRef.current, targetT)
                );
              }
            } else if (vid.readyState < 2) {
              if (videoGateWaitRef.current.id !== vidId) {
                videoGateWaitRef.current = { id: vidId, sec: 0 };
              }
              videoGateWaitRef.current.sec += dt;
              if (videoGateWaitRef.current.sec < 4.0) {
                // Hold cleanly while initial video frame decodes so it fades in from frame 0
                replayTimeRef.current = Math.max(replayTimeRef.current, curSeg.startSec + 0.001);
              } else {
                // Bounded fallback so an unreadable/stalled video never freezes Replay
                replayTimeRef.current += dt * speedRef.current;
              }
            } else {
              replayTimeRef.current += dt * speedRef.current * 0.25;
            }
          }
        } else {
          videoGateWaitRef.current = { id: null, sec: 0 };
          videoProgressRef.current = { id: null, lastTime: -1, stalledSec: 0 };
          replayTimeRef.current += dt * speedRef.current;
        }

        if (replayTimeRef.current >= plan.totalDurationSec) {
          replayTimeRef.current = plan.totalDurationSec;
          isPlayingRef.current = false;
          finished = true;
          const endFrame = evaluateReplayFrame(plan, replayTimeRef.current);
          lastStructKeyRef.current = getStructuralFrameKey(endFrame);
          syncMapToFrame(endFrame, dt, true, now);
          syncDomToFrame(endFrame, now, true);
          setFrame(endFrame);
          setIsPlaying(false);
          return;
        }

        const nextFrame = evaluateReplayFrame(plan, replayTimeRef.current);
        syncMapToFrame(nextFrame, dt, false, now);
        syncDomToFrame(nextFrame, now, false);

        const nextStructKey = getStructuralFrameKey(nextFrame);
        if (nextStructKey !== lastStructKeyRef.current) {
          lastStructKeyRef.current = nextStructKey;
          setFrame(nextFrame);
        }
      } catch {
        // Never allow a transient MapLibre or media error to permanently kill the rAF playback loop
        replayTimeRef.current = Math.min(
          plan.totalDurationSec,
          replayTimeRef.current + dt * speedRef.current
        );
      } finally {
        if (!finished && isPlayingRef.current) {
          rafId = window.requestAnimationFrame(tick);
        }
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [
    isPlaying,
    plan,
    syncMapToFrame,
    syncDomToFrame,
    getStructuralFrameKey,
    tryPlayVideo,
    enqueuePhotoDecode,
  ]);

  const seekTo = useCallback(
    (targetTimeSec: number, autoPlay?: boolean) => {
      const clamped = Math.max(0, Math.min(plan.totalDurationSec, targetTimeSec));
      const now = performance.now();
      replayTimeRef.current = clamped;
      photoGateWaitRef.current = { id: null, sec: 0 };
      videoGateWaitRef.current = { id: null, sec: 0 };
      videoProgressRef.current = { id: null, lastTime: -1, stalledSec: 0 };
      playPendingRef.current = false;
      const next = evaluateReplayFrame(plan, clamped);
      lastStructKeyRef.current = getStructuralFrameKey(next);
      prewarmAroundCluster(next.activeClusterIndex);
      syncMapToFrame(next, 0.016, true, now);
      syncDomToFrame(next, now, true);
      setFrame(next);

      if (videoRef.current && next.media.activeStop?.viewpoint.source === 'video') {
        try {
          videoRef.current.currentTime = Math.max(0, next.media.stopElapsedSec);
        } catch {
          // ignore before metadata
        }
      }
      if (autoPlay !== undefined) {
        isPlayingRef.current = autoPlay;
        setIsPlaying(autoPlay);
      } else if (clamped >= plan.totalDurationSec - 0.02) {
        isPlayingRef.current = false;
        setIsPlaying(false);
      }
      bumpControls();
    },
    [plan, syncMapToFrame, syncDomToFrame, getStructuralFrameKey, bumpControls, prewarmAroundCluster]
  );

  const handleTogglePlay = useCallback(() => {
    if (replayTimeRef.current >= plan.totalDurationSec - 0.05) {
      seekTo(0, true);
      return;
    }
    setIsPlaying((p) => !p);
    bumpControls();
  }, [plan.totalDurationSec, seekTo, bumpControls]);

  const handleJumpPrevStop = useCallback(() => {
    const cur = replayTimeRef.current;
    const zoomIns = plan.segments.filter((s) => s.kind === 'zoom-in');
    let target = 0;
    for (let i = zoomIns.length - 1; i >= 0; i--) {
      if (zoomIns[i].startSec < cur - 1.2) {
        target = zoomIns[i].startSec;
        break;
      }
    }
    seekTo(target);
  }, [plan.segments, seekTo]);

  const handleJumpNextStop = useCallback(() => {
    const cur = replayTimeRef.current;
    const zoomIns = plan.segments.filter((s) => s.kind === 'zoom-in');
    const next = zoomIns.find((s) => s.startSec > cur + 0.35);
    if (next) {
      seekTo(next.startSec);
    } else {
      const finale = plan.segments[plan.segments.length - 1];
      seekTo(finale ? finale.startSec : plan.totalDurationSec);
    }
  }, [plan.segments, plan.totalDurationSec, seekTo]);

  const handleStageTap = useCallback(() => {
    if (frame.finaleOpacity > 0.5) return;
    setControlsVisible((v) => {
      const next = !v;
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
      if (next && isPlayingRef.current) {
        hideTimerRef.current = window.setTimeout(() => {
          if (isPlayingRef.current) setControlsVisible(false);
        }, 3200);
      }
      return next;
    });
  }, [frame.finaleOpacity]);

  const renderStopMediaNode = (
    stop: ReplayStopItem,
    isPrimary: boolean,
    scale: number,
    opacity: number
  ) => {
    const vp = stop.viewpoint;
    const slotStyle: React.CSSProperties = {
      opacity,
      transform: Math.abs(scale - 1) > 0.0002 ? `scale3d(${scale.toFixed(4)}, ${scale.toFixed(4)}, 1)` : 'none',
    };

    if (vp.source === 'photo' && vp.imageUrl) {
      const hasPredecoded = Boolean(decodedPhotoMap[vp.id]);
      const predecodedSrc = decodedPhotoMap[vp.id] ?? vp.imageUrl;
      return (
        <div
          key={vp.id}
          ref={isPrimary ? primaryMediaSlotRef : undefined}
          data-stop-id={vp.id}
          className="replay-media-slot"
          style={slotStyle}
        >
          <img
            src={predecodedSrc}
            alt={vp.name}
            decoding={hasPredecoded ? 'sync' : 'async'}
            className="replay-media-el"
          />
        </div>
      );
    }
    if (vp.source === 'video' && vp.videoUrl) {
      return (
        <div
          key={vp.id}
          ref={isPrimary ? primaryMediaSlotRef : undefined}
          data-stop-id={vp.id}
          className="replay-media-slot"
          style={{ opacity }}
        >
          <ReplayVideoEl
            src={vp.videoUrl}
            isPrimary={isPrimary}
            isMuted={isMuted}
            videoRef={videoRef}
            onCanPlay={(vid) => {
              if (isPrimary && frame.phase === 'media' && isPlayingRef.current) {
                tryPlayVideo(vid);
              }
            }}
          />
        </div>
      );
    }
    return (
      <div
        key={vp.id}
        ref={isPrimary ? primaryMediaSlotRef : undefined}
        data-stop-id={vp.id}
        className="replay-media-slot"
        style={{ opacity }}
      >
        <div className="replay-media-demo-wrap">
          <DemoReplayFrame
            stop={stop}
            demField={demField}
            elapsedSec={isPrimary ? frame.media.stopElapsedSec : stop.mediaDurationSec}
            durationSec={stop.mediaDurationSec}
          />
        </div>
      </div>
    );
  };

  const displayedLayerOpacity = frame.media.activeStop ? frame.media.opacity : 0;

  const clockLabel = formatClockTime(frame.hud.clockTimeMs);
  const showControls = controlsVisible || !isPlaying;

  return (
    <div
      className="replay-stage"
      id="hike-replay-stage"
      role="dialog"
      aria-modal="true"
      aria-label="Cinematic Hike Replay"
      onClick={handleStageTap}
    >
      {/* Fullscreen locked 3D Satellite MapLibre canvas */}
      <div ref={mapHostRef} className="replay-map-canvas" />

      {/* Pure full-bleed photo/video layer (pre-mounted at opacity 0 during zoom-in; 60fps direct DOM opacity/scale) */}
      {displayedPrimaryStop && (
        <div
          ref={mediaLayerRef}
          className="replay-media-layer"
          style={{ opacity: displayedLayerOpacity }}
        >
          {frame.media.prevStop &&
            renderStopMediaNode(frame.media.prevStop, false, 1.032, 1)}
          {renderStopMediaNode(
            displayedPrimaryStop,
            true,
            frame.media.activeStop ? frame.media.kenBurnsScale : 1,
            frame.media.prevStop ? frame.media.crossfadeAlpha : 1
          )}
        </div>
      )}

      {/* Floating Distance / Time / Altitude Meter (kept mounted; opacity/text animated directly at 0 React renders) */}
      <div
        ref={hudPillRef}
        className="replay-hud-pill"
        style={{
          opacity: frame.hud.opacity,
          visibility: frame.hud.opacity > 0.01 ? 'visible' : 'hidden',
        }}
        aria-live="off"
      >
        <span className="replay-hud-metric">
          <Route size={13} />
          <strong ref={hudDistRef}>{formatHudDistance(frame.hud.distM)}</strong>
        </span>
        <span className="replay-hud-sep">·</span>
        <span className="replay-hud-metric">
          <Clock size={13} />
          <strong>
            <span ref={hudTimeRef}>{formatHudDuration(frame.hud.elapsedSec)}</span>
            <span ref={hudClockRef} className="replay-hud-clock">
              {clockLabel ? ` (${clockLabel})` : ''}
            </span>
          </strong>
        </span>
        <span className="replay-hud-sep">·</span>
        <span className="replay-hud-metric">
          <Mountain size={13} />
          <strong ref={hudAltRef}>{Math.round(frame.hud.altM).toLocaleString()} m</strong>
        </span>
      </div>

      {/* Top-right Exit button (auto-hides with controls) */}
      <button
        type="button"
        id="btn-exit-replay"
        className={`replay-exit-btn ${showControls || frame.finaleOpacity > 0.4 ? 'visible' : ''}`}
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        title="Exit Replay (Esc)"
        aria-label="Exit Replay"
      >
        <X size={18} />
      </button>

      {/* Hike Summary Finale Card over full-trail 3D overview */}
      {frame.finaleOpacity > 0.02 && (
        <div
          ref={finaleWrapRef}
          className="replay-finale-wrap"
          style={{ opacity: frame.finaleOpacity }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="replay-finale-card">
            <div className="replay-finale-eyebrow">Hike Replay Complete</div>
            <div className="replay-finale-grid">
              <div className="replay-finale-stat">
                <span className="replay-finale-val">
                  {formatHudDistance(hikeRoute.stats.totalDistanceM)}
                </span>
                <span className="replay-finale-lbl">Distance Walked</span>
              </div>
              <div className="replay-finale-stat">
                <span className="replay-finale-val">
                  {hikeRoute.stats.totalVerticalM.toLocaleString()} m
                </span>
                <span className="replay-finale-lbl">
                  Total Vertical (↑ {hikeRoute.stats.ascentM} · ↓ {hikeRoute.stats.descentM} m)
                </span>
              </div>
              <div className="replay-finale-stat">
                <span className="replay-finale-val">
                  {formatHudDuration(plan.totalElapsedSec)}
                </span>
                <span className="replay-finale-lbl">Duration</span>
              </div>
              <div className="replay-finale-stat">
                <span className="replay-finale-val">
                  {hikeRoute.stats.stopMarkers.length}
                </span>
                <span className="replay-finale-lbl">
                  Stop{hikeRoute.stats.stopMarkers.length === 1 ? '' : 's'}
                </span>
              </div>
            </div>
            <div className="replay-finale-actions">
              <button
                type="button"
                className="replay-finale-btn primary"
                onClick={() => seekTo(0, true)}
              >
                <RotateCcw size={15} />
                Replay Again
              </button>
              <button
                type="button"
                className="replay-finale-btn"
                onClick={onClose}
              >
                Back to Map
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Auto-hiding slim bottom cinema control bar */}
      <div
        className={`replay-controls-bar ${
          frame.phase === 'finale' || frame.finaleOpacity > 0.02
            ? 'hidden-finale'
            : showControls
              ? 'visible'
              : ''
        }`}
        aria-hidden={frame.phase === 'finale' || frame.finaleOpacity > 0.02}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="replay-scrub-wrap">
          <input
            ref={scrubberInputRef}
            type="range"
            className="replay-scrubber"
            min={0}
            max={plan.totalDurationSec}
            step={0.05}
            defaultValue={0}
            aria-label="Replay timeline"
            onChange={(e) => seekTo(Number.parseFloat(e.target.value))}
          />
          <div className="replay-tick-track" aria-hidden="true">
            {plan.stopTimelineTicks.map((tick) => (
              <span
                key={tick.viewpointId}
                className="replay-stop-tick"
                style={{ left: `${(tick.fraction * 100).toFixed(2)}%` }}
                title={`Stop #${tick.stopNumber}`}
              />
            ))}
          </div>
        </div>

        <div className="replay-controls-row">
          <div className="replay-ctrl-group">
            <button
              type="button"
              className="replay-ctrl-btn"
              onClick={handleJumpPrevStop}
              title="Previous stop"
              aria-label="Previous stop"
            >
              <SkipBack size={16} />
            </button>
            <button
              type="button"
              id="btn-replay-play-pause"
              className="replay-ctrl-btn primary"
              onClick={handleTogglePlay}
              title={isPlaying ? 'Pause' : 'Play'}
              aria-label={isPlaying ? 'Pause replay' : 'Play replay'}
            >
              {isPlaying ? <Pause size={16} /> : <Play size={16} />}
            </button>
            <button
              type="button"
              className="replay-ctrl-btn"
              onClick={handleJumpNextStop}
              title="Next stop"
              aria-label="Next stop"
            >
              <SkipForward size={16} />
            </button>
          </div>

          <div className="replay-ctrl-group">
            <button
              type="button"
              className="replay-chip-btn"
              onClick={() => {
                setSpeedIdx((i) => (i + 1) % REPLAY_SPEEDS.length);
                bumpControls();
              }}
              title="Playback speed"
            >
              {REPLAY_SPEEDS[speedIdx]}×
            </button>
            <button
              type="button"
              className="replay-ctrl-btn"
              onClick={() => {
                setIsMuted((m) => !m);
                bumpControls();
              }}
              title={isMuted ? 'Unmute video audio' : 'Mute video audio'}
              aria-label={isMuted ? 'Unmute video audio' : 'Mute video audio'}
            >
              {isMuted ? <VolumeX size={16} /> : <Volume2 size={16} />}
            </button>
            <button
              type="button"
              className="replay-chip-btn"
              onClick={() => {
                setBasemap((b) => (b === 'satellite' ? 'topo' : 'satellite'));
                bumpControls();
              }}
              title="Toggle Satellite / Topo map"
            >
              <Layers size={13} />
              <span>{basemap === 'satellite' ? 'Sat' : 'Topo'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
