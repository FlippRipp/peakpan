import React from 'react';
import { Bookmark, FolderOpen, Trash2 } from 'lucide-react';
import type { SavedHikeSummary } from '../engine/savedHikes';

interface SavedHikesCardProps {
  hikes: SavedHikeSummary[];
  activeSavedId?: string | null;
  compact?: boolean;
  onLoadHike: (id: string) => void;
  onDeleteHike: (id: string) => void;
}

function formatDist(distM: number): string {
  if (distM >= 1000) return `${(distM / 1000).toFixed(1)} km`;
  return `${Math.round(distM)} m`;
}

export const SavedHikesCard: React.FC<SavedHikesCardProps> = ({
  hikes,
  activeSavedId,
  compact = false,
  onLoadHike,
  onDeleteHike,
}) => {
  if (hikes.length === 0) return null;

  return (
    <div className={`saved-hikes-card ${compact ? 'compact' : ''}`} id="saved-hikes-card">
      <div className="saved-hikes-header">
        <Bookmark size={15} className="saved-hikes-ic" />
        <div>
          <div className="saved-hikes-title">Saved Hikes ({hikes.length})</div>
          <div className="saved-hikes-sub">
            Loads instantly with saved alignments, trail &amp; GPS repairs
          </div>
        </div>
      </div>
      <div className="saved-hikes-list">
        {hikes.map((h) => {
          const isCurrent = activeSavedId === h.id;
          return (
            <div key={h.id} className={`saved-hike-row ${isCurrent ? 'active' : ''}`}>
              <button
                type="button"
                className="saved-hike-open"
                onClick={() => onLoadHike(h.id)}
                title={`Open ${h.name}`}
              >
                <FolderOpen size={14} className="saved-hike-open-ic" />
                <div className="saved-hike-info">
                  <div className="saved-hike-name">{h.name}</div>
                  <div className="saved-hike-meta">
                    {h.stopCount} stop{h.stopCount === 1 ? '' : 's'}
                    {h.totalDistanceM > 0 ? ` · ${formatDist(h.totalDistanceM)}` : ''}
                    {h.totalVerticalM > 0 ? ` · ${h.totalVerticalM} m vert` : ''}
                  </div>
                </div>
              </button>
              <button
                type="button"
                className="icon-btn"
                title={`Delete saved hike "${h.name}"`}
                aria-label={`Delete ${h.name}`}
                onClick={() => onDeleteHike(h.id)}
              >
                <Trash2 size={13} />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
};
