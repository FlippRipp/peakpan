import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import { Compass, Layers, LocateFixed, Route } from 'lucide-react';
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
  snapToTrails: boolean;
  hoveredSample: ElevationSample | null;
  onChangeMapStyle: (style: MapLayerStyle) => void;
  onToggleSnapToTrails: () => void;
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

function createBaseStyle(): maplibregl.StyleSpecification {
  return {
    version: 8,
    sources: {
      'esri-satellite': {
        type: 'raster',
        tiles: [
          'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        ],
        tileSize: 256,
        maxzoom: 17,
        attribution: '© Esri',
      },
      'open-topo': {
        type: 'raster',
        tiles: ['https://a.tile.opentopomap.org/{z}/{x}/{y}.png'],
        tileSize: 256,
        maxzoom: 16,
        attribution: '© OpenStreetMap · OpenTopoMap',
      },
      'terrarium-dem': {
        type: 'raster-dem',
        tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
        tileSize: 256,
        encoding: 'terrarium',
        maxzoom: 14,
      },
      'terrarium-hillshade': {
        type: 'raster-dem',
        tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
        tileSize: 256,
        encoding: 'terrarium',
        maxzoom: 14,
      },
    },
    layers: [
      {
        id: 'bg',
        type: 'background',
        paint: { 'background-color': '#131820' },
      },
      {
        id: 'layer-satellite',
        type: 'raster',
        source: 'esri-satellite',
        paint: { 'raster-opacity': 1 },
      },
      {
        id: 'layer-topo',
        type: 'raster',
        source: 'open-topo',
        paint: { 'raster-opacity': 0.38 },
      },
      {
        id: 'layer-hillshade',
        type: 'hillshade',
        source: 'terrarium-hillshade',
        paint: {
          'hillshade-exaggeration': 0.35,
          'hillshade-shadow-color': '#0b1018',
          'hillshade-highlight-color': '#fff4e0',
        },
      },
    ],
    terrain: {
      source: 'terrarium-dem',
      exaggeration: 1.25,
    },
    sky: {
      'sky-color': '#1d324d',
      'sky-horizon-blend': 0.5,
      'horizon-color': '#b88f6d',
      'horizon-fog-blend': 0.5,
      'fog-color': '#2b3949',
      'fog-ground-blend': 0.2,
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
  snapToTrails,
  hoveredSample,
  onChangeMapStyle,
  onToggleSnapToTrails,
  onSelectViewpoint,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const markersRef = useRef<maplibregl.Marker[]>([]);
  const [mapReady, setMapReady] = useState(false);
  const [is3D, setIs3D] = useState(true);
  const [webglError, setWebglError] = useState<string | null>(null);

  const stopNumberById = useMemo(() => {
    const m = new Map<string, number>();
    hikeRoute.orderedViewpointIds.forEach((id, i) => m.set(id, i + 1));
    return m;
  }, [hikeRoute.orderedViewpointIds]);

  // Initialize MapLibre GL 3D instance once
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let map: maplibregl.Map;
    try {
      map = new maplibregl.Map({
        container,
        style: createBaseStyle(),
        center: [activeViewpoint.location.lon, activeViewpoint.location.lat],
        zoom: 12.6,
        pitch: 56,
        bearing: -18,
        maxPitch: 76,
        attributionControl: { compact: true },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'WebGL unavailable for 3D map';
      queueMicrotask(() => setWebglError(msg));
      return;
    }

    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');

    const attachLayers = () => {
      if (map.getSource('hike-route')) {
        setMapReady(true);
        return;
      }

      // Nearby walking trail network (subtle crisp vector lines)
      map.addSource('trail-network', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        id: 'trail-network-line',
        type: 'line',
        source: 'trail-network',
        paint: {
          'line-color': 'rgba(248, 240, 224, 0.34)',
          'line-width': 1.35,
          'line-dasharray': [3, 3],
        },
      });

      // Reconstructed walked route (glow + crisp sunlit terracotta line)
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
          'line-color': 'rgba(232, 122, 66, 0.42)',
          'line-width': 11,
          'line-blur': 4,
        },
      });
      map.addLayer({
        id: 'hike-route-line',
        type: 'line',
        source: 'hike-route',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#f58b52',
          'line-width': 3.8,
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
          'fill-opacity': 0.25,
        },
      });
      map.addLayer({
        id: 'camera-fov-outline',
        type: 'line',
        source: 'camera-fov',
        paint: {
          'line-color': '#64e0c4',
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
          'circle-color': '#f0e7d8',
          'circle-stroke-width': 1.2,
          'circle-stroke-color': '#1a2029',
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

  // Update basemap layer blend (Hybrid / Satellite / Topo)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    if (mapStyle === 'satellite') {
      map.setPaintProperty('layer-satellite', 'raster-opacity', 1);
      map.setPaintProperty('layer-topo', 'raster-opacity', 0);
    } else if (mapStyle === 'topo') {
      map.setPaintProperty('layer-satellite', 'raster-opacity', 0);
      map.setPaintProperty('layer-topo', 'raster-opacity', 1);
    } else {
      map.setPaintProperty('layer-satellite', 'raster-opacity', 1);
      map.setPaintProperty('layer-topo', 'raster-opacity', 0.38);
    }
  }, [mapStyle, mapReady]);

  // Toggle 3D Terrain pitch vs 2D top-down
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    map.setTerrain(is3D ? { source: 'terrarium-dem', exaggeration: 1.25 } : null);
    map.easeTo({ pitch: is3D ? 56 : 0, duration: 550 });
  }, [is3D, mapReady]);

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
          .slice(0, 800)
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
        zoom: 13.5,
        pitch: is3D ? 56 : 0,
      });
      return;
    }

    const bounds = new maplibregl.LngLatBounds();
    for (const vp of viewpoints) bounds.extend([vp.location.lon, vp.location.lat]);
    for (const pt of hikeRoute.fullPath) bounds.extend([pt.lon, pt.lat]);

    map.fitBounds(bounds, {
      padding: { top: 100, bottom: 210, left: 60, right: 60 },
      maxZoom: 14.2,
      pitch: is3D ? 54 : 0,
      duration: 650,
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

      {/* Floating Basemap & Trail Controls */}
      <div className="map3d-controls" aria-label="3D map controls">
        <div className="segmented-pill" role="group" aria-label="Map layer style">
          {(['hybrid', 'satellite', 'topo'] as MapLayerStyle[]).map((style) => (
            <button
              key={style}
              type="button"
              id={`btn-map-style-${style}`}
              className={`seg-btn ${mapStyle === style ? 'active' : ''}`}
              onClick={() => onChangeMapStyle(style)}
            >
              {style === 'hybrid' ? 'Topo + Sat' : style === 'satellite' ? 'Satellite' : 'Topo'}
            </button>
          ))}
        </div>

        <button
          type="button"
          className={`map-chip-btn ${is3D ? 'active' : ''}`}
          onClick={() => setIs3D((v) => !v)}
          title="Toggle 3D terrain elevation relief"
        >
          <Layers size={14} />
          <span>{is3D ? '3D' : '2D'}</span>
        </button>

        <button
          type="button"
          className={`map-chip-btn ${snapToTrails ? 'active' : ''}`}
          onClick={onToggleSnapToTrails}
          title="Toggle OpenStreetMap walking trail route inference vs direct lines"
        >
          <Route size={14} />
          <span>{snapToTrails ? 'Trail Guess' : 'Direct'}</span>
        </button>

        <button
          type="button"
          className="map-chip-btn"
          onClick={handleFitBounds}
          title="Fit full hike route into view"
        >
          <LocateFixed size={14} />
        </button>
      </div>

      {/* Subtle Trail Source Indicator */}
      <div className="map3d-badge">
        <Compass size={12} />
        <span>
          {hikeRoute.trailSource === 'osm'
            ? 'Live OSM Walking Trails'
            : 'Gran Canaria Sendero Trails'}
        </span>
      </div>
    </div>
  );
};
