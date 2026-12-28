import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Columns2,
  Compass,
  Eye,
  Layers,
  Map as MapIcon,
  MapPin,
  Mountain,
  Pause,
  Play,
  Sliders,
  Upload,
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
  normalizeAngle360,
  projectDirectionToScreen,
  solveSinglePointCalibration,
} from './engine/geo';
import { extractMp4Metadata } from './engine/mp4Metadata';
import { extractPhotoExif } from './engine/exifMetadata';
import { trackVideoPanMotion } from './engine/motionTracker';
import { extractSkylineFromImageData, matchSkylineToHorizon } from './engine/skylineMatcher';
import {
  createGranCanariaDemoTrailGraph,
  fetchOsmTrailGraph,
  reconstructHikeRoute,
} from './engine/trailRouter';
import { CompassTape } from './components/CompassTape';
import { TopoMinimap } from './components/TopoMinimap';
import {
  VideoPanViewport,
  type InteractionMode,
  type VideoPanViewportHandle,
} from './components/VideoPanViewport';
import { ControlDrawer, type DrawerTab } from './components/ControlDrawer';
import { HikeMap3D } from './components/HikeMap3D';
import { ElevationProfile } from './components/ElevationProfile';

const PLAYBACK_SPEEDS = [0.25, 0.5, 1, 1.5];

