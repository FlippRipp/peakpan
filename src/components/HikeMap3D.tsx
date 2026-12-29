import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import { LocateFixed } from 'lucide-react';
import type {
  ElevationSample,
  HikeRoute,
  MapLayerStyle,
  Peak,
  TrailGraph,
  Viewpoint,
} from '../types';
import { EARTH_RADIUS_M } from '../engine/geo';

// Point MapLibre GL v6 at the Vite-bundled ES module worker so map.on('load') fires reliably
maplibregl.setWorkerUrl(maplibreWorkerUrl);

interface HikeMap3DProps {
  viewpoints: Viewpoint[];
  activeViewpoint: Viewpoint;
  peaks: Peak[];
  trailGraph: TrailGraph;
  hikeRoute: HikeRoute;
  yawDeg: number;
  hfovDeg: number;
  mapStyle: MapLayerStyle;
  is3D: boolean;
  terrainExaggeration: number;
  hoveredSample: ElevationSample | null;
  onSelectViewpoint: (id: string, openViewer?: boolean) => void;
}

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

function destinationPoint(lat: number, lon: number, bearingDeg: number, distM: number): [number, number] {
  const b = bearingDeg * DEG2RAD;
  const dLat = (distM * Math.cos(b)) / EARTH_RADIUS_M;
  const dLon = (distM * Math.sin(b)) / (EARTH_RADIUS_M * Math.cos(lat * DEG2RAD));
  return [lon + dLon * RAD2DEG, lat + dLat * RAD2DEG];
}

function buildFovConeFeature(lat: number, lon: number, yawDeg: number, hfovDeg: number, radiusM = 1900) {
  const coords: Array<[number, number]> = [[lon, lat]];
  const steps = 16;
  const start = yawDeg - hfovDeg / 2;
  for (let i = 0; i <= steps; i++) {
    const az = start + (hfovDeg * i) / steps;
    coords.push(destinationPoint(lat, lon, az, radiusM));
  }
  coords.push([lon, lat]);

  return {
    type: 'FeatureCollection' as const,
    features: [
      {
        type: 'Feature' as const,
        properties: {},
        geometry: {
          type: 'Polygon' as const,
          coordinates: [coords],
        },
      },
    ],
  };
}

function createHighFidelity3DStyle(exaggeration: number): maplibregl.StyleSpecification {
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
      // Mapterhorn open global LiDAR DEM (512px WebP, up to z=16, includes Spain PNOA & Nordic LiDAR)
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
        paint: { 'background-color': '#111720' },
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
        layout: {
          visibility: 'none',
        },
        paint: {
          'raster-opacity': 1,
          'raster-fade-duration': 0,
        },
      },
      {
        id: 'layer-hillshade',
        type: 'hillshade',
        source: 'mapterhorn-hillshade',
        layout: {
          // Off by default on satellite (satellite already has natural sunlight & shadows); enabled subtly on Topo only
          visibility: 'none',
        },
        paint: {
          'hillshade-method': 'standard',
          'hillshade-exaggeration': 0.22,
          'hillshade-shadow-color': 'rgba(16, 22, 32, 0.45)',
          'hillshade-highlight-color': 'rgba(255, 255, 255, 0)',
          'hillshade-accent-color': 'rgba(16, 22, 32, 0.25)',
        },
      },
    ],
    terrain: {
      source: 'mapterhorn-dem',
      exaggeration,
    },
    sky: {
      'sky-color': '#1e3c64',
      'sky-horizon-blend': 0.42,
      'horizon-color': '#c7b099',
      'horizon-fog-blend': 0.45,
      'fog-color': '#627385',
      'fog-ground-blend': 0.12,
    },
  };
}

