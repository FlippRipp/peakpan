import { parseJpegExifBuffer, type ExifPhotoMetadata } from './exifMetadata';
import { parseMp4MoovBuffer, type Mp4VideoMetadata } from './mp4Metadata';

export interface LocalMediaItem {
  name: string; // relative path inside camera folder (used with ?name=)
  displayName: string;
  kind: 'photo' | 'video';
  size: number;
  mtimeMs: number;
  date: string; // YYYY-MM-DD
}

export interface LocalMediaDateGroup {
  date: string;
  count: number;
  photos: number;
  videos: number;
  files: LocalMediaItem[];
}

export interface LocalMediaIndex {
  available: boolean;
  needsTermuxSetup: boolean;
  dir: string | null;
  totalFiles: number;
  groups: LocalMediaDateGroup[];
}

export function localMediaFileUrl(relativeName: string): string {
  return `/api/local-media/file?name=${encodeURIComponent(relativeName)}`;
}

export function localMediaThumbUrl(relativeName: string): string {
  return `/api/local-media/thumb?name=${encodeURIComponent(relativeName)}`;
}

/**
 * Queries the local Termux/Node server for phone camera photos & videos grouped by date.
 * Returns `{ available: false }` gracefully when running in Vite dev mode or Cloud Run.
 */
export async function fetchLocalMediaIndex(): Promise<LocalMediaIndex> {
  try {
    const res = await fetch('/api/local-media', { cache: 'no-store' });
    if (!res.ok) {
      return { available: false, needsTermuxSetup: false, dir: null, totalFiles: 0, groups: [] };
    }
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      return { available: false, needsTermuxSetup: false, dir: null, totalFiles: 0, groups: [] };
    }
    return (await res.json()) as LocalMediaIndex;
  } catch {
    return { available: false, needsTermuxSetup: false, dir: null, totalFiles: 0, groups: [] };
  }
}

async function fetchByteRange(url: string, start: number, endInclusive: number): Promise<ArrayBuffer> {
  const res = await fetch(url, {
    headers: { Range: `bytes=${start}-${endInclusive}` },
  });
  if (!res.ok && res.status !== 206) {
    throw new Error(`Range request failed (${res.status})`);
  }
  return res.arrayBuffer();
}

/**
 * Reads only the first 256 KB of a local camera JPEG via HTTP Range to extract
 * raw untouched EXIF GPS, altitude, compass direction, and focal length.
 */
export async function extractPhotoExifFromUrl(url: string, fileSize?: number): Promise<ExifPhotoMetadata> {
  const maxEnd = fileSize && fileSize > 0 ? Math.min(fileSize - 1, 256 * 1024 - 1) : 256 * 1024 - 1;
  const buf = await fetchByteRange(url, 0, Math.max(0, maxEnd));
  return parseJpegExifBuffer(buf);
}

function readFourCC(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3)
  );
}

function readUint64AsNumber(view: DataView, offset: number): number {
  const hi = view.getUint32(offset);
  const lo = view.getUint32(offset + 4);
  return hi * 4294967296 + lo;
}

/**
 * Walks top-level MP4 boxes over HTTP Range requests without downloading video frames
 * into browser memory, then parses `moov` for raw Pixel GPS & timestamps.
 */
export async function extractMp4MetadataFromUrl(
  url: string,
  fileSize: number
): Promise<Mp4VideoMetadata> {
  if (!Number.isFinite(fileSize) || fileSize < 16) return {};

  let offset = 0;
  let iterations = 0;

  while (offset + 8 <= fileSize && iterations < 64) {
    iterations++;
    const headerEnd = Math.min(offset + 15, fileSize - 1);
    const headerBuf = await fetchByteRange(url, offset, headerEnd);
    if (headerBuf.byteLength < 8) break;

    const view = new DataView(headerBuf);
    let boxSize = view.getUint32(0);
    const boxType = readFourCC(view, 4);

    if (boxSize === 1 && headerBuf.byteLength >= 16) {
      boxSize = readUint64AsNumber(view, 8);
    } else if (boxSize === 0) {
      boxSize = fileSize - offset;
    }

    if (boxSize < 8) break;

    if (boxType === 'moov') {
      const readLen = Math.min(boxSize, 16 * 1024 * 1024);
      const moovBuf = await fetchByteRange(url, offset, Math.min(fileSize - 1, offset + readLen - 1));
      return parseMp4MoovBuffer(moovBuf);
    }

    offset += boxSize;
  }

  return {};
}
