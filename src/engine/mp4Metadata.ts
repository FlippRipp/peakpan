import type { GeoPoint } from '../types';

export interface Mp4VideoMetadata {
  location?: GeoPoint;
  creationTime?: string;
  cameraModel?: string;
  durationSec?: number;
  width?: number;
  height?: number;
}

const CONTAINER_BOXES = new Set(['moov', 'udta', 'trak', 'mdia', 'minf', 'stbl', 'ilst', 'edts']);
const FULL_BOX_CONTAINERS = new Set(['meta']);

/**
 * Parses an ISO 6709 coordinate string commonly embedded in Android/Pixel/iOS MP4 files.
 * Examples:
 *   "+27.9685-015.6114/"
 *   "+27.9685-015.6114+1813.000/"
 *   "+27.9685-015.6114+1813.2CRS_WGS_84/"
 */
export function parseIso6709(raw: string): GeoPoint | null {
  const cleaned = raw.trim().replace(/\0+$/g, '');
  const match = cleaned.match(/([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)?/);
  if (!match) return null;

  const lat = Number.parseFloat(match[1]);
  const lon = Number.parseFloat(match[2]);
  const alt = match[3] ? Number.parseFloat(match[3]) : 0;

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  if (lat === 0 && lon === 0) return null;

  return { lat, lon, alt: Number.isFinite(alt) ? alt : 0 };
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

function decodeAscii(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b >= 32 && b <= 126) out += String.fromCharCode(b);
  }
  return out;
}

/**
 * Parses an ArrayBuffer containing MP4/QuickTime `moov` box bytes to extract
 * Google Pixel / Android / Apple GPS coordinates (`©xyz`, `loci`, `mdta` keys),
 * duration, and creation date.
 */
