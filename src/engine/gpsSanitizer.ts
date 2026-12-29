import type { TrailGraph, Viewpoint } from '../types';
import type { ElevationField } from './dem';
import { EARTH_RADIUS_M } from './geo';
import { compareViewpointsChronologically, reconstructHikeRoute } from './trailRouter';

function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function getTimestampMs(vp: Viewpoint): number | null {
  if (!vp.recordedAt) return null;
  const ms = Date.parse(vp.recordedAt);
  return Number.isFinite(ms) ? ms : null;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

export interface GpsRepairResult {
  viewpoints: Viewpoint[];
  repairedIds: string[]; // Embedded GPS outliers detected & replaced
  inferredUnplacedIds: string[]; // Missing-GPS stops inferred from nearby geotagged stops
}

/**
 * Detects broken / stale GPS stamps (e.g. Android cached location jumps far away from
 * chronologically adjacent shots at impossible hiking speeds) and infers their true
 * location from chronologically neighboring trusted stops.
 *
 * Also infers positions for GPS-less ('unplaced') stops whenever at least one trusted
 * geotagged stop exists in the hike.
 */
export function repairBrokenGpsStops(
  rawViewpoints: Viewpoint[],
  dem?: ElevationField | null
): GpsRepairResult {
  if (rawViewpoints.length === 0) {
    return { viewpoints: [], repairedIds: [], inferredUnplacedIds: [] };
  }

  const ordered = [...rawViewpoints].sort(compareViewpointsChronologically);
  const brokenIds = new Set<string>();

  // Only embedded camera GPS stops are candidates for outlier detection;
  // user 'manual' pins and 'demo' stops are always respected.
  const isCandidate = (v: Viewpoint) =>
    v.gpsSource === 'exif-metadata' || v.gpsSource === 'mp4-metadata';
  const isTrusted = (v: Viewpoint) =>
    (isCandidate(v) || v.gpsSource === 'manual' || v.gpsSource === 'demo') && !brokenIds.has(v.id);

  // Pass 1: Global spatial outlier check (>= 3 geotagged stops)
  // Catches a stop stuck at a hotel/town > 4.5 km away from every other stop when implied speed > 5.5 m/s (~20 km/h)
  const initialTrusted = ordered.filter(isTrusted);
  if (initialTrusted.length >= 3) {
    for (let i = 0; i < initialTrusted.length; i++) {
      const vp = initialTrusted[i];
      if (!isCandidate(vp)) continue;

      let nearestSpatialM = Infinity;
      for (let j = 0; j < initialTrusted.length; j++) {
        if (i === j) continue;
        const d = haversineM(
          vp.location.lat,
          vp.location.lon,
          initialTrusted[j].location.lat,
          initialTrusted[j].location.lon
        );
        if (d < nearestSpatialM) nearestSpatialM = d;
      }

      if (nearestSpatialM > 4500) {
        const tCur = getTimestampMs(vp);
        const prev = i > 0 ? initialTrusted[i - 1] : null;
        const next = i < initialTrusted.length - 1 ? initialTrusted[i + 1] : null;

        const speedTo = (other: Viewpoint | null): number => {
          if (!other) return Infinity;
          const d = haversineM(vp.location.lat, vp.location.lon, other.location.lat, other.location.lon);
          const tO = getTimestampMs(other);
          const dtSec = tCur !== null && tO !== null ? Math.max(15, Math.abs(tCur - tO) / 1000) : 600;
          return d / dtSec;
        };

        const vPrev = speedTo(prev);
        const vNext = speedTo(next);
        if (Math.min(vPrev, vNext) > 5.5) {
          brokenIds.add(vp.id);
        }
      }
    }
  }

  // Pass 2: Iterative kinematic teleportation / stale-GPS spike check
  for (let pass = 0; pass < 5; pass++) {
    const trusted = ordered.filter(isTrusted);
    if (trusted.length < 3) break;

    let flaggedAny = false;

    for (let i = 0; i < trusted.length; i++) {
      const cur = trusted[i];
      if (!isCandidate(cur)) continue;
      const tCur = getTimestampMs(cur);

      if (i > 0 && i < trusted.length - 1) {
        // Interior stop: compare legs (prev -> cur -> next) against bridge (prev -> next)
        const prev = trusted[i - 1];
        const next = trusted[i + 1];
        const tPrev = getTimestampMs(prev);
        const tNext = getTimestampMs(next);

        const dPrev = haversineM(prev.location.lat, prev.location.lon, cur.location.lat, cur.location.lon);
        const dNext = haversineM(cur.location.lat, cur.location.lon, next.location.lat, next.location.lon);
        const dBridge = haversineM(prev.location.lat, prev.location.lon, next.location.lat, next.location.lon);

        const dtPrev = tCur !== null && tPrev !== null ? Math.max(15, Math.abs(tCur - tPrev) / 1000) : 300;
        const dtNext = tNext !== null && tCur !== null ? Math.max(15, Math.abs(tNext - tCur) / 1000) : 300;
        const dtBridge = tNext !== null && tPrev !== null ? Math.max(15, Math.abs(tNext - tPrev) / 1000) : 600;

        const vPrev = dPrev / dtPrev;
        const vNext = dNext / dtNext;
        const vBridge = dBridge / dtBridge;

        // Impossible speed on both sides (> 4.5 m/s ≈ 16.2 km/h mountain hike) while bridge is plausible
        const isTriangleSpike =
          dPrev > 200 &&
          dNext > 200 &&
          vPrev > 4.5 &&
          vNext > 4.5 &&
          (vBridge <= 4.5 || dBridge < 0.45 * (dPrev + dNext));

        // Stale cached GPS jump: jumps > 600 m in < 2 min and snaps straight back
        const isStaleJump =
          (dPrev > 600 && vPrev > 5.0 && dBridge < 0.35 * (dPrev + dNext)) ||
          (dNext > 600 && vNext > 5.0 && dBridge < 0.35 * (dPrev + dNext));

        if (isTriangleSpike || isStaleJump) {
          brokenIds.add(cur.id);
          flaggedAny = true;
          break; // Re-evaluate cleanly with outlier removed
        }
      } else {
        // Boundary stop (first or last): check impossible speed vs immediate neighbor
        const nb = i === 0 ? trusted[1] : trusted[trusted.length - 2];
        const nb2 = i === 0 ? trusted[2] : trusted[trusted.length - 3];
        const tNb = getTimestampMs(nb);
        const tNb2 = getTimestampMs(nb2);

        const dEdge = haversineM(cur.location.lat, cur.location.lon, nb.location.lat, nb.location.lon);
        const dtEdge = tCur !== null && tNb !== null ? Math.max(15, Math.abs(tCur - tNb) / 1000) : 300;
        const vEdge = dEdge / dtEdge;

        const dInner = haversineM(nb.location.lat, nb.location.lon, nb2.location.lat, nb2.location.lon);
        const dtInner = tNb !== null && tNb2 !== null ? Math.max(15, Math.abs(tNb - tNb2) / 1000) : 300;
        const vInner = dInner / dtInner;

        if (dEdge > 400 && vEdge > 5.5 && vInner <= 4.8) {
          brokenIds.add(cur.id);
          flaggedAny = true;
          break;
        }
      }
    }

    if (!flaggedAny) break;
  }

  // Pass 3: Infer locations for every broken GPS outlier and any unplaced stop
  const trustedIndices: number[] = [];
  for (let i = 0; i < ordered.length; i++) {
    if (isTrusted(ordered[i])) trustedIndices.push(i);
  }

  if (trustedIndices.length === 0) {
    return { viewpoints: ordered, repairedIds: [], inferredUnplacedIds: [] };
  }

  const repairedIds: string[] = [];
  const inferredUnplacedIds: string[] = [];

  const repaired = ordered.map((vp, idx) => {
    const isBroken = brokenIds.has(vp.id);
    const isUnplaced = vp.gpsSource === 'unplaced';
    if (!isBroken && !isUnplaced) return vp;

    // Locate closest chronological trusted stop before and after idx
    let leftIdx = -1;
    let rightIdx = -1;
    for (const ti of trustedIndices) {
      if (ti < idx) leftIdx = ti;
      else if (ti > idx && rightIdx === -1) {
        rightIdx = ti;
        break;
      }
    }

    let lat: number;
    let lon: number;
    let alt: number;

    if (leftIdx !== -1 && rightIdx !== -1) {
      const left = ordered[leftIdx];
      const right = ordered[rightIdx];
      const tCur = getTimestampMs(vp);
      const tL = getTimestampMs(left);
      const tR = getTimestampMs(right);

      const alpha =
        tCur !== null && tL !== null && tR !== null && tR > tL
          ? clamp01((tCur - tL) / (tR - tL))
          : clamp01((idx - leftIdx) / (rightIdx - leftIdx));

      lat = left.location.lat + (right.location.lat - left.location.lat) * alpha;
      lon = left.location.lon + (right.location.lon - left.location.lon) * alpha;
      alt = dem
        ? Math.round(dem.sampleElevation(lat, lon))
        : Math.round(left.location.alt + (right.location.alt - left.location.alt) * alpha);
    } else {
      const anchor = ordered[leftIdx !== -1 ? leftIdx : rightIdx];
      lat = anchor.location.lat;
      lon = anchor.location.lon;
      alt = anchor.location.alt;
    }

    if (isBroken) repairedIds.push(vp.id);
    else inferredUnplacedIds.push(vp.id);

    const mediaLabel = vp.source === 'video' ? 'Video' : 'Photo';
    return {
      ...vp,
      location: { lat, lon, alt },
      gpsSource: 'inferred' as const,
      subtitle: isBroken
        ? `${mediaLabel} · Broken GPS repaired`
        : `${mediaLabel} · GPS inferred from nearby stops`,
    };
  });

  return { viewpoints: repaired, repairedIds, inferredUnplacedIds };
}

/**
 * Refines 'inferred' stops sandwiched between two trusted geotagged stops by placing them
 * directly along the reconstructed OSM walking trail at their chronological time fraction.
 */
export function snapInferredStopsToTrails(
  viewpoints: Viewpoint[],
  graph: TrailGraph,
  dem: ElevationField
): Viewpoint[] {
  if (graph.edges.length === 0) return viewpoints;
  const hasInferred = viewpoints.some((v) => v.gpsSource === 'inferred');
  if (!hasInferred) return viewpoints;

  const ordered = [...viewpoints].sort(compareViewpointsChronologically);
  const trustedIndices: number[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const src = ordered[i].gpsSource;
    if (src !== 'inferred' && src !== 'unplaced') trustedIndices.push(i);
  }
  if (trustedIndices.length < 2) return ordered;

  // Cache reconstructed trail leg between adjacent trusted stop pairs
  const legPathCache = new Map<string, { pts: Array<{ lat: number; lon: number; cumM: number }>; totalM: number } | null>();

  const getTrailLeg = (left: Viewpoint, right: Viewpoint) => {
    const key = `${left.id}->${right.id}`;
    if (legPathCache.has(key)) return legPathCache.get(key)!;
    const subRoute = reconstructHikeRoute([left, right], graph, dem, { snapToTrails: true });
    if (subRoute.legs.length !== 1 || subRoute.legs[0].mode === 'direct' || subRoute.fullPath.length < 2) {
      legPathCache.set(key, null);
      return null;
    }
    const pts: Array<{ lat: number; lon: number; cumM: number }> = [];
    let cumM = 0;
    for (let k = 0; k < subRoute.fullPath.length; k++) {
      const p = subRoute.fullPath[k];
      if (k > 0) {
        const prev = subRoute.fullPath[k - 1];
        cumM += haversineM(prev.lat, prev.lon, p.lat, p.lon);
      }
      pts.push({ lat: p.lat, lon: p.lon, cumM });
    }
    const entry = { pts, totalM: cumM };
    legPathCache.set(key, entry);
    return entry;
  };

  let changed = false;
  const updated = ordered.map((vp, idx) => {
    if (vp.gpsSource !== 'inferred') return vp;

    let leftIdx = -1;
    let rightIdx = -1;
    for (const ti of trustedIndices) {
      if (ti < idx) leftIdx = ti;
      else if (ti > idx && rightIdx === -1) {
        rightIdx = ti;
        break;
      }
    }
    if (leftIdx === -1 || rightIdx === -1) return vp;

    const left = ordered[leftIdx];
    const right = ordered[rightIdx];
    const leg = getTrailLeg(left, right);
    if (!leg || leg.totalM < 10) return vp;

    const tCur = getTimestampMs(vp);
    const tL = getTimestampMs(left);
    const tR = getTimestampMs(right);
    const alpha =
      tCur !== null && tL !== null && tR !== null && tR > tL
        ? clamp01((tCur - tL) / (tR - tL))
        : clamp01((idx - leftIdx) / (rightIdx - leftIdx));

    const targetM = alpha * leg.totalM;
    let lat = leg.pts[0].lat;
    let lon = leg.pts[0].lon;
    for (let k = 1; k < leg.pts.length; k++) {
      const a = leg.pts[k - 1];
      const b = leg.pts[k];
      if (targetM <= b.cumM || k === leg.pts.length - 1) {
        const seg = Math.max(1e-6, b.cumM - a.cumM);
        const f = clamp01((targetM - a.cumM) / seg);
        lat = a.lat + (b.lat - a.lat) * f;
        lon = a.lon + (b.lon - a.lon) * f;
        break;
      }
    }

    const movedM = haversineM(vp.location.lat, vp.location.lon, lat, lon);
    if (movedM < 2) return vp;

    changed = true;
    const alt = Math.round(dem.sampleElevation(lat, lon));
    return {
      ...vp,
      location: { lat, lon, alt },
    };
  });

  return changed ? updated : ordered;
}
