import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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

/**
 * Downscales a full-resolution camera JPEG (e.g. 14MB 50MP Pixel photo) to fit inside
 * a single <=1920px GPU texture, exports a lightweight Blob URL, and runs img.decode()
 * ahead of playback. This eliminates progressive scanline loading, snapping, and
 * Android Chrome GPU texture-tile black seam lines during smooth opacity/Ken Burns fades.
 */
async function predecodePhotoAsset(
  sourceUrl: string,
  maxLongEdge: number
): Promise<{ url: string; objectUrl: boolean; warmImg: HTMLImageElement }> {
  const rawImg = new Image();
  rawImg.decoding = 'async';
  rawImg.src = sourceUrl;
  try {
    await rawImg.decode();
  } catch {
    await new Promise<void>((resolve, reject) => {
      rawImg.onload = () => resolve();
      rawImg.onerror = () => reject(new Error('Image load failed'));
    });
  }

  const nw = rawImg.naturalWidth || 1920;
  const nh = rawImg.naturalHeight || 1080;
  const longEdge = Math.max(nw, nh);

  // If already small enough for a single GPU texture, reuse directly while keeping warmImg decoded
  if (longEdge <= maxLongEdge) {
    return { url: sourceUrl, objectUrl: false, warmImg: rawImg };
  }

  const scale = maxLongEdge / longEdge;
  const tw = Math.max(2, Math.round(nw * scale));
  const th = Math.max(2, Math.round(nh * scale));

  const canvas = document.createElement('canvas');
  canvas.width = tw;
  canvas.height = th;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    return { url: sourceUrl, objectUrl: false, warmImg: rawImg };
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(rawImg, 0, 0, tw, th);

  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.92)
  );
  canvas.width = 0;
  canvas.height = 0;

  if (!blob) {
    return { url: sourceUrl, objectUrl: false, warmImg: rawImg };
  }
  // Release the huge 12-50MP decoded bitmap immediately now that we have the <=1920px JPEG blob
  rawImg.src = '';

  const blobUrl = URL.createObjectURL(blob);
  const warmImg = new Image();
  warmImg.decoding = 'sync';
  warmImg.src = blobUrl;
  try {
    await warmImg.decode();
  } catch {
    // ignore; image is already local blob
  }
  return { url: blobUrl, objectUrl: true, warmImg };
}

