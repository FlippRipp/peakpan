import type { GeoPoint, HorizonProfile, Peak, RidgeSample } from '../types';
import { EARTH_RADIUS_M, latLonAltToENU } from './geo';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const REFRACTION_K = 0.13;

export interface ElevationField {
  source: 'terrarium' | 'synthetic-gc';
  sampleElevation(lat: number, lon: number): number;
}

/**
 * Curated real Gran Canaria peaks & landmarks (accurate WGS84 coordinates & elevations).
 */
export const GRAN_CANARIA_PEAKS: Peak[] = [
  { id: 'pico-nieves', name: 'Pico de las Nieves', location: { lat: 27.9619, lon: -15.5718, alt: 1949 }, prominenceM: 1949, category: 'peak' },
  { id: 'morro-agujereada', name: 'Morro de la Agujereada', location: { lat: 27.9636, lon: -15.5707, alt: 1956 }, prominenceM: 15, category: 'peak' },
  { id: 'roque-nublo', name: 'Roque Nublo', location: { lat: 27.9685, lon: -15.6114, alt: 1813 }, prominenceM: 112, category: 'rock' },
  { id: 'roque-saucillo', name: 'Roque Saucillo', location: { lat: 27.9735, lon: -15.5472, alt: 1850 }, prominenceM: 85, category: 'peak' },
  { id: 'campanario', name: 'Pico del Campanario', location: { lat: 27.9605, lon: -15.5882, alt: 1917 }, prominenceM: 60, category: 'peak' },
  { id: 'roque-bentayga', name: 'Roque Bentayga', location: { lat: 27.9917, lon: -15.6438, alt: 1414 }, prominenceM: 145, category: 'rock' },
  { id: 'cruz-tejeda', name: 'Cruz de Tejeda', location: { lat: 28.0063, lon: -15.5997, alt: 1509 }, prominenceM: 45, category: 'pass' },
  { id: 'altavista', name: 'Montaña de Altavista', location: { lat: 28.0182, lon: -15.6672, alt: 1376 }, prominenceM: 220, category: 'peak' },
  { id: 'tamadaba', name: 'Pico de la Bandera (Tamadaba)', location: { lat: 28.0508, lon: -15.6915, alt: 1444 }, prominenceM: 310, category: 'peak' },
  { id: 'montana-sandara', name: 'Montaña de Sandara', location: { lat: 27.9344, lon: -15.6416, alt: 1581 }, prominenceM: 165, category: 'peak' },
  { id: 'inagua', name: 'Montaña de Inagua', location: { lat: 27.9336, lon: -15.7024, alt: 1426 }, prominenceM: 240, category: 'peak' },
  { id: 'pajonales', name: 'Montaña de los Pajonales', location: { lat: 27.9212, lon: -15.6725, alt: 1218 }, prominenceM: 110, category: 'peak' },
  { id: 'moriscos', name: 'Pico de los Moriscos', location: { lat: 28.0378, lon: -15.6229, alt: 1771 }, prominenceM: 155, category: 'peak' },
  { id: 'tejeda-village', name: 'Tejeda', location: { lat: 27.9974, lon: -15.6152, alt: 1050 }, category: 'village' },
  { id: 'artenara', name: 'Artenara', location: { lat: 28.0205, lon: -15.6472, alt: 1270 }, category: 'village' },
  { id: 'roque-palmitero', name: 'Roque Palmés', location: { lat: 27.9510, lon: -15.6180, alt: 1625 }, prominenceM: 90, category: 'rock' },
  { id: 'amagro', name: 'Montaña de Amagro', location: { lat: 28.1282, lon: -15.6761, alt: 505 }, prominenceM: 260, category: 'peak' },
  { id: 'bandama', name: 'Pico de Bandama', location: { lat: 28.0322, lon: -15.4581, alt: 574 }, prominenceM: 190, category: 'peak' },
  { id: 'teide', name: 'Pico del Teide (Tenerife)', location: { lat: 28.2723, lon: -16.6425, alt: 3715 }, prominenceM: 3715, category: 'peak' },
];

