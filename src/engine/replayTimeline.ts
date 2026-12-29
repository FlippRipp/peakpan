import type { HikeRoute, Viewpoint } from '../types';
import {
  EARTH_RADIUS_M,
  evaluateCameraPose,
  normalizeAngle180,
  normalizeAngle360,
} from './geo';
import { projectPointOntoProfile } from './trailRouter';

function haversineDistanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Physical 3D virtual camera pose used by MapLibre v6
 * `calculateCameraOptionsFromCameraLngLatAltRotation`.
 * - `pitch`: 0° = straight down, 90° = level horizon, >90° = tilted upward toward peaks.
 * - `firstPersonWeight`: 0 during aerial chase-cam/overview, 1 when locked at eye level on a stop.
 */
export interface ReplayCameraState {
  eyeLat: number;
  eyeLon: number;
  eyeAltM: number; // physical ASL altitude (un-exaggerated)
  groundAltM: number; // ground elevation reference at eye position
  bearing: number; // 0..360 compass yaw
  pitch: number; // MapLibre pitch in degrees (e.g. 52..112)
  roll: number; // degrees
  vfovDeg: number; // vertical field of view in degrees
  firstPersonWeight: number; // 0..1
}

export interface ReplayPathSample {
  distM: number;
  altM: number;
  lat: number;
  lon: number;
  headingDeg: number;
  // Wide Gaussian-smoothed gimbal rail (glides smoothly across switchbacks!)
  gimbalLat: number;
  gimbalLon: number;
  gimbalAltM: number;
  gimbalHeadingDeg: number;
  elapsedSec: number;
  clockTimeMs: number | null;
}

export interface ReplayStopItem {
  viewpoint: Viewpoint;
  stopNumber: number;
  distM: number;
  altM: number;
  lat: number;
  lon: number;
  recordedAtMs: number | null;
  startYawDeg: number;
  startPitchDeg: number; // camera vertical tilt (+ up, - down)
  endYawDeg: number;
  endPitchDeg: number;
  rollDeg: number;
  hfovDeg: number;
  vfovDeg: number;
  mediaDurationSec: number;
}

export interface ReplayStopCluster {
  clusterIndex: number;
  distM: number;
  altM: number;
  lat: number;
  lon: number;
  entryStop: ReplayStopItem;
  exitStop: ReplayStopItem;
  stops: ReplayStopItem[];
  /** Absolute yaw difference (0..180°) between incoming trail heading and entryStop.startYawDeg */
  entryTurnDeg: number;
  /** Absolute yaw difference (0..180°) between exitStop.endYawDeg and outgoing trail heading */
  exitTurnDeg: number;
  /** Fraction of yaw already orbited around the trail path when zoom-in begins */
  entryPreYaw: number;
  /** Approach distance rolled smoothly into the first half of zoom-in */
  entryLeadM: number;
  /** Roll-out distance accelerated out of zoom-out AFTER camera sees the trail */
  exitLeadM: number;
  /** Normalized u in zoom-out when trail forward motion begins (delayed until camera faces trail) */
  exitRollOutStartU: number;
}

export type ReplaySegmentKind = 'intro' | 'travel' | 'zoom-in' | 'media' | 'zoom-out' | 'finale';

export interface ReplaySegment {
  id: string;
  kind: ReplaySegmentKind;
  startSec: number;
  endSec: number;
  clusterIndex: number;
  stopIndexInCluster?: number;
  fromDistM: number;
  toDistM: number;
}

export interface ReplayTimelinePlan {
  samples: ReplayPathSample[];
  /** Leg-isolated unwrapped Gaussian gimbal rails so out-and-back summits never flip 180° before arrival. */
  legRails: ReplayPathSample[][];
  clusters: ReplayStopCluster[];
  segments: ReplaySegment[];
  totalDurationSec: number;
  totalDistanceM: number;
  totalElapsedSec: number;
  overviewCamera: ReplayCameraState;
  stopTimelineTicks: Array<{
    stopNumber: number;
    viewpointId: string;
    timeSec: number;
    fraction: number;
  }>;
}

export interface ReplayFrameState {
  timeSec: number;
  fraction: number;
  phase: ReplaySegmentKind;
  camera: ReplayCameraState;
  traveledDistM: number;
  beacon: {
    visible: boolean;
    lat: number;
    lon: number;
    altM: number;
    headingDeg: number;
  };
  hud: {
    opacity: number;
    distM: number;
    elapsedSec: number;
    clockTimeMs: number | null;
    altM: number;
  };
  fovCone: {
    visible: boolean;
    lat: number;
    lon: number;
    yawDeg: number;
    hfovDeg: number;
    opacity: number;
    pulse: number;
    isExitCone: boolean;
  };
  media: {
    activeStop: ReplayStopItem | null;
    prevStop: ReplayStopItem | null;
    opacity: number;
    crossfadeAlpha: number;
    stopElapsedSec: number;
    stopDurationSec: number;
    kenBurnsScale: number;
  };
  finaleOpacity: number;
  activeClusterIndex: number;
  activeStopNumber: number | null;
}

export interface ReplayBuildOptions {
  travelSpeedMps?: number; // default 100 m/s
  photoHoldSec?: number; // default 4.0 s
  clusterDistanceM?: number; // default 15 m
  introDurationSec?: number; // default 1.6 s
  zoomInDurationSec?: number; // default 2.0 s
  zoomOutDurationSec?: number; // default 1.8 s
  finaleDurationSec?: number; // default 2.6 s
}

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const CHASE_VFOV_DEG = 42;
const STOP_EYE_HEIGHT_M = 5.0; // eye-level clearance above rendered DEM surface

export function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