function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${mins}:${rem.toString().padStart(2, '0')}`;
}

function probeVideoDimensions(url: string): Promise<{ duration: number; width: number; height: number }> {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    v.src = url;
    v.preload = 'metadata';
    v.muted = true;
    v.onloadedmetadata = () => {
      resolve({
        duration: Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 12,
        width: v.videoWidth || 1920,
        height: v.videoHeight || 1080,
      });
      v.src = '';
    };
    v.onerror = () => {
      resolve({ duration: 12, width: 1920, height: 1080 });
      v.src = '';
    };
  });
}

function probeImageDimensions(url: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth || 4000, height: img.naturalHeight || 3000 });
    img.onerror = () => resolve({ width: 4000, height: 3000 });
    img.src = url;
  });
}

export default function App() {
  const viewportRef = useRef<VideoPanViewportHandle | null>(null);

  const [viewpoints, setViewpoints] = useState<Viewpoint[]>(GRAN_CANARIA_DEMO_VIEWPOINTS);
  const [activeId, setActiveId] = useState<string>(GRAN_CANARIA_DEMO_VIEWPOINTS[0].id);
  const [peaks, setPeaks] = useState<Peak[]>(GRAN_CANARIA_PEAKS);

  // Workspace view: 'split' on wide desktop, 'route' on narrow mobile screens
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>(() =>
    typeof window !== 'undefined' && window.innerWidth >= 1060 ? 'split' : 'route'
  );
  const [mapStyle, setMapStyle] = useState<MapLayerStyle>('hybrid');
  const [snapToTrails, setSnapToTrails] = useState<boolean>(true);
  const [hoveredSample, setHoveredSample] = useState<ElevationSample | null>(null);

  const [currentTime, setCurrentTime] = useState<number>(4.8);
  const [isPlaying, setIsPlaying] = useState<boolean>(true);
  const [speedIdx, setSpeedIdx] = useState<number>(1); // 0.5x gentle cinematic pan
  const [aspectRatio, setAspectRatio] = useState<number>(16 / 9);

  const [showDemOverlay, setShowDemOverlay] = useState<boolean>(true);
  const [showPeakLabels, setShowPeakLabels] = useState<boolean>(true);
  const [showViewpointPins, setShowViewpointPins] = useState<boolean>(true);

  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('viewpoints');
  const [interactionMode, setInteractionMode] = useState<InteractionMode>('scrub');
  const [landmarkTargetId, setLandmarkTargetId] = useState<string>('vp:vp-pico-nieves');

  const [demField, setDemField] = useState<ElevationField>(() => createGranCanariaSyntheticDem());
  const [demStatus, setDemStatus] = useState<'terrarium' | 'synthetic-gc' | 'loading'>('synthetic-gc');
  const [trailGraph, setTrailGraph] = useState<TrailGraph>(() => createGranCanariaDemoTrailGraph());
  const [trackingProgress, setTrackingProgress] = useState<number | null>(null);
  const [lastSkylineResult, setLastSkylineResult] = useState<SkylineMatchResult | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const activeViewpoint = useMemo(
    () => viewpoints.find((v) => v.id === activeId) ?? viewpoints[0],
    [viewpoints, activeId]
  );

  const activeLat = activeViewpoint.location.lat;
  const activeLon = activeViewpoint.location.lon;

  // Load real Terrarium DEM elevation tiles & OSM peaks for the active viewpoint's location
  useEffect(() => {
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
  const stopSignature = useMemo(
    () => viewpoints.map((v) => `${v.id}:${v.location.lat.toFixed(4)},${v.location.lon.toFixed(4)}`).join('|'),
    [viewpoints]
  );

  useEffect(() => {
    let cancelled = false;
    fetchOsmTrailGraph(viewpoints).then((graph) => {
      if (!cancelled) setTrailGraph(graph);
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
  const horizonProfile: HorizonProfile = useMemo(() => {
    return computeHorizonProfile(demField, activeViewpoint.location, activeViewpoint.cameraHeightM, {
      stepDeg: 0.5,
      maxDistanceM: 36000,
    });
  }, [demField, activeViewpoint.location, activeViewpoint.cameraHeightM]);

  // Evaluate live 3D camera pose at current video timestamp (fixed yaw for still photos)
  const currentPose = useMemo(() => {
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
  }, [activeViewpoint.source, activeViewpoint.calibration, activeViewpoint.durationSec, currentTime, aspectRatio]);

  // Precompute look angles + DEM line-of-sight visibility for all other stops along the walk
  const viewpointLookups = useMemo(() => {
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

  // Project other stops into live 2D screen coordinates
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

  // Precompute look angles + DEM visibility for surrounding peaks
  const peakLookups = useMemo(() => {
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

  // Update helpers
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

  // Jump from current viewpoint to another viewpoint — auto-seek video to look back toward origin!
  const handleJumpToViewpoint = useCallback(
    (targetId: string, openViewer = false) => {
      const target = viewpoints.find((v) => v.id === targetId);
      if (!target) return;

      if (target.source !== 'photo') {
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
      setInteractionMode('scrub');
      setLastSkylineResult(null);

      if (openViewer && workspaceView === 'route') {
        setWorkspaceView(window.innerWidth >= 1060 ? 'split' : 'viewer');
      }
      setStatusMessage(`Viewing #${stopNumberById.get(target.id) ?? ''} ${target.name}`);
    },
    [viewpoints, activeViewpoint, workspaceView, stopNumberById]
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

      setStatusMessage(`Extracting GPS & EXIF metadata from ${list.length} file${list.length > 1 ? 's' : ''}…`);
      const added: Viewpoint[] = [];

      for (const file of list) {
        const isVideo = file.type.startsWith('video/') || /\.(mp4|mov|m4v|webm)$/i.test(file.name);
        const objectUrl = URL.createObjectURL(file);
        const baseName = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');

        if (isVideo) {
          const [meta, dims] = await Promise.all([
            extractMp4Metadata(file).catch(() => ({} as Awaited<ReturnType<typeof extractMp4Metadata>>)),
            probeVideoDimensions(objectUrl),
          ]);

          const hasGps = Boolean(meta.location);
          const loc = meta.location ?? { ...activeViewpoint.location };

          if (hasGps && (!loc.alt || Math.abs(loc.alt) < 1)) {
            const field = await loadElevationField(loc.lat, loc.lon, 11, 1);
            loc.alt = Math.round(field.sampleElevation(loc.lat, loc.lon));
          }

          added.push({
            id: `vp-vid-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name: baseName,
            subtitle: hasGps ? 'Pixel Video · GPS extracted' : 'Video Pan · set GPS in Peaks tab',
            location: loc,
            cameraHeightM: 1.7,
            source: 'video',
            videoUrl: objectUrl,
            fileName: file.name,
            durationSec: meta.durationSec && meta.durationSec > 0 ? meta.durationSec : dims.duration,
            width: dims.width,
            height: dims.height,
            recordedAt: meta.creationTime ?? new Date(file.lastModified).toISOString(),
            gpsSource: hasGps ? 'mp4-metadata' : 'manual',
            motionTracked: false,
            calibration: {
              startYawDeg: 0,
              basePitchDeg: 0,
              rollDeg: 0,
              hfovDeg: 67,
              panRateScale: 1,
              linearSweepDeg: 140,
              keyframes: [],
              calibratedBy: 'default',
            },
          });
        } else {
          const [exif, dims] = await Promise.all([
            extractPhotoExif(file).catch(() => ({} as Awaited<ReturnType<typeof extractPhotoExif>>)),
            probeImageDimensions(objectUrl),
          ]);

          const hasGps = Boolean(exif.location);
          const loc = exif.location ?? { ...activeViewpoint.location };

          if (hasGps && (!loc.alt || Math.abs(loc.alt) < 1)) {
            const field = await loadElevationField(loc.lat, loc.lon, 11, 1);
            loc.alt = Math.round(field.sampleElevation(loc.lat, loc.lon));
          }

          added.push({
            id: `vp-img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name: baseName,
            subtitle: hasGps
              ? `Photo${exif.headingDeg !== undefined ? ` · Compass ${Math.round(exif.headingDeg)}°` : ' · EXIF GPS'}`
              : 'Photo · set GPS in Peaks tab',
            location: loc,
            cameraHeightM: 1.7,
            source: 'photo',
            imageUrl: objectUrl,
            fileName: file.name,
            durationSec: 1,
            width: dims.width,
            height: dims.height,
            recordedAt: exif.creationTime ?? new Date(file.lastModified).toISOString(),
            gpsSource: hasGps ? 'exif-metadata' : 'manual',
            motionTracked: true,
            calibration: {
              startYawDeg: exif.headingDeg ?? 0,
              basePitchDeg: 0,
              rollDeg: 0,
              hfovDeg: exif.hfovDeg ?? 67,
              panRateScale: 1,
              linearSweepDeg: 0,
              keyframes: [],
              calibratedBy: exif.headingDeg !== undefined ? 'exif-compass' : 'default',
            },
          });
        }
      }

      // If user drops 2+ geotagged files of their own hike, replace demo stops cleanly so the route is purely their hike!
      const userGeotagged = added.filter((v) => v.gpsSource === 'mp4-metadata' || v.gpsSource === 'exif-metadata');
      setViewpoints((prev) => {
        const onlyDemos = prev.every((v) => v.source === 'demo');
        if (onlyDemos && userGeotagged.length >= 2) {
          return added;
        }
        return [...added, ...prev];
      });

      setActiveId(added[0].id);
      setCurrentTime(0);
      setIsPlaying(false);
      setShowDemOverlay(true);
      setDrawerOpen(true);
      setDrawerTab('calibrate');

      setStatusMessage(
        userGeotagged.length > 0
          ? `Imported ${added.length} stop${added.length > 1 ? 's' : ''} (${userGeotagged.length} geotagged). Route updated on 3D map — align skyline or click stops along the trail.`
          : `Imported ${added.length} file${added.length > 1 ? 's' : ''} without embedded GPS. Enter coordinates in the Peaks tab to plot them on the trail.`
      );
    },
    [activeViewpoint.location]
  );

  // Run optical motion tracking across the active real video pan
  const handleRunMotionTrack = useCallback(async () => {
    if (activeViewpoint.source !== 'video' || !activeViewpoint.videoUrl) return;
    setTrackingProgress(0.02);
    setStatusMessage('Tracking frame-to-frame pan motion across your Pixel video…');
    try {
      const res = await trackVideoPanMotion(activeViewpoint.videoUrl, activeViewpoint.calibration.hfovDeg, {
        onProgress: (p) => setTrackingProgress(p),
      });
      handleUpdateCalibration(activeViewpoint.id, {
        keyframes: res.keyframes,
        linearSweepDeg: res.totalSweepDeg,
        panRateScale: 1,
      });
      handleUpdateViewpoint(activeViewpoint.id, { motionTracked: true });
      setStatusMessage(
        `Tracked ${res.keyframes.length} keyframes · detected ${res.totalSweepDeg > 0 ? '+' : ''}${res.totalSweepDeg.toFixed(1)}° pan sweep.`
      );
    } catch (err) {
      setStatusMessage(`Motion tracking failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
    } finally {
      setTrackingProgress(null);
    }
  }, [activeViewpoint, handleUpdateCalibration, handleUpdateViewpoint]);

  // Run automatic DEM skyline alignment on the current video/photo/demo frame
  const handleRunAutoSkyline = useCallback(() => {
    const img = viewportRef.current?.captureFrameImageData(320);
    if (!img) {
      setStatusMessage('Switch to Split or Peak Viewer so the current frame is visible for skyline matching.');
      return;
    }

    const skylineY = extractSkylineFromImageData(img, 96);
    const relYaw = currentPose.yawDeg - activeViewpoint.calibration.startYawDeg;
    const relPitch = currentPose.pitchDeg - activeViewpoint.calibration.basePitchDeg;

    const match = matchSkylineToHorizon(
      skylineY,
      horizonProfile,
      { hfovDeg: activeViewpoint.calibration.hfovDeg, aspectRatio },
      relYaw,
      relPitch
    );

    setLastSkylineResult(match);
    handleUpdateCalibration(activeViewpoint.id, {
      startYawDeg: match.startYawDeg,
      basePitchDeg: match.basePitchDeg,
      calibratedBy: 'skyline',
    });
    setShowDemOverlay(true);
    setStatusMessage(
      `Skyline aligned (${Math.round(match.confidence * 100)}% confidence, ${match.meanErrorDeg.toFixed(2)}° avg ridge error). Drag the green contour to fine-tune.`
    );
  }, [activeViewpoint, currentPose, horizonProfile, aspectRatio, handleUpdateCalibration]);

  // Direct drag-to-align handler on viewport
  const handleAlignDrag = useCallback(
    (dYawDeg: number, dPitchDeg: number) => {
      handleUpdateCalibration(activeViewpoint.id, {
        startYawDeg: normalizeAngle360(activeViewpoint.calibration.startYawDeg + dYawDeg),
        basePitchDeg: Math.max(-40, Math.min(40, activeViewpoint.calibration.basePitchDeg + dPitchDeg)),
        calibratedBy: 'manual',
      });
    },
    [activeViewpoint.id, activeViewpoint.calibration.startYawDeg, activeViewpoint.calibration.basePitchDeg, handleUpdateCalibration]
  );

  // Resolve currently chosen landmark target for click-to-calibrate
  const landmarkTargetInfo = useMemo(() => {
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
  }, [landmarkTargetId, viewpoints, peaks, activeViewpoint.id]);

  const handleLandmarkClick = useCallback(
    (nx: number, ny: number) => {
      if (!landmarkTargetInfo) return;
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
      setInteractionMode('scrub');
      setShowDemOverlay(true);
      setStatusMessage(`Locked ${landmarkTargetInfo.name} (${targetAngles.azimuthDeg.toFixed(1)}°) to clicked pixel!`);
    },
    [landmarkTargetInfo, activeViewpoint, currentPose, handleUpdateCalibration]
  );

  // Export & Import JSON calibration tour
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
      setStatusMessage(`Loaded ${parsed.viewpoints.length} hike stops from ${file.name}`);
    } catch {
      setStatusMessage('Could not parse project JSON file.');
    }
  }, []);

  const handleDeleteViewpoint = useCallback(
    (id: string) => {
      setViewpoints((prev) => {
        if (prev.length <= 1) return prev;
        const target = prev.find((v) => v.id === id);
        if (target?.videoUrl) URL.revokeObjectURL(target.videoUrl);
        if (target?.imageUrl) URL.revokeObjectURL(target.imageUrl);
        const next = prev.filter((v) => v.id !== id);
        if (id === activeId) {
          setActiveId(next[0].id);
          setCurrentTime(0);
        }
        return next;
      });
    },
    [activeId]
  );

  // Keyboard shortcuts
  useEffect(() => {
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
  }, [activeViewpoint.durationSec, activeViewpoint.source]);

  const compassMarkers = useMemo(
    () =>
      viewpointLookups.map(({ vp, angles }) => ({
        id: vp.id,
        label: vp.name,
        azimuthDeg: angles.azimuthDeg,
      })),
    [viewpointLookups]
  );

  const showRoutePane = workspaceView === 'route' || workspaceView === 'split';
  const showViewerPane = workspaceView === 'viewer' || workspaceView === 'split';
  const activeStopNum = stopNumberById.get(activeViewpoint.id);

  return (
    <div
      className={`app-shell ${drawerOpen ? 'drawer-open' : ''} ${workspaceView === 'split' ? 'split-mode' : ''}`}
    >
      <main className="app-main">
        <div className="viewport-column">
          <header className="top-bar">
            <div className="brand-cluster">
              <div className="brand-mark" aria-hidden="true">
                <Mountain size={17} />
              </div>
              <div className="brand-text">
                <h1 className="brand-title">
                  PeakPan · {activeStopNum ? `#${activeStopNum} ` : ''}
                  {activeViewpoint.name}
                </h1>
                <span className="brand-sub">
                  {Math.round(activeViewpoint.location.alt)} m · {activeViewpoint.location.lat.toFixed(4)}°N,{' '}
                  {Math.abs(activeViewpoint.location.lon).toFixed(4)}°W
                </span>
              </div>
            </div>

            <div className="workspace-switcher" role="tablist" aria-label="Workspace layout">
              <button
                type="button"
                id="btn-view-route"
                role="tab"
                aria-selected={workspaceView === 'route'}
                className={`ws-btn ${workspaceView === 'route' ? 'active' : ''}`}
                onClick={() => setWorkspaceView('route')}
              >
                <MapIcon size={14} />
                <span>3D Route</span>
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
                <span>Peak Viewer</span>
              </button>
            </div>

            {workspaceView === 'viewer' && (
              <CompassTape
                yawDeg={currentPose.yawDeg}
                hfovDeg={currentPose.hfovDeg}
                viewpointMarkers={compassMarkers}
              />
            )}

            <nav className="hud-actions" aria-label="Viewer overlays and tools">
              {showViewerPane && (
                <>
                  <button
                    type="button"
                    id="btn-toggle-dem"
                    className={`hud-btn ${showDemOverlay ? 'active' : ''}`}
                    onClick={() => setShowDemOverlay((v) => !v)}
                    title="Toggle elevation DEM ridge wireframe (R)"
                  >
                    <Layers size={15} />
                    <span>DEM</span>
                  </button>
                  <button
                    type="button"
                    id="btn-toggle-peaks"
                    className={`hud-btn ${showPeakLabels ? 'active' : ''}`}
                    onClick={() => setShowPeakLabels((v) => !v)}
                    title="Toggle named mountain peak labels"
                  >
                    <Mountain size={15} />
                    <span>Peaks</span>
                  </button>
                  <button
                    type="button"
                    id="btn-toggle-pins"
                    className={`hud-btn ${showViewpointPins ? 'active' : ''}`}
                    onClick={() => setShowViewpointPins((v) => !v)}
                    title="Toggle route stop jump pins"
                  >
                    <MapPin size={15} />
                    <span>Pins</span>
                  </button>
                </>
              )}
              <button
                type="button"
                id="btn-open-calibrate"
                className={`hud-btn ${drawerOpen && drawerTab === 'calibrate' ? 'active' : ''}`}
                onClick={() => {
                  if (drawerOpen && drawerTab === 'calibrate') {
                    setDrawerOpen(false);
                  } else {
                    setDrawerTab('calibrate');
                    setDrawerOpen(true);
                  }
                }}
              >
                <Sliders size={15} />
                <span>Align</span>
              </button>
              <button
                type="button"
                id="btn-open-import"
                className="hud-btn primary"
                onClick={() => {
                  setDrawerTab('import');
                  setDrawerOpen(true);
                }}
              >
                <Upload size={15} />
                <span>Import</span>
              </button>
            </nav>
          </header>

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
                  snapToTrails={snapToTrails}
                  hoveredSample={hoveredSample}
                  onChangeMapStyle={setMapStyle}
                  onToggleSnapToTrails={() => setSnapToTrails((v) => !v)}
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
                  onTimeUpdate={setCurrentTime}
                  onTogglePlay={setIsPlaying}
                  onAspectChange={setAspectRatio}
                  onJumpToViewpoint={handleJumpToViewpoint}
                  onAlignDrag={handleAlignDrag}
                  onLandmarkClick={handleLandmarkClick}
                  onCancelMode={() => setInteractionMode('scrub')}
                />

                <div className="bottom-dock">
                  <div className="player-bar">
                    {activeViewpoint.source !== 'photo' ? (
                      <div className="player-controls-row">
                        <button
                          type="button"
                          id="btn-play-pause"
                          className="play-btn"
                          onClick={() => setIsPlaying((p) => !p)}
                          aria-label={isPlaying ? 'Pause pan' : 'Play pan'}
                        >
                          {isPlaying ? <Pause size={16} /> : <Play size={16} />}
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
                            aria-label="Scrub video pan timeline"
                          />
                          <div className="scrubber-ticks">
                            <span>{formatTime(currentTime)}</span>
                            <span>Drag left/right to pan · click any stop pin to jump</span>
                            <span>{formatTime(activeViewpoint.durationSec)}</span>
                          </div>
                        </div>

                        <button
                          type="button"
                          className="speed-pill"
                          onClick={() => setSpeedIdx((i) => (i + 1) % PLAYBACK_SPEEDS.length)}
                          title="Cycle pan playback speed"
                        >
                          {PLAYBACK_SPEEDS[speedIdx]}×
                        </button>
                      </div>
                    ) : (
                      <div className="scrubber-ticks" style={{ paddingBottom: 2 }}>
                        <span>Still Photo · Drag on image to align green DEM ridges to the mountains</span>
                      </div>
                    )}

                    <div className="telemetry-strip">
                      <div className="telemetry-group">
                        <span>
                          <Compass size={12} style={{ verticalAlign: '-1px', marginRight: 4 }} />
                          HDG {currentPose.yawDeg.toFixed(1)}°
                        </span>
                        <span>PITCH {currentPose.pitchDeg >= 0 ? '+' : ''}{currentPose.pitchDeg.toFixed(1)}°</span>
                        <span>FOV {currentPose.hfovDeg.toFixed(0)}°</span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span className="telemetry-badge">
                          {demStatus === 'terrarium'
                            ? 'Live Terrarium DEM'
                            : demStatus === 'loading'
                              ? 'Fetching DEM…'
                              : 'Gran Canaria DEM'}
                        </span>
                        <button
                          type="button"
                          className="speed-pill"
                          onClick={() => {
                            setDrawerTab('viewpoints');
                            setDrawerOpen((o) => !o);
                          }}
                        >
                          {viewpoints.length} Stops
                        </button>
                      </div>
                    </div>
                  </div>

                  {workspaceView === 'viewer' && (
                    <TopoMinimap
                      viewpoints={viewpoints}
                      activeViewpoint={activeViewpoint}
                      peaks={peaks}
                      yawDeg={currentPose.yawDeg}
                      hfovDeg={currentPose.hfovDeg}
                      onSelectViewpoint={handleJumpToViewpoint}
                    />
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        <ControlDrawer
          open={drawerOpen}
          activeTab={drawerTab}
          viewpoints={viewpoints}
          activeViewpoint={activeViewpoint}
          peaks={peaks}
          interactionMode={interactionMode}
          landmarkTargetId={landmarkTargetId}
          demSource={demStatus}
          trackingProgress={trackingProgress}
          lastSkylineResult={lastSkylineResult}
          statusMessage={statusMessage}
          onClose={() => setDrawerOpen(false)}
          onTabChange={setDrawerTab}
          onSelectViewpoint={handleJumpToViewpoint}
          onDeleteViewpoint={handleDeleteViewpoint}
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