interface PeakFeature {
  lat: number;
  lon: number;
  height: number;
  sigmaKm: number;
  sharpness?: number;
}

const GC_FEATURES: PeakFeature[] = [
  // Broad volcanic island shield centered near central Cumbre
  { lat: 27.968, lon: -15.590, height: 1360, sigmaKm: 13.5, sharpness: 1.5 },
  // Central Cumbre massif (Pico de las Nieves ~1949 m)
  { lat: 27.9619, lon: -15.5718, height: 590, sigmaKm: 1.75, sharpness: 1.7 },
  { lat: 27.9735, lon: -15.5472, height: 420, sigmaKm: 1.45, sharpness: 1.7 },
  // Llanos de la Pez valley/saddle between Roque Nublo and Pico de las Nieves
  { lat: 27.9675, lon: -15.5925, height: -240, sigmaKm: 1.25, sharpness: 1.9 },
  // Pico del Campanario (south of the sightline)
  { lat: 27.9545, lon: -15.5882, height: 380, sigmaKm: 1.05, sharpness: 1.8 },
  // Roque Nublo plateau + monolith crag (~1813 m)
  { lat: 27.9685, lon: -15.6114, height: 390, sigmaKm: 1.05, sharpness: 1.8 },
  { lat: 27.9685, lon: -15.6114, height: 150, sigmaKm: 0.22, sharpness: 2.2 },
  // Caldera de Tejeda depression (carving the famous caldera basin!)
  { lat: 27.994, lon: -15.626, height: -560, sigmaKm: 2.55, sharpness: 1.8 },
  // Roque Bentayga rising out of the Caldera (~1414 m)
  { lat: 27.9917, lon: -15.6438, height: 380, sigmaKm: 0.52, sharpness: 2.0 },
  // Cruz de Tejeda & Moriscos north caldera rim
  { lat: 28.0063, lon: -15.5997, height: 290, sigmaKm: 1.55, sharpness: 1.7 },
  { lat: 28.0378, lon: -15.6229, height: 610, sigmaKm: 2.0, sharpness: 1.7 },
  // Altavista & Tamadaba northwest massif
  { lat: 28.0182, lon: -15.6672, height: 480, sigmaKm: 1.85, sharpness: 1.8 },
  { lat: 28.0508, lon: -15.6915, height: 740, sigmaKm: 2.8, sharpness: 1.7 },
  // Sandara & Inagua southwest ridges
  { lat: 27.9344, lon: -15.6416, height: 450, sigmaKm: 1.85, sharpness: 1.7 },
  { lat: 27.9336, lon: -15.7024, height: 610, sigmaKm: 2.4, sharpness: 1.7 },
  { lat: 27.9510, lon: -15.6180, height: 250, sigmaKm: 0.85, sharpness: 1.8 },
  // Distant Tenerife Teide silhouette on the WNW horizon (~105 km away)
  { lat: 28.2723, lon: -16.6425, height: 3715, sigmaKm: 11.0, sharpness: 1.4 },
];

/**
 * High-fidelity procedural Gran Canaria elevation model used for instant demo
 * playback and offline fallback when Terrarium tiles are unavailable.
 */
