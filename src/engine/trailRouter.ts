import type {
  ElevationSample,
  HikeRoute,
  HikeStats,
  ReconstructedLeg,
  RouteStopMarker,
  TrailEdge,
  TrailGraph,
  TrailNode,
  Viewpoint,
} from '../types';
import type { ElevationField } from './dem';
import { EARTH_RADIUS_M } from './geo';

const DEG2RAD = Math.PI / 180;

export function haversineDistanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat2 - lat1) * DEG2RAD;
  const dLon = (lon2 - lon1) * DEG2RAD;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * DEG2RAD) * Math.cos(lat2 * DEG2RAD) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Built-in Gran Canaria Sendero hiking trail network covering the iconic summit circuit
 * (Roque Nublo, Pico de las Nieves, Llanos de la Pez, Degollada Becerra, Cruz de Tejeda,
 * Tejeda, and Roque Bentayga) so trail inference & 3D route rendering work instantly offline.
 */
export function createGranCanariaDemoTrailGraph(): TrailGraph {
  const namedPolylines: Array<{
    name: string;
    ref: string;
    highway: string;
    coords: Array<[number, number]>; // [lat, lon]
  }> = [
    {
      name: 'Sendero Roque Nublo – Llanos de la Pez',
      ref: 'S-70',
      highway: 'path',
      coords: [
        [27.9685, -15.6114], // Roque Nublo summit plateau
        [27.9698, -15.6085], // Degollada de la Goleta approach
        [27.9718, -15.6042], // Goleta trailhead
        [27.9704, -15.5992], // Pine forest ridge
        [27.9686, -15.5944], // Llanos de la Pez junction
      ],
    },
    {
      name: 'Camino Real Llanos de la Pez – Pico de las Nieves',
      ref: 'S-50',
      highway: 'path',
      coords: [
        [27.9686, -15.5944], // Llanos de la Pez junction
        [27.9665, -15.5886], // Pine slope ascent
        [27.9647, -15.5825], // Pozo ridge
        [27.9632, -15.5768], // Summit switchback
        [27.9619, -15.5718], // Pico de las Nieves
      ],
    },
    {
      name: 'Sendero de la Cumbre (Llanos de la Pez – Cruz de Tejeda)',
      ref: 'GR-131',
      highway: 'path',
      coords: [
        [27.9686, -15.5944], // Llanos de la Pez junction
        [27.9762, -15.5918], // Campamento Garañón ridge
        [27.9844, -15.5924], // Degollada Becerra mirador
        [27.9922, -15.5946], // Caldera rim trail
        [27.9994, -15.5978], // Parador ridge approach
        [28.0063, -15.5997], // Cruz de Tejeda
      ],
    },
    {
      name: 'Sendero Cruz de Tejeda – Tejeda – Roque Bentayga',
      ref: 'S-60',
      highway: 'path',
      coords: [
        [28.0063, -15.5997], // Cruz de Tejeda
        [28.0032, -15.6062], // Upper caldera descent
        [27.9998, -15.6118], // El Rincón path
        [27.9974, -15.6152], // Tejeda village
        [27.9958, -15.6234], // Barranco de Tejeda crossing
        [27.9942, -15.6316], // Cuevas del Rey climb
        [27.9929, -15.6382], // Bentayga saddle
        [27.9917, -15.6438], // Roque Bentayga
      ],
    },
    {
      name: 'Camino Roque Nublo – La Culata – Tejeda',
      ref: 'S-65',
      highway: 'footway',
      coords: [
        [27.9698, -15.6085], // Goleta fork
        [27.9756, -15.6122], // La Culata terrace descent
        [27.9825, -15.6138], // Culata village
        [27.9896, -15.6148], // Almond groves
        [27.9974, -15.6152], // Tejeda village
      ],
    },
    {
      name: 'Sendero Caldera Sur (Roque Bentayga – Roque Nublo)',
      ref: 'S-68',
      highway: 'path',
      coords: [
        [27.9917, -15.6438], // Roque Bentayga
        [27.9852, -15.6374], // El Espinillo trail
        [27.9794, -15.6292], // Ayacata upper rim
        [27.9741, -15.6211], // Nublo west spur
        [27.9685, -15.6114], // Roque Nublo
      ],
    },
    {
      name: 'Sendero Degollada Becerra – Pico de las Nieves',
      ref: 'S-52',
      highway: 'track',
      coords: [
        [27.9844, -15.5924], // Degollada Becerra
        [27.9788, -15.5848], // High pine contour
        [27.9712, -15.5782], // East flank track
        [27.9619, -15.5718], // Pico de las Nieves
      ],
    },
  ];

  const nodes = new Map<string, TrailNode>();
  const edges: TrailEdge[] = [];
  const keyToId = new Map<string, string>();

  const getOrCreateNode = (lat: number, lon: number): string => {
    const key = `${lat.toFixed(5)},${lon.toFixed(5)}`;
    const existing = keyToId.get(key);
    if (existing) return existing;
    const id = `gc-${nodes.size}`;
    keyToId.set(key, id);
    nodes.set(id, { id, lat, lon });
    return id;
  };

  for (const poly of namedPolylines) {
    for (let i = 0; i < poly.coords.length - 1; i++) {
      const a = getOrCreateNode(poly.coords[i][0], poly.coords[i][1]);
      const b = getOrCreateNode(poly.coords[i + 1][0], poly.coords[i + 1][1]);
      edges.push({ from: a, to: b, highway: poly.highway, name: poly.name, ref: poly.ref });
    }
  }

  return {
    source: 'gc-sendero',
    nodes,
    edges,
    polylines: namedPolylines,
  };
}