function buildConeGeoJson(
  lat: number,
  lon: number,
  yawDeg: number,
  hfovDeg: number,
  pulse: number
) {
  const radiusM = 160 + pulse * 360;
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
  const lastTraveledKeyRef = useRef<string>('');
  const lastConeKeyRef = useRef<string>('');
  const lastIconScaleRef = useRef<number>(-1);
  const decodedPhotoRef = useRef<Record<string, string>>({});
  const warmImagesRef = useRef<Map<string, HTMLImageElement>>(new Map());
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

  // Pre-decode & single-texture downscale all photos in chronological order ahead of camera arrival!
  useEffect(() => {
    let cancelled = false;
    const createdBlobUrls: string[] = [];
    const warmMap = warmImagesRef.current;

    const photoStops: ReplayStopItem[] = [];
    for (const c of plan.clusters) {
      for (const s of c.stops) {
        if (s.viewpoint.source === 'photo' && s.viewpoint.imageUrl) {
          photoStops.push(s);
        }
      }
    }

    if (photoStops.length === 0) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const maxLongEdge = Math.min(
      1920,
      Math.max(1080, Math.round(Math.max(window.innerWidth, window.innerHeight) * dpr))
    );

    (async () => {
      for (const stop of photoStops) {
        if (cancelled) break;
        const srcUrl = stop.viewpoint.imageUrl!;
        try {
          const asset = await predecodePhotoAsset(srcUrl, maxLongEdge);
          if (cancelled) {
            if (asset.objectUrl) URL.revokeObjectURL(asset.url);
            break;
          }
          if (asset.objectUrl) createdBlobUrls.push(asset.url);
          warmMap.set(stop.viewpoint.id, asset.warmImg);
          decodedPhotoRef.current = {
            ...decodedPhotoRef.current,
            [stop.viewpoint.id]: asset.url,
          };
          setDecodedPhotoMap(decodedPhotoRef.current);
        } catch {
          // Fallback to original URL if canvas/blob fails
          decodedPhotoRef.current = {
            ...decodedPhotoRef.current,
            [stop.viewpoint.id]: srcUrl,
          };
          setDecodedPhotoMap(decodedPhotoRef.current);
        }
      }
    })();

    return () => {
      cancelled = true;
      for (const u of createdBlobUrls) URL.revokeObjectURL(u);
      warmMap.clear();
      decodedPhotoRef.current = {};
    };
  }, [plan]);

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
            properties: { distM: c.distM },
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

      map.addLayer({
        id: 'replay-ghost-line',
        type: 'line',
        source: 'replay-ghost',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': 'rgba(255, 255, 255, 0.34)',
          'line-width': 2.6,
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
          'line-width': 12,
          'line-blur': 6,
          'line-opacity': 0.56,
        },
      });

      map.addLayer({
        id: 'replay-traveled-casing',
        type: 'line',
        source: 'replay-traveled',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#18100a',
          'line-width': 6.5,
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
          'line-width': 4,
          'line-opacity': 0.98,
        },
      });

      map.addLayer({
        id: 'replay-stop-dots',
        type: 'circle',
        source: 'replay-stops',
        paint: {
          'circle-radius': 4.2,
          'circle-color': '#fff4e6',
          'circle-stroke-color': '#ea580c',
          'circle-stroke-width': 2,
          'circle-opacity': 0.85,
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
          'line-width': 2.2,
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
          'line-width': 2.4,
          'line-opacity': 0,
        },
      });

      map.addLayer({
        id: 'replay-beacon-halo',
        type: 'circle',
        source: 'replay-beacon',
        paint: {
          'circle-radius': 13,
          'circle-color': '#f97316',
          'circle-blur': 0.7,
          'circle-opacity': 0.62,
        },
      });

      map.addLayer({
        id: 'replay-beacon-core',
        type: 'circle',
        source: 'replay-beacon',
        paint: {
          'circle-radius': 6.2,
          'circle-color': '#ffffff',
          'circle-stroke-color': '#ea580c',
          'circle-stroke-width': 3,
          'circle-opacity': 1,
        },
      });

      setMapReady(true);
    };

    map.on('style.load', setupReplayLayers);
    map.on('load', setupReplayLayers);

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

  // Apply physical 3D virtual eye camera pose & dynamic trail/FOV layers to MapLibre v6
  const syncMapToFrame = useCallback(
    (f: ReplayFrameState, dt = 0.016, snapCamera = false) => {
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

      if (!mediaFullyOpaque || snapCamera || lastAppliedBgKeyRef.current !== bgKey) {
        lastAppliedBgKeyRef.current = bgKey;
        try {
          if (Math.abs(cam.vfovDeg - lastVfovRef.current) > 0.15) {
            map.setVerticalFieldOfView(cam.vfovDeg);
            lastVfovRef.current = cam.vfovDeg;
          }

          const queriedGround = mapReady ? map.queryTerrainElevation([cam.eyeLon, cam.eyeLat]) : null;
          const groundSurfaceM =
            queriedGround !== null && Number.isFinite(queriedGround)
              ? queriedGround
              : cam.groundAltM * terrainExaggeration;

          // First-person stop lock sits right at hiker eye height (~5m above rendered DEM surface)
          // while aerial chase/overview keeps >= 55m clearance above ridges under the camera.
          const firstPersonAltM = groundSurfaceM + 5.0;
          const aerialAltM = Math.max(groundSurfaceM + 55, cam.eyeAltM * terrainExaggeration);
          const safeEyeAltM = lerp(aerialAltM, firstPersonAltM, cam.firstPersonWeight);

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

      // Scale down draped stop dots, hiker beacon, and trail lines smoothly as the virtual camera
      // dives toward eye level so 2D terrain-draped circles never magnify into blurry screen blobs!
      const rawScale = Math.max(0, 1 - Math.min(1, cam.firstPersonWeight * 1.55));
      const iconScale = Number((rawScale * rawScale).toFixed(2));
      const trailFade = Number(Math.max(0, 1 - Math.min(1, cam.firstPersonWeight * 1.25)).toFixed(2));

      if (snapCamera || lastIconScaleRef.current !== iconScale) {
        lastIconScaleRef.current = iconScale;
        if (map.getLayer('replay-stop-dots')) {
          map.setPaintProperty('replay-stop-dots', 'circle-radius', 4.2 * iconScale);
          map.setPaintProperty('replay-stop-dots', 'circle-stroke-width', 2 * iconScale);
          map.setPaintProperty('replay-stop-dots', 'circle-opacity', 0.85 * iconScale);
          map.setPaintProperty('replay-stop-dots', 'circle-stroke-opacity', 0.85 * iconScale);
        }
        if (map.getLayer('replay-beacon-halo')) {
          map.setPaintProperty('replay-beacon-halo', 'circle-radius', 13 * iconScale);
          map.setPaintProperty('replay-beacon-halo', 'circle-opacity', 0.62 * iconScale);
        }
        if (map.getLayer('replay-beacon-core')) {
          map.setPaintProperty('replay-beacon-core', 'circle-radius', 6.2 * iconScale);
          map.setPaintProperty('replay-beacon-core', 'circle-stroke-width', 3 * iconScale);
          map.setPaintProperty('replay-beacon-core', 'circle-opacity', iconScale);
          map.setPaintProperty('replay-beacon-core', 'circle-stroke-opacity', iconScale);
        }
        if (map.getLayer('replay-traveled-glow')) {
          map.setPaintProperty('replay-traveled-glow', 'line-opacity', 0.56 * trailFade);
        }
        if (map.getLayer('replay-traveled-casing')) {
          map.setPaintProperty('replay-traveled-casing', 'line-opacity', 0.72 * trailFade);
        }
        if (map.getLayer('replay-traveled-core')) {
          map.setPaintProperty('replay-traveled-core', 'line-opacity', 0.98 * trailFade);
        }
        if (map.getLayer('replay-ghost-line')) {
          map.setPaintProperty('replay-ghost-line', 'line-opacity', trailFade);
        }
      }

      // Progressive traveled trail GeoJSON (skip redundant worker serialization when stationary)
      const traveledKey = `${Math.round(f.traveledDistM)}:${f.beacon.visible ? 1 : 0}:${f.beacon.lat.toFixed(5)},${f.beacon.lon.toFixed(5)}`;
      if (snapCamera || lastTraveledKeyRef.current !== traveledKey) {
        lastTraveledKeyRef.current = traveledKey;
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

        const beaconSrc = map.getSource('replay-beacon') as maplibregl.GeoJSONSource | undefined;
        if (beaconSrc) {
          beaconSrc.setData({
            type: 'FeatureCollection',
            features: f.beacon.visible
              ? [
                  {
                    type: 'Feature',
                    properties: {},
                    geometry: { type: 'Point', coordinates: [f.beacon.lon, f.beacon.lat] },
                  },
                ]
              : [],
          });
        }
      }

      // Directional FOV orientation cone
      const coneKey =
        f.fovCone.visible && f.fovCone.opacity > 0.01
          ? `1:${f.fovCone.lat.toFixed(5)},${f.fovCone.lon.toFixed(5)},${f.fovCone.yawDeg.toFixed(1)},${f.fovCone.opacity.toFixed(2)},${f.fovCone.pulse.toFixed(2)}`
          : '0';
      if (snapCamera || lastConeKeyRef.current !== coneKey) {
        lastConeKeyRef.current = coneKey;
        const coneSrc = map.getSource('replay-fov-cone') as maplibregl.GeoJSONSource | undefined;
        const raySrc = map.getSource('replay-fov-ray') as maplibregl.GeoJSONSource | undefined;
        if (coneSrc && raySrc) {
          if (f.fovCone.visible && f.fovCone.opacity > 0.01) {
            const built = buildConeGeoJson(
              f.fovCone.lat,
              f.fovCone.lon,
              f.fovCone.yawDeg,
              f.fovCone.hfovDeg,
              f.fovCone.pulse
            );
            coneSrc.setData(built.cone);
            raySrc.setData(built.ray);
            map.setPaintProperty('replay-fov-fill', 'fill-opacity', 0.34 * f.fovCone.opacity);
            map.setPaintProperty('replay-fov-outline', 'line-opacity', 0.92 * f.fovCone.opacity);
            map.setPaintProperty('replay-fov-ray-line', 'line-opacity', 0.85 * f.fovCone.opacity);
          } else {
            coneSrc.setData({ type: 'FeatureCollection', features: [] });
            raySrc.setData({ type: 'FeatureCollection', features: [] });
            map.setPaintProperty('replay-fov-fill', 'fill-opacity', 0);
            map.setPaintProperty('replay-fov-outline', 'line-opacity', 0);
            map.setPaintProperty('replay-fov-ray-line', 'line-opacity', 0);
          }
        }
      }
    },
    [mapReady, plan.samples, terrainExaggeration]
  );

  // Sync static frame whenever mapReady flips true so paused/scrubbed views paint immediately
  useEffect(() => {
    if (!mapReady) return;
    syncMapToFrame(evaluateReplayFrame(plan, replayTimeRef.current), 0.016, true);
  }, [mapReady, plan, syncMapToFrame]);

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

  // Main 60fps deterministic choreography loop — stops completely when paused or at finale
  useEffect(() => {
    if (!isPlaying) return;

    let rafId = 0;
    let lastTs = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(0.08, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;

      if (!isPlayingRef.current) return;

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

      // Zero-snap photo gate: if about to begin fading in a photo that is still decoding,
      // hold cleanly on the aligned 3D viewpoint for a fraction of a second until decoded!
      const nextTimeCandidate = replayTimeRef.current + dt * speedRef.current;
      const nextEvalPreview = evaluateReplayFrame(plan, nextTimeCandidate);
      const upcomingPhoto =
        nextEvalPreview.phase === 'media' &&
        nextEvalPreview.media.activeStop?.viewpoint.source === 'photo'
          ? nextEvalPreview.media.activeStop
          : null;
      const photoStillDecoding =
        upcomingPhoto !== null && !decodedPhotoRef.current[upcomingPhoto.viewpoint.id];

      if (photoStillDecoding) {
        const holdFrame = evaluateReplayFrame(plan, replayTimeRef.current);
        syncMapToFrame(holdFrame, dt, false);
        rafId = window.requestAnimationFrame(tick);
        return;
      }

      if (isRealVideoMedia && vid && curSeg) {
        if (vid.ended || vid.error) {
          replayTimeRef.current = curSeg.endSec + 0.001;
        } else {
          // Self-healing play kick in case video mounted or finished buffering after segment start
          if (vid.paused && !playPendingRef.current) {
            tryPlayVideo(vid);
          }
          if (!vid.paused && vid.readyState >= 2) {
            const targetT = curSeg.startSec + vid.currentTime;
            replayTimeRef.current = Math.min(
              curSeg.endSec - 0.01,
              Math.max(replayTimeRef.current, targetT)
            );
          } else if (vid.readyState < 2) {
            // Hold cleanly while initial video frame decodes so it fades in from frame 0
            replayTimeRef.current = Math.max(replayTimeRef.current, curSeg.startSec + 0.001);
          } else {
            replayTimeRef.current += dt * speedRef.current * 0.25;
          }
        }
      } else {
        replayTimeRef.current += dt * speedRef.current;
      }

      if (replayTimeRef.current >= plan.totalDurationSec) {
        replayTimeRef.current = plan.totalDurationSec;
        isPlayingRef.current = false;
        const endFrame = evaluateReplayFrame(plan, replayTimeRef.current);
        syncMapToFrame(endFrame, dt, true);
        setFrame(endFrame);
        setIsPlaying(false);
        return;
      }

      const nextFrame = evaluateReplayFrame(plan, replayTimeRef.current);
      syncMapToFrame(nextFrame, dt, false);
      setFrame(nextFrame);

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlaying, plan, syncMapToFrame, tryPlayVideo]);

  const seekTo = useCallback(
    (targetTimeSec: number, autoPlay?: boolean) => {
      const clamped = Math.max(0, Math.min(plan.totalDurationSec, targetTimeSec));
      replayTimeRef.current = clamped;
      const next = evaluateReplayFrame(plan, clamped);
      syncMapToFrame(next, 0.016, true);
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
    [plan, syncMapToFrame, bumpControls]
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
    if (vp.source === 'photo' && vp.imageUrl) {
      const predecodedSrc = decodedPhotoMap[vp.id] ?? vp.imageUrl;
      return (
        <img
          key={vp.id}
          src={predecodedSrc}
          alt={vp.name}
          decoding="sync"
          className="replay-media-el"
          style={{
            opacity,
            transform: `scale(${scale.toFixed(4)})`,
          }}
        />
      );
    }
    if (vp.source === 'video' && vp.videoUrl) {
      return (
        <video
          key={vp.id}
          ref={isPrimary ? videoRef : undefined}
          src={vp.videoUrl}
          className="replay-media-el"
          style={{ opacity }}
          playsInline
          preload="auto"
          muted={!isPrimary || isMuted}
          onCanPlay={(e) => {
            if (isPrimary && frame.phase === 'media' && isPlayingRef.current) {
              tryPlayVideo(e.currentTarget);
            }
          }}
        />
      );
    }
    return (
      <div
        key={vp.id}
        className="replay-media-demo-wrap"
        style={{ opacity }}
      >
        <DemoReplayFrame
          stop={stop}
          demField={demField}
          elapsedSec={isPrimary ? frame.media.stopElapsedSec : stop.mediaDurationSec}
          durationSec={stop.mediaDurationSec}
        />
      </div>
    );
  };

  // Pre-mount upcoming video at opacity 0 during zoom-in so frame 0 buffers before fade-in begins
  const prewarmVideoStop =
    frame.phase === 'zoom-in' &&
    plan.clusters[frame.activeClusterIndex]?.entryStop.viewpoint.source === 'video'
      ? plan.clusters[frame.activeClusterIndex].entryStop
      : null;

  const displayedPrimaryStop = frame.media.activeStop ?? prewarmVideoStop;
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

      {/* Pure full-bleed photo/video layer (mounts immediately without opacity gate & pre-buffers zoom-in videos) */}
      {displayedPrimaryStop && (
        <div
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

      {/* Floating Distance / Time / Altitude Meter (fades completely to 0 during photos/videos) */}
      {frame.hud.opacity > 0.01 && (
        <div
          className="replay-hud-pill"
          style={{ opacity: frame.hud.opacity }}
          aria-live="off"
        >
          <span className="replay-hud-metric">
            <Route size={13} />
            <strong>{formatHudDistance(frame.hud.distM)}</strong>
          </span>
          <span className="replay-hud-sep">·</span>
          <span className="replay-hud-metric">
            <Clock size={13} />
            <strong>
              {formatHudDuration(frame.hud.elapsedSec)}
              {clockLabel ? <span className="replay-hud-clock"> ({clockLabel})</span> : null}
            </strong>
          </span>
          <span className="replay-hud-sep">·</span>
          <span className="replay-hud-metric">
            <Mountain size={13} />
            <strong>{Math.round(frame.hud.altM).toLocaleString()} m</strong>
          </span>
        </div>
      )}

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
            type="range"
            className="replay-scrubber"
            min={0}
            max={plan.totalDurationSec}
            step={0.05}
            value={frame.timeSec}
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