export function easeInOutCubic(t: number): number {
  const x = clamp01(t);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

export function easeInOutQuint(t: number): number {
  const x = clamp01(t);
  return x < 0.5 ? 16 * x * x * x * x * x : 1 - Math.pow(-2 * x + 2, 5) / 2;
}

export function easeOutCubic(t: number): number {
  const x = clamp01(t);
  return 1 - Math.pow(1 - x, 3);
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function lerpAngleDeg(fromDeg: number, toDeg: number, t: number): number {
  const diff = normalizeAngle180(toDeg - fromDeg);
  return normalizeAngle360(fromDeg + diff * t);
}

function bearingBetween(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat2 - lat1) * DEG2RAD;
  const dLon = (lon2 - lon1) * DEG2RAD * Math.cos(((lat1 + lat2) * 0.5) * DEG2RAD);
  if (Math.abs(dLat) < 1e-10 && Math.abs(dLon) < 1e-10) return 0;
  return normalizeAngle360(Math.atan2(dLon, dLat) * RAD2DEG);
}

export function offsetLatLon(
  lat: number,
  lon: number,
  bearingDeg: number,
  distM: number
): { lat: number; lon: number } {
  const b = bearingDeg * DEG2RAD;
  const dLat = (distM * Math.cos(b)) / EARTH_RADIUS_M;
  const dLon = (distM * Math.sin(b)) / (EARTH_RADIUS_M * Math.max(0.15, Math.cos(lat * DEG2RAD)));
  return {
    lat: lat + dLat * RAD2DEG,
    lon: lon + dLon * RAD2DEG,
  };
}

function computeVerticalFovDeg(hfovDeg: number, width: number, height: number): number {
  const aspect = width > 0 && height > 0 ? width / height : 16 / 9;
  const tanHalfH = Math.tan((Math.max(12, Math.min(120, hfovDeg)) * 0.5) * DEG2RAD);
  const vfov = 2 * Math.atan(tanHalfH / aspect) * RAD2DEG;
  return Math.max(24, Math.min(62, vfov));
}

function lerpCamera(a: ReplayCameraState, b: ReplayCameraState, t: number): ReplayCameraState {
  return {
    eyeLat: lerp(a.eyeLat, b.eyeLat, t),
    eyeLon: lerp(a.eyeLon, b.eyeLon, t),
    eyeAltM: lerp(a.eyeAltM, b.eyeAltM, t),
    groundAltM: lerp(a.groundAltM, b.groundAltM, t),
    bearing: lerpAngleDeg(a.bearing, b.bearing, t),
    pitch: lerp(a.pitch, b.pitch, t),
    roll: lerp(a.roll, b.roll, t),
    vfovDeg: lerp(a.vfovDeg, b.vfovDeg, t),
    firstPersonWeight: lerp(a.firstPersonWeight, b.firstPersonWeight, t),
  };
}

/**
 * Computes a dramatic 3D aerial overview eye position framing the entire hike route.
 */
function computeRouteOverview(samples: ReplayPathSample[], fallbackYaw: number): ReplayCameraState {
  if (samples.length === 0) {
    return {
      eyeLat: 27.958,
      eyeLon: -15.6114,
      eyeAltM: 2500,
      groundAltM: 1800,
      bearing: fallbackYaw,
      pitch: 56,
      roll: 0,
      vfovDeg: CHASE_VFOV_DEG,
      firstPersonWeight: 0,
    };
  }

  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  let maxAlt = -Infinity;
  let sumAlt = 0;

  for (const s of samples) {
    if (s.lat < minLat) minLat = s.lat;
    if (s.lat > maxLat) maxLat = s.lat;
    if (s.lon < minLon) minLon = s.lon;
    if (s.lon > maxLon) maxLon = s.lon;
    if (s.altM > maxAlt) maxAlt = s.altM;
    sumAlt += s.altM;
  }

  const centerLat = (minLat + maxLat) * 0.5;
  const centerLon = (minLon + maxLon) * 0.5;
  const avgAlt = sumAlt / samples.length;
  const spanM = Math.max(320, haversineDistanceM(minLat, minLon, maxLat, maxLon));
  const bearing = normalizeAngle360(fallbackYaw - 14);
  const pitch = 56; // 34° below horizontal

  // Pull camera eye behind and above the route centroid so the entire trail fills the frame
  const standOffM = Math.max(480, Math.min(6200, spanM * 0.92));
  const eyeHeightAboveCenterM = standOffM * Math.tan((90 - pitch) * DEG2RAD);
  const eyePos = offsetLatLon(centerLat, centerLon, bearing + 180, standOffM);
  const eyeAltM = Math.max(avgAlt + eyeHeightAboveCenterM, maxAlt + 180);

  return {
    eyeLat: eyePos.lat,
    eyeLon: eyePos.lon,
    eyeAltM,
    groundAltM: avgAlt,
    bearing,
    pitch,
    roll: 0,
    vfovDeg: CHASE_VFOV_DEG,
    firstPersonWeight: 0,
  };
}

const CHASE_STANDOFF_M = 235;
const CHASE_ALT_ABOVE_TRAIL_M = 135;
const CHASE_PITCH_DEG = 63;

/**
 * Computes the gimbal-smoothed drone chase camera floating smoothly behind and above the trail.
 */
function computeChaseCamera(sample: ReplayPathSample): ReplayCameraState {
  const eyePos = offsetLatLon(
    sample.gimbalLat,
    sample.gimbalLon,
    sample.gimbalHeadingDeg + 180,
    CHASE_STANDOFF_M
  );
  return {
    eyeLat: eyePos.lat,
    eyeLon: eyePos.lon,
    eyeAltM: sample.gimbalAltM + CHASE_ALT_ABOVE_TRAIL_M,
    groundAltM: sample.gimbalAltM,
    bearing: sample.gimbalHeadingDeg,
    pitch: CHASE_PITCH_DEG,
    roll: 0,
    vfovDeg: CHASE_VFOV_DEG,
    firstPersonWeight: 0,
  };
}

/**
 * Computes the exact first-person virtual camera sitting AT the hiker's GPS location
 * and rotated to the exact compass heading, vertical tilt, roll, and lens FOV of the picture/video.
 */
function computeFirstPersonStopCamera(
  lat: number,
  lon: number,
  groundAltM: number,
  yawDeg: number,
  cameraPitchDeg: number,
  rollDeg: number,
  vfovDeg: number
): ReplayCameraState {
  // MapLibre pitch: 90° = level horizon, >90° = looking upward at peaks, <90° = looking down valley
  const maplibrePitch = Math.max(58, Math.min(112, 90 + cameraPitchDeg));
  return {
    eyeLat: lat,
    eyeLon: lon,
    eyeAltM: groundAltM + STOP_EYE_HEIGHT_M,
    groundAltM,
    bearing: normalizeAngle360(yawDeg),
    pitch: maplibrePitch,
    roll: Math.max(-15, Math.min(15, rollDeg)),
    vfovDeg,
    firstPersonWeight: 1,
  };
}

/**
 * Orbits smoothly AROUND the trail / stop anchor while blending between aerial chase-cam (0)
 * and exact eye-level first-person stop pose (1).
 *
 * Because the camera eye is always placed `standOffM` behind `(anchorLat, anchorLon)` along
 * `bearing + 180°`, the trail and stop remain squarely centered in frame throughout the entire
 * orbit — even for 180° opposite-facing photos!
 */
function blendChaseAndStopCamera(
  sample: ReplayPathSample,
  stopCam: ReplayCameraState,
  yawBlend: number,
  diveBlend: number,
  altBlend = diveBlend
): ReplayCameraState {
  const yb = clamp01(yawBlend);
  const db = clamp01(diveBlend);
  const ab = clamp01(altBlend);

  const bearing = lerpAngleDeg(sample.gimbalHeadingDeg, stopCam.bearing, yb);
  const anchorLat = lerp(sample.gimbalLat, stopCam.eyeLat, db);
  const anchorLon = lerp(sample.gimbalLon, stopCam.eyeLon, db);
  const standOffM = lerp(CHASE_STANDOFF_M, 0, db);
  const eyePos =
    standOffM > 0.01
      ? offsetLatLon(anchorLat, anchorLon, bearing + 180, standOffM)
      : { lat: anchorLat, lon: anchorLon };

  const chaseEyeAltM = sample.gimbalAltM + CHASE_ALT_ABOVE_TRAIL_M;
  return {
    eyeLat: eyePos.lat,
    eyeLon: eyePos.lon,
    eyeAltM: lerp(chaseEyeAltM, stopCam.eyeAltM, ab),
    groundAltM: lerp(sample.gimbalAltM, stopCam.groundAltM, db),
    bearing,
    pitch: lerp(CHASE_PITCH_DEG, stopCam.pitch, db),
    roll: lerp(0, stopCam.roll, db),
    vfovDeg: lerp(CHASE_VFOV_DEG, stopCam.vfovDeg, db),
    firstPersonWeight: db,
  };
}

function samplePathAtDistance(samples: ReplayPathSample[], distM: number): ReplayPathSample {
  if (samples.length === 0) {
    return {
      distM: 0,
      altM: 1800,
      lat: 27.9685,
      lon: -15.6114,
      headingDeg: 0,
      gimbalLat: 27.9685,
      gimbalLon: -15.6114,
      gimbalAltM: 1800,
      gimbalHeadingDeg: 0,
      elapsedSec: 0,
      clockTimeMs: null,
    };
  }
  if (samples.length === 1 || distM <= samples[0].distM) return samples[0];
  const last = samples[samples.length - 1];
  if (distM >= last.distM) return last;

  let lo = 0;
  let hi = samples.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].distM <= distM) lo = mid;
    else hi = mid;
  }

  const a = samples[lo];
  const b = samples[hi];
  const span = Math.max(1e-6, b.distM - a.distM);
  const t = clamp01((distM - a.distM) / span);

  const clockTimeMs =
    a.clockTimeMs !== null && b.clockTimeMs !== null
      ? Math.round(lerp(a.clockTimeMs, b.clockTimeMs, t))
      : a.clockTimeMs ?? b.clockTimeMs;

  return {
    distM: lerp(a.distM, b.distM, t),
    altM: lerp(a.altM, b.altM, t),
    lat: lerp(a.lat, b.lat, t),
    lon: lerp(a.lon, b.lon, t),
    headingDeg: lerpAngleDeg(a.headingDeg, b.headingDeg, t),
    gimbalLat: lerp(a.gimbalLat, b.gimbalLat, t),
    gimbalLon: lerp(a.gimbalLon, b.gimbalLon, t),
    gimbalAltM: lerp(a.gimbalAltM, b.gimbalAltM, t),
    gimbalHeadingDeg: lerpAngleDeg(a.gimbalHeadingDeg, b.gimbalHeadingDeg, t),
    elapsedSec: lerp(a.elapsedSec, b.elapsedSec, t),
    clockTimeMs,
  };
}