/**
 * Queries OpenStreetMap Overpass API for walking trails, footpaths, and mountain tracks
 * around the bounding box of the user's hike stops. Falls back cleanly to Gran Canaria
 * demo trails when offline or when Overpass is unreachable.
 */
export async function fetchOsmTrailGraph(viewpoints: Viewpoint[]): Promise<TrailGraph> {
  const demoFallback = createGranCanariaDemoTrailGraph();
  if (viewpoints.length < 2) return demoFallback;

  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;

  for (const vp of viewpoints) {
    minLat = Math.min(minLat, vp.location.lat);
    maxLat = Math.max(maxLat, vp.location.lat);
    minLon = Math.min(minLon, vp.location.lon);
    maxLon = Math.max(maxLon, vp.location.lon);
  }

  // Cap bounding box to reasonable hiking span (~35 km) so Overpass responds quickly
  const spanLat = maxLat - minLat;
  const spanLon = maxLon - minLon;
  if (spanLat > 0.35 || spanLon > 0.35) {
    return demoFallback;
  }

  const pad = 0.015; // ~1.6 km margin around stops
  const bbox = `${(minLat - pad).toFixed(4)},${(minLon - pad).toFixed(4)},${(maxLat + pad).toFixed(4)},${(maxLon + pad).toFixed(4)}`;

  // Include trailhead connector roads (tertiary/secondary/residential) with higher cost so trails separated by a road crossing stay connected
  const query = `[out:json][timeout:10];(way["highway"~"^(path|footway|track|bridleway|steps|pedestrian|unclassified|service|residential|living_street|tertiary|secondary)$"](${bbox}););(._;>;);out body;`;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7500);
    const res = await fetch('https://overpass-api.de/api/interpreter', {
      method: 'POST',
      body: query,
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) return demoFallback;

    const data = (await res.json()) as {
      elements?: Array<{
        type: 'node' | 'way';
        id: number;
        lat?: number;
        lon?: number;
        nodes?: number[];
        tags?: Record<string, string>;
      }>;
    };

    const nodes = new Map<string, TrailNode>();
    const edges: TrailEdge[] = [];
    const polylines: TrailGraph['polylines'] = [];

    for (const el of data.elements ?? []) {
      if (el.type === 'node' && typeof el.lat === 'number' && typeof el.lon === 'number') {
        const id = `osm-${el.id}`;
        nodes.set(id, { id, lat: el.lat, lon: el.lon });
      }
    }

    for (const el of data.elements ?? []) {
      if (el.type === 'way' && Array.isArray(el.nodes) && el.nodes.length >= 2) {
        const highway = el.tags?.highway ?? 'path';
        const name = el.tags?.name;
        const ref = el.tags?.ref;
        const coords: Array<[number, number]> = [];

        for (let i = 0; i < el.nodes.length; i++) {
          const nid = `osm-${el.nodes[i]}`;
          const node = nodes.get(nid);
          if (node) coords.push([node.lat, node.lon]);
          if (i < el.nodes.length - 1) {
            const nextId = `osm-${el.nodes[i + 1]}`;
            if (nodes.has(nid) && nodes.has(nextId)) {
              edges.push({ from: nid, to: nextId, highway, name, ref });
            }
          }
        }
        if (coords.length >= 2) {
          polylines.push({ name, ref, highway, coords });
        }
      }
    }

    if (edges.length < 4) return demoFallback;
    return { source: 'osm', nodes, edges, polylines };
  } catch {
    return demoFallback;
  }
}