export function createGranCanariaSyntheticDem(): ElevationField {
  const cosLat0 = Math.cos(27.98 * DEG2RAD);

  return {
    source: 'synthetic-gc',
    sampleElevation(lat: number, lon: number): number {
      let h = -220; // below sea level outside island coast

      for (let i = 0; i < GC_FEATURES.length; i++) {
        const f = GC_FEATURES[i];
        const dyKm = (lat - f.lat) * 111.32;
        const dxKm = (lon - f.lon) * 111.32 * cosLat0;
        const dSq = dxKm * dxKm + dyKm * dyKm;
        const sSq = f.sigmaKm * f.sigmaKm;
        if (dSq > sSq * 16) continue;
        const p = (f.sharpness ?? 2) * 0.5;
        h += f.height * Math.exp(-Math.pow(dSq / (2 * sSq), p));
      }

      // Add multi-octave volcanic barranco ridgeline detail
      const x = (lon + 15.6) * 98;
      const y = (lat - 27.98) * 111;
      const ridge1 = Math.sin(x * 1.9 + Math.cos(y * 1.4) * 1.2) * Math.cos(y * 1.7 - x * 0.6) * 58;
      const ridge2 = Math.sin(x * 4.8 - y * 3.9) * 24 + Math.cos(x * 7.2 + y * 6.5) * 11;
      const barranco = Math.sin(Math.atan2(y, x) * 11) * Math.min(1, Math.hypot(x, y) / 6) * 42;

      const total = h + (h > 40 ? ridge1 + ridge2 + barranco : 0);
      return Math.max(0, total);
    },
  };
}

// Web Mercator tile math for Mapzen/AWS Terrarium PNG tiles
function lonToTileX(lon: number, zoom: number): number {
  return ((lon + 180) / 360) * Math.pow(2, zoom);
}

function latToTileY(lat: number, zoom: number): number {
  const rad = lat * DEG2RAD;
  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * Math.pow(2, zoom);
}

interface DecodedTile {
  x: number;
  y: number;
  z: number;
  size: number;
  provider: 'mapterhorn' | 'aws-terrarium';
  data: Float32Array; // size x size elevations in meters
}

const tileCache = new Map<string, Promise<DecodedTile | null>>();

async function decodeTerrariumResponse(
  response: Response,
  z: number,
  x: number,
  y: number,
  provider: 'mapterhorn' | 'aws-terrarium'
): Promise<DecodedTile | null> {
  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);
  const size = bitmap.width || 256;

  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    bitmap.close();
    return null;
  }

  ctx.drawImage(bitmap, 0, 0, size, size);
  bitmap.close();

  const img = ctx.getImageData(0, 0, size, size).data;
  const data = new Float32Array(size * size);
  for (let i = 0; i < size * size; i++) {
    const r = img[i * 4];
    const g = img[i * 4 + 1];
    const b = img[i * 4 + 2];
    data[i] = r * 256 + g + b / 256 - 32768;
  }
  return { x, y, z, size, provider, data };
}

async function fetchTerrariumTile(z: number, x: number, y: number): Promise<DecodedTile | null> {
  const key = `${z}/${x}/${y}`;
  const cached = tileCache.get(key);
  if (cached) return cached;

  const promise = (async () => {
    // Prefer Mapterhorn 512px open LiDAR tiles (real PNOA / EU LiDAR), fallback to AWS Terrarium
    try {
      const mhUrl = `https://tiles.mapterhorn.com/${z}/${x}/${y}.webp`;
      const mhRes = await fetch(mhUrl, { mode: 'cors' });
      if (mhRes.ok) {
        const decoded = await decodeTerrariumResponse(mhRes, z, x, y, 'mapterhorn');
        if (decoded) return decoded;
      }
    } catch {
      // fall through to AWS Terrarium fallback
    }

    try {
      const awsUrl = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
      const awsRes = await fetch(awsUrl, { mode: 'cors' });
      if (!awsRes.ok) return null;
      return await decodeTerrariumResponse(awsRes, z, x, y, 'aws-terrarium');
    } catch {
      return null;
    }
  })();

  tileCache.set(key, promise);
  return promise;
}

/**
 * Loads a dual-scale grid of Mapterhorn LiDAR (512px WebP) or AWS Terrarium elevation tiles:
 * - Near high-resolution ring at `zoom + 2` (default z=13, ~8.5 m/px) for crisp nearby crags & summits
 * - Wide context ring at `zoom` (default z=11, ~34 m/px, ~30–40 km reach) for distant ridges
 * Falls back to Gran Canaria synthetic DEM if offline.
 */
