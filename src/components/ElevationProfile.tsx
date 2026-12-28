import React, { useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Footprints,
  Mountain,
  TrendingUp,
} from 'lucide-react';
import type { ElevationSample, HikeRoute } from '../types';
import { formatDistance } from '../engine/geo';

interface ElevationProfileProps {
  hikeRoute: HikeRoute;
  activeViewpointId: string;
  onHoverSample: (sample: ElevationSample | null) => void;
  onSelectViewpoint: (id: string, openViewer?: boolean) => void;
}

export const ElevationProfile: React.FC<ElevationProfileProps> = ({
  hikeRoute,
  activeViewpointId,
  onHoverSample,
  onSelectViewpoint,
}) => {
  const { stats } = hikeRoute;
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  // Expanded by default on desktop; collapsible on phone portrait so the 3D map has maximum room
  const [chartExpanded, setChartExpanded] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 768 : true
  );

  const width = 560;
  const height = 78;
  const padX = 12;
  const padTop = 12;
  const padBot = 10;

  const samples = stats.profile;
  const maxDist = Math.max(stats.totalDistanceM, 1);
  const altSpan = Math.max(stats.maxAltM - stats.minAltM, 80);
  const minPlotAlt = stats.minAltM - altSpan * 0.1;
  const maxPlotAlt = stats.maxAltM + altSpan * 0.12;

  const toX = (distM: number) => padX + (distM / maxDist) * (width - padX * 2);
  const toY = (altM: number) =>
    padTop + (1 - (altM - minPlotAlt) / Math.max(maxPlotAlt - minPlotAlt, 1)) * (height - padTop - padBot);

  let linePath = '';
  let areaPath = '';
  if (samples.length >= 2) {
    const pts = samples.map((s) => `${toX(s.distM).toFixed(1)},${toY(s.altM).toFixed(1)}`);
    linePath = `M ${pts.join(' L ')}`;
    areaPath = `${linePath} L ${toX(samples[samples.length - 1].distM).toFixed(1)},${height - padBot} L ${toX(samples[0].distM).toFixed(1)},${height - padBot} Z`;
  }

  const hovered = hoverIdx !== null ? samples[hoverIdx] : null;

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (samples.length < 2) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const targetDist = frac * maxDist;
    let best = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < samples.length; i++) {
      const diff = Math.abs(samples[i].distM - targetDist);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = i;
      }
    }
    setHoverIdx(best);
    onHoverSample(samples[best]);
  };

  const handlePointerLeave = () => {
    setHoverIdx(null);
    onHoverSample(null);
  };

  return (
    <section className="elevation-bar" aria-label="Hike route stats and elevation profile">
      <div className="hike-stats-header">
        <div className="hike-stats-grid">
          <div className="stat-pill">
            <Footprints size={14} className="stat-icon terracotta" />
            <div>
              <div className="stat-val">{formatDistance(stats.totalDistanceM)}</div>
              <div className="stat-lbl">Distance</div>
            </div>
          </div>

          <div className="stat-pill">
            <TrendingUp size={14} className="stat-icon sage" />
            <div>
              <div className="stat-val">{stats.totalVerticalM.toLocaleString()} m</div>
              <div className="stat-lbl">Vertical</div>
            </div>
          </div>

          <div className="stat-pill">
            <ArrowUpRight size={14} className="stat-icon sage" />
            <div>
              <div className="stat-val">+{stats.ascentM.toLocaleString()} m</div>
              <div className="stat-lbl">Ascent</div>
            </div>
          </div>

          <div className="stat-pill">
            <ArrowDownRight size={14} className="stat-icon muted" />
            <div>
              <div className="stat-val">−{stats.descentM.toLocaleString()} m</div>
              <div className="stat-lbl">Descent</div>
            </div>
          </div>

          <div className="stat-pill stat-hide-xs">
            <Mountain size={14} className="stat-icon ochre" />
            <div>
              <div className="stat-val">{stats.maxAltM.toLocaleString()} m</div>
              <div className="stat-lbl">High</div>
            </div>
          </div>
        </div>

        <button
          type="button"
          id="btn-toggle-profile"
          className="profile-collapse-btn"
          onClick={() => setChartExpanded((v) => !v)}
          aria-expanded={chartExpanded}
          title={chartExpanded ? 'Collapse elevation chart' : 'Show elevation chart'}
        >
          <span className="route-match-text">
            {hovered
              ? `${formatDistance(hovered.distM)} · ${Math.round(hovered.altM)} m`
              : `${stats.matchedTrailLegs}/${Math.max(stats.totalLegs, 1)} trails`}
          </span>
          {chartExpanded ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
        </button>
      </div>

      {chartExpanded && samples.length >= 2 && (
        <svg
          className="elevation-svg"
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          onPointerMove={handlePointerMove}
          onPointerLeave={handlePointerLeave}
        >
          <defs>
            <linearGradient id="elevFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="hsl(166, 52%, 52%)" stopOpacity="0.34" />
              <stop offset="100%" stopColor="hsl(166, 52%, 52%)" stopOpacity="0.02" />
            </linearGradient>
          </defs>

          <line x1={padX} y1={padTop} x2={width - padX} y2={padTop} stroke="hsla(38,20%,85%,0.08)" />
          <line
            x1={padX}
            y1={(padTop + height - padBot) / 2}
            x2={width - padX}
            y2={(padTop + height - padBot) / 2}
            stroke="hsla(38,20%,85%,0.06)"
          />
          <line x1={padX} y1={height - padBot} x2={width - padX} y2={height - padBot} stroke="hsla(38,20%,85%,0.1)" />

          <path d={areaPath} fill="url(#elevFill)" />
          <path d={linePath} fill="none" stroke="hsl(166, 62%, 58%)" strokeWidth={2} />

          {hovered && (
            <g>
              <line
                x1={toX(hovered.distM)}
                y1={padTop}
                x2={toX(hovered.distM)}
                y2={height - padBot}
                stroke="hsla(38, 25%, 94%, 0.45)"
                strokeDasharray="3 3"
              />
              <circle
                cx={toX(hovered.distM)}
                cy={toY(hovered.altM)}
                r={4.2}
                fill="#5ce8c6"
                stroke="#0f141b"
                strokeWidth={1.5}
              />
            </g>
          )}

          {stats.stopMarkers.map((stop) => {
            const x = toX(stop.distM);
            const y = toY(stop.altM);
            const active = stop.viewpointId === activeViewpointId;
            return (
              <g
                key={stop.viewpointId}
                style={{ cursor: 'pointer' }}
                onClick={() => onSelectViewpoint(stop.viewpointId, true)}
              >
                <title>{`#${stop.stopNumber} ${stop.name} · ${formatDistance(stop.distM)} · ${Math.round(stop.altM)} m`}</title>
                <line
                  x1={x}
                  y1={y}
                  x2={x}
                  y2={height - padBot}
                  stroke={active ? 'hsla(24, 82%, 58%, 0.7)' : 'hsla(38, 20%, 88%, 0.24)'}
                  strokeWidth={1}
                />
                <circle
                  cx={x}
                  cy={y}
                  r={active ? 6.5 : 5}
                  fill={active ? 'hsl(24, 86%, 58%)' : 'hsl(220, 14%, 15%)'}
                  stroke={active ? '#fff' : 'hsl(24, 82%, 58%)'}
                  strokeWidth={1.6}
                />
                <text
                  x={x}
                  y={y + 3}
                  textAnchor="middle"
                  fill="#fff"
                  fontSize="7.5"
                  fontWeight="700"
                  fontFamily="JetBrains Mono, monospace"
                >
                  {stop.stopNumber}
                </text>
              </g>
            );
          })}
        </svg>
      )}
    </section>
  );
};