/**
 * Builds a deterministic, scrubbable cinematic replay timeline with:
 * - Wide Gaussian gimbal smoothing along the trail (so switchbacks glide smoothly)
 * - Exact first-person dive-in to each photo/video's GPS location, yaw, pitch, roll & lens FOV
 * - < 15 m stop clustering for direct media cross-fades
 * - Seamless video end-orientation alignment & zoom-out
 */
export function buildReplayTimeline(
  viewpoints: Viewpoint[],
  hikeRoute: HikeRoute,
  options?: ReplayBuildOptions
): ReplayTimelinePlan {
  const travelSpeedMps = options?.travelSpeedMps ?? 100;
  const photoHoldSec = options?.photoHoldSec ?? 4.0;
  const clusterDistanceM = options?.clusterDistanceM ?? 15;
  const introDurationSec = options?.introDurationSec ?? 1.6;
  const zoomInDurationSec = options?.zoomInDurationSec ?? 2.0;
  const zoomOutDurationSec = options?.zoomOutDurationSec ?? 1.8;
  const finaleDurationSec = options?.finaleDurationSec ?? 2.6;

  const vpById = new Map<string, Viewpoint>();
  for (const vp of viewpoints) vpById.set(vp.id, vp);

  const rawMarkers = hikeRoute.stats.stopMarkers;
  const profileForSnap = hikeRoute.stats.profile;
  const profileEndM =
    profileForSnap.length > 0 ? profileForSnap[profileForSnap.length - 1].distM : 0;

  // Guarantee every media stop opens at the exact closest location along the trail polyline
  // (monotonically ordered so out-and-backs pick the right pass and saved hikes stay aligned too!)
  const stopItems: ReplayStopItem[] = [];
  let minProjectedDistM = 0;
  for (let mIdx = 0; mIdx < rawMarkers.length; mIdx++) {
    const marker = rawMarkers[mIdx];
    const vp = vpById.get(marker.viewpointId);
    if (!vp) continue;

    let exactDistM = Math.max(minProjectedDistM, marker.distM);
    if (profileForSnap.length >= 2) {
      const prevRough = mIdx > 0 ? rawMarkers[mIdx - 1].distM : 0;
      const nextRough =
        mIdx < rawMarkers.length - 1 ? rawMarkers[mIdx + 1].distM : profileEndM;
      const searchLo =
        mIdx === 0 ? 0 : Math.max(minProjectedDistM, Math.min(marker.distM - 80, prevRough));
      const searchHi =
        mIdx === rawMarkers.length - 1
          ? profileEndM
          : Math.min(profileEndM, Math.max(marker.distM + 80, nextRough));
      const proj = projectPointOntoProfile(
        profileForSnap,
        marker.lat,
        marker.lon,
        searchLo,
        Math.max(searchLo, searchHi)
      );
      exactDistM = Math.max(minProjectedDistM, proj.distM);
    }
    minProjectedDistM = exactDistM;

    const aspect = vp.width > 0 && vp.height > 0 ? vp.width / vp.height : 16 / 9;
    const startYawDeg = normalizeAngle360(vp.calibration.startYawDeg);
    const startPitchDeg = vp.calibration.basePitchDeg;
    let endYawDeg = startYawDeg;
    let endPitchDeg = startPitchDeg;

    if (vp.source === 'video' || vp.source === 'demo') {
      const endPose = evaluateCameraPose(vp.calibration, vp.durationSec, vp.durationSec, aspect);
      endYawDeg = normalizeAngle360(endPose.yawDeg);
      endPitchDeg = endPose.pitchDeg;
    }

    const mediaDurationSec =
      vp.source === 'video'
        ? Math.max(1.5, vp.durationSec)
        : vp.source === 'demo'
          ? Math.max(3.5, Math.min(5.5, vp.durationSec))
          : photoHoldSec;

    const parsedMs = vp.recordedAt ? Date.parse(vp.recordedAt) : NaN;
    stopItems.push({
      viewpoint: vp,
      stopNumber: marker.stopNumber,
      distM: exactDistM,
      altM: marker.altM,
      lat: marker.lat,
      lon: marker.lon,
      recordedAtMs: Number.isFinite(parsedMs) ? parsedMs : null,
      startYawDeg,
      startPitchDeg,
      endYawDeg,
      endPitchDeg,
      rollDeg: vp.calibration.rollDeg,
      hfovDeg: vp.calibration.hfovDeg,
      vfovDeg: computeVerticalFovDeg(vp.calibration.hfovDeg, vp.width, vp.height),
      mediaDurationSec,
    });
  }

  // Group adjacent stops within < 15 m into quick-crossfade clusters
  const clusters: ReplayStopCluster[] = [];
  for (const item of stopItems) {
    const prev = clusters[clusters.length - 1];
    if (prev) {
      const groundDist = haversineDistanceM(prev.lat, prev.lon, item.lat, item.lon);
      const pathDelta = Math.abs(item.distM - prev.distM);
      if (groundDist < clusterDistanceM && pathDelta < clusterDistanceM * 2.2) {
        prev.stops.push(item);
        prev.exitStop = item;
        continue;
      }
    }
    clusters.push({
      clusterIndex: clusters.length,
      distM: item.distM,
      altM: item.altM,
      lat: item.lat,
      lon: item.lon,
      entryStop: item,
      exitStop: item,
      stops: [item],
      entryTurnDeg: 0,
      exitTurnDeg: 0,
      entryPreYaw: 0.16,
      entryLeadM: 0,
      exitLeadM: 0,
      exitRollOutStartU: 0.54,
    });
  }

  // Build path samples with raw local heading first, then apply wide Gaussian gimbal smoothing!
  const rawProfile = hikeRoute.stats.profile;
  const firstTimeMs = stopItems.find((s) => s.recordedAtMs !== null)?.recordedAtMs ?? null;
  const timedStops = stopItems.filter((s) => s.recordedAtMs !== null);

  const rawHeadings: number[] = rawProfile.map((pt, i) => {
    const prev = rawProfile[Math.max(0, i - 1)];
    const next = rawProfile[Math.min(rawProfile.length - 1, i + 1)];
    if (haversineDistanceM(prev.lat, prev.lon, next.lat, next.lon) >= 0.5) {
      return bearingBetween(prev.lat, prev.lon, next.lat, next.lon);
    }
    if (i > 0) return bearingBetween(rawProfile[i - 1].lat, rawProfile[i - 1].lon, pt.lat, pt.lon);
    return stopItems[0]?.startYawDeg ?? 0;
  });

  // Wide Gaussian gimbal kernel: sigmaPos = 140m, sigmaHeading = 190m (biased slightly forward)
  const sigmaPosM = 140;
  const sigmaHeadingM = 190;
  const twoSigmaPosSq = 2 * sigmaPosM * sigmaPosM;
  const twoSigmaHdgSq = 2 * sigmaHeadingM * sigmaHeadingM;

  const samples: ReplayPathSample[] = rawProfile.map((pt, i) => {
    let wPosSum = 0;
    let gLat = 0;
    let gLon = 0;
    let gAlt = 0;

    let sinSum = 0;
    let cosSum = 0;

    for (let j = 0; j < rawProfile.length; j++) {
      const d = rawProfile[j].distM - pt.distM;
      if (Math.abs(d) > 650) continue;

      const wPos = Math.exp(-(d * d) / twoSigmaPosSq);
      wPosSum += wPos;
      gLat += rawProfile[j].lat * wPos;
      gLon += rawProfile[j].lon * wPos;
      gAlt += rawProfile[j].altM * wPos;

      // Bias heading look-ahead by +70m so the gimbal naturally turns into upcoming curves
      const dAhead = d - 70;
      const wHdg = Math.exp(-(dAhead * dAhead) / twoSigmaHdgSq);
      const rad = rawHeadings[j] * DEG2RAD;
      sinSum += Math.sin(rad) * wHdg;
      cosSum += Math.cos(rad) * wHdg;
    }

    const gimbalLat = wPosSum > 0 ? gLat / wPosSum : pt.lat;
    const gimbalLon = wPosSum > 0 ? gLon / wPosSum : pt.lon;
    const gimbalAltM = wPosSum > 0 ? gAlt / wPosSum : pt.altM;
    const gimbalHeadingDeg =
      Math.hypot(sinSum, cosSum) > 1e-6
        ? normalizeAngle360(Math.atan2(sinSum, cosSum) * RAD2DEG)
        : rawHeadings[i];

    // Interpolate real clock timestamp & elapsed duration between surrounding stops
    let clockTimeMs: number | null = null;
    let elapsedSec = pt.distM / 1.15;

    if (timedStops.length >= 2 && firstTimeMs !== null) {
      let left = timedStops[0];
      let right = timedStops[timedStops.length - 1];
      for (let s = 0; s < timedStops.length - 1; s++) {
        if (pt.distM >= timedStops[s].distM && pt.distM <= timedStops[s + 1].distM) {
          left = timedStops[s];
          right = timedStops[s + 1];
          break;
        }
      }
      if (pt.distM <= timedStops[0].distM) {
        clockTimeMs = timedStops[0].recordedAtMs!;
      } else if (pt.distM >= timedStops[timedStops.length - 1].distM) {
        clockTimeMs = timedStops[timedStops.length - 1].recordedAtMs!;
      } else {
        const span = Math.max(1e-3, right.distM - left.distM);
        const frac = clamp01((pt.distM - left.distM) / span);
        clockTimeMs = Math.round(lerp(left.recordedAtMs!, right.recordedAtMs!, frac));
      }
      elapsedSec = Math.max(0, (clockTimeMs - firstTimeMs) / 1000);
    } else if (timedStops.length === 1 && firstTimeMs !== null) {
      clockTimeMs = firstTimeMs;
      elapsedSec = pt.distM / 1.15;
    }

    return {
      distM: pt.distM,
      altM: pt.altM,
      lat: pt.lat,
      lon: pt.lon,
      headingDeg: rawHeadings[i],
      gimbalLat,
      gimbalLon,
      gimbalAltM,
      gimbalHeadingDeg,
      elapsedSec,
      clockTimeMs,
    };
  });

  if (samples.length === 0 && stopItems.length > 0) {
    const s0 = stopItems[0];
    samples.push({
      distM: 0,
      altM: s0.altM,
      lat: s0.lat,
      lon: s0.lon,
      headingDeg: s0.startYawDeg,
      gimbalLat: s0.lat,
      gimbalLon: s0.lon,
      gimbalAltM: s0.altM,
      gimbalHeadingDeg: s0.startYawDeg,
      elapsedSec: 0,
      clockTimeMs: s0.recordedAtMs,
    });
  }

  // Build leg-isolated, unwrapped Gaussian gimbal rails so out-and-back summits (180° turnarounds)
  // never cancel vectors to zero or flip backwards before arriving at a stop!
  const buildLegGimbalRail = (
    fromDistM: number,
    toDistM: number,
    fallbackYaw: number
  ): ReplayPathSample[] => {
    if (samples.length === 0) return [];
    const slice: ReplayPathSample[] = [samplePathAtDistance(samples, fromDistM)];
    for (const s of samples) {
      if (s.distM > fromDistM + 0.5 && s.distM < toDistM - 0.5) {
        slice.push(s);
      }
    }
    if (toDistM > fromDistM + 0.5) {
      slice.push(samplePathAtDistance(samples, toDistM));
    }
    if (slice.length === 1) {
      return [
        {
          ...slice[0],
          gimbalLat: slice[0].lat,
          gimbalLon: slice[0].lon,
          gimbalAltM: slice[0].altM,
          gimbalHeadingDeg: fallbackYaw,
        },
      ];
    }

    // Compute tangents strictly within this leg (incoming tangent at leg end, outgoing at leg start)
    const legRawHeadings: number[] = slice.map((pt, i) => {
      const a = slice[Math.max(0, i - 1)];
      const b = slice[Math.min(slice.length - 1, i + 1)];
      if (haversineDistanceM(a.lat, a.lon, b.lat, b.lon) >= 0.5) {
        return bearingBetween(a.lat, a.lon, b.lat, b.lon);
      }
      if (i > 0 && haversineDistanceM(slice[i - 1].lat, slice[i - 1].lon, pt.lat, pt.lon) >= 0.5) {
        return bearingBetween(slice[i - 1].lat, slice[i - 1].lon, pt.lat, pt.lon);
      }
      return fallbackYaw;
    });

    // Continuously unwrap headings so scalar Gaussian smoothing never hits a 180° cancellation singularity
    const unwrapped: number[] = [legRawHeadings[0]];
    for (let i = 1; i < legRawHeadings.length; i++) {
      unwrapped.push(unwrapped[i - 1] + normalizeAngle180(legRawHeadings[i] - unwrapped[i - 1]));
    }

    return slice.map((pt, i) => {
      let wPos = 0;
      let gLat = 0;
      let gLon = 0;
      let gAlt = 0;
      let wHdg = 0;
      let gHdg = 0;

      for (let j = 0; j < slice.length; j++) {
        const d = slice[j].distM - pt.distM;
        if (Math.abs(d) > 650) continue;

        const wp = Math.exp(-(d * d) / twoSigmaPosSq);
        wPos += wp;
        gLat += slice[j].lat * wp;
        gLon += slice[j].lon * wp;
        gAlt += slice[j].altM * wp;

        const dAhead = d - 70;
        const wh = Math.exp(-(dAhead * dAhead) / twoSigmaHdgSq);
        wHdg += wh;
        gHdg += unwrapped[j] * wh;
      }

      return {
        ...pt,
        gimbalLat: wPos > 0 ? gLat / wPos : pt.lat,
        gimbalLon: wPos > 0 ? gLon / wPos : pt.lon,
        gimbalAltM: wPos > 0 ? gAlt / wPos : pt.altM,
        gimbalHeadingDeg: normalizeAngle360(wHdg > 0 ? gHdg / wHdg : unwrapped[i]),
      };
    });
  };

  const legRails: ReplayPathSample[][] = new Array(Math.max(1, clusters.length));
  for (let c = 1; c < clusters.length; c++) {
    legRails[c] = buildLegGimbalRail(
      clusters[c - 1].distM,
      clusters[c].distM,
      clusters[c - 1].exitStop.endYawDeg
    );
  }
  legRails[0] = legRails[1] ?? samples;

  // Compute exact incoming/outgoing turn angles, angle-adaptive durations, and velocity-matched
  // approach/roll-out leads for every cluster so 180° opposite-facing shots orbit gracefully
  // around the path and zoom-out always turns to see the trail BEFORE traveling forward!
  const zoomInDurs: number[] = new Array(clusters.length);
  const zoomOutDurs: number[] = new Array(clusters.length);

  for (let c = 0; c < clusters.length; c++) {
    const cluster = clusters[c];
    const inRail = legRails[c] ?? samples;
    const inSample = samplePathAtDistance(inRail, cluster.distM);
    const entryTurnDeg = Math.abs(
      normalizeAngle180(cluster.entryStop.startYawDeg - inSample.gimbalHeadingDeg)
    );
    const entryTurnFrac = clamp01(entryTurnDeg / 180);
    cluster.entryTurnDeg = entryTurnDeg;
    // Orbit up to 38% of the yaw turn around the path BEFORE zoom-in begins (more for 180° turns)
    cluster.entryPreYaw = lerp(0.16, 0.38, entryTurnFrac);
    zoomInDurs[c] = zoomInDurationSec + entryTurnFrac * 1.6;

    const isLast = c >= clusters.length - 1;
    if (!isLast) {
      const outRail = legRails[c + 1] ?? samples;
      const outSample = samplePathAtDistance(outRail, cluster.distM);
      const exitTurnDeg = Math.abs(
        normalizeAngle180(outSample.gimbalHeadingDeg - cluster.exitStop.endYawDeg)
      );
      const exitTurnFrac = clamp01(exitTurnDeg / 180);
      cluster.exitTurnDeg = exitTurnDeg;
      zoomOutDurs[c] = zoomOutDurationSec + exitTurnFrac * 1.8;
      // Pause trail travel during zoom-out until the camera has lifted & orbited to see the trail!
      cluster.exitRollOutStartU = lerp(0.54, 0.78, exitTurnFrac);
    } else {
      cluster.exitTurnDeg = 0;
      zoomOutDurs[c] = zoomOutDurationSec;
      cluster.exitRollOutStartU = 1;
    }
  }

  for (let c = 1; c < clusters.length; c++) {
    const prevCluster = clusters[c - 1];
    const cluster = clusters[c];
    const legDistM = Math.max(0, cluster.distM - prevCluster.distM);
    const maxLead = legDistM * 0.18;

    const rollOutDur = Math.max(0.2, (1 - prevCluster.exitRollOutStartU) * zoomOutDurs[c - 1]);
    prevCluster.exitLeadM = Math.min(maxLead, 0.5 * travelSpeedMps * rollOutDur, 70);

    // Final approach decelerates smoothly over the first 52% of zoom-in, leaving the rest for calm final orbit/dive
    const approachDur = 0.52 * zoomInDurs[c];
    cluster.entryLeadM = Math.min(maxLead, 0.5 * travelSpeedMps * approachDur, 85);
  }

  const totalDistanceM = samples.length > 0 ? samples[samples.length - 1].distM : 0;
  const totalElapsedSec = samples.length > 0 ? samples[samples.length - 1].elapsedSec : 0;
  const overviewCamera = computeRouteOverview(samples, legRails[0]?.[0]?.gimbalHeadingDeg ?? 0);

  const segments: ReplaySegment[] = [];
  const stopTimelineTicks: ReplayTimelinePlan['stopTimelineTicks'] = [];
  let cursor = 0;

  // 1. Intro swoop
  segments.push({
    id: 'intro',
    kind: 'intro',
    startSec: cursor,
    endSec: cursor + introDurationSec,
    clusterIndex: 0,
    fromDistM: 0,
    toDistM: clusters[0]?.distM ?? 0,
  });
  cursor += introDurationSec;

  // 2. Per-cluster travel -> first-person zoom-in -> media(s) -> zoom-out
  for (let c = 0; c < clusters.length; c++) {
    const cluster = clusters[c];

    if (c > 0) {
      const prevCluster = clusters[c - 1];
      const legDistM = Math.max(0, cluster.distM - prevCluster.distM);
      // Give short legs with large upcoming turns extra breathing time so pre-orbit stays unhurried
      const minTravelSec = 1.6 + clamp01(cluster.entryTurnDeg / 180) * 1.6;
      const travelSec = Math.max(minTravelSec, Math.min(28, legDistM / travelSpeedMps));
      segments.push({
        id: `travel-${c}`,
        kind: 'travel',
        startSec: cursor,
        endSec: cursor + travelSec,
        clusterIndex: c,
        fromDistM: prevCluster.distM,
        toDistM: cluster.distM,
      });
      cursor += travelSec;
    }

    const zInDur = zoomInDurs[c] ?? zoomInDurationSec;
    segments.push({
      id: `zoom-in-${c}`,
      kind: 'zoom-in',
      startSec: cursor,
      endSec: cursor + zInDur,
      clusterIndex: c,
      fromDistM: cluster.distM,
      toDistM: cluster.distM,
    });
    cursor += zInDur;

    for (let s = 0; s < cluster.stops.length; s++) {
      const stop = cluster.stops[s];
      stopTimelineTicks.push({
        stopNumber: stop.stopNumber,
        viewpointId: stop.viewpoint.id,
        timeSec: cursor,
        fraction: 0,
      });

      segments.push({
        id: `media-${c}-${s}`,
        kind: 'media',
        startSec: cursor,
        endSec: cursor + stop.mediaDurationSec,
        clusterIndex: c,
        stopIndexInCluster: s,
        fromDistM: cluster.distM,
        toDistM: cluster.distM,
      });
      cursor += stop.mediaDurationSec;
    }

    const zOutDur = zoomOutDurs[c] ?? zoomOutDurationSec;
    segments.push({
      id: `zoom-out-${c}`,
      kind: 'zoom-out',
      startSec: cursor,
      endSec: cursor + zOutDur,
      clusterIndex: c,
      fromDistM: cluster.distM,
      toDistM: cluster.distM,
    });
    cursor += zOutDur;
  }

  // 3. Finale pull-out to full-trail 3D overview + summary card
  segments.push({
    id: 'finale',
    kind: 'finale',
    startSec: cursor,
    endSec: cursor + finaleDurationSec,
    clusterIndex: Math.max(0, clusters.length - 1),
    fromDistM: totalDistanceM,
    toDistM: totalDistanceM,
  });
  cursor += finaleDurationSec;

  const totalDurationSec = Math.max(0.1, cursor);
  for (const tick of stopTimelineTicks) {
    tick.fraction = clamp01(tick.timeSec / totalDurationSec);
  }

  return {
    samples,
    legRails,
    clusters,
    segments,
    totalDurationSec,
    totalDistanceM,
    totalElapsedSec,
    overviewCamera,
    stopTimelineTicks,
  };
}

