import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookmarkCheck,
  Columns2,
  Compass,
  Eye,
  Film,
  Home,
  Layers,
  Map as MapIcon,
  MapPin,
  Mountain,
  Move,
  Pause,
  Play,
  Route,
  Save,
  Sliders,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import type {
  ElevationSample,
  HorizonProfile,
  MapLayerStyle,
  Peak,
  ProjectedPin,
  SkylineMatchResult,
  TrailGraph,
  VideoCalibration,
  Viewpoint,
  WorkspaceView,
} from './types';
import { GRAN_CANARIA_DEMO_VIEWPOINTS } from './demo/granCanariaDemo';
import {
  checkLineOfSight,
  computeHorizonProfile,
  createGranCanariaSyntheticDem,
  fetchNearbyPeaks,
  GRAN_CANARIA_PEAKS,
  loadElevationField,
  type ElevationField,
} from './engine/dem';
import {
  computeLookAngles,
  evaluateCameraPose,
  findBestTimeForAzimuth,
  normalizeAngle180,
  normalizeAngle360,
  projectDirectionToScreen,
  solveSinglePointCalibration,
} from './engine/geo';
import { extractMp4Metadata } from './engine/mp4Metadata';
import {
  computeHorizontalFovDeg,
  defaultVideoHfovDeg,
  extractPhotoExif,
  resolveCaptureTimestamp,
} from './engine/exifMetadata';
import {
  extractMp4MetadataFromUrl,
  extractPhotoExifFromUrl,
  fetchLocalMediaIndex,
  localMediaFileUrl,
  type LocalMediaIndex,
  type LocalMediaItem,
} from './engine/localMedia';
import { repairBrokenGpsStops, snapInferredStopsToTrails } from './engine/gpsSanitizer';
import {
  buildSavedHikeRecord,
  createSavedHikeId,
  deleteSavedHikeRecord,
  listSavedHikes,
  loadSavedHikeRecord,
  saveHikeRecord,
  suggestHikeName,
  type SavedHikeSummary,
} from './engine/savedHikes';
import { trackVideoPanMotion } from './engine/motionTracker';
import {
  assessSkylineForAutoAlign,
  extractSkylineWithWeights,
  isReliableSkylineMatch,
  matchMultiFrameVideoSkyline,
  matchSkylineToHorizon,
  type VideoSkylineSample,
} from './engine/skylineMatcher';
import {
  compareViewpointsChronologically,
  createGranCanariaDemoTrailGraph,
  fetchOsmTrailGraph,
  reconstructHikeRoute,
} from './engine/trailRouter';
import { CompassTape } from './components/CompassTape';
import {
  VideoPanViewport,
  type InteractionMode,
  type VideoPanViewportHandle,
} from './components/VideoPanViewport';
import { ControlDrawer, type DrawerTab } from './components/ControlDrawer';
import { HikeMap3D } from './components/HikeMap3D';
import { ElevationProfile } from './components/ElevationProfile';
import { OnboardingView, type ImportProgress } from './components/OnboardingView';
import { HikeReplayModal } from './components/HikeReplayModal';

const PLAYBACK_SPEEDS = [0.25, 0.5, 1, 1.5];
const RELIEF_LEVELS = [1.0, 1.25, 1.5];

