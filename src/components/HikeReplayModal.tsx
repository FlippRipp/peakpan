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
  offsetLatLon,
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

  const replayTimeRef = useRef<number>(0);
  const isPlayingRef = useRef<boolean>(true);
  const speedRef = useRef<number>(1);
  const lastAppliedBgKeyRef = useRef<string>('');
  const lastTraveledKeyRef = useRef<string>('');
  const lastConeKeyRef = useRef<string>('');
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

  // Initialize locked fullscreen MapLibre 3D stage
  useEffect(() => {
    const host = mapHostRef.current;
    if (!host) return;

    const initialCam = plan.overviewCamera;
    const map = new maplibregl.Map({
      container: host,
      style: createReplayMapStyle(terrainExaggeration),
      center: [initialCam.lon, initialCam.lat],
      zoom: initialCam.zoom,
      pitch: initialCam.pitch,
      bearing: initialCam.bearing,
      maxPitch: 85,
      interactive: false, // Locked so taps toggle cinema controls instead of panning away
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

      // Subtle upcoming ghost route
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

      // Luminous glowing traveled trail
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

      // Subtle stop dots along the trail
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

      // Radiant directional FOV cone lit up on stop arrival & video exit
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

      // Glowing moving hiker beacon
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

  // Apply evaluated ReplayFrameState to MapLibre camera & dynamic layers
  const syncMapToFrame = useCallback(
    (f: ReplayFrameState, forceCamera = false) => {
      const map = mapRef.current;
      if (!map) return;

      const mediaFullyOpaque = f.phase === 'media' && f.media.opacity >= 0.995;
      const bgKey = `${f.camera.lat.toFixed(5)},${f.camera.lon.toFixed(5)},${f.camera.bearing.toFixed(1)},${f.fovCone.isExitCone ? '1' : '0'}`;

      if (!mediaFullyOpaque || forceCamera || lastAppliedBgKeyRef.current !== bgKey) {
        map.jumpTo({
          center: [f.camera.lon, f.camera.lat],
          zoom: f.camera.zoom,
          pitch: f.camera.pitch,
          bearing: f.camera.bearing,
        });
        lastAppliedBgKeyRef.current = bgKey;
      }

      if (!mapReady) return;

      // Progressive traveled trail GeoJSON (skip redundant worker serialization when stationary)
      const traveledKey = `${Math.round(f.traveledDistM)}:${f.beacon.visible ? 1 : 0}:${f.beacon.lat.toFixed(5)},${f.beacon.lon.toFixed(5)}`;
      if (forceCamera || lastTraveledKeyRef.current !== traveledKey) {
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

      // Directional FOV orientation cone (skip redundant updates when hidden or unchanged)
      const coneKey =
        f.fovCone.visible && f.fovCone.opacity > 0.01
          ? `1:${f.fovCone.lat.toFixed(5)},${f.fovCone.lon.toFixed(5)},${f.fovCone.yawDeg.toFixed(1)},${f.fovCone.opacity.toFixed(2)},${f.fovCone.pulse.toFixed(2)}`
          : '0';
      if (forceCamera || lastConeKeyRef.current !== coneKey) {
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
    [mapReady, plan.samples]
  );

  // Sync static frame whenever mapReady flips true so paused/scrubbed views paint immediately
  useEffect(() => {
    if (!mapReady) return;
    syncMapToFrame(evaluateReplayFrame(plan, replayTimeRef.current), true);
  }, [mapReady, plan, syncMapToFrame]);

  // Manage real <video> element playback synchronization
  const activeVideoStop =
    frame.media.activeStop?.viewpoint.source === 'video' ? frame.media.activeStop : null;
  const activeVideoId = activeVideoStop?.viewpoint.id ?? null;

  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !activeVideoStop) return;

    vid.muted = isMuted;
    vid.playbackRate = speedRef.current;

    if (frame.phase === 'media' && isPlaying) {
      // Ensure starting frame is aligned when entering a new video segment
      if (Math.abs(vid.currentTime - frame.media.stopElapsedSec) > 0.45 && !vid.ended) {
        try {
          vid.currentTime = Math.max(0, frame.media.stopElapsedSec);
        } catch {
          // ignore if metadata still loading
        }
      }
      if (vid.paused && !vid.ended) {
        vid.play().catch(() => {
          // Fallback to muted playback if browser autoplay policy blocks unmuted playback
          vid.muted = true;
          setIsMuted(true);
          vid.play().catch(() => {});
        });
      }
    } else if (!isPlaying && !vid.paused) {
      vid.pause();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeVideoId, frame.phase, isPlaying, isMuted]);

  // Main 60fps deterministic choreography loop — stops completely when paused or at finale
  useEffect(() => {
    if (!isPlaying) return;

    let rafId = 0;
    let lastTs = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(0.1, Math.max(0, (now - lastTs) / 1000));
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

      if (isRealVideoMedia && vid && curSeg) {
        if (vid.ended) {
          // Video finished cleanly -> jump seamlessly into zoom-out from endYawDeg!
          replayTimeRef.current = curSeg.endSec + 0.001;
        } else if (!vid.paused && vid.readyState >= 2) {
          const targetT = curSeg.startSec + vid.currentTime;
          replayTimeRef.current = Math.min(curSeg.endSec - 0.01, Math.max(replayTimeRef.current, targetT));
        } else {
          // Gentle fallback advance if codec is still buffering
          replayTimeRef.current += dt * speedRef.current * 0.25;
        }
      } else {
        replayTimeRef.current += dt * speedRef.current;
      }

      if (replayTimeRef.current >= plan.totalDurationSec) {
        replayTimeRef.current = plan.totalDurationSec;
        isPlayingRef.current = false;
        const endFrame = evaluateReplayFrame(plan, replayTimeRef.current);
        syncMapToFrame(endFrame, true);
        setFrame(endFrame);
        setIsPlaying(false);
        return;
      }

      const nextFrame = evaluateReplayFrame(plan, replayTimeRef.current);
      syncMapToFrame(nextFrame);
      setFrame(nextFrame);

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlaying, plan, syncMapToFrame]);

  const seekTo = useCallback(
    (targetTimeSec: number, autoPlay?: boolean) => {
      const clamped = Math.max(0, Math.min(plan.totalDurationSec, targetTimeSec));
      replayTimeRef.current = clamped;
      const next = evaluateReplayFrame(plan, clamped);
      syncMapToFrame(next, true);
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
    // Jump to zoom-in before the previous stop cluster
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
      return (
        <img
          key={vp.id}
          src={vp.imageUrl}
          alt={vp.name}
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

      {/* Pure full-bleed photo/video layer (zero HUD overlays while visible) */}
      {frame.media.activeStop && frame.media.opacity > 0.005 && (
        <div
          className="replay-media-layer"
          style={{ opacity: frame.media.opacity }}
        >
          {frame.media.prevStop &&
            renderStopMediaNode(frame.media.prevStop, false, 1.035, 1)}
          {renderStopMediaNode(
            frame.media.activeStop,
            true,
            frame.media.kenBurnsScale,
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

      {/* Auto-hiding slim bottom cinema control bar (kept mounted with instant hidden-finale so scrubbing to max never breaks pointer release) */}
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