function highwayCostMultiplier(highway: string): number {
  switch (highway) {
    case 'path':
    case 'footway':
    case 'steps':
      return 1.0; // strongly prefer true mountain hiking trails
    case 'bridleway':
    case 'track':
      return 1.08;
    case 'pedestrian':
      return 1.2;
    case 'unclassified':
    case 'service':
    case 'residential':
    case 'living_street':
      return 1.55;
    default:
      return 1.9; // allow crossing/linking via tertiary/secondary mountain roads only when needed
  }
}

interface AdjEdge {
  to: string;
  cost: number;
  distM: number;
  name?: string;
}

/**
 * Finds the largest connected component in the trail graph so stops never snap
 * to isolated 2-node viewpoint stubs disconnected from the hiking network.
 */
function findMainComponent(adj: Map<string, AdjEdge[]>): Set<string> {
  const visited = new Set<string>();
  let largest = new Set<string>();

  for (const startId of adj.keys()) {
    if (visited.has(startId)) continue;
    const comp = new Set<string>();
    const queue = [startId];
    visited.add(startId);
    comp.add(startId);

    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head];
      for (const edge of adj.get(cur) ?? []) {
        if (!visited.has(edge.to)) {
          visited.add(edge.to);
          comp.add(edge.to);
          queue.push(edge.to);
        }
      }
    }

    if (comp.size > largest.size) {
      largest = comp;
    }
  }
  return largest;
}

function findNearestNode(
  graph: TrailGraph,
  allowedNodes: Set<string>,
  lat: number,
  lon: number,
  maxSnapM: number
): { id: string; distM: number } | null {
  let bestId: string | null = null;
  let bestDist = Infinity;

  for (const id of allowedNodes) {
    const node = graph.nodes.get(id);
    if (!node) continue;
    const d = haversineDistanceM(lat, lon, node.lat, node.lon);
    if (d < bestDist) {
      bestDist = d;
      bestId = id;
    }
  }

  if (!bestId || bestDist > maxSnapM) return null;
  return { id: bestId, distM: bestDist };
}

/**
 * Fast binary-heap A* shortest hiking-path search between two snapped trail nodes.
 */
function aStarRoute(
  graph: TrailGraph,
  adj: Map<string, AdjEdge[]>,
  startId: string,
  goalId: string
): { nodeIds: string[]; trailNames: string[] } | null {
  if (startId === goalId) return { nodeIds: [startId], trailNames: [] };

  const goalNode = graph.nodes.get(goalId);
  const startNode = graph.nodes.get(startId);
  if (!goalNode || !startNode) return null;

  const heap: Array<{ id: string; f: number }> = [
    { id: startId, f: haversineDistanceM(startNode.lat, startNode.lon, goalNode.lat, goalNode.lon) },
  ];
  const pushHeap = (item: { id: string; f: number }) => {
    heap.push(item);
    let idx = heap.length - 1;
    while (idx > 0) {
      const p = (idx - 1) >> 1;
      if (heap[p].f <= heap[idx].f) break;
      const tmp = heap[p];
      heap[p] = heap[idx];
      heap[idx] = tmp;
      idx = p;
    }
  };
  const popHeap = (): { id: string; f: number } => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let idx = 0;
      while (true) {
        const l = idx * 2 + 1;
        const r = l + 1;
        let smallest = idx;
        if (l < heap.length && heap[l].f < heap[smallest].f) smallest = l;
        if (r < heap.length && heap[r].f < heap[smallest].f) smallest = r;
        if (smallest === idx) break;
        const tmp = heap[idx];
        heap[idx] = heap[smallest];
        heap[smallest] = tmp;
        idx = smallest;
      }
    }
    return top;
  };

  const cameFrom = new Map<string, { prev: string; name?: string }>();
  const gScore = new Map<string, number>([[startId, 0]]);
  const closed = new Set<string>();

  let expansions = 0;
  while (heap.length > 0 && expansions < 60000) {
    const { id: current } = popHeap();
    if (closed.has(current)) continue;
    closed.add(current);
    expansions++;

    if (current === goalId) {
      const path: string[] = [current];
      const names = new Set<string>();
      let cur = current;
      while (cameFrom.has(cur)) {
        const step = cameFrom.get(cur)!;
        if (step.name) names.add(step.name);
        cur = step.prev;
        path.push(cur);
      }
      path.reverse();
      return { nodeIds: path, trailNames: Array.from(names) };
    }

    const neighbors = adj.get(current) ?? [];
    const curG = gScore.get(current) ?? Infinity;

    for (const edge of neighbors) {
      if (closed.has(edge.to)) continue;
      const tentativeG = curG + edge.cost;
      if (tentativeG < (gScore.get(edge.to) ?? Infinity)) {
        cameFrom.set(edge.to, { prev: current, name: edge.name });
        gScore.set(edge.to, tentativeG);
        const nb = graph.nodes.get(edge.to)!;
        const h = haversineDistanceM(nb.lat, nb.lon, goalNode.lat, goalNode.lon);
        pushHeap({ id: edge.to, f: tentativeG + h });
      }
    }
  }

  return null;
}