function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${mins}:${rem.toString().padStart(2, '0')}`;
}

function probeVideoDimensions(url: string): Promise<{ duration: number; width: number; height: number }> {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    let settled = false;
    const done = (result: { duration: number; width: number; height: number }) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      v.onloadedmetadata = null;
      v.onerror = null;
      try {
        v.pause();
        v.removeAttribute('src');
        v.load();
      } catch {
        // ignore cleanup errors
      }
      resolve(result);
    };
    const timer = window.setTimeout(() => done({ duration: 12, width: 1920, height: 1080 }), 4500);
    v.preload = 'metadata';
    v.muted = true;
    v.onloadedmetadata = () =>
      done({
        duration: Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 12,
        width: v.videoWidth || 1920,
        height: v.videoHeight || 1080,
      });
    v.onerror = () => done({ duration: 12, width: 1920, height: 1080 });
    v.src = url;
  });
}

function probeImageDimensions(url: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const img = new Image();
    let settled = false;
    const done = (result: { width: number; height: number }) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      img.src = '';
      resolve(result);
    };
    const timer = window.setTimeout(() => done({ width: 4000, height: 3000 }), 4500);
    img.onload = () => done({ width: img.naturalWidth || 4000, height: img.naturalHeight || 3000 });
    img.onerror = () => done({ width: 4000, height: 3000 });
    img.src = url;
  });
}

/**
 * Decodes a photo directly at tiny `targetWidth` (~360px) using Skia's subsampled
 * `createImageBitmap(blob, { resizeWidth })` so 12-50MP Pixel JPEGs take <1MB instead of 50-200MB RAM.
 */
async function captureImageDataFromUrl(url: string, targetWidth = 360): Promise<ImageData | null> {
  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap | null = null;
    const off = document.createElement('canvas');
    try {
      const res = await fetch(url);
      if (res.ok) {
        const blob = await res.blob();
        bitmap = await createImageBitmap(blob, {
          resizeWidth: targetWidth,
          resizeQuality: 'low',
        });
        const w = Math.max(32, bitmap.width);
        const h = Math.max(32, bitmap.height);
        off.width = w;
        off.height = h;
        const ctx = off.getContext('2d', { willReadFrequently: true });
        if (ctx) {
          ctx.drawImage(bitmap, 0, 0, w, h);
          return ctx.getImageData(0, 0, w, h);
        }
      }
    } catch {
      // Fall back to standard Image path below
    } finally {
      bitmap?.close();
      off.width = 0;
      off.height = 0;
    }
  }

  return new Promise((resolve) => {
    const img = new Image();
    const off = document.createElement('canvas');
    const cleanup = () => {
      img.onload = null;
      img.onerror = null;
      img.src = '';
      off.width = 0;
      off.height = 0;
    };
    img.onload = () => {
      try {
        if (!img.naturalWidth || !img.naturalHeight) {
          resolve(null);
          return;
        }
        const w = Math.min(targetWidth, img.naturalWidth);
        const h = Math.max(96, Math.round((w * img.naturalHeight) / img.naturalWidth));
        off.width = w;
        off.height = h;
        const ctx = off.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        resolve(ctx.getImageData(0, 0, w, h));
      } finally {
        cleanup();
      }
    };
    img.onerror = () => {
      cleanup();
      resolve(null);
    };
    img.src = url;
  });
}

function anchorAndSortViewpoints(items: Viewpoint[]): Viewpoint[] {
  const sorted = [...items].sort(compareViewpointsChronologically);
  const placedIndices: number[] = [];
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i].gpsSource !== 'unplaced') placedIndices.push(i);
  }
  if (placedIndices.length === 0 || placedIndices.length === sorted.length) {
    return sorted;
  }

  return sorted.map((vp, idx) => {
    if (vp.gpsSource !== 'unplaced') return vp;
    // Anchor unplaced stop near the chronologically closest geotagged stop (instead of Roque Nublo default)
    let bestIdx = placedIndices[0];
    let bestDelta = Infinity;
    const t = vp.recordedAt ? Date.parse(vp.recordedAt) : NaN;
    for (const pIdx of placedIndices) {
      const tp = sorted[pIdx].recordedAt ? Date.parse(sorted[pIdx].recordedAt!) : NaN;
      const delta = Number.isFinite(t) && Number.isFinite(tp) ? Math.abs(t - tp) : Math.abs(pIdx - idx) * 1000;
      if (delta < bestDelta) {
        bestDelta = delta;
        bestIdx = pIdx;
      }
    }
    return {
      ...vp,
      location: { ...sorted[bestIdx].location },
    };
  });
}

export default function App() {
  const viewportRef = useRef<VideoPanViewportHandle | null>(null);

  // Start empty so users get a clean upload onboarding flow first (demo is 1 tap away)
  const [viewpoints, setViewpoints] = useState<Viewpoint[]>([]);
  const [activeId, setActiveId] = useState<string>('');
  const [peaks, setPeaks] = useState<Peak[]>(GRAN_CANARIA_PEAKS);
  const [importing, setImporting] = useState<boolean>(false);

  // Workspace view: 'split' on wide desktop, 'route' on mobile portrait
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>(() =>
    typeof window !== 'undefined' && window.innerWidth >= 980 ? 'split' : 'route'
  );
  const [mapStyle, setMapStyle] = useState<MapLayerStyle>('hybrid');
  const [is3D, setIs3D] = useState<boolean>(true);
  const [reliefIdx, setReliefIdx] = useState<number>(0); // default 1.0x realistic LiDAR relief
  const [snapToTrails, setSnapToTrails] = useState<boolean>(true);
  const [hoveredSample, setHoveredSample] = useState<ElevationSample | null>(null);

  const [currentTime, setCurrentTime] = useState<number>(4.8);
  const [isPlaying, setIsPlaying] = useState<boolean>(true);
  const [speedIdx, setSpeedIdx] = useState<number>(1);
  const [aspectRatio, setAspectRatio] = useState<number>(16 / 9);

  const [showDemOverlay, setShowDemOverlay] = useState<boolean>(true);
  const [showPeakLabels, setShowPeakLabels] = useState<boolean>(true);
  const [showViewpointPins, setShowViewpointPins] = useState<boolean>(true);

  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('viewpoints');
  const [replayOpen, setReplayOpen] = useState<boolean>(false);
  const [interactionMode, setInteractionMode] = useState<InteractionMode>('view');
  const [landmarkTargetId, setLandmarkTargetId] = useState<string>('');
  const autoTrackedIdsRef = useRef<Set<string>>(new Set());
  const autoAlignedIdsRef = useRef<Set<string>>(new Set());
  const videoSkylinesRef = useRef<Map<string, VideoSkylineSample[]>>(new Map());
  const [skylineSamplesVersion, setSkylineSamplesVersion] = useState<number>(0);

  const [demField, setDemField] = useState<ElevationField>(() => createGranCanariaSyntheticDem());
  const [demStatus, setDemStatus] = useState<'terrarium' | 'synthetic-gc' | 'loading'>('synthetic-gc');
  const [trailGraph, setTrailGraph] = useState<TrailGraph>(() => createGranCanariaDemoTrailGraph());
  const [trackingProgress, setTrackingProgress] = useState<number | null>(null);
  const [importProgress, setImportProgress] = useState<ImportProgress | null>(null);
  const [lastSkylineResult, setLastSkylineResult] = useState<SkylineMatchResult | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [gpsWarning, setGpsWarning] = useState<string | null>(null);
  const [localMedia, setLocalMedia] = useState<LocalMediaIndex | null>(null);
  const [loadingLocalMedia, setLoadingLocalMedia] = useState<boolean>(false);
  const [savedHikes, setSavedHikes] = useState<SavedHikeSummary[]>([]);
  const [activeSavedHikeId, setActiveSavedHikeId] = useState<string | null>(null);
  const [activeSavedHikeName, setActiveSavedHikeName] = useState<string>('');
  const [saveModalOpen, setSaveModalOpen] = useState<boolean>(false);
  const [saveDraftName, setSaveDraftName] = useState<string>('');
  const [savingHike, setSavingHike] = useState<boolean>(false);
  const [justSaved, setJustSaved] = useState<boolean>(false);

  const handleRefreshLocalMedia = useCallback(async () => {
    setLoadingLocalMedia(true);
    try {
      const idx = await fetchLocalMediaIndex();
      setLocalMedia(idx);
    } finally {
      setLoadingLocalMedia(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchLocalMediaIndex().then((idx) => {
      if (!cancelled) setLocalMedia(idx);
    });
    listSavedHikes().then((list) => {
      if (!cancelled) setSavedHikes(list);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const activeViewpoint = useMemo(
    () => viewpoints.find((v) => v.id === activeId) ?? viewpoints[0] ?? null,
    [viewpoints, activeId]
  );

  const activeLat = activeViewpoint?.location.lat ?? null;
  const activeLon = activeViewpoint?.location.lon ?? null;

  // Load real Terrarium DEM elevation tiles & OSM peaks for the active viewpoint's location
  useEffect(() => {
    if (activeLat === null || activeLon === null) return;
    let cancelled = false;

    loadElevationField(activeLat, activeLon, 11, 1).then((field) => {
      if (cancelled) return;
      setDemField(field);
      setDemStatus(field.source);
    });

    fetchNearbyPeaks(activeLat, activeLon, 28000).then((nearby) => {
      if (cancelled || nearby.length === 0) return;
      setPeaks(nearby);
    });

    return () => {
      cancelled = true;
    };
  }, [activeLat, activeLon]);

  // Fetch OpenStreetMap walking trails whenever hike stops change
  const placedViewpoints = useMemo(() => {
    const placed = viewpoints.filter((v) => v.gpsSource !== 'unplaced');
    return placed.length > 0 ? placed : viewpoints;
  }, [viewpoints]);

  const stopSignature = useMemo(
    () =>
      placedViewpoints
        .map((v) => `${v.id}:${v.location.lat.toFixed(4)},${v.location.lon.toFixed(4)}`)
        .join('|'),
    [placedViewpoints]
  );

  useEffect(() => {
    if (placedViewpoints.length < 2) return;
    let cancelled = false;
    fetchOsmTrailGraph(placedViewpoints).then((graph) => {
      if (cancelled) return;
      setTrailGraph(graph);
      // Refine any GPS-inferred stops directly onto the reconstructed curving OSM walking trail
      if (graph.edges.length > 0) {
        setViewpoints((prev) => snapInferredStopsToTrails(prev, graph, demField));
      }
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopSignature]);

  // Reconstruct the guessed walking trail & compute 3D hike distance + vertical stats
  const hikeRoute = useMemo(
    () => reconstructHikeRoute(viewpoints, trailGraph, demField, { snapToTrails }),
    [viewpoints, trailGraph, demField, snapToTrails]
  );

  const stopNumberById = useMemo(() => {
    const m = new Map<string, number>();
    hikeRoute.orderedViewpointIds.forEach((id, idx) => m.set(id, idx + 1));
    return m;
  }, [hikeRoute.orderedViewpointIds]);

  // Compute 360-degree DEM horizon & layered ridges whenever active viewpoint or DEM changes
  const horizonProfile: HorizonProfile | null = useMemo(() => {
    if (!activeViewpoint) return null;
    return computeHorizonProfile(demField, activeViewpoint.location, activeViewpoint.cameraHeightM, {
      stepDeg: 0.25,
      maxDistanceM: 42000,
    });
  }, [demField, activeViewpoint]);

  // Evaluate live 3D camera pose at current video timestamp (fixed yaw for still photos)
  const currentPose = useMemo(() => {
    if (!activeViewpoint) {
      return { yawDeg: 0, pitchDeg: 0, rollDeg: 0, hfovDeg: 67, aspectRatio };
    }
    if (activeViewpoint.source === 'photo') {
      return {
        yawDeg: normalizeAngle360(activeViewpoint.calibration.startYawDeg),
        pitchDeg: activeViewpoint.calibration.basePitchDeg,
        rollDeg: activeViewpoint.calibration.rollDeg,
        hfovDeg: activeViewpoint.calibration.hfovDeg,
        aspectRatio,
      };
    }
    return evaluateCameraPose(
      activeViewpoint.calibration,
      currentTime,
      activeViewpoint.durationSec,
      aspectRatio
    );
  }, [activeViewpoint, currentTime, aspectRatio]);

  // Precompute look angles + DEM line-of-sight visibility for all other stops along the walk
  const viewpointLookups = useMemo(() => {
    if (!activeViewpoint) return [];
    const observerOrigin = {
      ...activeViewpoint.location,
      alt: activeViewpoint.location.alt + activeViewpoint.cameraHeightM,
    };

    return viewpoints
      .filter((vp) => vp.id !== activeViewpoint.id)
      .map((vp) => {
        const angles = computeLookAngles(observerOrigin, vp.location);
        const los = checkLineOfSight(
          demField,
          activeViewpoint.location,
          activeViewpoint.cameraHeightM,
          vp.location
        );
        return { vp, angles, los };
      });
  }, [viewpoints, activeViewpoint, demField]);

  const viewpointPins: ProjectedPin[] = useMemo(() => {
    return viewpointLookups.map(({ vp, angles, los }) => {
      const proj = projectDirectionToScreen(angles.azimuthDeg, angles.elevationDeg, currentPose);
      return {
        id: `pin-${vp.id}`,
        kind: 'viewpoint',
        label: vp.name,
        subtitle: vp.subtitle,
        stopNumber: stopNumberById.get(vp.id),
        azimuthDeg: angles.azimuthDeg,
        elevationDeg: angles.elevationDeg,
        distanceM: angles.horizontalDistanceM,
        elevationDeltaM: angles.elevationDeltaM,
        altitudeM: vp.location.alt,
        screenX: proj.x,
        screenY: proj.y,
        inFrame: proj.inFrame,
        visible: los.visible,
        occludedByM: los.occludedByM,
        targetViewpointId: vp.id,
      };
    });
  }, [viewpointLookups, currentPose, stopNumberById]);

  const peakLookups = useMemo(() => {
    if (!activeViewpoint) return [];
    const observerOrigin = {
      ...activeViewpoint.location,
      alt: activeViewpoint.location.alt + activeViewpoint.cameraHeightM,
    };

    return peaks
      .map((peak) => {
        const angles = computeLookAngles(observerOrigin, peak.location);
        return { peak, angles };
      })
      .filter(({ peak, angles }) => {
        if (angles.horizontalDistanceM < 350) return false;
        const overlapsVp = viewpoints.some((vp) => {
          const d = computeLookAngles(vp.location, peak.location).horizontalDistanceM;
          return d < 180;
        });
        return !overlapsVp;
      })
      .map(({ peak, angles }) => {
        const los = checkLineOfSight(
          demField,
          activeViewpoint.location,
          activeViewpoint.cameraHeightM,
          peak.location,
          28
        );
        return { peak, angles, los };
      });
  }, [peaks, viewpoints, activeViewpoint, demField]);

  const peakPins: ProjectedPin[] = useMemo(() => {
    return peakLookups.map(({ peak, angles, los }) => {
      const proj = projectDirectionToScreen(angles.azimuthDeg, angles.elevationDeg, currentPose);
      return {
        id: `peak-${peak.id}`,
        kind: 'peak',
        label: peak.name,
        azimuthDeg: angles.azimuthDeg,
        elevationDeg: angles.elevationDeg,
        distanceM: angles.horizontalDistanceM,
        elevationDeltaM: angles.elevationDeltaM,
        altitudeM: peak.location.alt,
        screenX: proj.x,
        screenY: proj.y,
        inFrame: proj.inFrame,
        visible: los.visible,
        occludedByM: los.occludedByM,
      };
    });
  }, [peakLookups, currentPose]);

  const handleLoadDemo = useCallback(() => {
    setViewpoints(GRAN_CANARIA_DEMO_VIEWPOINTS);
    setActiveId(GRAN_CANARIA_DEMO_VIEWPOINTS[0].id);
    setLandmarkTargetId(`vp:${GRAN_CANARIA_DEMO_VIEWPOINTS[1].id}`);
    setCurrentTime(4.8);
    setIsPlaying(true);
    setWorkspaceView(window.innerWidth >= 980 ? 'split' : 'route');
    setActiveSavedHikeId(null);
    setActiveSavedHikeName('');
    setGpsWarning(null);
    setStatusMessage(null);
  }, []);

  const handleResetToOnboarding = useCallback(() => {
    viewpoints.forEach((v) => {
      if (v.videoUrl?.startsWith('blob:')) URL.revokeObjectURL(v.videoUrl);
      if (v.imageUrl?.startsWith('blob:')) URL.revokeObjectURL(v.imageUrl);
    });
    autoTrackedIdsRef.current.clear();
    autoAlignedIdsRef.current.clear();
    videoSkylinesRef.current.clear();
    setViewpoints([]);
    setActiveId('');
    setActiveSavedHikeId(null);
    setActiveSavedHikeName('');
    setSaveModalOpen(false);
    setDrawerOpen(false);
    setInteractionMode('view');
    setLastSkylineResult(null);
    setGpsWarning(null);
    setStatusMessage(null);
  }, [viewpoints]);

  const handleUpdateViewpoint = useCallback((id: string, patch: Partial<Viewpoint>) => {
    setViewpoints((prev) => prev.map((vp) => (vp.id === id ? { ...vp, ...patch } : vp)));
  }, []);

  const handleUpdateCalibration = useCallback((id: string, patch: Partial<VideoCalibration>) => {
    setViewpoints((prev) =>
      prev.map((vp) =>
        vp.id === id ? { ...vp, calibration: { ...vp.calibration, ...patch } } : vp
      )
    );
  }, []);

  const handleJumpToViewpoint = useCallback(
    (targetId: string, openViewer = false) => {
      const target = viewpoints.find((v) => v.id === targetId);
      if (!target) return;

      if (target.source !== 'photo' && activeViewpoint) {
        const backLook = computeLookAngles(target.location, activeViewpoint.location);
        const bestTime = findBestTimeForAzimuth(
          target.calibration,
          target.durationSec,
          backLook.azimuthDeg
        );
        setCurrentTime(bestTime);
      } else {
        setCurrentTime(0);
        setIsPlaying(false);
      }

      setActiveId(target.id);
      setInteractionMode('view');
      setLastSkylineResult(null);

      if (openViewer && workspaceView === 'route') {
        setWorkspaceView(window.innerWidth >= 980 ? 'split' : 'viewer');
      }
      setStatusMessage(`Viewing #${stopNumberById.get(target.id) ?? ''} ${target.name}`);
    },
    [viewpoints, activeViewpoint, workspaceView, stopNumberById]
  );

  // Pre-process all newly imported videos (optical pan tracking + multi-frame skyline align)
  // and geotagged photos (LiDAR skyline align) upfront with a live progress bar so switching
  // between stops afterwards is 100% instant.
  const preprocessViewpointsBatch = useCallback(
    async (rawItems: Viewpoint[]): Promise<Viewpoint[]> => {
      if (rawItems.length === 0) return rawItems;

      const results = rawItems.map((vp) => ({
        ...vp,
        calibration: { ...vp.calibration },
      }));

      // Step 2 (20% -> 28%): Load dual-zoom Mapterhorn LiDAR DEM tiles for the hike region
      const geotagged = results.filter((v) => v.gpsSource !== 'manual' && v.gpsSource !== 'unplaced');
      let sharedDem: ElevationField | null = null;
      let sharedDemCenter: { lat: number; lon: number } | null = null;

      if (geotagged.length > 0) {
        setImportProgress({
          fraction: 0.22,
          label: 'Loading 3D LiDAR terrain…',
          detail: `Downloading Mapterhorn elevation tiles for ${geotagged.length} geotagged stop${geotagged.length === 1 ? '' : 's'}`,
        });
        sharedDem = await loadElevationField(geotagged[0].location.lat, geotagged[0].location.lon, 11, 1);
        sharedDemCenter = { lat: geotagged[0].location.lat, lon: geotagged[0].location.lon };
        setDemField(sharedDem);
        setDemStatus(sharedDem.source);
      }

      const getDemForStop = async (lat: number, lon: number): Promise<ElevationField> => {
        if (
          sharedDem &&
          sharedDemCenter &&
          Math.abs(sharedDemCenter.lat - lat) < 0.04 &&
          Math.abs(sharedDemCenter.lon - lon) < 0.04
        ) {
          return sharedDem;
        }
        sharedDem = await loadElevationField(lat, lon, 11, 1);
        sharedDemCenter = { lat, lon };
        return sharedDem;
      };

      // Step 3 (28% -> 100%): Track all videos & align all geotagged stops upfront
      const total = results.length;
      const baseFrac = 0.28;
      const spanFrac = 0.72;

      for (let i = 0; i < total; i++) {
        const vp = results[i];
        const itemStart = baseFrac + (i / total) * spanFrac;
        const itemSpan = spanFrac / total;
        const vpAspect = vp.width > 0 && vp.height > 0 ? vp.width / vp.height : 16 / 9;

        if (vp.source === 'video' && vp.videoUrl) {
          autoTrackedIdsRef.current.add(vp.id);
          setImportProgress({
            fraction: itemStart,
            label: `Processing ${i + 1} of ${total}`,
            detail: `Tracking pan motion: ${vp.name} (0%)`,
          });

          try {
            const trackRes = await trackVideoPanMotion(vp.videoUrl, vp.calibration.hfovDeg, {
              onProgress: (p) => {
                setImportProgress({
                  fraction: itemStart + p * itemSpan * 0.85,
                  label: `Processing ${i + 1} of ${total}`,
                  detail: `Tracking pan motion: ${vp.name} (${Math.round(p * 100)}%)`,
                });
              },
            });

            videoSkylinesRef.current.set(vp.id, trackRes.sampledSkylines);
            vp.calibration.keyframes = trackRes.keyframes;
            vp.calibration.linearSweepDeg = trackRes.totalSweepDeg;
            vp.calibration.panRateScale = 1;
            vp.motionTracked = true;

            if (
              vp.gpsSource !== 'manual' &&
              vp.gpsSource !== 'unplaced' &&
              trackRes.sampledSkylines.length > 0
            ) {
              setImportProgress({
                fraction: itemStart + itemSpan * 0.9,
                label: `Processing ${i + 1} of ${total}`,
                detail: `Aligning pan skyline: ${vp.name}`,
              });
              await new Promise((r) => setTimeout(r, 0));
              const dem = await getDemForStop(vp.location.lat, vp.location.lon);
              if (dem.source === 'terrarium') {
                const poseBase = { hfovDeg: vp.calibration.hfovDeg, aspectRatio: vpAspect };
                const clearSamples = trackRes.sampledSkylines.filter(
                  (s) => !s.quality || assessSkylineForAutoAlign({ quality: s.quality }, poseBase).hasClearSkyline
                );
                if (clearSamples.length >= 2) {
                  const horizon = computeHorizonProfile(dem, vp.location, vp.cameraHeightM, {
                    stepDeg: 0.25,
                    maxDistanceM: 42000,
                  });
                  const priorYawDeg =
                    vp.calibration.calibratedBy === 'exif-compass'
                      ? vp.calibration.startYawDeg
                      : undefined;
                  const match = matchMultiFrameVideoSkyline(clearSamples, horizon, poseBase, {
                    priorYawDeg,
                  });
                  if (isReliableSkylineMatch(match, true)) {
                    vp.calibration.startYawDeg = match.startYawDeg;
                    vp.calibration.basePitchDeg = match.basePitchDeg;
                    vp.calibration.panRateScale = match.panRateScale;
                    vp.calibration.calibratedBy = 'skyline';
                  }
                }
                autoAlignedIdsRef.current.add(vp.id);
              }
            }
          } catch {
            // Gracefully keep video playable even if codec cannot be decoded on this device
          }
        } else if (
          vp.source === 'photo' &&
          vp.imageUrl &&
          vp.gpsSource !== 'manual' &&
          vp.gpsSource !== 'unplaced'
        ) {
          setImportProgress({
            fraction: itemStart + itemSpan * 0.35,
            label: `Processing ${i + 1} of ${total}`,
            detail: `Checking mountain skyline: ${vp.name}`,
          });
          await new Promise((r) => setTimeout(r, 0));

          try {
            const dem = await getDemForStop(vp.location.lat, vp.location.lon);
            if (dem.source === 'terrarium') {
              const imgData = await captureImageDataFromUrl(vp.imageUrl, 360);
              if (imgData) {
                const poseBase = { hfovDeg: vp.calibration.hfovDeg, aspectRatio: vpAspect };
                const extracted = extractSkylineWithWeights(imgData, 112);
                const suitability = assessSkylineForAutoAlign(extracted, poseBase);
                if (suitability.hasClearSkyline) {
                  const horizon = computeHorizonProfile(dem, vp.location, vp.cameraHeightM, {
                    stepDeg: 0.25,
                    maxDistanceM: 42000,
                  });
                  const priorYawDeg =
                    vp.calibration.calibratedBy === 'exif-compass'
                      ? vp.calibration.startYawDeg
                      : undefined;
                  const match = matchSkylineToHorizon(
                    extracted.skylineNormY,
                    horizon,
                    poseBase,
                    0,
                    0,
                    { weights: extracted.weights, priorYawDeg }
                  );
                  if (isReliableSkylineMatch(match, false)) {
                    vp.calibration.startYawDeg = match.startYawDeg;
                    vp.calibration.basePitchDeg = match.basePitchDeg;
                    vp.calibration.calibratedBy = 'skyline';
                  }
                }
                autoAlignedIdsRef.current.add(vp.id);
              }
            }
          } catch {
            // Keep EXIF compass heading if skyline alignment fails
          }
        }

        setImportProgress({
          fraction: itemStart + itemSpan,
          label: `Processing ${i + 1} of ${total}`,
          detail: `Ready: ${vp.name}`,
        });

        // Give Android Chrome / MediaCodec a brief breathing window to reclaim native GPU/video buffers
        await new Promise((r) => window.setTimeout(r, 60));
      }

      setSkylineSamplesVersion((v) => v + 1);
      return results;
    },
    []
  );

  // Import BOTH Google Pixel MP4/MOV videos AND geotagged JPEG/WebP photos!
  const handleImportFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files).filter(
        (f) =>
          f.type.startsWith('video/') ||
          f.type.startsWith('image/') ||
          /\.(mp4|mov|m4v|webm|jpe?g|webp|png)$/i.test(f.name)
      );
      if (list.length === 0) {
        setStatusMessage('Please select Pixel .mp4/.mov videos or .jpg/.webp photos.');
        return;
      }

      setImporting(true);
      setImportProgress({
        fraction: 0.04,
        label: `Reading ${list.length} file${list.length === 1 ? '' : 's'}…`,
        detail: 'Extracting EXIF GPS, compass & video metadata',
      });
      setStatusMessage(`Reading GPS & EXIF metadata from ${list.length} file${list.length > 1 ? 's' : ''}…`);

      try {
        const added: Viewpoint[] = [];
        const fallbackLoc = activeViewpoint?.location ?? { lat: 27.9685, lon: -15.6114, alt: 1813 };
        let elevFieldCache: ElevationField | null = null;
        let elevCacheOrigin: { lat: number; lon: number } | null = null;

        const getGroundAlt = async (lat: number, lon: number): Promise<number> => {
          if (
            !elevFieldCache ||
            !elevCacheOrigin ||
            Math.abs(elevCacheOrigin.lat - lat) > 0.08 ||
            Math.abs(elevCacheOrigin.lon - lon) > 0.08
          ) {
            elevFieldCache = await loadElevationField(lat, lon, 11, 1);
            elevCacheOrigin = { lat, lon };
          }
          return Math.round(elevFieldCache.sampleElevation(lat, lon));
        };

        for (let idx = 0; idx < list.length; idx++) {
          const file = list[idx];
          setImportProgress({
            fraction: 0.04 + ((idx + 1) / list.length) * 0.16,
            label: `Reading metadata (${idx + 1}/${list.length})`,
            detail: file.name,
          });
          const isVideo = file.type.startsWith('video/') || /\.(mp4|mov|m4v|webm)$/i.test(file.name);
          const objectUrl = URL.createObjectURL(file);
          const baseName = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');

          if (isVideo) {
            const meta = await extractMp4Metadata(file).catch(
              () => ({} as Awaited<ReturnType<typeof extractMp4Metadata>>)
            );
            // Only open a <video> decoder probe if MP4 moov header lacked width/height/duration
            const dims =
              meta.width && meta.height && meta.durationSec && meta.durationSec > 0
                ? { width: meta.width, height: meta.height, duration: meta.durationSec }
                : await probeVideoDimensions(objectUrl);

            const hasGps = Boolean(meta.location);
            const loc = meta.location ?? { ...fallbackLoc };

            if (hasGps && (!loc.alt || Math.abs(loc.alt) < 1)) {
              loc.alt = await getGroundAlt(loc.lat, loc.lon);
            }

            const videoHfov = defaultVideoHfovDeg(dims.width, dims.height);

            added.push({
              id: `vp-vid-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              name: baseName,
              subtitle: hasGps ? 'Pixel Video · GPS extracted' : 'Video · set GPS in Peaks tab',
              location: loc,
              cameraHeightM: 1.7,
              source: 'video',
              videoUrl: objectUrl,
              fileName: file.name,
              durationSec: meta.durationSec && meta.durationSec > 0 ? meta.durationSec : dims.duration,
              width: dims.width,
              height: dims.height,
              recordedAt: resolveCaptureTimestamp({
                kind: 'video',
                fileName: file.name,
                mp4CreationTime: meta.creationTime,
                fallbackMs: file.lastModified,
              }),
              gpsSource: hasGps ? 'mp4-metadata' : 'unplaced',
              motionTracked: false,
              calibration: {
                startYawDeg: 0,
                basePitchDeg: 0,
                rollDeg: 0,
                hfovDeg: videoHfov,
                panRateScale: 1,
                linearSweepDeg: 0,
                keyframes: [],
                calibratedBy: 'default',
              },
            });
          } else {
            const exif = await extractPhotoExif(file).catch(
              () => ({} as Awaited<ReturnType<typeof extractPhotoExif>>)
            );
            // Skip decoding full 12-50MP bitmap when JPEG SOF/EXIF already gave exact dimensions
            const dims =
              exif.width && exif.height
                ? { width: exif.width, height: exif.height }
                : await probeImageDimensions(objectUrl);

            const hasGps = Boolean(exif.location);
            const loc = exif.location ?? { ...fallbackLoc };

            if (hasGps && (!loc.alt || Math.abs(loc.alt) < 1)) {
              loc.alt = await getGroundAlt(loc.lat, loc.lon);
            }

            const photoHfov = computeHorizontalFovDeg(
              exif.focalLength35mm ?? 24,
              dims.width,
              dims.height,
              exif.digitalZoomRatio ?? 1
            );

            added.push({
              id: `vp-img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              name: baseName,
              subtitle: hasGps
                ? `Photo${exif.headingDeg !== undefined ? ` · Compass ${Math.round(exif.headingDeg)}°` : ' · EXIF GPS'}`
                : 'Photo · no GPS (set in Stops tab)',
              location: loc,
              cameraHeightM: 1.7,
              source: 'photo',
              imageUrl: objectUrl,
              fileName: file.name,
              durationSec: 1,
              width: dims.width,
              height: dims.height,
              recordedAt: resolveCaptureTimestamp({
                kind: 'photo',
                fileName: file.name,
                exifCreationTime: exif.creationTime,
                exifHasTz: exif.creationTimeHasTz,
                exifGpsUtcTime: exif.gpsUtcTime,
                fallbackMs: file.lastModified,
              }),
              gpsSource: hasGps ? 'exif-metadata' : 'unplaced',
              motionTracked: true,
              calibration: {
                startYawDeg: exif.headingDeg ?? 0,
                basePitchDeg: 0,
                rollDeg: 0,
                hfovDeg: photoHfov,
                panRateScale: 1,
                linearSweepDeg: 0,
                keyframes: [],
                calibratedBy: exif.headingDeg !== undefined ? 'exif-compass' : 'default',
              },
            });
          }
        }

        // Sort chronologically & auto-repair broken / stale GPS jumps + infer missing GPS from neighbors
        const {
          viewpoints: repairedAdded,
          repairedIds,
          inferredUnplacedIds,
        } = repairBrokenGpsStops(anchorAndSortViewpoints(added), elevFieldCache);

        // Process all videos & photos upfront so clicking any stop later is instant!
        const processed = await preprocessViewpointsBatch(repairedAdded);
        const placedStops = processed.filter((v) => v.gpsSource !== 'unplaced');

        setViewpoints((prev) => {
          const onlyDemos = prev.length > 0 && prev.every((v) => v.source === 'demo');
          const merged =
            prev.length === 0 || (onlyDemos && placedStops.length >= 1)
              ? processed
              : [...prev, ...processed];
          return repairBrokenGpsStops(anchorAndSortViewpoints(merged), elevFieldCache).viewpoints;
        });

        const firstStop = placedStops[0] ?? processed[0];
        setActiveId(firstStop.id);
        setCurrentTime(0);
        setIsPlaying(false);
        setShowDemOverlay(true);
        setWorkspaceView(window.innerWidth >= 980 ? 'split' : 'route');
        setDrawerOpen(false);

        const stillUnplacedCount = processed.filter((v) => v.gpsSource === 'unplaced').length;
        const totalInferred = repairedIds.length + inferredUnplacedIds.length;
        if (stillUnplacedCount > 0) {
          setGpsWarning(
            `${stillUnplacedCount} of ${processed.length} file${processed.length > 1 ? 's' : ''} arrived without GPS (Android's gallery picker strips location & compass). Use Phone Camera (Termux) or "Browse raw files" to keep GPS intact.`
          );
        } else if (repairedIds.length > 0) {
          setGpsWarning(
            `Detected and repaired ${repairedIds.length} broken GPS stamp${repairedIds.length === 1 ? '' : 's'} by inferring location from nearby stops.`
          );
        } else {
          setGpsWarning(null);
        }

        setStatusMessage(
          placedStops.length > 0
            ? `Ready: ${processed.length} stop${processed.length > 1 ? 's' : ''}${
                totalInferred > 0 ? ` (${totalInferred} GPS inferred)` : ''
              }, pre-tracked & aligned.`
            : `Imported ${processed.length} file${processed.length > 1 ? 's' : ''} without embedded GPS. Tap Align → Peaks to set coordinates.`
        );
      } finally {
        setImporting(false);
        setImportProgress(null);
      }
    },
    [activeViewpoint?.location, preprocessViewpointsBatch]
  );

  // Load raw untouched photos & Pixel videos straight from local Termux DCIM/Camera via HTTP Range
  const handleImportLocalItems = useCallback(
    async (items: LocalMediaItem[]) => {
      if (items.length === 0) return;

      setImporting(true);
      setImportProgress({
        fraction: 0.04,
        label: `Reading ${items.length} camera file${items.length === 1 ? '' : 's'}…`,
        detail: 'Extracting raw GPS, compass & video headers from DCIM',
      });
      setStatusMessage(`Reading raw GPS & EXIF from ${items.length} phone camera file${items.length > 1 ? 's' : ''}…`);

      try {
        const added: Viewpoint[] = [];
        const fallbackLoc = activeViewpoint?.location ?? { lat: 27.9685, lon: -15.6114, alt: 1813 };
        let elevFieldCache: ElevationField | null = null;
        let elevCacheOrigin: { lat: number; lon: number } | null = null;

        const getGroundAlt = async (lat: number, lon: number): Promise<number> => {
          if (
            !elevFieldCache ||
            !elevCacheOrigin ||
            Math.abs(elevCacheOrigin.lat - lat) > 0.08 ||
            Math.abs(elevCacheOrigin.lon - lon) > 0.08
          ) {
            elevFieldCache = await loadElevationField(lat, lon, 11, 1);
            elevCacheOrigin = { lat, lon };
          }
          return Math.round(elevFieldCache.sampleElevation(lat, lon));
        };

        for (let idx = 0; idx < items.length; idx++) {
          const item = items[idx];
          setImportProgress({
            fraction: 0.04 + ((idx + 1) / items.length) * 0.16,
            label: `Reading raw GPS (${idx + 1}/${items.length})`,
            detail: item.displayName,
          });
          const url = localMediaFileUrl(item.name);
          const baseName = item.displayName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');

          if (item.kind === 'video') {
            const meta = await extractMp4MetadataFromUrl(url, item.size).catch(
              () => ({} as Awaited<ReturnType<typeof extractMp4MetadataFromUrl>>)
            );
            // Skip opening a <video> decoder during header scan when MP4 moov already gave dimensions & duration
            const dims =
              meta.width && meta.height && meta.durationSec && meta.durationSec > 0
                ? { width: meta.width, height: meta.height, duration: meta.durationSec }
                : await probeVideoDimensions(url);

            const hasGps = Boolean(meta.location);
            const loc = meta.location ? { ...meta.location } : { ...fallbackLoc };
            if (hasGps && (!loc.alt || Math.abs(loc.alt) < 1)) {
              loc.alt = await getGroundAlt(loc.lat, loc.lon);
            }

            const videoHfov = defaultVideoHfovDeg(dims.width, dims.height);

            added.push({
              id: `vp-vid-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              name: baseName,
              subtitle: hasGps ? 'Pixel Video · Raw GPS' : 'Video · no GPS in file',
              location: loc,
              cameraHeightM: 1.7,
              source: 'video',
              videoUrl: url,
              fileName: item.displayName,
              durationSec: meta.durationSec && meta.durationSec > 0 ? meta.durationSec : dims.duration,
              width: dims.width,
              height: dims.height,
              recordedAt: resolveCaptureTimestamp({
                kind: 'video',
                fileName: item.displayName,
                mp4CreationTime: meta.creationTime,
                fallbackMs: item.mtimeMs,
              }),
              gpsSource: hasGps ? 'mp4-metadata' : 'unplaced',
              motionTracked: false,
              calibration: {
                startYawDeg: 0,
                basePitchDeg: 0,
                rollDeg: 0,
                hfovDeg: videoHfov,
                panRateScale: 1,
                linearSweepDeg: 0,
                keyframes: [],
                calibratedBy: 'default',
              },
            });
          } else {
            const exif = await extractPhotoExifFromUrl(url, item.size).catch(
              () => ({} as Awaited<ReturnType<typeof extractPhotoExifFromUrl>>)
            );
            // Skip decoding full 12-50MP bitmap when JPEG SOF/EXIF already gave exact dimensions
            const dims =
              exif.width && exif.height
                ? { width: exif.width, height: exif.height }
                : await probeImageDimensions(url);

            const hasGps = Boolean(exif.location);
            const loc = exif.location ? { ...exif.location } : { ...fallbackLoc };
            if (hasGps && (!loc.alt || Math.abs(loc.alt) < 1)) {
              loc.alt = await getGroundAlt(loc.lat, loc.lon);
            }

            const photoHfov = computeHorizontalFovDeg(
              exif.focalLength35mm ?? 24,
              dims.width,
              dims.height,
              exif.digitalZoomRatio ?? 1
            );

            added.push({
              id: `vp-img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              name: baseName,
              subtitle: hasGps
                ? `Photo${exif.headingDeg !== undefined ? ` · Compass ${Math.round(exif.headingDeg)}°` : ' · Raw EXIF GPS'}`
                : 'Photo · no GPS in file',
              location: loc,
              cameraHeightM: 1.7,
              source: 'photo',
              imageUrl: url,
              fileName: item.displayName,
              durationSec: 1,
              width: dims.width,
              height: dims.height,
              recordedAt: resolveCaptureTimestamp({
                kind: 'photo',
                fileName: item.displayName,
                exifCreationTime: exif.creationTime,
                exifHasTz: exif.creationTimeHasTz,
                exifGpsUtcTime: exif.gpsUtcTime,
                fallbackMs: item.mtimeMs,
              }),
              gpsSource: hasGps ? 'exif-metadata' : 'unplaced',
              motionTracked: true,
              calibration: {
                startYawDeg: exif.headingDeg ?? 0,
                basePitchDeg: 0,
                rollDeg: 0,
                hfovDeg: photoHfov,
                panRateScale: 1,
                linearSweepDeg: 0,
                keyframes: [],
                calibratedBy: exif.headingDeg !== undefined ? 'exif-compass' : 'default',
              },
            });
          }
        }

        // Sort chronologically & auto-repair broken / stale GPS jumps + infer missing GPS from neighbors
        const {
          viewpoints: repairedAdded,
          repairedIds,
          inferredUnplacedIds,
        } = repairBrokenGpsStops(anchorAndSortViewpoints(added), elevFieldCache);

        // Process all videos & photos upfront with progress bar so playback/switching is instant!
        const processed = await preprocessViewpointsBatch(repairedAdded);
        const placedStops = processed.filter((v) => v.gpsSource !== 'unplaced');

        setViewpoints((prev) => {
          const onlyDemos = prev.length > 0 && prev.every((v) => v.source === 'demo');
          const merged =
            prev.length === 0 || (onlyDemos && placedStops.length >= 1)
              ? processed
              : [...prev, ...processed];
          return repairBrokenGpsStops(anchorAndSortViewpoints(merged), elevFieldCache).viewpoints;
        });

        const firstStop = placedStops[0] ?? processed[0];
        setActiveId(firstStop.id);
        setCurrentTime(0);
        setIsPlaying(false);
        setShowDemOverlay(true);
        setWorkspaceView(window.innerWidth >= 980 ? 'split' : 'route');
        setDrawerOpen(false);

        const stillUnplacedCount = processed.filter((v) => v.gpsSource === 'unplaced').length;
        const totalInferred = repairedIds.length + inferredUnplacedIds.length;
        if (stillUnplacedCount > 0) {
          setGpsWarning(
            `${stillUnplacedCount} of ${processed.length} camera file${processed.length > 1 ? 's' : ''} had no GPS saved on disk (check "Save location" in Pixel Camera settings).`
          );
        } else if (repairedIds.length > 0 || inferredUnplacedIds.length > 0) {
          setGpsWarning(
            `Auto-inferred GPS for ${totalInferred} stop${totalInferred === 1 ? '' : 's'} (${
              repairedIds.length > 0 ? `${repairedIds.length} broken GPS outlier${repairedIds.length === 1 ? '' : 's'} repaired` : 'missing GPS interpolated from nearby shots'
            }).`
          );
        } else {
          setGpsWarning(null);
        }

        setStatusMessage(
          placedStops.length > 0
            ? `Ready: ${processed.length} camera stop${processed.length > 1 ? 's' : ''}${
                totalInferred > 0 ? ` (${totalInferred} GPS inferred)` : ''
              }, pre-tracked & aligned.`
            : `Loaded ${processed.length} file${processed.length > 1 ? 's' : ''} with no embedded GPS on disk.`
        );
      } finally {
        setImporting(false);
        setImportProgress(null);
      }
    },
    [activeViewpoint?.location, preprocessViewpointsBatch]
  );

  const handleRunMotionTrack = useCallback(async () => {
    if (!activeViewpoint || activeViewpoint.source !== 'video' || !activeViewpoint.videoUrl) return;
    setTrackingProgress(0.02);
    setStatusMessage('Tracking frame-to-frame pan direction across your video…');
    try {
      const res = await trackVideoPanMotion(activeViewpoint.videoUrl, activeViewpoint.calibration.hfovDeg, {
        onProgress: (p) => setTrackingProgress(p),
      });
      videoSkylinesRef.current.set(activeViewpoint.id, res.sampledSkylines);
      setSkylineSamplesVersion((v) => v + 1);
      handleUpdateCalibration(activeViewpoint.id, {
        keyframes: res.keyframes,
        linearSweepDeg: res.totalSweepDeg,
        panRateScale: 1,
      });
      handleUpdateViewpoint(activeViewpoint.id, { motionTracked: true });
      setStatusMessage(
        `Synced ${res.keyframes.length} video keyframes (${res.totalSweepDeg > 0 ? '+' : ''}${res.totalSweepDeg.toFixed(1)}° pan sweep).`
      );
    } catch (err) {
      setStatusMessage(`Motion tracking failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
    } finally {
      setTrackingProgress(null);
    }
  }, [activeViewpoint, handleUpdateCalibration, handleUpdateViewpoint]);

  const activeVideoId = activeViewpoint?.id ?? '';
  const activeVideoSource = activeViewpoint?.source ?? '';
  const activeVideoUrl = activeViewpoint?.videoUrl ?? '';
  const activeVideoTracked = activeViewpoint?.motionTracked ?? false;
  const activeVideoHfov = activeViewpoint?.calibration.hfovDeg ?? 67;

  // Automatically sync pan direction curve & extract panoramic skyline samples once per real video
  useEffect(() => {
    const trackedIds = autoTrackedIdsRef.current;
    if (
      !activeVideoId ||
      activeVideoSource !== 'video' ||
      !activeVideoUrl ||
      activeVideoTracked ||
      trackedIds.has(activeVideoId)
    ) {
      return;
    }
    trackedIds.add(activeVideoId);
    const vpId = activeVideoId;
    const url = activeVideoUrl;
    const hfov = activeVideoHfov;
    let cancelled = false;
    let finished = false;

    queueMicrotask(() => {
      if (!cancelled) setTrackingProgress(0.02);
    });

    trackVideoPanMotion(url, hfov, {
      onProgress: (p) => {
        if (!cancelled) setTrackingProgress(p);
      },
    })
      .then((res) => {
        if (cancelled) return;
        finished = true;
        setTrackingProgress(null);
        videoSkylinesRef.current.set(vpId, res.sampledSkylines);
        setSkylineSamplesVersion((v) => v + 1);
        handleUpdateCalibration(vpId, {
          keyframes: res.keyframes,
          linearSweepDeg: res.totalSweepDeg,
          panRateScale: 1,
        });
        handleUpdateViewpoint(vpId, { motionTracked: true });
        setStatusMessage(
          `Auto-synced video pan direction (${res.totalSweepDeg > 0 ? '+' : ''}${res.totalSweepDeg.toFixed(1)}° across ${res.keyframes.length} keyframes).`
        );
      })
      .catch((err) => {
        if (!cancelled) {
          setTrackingProgress(null);
          setStatusMessage(
            `Could not auto-track video pan (${err instanceof Error ? err.message : 'unsupported codec'}). Use Align → Manual Pan Sweep.`
          );
        }
      });

    return () => {
      cancelled = true;
      setTrackingProgress(null);
      if (!finished) {
        trackedIds.delete(vpId);
      }
    };
  }, [
    activeVideoId,
    activeVideoSource,
    activeVideoUrl,
    activeVideoTracked,
    activeVideoHfov,
    handleUpdateCalibration,
    handleUpdateViewpoint,
  ]);

  // Automatically align geotagged real photos & tracked pan videos to the Mapterhorn LiDAR DEM skyline
  useEffect(() => {
    if (!activeViewpoint || !horizonProfile || demStatus !== 'terrarium') return;
    if (activeViewpoint.source === 'demo') return;
    if (activeViewpoint.gpsSource === 'manual' || activeViewpoint.gpsSource === 'unplaced') return;
    const calBy = activeViewpoint.calibration.calibratedBy;
    if (calBy === 'manual' || calBy === 'landmarks' || calBy === 'skyline') return;
    if (autoAlignedIdsRef.current.has(activeViewpoint.id)) return;

    const vpId = activeViewpoint.id;
    const vpAspect =
      activeViewpoint.width > 0 && activeViewpoint.height > 0
        ? activeViewpoint.width / activeViewpoint.height
        : aspectRatio;
    const priorYawDeg = calBy === 'exif-compass' ? activeViewpoint.calibration.startYawDeg : undefined;

    const poseBase = { hfovDeg: activeViewpoint.calibration.hfovDeg, aspectRatio: vpAspect };

    if (activeViewpoint.source === 'video') {
      const samples = videoSkylinesRef.current.get(vpId);
      if (!activeViewpoint.motionTracked || !samples || samples.length === 0) return;

      autoAlignedIdsRef.current.add(vpId);
      const clearSamples = samples.filter(
        (s) => !s.quality || assessSkylineForAutoAlign({ quality: s.quality }, poseBase).hasClearSkyline
      );
      if (clearSamples.length < 2) {
        queueMicrotask(() => {
          setStatusMessage('No clear mountain skyline in video — kept existing compass direction.');
        });
        return;
      }
      const match = matchMultiFrameVideoSkyline(clearSamples, horizonProfile, poseBase, {
        priorYawDeg,
      });
      queueMicrotask(() => {
        setLastSkylineResult(match);
        if (!isReliableSkylineMatch(match, true)) {
          setStatusMessage(
            `Skipped skyline auto-align (low confidence ${Math.round(match.confidence * 100)}%) — kept current direction.`
          );
          return;
        }
        handleUpdateCalibration(vpId, {
          startYawDeg: match.startYawDeg,
          basePitchDeg: match.basePitchDeg,
          panRateScale: match.panRateScale,
          calibratedBy: 'skyline',
        });
        setStatusMessage(
          `Auto-aligned pan video to LiDAR skyline (${Math.round(match.confidence * 100)}% conf, ${match.meanErrorDeg.toFixed(1)}° err, ${match.panRateScale.toFixed(2)}× scale).`
        );
      });
      return;
    }

    if (activeViewpoint.source === 'photo' && activeViewpoint.imageUrl) {
      autoAlignedIdsRef.current.add(vpId);
      let cancelled = false;
      void captureImageDataFromUrl(activeViewpoint.imageUrl, 360).then((imgData) => {
        if (cancelled || !imgData) return;
        const extracted = extractSkylineWithWeights(imgData, 112);
        const suitability = assessSkylineForAutoAlign(extracted, poseBase);
        if (!suitability.hasClearSkyline) {
          setStatusMessage(
            `No clear mountain skyline (${suitability.reason}) — kept current direction.`
          );
          return;
        }
        const match = matchSkylineToHorizon(
          extracted.skylineNormY,
          horizonProfile,
          poseBase,
          0,
          0,
          { weights: extracted.weights, priorYawDeg }
        );
        if (cancelled) return;
        setLastSkylineResult(match);
        if (!isReliableSkylineMatch(match, false)) {
          setStatusMessage(
            `Skyline match uncertain (${Math.round(match.confidence * 100)}% conf) — kept current direction.`
          );
          return;
        }
        handleUpdateCalibration(vpId, {
          startYawDeg: match.startYawDeg,
          basePitchDeg: match.basePitchDeg,
          calibratedBy: 'skyline',
        });
        setStatusMessage(
          `Auto-aligned photo to LiDAR skyline (${Math.round(match.confidence * 100)}% confidence, ${match.meanErrorDeg.toFixed(1)}° avg ridge error).`
        );
      });
      return () => {
        cancelled = true;
      };
    }
  }, [
    activeViewpoint,
    horizonProfile,
    demStatus,
    aspectRatio,
    skylineSamplesVersion,
    handleUpdateCalibration,
  ]);

  const handleRunAutoSkyline = useCallback(() => {
    if (!activeViewpoint || !horizonProfile) return;

    const vpAspect =
      activeViewpoint.width > 0 && activeViewpoint.height > 0
        ? activeViewpoint.width / activeViewpoint.height
        : aspectRatio;
    const poseBase = { hfovDeg: activeViewpoint.calibration.hfovDeg, aspectRatio: vpAspect };
    const priorYawDeg =
      activeViewpoint.calibration.calibratedBy === 'exif-compass'
        ? activeViewpoint.calibration.startYawDeg
        : undefined;

    // For tracked real videos, use full multi-frame panoramic matching + automatic pan scale!
    if (activeViewpoint.source === 'video') {
      const samples = videoSkylinesRef.current.get(activeViewpoint.id);
      if (samples && samples.length >= 2) {
        const clearSamples = samples.filter(
          (s) => !s.quality || assessSkylineForAutoAlign({ quality: s.quality }, poseBase).hasClearSkyline
        );
        if (clearSamples.length < 2) {
          setStatusMessage('No clear mountain skyline detected in video — kept current direction.');
          return;
        }
        const match = matchMultiFrameVideoSkyline(clearSamples, horizonProfile, poseBase, {
          priorYawDeg,
        });
        setLastSkylineResult(match);
        if (!isReliableSkylineMatch(match, true)) {
          setStatusMessage(
            `No confident mountain skyline match (${Math.round(match.confidence * 100)}% conf) — kept current direction.`
          );
          return;
        }
        handleUpdateCalibration(activeViewpoint.id, {
          startYawDeg: match.startYawDeg,
          basePitchDeg: match.basePitchDeg,
          panRateScale: match.panRateScale,
          calibratedBy: 'skyline',
        });
        setShowDemOverlay(true);
        setStatusMessage(
          `Aligned full video pan (${clearSamples.length} frames · ${Math.round(match.confidence * 100)}% conf · ${match.meanErrorDeg.toFixed(2)}° err · ${match.panRateScale.toFixed(2)}× scale).`
        );
        return;
      }
    }

    const img = viewportRef.current?.captureFrameImageData(360);
    if (!img) {
      setStatusMessage('Switch to Viewer or Split so the current frame is visible for skyline matching.');
      return;
    }

    const extracted = extractSkylineWithWeights(img, 112);
    const suitability = assessSkylineForAutoAlign(extracted, poseBase);
    if (!suitability.hasClearSkyline) {
      setStatusMessage(
        `No clear mountain skyline detected (${suitability.reason}) — kept current direction.`
      );
      return;
    }

    const relYaw = normalizeAngle180(currentPose.yawDeg - activeViewpoint.calibration.startYawDeg);
    const relPitch = currentPose.pitchDeg - activeViewpoint.calibration.basePitchDeg;

    const match = matchSkylineToHorizon(
      extracted.skylineNormY,
      horizonProfile,
      poseBase,
      relYaw,
      relPitch,
      { weights: extracted.weights, priorYawDeg }
    );

    setLastSkylineResult(match);
    if (!isReliableSkylineMatch(match, false)) {
      setStatusMessage(
        `Skyline match uncertain (${Math.round(match.confidence * 100)}% conf, ${match.meanErrorDeg.toFixed(1)}° err) — kept current direction.`
      );
      return;
    }
    handleUpdateCalibration(activeViewpoint.id, {
      startYawDeg: match.startYawDeg,
      basePitchDeg: match.basePitchDeg,
      calibratedBy: 'skyline',
    });
    setShowDemOverlay(true);
    setStatusMessage(
      `Skyline aligned (${Math.round(match.confidence * 100)}% confidence, ${match.meanErrorDeg.toFixed(2)}° avg ridge error).`
    );
  }, [activeViewpoint, currentPose, horizonProfile, aspectRatio, handleUpdateCalibration]);

  const handleAlignDrag = useCallback(
    (dYawDeg: number, dPitchDeg: number) => {
      if (!activeViewpoint) return;
      handleUpdateCalibration(activeViewpoint.id, {
        startYawDeg: normalizeAngle360(activeViewpoint.calibration.startYawDeg + dYawDeg),
        basePitchDeg: Math.max(-40, Math.min(40, activeViewpoint.calibration.basePitchDeg + dPitchDeg)),
        calibratedBy: 'manual',
      });
    },
    [activeViewpoint, handleUpdateCalibration]
  );

  const landmarkTargetInfo = useMemo(() => {
    if (!activeViewpoint) return null;
    if (landmarkTargetId.startsWith('vp:')) {
      const id = landmarkTargetId.slice(3);
      const vp = viewpoints.find((v) => v.id === id);
      if (vp) return { name: vp.name, location: vp.location };
    } else if (landmarkTargetId.startsWith('pk:')) {
      const id = landmarkTargetId.slice(3);
      const pk = peaks.find((p) => p.id === id);
      if (pk) return { name: pk.name, location: pk.location };
    }
    const fallback = viewpoints.find((v) => v.id !== activeViewpoint.id);
    return fallback ? { name: fallback.name, location: fallback.location } : null;
  }, [landmarkTargetId, viewpoints, peaks, activeViewpoint]);

  const handleLandmarkClick = useCallback(
    (nx: number, ny: number) => {
      if (!activeViewpoint || !landmarkTargetInfo) return;
      const origin = {
        ...activeViewpoint.location,
        alt: activeViewpoint.location.alt + activeViewpoint.cameraHeightM,
      };
      const targetAngles = computeLookAngles(origin, landmarkTargetInfo.location);
      const patch = solveSinglePointCalibration(
        activeViewpoint.calibration,
        currentPose,
        nx,
        ny,
        targetAngles.azimuthDeg,
        targetAngles.elevationDeg
      );
      handleUpdateCalibration(activeViewpoint.id, patch);
      setInteractionMode('view');
      setShowDemOverlay(true);
      setStatusMessage(`Locked ${landmarkTargetInfo.name} (${targetAngles.azimuthDeg.toFixed(1)}°) to clicked pixel!`);
    },
    [landmarkTargetInfo, activeViewpoint, currentPose, handleUpdateCalibration]
  );

  const handleExportProject = useCallback(() => {
    const payload = {
      version: 2,
      exportedAt: new Date().toISOString(),
      viewpoints: viewpoints.map((vp) => ({ ...vp, videoUrl: undefined, imageUrl: undefined })),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'peakpan-hike.json';
    a.click();
    URL.revokeObjectURL(url);
    setStatusMessage('Exported calibrated hike metadata to peakpan-hike.json');
  }, [viewpoints]);

  const handleImportProjectJson = useCallback(async (file: File) => {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as { viewpoints?: Viewpoint[] };
      if (!Array.isArray(parsed.viewpoints) || parsed.viewpoints.length === 0) {
        throw new Error('No viewpoints array found');
      }
      setViewpoints((prev) => {
        const byVid = new Map(prev.filter((v) => v.fileName && v.videoUrl).map((v) => [v.fileName!, v.videoUrl!]));
        const byImg = new Map(prev.filter((v) => v.fileName && v.imageUrl).map((v) => [v.fileName!, v.imageUrl!]));
        return parsed.viewpoints!.map((vp) => {
          const vUrl = vp.fileName ? byVid.get(vp.fileName) : undefined;
          const iUrl = vp.fileName ? byImg.get(vp.fileName) : undefined;
          return {
            ...vp,
            videoUrl: vUrl,
            imageUrl: iUrl,
            source: vUrl ? 'video' : iUrl ? 'photo' : 'demo',
          };
        });
      });
      setActiveId(parsed.viewpoints[0].id);
      setWorkspaceView(window.innerWidth >= 980 ? 'split' : 'route');
      setStatusMessage(`Loaded ${parsed.viewpoints.length} hike stops from ${file.name}`);
    } catch {
      setStatusMessage('Could not parse project JSON file.');
    }
  }, []);

  const handleDeleteViewpoint = useCallback(
    (id: string) => {
      videoSkylinesRef.current.delete(id);
      setViewpoints((prev) => {
        const target = prev.find((v) => v.id === id);
        if (target?.videoUrl?.startsWith('blob:')) URL.revokeObjectURL(target.videoUrl);
        if (target?.imageUrl?.startsWith('blob:')) URL.revokeObjectURL(target.imageUrl);
        const next = prev.filter((v) => v.id !== id);
        if (next.length === 0) {
          setActiveId('');
          setDrawerOpen(false);
        } else if (id === activeId) {
          setActiveId(next[0].id);
          setCurrentTime(0);
        }
        return next;
      });
    },
    [activeId]
  );

  const handleOpenSaveModal = useCallback(() => {
    if (viewpoints.length === 0) return;
    setSaveDraftName(activeSavedHikeName || suggestHikeName(viewpoints));
    setSaveModalOpen(true);
  }, [viewpoints, activeSavedHikeName]);

  const handleConfirmSaveHike = useCallback(
    async (asNewCopy = false) => {
      if (viewpoints.length === 0 || savingHike) return;
      setSavingHike(true);
      try {
        const id = !asNewCopy && activeSavedHikeId ? activeSavedHikeId : createSavedHikeId();
        const record = buildSavedHikeRecord(id, saveDraftName, viewpoints, hikeRoute);
        const { saved, storage } = await saveHikeRecord(record);
        setActiveSavedHikeId(saved.id);
        setActiveSavedHikeName(saved.name);
        setSavedHikes((prev) => [saved, ...prev.filter((h) => h.id !== saved.id)]);
        setSaveModalOpen(false);
        setJustSaved(true);
        window.setTimeout(() => setJustSaved(false), 2200);
        setStatusMessage(
          `Saved "${saved.name}" (${saved.stopCount} stops · ${storage === 'disk' ? 'local disk' : 'browser'})`
        );
      } finally {
        setSavingHike(false);
      }
    },
    [viewpoints, savingHike, activeSavedHikeId, saveDraftName, hikeRoute]
  );

  const handleLoadSavedHike = useCallback(async (id: string) => {
    const rec = await loadSavedHikeRecord(id);
    if (!rec || rec.viewpoints.length === 0) {
      setStatusMessage('Could not load that saved hike.');
      return;
    }

    autoTrackedIdsRef.current.clear();
    autoAlignedIdsRef.current.clear();
    videoSkylinesRef.current.clear();

    const restored = anchorAndSortViewpoints(
      rec.viewpoints.map((vp) => {
        // Prevent redundant re-tracking & re-aligning when reloading a calibrated hike
        if (vp.motionTracked) autoTrackedIdsRef.current.add(vp.id);
        if (vp.calibration?.calibratedBy && vp.calibration.calibratedBy !== 'default') {
          autoAlignedIdsRef.current.add(vp.id);
        }
        const hasPlayableMedia = Boolean(vp.videoUrl || vp.imageUrl);
        return {
          ...vp,
          source: vp.source === 'demo' ? 'demo' : hasPlayableMedia ? vp.source : 'demo',
        };
      })
    );

    setViewpoints(restored);
    setActiveId(restored[0].id);
    setActiveSavedHikeId(rec.id);
    setActiveSavedHikeName(rec.name);
    setCurrentTime(0);
    setIsPlaying(false);
    setDrawerOpen(false);
    setGpsWarning(null);
    setWorkspaceView(window.innerWidth >= 980 ? 'split' : 'route');
    setStatusMessage(`Opened "${rec.name}" (${restored.length} stops).`);
  }, []);

  const handleDeleteSavedHike = useCallback(
    async (id: string) => {
      await deleteSavedHikeRecord(id);
      setSavedHikes((prev) => prev.filter((h) => h.id !== id));
      if (activeSavedHikeId === id) {
        setActiveSavedHikeId(null);
      }
      setStatusMessage('Deleted saved hike.');
    },
    [activeSavedHikeId]
  );

  // Keyboard shortcuts
  useEffect(() => {
    if (!activeViewpoint || replayOpen || saveModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT' || (e.target as HTMLElement)?.tagName === 'SELECT') {
        return;
      }
      if (e.code === 'Space' && activeViewpoint.source !== 'photo') {
        e.preventDefault();
        setIsPlaying((p) => !p);
      } else if (e.code === 'ArrowRight' && activeViewpoint.source !== 'photo') {
        setIsPlaying(false);
        setCurrentTime((t) => Math.min(activeViewpoint.durationSec, t + 0.4));
      } else if (e.code === 'ArrowLeft' && activeViewpoint.source !== 'photo') {
        setIsPlaying(false);
        setCurrentTime((t) => Math.max(0, t - 0.4));
      } else if (e.key.toLowerCase() === 'r') {
        setShowDemOverlay((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeViewpoint, replayOpen, saveModalOpen]);

  const compassMarkers = useMemo(
    () =>
      viewpointLookups.map(({ vp, angles }) => ({
        id: vp.id,
        label: vp.name,
        azimuthDeg: angles.azimuthDeg,
      })),
    [viewpointLookups]
  );

  // Show clean onboarding upload flow when no hike is loaded yet
  if (!activeViewpoint) {
    return (
      <OnboardingView
        importing={importing}
        importProgress={importProgress}
        statusMessage={statusMessage}
        localMedia={localMedia}
        loadingLocalMedia={loadingLocalMedia}
        savedHikes={savedHikes}
        onLoadSavedHike={handleLoadSavedHike}
        onDeleteSavedHike={handleDeleteSavedHike}
        onRefreshLocalMedia={handleRefreshLocalMedia}
        onImportLocalItems={handleImportLocalItems}
        onImportFiles={handleImportFiles}
        onLoadDemo={handleLoadDemo}
        onImportProjectJson={handleImportProjectJson}
      />
    );
  }

  const showRoutePane = !replayOpen && (workspaceView === 'route' || workspaceView === 'split');
  const showViewerPane = !replayOpen && (workspaceView === 'viewer' || workspaceView === 'split');
  const activeStopNum = stopNumberById.get(activeViewpoint.id);
  const terrainExaggeration = RELIEF_LEVELS[reliefIdx];

  return (
    <div className={`app-shell ${drawerOpen ? 'drawer-open' : ''}`}>
      {replayOpen && (
        <HikeReplayModal
          viewpoints={viewpoints}
          hikeRoute={hikeRoute}
          demField={demField}
          terrainExaggeration={terrainExaggeration}
          onClose={() => setReplayOpen(false)}
        />
      )}
      {saveModalOpen && (
        <div
          className="import-progress-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Save Hike"
          onClick={() => !savingHike && setSaveModalOpen(false)}
        >
          <div className="save-hike-modal" onClick={(e) => e.stopPropagation()}>
            <div className="save-hike-modal-top">
              <strong>{activeSavedHikeId ? 'Save Hike Changes' : 'Save Hike'}</strong>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setSaveModalOpen(false)}
                aria-label="Close save dialog"
              >
                <X size={15} />
              </button>
            </div>
            <label className="field-label" htmlFor="save-hike-name-input">
              Hike Name
            </label>
            <input
              id="save-hike-name-input"
              className="text-input"
              value={saveDraftName}
              onChange={(e) => setSaveDraftName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleConfirmSaveHike(false);
                if (e.key === 'Escape') setSaveModalOpen(false);
              }}
              autoFocus
            />
            <div className="save-hike-hint">
              Saves {viewpoints.length} stop{viewpoints.length === 1 ? '' : 's'}, repaired GPS,
              trail, pan tracking &amp; alignments so you can reopen instantly.
            </div>
            <div className="save-hike-actions">
              {activeSavedHikeId && (
                <button
                  type="button"
                  className="save-hike-btn"
                  disabled={savingHike}
                  onClick={() => handleConfirmSaveHike(true)}
                >
                  Save Copy
                </button>
              )}
              <button
                type="button"
                id="btn-confirm-save-hike"
                className="save-hike-btn primary"
                disabled={savingHike}
                onClick={() => handleConfirmSaveHike(false)}
              >
                <Save size={14} />
                {savingHike ? 'Saving…' : activeSavedHikeId ? 'Update' : 'Save Hike'}
              </button>
            </div>
          </div>
        </div>
      )}
      {importProgress && (
        <div className="import-progress-overlay" role="status" aria-live="polite">
          <div className="import-progress-card modal">
            <div className="import-progress-top">
              <strong className="import-progress-label">{importProgress.label}</strong>
              <span className="import-progress-pct">
                {Math.round(Math.max(0, Math.min(1, importProgress.fraction)) * 100)}%
              </span>
            </div>
            <div className="import-progress-track">
              <div
                className="import-progress-fill"
                style={{
                  width: `${Math.round(Math.max(0.02, Math.min(1, importProgress.fraction)) * 100)}%`,
                }}
              />
            </div>
            <div className="import-progress-detail">{importProgress.detail}</div>
          </div>
        </div>
      )}
      {/* Row 1: Solid non-overlapping App Header */}
      <header className="app-header">
        <div className="header-left">
          <button
            type="button"
            id="btn-new-hike"
            className="brand-mark-btn"
            onClick={handleResetToOnboarding}
            title="Start new hike / upload screen"
            aria-label="Back to upload screen"
          >
            <Home size={16} />
          </button>
          <div className="header-title-wrap">
            <h1 className="brand-title">
              {activeStopNum ? `#${activeStopNum} · ` : ''}
              {activeViewpoint.name}
            </h1>
            <span className="brand-sub">
              {Math.round(activeViewpoint.location.alt)} m · {viewpoints.length} stop
              {viewpoints.length === 1 ? '' : 's'}
            </span>
          </div>
        </div>

        {/* Desktop Workspace Switcher centered in header */}
        <div className="workspace-switcher desktop-only" role="tablist" aria-label="Workspace layout">
          <button
            type="button"
            id="btn-view-route"
            role="tab"
            aria-selected={workspaceView === 'route'}
            className={`ws-btn ${workspaceView === 'route' ? 'active' : ''}`}
            onClick={() => setWorkspaceView('route')}
          >
            <MapIcon size={14} />
            <span>3D Map</span>
          </button>
          <button
            type="button"
            id="btn-view-split"
            role="tab"
            aria-selected={workspaceView === 'split'}
            className={`ws-btn ${workspaceView === 'split' ? 'active' : ''}`}
            onClick={() => setWorkspaceView('split')}
          >
            <Columns2 size={14} />
            <span>Split</span>
          </button>
          <button
            type="button"
            id="btn-view-viewer"
            role="tab"
            aria-selected={workspaceView === 'viewer'}
            className={`ws-btn ${workspaceView === 'viewer' ? 'active' : ''}`}
            onClick={() => setWorkspaceView('viewer')}
          >
            <Eye size={14} />
            <span>Viewer</span>
          </button>
        </div>

        <div className="header-right">
          <button
            type="button"
            id="btn-open-replay"
            className="header-action-btn replay"
            onClick={() => {
              setIsPlaying(false);
              setDrawerOpen(false);
              setReplayOpen(true);
            }}
            title="Launch fullscreen cinematic hike replay"
          >
            <Film size={15} />
            <span>Replay</span>
          </button>
          <button
            type="button"
            id="btn-save-hike"
            className={`header-action-btn ${justSaved ? 'saved-ok' : ''}`}
            onClick={handleOpenSaveModal}
            title={activeSavedHikeName ? `Save changes to "${activeSavedHikeName}"` : 'Save hike'}
          >
            {justSaved ? <BookmarkCheck size={15} /> : <Save size={15} />}
            <span className="hide-xs">{justSaved ? 'Saved' : 'Save'}</span>
          </button>
          <button
            type="button"
            id="btn-open-calibrate"
            className={`header-action-btn ${drawerOpen && drawerTab === 'calibrate' ? 'active' : ''}`}
            onClick={() => {
              if (drawerOpen && drawerTab === 'calibrate') {
                setDrawerOpen(false);
              } else {
                setDrawerTab('calibrate');
                setDrawerOpen(true);
              }
            }}
            title="Align & calibrate stops"
          >
            <Sliders size={15} />
            <span className="hide-xs">Align</span>
          </button>
          <button
            type="button"
            id="btn-open-import"
            className="header-action-btn primary"
            onClick={() => {
              setDrawerTab('import');
              setDrawerOpen(true);
            }}
            title="Upload more hike photos or Pixel videos"
          >
            <Upload size={15} />
            <span>Add</span>
          </button>
        </div>
      </header>

      {/* Row 2: Slim Context Toolbar (zero overlap with map or video on portrait phones!) */}
      <div className="context-toolbar" aria-label="Map and viewer controls">
        {/* Mobile portrait Map / Viewer switcher */}
        <div className="segmented-inline mobile-only" role="tablist" aria-label="Mobile view switcher">
          <button
            type="button"
            id="btn-mobile-route"
            role="tab"
            aria-selected={workspaceView === 'route'}
            className={`seg-btn ${workspaceView === 'route' ? 'active' : ''}`}
            onClick={() => setWorkspaceView('route')}
          >
            <MapIcon size={13} />
            <span>3D Map</span>
          </button>
          <button
            type="button"
            id="btn-mobile-viewer"
            role="tab"
            aria-selected={workspaceView === 'viewer'}
            className={`seg-btn ${workspaceView === 'viewer' ? 'active' : ''}`}
            onClick={() => setWorkspaceView('viewer')}
          >
            <Eye size={13} />
            <span>Viewer</span>
          </button>
        </div>

        {showRoutePane && (
          <div className="toolbar-group">
            <div className="segmented-inline" role="group" aria-label="Map layer style">
              {(['hybrid', 'satellite', 'topo'] as MapLayerStyle[]).map((style) => (
                <button
                  key={style}
                  type="button"
                  id={`btn-map-style-${style}`}
                  className={`seg-btn ${mapStyle === style ? 'active' : ''}`}
                  onClick={() => setMapStyle(style)}
                >
                  {style === 'hybrid' ? 'Sat+Topo' : style === 'satellite' ? 'Sat' : 'Topo'}
                </button>
              ))}
            </div>

            <button
              type="button"
              id="btn-toggle-3d"
              className={`tb-chip ${is3D ? 'active' : ''}`}
              onClick={() => setIs3D((v) => !v)}
              title="Toggle 3D terrain relief"
            >
              <Layers size={13} />
              <span>{is3D ? '3D' : '2D'}</span>
            </button>

            {is3D && (
              <button
                type="button"
                id="btn-cycle-relief"
                className="tb-chip"
                onClick={() => setReliefIdx((i) => (i + 1) % RELIEF_LEVELS.length)}
                title="Cycle 3D mountain relief exaggeration"
              >
                <span>{terrainExaggeration.toFixed(1)}×</span>
              </button>
            )}

            <button
              type="button"
              id="btn-toggle-trails"
              className={`tb-chip ${snapToTrails ? 'active' : ''}`}
              onClick={() => setSnapToTrails((v) => !v)}
              title="Toggle OpenStreetMap walking trail route inference vs direct lines"
            >
              <Route size={13} />
              <span>{snapToTrails ? 'Trail' : 'Direct'}</span>
            </button>
          </div>
        )}

        {showViewerPane && (
          <div className="toolbar-group toolbar-group-right">
            <button
              type="button"
              id="btn-toggle-dem"
              className={`tb-chip ${showDemOverlay ? 'active' : ''}`}
              onClick={() => setShowDemOverlay((v) => !v)}
              title="Toggle elevation DEM ridge wireframe (R)"
            >
              <Layers size={13} />
              <span>DEM</span>
            </button>
            <button
              type="button"
              id="btn-toggle-peaks"
              className={`tb-chip ${showPeakLabels ? 'active' : ''}`}
              onClick={() => setShowPeakLabels((v) => !v)}
              title="Toggle named mountain peak labels"
            >
              <Mountain size={13} />
              <span>Peaks</span>
            </button>
            <button
              type="button"
              id="btn-toggle-pins"
              className={`tb-chip ${showViewpointPins ? 'active' : ''}`}
              onClick={() => setShowViewpointPins((v) => !v)}
              title="Toggle route stop jump pins"
            >
              <MapPin size={13} />
              <span>Pins</span>
            </button>
          </div>
        )}
      </div>

      {gpsWarning && (
        <div className="gps-warning-bar" role="alert">
          <AlertTriangle size={14} className="gps-warning-ic" />
          <span className="gps-warning-text">{gpsWarning}</span>
          {localMedia?.available && (
            <button
              type="button"
              className="gps-warning-btn"
              onClick={() => {
                setDrawerTab('import');
                setDrawerOpen(true);
              }}
            >
              Phone Camera
            </button>
          )}
          <button
            type="button"
            className="gps-warning-close"
            aria-label="Dismiss GPS warning"
            onClick={() => setGpsWarning(null)}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Row 3: Unobstructed Main Workspace + Slide-over Control Drawer */}
      <main className="app-main">
        <div className="workspace-panes">
          {showRoutePane && (
            <div className="route-pane">
              <HikeMap3D
                viewpoints={viewpoints}
                activeViewpoint={activeViewpoint}
                peaks={peaks}
                trailGraph={trailGraph}
                hikeRoute={hikeRoute}
                yawDeg={currentPose.yawDeg}
                hfovDeg={currentPose.hfovDeg}
                mapStyle={mapStyle}
                is3D={is3D}
                terrainExaggeration={terrainExaggeration}
                hoveredSample={hoveredSample}
                onSelectViewpoint={handleJumpToViewpoint}
              />

              <ElevationProfile
                hikeRoute={hikeRoute}
                activeViewpointId={activeViewpoint.id}
                onHoverSample={setHoveredSample}
                onSelectViewpoint={handleJumpToViewpoint}
              />
            </div>
          )}

          {showViewerPane && (
            <div className="viewer-pane">
              <div className="viewer-stage-wrap">
                <div className="viewer-compass-overlay">
                  <CompassTape
                    yawDeg={currentPose.yawDeg}
                    hfovDeg={currentPose.hfovDeg}
                    viewpointMarkers={compassMarkers}
                  />
                </div>

                <VideoPanViewport
                  ref={viewportRef}
                  viewpoint={activeViewpoint}
                  pose={currentPose}
                  horizon={horizonProfile}
                  viewpointPins={viewpointPins}
                  peakPins={peakPins}
                  currentTime={currentTime}
                  isPlaying={isPlaying}
                  playbackRate={PLAYBACK_SPEEDS[speedIdx]}
                  showDemOverlay={showDemOverlay}
                  showPeakLabels={showPeakLabels}
                  showViewpointPins={showViewpointPins}
                  interactionMode={interactionMode}
                  landmarkTargetName={landmarkTargetInfo?.name}
                  trackingProgress={trackingProgress}
                  onTimeUpdate={setCurrentTime}
                  onTogglePlay={setIsPlaying}
                  onAspectChange={setAspectRatio}
                  onJumpToViewpoint={handleJumpToViewpoint}
                  onAlignDrag={handleAlignDrag}
                  onLandmarkClick={handleLandmarkClick}
                  onCancelMode={() => setInteractionMode('view')}
                />
              </div>

              {/* Clean non-overlapping Playback (video) or Static Photo Alignment Footer */}
              <div className="viewer-footer">
                {activeViewpoint.source !== 'photo' ? (
                  <div className="player-controls-row">
                    <button
                      type="button"
                      id="btn-play-pause"
                      className="play-btn"
                      onClick={() => setIsPlaying((p) => !p)}
                      aria-label={isPlaying ? 'Pause video' : 'Play video'}
                    >
                      {isPlaying ? <Pause size={15} /> : <Play size={15} />}
                    </button>

                    <div className="scrubber-wrap">
                      <input
                        id="video-scrubber"
                        type="range"
                        className="scrubber-input"
                        min={0}
                        max={activeViewpoint.durationSec}
                        step={0.02}
                        value={currentTime}
                        onChange={(e) => {
                          setIsPlaying(false);
                          setCurrentTime(Number.parseFloat(e.target.value));
                        }}
                        aria-label="Scrub video timeline"
                      />
                      <div className="scrubber-ticks">
                        <span>{formatTime(currentTime)}</span>
                        <span className="hide-xs">
                          {activeViewpoint.source === 'video'
                            ? trackingProgress !== null
                              ? `Syncing pan direction (${Math.round(trackingProgress * 100)}%)…`
                              : activeViewpoint.motionTracked
                                ? 'Direction synced to video playback'
                                : 'Tap video to play/pause'
                            : 'Simulated mountain pan · tap to play/pause'}
                        </span>
                        <span>{formatTime(activeViewpoint.durationSec)}</span>
                      </div>
                    </div>

                    <button
                      type="button"
                      className="speed-pill"
                      onClick={() => setSpeedIdx((i) => (i + 1) % PLAYBACK_SPEEDS.length)}
                      title="Cycle video playback speed"
                    >
                      {PLAYBACK_SPEEDS[speedIdx]}×
                    </button>
                  </div>
                ) : (
                  <div className="photo-footer-row">
                    <span className="photo-mode-label">Static Photo</span>
                    <div className="photo-footer-actions">
                      <button
                        type="button"
                        className="tb-chip active"
                        onClick={handleRunAutoSkyline}
                        title="Automatically align photo heading & pitch to DEM mountain skyline"
                      >
                        <Sparkles size={12} />
                        <span>Auto-Align</span>
                      </button>
                      <button
                        type="button"
                        className={`tb-chip ${interactionMode === 'align' ? 'active' : ''}`}
                        onClick={() =>
                          setInteractionMode((m) => (m === 'align' ? 'view' : 'align'))
                        }
                        title="Drag DEM ridge lines to manually calibrate photo direction"
                      >
                        <Move size={12} />
                        <span>{interactionMode === 'align' ? 'Lock' : 'Adjust'}</span>
                      </button>
                    </div>
                  </div>
                )}

                <div className="telemetry-strip">
                  <div className="telemetry-group">
                    <span>
                      <Compass size={12} style={{ verticalAlign: '-1px', marginRight: 4 }} />
                      {currentPose.yawDeg.toFixed(0)}°
                    </span>
                    <span>P {currentPose.pitchDeg >= 0 ? '+' : ''}{currentPose.pitchDeg.toFixed(1)}°</span>
                    <span>FOV {currentPose.hfovDeg.toFixed(0)}°</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span className="telemetry-badge">
                      {demStatus === 'terrarium' ? 'Mapterhorn LiDAR' : 'Topo DEM'}
                    </span>
                    <button
                      type="button"
                      className="speed-pill"
                      onClick={() => {
                        setDrawerTab('viewpoints');
                        setDrawerOpen((o) => !o);
                      }}
                    >
                      Stops ({viewpoints.length})
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        <ControlDrawer
          open={drawerOpen}
          activeTab={drawerTab}
          viewpoints={viewpoints}
          stopNumberById={stopNumberById}
          activeViewpoint={activeViewpoint}
          peaks={peaks}
          interactionMode={interactionMode}
          landmarkTargetId={landmarkTargetId}
          demSource={demStatus}
          trackingProgress={trackingProgress}
          lastSkylineResult={lastSkylineResult}
          statusMessage={statusMessage}
          localMedia={localMedia}
          loadingLocalMedia={loadingLocalMedia}
          importing={importing}
          savedHikes={savedHikes}
          activeSavedHikeId={activeSavedHikeId}
          onLoadSavedHike={handleLoadSavedHike}
          onDeleteSavedHike={handleDeleteSavedHike}
          onClose={() => setDrawerOpen(false)}
          onTabChange={setDrawerTab}
          onSelectViewpoint={handleJumpToViewpoint}
          onDeleteViewpoint={handleDeleteViewpoint}
          onRefreshLocalMedia={handleRefreshLocalMedia}
          onImportLocalItems={handleImportLocalItems}
          onImportFiles={handleImportFiles}
          onUpdateViewpoint={handleUpdateViewpoint}
          onUpdateCalibration={handleUpdateCalibration}
          onRunMotionTrack={handleRunMotionTrack}
          onRunAutoSkyline={handleRunAutoSkyline}
          onSetInteractionMode={setInteractionMode}
          onSetLandmarkTargetId={setLandmarkTargetId}
          onExportProject={handleExportProject}
          onImportProjectJson={handleImportProjectJson}
        />
      </main>
    </div>
  );
}
