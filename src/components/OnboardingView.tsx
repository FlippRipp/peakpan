import React, { useRef, useState } from 'react';
import { Compass, FolderOpen, Map as MapIcon, Mountain, Route, Upload } from 'lucide-react';
import type { LocalMediaIndex, LocalMediaItem } from '../engine/localMedia';
import type { SavedHikeSummary } from '../engine/savedHikes';
import { LocalCameraPicker } from './LocalCameraPicker';
import { SavedHikesCard } from './SavedHikesCard';

export interface ImportProgress {
  fraction: number; // 0..1
  label: string;
  detail: string;
}

interface OnboardingViewProps {
  importing: boolean;
  importProgress: ImportProgress | null;
  statusMessage: string | null;
  localMedia: LocalMediaIndex | null;
  loadingLocalMedia: boolean;
  savedHikes: SavedHikeSummary[];
  onLoadSavedHike: (id: string) => void;
  onDeleteSavedHike: (id: string) => void;
  onRefreshLocalMedia: () => void;
  onImportLocalItems: (items: LocalMediaItem[]) => void;
  onImportFiles: (files: FileList | File[]) => void;
  onLoadDemo: () => void;
  onImportProjectJson: (file: File) => void;
}

export const OnboardingView: React.FC<OnboardingViewProps> = ({
  importing,
  importProgress,
  statusMessage,
  localMedia,
  loadingLocalMedia,
  savedHikes,
  onLoadSavedHike,
  onDeleteSavedHike,
  onRefreshLocalMedia,
  onImportLocalItems,
  onImportFiles,
  onLoadDemo,
  onImportProjectJson,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const rawFileInputRef = useRef<HTMLInputElement | null>(null);
  const jsonInputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);

  return (
    <div className="onboarding-screen">
      {/* Subtle topographic contour lines background */}
      <svg
        className="onboarding-topo-bg"
        viewBox="0 0 1200 800"
        preserveAspectRatio="xMidYMid slice"
        aria-hidden="true"
      >
        <g fill="none" stroke="hsla(38, 22%, 88%, 0.045)" strokeWidth="1.2">
          <path d="M-80 680 Q 180 510, 420 560 T 920 430 T 1300 520" />
          <path d="M-80 610 Q 210 430, 460 490 T 940 350 T 1300 450" />
          <path d="M-80 540 Q 240 350, 500 420 T 960 270 T 1300 380" />
          <path d="M-80 470 Q 270 280, 540 350 T 980 200 T 1300 310" />
          <path d="M-80 400 Q 300 220, 580 290 T 1010 140 T 1300 240" />
          <path d="M-80 740 Q 200 590, 450 630 T 950 510 T 1300 590" />
        </g>
      </svg>

      <div className="onboarding-card">
        <div className="onboarding-brand">
          <div className="onboarding-logo" aria-hidden="true">
            <Mountain size={24} />
          </div>
          <div>
            <h1 className="onboarding-title">PeakPan</h1>
            <p className="onboarding-tagline">3D Hike Route &amp; Peak-Pin Explorer</p>
          </div>
        </div>

        <p className="onboarding-desc">
          Load geotagged photos and Pixel pan videos from your hike. PeakPan reconstructs the
          trail you walked on a 3D map, calculates distance &amp; vertical climb, and pins every
          stop and summit inside your shots.
        </p>

        {importProgress && (
          <div className="import-progress-overlay" role="status" aria-live="polite">
            <div className="import-progress-card modal">
              <div className="import-progress-top">
                <strong className="import-progress-label">{importProgress.label}</strong>
                <span className="import-progress-pct">
                  {Math.round(Math.max(0, Math.min(1, importProgress.fraction)) * 100)}%
                </span>
              </div>
              <div className="import-progress-track">
                <div
                  className="import-progress-fill"
                  style={{
                    width: `${Math.round(Math.max(0.02, Math.min(1, importProgress.fraction)) * 100)}%`,
                  }}
                />
              </div>
              <div className="import-progress-detail">{importProgress.detail}</div>
            </div>
          </div>
        )}

        {/* Saved Hikes for instant 1-tap reload */}
        <SavedHikesCard
          hikes={savedHikes}
          onLoadHike={onLoadSavedHike}
          onDeleteHike={onDeleteSavedHike}
        />

        {/* Direct Phone Camera loader when running locally in Termux (bypasses Android Photo Picker GPS stripping!) */}
        <LocalCameraPicker
          localMedia={localMedia}
          loadingIndex={loadingLocalMedia}
          importing={importing}
          onRefresh={onRefreshLocalMedia}
          onImportLocalItems={onImportLocalItems}
        />

        <div
          id="onboarding-dropzone"
          className={`onboarding-dropzone ${dragging ? 'dragging' : ''}`}
          role="button"
          tabIndex={0}
          onClick={() => !importing && fileInputRef.current?.click()}
          onKeyDown={(e) => {
            if ((e.key === 'Enter' || e.key === ' ') && !importing) {
              fileInputRef.current?.click();
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            if (!importing && e.dataTransfer.files.length > 0) {
              onImportFiles(e.dataTransfer.files);
            }
          }}
        >
          <div className="onboarding-upload-icon">
            <Upload size={26} />
          </div>
          <div className="onboarding-drop-title">
            {importing ? 'Processing photos & videos…' : 'Upload Hike Photos & Pixel Videos'}
          </div>
          <div className="onboarding-drop-sub">
            Tap to pick multiple <code>.jpg</code> / <code>.webp</code> photos &amp;{' '}
            <code>.mp4</code> / <code>.mov</code> pan videos · Stays 100% local on your device
          </div>
        </div>

        <button
          type="button"
          className="raw-browse-link"
          disabled={importing}
          onClick={() => rawFileInputRef.current?.click()}
        >
          <FolderOpen size={13} />
          <span>Or browse raw files (avoids Android gallery GPS stripping)</span>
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

        {/* Unfiltered input encourages Android Chrome to open Files (ACTION_OPEN_DOCUMENT) instead of Photo Picker */}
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

        {statusMessage && (
          <div className="onboarding-status" role="status">
            {statusMessage}
          </div>
        )}

        <div className="onboarding-steps">
          <div className="onboarding-step">
            <Compass size={16} className="step-ic" />
            <div>
              <strong>Reads GPS &amp; Time</strong>
              <span>Extracts coordinates, altitude, compass &amp; lens FOV from EXIF &amp; MP4</span>
            </div>
          </div>
          <div className="onboarding-step">
            <Route size={16} className="step-ic" />
            <div>
              <strong>Guesses Your Trail</strong>
              <span>Snaps stops to OpenStreetMap trails &amp; totals distance + vertical climb</span>
            </div>
          </div>
          <div className="onboarding-step">
            <MapIcon size={16} className="step-ic" />
            <div>
              <strong>3D Map &amp; Peak Pins</strong>
              <span>Explore in 3D Topo/Satellite &amp; jump between photos and video pans</span>
            </div>
          </div>
        </div>

        <div className="onboarding-secondary-row">
          <button
            type="button"
            id="btn-load-demo"
            className="onboarding-secondary-btn"
            onClick={onLoadDemo}
          >
            <Mountain size={15} />
            <span>Explore Gran Canaria Demo</span>
          </button>

          <button
            type="button"
            id="btn-load-json"
            className="onboarding-secondary-btn"
            onClick={() => jsonInputRef.current?.click()}
          >
            <FolderOpen size={15} />
            <span>Open Saved Hike</span>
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
    </div>
  );
};