function easeInOutSine(t: number): number {
  const x = clamp01(t);
  return -(Math.cos(Math.PI * x) - 1) / 2;
}

function easeInQuad(t: number): number {
  const x = clamp01(t);
  return x * x;
}

function easeOutQuad(t: number): number {
  const x = clamp01(t);
  return 1 - (1 - x) * (1 - x);
}

/**
 * Cubic Hermite ease on [0, 1] with initial slope `m0` (0 <= m0 <= 1.5) and zero end slope.
 * Provides exact C1 velocity continuity out of a pre-orbited approach while landing gently at 1.
 */
function hermiteSmoothEnd(t: number, m0: number): number {
  const u = clamp01(t);
  const u2 = u * u;
  const u3 = u2 * u;
  return (m0 - 2) * u3 + (3 - 2 * m0) * u2 + m0 * u;
}

/**
 * Evaluates the exact 3D virtual camera pose, progressive trail cutoff, glowing FOV cone,
 * floating HUD telemetry, media cross-fade, and finale state for any replay timestamp.
 */
export function evaluateReplayFrame(
  plan: ReplayTimelinePlan,
  rawTimeSec: number
): ReplayFrameState {
  const timeSec = Math.max(0, Math.min(plan.totalDurationSec, rawTimeSec));
  const fraction = clamp01(timeSec / plan.totalDurationSec);

  let seg = plan.segments[plan.segments.length - 1];
  for (let i = 0; i < plan.segments.length; i++) {
    const candidate = plan.segments[i];
    if (timeSec >= candidate.startSec && timeSec < candidate.endSec) {
      seg = candidate;
      break;
    }
  }

  const segSpan = Math.max(1e-4, seg.endSec - seg.startSec);
  const u = clamp01((timeSec - seg.startSec) / segSpan);
  const cluster = plan.clusters[seg.clusterIndex] ?? plan.clusters[0];
  const prevCluster = seg.clusterIndex > 0 ? plan.clusters[seg.clusterIndex - 1] : null;
  const isLastCluster = seg.clusterIndex >= plan.clusters.length - 1;

  let camera = plan.overviewCamera;
  let traveledDistM = seg.toDistM;
  let beaconVisible = true;
  let hudOpacity = 1;
  let finaleOpacity = 0;

  let fovCone: ReplayFrameState['fovCone'] = {
    visible: false,
    lat: cluster?.lat ?? 27.9685,
    lon: cluster?.lon ?? -15.6114,
    yawDeg: cluster?.entryStop.startYawDeg ?? 0,
    hfovDeg: cluster?.entryStop.hfovDeg ?? 67,
    opacity: 0,
    pulse: 0,
    isExitCone: false,
  };

  let media: ReplayFrameState['media'] = {
    activeStop: null,
    prevStop: null,
    opacity: 0,
    crossfadeAlpha: 0,
    stopElapsedSec: 0,
    stopDurationSec: 0,
    kenBurnsScale: 1,
  };

  let activeStopNumber: number | null = cluster?.entryStop.stopNumber ?? null;

  // Dive anticipation pre-blend at the travel/intro -> zoom-in seam (stays high while orbiting!)
  const ENTRY_PRE_DIVE = 0.08;

  if (seg.kind === 'intro') {
    traveledDistM = 0;
    const rail = plan.legRails[0] ?? plan.samples;
    const firstSample = samplePathAtDistance(rail, 0);
    const entry = cluster?.entryStop;
    const preYaw = cluster?.entryPreYaw ?? 0.16;
    const preW = easeInQuad(clamp01((u - 0.4) / 0.6));
    // Gently orbit around the trail start toward Stop #1 near the end of intro
    const seamCam = entry
      ? blendChaseAndStopCamera(
          firstSample,
          computeFirstPersonStopCamera(
            entry.lat,
            entry.lon,
            entry.altM,
            entry.startYawDeg,
            entry.startPitchDeg,
            entry.rollDeg,
            entry.vfovDeg
          ),
          preYaw * preW,
          ENTRY_PRE_DIVE * preW
        )
      : computeChaseCamera(firstSample);
    camera = lerpCamera(plan.overviewCamera, seamCam, easeInOutSine(u));
    hudOpacity = lerp(0.85, 1, easeOutCubic(clamp01(u / 0.45)));
  } else if (seg.kind === 'travel') {
    // Travel seamlessly bridges the post-turn roll-out of prevCluster to the approach roll-in of cluster
    const exitLeadM = prevCluster?.exitLeadM ?? 0;
    const entryLeadM = cluster?.entryLeadM ?? 0;
    const travelStartDist = seg.fromDistM + exitLeadM;
    const travelEndDist = Math.max(travelStartDist, seg.toDistM - entryLeadM);
    traveledDistM = lerp(travelStartDist, travelEndDist, u);

    const rail = plan.legRails[seg.clusterIndex] ?? plan.samples;
    const sample = samplePathAtDistance(rail, traveledDistM);

    // Pre-orbit smoothly AROUND the trail path during the final ~1.6–3.4s of travel (capped at 48%
    // of leg so the first 52%+ is ALWAYS full-height aerial cruise after zooming out!).
    const turnFrac = cluster ? clamp01(cluster.entryTurnDeg / 180) : 0;
    const preOrbitSec = lerp(1.6, 3.4, turnFrac);
    const preOrbitWindowFrac = Math.min(0.48, preOrbitSec / segSpan);

    if (cluster && preOrbitWindowFrac > 0.01 && u > 1 - preOrbitWindowFrac) {
      const w = easeInQuad(clamp01((u - (1 - preOrbitWindowFrac)) / preOrbitWindowFrac));
      const entry = cluster.entryStop;
      const entryFp = computeFirstPersonStopCamera(
        entry.lat,
        entry.lon,
        entry.altM,
        entry.startYawDeg,
        entry.startPitchDeg,
        entry.rollDeg,
        entry.vfovDeg
      );
      camera = blendChaseAndStopCamera(
        sample,
        entryFp,
        cluster.entryPreYaw * w,
        ENTRY_PRE_DIVE * w
      );
    } else {
      camera = computeChaseCamera(sample);
    }

    hudOpacity = 1;
  } else if (seg.kind === 'zoom-in' && cluster) {
    // Decelerate smoothly onto the stop during the first 52% of zoom-in, then hold at the stop
    // while completing the final graceful orbit & descent into exact GPS eye level!
    const entryLeadM = cluster.entryLeadM;
    const approachFrac = easeOutQuad(clamp01(u / 0.52));
    traveledDistM = lerp(cluster.distM - entryLeadM, cluster.distM, approachFrac);

    const rail = plan.legRails[seg.clusterIndex] ?? plan.samples;
    const sample = samplePathAtDistance(rail, traveledDistM);
    const entry = cluster.entryStop;
    const toCam = computeFirstPersonStopCamera(
      entry.lat,
      entry.lon,
      entry.altM,
      entry.startYawDeg,
      entry.startPitchDeg,
      entry.rollDeg,
      entry.vfovDeg
    );

    // Continue smoothly from (entryPreYaw, ENTRY_PRE_DIVE) -> (1, 1) around the trail/stop anchor!
    const turnFrac = clamp01(cluster.entryTurnDeg / 180);
    const yawM0 = lerp(0.62, 1.15, turnFrac);
    const yawSweep = lerp(cluster.entryPreYaw, 1, hermiteSmoothEnd(u, yawM0));
    const diveSweep = lerp(ENTRY_PRE_DIVE, 1, hermiteSmoothEnd(u, 0.52));
    const altSweep = lerp(ENTRY_PRE_DIVE, 1, hermiteSmoothEnd(u, 0.72));
    camera = blendChaseAndStopCamera(sample, toCam, yawSweep, diveSweep, altSweep);

    // Light up the directional FOV orientation cone as we swoop in, softening cleanly as media dissolves over it
    const fadeInDurSec = Math.min(1.25, segSpan * 0.54);
    const fadeInStartU = Math.max(0.42, 1 - fadeInDurSec / segSpan);
    const entryMediaFade =
      u > fadeInStartU
        ? easeInOutCubic(clamp01((u - fadeInStartU) / Math.max(0.05, 1 - fadeInStartU)))
        : 0;

    const coneIn = easeOutCubic(clamp01((u - 0.08) / 0.34));
    const coneOut = 1 - easeInOutCubic(clamp01((u - fadeInStartU) / Math.max(0.1, 1 - fadeInStartU)));
    const coneAlpha = coneIn * Math.max(0.18, coneOut);
    fovCone = {
      visible: coneAlpha > 0.01,
      lat: entry.lat,
      lon: entry.lon,
      yawDeg: entry.startYawDeg,
      hfovDeg: entry.hfovDeg,
      opacity: coneAlpha,
      pulse: clamp01((u - 0.1) / 0.72),
      isExitCone: false,
    };

    if (entryMediaFade > 0.002) {
      media = {
        activeStop: entry,
        prevStop: null,
        opacity: entryMediaFade,
        crossfadeAlpha: 1,
        stopElapsedSec: 0,
        stopDurationSec: entry.mediaDurationSec,
        kenBurnsScale: 1.0,
      };
    }

    beaconVisible = u < 0.72;
    hudOpacity = 1 - easeInOutCubic(clamp01((u - 0.22) / Math.max(0.18, fadeInStartU - 0.22)));
    activeStopNumber = entry.stopNumber;
  } else if (seg.kind === 'media' && cluster) {
    const idx = seg.stopIndexInCluster ?? 0;
    const stop = cluster.stops[idx] ?? cluster.entryStop;
    const prevStop = idx > 0 ? cluster.stops[idx - 1] : null;
    const isLastInCluster = idx === cluster.stops.length - 1;
    const stopElapsedSec = Math.max(0, timeSec - seg.startSec);
    // First stop already finished dissolving in at the end of zoom-in; subsequent cluster stops
    // crossfade directly over prevStop with zero dip to black (~0.95s smooth dissolve).
    const crossfadeDur = Math.min(0.95, stop.mediaDurationSec * 0.34);
    const crossfadeAlpha = prevStop
      ? easeInOutCubic(clamp01(stopElapsedSec / Math.max(0.1, crossfadeDur)))
      : 1;

    traveledDistM = cluster.distM;
    hudOpacity = 0;
    beaconVisible = false;
    activeStopNumber = stop.stopNumber;

    // Behind the opaque media, silently rotate the 3D virtual camera in-place to the video's
    // exact ending position & ending orientation (endYawDeg, endPitchDeg) so zoom-out starts there!
    const alignedToExit = isLastInCluster && stopElapsedSec >= 0.12;
    const bgStop = alignedToExit ? cluster.exitStop : cluster.entryStop;
    const bgYaw = alignedToExit ? bgStop.endYawDeg : bgStop.startYawDeg;
    const bgPitch = alignedToExit ? bgStop.endPitchDeg : bgStop.startPitchDeg;

    camera = computeFirstPersonStopCamera(
      bgStop.lat,
      bgStop.lon,
      bgStop.altM,
      bgYaw,
      bgPitch,
      bgStop.rollDeg,
      bgStop.vfovDeg
    );

    fovCone = {
      visible: true,
      lat: bgStop.lat,
      lon: bgStop.lon,
      yawDeg: bgYaw,
      hfovDeg: bgStop.hfovDeg,
      opacity: alignedToExit ? 0.55 : 0.25,
      pulse: 1,
      isExitCone: alignedToExit && bgStop.viewpoint.source === 'video',
    };

    const kenBurnsScale = stop.viewpoint.source === 'photo' ? lerp(1.0, 1.032, u) : 1.0;

    media = {
      activeStop: stop,
      prevStop: prevStop && crossfadeAlpha < 0.995 ? prevStop : null,
      opacity: 1,
      crossfadeAlpha,
      stopElapsedSec,
      stopDurationSec: stop.mediaDurationSec,
      kenBurnsScale,
    };
  } else if (seg.kind === 'zoom-out' && cluster) {
    const exit = cluster.exitStop;
    const fromCam = computeFirstPersonStopCamera(
      exit.lat,
      exit.lon,
      exit.altM,
      exit.endYawDeg,
      exit.endPitchDeg,
      exit.rollDeg,
      exit.vfovDeg
    );

    const exitTurnFrac = clamp01(cluster.exitTurnDeg / 180);
    // Keep the trail beacon PAUSED at the stop until the camera has lifted & orbited around
    // to clearly see the outgoing trail ahead, THEN smoothly accelerate into travel!
    const rollOutStartU = cluster.exitRollOutStartU;
    const rollOutSpan = Math.max(0.05, 1 - rollOutStartU);
    const rollOutFrac = isLastCluster ? 0 : easeInQuad(clamp01((u - rollOutStartU) / rollOutSpan));
    traveledDistM = lerp(cluster.distM, cluster.distM + cluster.exitLeadM, rollOutFrac);

    const nextRail = plan.legRails[seg.clusterIndex + 1] ?? plan.samples;
    const sample = samplePathAtDistance(nextRail, traveledDistM);

    // Unhurried smooth dissolve out (~1.15s) overlapping the beginning of the 3D pull-back
    const mediaFadeEndU = Math.min(0.56, 1.15 / segSpan);
    const mediaFadeOut = 1 - easeInOutCubic(clamp01(u / Math.max(0.05, mediaFadeEndU)));

    if (isLastCluster) {
      const nextCam = lerpCamera(fromCam, plan.overviewCamera, 0.38);
      const camProgress = easeInOutSine(clamp01((u - 0.14) / 0.86));
      camera = lerpCamera(fromCam, nextCam, camProgress);
    } else {
      // Lift out AND orbit around the stop so full aerial altitude & trail alignment
      // complete cleanly by u = 0.88 (giving the gimbal spring time to settle at full height!)
      const liftStartU = 0.14;
      const yawEndU = Math.max(0.76, Math.min(0.88, rollOutStartU + 0.02));
      const yawDone = easeInOutSine(clamp01((u - liftStartU) / Math.max(0.2, yawEndU - liftStartU)));
      const diveDone = easeInOutSine(clamp01((u - liftStartU) / (0.88 - liftStartU)));
      camera = blendChaseAndStopCamera(sample, fromCam, 1 - yawDone, 1 - diveDone, 1 - diveDone);
    }

    const coneFadeOut = 1 - easeInOutCubic(clamp01((u - 0.24) / Math.max(0.35, 0.5 - exitTurnFrac * 0.1)));
    fovCone = {
      visible: coneFadeOut > 0.01,
      lat: exit.lat,
      lon: exit.lon,
      yawDeg: exit.endYawDeg,
      hfovDeg: exit.hfovDeg,
      opacity: 0.8 * coneFadeOut,
      pulse: 1,
      isExitCone: exit.viewpoint.source === 'video',
    };

    if (mediaFadeOut > 0.002) {
      media = {
        activeStop: exit,
        prevStop: null,
        opacity: mediaFadeOut,
        crossfadeAlpha: 1,
        stopElapsedSec: exit.mediaDurationSec,
        stopDurationSec: exit.mediaDurationSec,
        kenBurnsScale: exit.viewpoint.source === 'photo' ? 1.032 : 1.0,
      };
    }

    hudOpacity = isLastCluster ? 0 : easeOutCubic(clamp01((u - mediaFadeEndU * 0.82) / 0.36));
    beaconVisible = u > mediaFadeEndU * 0.65;
    activeStopNumber = exit.stopNumber;
  } else if (seg.kind === 'finale') {
    traveledDistM = plan.totalDistanceM;
    const lastCluster = plan.clusters[plan.clusters.length - 1];
    const startCam = lastCluster
      ? lerpCamera(
          computeFirstPersonStopCamera(
            lastCluster.exitStop.lat,
            lastCluster.exitStop.lon,
            lastCluster.exitStop.altM,
            lastCluster.exitStop.endYawDeg,
            lastCluster.exitStop.endPitchDeg,
            lastCluster.exitStop.rollDeg,
            lastCluster.exitStop.vfovDeg
          ),
          plan.overviewCamera,
          0.38
        )
      : plan.overviewCamera;

    const endBearing = normalizeAngle360(plan.overviewCamera.bearing + 20);
    const endOverview: ReplayCameraState = {
      ...plan.overviewCamera,
      bearing: endBearing,
    };

    camera = lerpCamera(startCam, endOverview, easeInOutSine(u));
    hudOpacity = 0;
    beaconVisible = true;
    finaleOpacity = easeOutCubic(clamp01((u - 0.42) / 0.48));
    activeStopNumber = lastCluster?.exitStop.stopNumber ?? null;
  }

  const currentSample = samplePathAtDistance(plan.samples, traveledDistM);

  return {
    timeSec,
    fraction,
    phase: seg.kind,
    camera,
    traveledDistM,
    beacon: {
      visible: beaconVisible,
      lat: currentSample.lat,
      lon: currentSample.lon,
      altM: currentSample.altM,
      headingDeg: currentSample.headingDeg,
    },
    hud: {
      opacity: hudOpacity,
      distM: currentSample.distM,
      elapsedSec: currentSample.elapsedSec,
      clockTimeMs: currentSample.clockTimeMs,
      altM: currentSample.altM,
    },
    fovCone,
    media,
    finaleOpacity,
    activeClusterIndex: seg.clusterIndex,
    activeStopNumber,
  };
}