export function parseMp4MoovBuffer(buffer: ArrayBuffer): Mp4VideoMetadata {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const result: Mp4VideoMetadata = {};
  const metaKeys: string[] = [];

  function walk(start: number, end: number, depth: number): void {
    if (depth > 10) return;
    let offset = start;

    while (offset + 8 <= end) {
      let size = view.getUint32(offset);
      const type = readFourCC(view, offset + 4);
      let headerSize = 8;

      if (size === 1 && offset + 16 <= end) {
        size = readUint64AsNumber(view, offset + 8);
        headerSize = 16;
      } else if (size === 0) {
        size = end - offset;
      }

      if (size < headerSize || offset + size > end) break;

      const payloadStart = offset + headerSize;
      const payloadEnd = offset + size;

      if (type === 'mvhd' && payloadEnd - payloadStart >= 24) {
        const version = view.getUint8(payloadStart);
        if (version === 0) {
          const creationSec = view.getUint32(payloadStart + 4);
          const timescale = view.getUint32(payloadStart + 12);
          const duration = view.getUint32(payloadStart + 16);
          if (timescale > 0 && duration > 0) {
            result.durationSec = duration / timescale;
          }
          // MP4 epoch is 1904-01-01
          if (creationSec > 2082844800) {
            result.creationTime = new Date((creationSec - 2082844800) * 1000).toISOString();
          }
        } else if (version === 1 && payloadEnd - payloadStart >= 36) {
          const creationSec = readUint64AsNumber(view, payloadStart + 4);
          const timescale = view.getUint32(payloadStart + 20);
          const duration = readUint64AsNumber(view, payloadStart + 24);
          if (timescale > 0 && duration > 0) {
            result.durationSec = duration / timescale;
          }
          if (creationSec > 2082844800) {
            result.creationTime = new Date((creationSec - 2082844800) * 1000).toISOString();
          }
        }
      } else if (type === 'tkhd' && payloadEnd - payloadStart >= 84) {
        const version = view.getUint8(payloadStart);
        const commonStart = payloadStart + (version === 1 ? 36 : 24);
        if (commonStart + 60 <= payloadEnd) {
          // Display transform matrix [a, b, u, c, d, v, x, y, w] starts at commonStart + 16
          const matA = view.getInt32(commonStart + 16) / 65536;
          const matB = view.getInt32(commonStart + 20) / 65536;
          const rawW = Math.round(view.getUint32(commonStart + 52) / 65536);
          const rawH = Math.round(view.getUint32(commonStart + 56) / 65536);
          if (rawW > 0 && rawH > 0) {
            // 90° / 270° rotated portrait videos (e.g. Pixel vertical pans) have |b| > |a|
            const rotated90 = Math.abs(matB) > Math.abs(matA);
            result.width = rotated90 ? rawH : rawW;
            result.height = rotated90 ? rawW : rawH;
          }
        }
      } else if (type === '\u00a9xyz') {
        // QuickTime / Android / Google Pixel GPS box: 2-byte length + 2-byte lang + ISO6709 string
        if (payloadEnd - payloadStart >= 6) {
          const strLen = view.getUint16(payloadStart);
          const strStart = payloadStart + 4;
          const strEnd = Math.min(payloadEnd, strStart + strLen);
          const text = decodeAscii(bytes.subarray(strStart, strEnd));
          const parsed = parseIso6709(text);
          if (parsed) result.location = parsed;
        }
      } else if (type === 'keys' && payloadEnd - payloadStart >= 8) {
        // QuickTime metadata keys table (used by Android/iOS `meta` -> `keys` + `ilst`)
        const count = view.getUint32(payloadStart + 4);
        let pos = payloadStart + 8;
        for (let i = 0; i < count && pos + 8 <= payloadEnd; i++) {
          const keySize = view.getUint32(pos);
          if (keySize < 8 || pos + keySize > payloadEnd) break;
          const keyName = decodeAscii(bytes.subarray(pos + 8, pos + keySize));
          metaKeys.push(keyName);
          pos += keySize;
        }
      } else if (type === 'ilst') {
        // Inspect indexed items inside ilst for location / model
        let pos = payloadStart;
        while (pos + 8 <= payloadEnd) {
          const itemSize = view.getUint32(pos);
          if (itemSize < 8 || pos + itemSize > payloadEnd) break;
          const itemIdx = view.getUint32(pos + 4);
          const keyName = metaKeys[itemIdx - 1] || readFourCC(view, pos + 4);
          const itemSlice = bytes.subarray(pos + 8, pos + itemSize);
          const itemText = decodeAscii(itemSlice);

          if (
            !result.location &&
            (keyName.toLowerCase().includes('location') || keyName === '\u00a9xyz')
          ) {
            const parsed = parseIso6709(itemText);
            if (parsed) result.location = parsed;
          }
          if (!result.cameraModel && keyName.toLowerCase().includes('model')) {
            const clean = itemText.replace(/^data/, '').trim();
            if (clean.length > 2) result.cameraModel = clean;
          }
          if (keyName.toLowerCase().includes('creationdate')) {
            const dateMatch = itemText.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/);
            if (dateMatch) {
              const normalized = dateMatch[0].replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
              const parsed = new Date(normalized);
              if (!Number.isNaN(parsed.getTime())) {
                result.creationTime = parsed.toISOString();
              }
            }
          }
          pos += itemSize;
        }
      } else if (type === 'loci' && payloadEnd - payloadStart >= 24) {
        // 3GPP location box
        let pos = payloadStart + 6;
        while (pos < payloadEnd && bytes[pos] !== 0) pos++;
        pos += 2; // skip null + role
        if (pos + 12 <= payloadEnd) {
          const lonFixed = view.getInt32(pos) / 65536;
          const latFixed = view.getInt32(pos + 4) / 65536;
          const altFixed = view.getInt32(pos + 8) / 65536;
          if (Math.abs(latFixed) <= 90 && Math.abs(lonFixed) <= 180 && (latFixed !== 0 || lonFixed !== 0)) {
            result.location = { lat: latFixed, lon: lonFixed, alt: altFixed };
          }
        }
      } else if (FULL_BOX_CONTAINERS.has(type)) {
        // QuickTime `meta` may be a FullBox (4-byte version/flags) or plain container
        const nextType4 = payloadStart + 12 <= payloadEnd ? readFourCC(view, payloadStart + 8) : '';
        const isFullBox = nextType4 === 'hdlr' || nextType4 === 'keys' || nextType4 === 'ilst';
        walk(isFullBox ? payloadStart + 4 : payloadStart, payloadEnd, depth + 1);
      } else if (CONTAINER_BOXES.has(type)) {
        walk(payloadStart, payloadEnd, depth + 1);
      }

      offset = payloadEnd;
    }
  }

  walk(0, buffer.byteLength, 0);

  // Fallback scan inside moov for any embedded ISO-6709 string (catches vendor-specific boxes)
  if (!result.location && buffer.byteLength <= 4 * 1024 * 1024) {
    const ascii = decodeAscii(bytes);
    const isoMatch = ascii.match(/[+-]\d{2}\.\d{3,6}[+-]\d{3}\.\d{3,6}(?:[+-]\d+(?:\.\d+)?)?\//);
    if (isoMatch) {
      const parsed = parseIso6709(isoMatch[0]);
      if (parsed) result.location = parsed;
    }
  }

  return result;
}

/**
 * Streams top-level MP4 boxes from a `File` or `Blob` without reading `mdat`
 * video payload into memory, then parses `moov` for Pixel GPS & metadata.
 */
export async function extractMp4Metadata(file: Blob): Promise<Mp4VideoMetadata> {
  const fileSize = file.size;
  let offset = 0;
  let iterations = 0;

  while (offset + 8 <= fileSize && iterations < 64) {
    iterations++;
    const headerBuf = await file.slice(offset, Math.min(offset + 16, fileSize)).arrayBuffer();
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
      // Cap moov read to 16 MB for safety
      const readLen = Math.min(boxSize, 16 * 1024 * 1024);
      const moovBuf = await file.slice(offset, offset + readLen).arrayBuffer();
      return parseMp4MoovBuffer(moovBuf);
    }

    offset += boxSize;
  }

  return {};
}
