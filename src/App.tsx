import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Compass,
  Layers,
  MapPin,
  Mountain,
  Pause,
  Play,
  Sliders,
  Upload,
} from 'lucide-react';
import type {
  HorizonProfile,
  Peak,
  ProjectedPin,
  SkylineMatchResult,
  VideoCalibration,
  Viewpoint,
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
import { trackVideoPanMotion } from './engine/motionTracker';
import { extractSkylineFromImageData, matchSkylineToHorizon } from './engine/skylineMatcher';
import { CompassTape } from './components/CompassTape';
import { TopoMinimap } from './components/TopoMinimap';
import {
  VideoPanViewport,
  type InteractionMode,
  type VideoPanViewportHandle,
} from './components/VideoPanViewport';
import { ControlDrawer, type DrawerTab } from './components/ControlDrawer';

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

export default function App() {
  const viewportRef = useRef<VideoPanViewportHandle | null>(null);

  const [viewpoints, setViewpoints] = useState<Viewpoint[]>(GRAN_CANARIA_DEMO_VIEWPOINTS);
  const [activeId, setActiveId] = useState<string>(GRAN_CANARIA_DEMO_VIEWPOINTS[0].id);
  const [peaks, setPeaks] = useState<Peak[]>(GRAN_CANARIA_PEAKS);

  const [currentTime, setCurrentTime] = useState<number>(4.8);
  const [isPlaying, setIsPlaying] = useState<boolean>(true);
  const [speedIdx, setSpeedIdx] = useState<number>(1); // 0.5x gentle cinematic mountain pan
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

  // Compute 360-degree DEM horizon & layered ridges whenever active viewpoint or DEM changes
  const horizonProfile: HorizonProfile = useMemo(() => {
    return computeHorizonProfile(demField, activeViewpoint.location, activeViewpoint.cameraHeightM, {
      stepDeg: 0.5,
      maxDistanceM: 36000,
    });
  }, [demField, activeViewpoint.location, activeViewpoint.cameraHeightM]);

  // Evaluate live 3D camera pose at current video timestamp
  const currentPose = useMemo(
    () =>
      evaluateCameraPose(
        activeViewpoint.calibration,
        currentTime,
        activeViewpoint.durationSec,
        aspectRatio
      ),
    [activeViewpoint.calibration, activeViewpoint.durationSec, currentTime, aspectRatio]
  );

  // Precompute look angles + DEM line-of-sight visibility for all other viewpoints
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

  // Project other viewpoints into live 2D screen coordinates
  const viewpointPins: ProjectedPin[] = useMemo(() => {
    return viewpointLookups.map(({ vp, angles, los }) => {
      const proj = projectDirectionToScreen(angles.azimuthDeg, angles.elevationDeg, currentPose);
      return {
        id: `pin-${vp.id}`,
        kind: 'viewpoint',
        label: vp.name,
        subtitle: vp.subtitle,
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
  }, [viewpointLookups, currentPose]);

  // Precompute look angles + DEM visibility for surrounding peaks (excluding peaks colocated with viewpoints)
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
        // Avoid duplicate label right on top of a viewpoint pin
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

  // Jump from current viewpoint to another viewpoint — auto-seek to look back toward origin!
  const handleJumpToViewpoint = useCallback(
    (targetId: string) => {
      const target = viewpoints.find((v) => v.id === targetId);
      if (!target) return;

      const backLook = computeLookAngles(target.location, activeViewpoint.location);
      const bestTime = findBestTimeForAzimuth(
        target.calibration,
        target.durationSec,
        backLook.azimuthDeg
      );

      setActiveId(target.id);
      setCurrentTime(bestTime);
      setInteractionMode('scrub');
      setLastSkylineResult(null);
      setStatusMessage(
        `Jumped to ${target.name} · seeking to ${Math.round(backLook.azimuthDeg)}° looking back toward ${activeViewpoint.name}`
      );
    },
    [viewpoints, activeViewpoint]
  );

  // Import real Google Pixel MP4/MOV video pans
  const handleImportFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files).filter((f) => f.type.startsWith('video/') || /\.(mp4|mov|m4v|webm)$/i.test(f.name));
      if (list.length === 0) {
        setStatusMessage('Please select MP4 or MOV video files.');
        return;
      }

      setStatusMessage(`Reading metadata from ${list.length} video file${list.length > 1 ? 's' : ''}…`);
      const added: Viewpoint[] = [];

      for (const file of list) {
        const videoUrl = URL.createObjectURL(file);
        const [meta, dims] = await Promise.all([
          extractMp4Metadata(file).catch(() => ({} as Awaited<ReturnType<typeof extractMp4Metadata>>)),
          probeVideoDimensions(videoUrl),
        ]);

        const baseName = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
        const hasGps = Boolean(meta.location);
        const loc = meta.location ?? {
          // Default to Gran Canaria summit center so user can immediately tweak coordinates
          lat: activeViewpoint.location.lat,
          lon: activeViewpoint.location.lon,
          alt: activeViewpoint.location.alt,
        };

        // If MP4 had lat/lon but alt=0, sample DEM elevation automatically!
        if (hasGps && (!loc.alt || Math.abs(loc.alt) < 1)) {
          const field = await loadElevationField(loc.lat, loc.lon, 11, 1);
          loc.alt = Math.round(field.sampleElevation(loc.lat, loc.lon));
        }

        const newVp: Viewpoint = {
          id: `vp-user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: baseName,
          subtitle: hasGps
            ? `Pixel MP4 · GPS auto-extracted`
            : `Video Pan · set GPS in Peaks tab`,
          location: loc,
          cameraHeightM: 1.7,
          source: 'video',
          videoUrl,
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
            hfovDeg: 67, // Pixel 1x standard video HFOV
            panRateScale: 1,
            linearSweepDeg: 140,
            keyframes: [],
            calibratedBy: 'default',
          },
        };
        added.push(newVp);
      }

      setViewpoints((prev) => [...added, ...prev]);
      setActiveId(added[0].id);
      setCurrentTime(0);
      setIsPlaying(false);
      setShowDemOverlay(true);
      setDrawerOpen(true);
      setDrawerTab('calibrate');

      const gpsCount = added.filter((v) => v.gpsSource === 'mp4-metadata').length;
      setStatusMessage(
        gpsCount > 0
          ? `Imported ${added.length} video${added.length > 1 ? 's' : ''} (${gpsCount} with Pixel GPS extracted!). Run Track Optical Pan Curve or Auto-Align Skyline below.`
          : `Imported ${added.length} video${added.length > 1 ? 's' : ''}. No GPS atom found in MP4 header—enter coordinates in the Peaks tab, then align to the DEM skyline.`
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
        `Tracked ${res.keyframes.length} keyframes · detected ${res.totalSweepDeg > 0 ? '+' : ''}${res.totalSweepDeg.toFixed(1)}° pan sweep (max pitch shift ${res.maxPitchDeltaDeg.toFixed(1)}°).`
      );
    } catch (err) {
      setStatusMessage(`Motion tracking failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
    } finally {
      setTrackingProgress(null);
    }
  }, [activeViewpoint, handleUpdateCalibration, handleUpdateViewpoint]);

  // Run automatic DEM skyline alignment on the current video/demo frame
  const handleRunAutoSkyline = useCallback(() => {
    const img = viewportRef.current?.captureFrameImageData(320);
    if (!img) {
      setStatusMessage('Could not capture current video frame for skyline matching.');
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
      `Skyline aligned (${Math.round(match.confidence * 100)}% confidence, ${match.meanErrorDeg.toFixed(2)}° avg ridge error). Drag the green contour to fine-tune if needed.`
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
      setStatusMessage(
        `Locked ${landmarkTargetInfo.name} (${targetAngles.azimuthDeg.toFixed(1)}°) to clicked pixel!`
      );
    },
    [landmarkTargetInfo, activeViewpoint, currentPose, handleUpdateCalibration]
  );

  // Export & Import JSON calibration tour
  const handleExportProject = useCallback(() => {
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      viewpoints: viewpoints.map((vp) => ({ ...vp, videoUrl: undefined })),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'peakpan-tour.json';
    a.click();
    URL.revokeObjectURL(url);
    setStatusMessage('Exported calibrated viewpoint metadata to peakpan-tour.json');
  }, [viewpoints]);

  const handleImportProjectJson = useCallback(async (file: File) => {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as { viewpoints?: Viewpoint[] };
      if (!Array.isArray(parsed.viewpoints) || parsed.viewpoints.length === 0) {
        throw new Error('No viewpoints array found');
      }
      setViewpoints((prev) => {
        // Re-link any already-loaded local video URLs by matching fileName
        const byName = new Map(prev.filter((v) => v.fileName && v.videoUrl).map((v) => [v.fileName!, v.videoUrl!]));
        return parsed.viewpoints!.map((vp) => ({
          ...vp,
          videoUrl: vp.fileName ? byName.get(vp.fileName) : vp.videoUrl,
          source: vp.fileName && byName.has(vp.fileName) ? 'video' : vp.source === 'video' ? 'demo' : 'demo',
        }));
      });
      setActiveId(parsed.viewpoints[0].id);
      setStatusMessage(`Loaded ${parsed.viewpoints.length} viewpoints from ${file.name}`);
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
      if (e.code === 'Space') {
        e.preventDefault();
        setIsPlaying((p) => !p);
      } else if (e.code === 'ArrowRight') {
        setIsPlaying(false);
        setCurrentTime((t) => Math.min(activeViewpoint.durationSec, t + 0.4));
      } else if (e.code === 'ArrowLeft') {
        setIsPlaying(false);
        setCurrentTime((t) => Math.max(0, t - 0.4));
      } else if (e.key.toLowerCase() === 'r') {
        setShowDemOverlay((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeViewpoint.durationSec]);

  const compassMarkers = useMemo(
    () =>
      viewpointLookups.map(({ vp, angles }) => ({
        id: vp.id,
        label: vp.name,
        azimuthDeg: angles.azimuthDeg,
      })),
    [viewpointLookups]
  );

  return (
    <div className={`app-shell ${drawerOpen ? 'drawer-open' : ''}`}>
      <main className="app-main">
        <div className="viewport-column">
          <header className="top-bar">
            <div className="brand-cluster">
              <div className="brand-mark" aria-hidden="true">
                <Mountain size={17} />
              </div>
              <div className="brand-text">
                <h1 className="brand-title">PeakPan · {activeViewpoint.name}</h1>
                <span className="brand-sub">
                  {Math.round(activeViewpoint.location.alt)} m · {activeViewpoint.location.lat.toFixed(4)}°N,{' '}
                  {Math.abs(activeViewpoint.location.lon).toFixed(4)}°W
                </span>
              </div>
            </div>

            <CompassTape
              yawDeg={currentPose.yawDeg}
              hfovDeg={currentPose.hfovDeg}
              viewpointMarkers={compassMarkers}
            />

            <nav className="hud-actions" aria-label="Viewer overlays and tools">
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
                title="Toggle viewpoint jump pins"
              >
                <MapPin size={15} />
                <span>Pins</span>
              </button>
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

          {/* Bottom Floating Dock (Playback + Telemetry + Topo Radar Minimap) */}
          <div className="bottom-dock">
            <div className="player-bar">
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
                    <span>Drag video left/right to pan · click any orange pin to jump</span>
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
                    {viewpoints.length} Viewpoints
                  </button>
                </div>
              </div>
            </div>

            <TopoMinimap
              viewpoints={viewpoints}
              activeViewpoint={activeViewpoint}
              peaks={peaks}
              yawDeg={currentPose.yawDeg}
              hfovDeg={currentPose.hfovDeg}
              onSelectViewpoint={handleJumpToViewpoint}
            />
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