/**
 * Strict, transitive chronological comparator for hike stops.
 * Valid capture timestamps sort ascending; ties break deterministically by filename/name/id;
 * items without a valid timestamp sort after timestamped ones.
 */
export function compareViewpointsChronologically(a: Viewpoint, b: Viewpoint): number {
  const ta = a.recordedAt ? Date.parse(a.recordedAt) : NaN;
  const tb = b.recordedAt ? Date.parse(b.recordedAt) : NaN;
  const aValid = Number.isFinite(ta);
  const bValid = Number.isFinite(tb);
  if (aValid && bValid && ta !== tb) return ta - tb;
  if (aValid !== bValid) return aValid ? -1 : 1;
  const nameCmp = (a.fileName ?? a.name).localeCompare(b.fileName ?? b.name);
  if (nameCmp !== 0) return nameCmp;
  return a.id.localeCompare(b.id);
}

/**
 * Removes short dead-end backtrack spurs / cluster jitter micro-loops (`<= maxRoundTripM` total
 * excursion) from a reconstructed trail polyline while preserving genuine out-and-back hikes
 * (by expanding outward to the maximal out-and-back stem before checking the threshold).
 */
function pruneShortBacktrackSpurs(
  path: Array<{ lat: number; lon: number }>,
  stopIndices: number[],
  maxRoundTripM = 160
): { path: Array<{ lat: number; lon: number }>; stopIndices: number[] } {
  if (path.length < 3) return { path, stopIndices };

  const pts = [...path];
  const sIdx = [...stopIndices];
  const sameCoord = (a: { lat: number; lon: number }, b: { lat: number; lon: number }) =>
    haversineDistanceM(a.lat, a.lon, b.lat, b.lon) <= 0.75;

  let totalLenM = 0;
  for (let i = 1; i < pts.length; i++) {
    totalLenM += haversineDistanceM(pts[i - 1].lat, pts[i - 1].lon, pts[i].lat, pts[i].lon);
  }

  let changed = true;
  let guard = 0;
  while (changed && guard < 200) {
    changed = false;
    guard++;

    for (let i = 0; i < pts.length - 2; i++) {
      let loopDistM = 0;
      let matchJ = -1;
      let matchLoopDistM = 0;

      for (let j = i + 1; j < pts.length; j++) {
        loopDistM += haversineDistanceM(pts[j - 1].lat, pts[j - 1].lon, pts[j].lat, pts[j].lon);
        if (loopDistM > maxRoundTripM) break;
        if (j >= i + 2 && sameCoord(pts[i], pts[j])) {
          matchJ = j;
          matchLoopDistM = loopDistM;
        }
      }

      if (matchJ < 0) continue;

      // Expand outward along any shared out-and-back stem so we never nibble the tip of a real
      // >80m one-way out-and-back hike!
      let lo = i;
      let hi = matchJ;
      let maximalDistM = matchLoopDistM;
      while (lo > 0 && hi < pts.length - 1 && sameCoord(pts[lo - 1], pts[hi + 1])) {
        maximalDistM +=
          haversineDistanceM(pts[lo - 1].lat, pts[lo - 1].lon, pts[lo].lat, pts[lo].lon) +
          haversineDistanceM(pts[hi].lat, pts[hi].lon, pts[hi + 1].lat, pts[hi + 1].lon);
        lo--;
        hi++;
      }

      // Prune only short dead-end side-spurs / micro-loops while keeping the main hike intact
      if (maximalDistM <= maxRoundTripM && totalLenM - maximalDistM >= 80) {
        const removed = hi - lo;
        pts.splice(lo + 1, removed);
        for (let s = 0; s < sIdx.length; s++) {
          if (sIdx[s] > lo && sIdx[s] <= hi) {
            sIdx[s] = lo;
          } else if (sIdx[s] > hi) {
            sIdx[s] -= removed;
          }
        }
        totalLenM = Math.max(0, totalLenM - maximalDistM);
        changed = true;
        break;
      }
    }
  }

  return { path: pts, stopIndices: sIdx };
}

