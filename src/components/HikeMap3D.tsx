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
      // AWS Terrarium DEM goes up to z=15 (~4.7m/px) for crisp 3D mountain ridges and barrancos
      'terrarium-dem': {
        type: 'raster-dem',
        tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
        tileSize: 256,
        encoding: 'terrarium',
        maxzoom: 15,
      },
      'terrarium-hillshade': {
        type: 'raster-dem',
        tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
        tileSize: 256,
        encoding: 'terrarium',
        maxzoom: 15,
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
          'raster-contrast': 0.08,
          'raster-saturation': 0.06,
        },
      },
      {
        id: 'layer-topo',
        type: 'raster',
        source: 'open-topo',
        paint: {
          // Hybrid uses crisp satellite + multidirectional hillshade + OSM vector trails (no blurry raster wash)
          'raster-opacity': 0,
        },
      },
      {
        id: 'layer-hillshade',
        type: 'hillshade',
        source: 'terrarium-hillshade',
        paint: {
          'hillshade-method': 'multidirectional',
          'hillshade-exaggeration': 0.62,
          'hillshade-shadow-color': ['#0a1019', '#0f1622', '#121824', '#080d14'],
          'hillshade-highlight-color': ['#fff7e6', '#ffe9c4', '#ffffff', '#fff0d6'],
          'hillshade-illumination-anchor': 'map',
        },
      },
    ],
    terrain: {
      source: 'terrarium-dem',
      exaggeration,
    },
    sky: {
      'sky-color': '#1c3b63',
      'sky-horizon-blend': 0.45,
      'horizon-color': '#d1ab88',
      'horizon-fog-blend': 0.5,
      'fog-color': '#52657a',
      'fog-ground-blend': 0.15,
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
          'line-width': 3,
        },
      });
      map.addLayer({
        id: 'trail-network-line',
        type: 'line',
        source: 'trail-network',
        paint: {
          'line-color': 'rgba(246, 232, 198, 0.72)',
          'line-width': 1.5,
          'line-dasharray': [3, 2.5],
        },
      });

      // Reconstructed walked route (glow + dark casing + vivid sunlit terracotta core)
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
          'line-width': 12,
          'line-blur': 4,
        },
      });
      map.addLayer({
        id: 'hike-route-casing',
        type: 'line',
        source: 'hike-route',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#1a120d',
          'line-width': 5.6,
        },
      });
      map.addLayer({
        id: 'hike-route-line',
        type: 'line',
        source: 'hike-route',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#ff8c4a',
          'line-width': 3.6,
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
          'line-width': 1.8,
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
          'circle-radius': 7,
          'circle-color': '#5ce8c6',
          'circle-stroke-width': 2.2,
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
          'circle-radius': 3.5,
          'circle-color': '#f5ebd8',
          'circle-stroke-width': 1.4,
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

  // Update basemap layer blend (Hybrid Sat+Trails / Pure Satellite / OpenTopoMap)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    if (mapStyle === 'satellite') {
      map.setPaintProperty('layer-satellite', 'raster-opacity', 1);
      map.setPaintProperty('layer-topo', 'raster-opacity', 0);
      map.setPaintProperty('layer-hillshade', 'hillshade-exaggeration', 0.42);
      if (map.getLayer('trail-network-line')) {
        map.setLayoutProperty('trail-network-line', 'visibility', 'none');
        map.setLayoutProperty('trail-network-casing', 'visibility', 'none');
      }
    } else if (mapStyle === 'topo') {
      map.setPaintProperty('layer-satellite', 'raster-opacity', 0);
      map.setPaintProperty('layer-topo', 'raster-opacity', 1);
      map.setPaintProperty('layer-hillshade', 'hillshade-exaggeration', 0.48);
      if (map.getLayer('trail-network-line')) {
        map.setLayoutProperty('trail-network-line', 'visibility', 'visible');
        map.setLayoutProperty('trail-network-casing', 'visibility', 'visible');
      }
    } else {
      // hybrid (Topo + Sat): 100% sharp satellite + strong multidirectional 3D hillshade + crisp OSM vector trails!
      map.setPaintProperty('layer-satellite', 'raster-opacity', 1);
      map.setPaintProperty('layer-topo', 'raster-opacity', 0.14);
      map.setPaintProperty('layer-hillshade', 'hillshade-exaggeration', 0.68);
      if (map.getLayer('trail-network-line')) {
        map.setLayoutProperty('trail-network-line', 'visibility', 'visible');
        map.setLayoutProperty('trail-network-casing', 'visibility', 'visible');
      }
    }
  }, [mapStyle, mapReady]);

  // Toggle 3D Terrain pitch & exaggeration
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    map.setTerrain(is3D ? { source: 'terrarium-dem', exaggeration: terrainExaggeration } : null);
    map.easeTo({ pitch: is3D ? 68 : 0, duration: 500 });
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

  // Render numbered clickable HTML markers for every photo/video stop along the route
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    markersRef.current.forEach((m) => m.remove());
    markersRef.current = [];

    for (const vp of viewpoints) {
      const stopNum = stopNumberById.get(vp.id) ?? 1;
      const isActive = vp.id === activeViewpoint.id;

      const el = document.createElement('button');
      el.type = 'button';
      el.className = `map-stop-marker ${isActive ? 'active' : ''}`;
      el.title = `#${stopNum} ${vp.name} (${Math.round(vp.location.alt)} m) — click to open`;

      const badge = document.createElement('span');
      badge.className = 'map-stop-num';
      badge.textContent = String(stopNum);

      const label = document.createElement('span');
      label.className = 'map-stop-label';
      label.textContent = vp.name;

      el.appendChild(badge);
      el.appendChild(label);

      el.addEventListener('click', (e) => {
        e.stopPropagation();
        onSelectViewpoint(vp.id, true);
      });

      const marker = new maplibregl.Marker({ element: el, anchor: 'bottom' })
        .setLngLat([vp.location.lon, vp.location.lat])
        .addTo(map);
      markersRef.current.push(marker);
    }
  }, [viewpoints, activeViewpoint.id, stopNumberById, mapReady, onSelectViewpoint]);

  const handleFitBounds = () => {
    const map = mapRef.current;
    if (!map || viewpoints.length === 0) return;

    if (viewpoints.length === 1) {
      map.flyTo({
        center: [viewpoints[0].location.lon, viewpoints[0].location.lat],
        zoom: 14.2,
        pitch: is3D ? 68 : 0,
      });
      return;
    }

    const bounds = new maplibregl.LngLatBounds();
    for (const vp of viewpoints) bounds.extend([vp.location.lon, vp.location.lat]);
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