export const HikeMap3D: React.FC<HikeMap3DProps> = ({
  viewpoints,
  activeViewpoint,
  peaks,
  trailGraph,
  hikeRoute,
  yawDeg,
  hfovDeg,
  mapStyle,
  is3D,
  terrainExaggeration,
  hoveredSample,
  onSelectViewpoint,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const markersRef = useRef<maplibregl.Marker[]>([]);
  const [mapReady, setMapReady] = useState(false);
  const [webglError, setWebglError] = useState<string | null>(null);

  const stopNumberById = useMemo(() => {
    const m = new Map<string, number>();
    hikeRoute.orderedViewpointIds.forEach((id, i) => m.set(id, i + 1));
    return m;
  }, [hikeRoute.orderedViewpointIds]);

  // Initialize high-fidelity MapLibre GL 3D instance once
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let map: maplibregl.Map;
    try {
      map = new maplibregl.Map({
        container,
        style: createHighFidelity3DStyle(terrainExaggeration),
        center: [activeViewpoint.location.lon, activeViewpoint.location.lat],
        zoom: 13.4,
        pitch: is3D ? 68 : 0,
        bearing: -22,
        maxPitch: 85,
        pixelRatio: Math.min(window.devicePixelRatio || 1, 1.75),
        attributionControl: { compact: true },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'WebGL unavailable for 3D map';
      queueMicrotask(() => setWebglError(msg));
      return;
    }

    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');

    const attachLayers = () => {
      if (map.getSource('hike-route')) {
        setMapReady(true);
        return;
      }

      // Nearby OSM walking trails (clean crisp vector trails over 3D terrain)
      map.addSource('trail-network', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        id: 'trail-network-casing',
        type: 'line',
        source: 'trail-network',
        paint: {
          'line-color': 'rgba(12, 16, 22, 0.55)',
          'line-width': ['interpolate', ['linear'], ['zoom'], 11, 2.2, 15, 2.8, 18, 1.4],
        },
      });
      map.addLayer({
        id: 'trail-network-line',
        type: 'line',
        source: 'trail-network',
        paint: {
          'line-color': 'rgba(246, 232, 198, 0.72)',
          'line-width': ['interpolate', ['linear'], ['zoom'], 11, 1.2, 15, 1.5, 18, 0.75],
          'line-dasharray': [3, 2.5],
        },
      });

      // Reconstructed walked route (distance/zoom-scaled glow + casing + core)
      map.addSource('hike-route', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        id: 'hike-route-glow',
        type: 'line',
        source: 'hike-route',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': 'rgba(235, 118, 56, 0.48)',
          'line-width': ['interpolate', ['linear'], ['zoom'], 11, 9, 14.5, 10, 17, 5, 19, 2.2],
          'line-blur': ['interpolate', ['linear'], ['zoom'], 11, 4, 16, 3, 19, 1.2],
        },
      });
      map.addLayer({
        id: 'hike-route-casing',
        type: 'line',
        source: 'hike-route',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#1a120d',
          'line-width': ['interpolate', ['linear'], ['zoom'], 11, 4.6, 14.5, 5.2, 17, 3.0, 19, 1.5],
        },
      });
      map.addLayer({
        id: 'hike-route-line',
        type: 'line',
        source: 'hike-route',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#ff8c4a',
          'line-width': ['interpolate', ['linear'], ['zoom'], 11, 3.0, 14.5, 3.4, 17, 2.0, 19, 1.0],
        },
      });

      // Live active camera FOV cone
      map.addSource('camera-fov', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        id: 'camera-fov-fill',
        type: 'fill',
        source: 'camera-fov',
        paint: {
          'fill-color': '#4cb8a0',
          'fill-opacity': 0.28,
        },
      });
      map.addLayer({
        id: 'camera-fov-outline',
        type: 'line',
        source: 'camera-fov',
        paint: {
          'line-color': '#6ef0d2',
          'line-width': ['interpolate', ['linear'], ['zoom'], 11, 1.6, 15, 1.8, 18, 0.9],
        },
      });

      // Elevation profile hover scrub dot
      map.addSource('hover-dot', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        id: 'hover-dot-circle',
        type: 'circle',
        source: 'hover-dot',
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 5.5, 15, 6.2, 17.5, 3.6, 19, 2.0],
          'circle-color': '#5ce8c6',
          'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 11, 1.8, 16, 2.0, 19, 0.9],
          'circle-stroke-color': '#10151c',
        },
      });

      // Named summit peak dots
      map.addSource('summit-peaks', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        id: 'summit-peaks-dot',
        type: 'circle',
        source: 'summit-peaks',
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 3.2, 15, 3.5, 18, 1.8],
          'circle-color': '#f5ebd8',
          'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 11, 1.2, 16, 1.4, 18, 0.7],
          'circle-stroke-color': '#121720',
        },
      });

      setMapReady(true);
    };

    if (map.isStyleLoaded()) {
      attachLayers();
    } else {
      map.on('styledata', attachLayers);
      map.on('load', attachLayers);
    }

    mapRef.current = map;

    const resizeObserver = new ResizeObserver(() => {
      map.resize();
    });
    resizeObserver.observe(container);

    return () => {
      resizeObserver.disconnect();
      markersRef.current.forEach((m) => m.remove());
      markersRef.current = [];
      map.remove();
      mapRef.current = null;
      setMapReady(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Update basemap layer visibility (Sat+Topo / Pure Satellite / Topo)
  // Keep layer-satellite permanently visible underneath layer-topo so 3D terrain drape
  // never evicts satellite tiles or flashes blank when switching Topo -> Sat+Topo.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    const showTopo = mapStyle === 'topo';
    const showTrails = mapStyle === 'hybrid' || mapStyle === 'topo';

    if (map.getLayer('layer-satellite')) {
      map.setLayoutProperty('layer-satellite', 'visibility', 'visible');
      map.setPaintProperty('layer-satellite', 'raster-opacity', 1);
    }
    if (map.getLayer('layer-topo')) {
      map.setLayoutProperty('layer-topo', 'visibility', showTopo ? 'visible' : 'none');
      map.setPaintProperty('layer-topo', 'raster-opacity', 1);
    }
    if (map.getLayer('layer-hillshade')) {
      map.setLayoutProperty('layer-hillshade', 'visibility', showTopo ? 'visible' : 'none');
    }
    if (map.getLayer('trail-network-line')) {
      map.setLayoutProperty('trail-network-line', 'visibility', showTrails ? 'visible' : 'none');
      map.setLayoutProperty('trail-network-casing', 'visibility', showTrails ? 'visible' : 'none');
    }
    map.triggerRepaint();
  }, [mapStyle, mapReady]);

  // Toggle 3D Terrain pitch & exaggeration
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    map.setTerrain(is3D ? { source: 'mapterhorn-dem', exaggeration: terrainExaggeration } : null);
    map.easeTo({ pitch: is3D ? 62 : 0, duration: 500 });
  }, [is3D, terrainExaggeration, mapReady]);

  // Sync trail network, reconstructed hike route, and peaks GeoJSON
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    const trailSrc = map.getSource('trail-network') as maplibregl.GeoJSONSource | undefined;
    if (trailSrc) {
      trailSrc.setData({
        type: 'FeatureCollection',
        features: trailGraph.polylines
          .filter((p) => p.highway === 'path' || p.highway === 'footway' || p.highway === 'track' || p.highway === 'steps')
          .slice(0, 900)
          .map((p) => ({
            type: 'Feature',
            properties: { name: p.name ?? p.ref ?? '', highway: p.highway },
            geometry: {
              type: 'LineString',
              coordinates: p.coords.map(([lat, lon]) => [lon, lat]),
            },
          })),
      });
    }

    const routeSrc = map.getSource('hike-route') as maplibregl.GeoJSONSource | undefined;
    if (routeSrc) {
      routeSrc.setData({
        type: 'FeatureCollection',
        features: hikeRoute.legs.map((leg) => ({
          type: 'Feature',
          properties: { mode: leg.mode },
          geometry: {
            type: 'LineString',
            coordinates: leg.coords.map((c) => [c.lon, c.lat]),
          },
        })),
      });
    }

    const peaksSrc = map.getSource('summit-peaks') as maplibregl.GeoJSONSource | undefined;
    if (peaksSrc) {
      peaksSrc.setData({
        type: 'FeatureCollection',
        features: peaks.slice(0, 30).map((pk) => ({
          type: 'Feature',
          properties: { name: pk.name, alt: pk.location.alt },
          geometry: {
            type: 'Point',
            coordinates: [pk.location.lon, pk.location.lat],
          },
        })),
      });
    }
  }, [trailGraph, hikeRoute, peaks, mapReady]);

  // Update live rotating camera FOV cone
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const fovSrc = map.getSource('camera-fov') as maplibregl.GeoJSONSource | undefined;
    if (fovSrc) {
      fovSrc.setData(
        buildFovConeFeature(activeViewpoint.location.lat, activeViewpoint.location.lon, yawDeg, hfovDeg)
      );
    }
  }, [activeViewpoint.location.lat, activeViewpoint.location.lon, yawDeg, hfovDeg, mapReady]);

  // Update elevation profile hover dot on the 3D trail
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const hoverSrc = map.getSource('hover-dot') as maplibregl.GeoJSONSource | undefined;
    if (!hoverSrc) return;
    if (hoveredSample) {
      hoverSrc.setData({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {},
            geometry: {
              type: 'Point',
              coordinates: [hoveredSample.lon, hoveredSample.lat],
            },
          },
        ],
      });
    } else {
      hoverSrc.setData({ type: 'FeatureCollection', features: [] });
    }
  }, [hoveredSample, mapReady]);

  // Render compact numbered clickable HTML markers in chronological order.
  // Co-located stops (< 35m apart) fan out slightly in screen pixels so no stop number is ever hidden.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    markersRef.current.forEach((m) => m.remove());
    markersRef.current = [];

    const hasPlaced = viewpoints.some((v) => v.gpsSource !== 'unplaced');
    const visibleStops = hasPlaced
      ? viewpoints.filter((v) => v.gpsSource !== 'unplaced')
      : viewpoints;

    const orderedStops = [...visibleStops].sort(
      (a, b) => (stopNumberById.get(a.id) ?? 9999) - (stopNumberById.get(b.id) ?? 9999)
    );

    // Group stops within ~35m of each other so co-located photos/videos fan out cleanly
    const clusterOffsets = new Map<string, [number, number]>();
    const visited = new Set<string>();
    const cosLat = Math.cos(((orderedStops[0]?.location.lat ?? 28) * Math.PI) / 180);

    for (let i = 0; i < orderedStops.length; i++) {
      const seed = orderedStops[i];
      if (visited.has(seed.id)) continue;
      const cluster = [seed];
      visited.add(seed.id);

      for (let j = i + 1; j < orderedStops.length; j++) {
        const cand = orderedStops[j];
        if (visited.has(cand.id)) continue;
        const dLatM = (cand.location.lat - seed.location.lat) * 111320;
        const dLonM = (cand.location.lon - seed.location.lon) * 111320 * cosLat;
        if (Math.hypot(dLatM, dLonM) <= 35) {
          cluster.push(cand);
          visited.add(cand.id);
        }
      }

      if (cluster.length === 1) {
        clusterOffsets.set(seed.id, [0, 0]);
      } else {
        const radius = Math.min(28, 14 + cluster.length * 2.5);
        cluster.forEach((vp, idx) => {
          const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / cluster.length;
          clusterOffsets.set(vp.id, [
            Math.round(Math.cos(angle) * radius),
            Math.round(Math.sin(angle) * radius),
          ]);
        });
      }
    }

    const formatStopShortLabel = (vp: Viewpoint): string => {
      const isCameraAutoName = /^(?:PXL|IMG|VID|MVIMG|DSC)\s*\d{6,}/i.test(vp.name.trim());
      if (isCameraAutoName && vp.recordedAt) {
        const d = new Date(vp.recordedAt);
        if (!Number.isNaN(d.getTime())) {
          return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        }
      }
      return vp.name.length > 18 ? `${vp.name.slice(0, 17)}…` : vp.name;
    };

    for (const vp of orderedStops) {
      const stopNum = stopNumberById.get(vp.id) ?? 1;
      const isActive = vp.id === activeViewpoint.id;
      const shortLabel = formatStopShortLabel(vp);
      const timeTitle = vp.recordedAt
        ? new Date(vp.recordedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
        : '';

      const el = document.createElement('button');
      el.type = 'button';
      el.className = `map-stop-marker ${isActive ? 'active' : 'compact'}`;
      el.style.zIndex = isActive ? '14' : String(2 + (stopNum % 8));
      el.title = `#${stopNum} ${vp.name}${timeTitle ? ` · ${timeTitle}` : ''} (${Math.round(vp.location.alt)} m) — tap to open`;
      el.setAttribute('aria-label', `Stop ${stopNum}: ${vp.name}`);

      const badge = document.createElement('span');
      badge.className = 'map-stop-num';
      badge.textContent = String(stopNum);
      el.appendChild(badge);

      if (isActive) {
        const label = document.createElement('span');
        label.className = 'map-stop-label';
        label.textContent = shortLabel;
        el.appendChild(label);
      }

      el.addEventListener('click', (e) => {
        e.stopPropagation();
        onSelectViewpoint(vp.id, true);
      });

      const offset = clusterOffsets.get(vp.id) ?? [0, 0];
      const marker = new maplibregl.Marker({
        element: el,
        anchor: 'center',
        offset,
      })
        .setLngLat([vp.location.lon, vp.location.lat])
        .addTo(map);
      markersRef.current.push(marker);
    }
  }, [viewpoints, activeViewpoint.id, stopNumberById, mapReady, onSelectViewpoint]);

  const handleFitBounds = () => {
    const map = mapRef.current;
    if (!map || viewpoints.length === 0) return;

    const placed = viewpoints.filter((v) => v.gpsSource !== 'unplaced');
    const targets = placed.length > 0 ? placed : viewpoints;

    if (targets.length === 1) {
      map.flyTo({
        center: [targets[0].location.lon, targets[0].location.lat],
        zoom: 14.2,
        pitch: is3D ? 68 : 0,
      });
      return;
    }

    const bounds = new maplibregl.LngLatBounds();
    for (const vp of targets) bounds.extend([vp.location.lon, vp.location.lat]);
    for (const pt of hikeRoute.fullPath) bounds.extend([pt.lon, pt.lat]);

    map.fitBounds(bounds, {
      padding: { top: 44, bottom: 44, left: 40, right: 48 },
      maxZoom: 14.6,
      pitch: is3D ? 66 : 0,
      duration: 600,
    });
  };

  useEffect(() => {
    if (mapReady && viewpoints.length >= 2) {
      handleFitBounds();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapReady, viewpoints.length]);

  return (
    <div className="map3d-wrap">
      {webglError ? (
        <div className="map3d-fallback">
          <strong>3D Map Unavailable:</strong> {webglError}
        </div>
      ) : (
        <div ref={containerRef} className="map3d-canvas" />
      )}

      {/* Single compact Fit button — all layer/3D/trail toggles live cleanly in the non-overlapping top toolbar */}
      <button
        type="button"
        className="map-fit-fab"
        onClick={handleFitBounds}
        title="Fit full hike route into view"
        aria-label="Fit full hike route into view"
      >
        <LocateFixed size={16} />
      </button>
    </div>
  );
};
