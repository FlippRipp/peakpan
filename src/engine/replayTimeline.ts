import type { HikeRoute, Viewpoint } from '../types';
import {
  EARTH_RADIUS_M,
  evaluateCameraPose,
  normalizeAngle180,
  normalizeAngle360,
} from './geo';

function haversineDistanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export interface ReplayCameraState {
  lat: number;
  lon: number;
  zoom: number;
  pitch: number;
  bearing: number;
}

export interface ReplayPathSample {
  distM: number;
  altM: number;
  lat: number;
  lon: number;
  headingDeg: number;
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
  endYawDeg: number;
  hfovDeg: number;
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
  introDurationSec?: number; // default 1.5 s
  zoomInDurationSec?: number; // default 1.6 s
  zoomOutDurationSec?: number; // default 1.5 s
  finaleDurationSec?: number; // default 2.6 s
}

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

export function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

export function easeInOutCubic(t: number): number {
  const x = clamp01(t);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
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

function lerpCamera(a: ReplayCameraState, b: ReplayCameraState, t: number): ReplayCameraState {
  return {
    lat: lerp(a.lat, b.lat, t),
    lon: lerp(a.lon, b.lon, t),
    zoom: lerp(a.zoom, b.zoom, t),
    pitch: lerp(a.pitch, b.pitch, t),
    bearing: lerpAngleDeg(a.bearing, b.bearing, t),
  };
}

function computeRouteOverview(samples: ReplayPathSample[], fallbackYaw: number): ReplayCameraState {
  if (samples.length === 0) {
    return { lat: 27.9685, lon: -15.6114, zoom: 13.4, pitch: 56, bearing: fallbackYaw };
  }

  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;

  for (const s of samples) {
    if (s.lat < minLat) minLat = s.lat;
    if (s.lat > maxLat) maxLat = s.lat;
    if (s.lon < minLon) minLon = s.lon;
    if (s.lon > maxLon) maxLon = s.lon;
  }

  const centerLat = (minLat + maxLat) * 0.5;
  const centerLon = (minLon + maxLon) * 0.5;
  const spanM = Math.max(
    220,
    haversineDistanceM(minLat, minLon, maxLat, maxLon)
  );

  // Calibrated for portrait mobile & desktop 3D tilted view so the full route fits cleanly
  const zoom = Math.max(10.8, Math.min(14.8, 15.6 - Math.log2(spanM / 280)));
  return {
    lat: centerLat,
    lon: centerLon,
    zoom,
    pitch: 56,
    bearing: normalizeAngle360(fallbackYaw - 12),
  };
}

function computeChaseCamera(sample: ReplayPathSample, totalDistM: number): ReplayCameraState {
  // Look slightly ahead of the beacon so the moving dot sits in the lower-third foreground
  const lookAheadM = Math.max(45, Math.min(95, totalDistM * 0.045));
  const target = offsetLatLon(sample.lat, sample.lon, sample.headingDeg, lookAheadM);
  return {
    lat: target.lat,
    lon: target.lon,
    zoom: 15.05,
    pitch: 64,
    bearing: sample.headingDeg,
  };
}

function computeStopFocusCamera(lat: number, lon: number, yawDeg: number): ReplayCameraState {
  // Position center just slightly forward along the camera heading so the stop & glowing FOV cone
  // frame the exact mountain direction before cross-fading to the media.
  const target = offsetLatLon(lat, lon, yawDeg, 55);
  return {
    lat: target.lat,
    lon: target.lon,
    zoom: 16.05,
    pitch: 74,
    bearing: normalizeAngle360(yawDeg),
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
      elapsedSec: 0,
      clockTimeMs: null,
    };
  }
  if (samples.length === 1 || distM <= samples[0].distM) return samples[0];
  const last = samples[samples.length - 1];
  if (distM >= last.distM) return last;

  // Binary search for segment containing distM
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
    elapsedSec: lerp(a.elapsedSec, b.elapsedSec, t),
    clockTimeMs,
  };
}

/**
 * Builds a deterministic, scrubbable cinematic replay timeline from the reconstructed hike route
 * and chronologically ordered viewpoints.
 */