export async function loadElevationField(
  lat: number,
  lon: number,
  zoom = 11,
  radiusTiles = 1
): Promise<ElevationField> {
  if (typeof window === 'undefined' || typeof createImageBitmap === 'undefined') {
    return createGranCanariaSyntheticDem();
  }

  const nearZoom = Math.min(14, zoom + 2);
  const zoomRings: Array<{ z: number; radius: number }> = [
    { z: nearZoom, radius: 1 },
    { z: zoom, radius: radiusTiles },
  ];

  const requests: Array<Promise<DecodedTile | null>> = [];
  for (const ring of zoomRings) {
    const cx = Math.floor(lonToTileX(lon, ring.z));
    const cy = Math.floor(latToTileY(lat, ring.z));
    const maxTile = (1 << ring.z) - 1;
    for (let dy = -ring.radius; dy <= ring.radius; dy++) {
      for (let dx = -ring.radius; dx <= ring.radius; dx++) {
        const tx = ((cx + dx) % (maxTile + 1) + (maxTile + 1)) % (maxTile + 1);
        const ty = Math.max(0, Math.min(maxTile, cy + dy));
        requests.push(fetchTerrariumTile(ring.z, tx, ty));
      }
    }
  }

  const results = await Promise.all(requests);
  const tilesByKey = new Map<string, DecodedTile>();
  for (const t of results) {
    if (t) tilesByKey.set(`${t.z}_${t.x}_${t.y}`, t);
  }

  if (tilesByKey.size === 0) {
    return createGranCanariaSyntheticDem();
  }

  const fallback = createGranCanariaSyntheticDem();
  const sampleOrder = nearZoom !== zoom ? [nearZoom, zoom] : [zoom];

  return {
    source: 'terrarium',
    sampleElevation(sLat: number, sLon: number): number {
      for (let zi = 0; zi < sampleOrder.length; zi++) {
        const z = sampleOrder[zi];
        const fx = lonToTileX(sLon, z);
        const fy = latToTileY(sLat, z);
        const tx = Math.floor(fx);
        const ty = Math.floor(fy);
        const tile = tilesByKey.get(`${z}_${tx}_${ty}`);
        if (!tile) continue;

        // Bilinear interpolation within tile (handles both 512px Mapterhorn and 256px AWS tiles)
        const sz = tile.size;
        const px = Math.max(0, Math.min(sz - 1.001, (fx - tx) * sz));
        const py = Math.max(0, Math.min(sz - 1.001, (fy - ty) * sz));
        const x0 = Math.floor(px);
        const y0 = Math.floor(py);
        const u = px - x0;
        const v = py - y0;

        const d = tile.data;
        const e00 = d[y0 * sz + x0];
        const e10 = d[y0 * sz + (x0 + 1)];
        const e01 = d[(y0 + 1) * sz + x0];
        const e11 = d[(y0 + 1) * sz + (x0 + 1)];

        const top = e00 + (e10 - e00) * u;
        const bot = e01 + (e11 - e01) * u;
        return top + (bot - top) * v;
      }
      return fallback.sampleElevation(sLat, sLon);
    },
  };
}

/**
 * Computes a full 360-degree synthetic mountain skyline + layered distance ridges
 * from `origin` using the supplied elevation field.
 */
