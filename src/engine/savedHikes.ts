import type { HikeRoute, Viewpoint } from '../types';

export interface SavedHikeSummary {
  id: string;
  name: string;
  savedAt: string;
  hikeDate: string | null;
  stopCount: number;
  totalDistanceM: number;
  totalVerticalM: number;
  hasLocalMediaLinks: boolean;
}

export interface SavedHikeRecord extends SavedHikeSummary {
  version: 1;
  viewpoints: Viewpoint[];
}

const LOCAL_STORAGE_KEY = 'peakpan.savedHikes.v1';

function readLocalStore(): SavedHikeRecord[] {
  try {
    const raw = window.localStorage.getItem(LOCAL_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SavedHikeRecord[]) : [];
  } catch {
    return [];
  }
}

function writeLocalStore(records: SavedHikeRecord[]): void {
  try {
    window.localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(records));
  } catch {
    // Ignore storage quota errors
  }
}

function toSummary(rec: SavedHikeRecord): SavedHikeSummary {
  return {
    id: rec.id,
    name: rec.name,
    savedAt: rec.savedAt,
    hikeDate: rec.hikeDate,
    stopCount: rec.stopCount,
    totalDistanceM: rec.totalDistanceM,
    totalVerticalM: rec.totalVerticalM,
    hasLocalMediaLinks: rec.hasLocalMediaLinks,
  };
}

/**
 * Prepares viewpoints for persistent saving.
 * Permanent local Termux camera URLs (`/api/local-media/file?name=...`) are preserved so
 * saved hikes reload instantaneously with full media and zero re-processing!
 * Ephemeral browser `blob:` URLs are stripped cleanly.
 */
export function buildSavedHikeRecord(
  id: string,
  name: string,
  viewpoints: Viewpoint[],
  hikeRoute: HikeRoute
): SavedHikeRecord {
  const cleaned: Viewpoint[] = viewpoints.map((vp) => {
    const keepVideo = vp.videoUrl && !vp.videoUrl.startsWith('blob:') ? vp.videoUrl : undefined;
    const keepImage = vp.imageUrl && !vp.imageUrl.startsWith('blob:') ? vp.imageUrl : undefined;
    return {
      ...vp,
      videoUrl: keepVideo,
      imageUrl: keepImage,
    };
  });

  const hasLocalMediaLinks = cleaned.some(
    (v) =>
      (v.videoUrl && v.videoUrl.startsWith('/api/local-media/')) ||
      (v.imageUrl && v.imageUrl.startsWith('/api/local-media/'))
  );

  const firstDate =
    cleaned.find((v) => v.recordedAt)?.recordedAt?.slice(0, 10) ?? null;

  return {
    version: 1,
    id,
    name: name.trim() || `Hike ${firstDate ?? new Date().toISOString().slice(0, 10)}`,
    savedAt: new Date().toISOString(),
    hikeDate: firstDate,
    stopCount: cleaned.length,
    totalDistanceM: hikeRoute.stats.totalDistanceM,
    totalVerticalM: hikeRoute.stats.totalVerticalM,
    hasLocalMediaLinks,
    viewpoints: cleaned,
  };
}

export function createSavedHikeId(): string {
  return `hike-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function suggestHikeName(viewpoints: Viewpoint[]): string {
  const dateStr = viewpoints.find((v) => v.recordedAt)?.recordedAt?.slice(0, 10);
  const firstNamed = viewpoints.find(
    (v) => !/^(?:PXL|IMG|VID|MVIMG|DSC)\s*\d{6,}/i.test(v.name.trim())
  );
  if (firstNamed && dateStr) return `${firstNamed.name} · ${dateStr}`;
  if (firstNamed) return firstNamed.name;
  if (dateStr) return `Mountain Hike · ${dateStr}`;
  return `Saved Hike · ${new Date().toISOString().slice(0, 10)}`;
}

export async function listSavedHikes(): Promise<SavedHikeSummary[]> {
  try {
    const res = await fetch('/api/hikes', { cache: 'no-store' });
    if (res.ok && (res.headers.get('content-type') || '').includes('application/json')) {
      const data = (await res.json()) as { hikes?: SavedHikeSummary[] };
      if (Array.isArray(data.hikes)) return data.hikes;
    }
  } catch {
    // Fall back to browser localStorage when running without server.js
  }
  return readLocalStore()
    .map(toSummary)
    .sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

export async function saveHikeRecord(record: SavedHikeRecord): Promise<{
  saved: SavedHikeSummary;
  storage: 'disk' | 'browser';
}> {
  try {
    const res = await fetch('/api/hikes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(record),
    });
    if (res.ok && (res.headers.get('content-type') || '').includes('application/json')) {
      const data = (await res.json()) as { hike?: SavedHikeSummary };
      if (data.hike) {
        return { saved: data.hike, storage: 'disk' };
      }
    }
  } catch {
    // Fall back to browser localStorage
  }

  const all = readLocalStore().filter((r) => r.id !== record.id);
  all.unshift(record);
  writeLocalStore(all.slice(0, 30));
  return { saved: toSummary(record), storage: 'browser' };
}

export async function loadSavedHikeRecord(id: string): Promise<SavedHikeRecord | null> {
  try {
    const res = await fetch(`/api/hikes/${encodeURIComponent(id)}`, { cache: 'no-store' });
    if (res.ok && (res.headers.get('content-type') || '').includes('application/json')) {
      const data = (await res.json()) as SavedHikeRecord;
      if (data && Array.isArray(data.viewpoints)) return data;
    }
  } catch {
    // Fall back to browser localStorage
  }
  return readLocalStore().find((r) => r.id === id) ?? null;
}

export async function deleteSavedHikeRecord(id: string): Promise<void> {
  try {
    const res = await fetch(`/api/hikes/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (res.ok) return;
  } catch {
    // Fall back to browser localStorage
  }
  const all = readLocalStore().filter((r) => r.id !== id);
  writeLocalStore(all);
}
