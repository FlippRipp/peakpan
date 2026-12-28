import React from 'react';
import type { Peak, Viewpoint } from '../types';
import { latLonAltToENU } from '../engine/geo';

interface TopoMinimapProps {
  viewpoints: Viewpoint[];
  activeViewpoint: Viewpoint;
  peaks: Peak[];
  yawDeg: number;
  hfovDeg: number;
  onSelectViewpoint: (id: string) => void;
}

export const TopoMinimap: React.FC<TopoMinimapProps> = ({
  viewpoints,
  activeViewpoint,
  peaks,
  yawDeg,
  hfovDeg,
  onSelectViewpoint,
}) => {
  const width = 196;
  const height = 146;
  const pad = 22;

  // Project all viewpoints (and nearby peaks within 14 km) into local ENU around centroid
  const centerLat = viewpoints.reduce((s, v) => s + v.location.lat, 0) / Math.max(viewpoints.length, 1);
  const centerLon = viewpoints.reduce((s, v) => s + v.location.lon, 0) / Math.max(viewpoints.length, 1);
  const centroid = { lat: centerLat, lon: centerLon, alt: 0 };

  const vpCoords = viewpoints.map((vp) => ({
    vp,
    enu: latLonAltToENU(centroid, vp.location),
  }));

  let maxExtent = 3200; // minimum 3.2 km half-span
  for (const c of vpCoords) {
    maxExtent = Math.max(maxExtent, Math.abs(c.enu.east) * 1.35, Math.abs(c.enu.north) * 1.35);
  }
  maxExtent = Math.min(maxExtent, 22000);

  const scale = Math.min((width - pad * 2) / (2 * maxExtent), (height - pad * 2) / (2 * maxExtent));
  const toXY = (east: number, north: number) => ({
    x: width / 2 + east * scale,
    y: height / 2 - north * scale,
  });

  const activeEntry = vpCoords.find((c) => c.vp.id === activeViewpoint.id) ?? vpCoords[0];
  const activeXY = activeEntry ? toXY(activeEntry.enu.east, activeEntry.enu.north) : { x: width / 2, y: height / 2 };

  // Build live rotating camera FOV wedge SVG path
  const wedgeRadius = 48;
  const a1 = ((yawDeg - hfovDeg / 2) * Math.PI) / 180;
  const a2 = ((yawDeg + hfovDeg / 2) * Math.PI) / 180;
  const wx1 = activeXY.x + Math.sin(a1) * wedgeRadius;
  const wy1 = activeXY.y - Math.cos(a1) * wedgeRadius;
  const wx2 = activeXY.x + Math.sin(a2) * wedgeRadius;
  const wy2 = activeXY.y - Math.cos(a2) * wedgeRadius;
  const largeArc = hfovDeg > 180 ? 1 : 0;
  const wedgePath = `M ${activeXY.x} ${activeXY.y} L ${wx1} ${wy1} A ${wedgeRadius} ${wedgeRadius} 0 ${largeArc} 1 ${wx2} ${wy2} Z`;

  const nearbyPeaks = peaks
    .map((p) => ({ peak: p, enu: latLonAltToENU(centroid, p.location) }))
    .filter((p) => Math.hypot(p.enu.east, p.enu.north) <= maxExtent * 1.15)
    .slice(0, 14);

  return (
    <div className="minimap-card" aria-label="Viewpoint topographic radar">
      <div className="minimap-header">
        <span>Peak Radar</span>
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: '0.64rem' }}>
          {(maxExtent / 1000).toFixed(1)} km
        </span>
      </div>
      <svg className="minimap-svg" viewBox={`0 0 ${width} ${height}`}>
        {/* Range rings */}
        <circle cx={width / 2} cy={height / 2} r={32} fill="none" stroke="hsla(38,20%,85%,0.07)" />
        <circle cx={width / 2} cy={height / 2} r={60} fill="none" stroke="hsla(38,20%,85%,0.07)" />

        {/* North indicator */}
        <text
          x={width - 12}
          y={14}
          textAnchor="middle"
          fill="hsla(38, 24%, 92%, 0.45)"
          fontSize="9"
          fontWeight="700"
          fontFamily="JetBrains Mono, monospace"
        >
          N
        </text>

        {/* Sightlines from active viewpoint to other viewpoints */}
        {vpCoords.map(({ vp, enu }) => {
          if (vp.id === activeViewpoint.id) return null;
          const pt = toXY(enu.east, enu.north);
          return (
            <line
              key={`line-${vp.id}`}
              x1={activeXY.x}
              y1={activeXY.y}
              x2={pt.x}
              y2={pt.y}
              stroke="hsla(24, 82%, 58%, 0.25)"
              strokeDasharray="3 3"
              strokeWidth={1}
            />
          );
        })}

        {/* Active live camera FOV cone */}
        <path d={wedgePath} fill="hsla(166, 52%, 52%, 0.22)" stroke="hsla(166, 52%, 52%, 0.65)" strokeWidth={1} />

        {/* Nearby mountain peaks (triangles) */}
        {nearbyPeaks.map(({ peak, enu }) => {
          const pt = toXY(enu.east, enu.north);
          return (
            <g key={peak.id} opacity={0.55}>
              <title>{`${peak.name} (${peak.location.alt} m)`}</title>
              <polygon
                points={`${pt.x},${pt.y - 3.5} ${pt.x - 3},${pt.y + 2.5} ${pt.x + 3},${pt.y + 2.5}`}
                fill="hsl(36, 18%, 74%)"
              />
            </g>
          );
        })}

        {/* Viewpoint dots (clickable) */}
        {vpCoords.map(({ vp, enu }) => {
          const pt = toXY(enu.east, enu.north);
          const isActive = vp.id === activeViewpoint.id;
          return (
            <g
              key={vp.id}
              style={{ cursor: 'pointer' }}
              onClick={() => onSelectViewpoint(vp.id)}
            >
              <title>{`${vp.name} (${Math.round(vp.location.alt)} m) — click to jump`}</title>
              {isActive && (
                <circle
                  cx={pt.x}
                  cy={pt.y}
                  r={8}
                  fill="hsla(24, 82%, 58%, 0.28)"
                />
              )}
              <circle
                cx={pt.x}
                cy={pt.y}
                r={isActive ? 4.5 : 3.8}
                fill={isActive ? 'hsl(24, 86%, 60%)' : 'hsl(38, 24%, 92%)'}
                stroke="hsl(220, 15%, 10%)"
                strokeWidth={1.5}
              />
            </g>
          );
        })}
      </svg>
    </div>
  );
};