export function computeHorizonProfile(
  dem: ElevationField,
  origin: GeoPoint,
  cameraHeightM = 1.7,
  options?: { stepDeg?: number; maxDistanceM?: number }
): HorizonProfile {
  const stepDeg = options?.stepDeg ?? 0.25;
  const maxDistM = options?.maxDistanceM ?? 42000;
  const count = Math.round(360 / stepDeg);

  const elevationsDeg = new Float32Array(count);
  const distancesM = new Float32Array(count);

  // When using real LiDAR/Terrarium DEM tiles, always lock the observer's ground elevation
  // to the DEM datum itself so Android's WGS84-vs-MSL geoid offset (+46m in Canary Islands)
  // and GPS vertical jitter never float the virtual camera above the ridge!
  const demGround = dem.sampleElevation(origin.lat, origin.lon);
  const groundAlt =
    dem.source === 'terrarium' && Number.isFinite(demGround) && demGround > -200
      ? demGround
      : origin.alt > 0
        ? origin.alt
        : demGround;
  const eyeAlt = groundAlt + cameraHeightM;
  const cosLat0 = Math.cos(origin.lat * DEG2RAD);

  // Distance bands for internal visual ridge contours
  const bandRanges: Array<[number, number]> = [
    [350, 2200],
    [2200, 6000],
    [6000, 14000],
    [14000, maxDistM],
  ];
  const ridgeLayers: RidgeSample[][] = bandRanges.map(() => []);

  // Precompute logarithmic distance steps for crisp near detail + far reach
  const distSteps: number[] = [];
  let d = 55;
  while (d <= maxDistM) {
    distSteps.push(d);
    d += d < 800 ? 25 : d < 2500 ? 55 : d < 8000 ? 130 : d < 18000 ? 260 : 500;
  }

  for (let i = 0; i < count; i++) {
    const azDeg = i * stepDeg;
    const azRad = azDeg * DEG2RAD;
    const sinAz = Math.sin(azRad);
    const cosAz = Math.cos(azRad);

    let maxEl = -90;
    let maxElDist = maxDistM;

    const bandMaxEl = new Float32Array(bandRanges.length).fill(-90);
    const bandMaxDist = new Float32Array(bandRanges.length).fill(0);

    for (let s = 0; s < distSteps.length; s++) {
      const dist = distSteps[s];
      const dNorth = dist * cosAz;
      const dEast = dist * sinAz;

      const sLat = origin.lat + (dNorth / EARTH_RADIUS_M) * RAD2DEG;
      const sLon = origin.lon + (dEast / (EARTH_RADIUS_M * cosLat0)) * RAD2DEG;

      const h = dem.sampleElevation(sLat, sLon);
      const curvDrop = (dist * dist * (1 - REFRACTION_K)) / (2 * EARTH_RADIUS_M);
      const elDeg = Math.atan2(h - eyeAlt - curvDrop, dist) * RAD2DEG;

      if (elDeg > maxEl) {
        maxEl = elDeg;
        maxElDist = dist;
      }

      for (let b = 0; b < bandRanges.length; b++) {
        if (dist >= bandRanges[b][0] && dist <= bandRanges[b][1] && elDeg > bandMaxEl[b]) {
          bandMaxEl[b] = elDeg;
          bandMaxDist[b] = dist;
        }
      }
    }

    // Also include ocean horizon floor (0 m elevation at horizon distance)
    const seaHorizonDeg = eyeAlt > 0 ? -Math.sqrt((2 * eyeAlt * (1 - REFRACTION_K)) / EARTH_RADIUS_M) * RAD2DEG : 0;
    if (seaHorizonDeg > maxEl) {
      maxEl = seaHorizonDeg;
      maxElDist = Math.sqrt((2 * eyeAlt * EARTH_RADIUS_M) / (1 - REFRACTION_K));
    }

    elevationsDeg[i] = maxEl;
    distancesM[i] = maxElDist;

    for (let b = 0; b < bandRanges.length; b++) {
      if (bandMaxEl[b] > -80) {
        ridgeLayers[b].push({
          azimuthDeg: azDeg,
          elevationDeg: bandMaxEl[b],
          distanceM: bandMaxDist[b],
        });
      }
    }
  }

  return {
    origin: { ...origin, alt: groundAlt },
    stepDeg,
    elevationsDeg,
    distancesM,
    ridgeLayers,
    source: dem.source,
  };
}

