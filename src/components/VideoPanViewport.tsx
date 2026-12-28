import React, { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { Camera, EyeOff, Video } from 'lucide-react';
import type { CameraPose, HorizonProfile, ProjectedPin, Viewpoint } from '../types';
import {
  formatDistance,
  formatElevationDelta,
  normalizeAngle180,
  projectDirectionToScreen,
} from '../engine/geo';

export type InteractionMode = 'scrub' | 'align' | 'landmark';

export interface VideoPanViewportHandle {
  captureFrameImageData: (targetWidth?: number) => ImageData | null;
}

interface VideoPanViewportProps {
  viewpoint: Viewpoint;
  pose: CameraPose;
  horizon: HorizonProfile | null;
  viewpointPins: ProjectedPin[];
  peakPins: ProjectedPin[];
  currentTime: number;
  isPlaying: boolean;
  playbackRate: number;
  showDemOverlay: boolean;
  showPeakLabels: boolean;
  showViewpointPins: boolean;
  interactionMode: InteractionMode;
  landmarkTargetName?: string;
  onTimeUpdate: (timeSec: number) => void;
  onTogglePlay: (playing: boolean) => void;
  onAspectChange: (aspect: number) => void;
  onJumpToViewpoint: (targetViewpointId: string) => void;
  onAlignDrag: (dYawDeg: number, dPitchDeg: number) => void;
  onLandmarkClick: (nx: number, ny: number) => void;
  onCancelMode: () => void;
}

const THEME_PALETTES = {
  golden: {
    skyTop: '#162844',
    skyMid: '#3a5d7c',
    skyHorizon: '#d99864',
    sunAz: 255,
    sunEl: 11,
    sunColor: 'rgba(255, 224, 170, 0.72)',
    layers: ['#6c788a', '#4f5d6b', '#38424d', '#242a30'],
    ocean: '#2a4158',
  },
  clear: {
    skyTop: '#0e2c59',
    skyMid: '#2a6298',
    skyHorizon: '#94bfd6',
    sunAz: 165,
    sunEl: 34,
    sunColor: 'rgba(255, 248, 224, 0.55)',
    layers: ['#698299', '#4b6374', '#344751', '#212e35'],
    ocean: '#224a6e',
  },
  midday: {
    skyTop: '#143866',
    skyMid: '#3d77ab',
    skyHorizon: '#b9d4e0',
    sunAz: 190,
    sunEl: 40,
    sunColor: 'rgba(255, 250, 232, 0.5)',
    layers: ['#748996', '#56686e', '#3c4b4e', '#263132'],
    ocean: '#265378',
  },
  alpenglow: {
    skyTop: '#181e36',
    skyMid: '#4c3e59',
    skyHorizon: '#d47c5d',
    sunAz: 278,
    sunEl: 7,
    sunColor: 'rgba(255, 190, 140, 0.78)',
    layers: ['#6e5f70', '#504554', '#37313d', '#211e26'],
    ocean: '#2d3247',
  },
};

function drawAtmosphericDemoFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  pose: CameraPose,
  horizon: HorizonProfile | null,
  themeName: NonNullable<Viewpoint['demoTheme']>,
  timeSec: number
): void {
  const palette = THEME_PALETTES[themeName] ?? THEME_PALETTES.golden;

  // Sky gradient anchored near projected 0° horizon
  const horizonCenter = projectDirectionToScreen(pose.yawDeg, 0, pose);
  const horizonY = Math.max(0, Math.min(height, horizonCenter.y * height));

  const skyGrad = ctx.createLinearGradient(0, 0, 0, Math.max(horizonY + height * 0.14, height * 0.55));
  skyGrad.addColorStop(0, palette.skyTop);
  skyGrad.addColorStop(0.58, palette.skyMid);
  skyGrad.addColorStop(1, palette.skyHorizon);
  ctx.fillStyle = skyGrad;
  ctx.fillRect(0, 0, width, height);

  // Subtle Atlantic ocean plane below horizon
  const seaGrad = ctx.createLinearGradient(0, horizonY, 0, height);
  seaGrad.addColorStop(0, palette.skyHorizon);
  seaGrad.addColorStop(0.18, palette.ocean);
  seaGrad.addColorStop(1, '#14202c');
  ctx.fillStyle = seaGrad;
  ctx.fillRect(0, horizonY - 2, width, height - horizonY + 2);

  // Sun glow if near viewport
  const sunProj = projectDirectionToScreen(palette.sunAz, palette.sunEl, pose);
  if (sunProj.inFront && sunProj.x > -0.3 && sunProj.x < 1.3) {
    const sx = sunProj.x * width;
    const sy = sunProj.y * height;
    const glow = ctx.createRadialGradient(sx, sy, 4, sx, sy, width * 0.24);
    glow.addColorStop(0, palette.sunColor);
    glow.addColorStop(0.3, 'rgba(255, 220, 175, 0.2)');
    glow.addColorStop(1, 'rgba(255, 210, 160, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, width, height);
  }

  // Subtle high-altitude trade-wind clouds drifting gently over time
  ctx.save();
  for (let i = 0; i < 12; i++) {
    const cloudAz = (i * 31 + timeSec * 0.22 + 12) % 360;
    const cloudEl = 8 + ((i * 7) % 14);
    const p = projectDirectionToScreen(cloudAz, cloudEl, pose);
    if (!p.inFront || p.x < -0.25 || p.x > 1.25) continue;
    const cx = p.x * width;
    const cy = p.y * height;
    const rx = (90 + (i % 4) * 42) * (width / 1280);
    const ry = (11 + (i % 3) * 5) * (height / 720);
    const cGrad = ctx.createRadialGradient(cx, cy, ry * 0.2, cx, cy, rx);
    cGrad.addColorStop(0, 'rgba(255, 245, 232, 0.16)');
    cGrad.addColorStop(1, 'rgba(255, 245, 232, 0)');
    ctx.fillStyle = cGrad;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  if (!horizon) return;

  // Draw full outer mountain skyline first, then distance bands far -> near for real topographic depth
  const drawRidgeFill = (
    samples: Array<{ azimuthDeg: number; elevationDeg: number }>,
    fillColor: string,
    rimAlpha: number
  ) => {
    const halfSpan = pose.hfovDeg * 0.72;
    const pts: Array<{ x: number; y: number }> = [];

    // Sort by relative azimuth from current camera yaw so polygon sweeps cleanly left -> right
    const visibleSamples = samples
      .map((s) => ({ ...s, rel: normalizeAngle180(s.azimuthDeg - pose.yawDeg) }))
      .filter((s) => Math.abs(s.rel) <= halfSpan)
      .sort((a, b) => a.rel - b.rel);

    for (const s of visibleSamples) {
      const p = projectDirectionToScreen(s.azimuthDeg, s.elevationDeg, pose);
      if (p.inFront) {
        pts.push({ x: p.x * width, y: p.y * height });
      }
    }

    if (pts.length < 2) return;

    ctx.beginPath();
    ctx.moveTo(pts[0].x, height + 20);
    for (let i = 0; i < pts.length; i++) {
      ctx.lineTo(pts[i].x, pts[i].y);
    }
    ctx.lineTo(pts[pts.length - 1].x, height + 20);
    ctx.closePath();

    const minY = Math.min(...pts.map((p) => p.y));
    const ridgeGrad = ctx.createLinearGradient(0, minY, 0, height);
    ridgeGrad.addColorStop(0, fillColor);
    ridgeGrad.addColorStop(1, '#12161b');
    ctx.fillStyle = ridgeGrad;
    ctx.fill();

    // Crisp sunlit rim on ridge crest
    if (rimAlpha > 0) {
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) {
        ctx.lineTo(pts[i].x, pts[i].y);
      }
      ctx.strokeStyle = `rgba(255, 232, 204, ${rimAlpha})`;
      ctx.lineWidth = 1.1;
      ctx.stroke();
    }
  };

  // Outer silhouette (farthest horizon including Teide / distant massifs)
  const outerSamples: Array<{ azimuthDeg: number; elevationDeg: number }> = [];
  for (let i = 0; i < horizon.elevationsDeg.length; i++) {
    outerSamples.push({
      azimuthDeg: i * horizon.stepDeg,
      elevationDeg: horizon.elevationsDeg[i],
    });
  }
  drawRidgeFill(outerSamples, palette.layers[0], 0.14);

  // Layered internal mountain ridges from far to near
  for (let b = horizon.ridgeLayers.length - 1; b >= 0; b--) {
    const color = palette.layers[Math.min(palette.layers.length - 1, horizon.ridgeLayers.length - 1 - b)];
    const rim = b === 0 ? 0.2 : 0.1;
    drawRidgeFill(horizon.ridgeLayers[b], color, rim);
  }
}

function drawDemWireframeOverlay(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  pose: CameraPose,
  horizon: HorizonProfile | null,
  showDemOverlay: boolean,
  interactionMode: InteractionMode
): void {
  ctx.clearRect(0, 0, width, height);

  // Draw subtle 0-degree horizon hairline when aligning or showing DEM
  if (showDemOverlay || interactionMode !== 'scrub') {
    const leftH = projectDirectionToScreen(pose.yawDeg - pose.hfovDeg * 0.55, 0, pose);
    const rightH = projectDirectionToScreen(pose.yawDeg + pose.hfovDeg * 0.55, 0, pose);
    if (leftH.inFront && rightH.inFront) {
      ctx.save();
      ctx.setLineDash([5, 6]);
      ctx.strokeStyle = 'rgba(240, 232, 218, 0.22)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(leftH.x * width, leftH.y * height);
      ctx.lineTo(rightH.x * width, rightH.y * height);
      ctx.stroke();
      ctx.restore();
    }
  }

  if (!horizon || (!showDemOverlay && interactionMode === 'scrub')) return;

  const halfSpan = pose.hfovDeg * 0.72;
  const drawPolyline = (
    samples: Array<{ azimuthDeg: number; elevationDeg: number }>,
    stroke: string,
    lineWidth: number
  ) => {
    const visible = samples
      .map((s) => ({ ...s, rel: normalizeAngle180(s.azimuthDeg - pose.yawDeg) }))
      .filter((s) => Math.abs(s.rel) <= halfSpan)
      .sort((a, b) => a.rel - b.rel);

    if (visible.length < 2) return;

    ctx.beginPath();
    let started = false;
    for (const s of visible) {
      const p = projectDirectionToScreen(s.azimuthDeg, s.elevationDeg, pose);
      if (!p.inFront) continue;
      const x = p.x * width;
      const y = p.y * height;
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  };

  // Internal ridge layers (subtle sage contours)
  for (let b = 0; b < horizon.ridgeLayers.length; b++) {
    const alpha = interactionMode === 'align' ? 0.42 - b * 0.07 : 0.24 - b * 0.04;
    drawPolyline(horizon.ridgeLayers[b], `rgba(76, 198, 170, ${Math.max(0.09, alpha)})`, 1.15);
  }

  // Primary outer skyline contour
  const outer: Array<{ azimuthDeg: number; elevationDeg: number }> = [];
  for (let i = 0; i < horizon.elevationsDeg.length; i++) {
    outer.push({ azimuthDeg: i * horizon.stepDeg, elevationDeg: horizon.elevationsDeg[i] });
  }
  drawPolyline(
    outer,
    interactionMode === 'align' ? 'rgba(92, 232, 198, 0.95)' : 'rgba(84, 212, 182, 0.78)',
    interactionMode === 'align' ? 2.2 : 1.75
  );
}

/**
 * Horizontal & vertical de-cluttering so nearby peak labels stay legible without
 * stacking on top of each other or hiding behind orange viewpoint pin cards.
 */
function declutterPeakPins(
  pins: ProjectedPin[],
  vpPins: ProjectedPin[],
  minGapNormX = 0.145
): ProjectedPin[] {
  const activeVps = vpPins.filter((v) => v.inFrame);
  const sorted = [...pins].sort((a, b) => {
    if (a.visible !== b.visible) return a.visible ? -1 : 1;
    return b.altitudeM - a.altitudeM;
  });

  const kept: ProjectedPin[] = [];
  for (const pin of sorted) {
    if (!pin.inFrame || pin.screenX < 0.06 || pin.screenX > 0.94 || pin.screenY < 0.14 || pin.screenY > 0.85) {
      continue;
    }
    const overlapsVp = activeVps.some(
      (v) => Math.abs(v.screenX - pin.screenX) < 0.17 && Math.abs(v.screenY - pin.screenY) < 0.16
    );
    if (overlapsVp) continue;

    const tooClose = kept.some(
      (k) => Math.abs(k.screenX - pin.screenX) < minGapNormX && Math.abs(k.screenY - pin.screenY) < 0.12
    );
    if (!tooClose) kept.push(pin);
  }
  return kept;
}

export const VideoPanViewport = forwardRef<VideoPanViewportHandle, VideoPanViewportProps>(
  (
    {
      viewpoint,
      pose,
      horizon,
      viewpointPins,
      peakPins,
      currentTime,
      isPlaying,
      playbackRate,
      showDemOverlay,
      showPeakLabels,
      showViewpointPins,
      interactionMode,
      landmarkTargetName,
      onTimeUpdate,
      onTogglePlay,
      onAspectChange,
      onJumpToViewpoint,
      onAlignDrag,
      onLandmarkClick,
      onCancelMode,
    },
    ref
  ) => {
    const stageRef = useRef<HTMLDivElement | null>(null);
    const videoRef = useRef<HTMLVideoElement | null>(null);
    const photoRef = useRef<HTMLImageElement | null>(null);
    const demoCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const dragStateRef = useRef<{
      active: boolean;
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
      startTime: number;
      moved: boolean;
    } | null>(null);

    // Expose frame capture for DEM skyline auto-matching (supports video, photo, and demo)
    useImperativeHandle(ref, () => ({
      captureFrameImageData(targetWidth = 360): ImageData | null {
        const sourceEl =
          viewpoint.source === 'video'
            ? videoRef.current
            : viewpoint.source === 'photo'
              ? photoRef.current
              : demoCanvasRef.current;
        if (!sourceEl) return null;

        const srcW =
          sourceEl instanceof HTMLVideoElement
            ? sourceEl.videoWidth
            : sourceEl instanceof HTMLImageElement
              ? sourceEl.naturalWidth
              : sourceEl.width;
        const srcH =
          sourceEl instanceof HTMLVideoElement
            ? sourceEl.videoHeight
            : sourceEl instanceof HTMLImageElement
              ? sourceEl.naturalHeight
              : sourceEl.height;
        if (!srcW || !srcH) return null;

        const w = Math.min(targetWidth, srcW);
        const h = Math.max(80, Math.round((w * srcH) / srcW));
        const off = document.createElement('canvas');
        off.width = w;
        off.height = h;
        const ctx = off.getContext('2d', { willReadFrequently: true });
        if (!ctx) return null;
        ctx.drawImage(sourceEl, 0, 0, w, h);
        return ctx.getImageData(0, 0, w, h);
      },
    }));

    // Track viewport aspect ratio for exact rectilinear pinhole projection
    useEffect(() => {
      const stage = stageRef.current;
      if (!stage) return;

      const updateSize = () => {
        const rect = stage.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          onAspectChange(rect.width / rect.height);
        }
      };

      updateSize();
      const observer = new ResizeObserver(updateSize);
      observer.observe(stage);
      return () => observer.disconnect();
    }, [onAspectChange]);

    // Sync HTML5 <video> element playback state for uploaded Pixel MP4 videos
    useEffect(() => {
      if (viewpoint.source !== 'video') return;
      const video = videoRef.current;
      if (!video) return;

      video.playbackRate = playbackRate;
      if (isPlaying) {
        video.play().catch(() => {
          onTogglePlay(false);
        });
      } else {
        video.pause();
      }
    }, [viewpoint.source, viewpoint.videoUrl, isPlaying, playbackRate, onTogglePlay]);

    // Sync external scrub time to HTML5 <video>
    useEffect(() => {
      if (viewpoint.source !== 'video') return;
      const video = videoRef.current;
      if (!video || Number.isNaN(video.duration)) return;
      if (Math.abs(video.currentTime - currentTime) > 0.08) {
        video.currentTime = Math.max(0, Math.min(video.duration || viewpoint.durationSec, currentTime));
      }
    }, [viewpoint.source, viewpoint.durationSec, currentTime]);

    // Smooth requestAnimationFrame clock for playing video OR demo pan loop
    useEffect(() => {
      if (!isPlaying || viewpoint.source === 'photo') return;
      let rafId = 0;
      let lastTs = performance.now();

      const tick = (now: number) => {
        const dt = (now - lastTs) / 1000;
        lastTs = now;

        if (viewpoint.source === 'video') {
          const video = videoRef.current;
          if (video && !video.paused) {
            onTimeUpdate(video.currentTime);
          }
        } else {
          const next = currentTime + dt * playbackRate;
          onTimeUpdate(next >= viewpoint.durationSec ? next % viewpoint.durationSec : next);
        }
        rafId = requestAnimationFrame(tick);
      };

      rafId = requestAnimationFrame(tick);
      return () => cancelAnimationFrame(rafId);
    }, [isPlaying, playbackRate, viewpoint.source, viewpoint.durationSec, currentTime, onTimeUpdate]);

    // Render atmospheric DEM demo canvas + wireframe alignment overlay whenever pose/horizon changes
    useEffect(() => {
      const stage = stageRef.current;
      if (!stage) return;
      const rect = stage.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(320, Math.round(rect.width * dpr));
      const h = Math.max(180, Math.round(rect.height * dpr));

      if (viewpoint.source === 'demo' && demoCanvasRef.current) {
        const c = demoCanvasRef.current;
        if (c.width !== w || c.height !== h) {
          c.width = w;
          c.height = h;
        }
        const ctx = c.getContext('2d');
        if (ctx) {
          drawAtmosphericDemoFrame(
            ctx,
            w,
            h,
            pose,
            horizon,
            viewpoint.demoTheme ?? 'golden',
            currentTime
          );
        }
      }

      if (overlayCanvasRef.current) {
        const oc = overlayCanvasRef.current;
        if (oc.width !== w || oc.height !== h) {
          oc.width = w;
          oc.height = h;
        }
        const octx = oc.getContext('2d');
        if (octx) {
          drawDemWireframeOverlay(octx, w, h, pose, horizon, showDemOverlay, interactionMode);
        }
      }
    }, [viewpoint.source, viewpoint.demoTheme, pose, horizon, currentTime, showDemOverlay, interactionMode]);

    // Direct pointer drag to scrub video pan OR fine-tune DEM alignment OR pick landmark
    const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      if ((e.target as HTMLElement).closest('button')) return;

      if (interactionMode === 'landmark') {
        const rect = stageRef.current?.getBoundingClientRect();
        if (!rect) return;
        const nx = (e.clientX - rect.left) / rect.width;
        const ny = (e.clientY - rect.top) / rect.height;
        onLandmarkClick(nx, ny);
        return;
      }

      (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
      if (isPlaying && interactionMode === 'scrub') {
        onTogglePlay(false);
      }

      dragStateRef.current = {
        active: true,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        startTime: currentTime,
        moved: false,
      };
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      const ds = dragStateRef.current;
      if (!ds?.active) return;

      const rect = stageRef.current?.getBoundingClientRect();
      if (!rect) return;

      const dx = e.clientX - ds.lastX;
      const dy = e.clientY - ds.lastY;
      if (Math.hypot(e.clientX - ds.startX, e.clientY - ds.startY) > 4) {
        ds.moved = true;
      }
      ds.lastX = e.clientX;
      ds.lastY = e.clientY;

      if (interactionMode === 'scrub' && viewpoint.source !== 'photo') {
        // Dragging left scrubs forward (natural panorama drag feel)
        const totalDx = e.clientX - ds.startX;
        const secondsPerWidth = viewpoint.durationSec * 0.85;
        const nextT = ds.startTime - (totalDx / rect.width) * secondsPerWidth;
        const clamped = Math.max(0, Math.min(viewpoint.durationSec, nextT));
        onTimeUpdate(clamped);
      } else if (interactionMode === 'align' || viewpoint.source === 'photo') {
        // On still photos, dragging directly adjusts alignment for effortless DEM ridge lock
        const dYawDeg = -(dx / rect.width) * pose.hfovDeg;
        const vfovDeg = pose.hfovDeg / Math.max(pose.aspectRatio, 0.5);
        const dPitchDeg = (dy / rect.height) * vfovDeg;
        onAlignDrag(dYawDeg, dPitchDeg);
      }
    };

    const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
      if (dragStateRef.current?.active) {
        dragStateRef.current = null;
        try {
          (e.currentTarget as HTMLDivElement).releasePointerCapture(e.pointerId);
        } catch {
          // ignore if capture already released
        }
      }
    };

    const visiblePeaks = showPeakLabels
      ? declutterPeakPins(peakPins, showViewpointPins ? viewpointPins : [])
      : [];

    return (
      <div
        ref={stageRef}
        className={`viewport-stage mode-${interactionMode}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      >
        {viewpoint.source === 'video' && viewpoint.videoUrl ? (
          <video
            ref={videoRef}
            className="viewport-media-layer"
            src={viewpoint.videoUrl}
            playsInline
            muted
            loop
            preload="auto"
          />
        ) : viewpoint.source === 'photo' && viewpoint.imageUrl ? (
          <img
            ref={photoRef}
            className="viewport-media-layer"
            src={viewpoint.imageUrl}
            alt={viewpoint.name}
            draggable={false}
          />
        ) : (
          <canvas ref={demoCanvasRef} className="viewport-media-layer" />
        )}

        <canvas ref={overlayCanvasRef} className="viewport-overlay-canvas" />

        {interactionMode !== 'scrub' && (
          <div className="mode-banner" role="status">
            {interactionMode === 'align' ? (
              <span>Drag directly on the view to match the green DEM ridge lines to the mountains</span>
            ) : (
              <span>
                Click on <strong>{landmarkTargetName ?? 'the landmark'}</strong> to snap alignment
              </span>
            )}
            <button type="button" className="mode-banner-cancel" onClick={onCancelMode}>
              Done
            </button>
          </div>
        )}

        {/* Projected 3D Pins Layer */}
        <div className="pins-layer">
          {visiblePeaks.map((pin) => (
            <div
              key={pin.id}
              className={`peak-pin ${pin.visible ? '' : 'occluded'}`}
              style={{
                left: `${pin.screenX * 100}%`,
                top: `${pin.screenY * 100}%`,
              }}
            >
              <div className="peak-pin-label">
                <span className="peak-pin-name">{pin.label}</span>
                <span className="peak-pin-alt">{Math.round(pin.altitudeM)} m</span>
              </div>
              <div className="peak-pin-stem" />
              <div className="peak-pin-tick" />
            </div>
          ))}

          {showViewpointPins &&
            viewpointPins
              .filter((p) => p.inFrame)
              .map((pin) => (
                <button
                  key={pin.id}
                  type="button"
                  className={`vp-pin ${pin.visible ? '' : 'occluded'}`}
                  style={{
                    left: `${pin.screenX * 100}%`,
                    top: `${pin.screenY * 100}%`,
                  }}
                  onClick={() => pin.targetViewpointId && onJumpToViewpoint(pin.targetViewpointId)}
                  title={`Jump to ${pin.label} (${formatDistance(pin.distanceM)}, ${formatElevationDelta(pin.elevationDeltaM)})`}
                >
                  <div className="vp-pin-card">
                    <span className="vp-pin-icon">
                      {!pin.visible ? (
                        <EyeOff size={14} />
                      ) : pin.subtitle?.toLowerCase().includes('photo') ? (
                        <Camera size={14} />
                      ) : (
                        <Video size={14} />
                      )}
                    </span>
                    <span className="vp-pin-meta">
                      <span className="vp-pin-name">
                        {pin.stopNumber ? `#${pin.stopNumber} · ` : ''}
                        {pin.label}
                      </span>
                      <span className="vp-pin-stats">
                        <span>{formatDistance(pin.distanceM)}</span>
                        <span>·</span>
                        <span>{formatElevationDelta(pin.elevationDeltaM)}</span>
                        {!pin.visible && <span>· behind ridge</span>}
                      </span>
                    </span>
                  </div>
                  <div className="vp-pin-stem" />
                  <div className="vp-pin-dot" />
                </button>
              ))}
        </div>
      </div>
    );
  }
);

VideoPanViewport.displayName = 'VideoPanViewport';