/**
 * Reconstructs the most likely walked hiking route connecting all photo/video
 * viewpoints in chronological order using OpenStreetMap (or Gran Canaria Sendero)
 * walking trails, and computes distance + elevation gain/loss + total vertical distance.
 */
export function reconstructHikeRoute(
  viewpoints: Viewpoint[],
  graph: TrailGraph,
  dem: ElevationField,
  options?: { snapToTrails?: boolean; maxSnapM?: number }
): HikeRoute {
  const snapToTrails = options?.snapToTrails ?? true;
  const maxSnapM = options?.maxSnapM ?? 650;

  // Exclude unplaced (GPS-less) stops from trail legs whenever at least one stop has real coordinates
  const placed = viewpoints.filter((v) => v.gpsSource !== 'unplaced');
  const routeStops = placed.length > 0 ? placed : viewpoints;

  // Sort stops chronologically by capture timestamp (strict transitive tie-breaking)
  const ordered = [...routeStops].sort(compareViewpointsChronologically);

  // Build elevation-weighted undirected adjacency list
  const adj = new Map<string, AdjEdge[]>();
  if (snapToTrails && graph.edges.length > 0) {
    for (const e of graph.edges) {
      const na = graph.nodes.get(e.from);
      const nb = graph.nodes.get(e.to);
      if (!na || !nb) continue;
      const distM = haversineDistanceM(na.lat, na.lon, nb.lat, nb.lon);
      const ha = dem.sampleElevation(na.lat, na.lon);
      const hb = dem.sampleElevation(nb.lat, nb.lon);
      const mult = highwayCostMultiplier(e.highway);
      const label = e.name || e.ref;

      // Slight hiking effort penalty for steep climbs (Naismith/Tobler-style)
      const upAB = Math.max(0, hb - ha);
      const upBA = Math.max(0, ha - hb);

      if (!adj.has(e.from)) adj.set(e.from, []);
      if (!adj.has(e.to)) adj.set(e.to, []);
      adj.get(e.from)!.push({ to: e.to, distM, cost: (distM + upAB * 2.5) * mult, name: label });
      adj.get(e.to)!.push({ to: e.from, distM, cost: (distM + upBA * 2.5) * mult, name: label });
    }
  }

  const mainComponent = snapToTrails && adj.size > 0 ? findMainComponent(adj) : new Set<string>();
  const snappedMode: ReconstructedLeg['mode'] = graph.source === 'osm' ? 'osm-trail' : 'gc-sendero';

  // Pre-snap every stop once to the main trail component so consecutive legs always share exact
  // continuous anchors and never emit detached off-trail GPS stumps or side-spurs.
  const stopSnaps = ordered.map((vp) =>
    snapToTrails && mainComponent.size > 0
      ? findNearestNode(graph, mainComponent, vp.location.lat, vp.location.lon, maxSnapM)
      : null
  );
  const stopAnchors = ordered.map((vp, idx) => {
    const snap = stopSnaps[idx];
    if (snap) {
      const n = graph.nodes.get(snap.id);
      if (n) return { lat: n.lat, lon: n.lon };
    }
    return { lat: vp.location.lat, lon: vp.location.lon };
  });

  const rawFullPath: Array<{ lat: number; lon: number }> = [];
  const rawStopIndices: number[] = [];
  const legMeta: Array<{ mode: ReconstructedLeg['mode']; trailNames: string[] }> = [];

  if (ordered.length > 0) {
    rawFullPath.push(stopAnchors[0]);
    rawStopIndices.push(0);
  }

  for (let i = 0; i < ordered.length - 1; i++) {
    const a = ordered[i];
    const b = ordered[i + 1];
    const snapA = stopSnaps[i];
    const snapB = stopSnaps[i + 1];
    const anchorA = stopAnchors[i];
    const anchorB = stopAnchors[i + 1];
    const directDist = haversineDistanceM(a.location.lat, a.location.lon, b.location.lat, b.location.lon);

    let legCoords: Array<{ lat: number; lon: number }> =
      haversineDistanceM(anchorA.lat, anchorA.lon, anchorB.lat, anchorB.lon) <= 0.5
        ? [anchorA]
        : [anchorA, anchorB];
    let mode: ReconstructedLeg['mode'] = 'direct';
    let trailNames: string[] = [];

    if (snapA && snapB) {
      if (snapA.id === snapB.id) {
        // Consecutive photos near the same trail point stay cleanly anchored on the trail node
        // instead of falling back to a detached off-trail GPS stump!
        legCoords = [anchorA];
        mode = snappedMode;
      } else {
        const solved = aStarRoute(graph, adj, snapA.id, snapB.id);
        if (solved && solved.nodeIds.length >= 2) {
          const snappedCoords = solved.nodeIds.map((nid) => {
            const n = graph.nodes.get(nid)!;
            return { lat: n.lat, lon: n.lon };
          });

          // Verify trail detour is physically plausible (< 3.5x direct distance + 1.2 km buffer)
          let snappedDist = 0;
          for (let k = 1; k < snappedCoords.length; k++) {
            snappedDist += haversineDistanceM(
              snappedCoords[k - 1].lat,
              snappedCoords[k - 1].lon,
              snappedCoords[k].lat,
              snappedCoords[k].lon
            );
          }

          if (snappedDist <= Math.max(directDist * 3.5, directDist + 1200)) {
            // Keep the reconstructed path strictly on the mapped walking trail (no off-trail GPS side-spurs)
            legCoords = snappedCoords;
            mode = snappedMode;
            trailNames = solved.trailNames;
          }
        }
      }
    }

    for (let k = 1; k < legCoords.length; k++) {
      rawFullPath.push(legCoords[k]);
    }
    rawStopIndices.push(Math.max(0, rawFullPath.length - 1));
    legMeta.push({ mode, trailNames });
  }

  // Prune short dead-end backtrack micro-spurs caused by off-trail GPS jitter near junctions
  const pruned = snapToTrails
    ? pruneShortBacktrackSpurs(rawFullPath, rawStopIndices, 160)
    : { path: rawFullPath, stopIndices: rawStopIndices };

  const fullPath = pruned.path;
  const stopFullPathIndices = pruned.stopIndices;

  // Rebuild continuous legs and cumulative flat distances from the clean pruned fullPath
  const legs: ReconstructedLeg[] = [];
  const stopCumulativeDistM: number[] = ordered.length > 0 ? [0] : [];
  let runningPathDist = 0;

  for (let i = 0; i < ordered.length - 1; i++) {
    const startIdx = stopFullPathIndices[i] ?? 0;
    const endIdx = Math.max(startIdx, stopFullPathIndices[i + 1] ?? startIdx);
    const coords = fullPath.slice(startIdx, endIdx + 1);
    let legDist = 0;
    for (let k = 1; k < coords.length; k++) {
      legDist += haversineDistanceM(coords[k - 1].lat, coords[k - 1].lon, coords[k].lat, coords[k].lon);
    }
    runningPathDist += legDist;
    stopCumulativeDistM.push(runningPathDist);
    legs.push({
      fromViewpointId: ordered[i].id,
      toViewpointId: ordered[i + 1].id,
      mode: legMeta[i]?.mode ?? 'direct',
      trailNames: legMeta[i]?.trailNames ?? [],
      coords,
      distanceM: legDist,
    });
  }

  const stats = computeHikeStats(
    ordered,
    legs,
    fullPath,
    stopCumulativeDistM,
    dem,
    stopFullPathIndices
  );

  return {
    orderedViewpointIds: ordered.map((v) => v.id),
    legs,
    fullPath,
    stats,
    trailSource: graph.source,
  };
}