export interface LineOfSightResult {
  visible: boolean;
  occludedByM: number;
  occludingDistanceM?: number;
}

/**
 * Raycasts terrain between origin and target to determine whether a peak or
 * another viewpoint is directly visible or hidden behind an intervening ridge.
 */
export function checkLineOfSight(
  dem: ElevationField,
  origin: GeoPoint,
  cameraHeightM: number,
  target: GeoPoint,
  clearanceToleranceM = 18
): LineOfSightResult {
  const enu = latLonAltToENU(origin, target);
  const totalDist = Math.hypot(enu.east, enu.north);
  if (totalDist < 120) {
    return { visible: true, occludedByM: 0 };
  }

  const eyeAlt = origin.alt + cameraHeightM;
  const targetAlt = target.alt + 2; // target person/peak margin
  const steps = Math.max(16, Math.min(140, Math.floor(totalDist / 120)));

  let maxBlockM = 0;
  let blockDist = 0;

  // Skip immediate 4% around observer and target endpoints to avoid self-occlusion from DEM quantization
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    if (t < 0.04 || t > 0.96) continue;

    const sLat = origin.lat + (target.lat - origin.lat) * t;
    const sLon = origin.lon + (target.lon - origin.lon) * t;
    const dist = totalDist * t;

    const terrainH = dem.sampleElevation(sLat, sLon);
    // Earth curvature bulge along chord relative to straight line from eye to target
    const chordBulge = (dist * (totalDist - dist) * (1 - REFRACTION_K)) / (2 * EARTH_RADIUS_M);
    const rayAlt = eyeAlt + (targetAlt - eyeAlt) * t - chordBulge;

    const excess = terrainH - rayAlt;
    if (excess > maxBlockM) {
      maxBlockM = excess;
      blockDist = dist;
    }
  }

  if (maxBlockM > clearanceToleranceM) {
    return {
      visible: false,
      occludedByM: Math.round(maxBlockM),
      occludingDistanceM: Math.round(blockDist),
    };
  }

  return { visible: true, occludedByM: 0 };
}

/**
 * Fetches named peaks near (lat, lon) via OpenStreetMap Overpass API,
 * merging gracefully with Gran Canaria's curated dataset if offline or rate-limited.
 */
export async function fetchNearbyPeaks(lat: number, lon: number, radiusM = 28000): Promise<Peak[]> {
  // Always keep nearby curated Gran Canaria peaks if we're in the Canary Islands region
  const inCanaries = lat > 27.4 && lat < 28.8 && lon > -17.2 && lon < -14.8;
  const basePeaks = inCanaries ? [...GRAN_CANARIA_PEAKS] : [];

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const query = `[out:json][timeout:6];node["natural"="peak"]["name"](around:${radiusM},${lat.toFixed(4)},${lon.toFixed(4)});out body 60;`;
    const res = await fetch('https://overpass-api.de/api/interpreter', {
      method: 'POST',
      body: query,
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) return basePeaks;
    const json = (await res.json()) as {
      elements?: Array<{ id: number; lat: number; lon: number; tags?: Record<string, string> }>;
    };

    const existingNames = new Set(basePeaks.map((p) => p.name.toLowerCase()));
    const osmPeaks: Peak[] = [];

    for (const el of json.elements ?? []) {
      const name = el.tags?.name?.trim();
      const eleRaw = el.tags?.ele;
      const alt = eleRaw ? Number.parseFloat(eleRaw) : NaN;
      if (!name || !Number.isFinite(alt) || existingNames.has(name.toLowerCase())) continue;
      existingNames.add(name.toLowerCase());
      osmPeaks.push({
        id: `osm-${el.id}`,
        name,
        location: { lat: el.lat, lon: el.lon, alt },
        category: 'peak',
      });
    }

    return [...basePeaks, ...osmPeaks].sort((a, b) => b.location.alt - a.location.alt).slice(0, 45);
  } catch {
    return basePeaks;
  }
}
