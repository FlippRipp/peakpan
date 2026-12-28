import React from 'react';
import { compassLabel, normalizeAngle180, normalizeAngle360 } from '../engine/geo';

interface CompassMarker {
  id: string;
  label: string;
  azimuthDeg: number;
}

interface CompassTapeProps {
  yawDeg: number;
  hfovDeg: number;
  viewpointMarkers: CompassMarker[];
}

const CARDINALS: Record<number, string> = {
  0: 'N',
  45: 'NE',
  90: 'E',
  135: 'SE',
  180: 'S',
  225: 'SW',
  270: 'W',
  315: 'NW',
};

export const CompassTape: React.FC<CompassTapeProps> = ({
  yawDeg,
  hfovDeg,
  viewpointMarkers,
}) => {
  const width = 440;
  const height = 46;
  const visibleSpan = Math.max(hfovDeg * 1.45, 95);
  const pxPerDeg = width / visibleSpan;

  const centerYaw = normalizeAngle360(yawDeg);
  const ticks: Array<{ deg: number; x: number; major: boolean; label?: string }> = [];

  const startTick = Math.floor((centerYaw - visibleSpan / 2) / 5) * 5;
  const endTick = Math.ceil((centerYaw + visibleSpan / 2) / 5) * 5;

  for (let d = startTick; d <= endTick; d += 5) {
    const norm = normalizeAngle360(d);
    const delta = normalizeAngle180(norm - centerYaw);
    const x = width / 2 + delta * pxPerDeg;
    if (x < -10 || x > width + 10) continue;

    const cardinal = CARDINALS[norm];
    const major = norm % 15 === 0;
    const withinLabelBounds = x >= 22 && x <= width - 22;
    const label = withinLabelBounds ? (cardinal ?? (norm % 30 === 0 ? `${norm}°` : undefined)) : undefined;
    ticks.push({ deg: norm, x, major, label });
  }

  return (
    <div className="compass-tape-wrap" aria-label="Live compass heading">
      <svg className="compass-tape-svg" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
        {/* Highlight current camera horizontal FOV */}
        <rect
          x={width / 2 - (hfovDeg / 2) * pxPerDeg}
          y={0}
          width={hfovDeg * pxPerDeg}
          height={height}
          fill="hsla(166, 52%, 52%, 0.08)"
        />

        {/* Degree & cardinal ticks */}
        {ticks.map((t, i) => (
          <g key={`${t.deg}-${i}`}>
            <line
              x1={t.x}
              y1={0}
              x2={t.x}
              y2={t.major ? 10 : 6}
              stroke={CARDINALS[t.deg] ? 'hsl(38, 24%, 94%)' : 'hsla(38, 20%, 82%, 0.35)'}
              strokeWidth={CARDINALS[t.deg] ? 1.5 : 1}
            />
            {t.label && (
              <text
                x={t.x}
                y={24}
                textAnchor="middle"
                fill={CARDINALS[t.deg] === 'N' ? 'hsl(24, 86%, 62%)' : CARDINALS[t.deg] ? 'hsl(38, 24%, 94%)' : 'hsl(36, 12%, 68%)'}
                fontSize={CARDINALS[t.deg] ? '11' : '9.5'}
                fontWeight={CARDINALS[t.deg] ? '700' : '500'}
                fontFamily="JetBrains Mono, monospace"
              >
                {t.label}
              </text>
            )}
          </g>
        ))}

        {/* Viewpoint azimuth pips along top edge */}
        {viewpointMarkers.map((m) => {
          const delta = normalizeAngle180(m.azimuthDeg - centerYaw);
          const x = Math.max(8, Math.min(width - 8, width / 2 + delta * pxPerDeg));
          const clamped = Math.abs(delta) > visibleSpan / 2;
          return (
            <g key={m.id}>
              <title>{`${m.label} (${Math.round(m.azimuthDeg)}°)`}</title>
              <polygon
                points={`${x},32 ${x - 4},39 ${x + 4},39`}
                fill={clamped ? 'hsla(24, 82%, 58%, 0.55)' : 'hsl(24, 82%, 58%)'}
              />
            </g>
          );
        })}

        {/* Center lubber line */}
        <line
          x1={width / 2}
          y1={0}
          x2={width / 2}
          y2={height}
          stroke="hsl(24, 82%, 58%)"
          strokeWidth={1.5}
          strokeOpacity={0.85}
        />
      </svg>

      <div className="compass-center-readout">
        {centerYaw.toFixed(1)}° {compassLabel(centerYaw)}
      </div>
    </div>
  );
};