/**
 * Projects a geographic coordinate `(lat, lon)` onto the exact closest point along the
 * continuous trail `profile` polyline within `[minDistM, maxDistM]`.
 */
export function projectPointOntoProfile(
  profile: ElevationSample[],
  lat: number,
  lon: number,
  minDistM: number,
  maxDistM: number
): { distM: number; errorM: number } {
  if (profile.length === 0) return { distM: minDistM, errorM: 0 };
  if (profile.length === 1) {
    return {
      distM: profile[0].distM,
      errorM: haversineDistanceM(lat, lon, profile[0].lat, profile[0].lon),
    };
  }

  const cosLat = Math.max(0.15, Math.cos((lat * Math.PI) / 180));
  const toXM = (lo: number) => (lo - lon) * 111320 * cosLat;
  const toYM = (la: number) => (la - lat) * 111320;

  let bestDistM = Math.max(minDistM, Math.min(maxDistM, profile[0].distM));
  let bestErrSq = Infinity;

  for (let i = 0; i < profile.length - 1; i++) {
    const a = profile[i];
    const b = profile[i + 1];
    if (b.distM < minDistM - 1e-3) continue;
    if (a.distM > maxDistM + 1e-3) break;

    const ax = toXM(a.lon);
    const ay = toYM(a.lat);
    const bx = toXM(b.lon);
    const by = toYM(b.lat);
    const abx = bx - ax;
    const aby = by - ay;
    const abLenSq = abx * abx + aby * aby;

    const segSpan = Math.max(1e-6, b.distM - a.distM);
    const tLo = Math.max(0, Math.min(1, (minDistM - a.distM) / segSpan));
    const tHi = Math.max(tLo, Math.min(1, (maxDistM - a.distM) / segSpan));

    let t = abLenSq > 1e-6 ? -(ax * abx + ay * aby) / abLenSq : tLo;
    t = Math.max(tLo, Math.min(tHi, t));

    const px = ax + abx * t;
    const py = ay + aby * t;
    const errSq = px * px + py * py;
    if (errSq < bestErrSq) {
      bestErrSq = errSq;
      bestDistM = a.distM + segSpan * t;
    }
  }

  return {
    distM: bestDistM,
    errorM: Number.isFinite(bestErrSq) ? Math.sqrt(bestErrSq) : 0,
  };
}

