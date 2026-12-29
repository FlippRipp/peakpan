import React, { useRef, useState } from 'react';
import {
  Compass,
  Crosshair,
  Download,
  Film,
  MapPin,
  Move,
  Sliders,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { Peak, SkylineMatchResult, VideoCalibration, Viewpoint } from '../types';
import type { LocalMediaIndex, LocalMediaItem } from '../engine/localMedia';
import type { SavedHikeSummary } from '../engine/savedHikes';
import type { InteractionMode } from './VideoPanViewport';
import { LocalCameraPicker } from './LocalCameraPicker';
import { SavedHikesCard } from './SavedHikesCard';

export type DrawerTab = 'viewpoints' | 'import' | 'calibrate';

interface ControlDrawerProps {
  open: boolean;
  activeTab: DrawerTab;
  viewpoints: Viewpoint[];
  stopNumberById: Map<string, number>;
  activeViewpoint: Viewpoint;
  peaks: Peak[];
  interactionMode: InteractionMode;
  landmarkTargetId: string;
  demSource: 'terrarium' | 'synthetic-gc' | 'loading';
  trackingProgress: number | null;
  lastSkylineResult: SkylineMatchResult | null;
  statusMessage: string | null;
  localMedia: LocalMediaIndex | null;
  loadingLocalMedia: boolean;
  importing: boolean;
  savedHikes: SavedHikeSummary[];
  activeSavedHikeId: string | null;
  onLoadSavedHike: (id: string) => void;
  onDeleteSavedHike: (id: string) => void;
  onClose: () => void;
  onTabChange: (tab: DrawerTab) => void;
  onSelectViewpoint: (id: string) => void;
  onDeleteViewpoint: (id: string) => void;
  onRefreshLocalMedia: () => void;
  onImportLocalItems: (items: LocalMediaItem[]) => void;
  onImportFiles: (files: FileList | File[]) => void;
  onUpdateViewpoint: (id: string, patch: Partial<Viewpoint>) => void;
  onUpdateCalibration: (id: string, patch: Partial<VideoCalibration>) => void;
  onRunMotionTrack: () => void;
  onRunAutoSkyline: () => void;
  onSetInteractionMode: (mode: InteractionMode) => void;
  onSetLandmarkTargetId: (id: string) => void;
  onExportProject: () => void;
  onImportProjectJson: (file: File) => void;
}

const PIXEL_LENS_PRESETS = [
  { label: '0.5× Ultra', fov: 96 },
  { label: '1× Wide', fov: 67 },
  { label: '2× Tele', fov: 36 },
];

function formatCaptureClock(recordedAt?: string): string | null {
  if (!recordedAt) return null;
  const d = new Date(recordedAt);
  if (Number.isNaN(d.getTime())) return null;
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

export const ControlDrawer: React.FC<ControlDrawerProps> = ({
  open,
  activeTab,
  viewpoints,
  stopNumberById,
  activeViewpoint,
  peaks,
  interactionMode,
  landmarkTargetId,
  demSource,
  trackingProgress,
  lastSkylineResult,
  statusMessage,
  localMedia,
  loadingLocalMedia,
  importing,
  savedHikes,
  activeSavedHikeId,
  onLoadSavedHike,
  onDeleteSavedHike,
  onClose,
  onTabChange,
  onSelectViewpoint,
  onDeleteViewpoint,
  onRefreshLocalMedia,
  onImportLocalItems,
  onImportFiles,
  onUpdateViewpoint,
  onUpdateCalibration,
  onRunMotionTrack,
  onRunAutoSkyline,
  onSetInteractionMode,
  onSetLandmarkTargetId,
  onExportProject,
  onImportProjectJson,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const rawFileInputRef = useRef<HTMLInputElement | null>(null);
  const jsonInputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);

  if (!open) return null;

  const cal = activeViewpoint.calibration;
  const landmarkOptions = [
    ...viewpoints
      .filter((v) => v.id !== activeViewpoint.id)
      .map((v) => ({ id: `vp:${v.id}`, label: `Video: ${v.name} (${Math.round(v.location.alt)} m)` })),
    ...peaks.slice(0, 20).map((p) => ({ id: `pk:${p.id}`, label: `Peak: ${p.name} (${Math.round(p.location.alt)} m)` })),
  ];

  return (
    <aside className="side-drawer" aria-label="PeakPan controls">
      <div className="drawer-header">
        <strong style={{ fontSize: '0.9rem', letterSpacing: '-0.01em' }}>Field Studio</strong>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close panel">
          <X size={16} />
        </button>
      </div>

      <div className="drawer-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'viewpoints'}
          className={`drawer-tab ${activeTab === 'viewpoints' ? 'active' : ''}`}
          onClick={() => onTabChange('viewpoints')}
        >
          <MapPin size={14} />
          Peaks ({viewpoints.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'import'}
          className={`drawer-tab ${activeTab === 'import' ? 'active' : ''}`}
          onClick={() => onTabChange('import')}
        >
          <Upload size={14} />
          Pixel Videos
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'calibrate'}
          className={`drawer-tab ${activeTab === 'calibrate' ? 'active' : ''}`}
          onClick={() => onTabChange('calibrate')}
        >
          <Sliders size={14} />
          Align
        </button>
      </div>

      <div className="drawer-body">
        {statusMessage && <div className="status-note">{statusMessage}</div>}

        {activeTab === 'viewpoints' && (
          <>
            <div className="section-card">
              <h2 className="section-title">
                <span>Video Pan Viewpoints</span>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: '0.68rem', color: 'var(--accent-sage)' }}>
                  {demSource === 'terrarium'
                    ? 'Terrarium DEM'
                    : demSource === 'loading'
                      ? 'Loading DEM…'
                      : 'GC Topo DEM'}
                </span>
              </h2>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {[...viewpoints]
                  .sort((a, b) => (stopNumberById.get(a.id) ?? 9999) - (stopNumberById.get(b.id) ?? 9999))
                  .map((vp) => {
                    const isActive = vp.id === activeViewpoint.id;
                    const stopNum = stopNumberById.get(vp.id);
                    const clock = formatCaptureClock(vp.recordedAt);
                    const isUnplaced = vp.gpsSource === 'unplaced';
                    const isInferred = vp.gpsSource === 'inferred';
                    return (
                      <div
                        key={vp.id}
                        className={`vp-item ${isActive ? 'active' : ''}`}
                        onClick={() => onSelectViewpoint(vp.id)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') onSelectViewpoint(vp.id);
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <span className={`vp-stop-num ${isUnplaced ? 'unplaced' : ''}`}>
                            {stopNum ?? '?'}
                          </span>
                          <div style={{ minWidth: 0 }}>
                            <div className="vp-item-title">{vp.name}</div>
                            <div className="vp-item-sub">
                              {clock ? `${clock} · ` : ''}
                              {isUnplaced
                                ? 'No GPS'
                                : `${isInferred ? 'GPS inferred · ' : ''}${vp.location.lat.toFixed(4)}°, ${vp.location.lon.toFixed(4)}° · ${Math.round(vp.location.alt)} m`}
                            </div>
                          </div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          <span className={`vp-pill ${vp.source !== 'demo' ? 'video' : ''}`}>
                            {vp.source === 'video' ? 'MP4' : vp.source === 'photo' ? 'Photo' : 'Demo'}
                          </span>
                          {viewpoints.length > 1 && (
                            <button
                              type="button"
                              className="icon-btn"
                              title="Remove viewpoint"
                              onClick={(e) => {
                                e.stopPropagation();
                                onDeleteViewpoint(vp.id);
                              }}
                            >
                              <Trash2 size={13} />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
              </div>
            </div>

            <div className="section-card">
              <h2 className="section-title">Active Location Metadata</h2>
              <div className="field-row">
                <label className="field-label" htmlFor="vp-name-input">
                  Viewpoint Name
                </label>
                <input
                  id="vp-name-input"
                  className="text-input"
                  value={activeViewpoint.name}
                  onChange={(e) => onUpdateViewpoint(activeViewpoint.id, { name: e.target.value })}
                />
              </div>
              <div className="field-grid-3">
                <div className="field-row">
                  <label className="field-label" htmlFor="vp-lat-input">Lat</label>
                  <input
                    id="vp-lat-input"
                    type="number"
                    step="0.0001"
                    className="text-input"
                    value={Number(activeViewpoint.location.lat.toFixed(5))}
                    onChange={(e) => {
                      const val = Number.parseFloat(e.target.value);
                      if (Number.isFinite(val)) {
                        onUpdateViewpoint(activeViewpoint.id, {
                          location: { ...activeViewpoint.location, lat: val },
                          gpsSource: 'manual',
                        });
                      }
                    }}
                  />
                </div>
                <div className="field-row">
                  <label className="field-label" htmlFor="vp-lon-input">Lon</label>
                  <input
                    id="vp-lon-input"
                    type="number"
                    step="0.0001"
                    className="text-input"
                    value={Number(activeViewpoint.location.lon.toFixed(5))}
                    onChange={(e) => {
                      const val = Number.parseFloat(e.target.value);
                      if (Number.isFinite(val)) {
                        onUpdateViewpoint(activeViewpoint.id, {
                          location: { ...activeViewpoint.location, lon: val },
                          gpsSource: 'manual',
                        });
                      }
                    }}
                  />
                </div>
                <div className="field-row">
                  <label className="field-label" htmlFor="vp-alt-input">Alt (m)</label>
                  <input
                    id="vp-alt-input"
                    type="number"
                    step="1"
                    className="text-input"
                    value={Math.round(activeViewpoint.location.alt)}
                    onChange={(e) => {
                      const val = Number.parseFloat(e.target.value);
                      if (Number.isFinite(val)) {
                        onUpdateViewpoint(activeViewpoint.id, {
                          location: { ...activeViewpoint.location, alt: val },
                        });
                      }
                    }}
                  />
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="action-btn" onClick={onExportProject}>
                  <Download size={14} /> Export JSON
                </button>
                <button
                  type="button"
                  className="action-btn"
                  onClick={() => jsonInputRef.current?.click()}
                >
                  <Upload size={14} /> Load JSON
                </button>
                <input
                  ref={jsonInputRef}
                  type="file"
                  accept="application/json"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) onImportProjectJson(f);
                    e.target.value = '';
                  }}
                />
              </div>
            </div>
          </>
        )}

        {activeTab === 'import' && (
          <>
            <SavedHikesCard
              hikes={savedHikes}
              activeSavedId={activeSavedHikeId}
              compact
              onLoadHike={onLoadSavedHike}
              onDeleteHike={onDeleteSavedHike}
            />

            <LocalCameraPicker
              localMedia={localMedia}
              loadingIndex={loadingLocalMedia}
              importing={importing}
              compact
              onRefresh={onRefreshLocalMedia}
              onImportLocalItems={onImportLocalItems}
            />

            <div className="section-card">
              <h2 className="section-title">Import Hike Photos &amp; Pixel Videos</h2>
              <div
                className={`dropzone ${dragging ? 'dragging' : ''}`}
                onClick={() => fileInputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  if (e.dataTransfer.files.length > 0) {
                    onImportFiles(e.dataTransfer.files);
                  }
                }}
              >
                <Film size={26} style={{ color: 'var(--accent-terracotta)' }} />
                <div className="dropzone-title">Drop Pixel .mp4 videos &amp; .jpg photos</div>
                <div className="dropzone-hint">
                  100% local in your browser. PeakPan reads GPS, timestamps, compass heading, and focal length from EXIF &amp; MP4 headers, guesses the walking trail on OpenStreetMap, and calculates distance + vertical gain/loss.
                </div>
              </div>
              <button
                type="button"
                className="raw-browse-link"
                disabled={importing}
                onClick={() => rawFileInputRef.current?.click()}
              >
                Or browse raw files (avoids Android gallery GPS stripping)
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="video/mp4,video/quicktime,video/*,image/jpeg,image/webp,image/*"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  if (e.target.files && e.target.files.length > 0) {
                    onImportFiles(e.target.files);
                  }
                  e.target.value = '';
                }}
              />
              <input
                ref={rawFileInputRef}
                type="file"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  if (e.target.files && e.target.files.length > 0) {
                    onImportFiles(e.target.files);
                  }
                  e.target.value = '';
                }}
              />
            </div>

            <div className="section-card">
              <h2 className="section-title">Hike Route & Pan Workflow</h2>
              <div className="status-note">
                <strong>1. Drop a hike's photos & videos:</strong> Captures sort chronologically using EXIF/MP4 timestamps and snap onto OpenStreetMap walking trails to infer the route you walked.
                <br />
                <strong>2. Explore in 3D Topo + Satellite:</strong> Inspect total distance walked, vertical distance traversed, and click any stop along the route.
                <br />
                <strong>3. Align & jump between stops:</strong> Auto-align the DEM mountain skyline or drag the green ridge contour so pins lock onto every other stop and summit.
              </div>
            </div>
          </>
        )}

        {activeTab === 'calibrate' && (
          <>
            <div className="section-card">
              <h2 className="section-title">Automatic DEM & Optical Alignment</h2>
              <button
                type="button"
                className="action-btn sage"
                onClick={onRunAutoSkyline}
              >
                <Sparkles size={15} />
                Auto-Align to DEM Skyline
              </button>

              {activeViewpoint.source === 'video' && (
                <button
                  type="button"
                  className="action-btn"
                  disabled={trackingProgress !== null}
                  onClick={onRunMotionTrack}
                >
                  <Compass size={15} />
                  {trackingProgress !== null
                    ? `Tracking Pan Motion (${Math.round(trackingProgress * 100)}%)`
                    : activeViewpoint.motionTracked
                      ? 'Re-Track Optical Pan Curve'
                      : 'Track Optical Pan Curve'}
                </button>
              )}

              {trackingProgress !== null && (
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${trackingProgress * 100}%` }} />
                </div>
              )}

              {lastSkylineResult && (
                <div className="status-note">
                  Matched <strong>{lastSkylineResult.startYawDeg.toFixed(1)}°</strong> start heading ·
                  pitch <strong>{lastSkylineResult.basePitchDeg.toFixed(1)}°</strong> ·
                  confidence <strong>{Math.round(lastSkylineResult.confidence * 100)}%</strong>{' '}
                  (err {lastSkylineResult.meanErrorDeg.toFixed(2)}°)
                </div>
              )}
            </div>

            <div className="section-card">
              <h2 className="section-title">Interactive Visual Calibration</h2>
              <button
                type="button"
                className={`action-btn ${interactionMode === 'align' ? 'primary' : ''}`}
                onClick={() => onSetInteractionMode(interactionMode === 'align' ? 'view' : 'align')}
              >
                <Move size={15} />
                {interactionMode === 'align'
                  ? 'Finish Aligning (Lock View)'
                  : activeViewpoint.source === 'photo'
                    ? 'Drag DEM Ridges on Photo'
                    : 'Drag DEM Ridges on Video'}
              </button>

              <div className="field-row" style={{ marginTop: 4 }}>
                <label className="field-label" htmlFor="landmark-select">
                  Or click a known peak to lock direction:
                </label>
                <select
                  id="landmark-select"
                  className="select-input"
                  value={landmarkTargetId}
                  onChange={(e) => onSetLandmarkTargetId(e.target.value)}
                >
                  {landmarkOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="button"
                className={`action-btn ${interactionMode === 'landmark' ? 'primary' : ''}`}
                disabled={landmarkOptions.length === 0}
                onClick={() =>
                  onSetInteractionMode(interactionMode === 'landmark' ? 'view' : 'landmark')
                }
              >
                <Crosshair size={15} />
                {interactionMode === 'landmark' ? 'Cancel Landmark Pick' : 'Click Peak to Lock Direction'}
              </button>
            </div>

            <div className="section-card">
              <h2 className="section-title">
                {activeViewpoint.source === 'photo' ? 'Photo Orientation & Lens' : 'Video Orientation & Pan Sync'}
              </h2>

              <div className="field-row">
                <div className="field-label">
                  <span>
                    {activeViewpoint.source === 'photo'
                      ? 'Photo Heading (North = 0°)'
                      : 'Start Heading at 0:00 (North = 0°)'}
                  </span>
                  <span className="field-value">{cal.startYawDeg.toFixed(1)}°</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={360}
                  step={0.5}
                  className="range-input"
                  value={cal.startYawDeg}
                  onChange={(e) =>
                    onUpdateCalibration(activeViewpoint.id, {
                      startYawDeg: Number.parseFloat(e.target.value),
                      calibratedBy: 'manual',
                    })
                  }
                />
              </div>

              <div className="field-row">
                <div className="field-label">
                  <span>Pitch (Horizon Tilt)</span>
                  <span className="field-value">{cal.basePitchDeg.toFixed(1)}°</span>
                </div>
                <input
                  type="range"
                  min={-25}
                  max={25}
                  step={0.2}
                  className="range-input"
                  value={cal.basePitchDeg}
                  onChange={(e) =>
                    onUpdateCalibration(activeViewpoint.id, {
                      basePitchDeg: Number.parseFloat(e.target.value),
                      calibratedBy: 'manual',
                    })
                  }
                />
              </div>

              <div className="field-row">
                <div className="field-label">
                  <span>Horizon Roll</span>
                  <span className="field-value">{cal.rollDeg.toFixed(1)}°</span>
                </div>
                <input
                  type="range"
                  min={-12}
                  max={12}
                  step={0.2}
                  className="range-input"
                  value={cal.rollDeg}
                  onChange={(e) =>
                    onUpdateCalibration(activeViewpoint.id, {
                      rollDeg: Number.parseFloat(e.target.value),
                      calibratedBy: 'manual',
                    })
                  }
                />
              </div>

              <div className="field-row">
                <div className="field-label">
                  <span>Horizontal FOV (Pixel Lens)</span>
                  <span className="field-value">{cal.hfovDeg.toFixed(0)}°</span>
                </div>
                <div className="preset-row">
                  {PIXEL_LENS_PRESETS.map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      className={`preset-btn ${Math.abs(cal.hfovDeg - p.fov) < 3 ? 'active' : ''}`}
                      onClick={() =>
                        onUpdateCalibration(activeViewpoint.id, {
                          hfovDeg: p.fov,
                          calibratedBy: 'manual',
                        })
                      }
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <input
                  type="range"
                  min={28}
                  max={110}
                  step={1}
                  className="range-input"
                  value={cal.hfovDeg}
                  onChange={(e) =>
                    onUpdateCalibration(activeViewpoint.id, {
                      hfovDeg: Number.parseFloat(e.target.value),
                      calibratedBy: 'manual',
                    })
                  }
                />
              </div>

              {activeViewpoint.source !== 'photo' &&
                (cal.keyframes.length < 2 ? (
                  <div className="field-row">
                    <div className="field-label">
                      <span>Manual Pan Sweep (+ CW / − CCW)</span>
                      <span className="field-value">{cal.linearSweepDeg.toFixed(0)}°</span>
                    </div>
                    <input
                      type="range"
                      min={-360}
                      max={360}
                      step={2}
                      className="range-input"
                      value={cal.linearSweepDeg}
                      onChange={(e) =>
                        onUpdateCalibration(activeViewpoint.id, {
                          linearSweepDeg: Number.parseFloat(e.target.value),
                          calibratedBy: 'manual',
                        })
                      }
                    />
                  </div>
                ) : (
                  <div className="field-row">
                    <div className="field-label">
                      <span>Optical Pan Scale</span>
                      <span className="field-value">{cal.panRateScale.toFixed(2)}×</span>
                    </div>
                    <input
                      type="range"
                      min={0.5}
                      max={1.8}
                      step={0.02}
                      className="range-input"
                      value={cal.panRateScale}
                      onChange={(e) =>
                        onUpdateCalibration(activeViewpoint.id, {
                          panRateScale: Number.parseFloat(e.target.value),
                          calibratedBy: 'manual',
                        })
                      }
                    />
                  </div>
                ))}
            </div>
          </>
        )}
      </div>
    </aside>
  );
};