export function buildReplayTimeline(
  viewpoints: Viewpoint[],
  hikeRoute: HikeRoute,
  options?: ReplayBuildOptions
): ReplayTimelinePlan {
  const travelSpeedMps = options?.travelSpeedMps ?? 100;
  const photoHoldSec = options?.photoHoldSec ?? 4.0;
  const clusterDistanceM = options?.clusterDistanceM ?? 15;
  const introDurationSec = options?.introDurationSec ?? 1.5;
  const zoomInDurationSec = options?.zoomInDurationSec ?? 1.6;
  const zoomOutDurationSec = options?.zoomOutDurationSec ?? 1.5;
  const finaleDurationSec = options?.finaleDurationSec ?? 2.6;

  const vpById = new Map<string, Viewpoint>();
  for (const vp of viewpoints) vpById.set(vp.id, vp);

  // Build ordered stop items aligned with hikeRoute.stats.stopMarkers
  const stopItems: ReplayStopItem[] = [];
  for (const marker of hikeRoute.stats.stopMarkers) {
    const vp = vpById.get(marker.viewpointId);
    if (!vp) continue;
    const aspect = vp.width > 0 && vp.height > 0 ? vp.width / vp.height : 16 / 9;
    const startYawDeg = normalizeAngle360(vp.calibration.startYawDeg);
    let endYawDeg = startYawDeg;

    if (vp.source === 'video' || vp.source === 'demo') {
      const endPose = evaluateCameraPose(vp.calibration, vp.durationSec, vp.durationSec, aspect);
      endYawDeg = normalizeAngle360(endPose.yawDeg);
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
      distM: marker.distM,
      altM: marker.altM,
      lat: marker.lat,
      lon: marker.lon,
      recordedAtMs: Number.isFinite(parsedMs) ? parsedMs : null,
      startYawDeg,
      endYawDeg,
      hfovDeg: vp.calibration.hfovDeg,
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
    });
  }

  // Build smoothed path samples with heading & interpolated elapsed/clock timestamps
  const rawProfile = hikeRoute.stats.profile;
  const firstTimeMs = stopItems.find((s) => s.recordedAtMs !== null)?.recordedAtMs ?? null;

  const samples: ReplayPathSample[] = rawProfile.map((pt, i) => {
    // Smoothed forward heading using a +/- 3 sample look-ahead window
    let sinSum = 0;
    let cosSum = 0;
    const lookBack = Math.max(0, i - 1);
    const lookFwd = Math.min(rawProfile.length - 1, i + 4);
    for (let k = lookBack; k < lookFwd; k++) {
      const a = rawProfile[k];
      const b = rawProfile[k + 1];
      const segM = haversineDistanceM(a.lat, a.lon, b.lat, b.lon);
      if (segM < 0.5) continue;
      const weight = k >= i ? 1.4 : 0.6;
      const brg = bearingBetween(a.lat, a.lon, b.lat, b.lon) * DEG2RAD;
      sinSum += Math.sin(brg) * segM * weight;
      cosSum += Math.cos(brg) * segM * weight;
    }

    let headingDeg = stopItems[0]?.startYawDeg ?? 0;
    if (Math.hypot(sinSum, cosSum) > 1e-6) {
      headingDeg = normalizeAngle360(Math.atan2(sinSum, cosSum) * RAD2DEG);
    } else if (i > 0) {
      headingDeg = bearingBetween(rawProfile[i - 1].lat, rawProfile[i - 1].lon, pt.lat, pt.lon);
    }

    // Interpolate real clock timestamp & elapsed duration between surrounding stops
    let clockTimeMs: number | null = null;
    let elapsedSec = pt.distM / 1.15;

    const timedStops = stopItems.filter((s) => s.recordedAtMs !== null);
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
      headingDeg,
      elapsedSec,
      clockTimeMs,
    };
  });

  // Ensure at least one sample exists for single-stop hikes
  if (samples.length === 0 && stopItems.length > 0) {
    const s0 = stopItems[0];
    samples.push({
      distM: 0,
      altM: s0.altM,
      lat: s0.lat,
      lon: s0.lon,
      headingDeg: s0.startYawDeg,
      elapsedSec: 0,
      clockTimeMs: s0.recordedAtMs,
    });
  }

  const totalDistanceM = samples.length > 0 ? samples[samples.length - 1].distM : 0;
  const totalElapsedSec =
    samples.length > 0 ? samples[samples.length - 1].elapsedSec : 0;
  const overviewCamera = computeRouteOverview(samples, samples[0]?.headingDeg ?? 0);

  // Assemble deterministic sequential timeline segments
  const segments: ReplaySegment[] = [];
  const stopTimelineTicks: ReplayTimelinePlan['stopTimelineTicks'] = [];
  let cursor = 0;

  // 1. Intro swoop (1.5s)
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

  // 2. Per-cluster travel -> zoom-in -> media(s) -> zoom-out
  for (let c = 0; c < clusters.length; c++) {
    const cluster = clusters[c];

    if (c > 0) {
      const prevCluster = clusters[c - 1];
      const legDistM = Math.max(0, cluster.distM - prevCluster.distM);
      // Constant ~100 m/s ground speed with a gentle 1.2s minimum glide for very short legs
      const travelSec = Math.max(1.2, Math.min(28, legDistM / travelSpeedMps));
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

    // Zoom-in & orientation FOV light-up
    segments.push({
      id: `zoom-in-${c}`,
      kind: 'zoom-in',
      startSec: cursor,
      endSec: cursor + zoomInDurationSec,
      clusterIndex: c,
      fromDistM: cluster.distM,
      toDistM: cluster.distM,
    });
    cursor += zoomInDurationSec;

    // One media segment per stop in the cluster (< 15m stops cross-fade directly!)
    for (let s = 0; s < cluster.stops.length; s++) {
      const stop = cluster.stops[s];
      stopTimelineTicks.push({
        stopNumber: stop.stopNumber,
        viewpointId: stop.viewpoint.id,
        timeSec: cursor,
        fraction: 0, // filled after totalDurationSec is known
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

    // Zoom-out from exitStop position & end orientation (video endYawDeg or photo yaw)
    segments.push({
      id: `zoom-out-${c}`,
      kind: 'zoom-out',
      startSec: cursor,
      endSec: cursor + zoomOutDurationSec,
      clusterIndex: c,
      fromDistM: cluster.distM,
      toDistM: cluster.distM,
    });
    cursor += zoomOutDurationSec;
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
    clusters,
    segments,
    totalDurationSec,
    totalDistanceM,
    totalElapsedSec,
    overviewCamera,
    stopTimelineTicks,
  };
}

/**
 * Evaluates the exact 3D camera pose, progressive trail cutoff, glowing FOV cone,
 * floating HUD telemetry, media crossfade, and finale state for any replay timestamp.
 */
export function evaluateReplayFrame(
  plan: ReplayTimelinePlan,
  rawTimeSec: number
): ReplayFrameState {
  const timeSec = Math.max(0, Math.min(plan.totalDurationSec, rawTimeSec));
  const fraction = clamp01(timeSec / plan.totalDurationSec);

  // Locate active segment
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
  const isLastCluster = seg.clusterIndex >= plan.clusters.length - 1;

  // Base fallback values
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

  if (seg.kind === 'intro') {
    traveledDistM = 0;
    const firstSample = samplePathAtDistance(plan.samples, 0);
    const targetChase = computeChaseCamera(firstSample, plan.totalDistanceM);
    const e = easeInOutCubic(u);
    camera = lerpCamera(plan.overviewCamera, targetChase, e);
    hudOpacity = lerp(0.85, 1, easeOutCubic(clamp01(u / 0.45)));
  } else if (seg.kind === 'travel') {
    traveledDistM = lerp(seg.fromDistM, seg.toDistM, u);
    const sample = samplePathAtDistance(plan.samples, traveledDistM);
    camera = computeChaseCamera(sample, plan.totalDistanceM);
    hudOpacity = 1;
  } else if (seg.kind === 'zoom-in' && cluster) {
    traveledDistM = cluster.distM;
    const sample = samplePathAtDistance(plan.samples, traveledDistM);
    const fromCam = computeChaseCamera(sample, plan.totalDistanceM);
    const toCam = computeStopFocusCamera(
      cluster.entryStop.lat,
      cluster.entryStop.lon,
      cluster.entryStop.startYawDeg
    );
    const e = easeInOutCubic(u);
    camera = lerpCamera(fromCam, toCam, e);

    // Light up the directional FOV orientation cone as the camera locks onto the stop
    const coneAlpha = easeOutCubic(clamp01((u - 0.18) / 0.52));
    fovCone = {
      visible: coneAlpha > 0.01,
      lat: cluster.entryStop.lat,
      lon: cluster.entryStop.lon,
      yawDeg: cluster.entryStop.startYawDeg,
      hfovDeg: cluster.entryStop.hfovDeg,
      opacity: coneAlpha,
      pulse: clamp01((u - 0.25) / 0.75),
      isExitCone: false,
    };

    // Fade HUD out completely right before the media cross-fade begins
    hudOpacity = 1 - easeInOutCubic(clamp01((u - 0.6) / 0.36));
    activeStopNumber = cluster.entryStop.stopNumber;
  } else if (seg.kind === 'media' && cluster) {
    const idx = seg.stopIndexInCluster ?? 0;
    const stop = cluster.stops[idx] ?? cluster.entryStop;
    const prevStop = idx > 0 ? cluster.stops[idx - 1] : null;
    const isLastInCluster = idx === cluster.stops.length - 1;
    const stopElapsedSec = Math.max(0, timeSec - seg.startSec);
    const fadeInDur = Math.min(0.48, stop.mediaDurationSec * 0.25);
    const fadeAlpha = easeOutCubic(clamp01(stopElapsedSec / fadeInDur));

    traveledDistM = cluster.distM;
    hudOpacity = 0;
    beaconVisible = false;
    activeStopNumber = stop.stopNumber;

    // Behind the opaque fullscreen media, pre-align the 3D map to the exit stop's
    // ending position & ending orientation (crucial for videos that pan to a new heading!)
    const alignedToExit = isLastInCluster && stopElapsedSec >= fadeInDur;
    const bgStop = alignedToExit ? cluster.exitStop : cluster.entryStop;
    const bgYaw = alignedToExit ? cluster.exitStop.endYawDeg : cluster.entryStop.startYawDeg;

    camera = computeStopFocusCamera(bgStop.lat, bgStop.lon, bgYaw);
    fovCone = {
      visible: true,
      lat: bgStop.lat,
      lon: bgStop.lon,
      yawDeg: bgYaw,
      hfovDeg: bgStop.hfovDeg,
      opacity: 1,
      pulse: 1,
      isExitCone: alignedToExit && bgStop.viewpoint.source === 'video',
    };

    const kenBurnsScale =
      stop.viewpoint.source === 'photo' ? lerp(1.0, 1.035, u) : 1.0;

    media = {
      activeStop: stop,
      prevStop: prevStop && fadeAlpha < 0.99 ? prevStop : null,
      opacity: prevStop ? 1 : fadeAlpha,
      crossfadeAlpha: prevStop ? fadeAlpha : 1,
      stopElapsedSec,
      stopDurationSec: stop.mediaDurationSec,
      kenBurnsScale,
    };
  } else if (seg.kind === 'zoom-out' && cluster) {
    traveledDistM = cluster.distM;
    const exitStop = cluster.exitStop;
    const fromCam = computeStopFocusCamera(exitStop.lat, exitStop.lon, exitStop.endYawDeg);

    // Target camera is the next leg's chase-cam (or an intermediate pull-back before finale)
    const sample = samplePathAtDistance(plan.samples, traveledDistM);
    const nextCam = isLastCluster
      ? lerpCamera(fromCam, plan.overviewCamera, 0.35)
      : computeChaseCamera(sample, plan.totalDistanceM);

    // Phase A (u: 0 -> 0.30): fade media out cleanly revealing the aligned 3D exit orientation + lit FOV cone
    // Phase B (u: 0.22 -> 1.0): smoothly zoom out & swing back into the chase-cam
    const mediaFadeOut = 1 - easeInOutCubic(clamp01(u / 0.3));
    const camProgress = easeInOutCubic(clamp01((u - 0.18) / 0.82));
    camera = lerpCamera(fromCam, nextCam, camProgress);

    const coneFadeOut = 1 - easeInOutCubic(clamp01((u - 0.25) / 0.5));
    fovCone = {
      visible: coneFadeOut > 0.01,
      lat: exitStop.lat,
      lon: exitStop.lon,
      yawDeg: exitStop.endYawDeg,
      hfovDeg: exitStop.hfovDeg,
      opacity: coneFadeOut,
      pulse: 1,
      isExitCone: exitStop.viewpoint.source === 'video',
    };

    if (mediaFadeOut > 0.01) {
      media = {
        activeStop: exitStop,
        prevStop: null,
        opacity: mediaFadeOut,
        crossfadeAlpha: 1,
        stopElapsedSec: exitStop.mediaDurationSec,
        stopDurationSec: exitStop.mediaDurationSec,
        kenBurnsScale: exitStop.viewpoint.source === 'photo' ? 1.035 : 1.0,
      };
    }

    hudOpacity = isLastCluster ? 0 : easeOutCubic(clamp01((u - 0.38) / 0.45));
    beaconVisible = u > 0.22;
    activeStopNumber = exitStop.stopNumber;
  } else if (seg.kind === 'finale') {
    traveledDistM = plan.totalDistanceM;
    const lastCluster = plan.clusters[plan.clusters.length - 1];
    const startCam = lastCluster
      ? lerpCamera(
          computeStopFocusCamera(
            lastCluster.exitStop.lat,
            lastCluster.exitStop.lon,
            lastCluster.exitStop.endYawDeg
          ),
          plan.overviewCamera,
          0.35
        )
      : plan.overviewCamera;

    const endOverview: ReplayCameraState = {
      ...plan.overviewCamera,
      bearing: normalizeAngle360(plan.overviewCamera.bearing + 20),
    };

    camera = lerpCamera(startCam, endOverview, easeInOutCubic(u));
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