/**
 * Resamples the reconstructed path every ~25 m, samples DEM elevation along the trail,
 * and computes 3D distance walked, ascent, descent, and total vertical distance traversed.
 */
export function computeHikeStats(
  orderedViewpoints: Viewpoint[],
  legs: ReconstructedLeg[],
  fullPath: Array<{ lat: number; lon: number }>,
  stopCumulativeDistM: number[],
  dem: ElevationField,
  stopFullPathIndices?: number[]
): HikeStats {
  const profile: ElevationSample[] = [];
  const stepM = 30;
  let totalDist3D = 0;
  let flatDist = 0;

  // Map fullPath vertex index -> exact 3D cumulative distance along `profile`
  const vertexDist3D = new Float64Array(Math.max(1, fullPath.length));

  if (fullPath.length === 1) {
    const p = fullPath[0];
    const alt = orderedViewpoints[0]?.location.alt || dem.sampleElevation(p.lat, p.lon);
    profile.push({ distM: 0, altM: alt, lat: p.lat, lon: p.lon });
    vertexDist3D[0] = 0;
  } else if (fullPath.length >= 2) {
    let prevLat = fullPath[0].lat;
    let prevLon = fullPath[0].lon;
    let prevAlt = dem.sampleElevation(prevLat, prevLon);
    profile.push({ distM: 0, altM: prevAlt, lat: prevLat, lon: prevLon });
    vertexDist3D[0] = 0;

    for (let i = 1; i < fullPath.length; i++) {
      const next = fullPath[i];
      const segFlat = haversineDistanceM(prevLat, prevLon, next.lat, next.lon);
      const subSteps = Math.max(1, Math.ceil(segFlat / stepM));

      for (let s = 1; s <= subSteps; s++) {
        const t = s / subSteps;
        const lat = prevLat + (next.lat - prevLat) * t;
        const lon = prevLon + (next.lon - prevLon) * t;
        const alt = dem.sampleElevation(lat, lon);
        const prevSample = profile[profile.length - 1];
        const dHoriz = haversineDistanceM(prevSample.lat, prevSample.lon, lat, lon);
        const dVert = alt - prevSample.altM;
        const d3D = Math.hypot(dHoriz, dVert);

        flatDist += dHoriz;
        totalDist3D += d3D;
        profile.push({ distM: totalDist3D, altM: alt, lat, lon });
      }

      vertexDist3D[i] = totalDist3D;
      prevLat = next.lat;
      prevLon = next.lon;
      prevAlt = profile[profile.length - 1].altM;
    }
  }

  // Hysteresis filter (6 m deadband) to avoid DEM noise inflating vertical gain/loss
  const deadbandM = 6;
  let ascentM = 0;
  let descentM = 0;
  let minAltM = Infinity;
  let maxAltM = -Infinity;

  if (profile.length > 0) {
    let anchorAlt = profile[0].altM;
    for (const s of profile) {
      if (s.altM < minAltM) minAltM = s.altM;
      if (s.altM > maxAltM) maxAltM = s.altM;
      const diff = s.altM - anchorAlt;
      if (diff >= deadbandM) {
        ascentM += diff;
        anchorAlt = s.altM;
      } else if (diff <= -deadbandM) {
        descentM += -diff;
        anchorAlt = s.altM;
      }
    }
  } else {
    minAltM = 0;
    maxAltM = 0;
  }

  // Compute each stop's exact anchor distance along `profile` (no global scale3D drift!),
  // then refine it to the exact closest point on the trail polyline monotonically so
  // Replay & Elevation Profile ALWAYS align to the nearest spot on the path.
  const scale3D = flatDist > 1 ? totalDist3D / flatDist : 1;
  const roughStopDists: number[] = orderedViewpoints.map((_, idx) => {
    const vIdx = stopFullPathIndices?.[idx];
    if (vIdx !== undefined && vIdx >= 0 && vIdx < vertexDist3D.length) {
      return vertexDist3D[vIdx];
    }
    return Math.min(totalDist3D, (stopCumulativeDistM[idx] ?? 0) * scale3D);
  });

  const snappedStopDists: number[] = new Array(orderedViewpoints.length).fill(0);
  let minAllowedDist = 0;
  for (let idx = 0; idx < orderedViewpoints.length; idx++) {
    const vp = orderedViewpoints[idx];
    const rough = roughStopDists[idx] ?? 0;
    const prevRough = idx > 0 ? roughStopDists[idx - 1] ?? 0 : 0;
    const nextRough =
      idx < orderedViewpoints.length - 1 ? roughStopDists[idx + 1] ?? totalDist3D : totalDist3D;

    if (profile.length < 2) {
      snappedStopDists[idx] = Math.max(minAllowedDist, rough);
    } else if (idx === 0) {
      // First stop anchors near the trail start (within the first leg)
      const searchHi = Math.min(totalDist3D, Math.max(rough + 80, Math.min(nextRough, rough + 250)));
      const proj = projectPointOntoProfile(profile, vp.location.lat, vp.location.lon, 0, searchHi);
      snappedStopDists[idx] = proj.distM;
    } else if (idx === orderedViewpoints.length - 1) {
      // Last stop anchors near the trail end (after previous stop)
      const searchLo = Math.max(minAllowedDist, Math.min(rough - 80, prevRough));
      const proj = projectPointOntoProfile(
        profile,
        vp.location.lat,
        vp.location.lon,
        searchLo,
        totalDist3D
      );
      snappedStopDists[idx] = Math.max(minAllowedDist, proj.distM);
    } else {
      // Intermediate stops search cleanly across the neighboring legs around their leg vertex
      // (staying monotonic so out-and-back hikes always match the right pass!)
      const searchLo = Math.max(minAllowedDist, prevRough);
      const searchHi = Math.min(totalDist3D, Math.max(rough, nextRough));
      const proj = projectPointOntoProfile(
        profile,
        vp.location.lat,
        vp.location.lon,
        searchLo,
        Math.max(searchLo, searchHi)
      );
      snappedStopDists[idx] = Math.max(minAllowedDist, proj.distM);
    }
    minAllowedDist = snappedStopDists[idx];
  }

  const stopMarkers: RouteStopMarker[] = orderedViewpoints.map((vp, idx) => ({
    viewpointId: vp.id,
    stopNumber: idx + 1,
    name: vp.name,
    source: vp.source,
    distM: snappedStopDists[idx],
    altM: vp.location.alt > 0 ? vp.location.alt : dem.sampleElevation(vp.location.lat, vp.location.lon),
    lat: vp.location.lat,
    lon: vp.location.lon,
    recordedAt: vp.recordedAt,
  }));

  const matchedTrailLegs = legs.filter((l) => l.mode !== 'direct').length;

  return {
    totalDistanceM: Math.round(totalDist3D),
    ascentM: Math.round(ascentM),
    descentM: Math.round(descentM),
    totalVerticalM: Math.round(ascentM + descentM),
    minAltM: Math.round(minAltM),
    maxAltM: Math.round(maxAltM),
    matchedTrailLegs,
    totalLegs: legs.length,
    profile,
    stopMarkers,
  };
}
