import React, { useState } from 'react';
import {
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  RefreshCw,
  Smartphone,
  Video,
} from 'lucide-react';
import type { LocalMediaDateGroup, LocalMediaIndex, LocalMediaItem } from '../engine/localMedia';

interface LocalCameraPickerProps {
  localMedia: LocalMediaIndex | null;
  loadingIndex: boolean;
  importing: boolean;
  compact?: boolean;
  onRefresh: () => void;
  onImportLocalItems: (items: LocalMediaItem[]) => void;
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export const LocalCameraPicker: React.FC<LocalCameraPickerProps> = ({
  localMedia,
  loadingIndex,
  importing,
  compact = false,
  onRefresh,
  onImportLocalItems,
}) => {
  const [expandedDate, setExpandedDate] = useState<string | null>(null);
  const [selectedNames, setSelectedNames] = useState<Set<string>>(() => new Set());
  const [showAllDates, setShowAllDates] = useState(false);

  if (!localMedia || (!localMedia.available && !localMedia.needsTermuxSetup)) {
    return null;
  }

  const toggleDateExpand = (group: LocalMediaDateGroup) => {
    if (expandedDate === group.date) {
      setExpandedDate(null);
      return;
    }
    setExpandedDate(group.date);
    setSelectedNames(new Set(group.files.map((f) => f.name)));
  };

  const toggleFile = (name: string) => {
    setSelectedNames((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const visibleGroups = showAllDates
    ? localMedia.groups
    : localMedia.groups.slice(0, compact ? 4 : 6);

  return (
    <div className={`local-camera-card ${compact ? 'compact' : ''}`} id="local-camera-picker">
      <div className="local-camera-header">
        <div className="local-camera-title-row">
          <Smartphone size={16} className="local-camera-ic" />
          <div>
            <div className="local-camera-title">Phone Camera · Raw GPS &amp; Compass</div>
            <div className="local-camera-sub">
              {localMedia.available
                ? `Direct from ${localMedia.dir?.split('/').slice(-2).join('/') || 'DCIM/Camera'} (no Android GPS stripping)`
                : 'Bypass Android photo picker GPS stripping in Termux'}
            </div>
          </div>
        </div>
        <button
          type="button"
          className="local-refresh-btn"
          onClick={onRefresh}
          disabled={loadingIndex || importing}
          title="Refresh camera folder"
          aria-label="Refresh camera folder"
        >
          <RefreshCw size={14} className={loadingIndex ? 'spin' : ''} />
        </button>
      </div>

      {localMedia.needsTermuxSetup ? (
        <div className="local-camera-setup-note">
          Run <code>termux-setup-storage</code> once in Termux and accept storage permission, then
          tap refresh so PeakPan can read <code>DCIM/Camera</code> directly with intact GPS &amp;
          compass data.
        </div>
      ) : localMedia.groups.length === 0 ? (
        <div className="local-camera-setup-note">
          <FolderOpen size={14} style={{ verticalAlign: '-2px', marginRight: 6 }} />
          No photos or videos found in <code>{localMedia.dir}</code> yet.
        </div>
      ) : (
        <div className="local-date-list">
          {visibleGroups.map((group) => {
            const isExpanded = expandedDate === group.date;
            const selectedInGroup = isExpanded
              ? group.files.filter((f) => selectedNames.has(f.name))
              : [];

            return (
              <div key={group.date} className={`local-date-group ${isExpanded ? 'expanded' : ''}`}>
                <div className="local-date-row">
                  <button
                    type="button"
                    className="local-date-expand-btn"
                    onClick={() => toggleDateExpand(group)}
                    aria-expanded={isExpanded}
                  >
                    {isExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                    <span className="local-date-label">{group.date}</span>
                    <span className="local-date-meta">
                      {group.photos > 0 ? `${group.photos} photo${group.photos === 1 ? '' : 's'}` : ''}
                      {group.photos > 0 && group.videos > 0 ? ' · ' : ''}
                      {group.videos > 0 ? `${group.videos} video${group.videos === 1 ? '' : 's'}` : ''}
                    </span>
                  </button>

                  <button
                    type="button"
                    className="local-load-day-btn"
                    disabled={importing}
                    onClick={() => onImportLocalItems(group.files)}
                  >
                    {importing ? 'Loading…' : `Load (${group.count})`}
                  </button>
                </div>

                {isExpanded && (
                  <div className="local-file-drawer">
                    <div className="local-file-filters">
                      <button
                        type="button"
                        className="local-filter-chip"
                        onClick={() => setSelectedNames(new Set(group.files.map((f) => f.name)))}
                      >
                        All
                      </button>
                      {group.photos > 0 && (
                        <button
                          type="button"
                          className="local-filter-chip"
                          onClick={() =>
                            setSelectedNames(
                              new Set(group.files.filter((f) => f.kind === 'photo').map((f) => f.name))
                            )
                          }
                        >
                          Photos ({group.photos})
                        </button>
                      )}
                      {group.videos > 0 && (
                        <button
                          type="button"
                          className="local-filter-chip"
                          onClick={() =>
                            setSelectedNames(
                              new Set(group.files.filter((f) => f.kind === 'video').map((f) => f.name))
                            )
                          }
                        >
                          Videos ({group.videos})
                        </button>
                      )}
                      <button
                        type="button"
                        className="local-filter-chip"
                        onClick={() => setSelectedNames(new Set())}
                      >
                        None
                      </button>
                    </div>

                    <div className="local-file-scroll">
                      {group.files.map((item) => {
                        const checked = selectedNames.has(item.name);
                        return (
                          <button
                            key={item.name}
                            type="button"
                            className={`local-file-row ${checked ? 'checked' : ''}`}
                            onClick={() => toggleFile(item.name)}
                          >
                            <span className={`local-check ${checked ? 'checked' : ''}`}>
                              {checked && <Check size={11} />}
                            </span>
                            {item.kind === 'video' ? (
                              <Video size={13} className="local-kind-ic video" />
                            ) : (
                              <Camera size={13} className="local-kind-ic photo" />
                            )}
                            <span className="local-file-name">{item.displayName}</span>
                            <span className="local-file-size">{formatSize(item.size)}</span>
                          </button>
                        );
                      })}
                    </div>

                    <button
                      type="button"
                      className="local-load-selected-btn"
                      disabled={importing || selectedInGroup.length === 0}
                      onClick={() => onImportLocalItems(selectedInGroup)}
                    >
                      {importing
                        ? 'Reading GPS & EXIF…'
                        : `Load ${selectedInGroup.length} Selected File${selectedInGroup.length === 1 ? '' : 's'}`}
                    </button>
                  </div>
                )}
              </div>
            );
          })}

          {localMedia.groups.length > (compact ? 4 : 6) && (
            <button
              type="button"
              className="local-more-dates-btn"
              onClick={() => setShowAllDates((v) => !v)}
            >
              {showAllDates
                ? 'Show fewer dates'
                : `Show ${localMedia.groups.length - (compact ? 4 : 6)} older dates`}
            </button>
          )}
        </div>
      )}
    </div>
  );
};
