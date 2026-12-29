import type { GeoPoint } from '../types';

export interface ExifPhotoMetadata {
  location?: GeoPoint;
  headingDeg?: number; // GPSImgDirection (0..360)
  hfovDeg?: number; // Derived from FocalLengthIn35mmFilm if present (landscape default before dims known)
  focalLength35mm?: number;
  digitalZoomRatio?: number;
  creationTime?: string;
  creationTimeHasTz?: boolean; // True when derived from OffsetTime* or GPS UTC
  gpsUtcTime?: string;
  cameraModel?: string;
  width?: number; // Display-oriented width (accounts for EXIF Orientation 5..8)
  height?: number; // Display-oriented height (accounts for EXIF Orientation 5..8)
}

/**
 * Computes exact horizontal FOV (degrees) from 35mm equivalent focal length,
 * digital zoom ratio, and actual rendered image width/height (handles portrait vs landscape!).
 */
export function computeHorizontalFovDeg(
  focalLength35mm: number,
  width: number,
  height: number,
  digitalZoomRatio = 1
): number {
  const aspect = width > 0 && height > 0 ? width / height : 4 / 3;
  // 35mm full-frame diagonal = sqrt(36^2 + 24^2) = 43.2666mm
  const sensorWidthMm = (43.2666 * aspect) / Math.hypot(aspect, 1);
  const zoom = Number.isFinite(digitalZoomRatio) && digitalZoomRatio > 1 ? digitalZoomRatio : 1;
  const effFocal = Math.max(8, focalLength35mm * zoom);
  const hfov = (2 * Math.atan(sensorWidthMm / (2 * effFocal)) * 180) / Math.PI;
  return Number(Math.max(5, Math.min(130, hfov)).toFixed(1));
}

/**
 * Default Pixel 1x wide-angle video HFOV accounting for portrait (9:16) vs landscape (16:9).
 */
export function defaultVideoHfovDeg(width: number, height: number): number {
  const aspect = width > 0 && height > 0 ? width / height : 16 / 9;
  // Standard Pixel 1x video is ~26mm 35mm-equivalent diagonal
  return computeHorizontalFovDeg(26, aspect >= 1 ? 16 : 9, aspect >= 1 ? 9 : 16, 1);
}

/**
 * Parses Google Pixel camera filenames (`PXL_YYYYMMDD_HHMMSSmmm...`), which always encode
 * exact millisecond-precision UTC capture start time regardless of phone timezone.
 */
export function parsePixelFilenameUtc(fileName?: string): string | undefined {
  if (!fileName) return undefined;
  const m = fileName.match(/(?:^|[\\/])PXL_(20\d{2})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})(\d{1,3})?/i);
  if (!m) return undefined;
  const ms = (m[7] ?? '000').padEnd(3, '0').slice(0, 3);
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${ms}Z`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/**
 * Parses generic camera filenames (`IMG_YYYYMMDD_HHMMSS`, `VID_YYYYMMDD_HHMMSS`, `20261227_120008`).
 * Used only when embedded metadata and Pixel UTC names are unavailable (still better than mtime).
 */
export function parseGenericFilenameTimestamp(fileName?: string): string | undefined {
  if (!fileName) return undefined;
  const m = fileName.match(/(?:^|[^0-9])(20\d{2})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})(?:[^0-9]|$)/);
  if (!m) return undefined;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/**
 * Resolves the most reliable UTC capture timestamp for a photo or video so mixed
 * Pixel photos, videos, edited copies, and non-UTC timezone captures stay in true order.
 */
export function resolveCaptureTimestamp(opts: {
  kind: 'photo' | 'video';
  fileName?: string;
  exifCreationTime?: string;
  exifHasTz?: boolean;
  exifGpsUtcTime?: string;
  mp4CreationTime?: string;
  fallbackMs?: number;
}): string {
  const pixelUtc = parsePixelFilenameUtc(opts.fileName);

  if (opts.kind === 'video') {
    if (pixelUtc) {
      // Pixel MP4 `mvhd` creation_time is written at recording end (+3..15s after start).
      // Use the exact Pixel UTC capture-start filename when consistent (or when mvhd is missing).
      if (!opts.mp4CreationTime) return pixelUtc;
      const diffSec = Math.abs(Date.parse(opts.mp4CreationTime) - Date.parse(pixelUtc)) / 1000;
      if (Number.isFinite(diffSec) && diffSec <= 180) return pixelUtc;
    }
    if (opts.mp4CreationTime) return opts.mp4CreationTime;
    const generic = parseGenericFilenameTimestamp(opts.fileName);
    if (generic) return generic;
  } else {
    // Photo: EXIF with explicit OffsetTimeOriginal (or GPS UTC) is unambiguously UTC.
    if (opts.exifCreationTime && opts.exifHasTz) return opts.exifCreationTime;
    // Pixel filename is exact UTC to the millisecond (beats timezone-less EXIF DateTimeOriginal!).
    if (pixelUtc) return pixelUtc;
    if (opts.exifGpsUtcTime) return opts.exifGpsUtcTime;
    if (opts.exifCreationTime) return opts.exifCreationTime;
    const generic = parseGenericFilenameTimestamp(opts.fileName);
    if (generic) return generic;
  }

  if (opts.fallbackMs !== undefined && Number.isFinite(opts.fallbackMs) && opts.fallbackMs > 0) {
    return new Date(opts.fallbackMs).toISOString();
  }
  return new Date().toISOString();
}

function readAscii(view: DataView, start: number, len: number): string {
  let out = '';
  const end = Math.min(view.byteLength, start + len);
  for (let i = start; i < end; i++) {
    const c = view.getUint8(i);
    if (c === 0) break;
    if (c >= 32 && c <= 126) out += String.fromCharCode(c);
  }
  return out.trim();
}

function readRational(view: DataView, offset: number, littleEndian: boolean, signed = false): number {
  if (offset + 8 > view.byteLength) return NaN;
  const num = signed ? view.getInt32(offset, littleEndian) : view.getUint32(offset, littleEndian);
  const den = signed ? view.getInt32(offset + 4, littleEndian) : view.getUint32(offset + 4, littleEndian);
  return den === 0 ? NaN : num / den;
}

function normalizeExifOffset(raw?: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim();
  if (cleaned === 'Z' || cleaned === 'z') return 'Z';
  const m = cleaned.match(/^([+-])(\d{2}):?(\d{2})$/);
  if (!m) return undefined;
  const hh = Number(m[2]);
  const mm = Number(m[3]);
  if (hh > 14 || mm > 59) return undefined;
  return `${m[1]}${m[2]}:${m[3]}`;
}

function parseExifDate(
  raw?: string,
  offsetRaw?: string,
  subSecRaw?: string
): { iso: string; hasTz: boolean } | undefined {
  if (!raw) return undefined;
  // Format: "YYYY:MM:DD HH:MM:SS"
  const m = raw.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return undefined;
  const offset = normalizeExifOffset(offsetRaw);
  const digits = subSecRaw?.replace(/[^0-9]/g, '') ?? '';
  const frac = digits.length > 0 ? `.${digits.padEnd(3, '0').slice(0, 3)}` : '';
  const tz = offset ?? 'Z';
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${frac}${tz}`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return undefined;
  return { iso: d.toISOString(), hasTz: Boolean(offset) };
}

function parseGpsUtcDateTime(dateStamp?: string, timeVals?: number[]): string | undefined {
  if (!dateStamp || !timeVals || timeVals.length < 3 || !timeVals.every(Number.isFinite)) {
    return undefined;
  }
  const m = dateStamp.match(/^(\d{4}):(\d{2}):(\d{2})$/);
  if (!m) return undefined;
  const hh = Math.floor(timeVals[0]);
  const mm = Math.floor(timeVals[1]);
  const ss = Math.floor(timeVals[2]);
  const ms = Math.round((timeVals[2] - ss) * 1000);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return undefined;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(Math.max(0, Math.min(999, ms))).padStart(3, '0')}Z`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function dmsToDecimal(d: number, m: number, s: number, ref: string): number {
  const val = d + m / 60 + s / 3600;
  return ref === 'S' || ref === 'W' ? -val : val;
}

/**
 * Pure TypeScript JPEG EXIF parser (no external dependencies).
 * Extracts GPS coordinates, altitude, compass direction (GPSImgDirection),
 * timezone-aware timestamp (DateTimeOriginal + OffsetTimeOriginal + SubSecTimeOriginal),
 * GPS UTC timestamp, camera model, and 35mm focal length -> HFOV.
 */
export function parseJpegExifBuffer(buffer: ArrayBuffer): ExifPhotoMetadata {
  const view = new DataView(buffer);
  if (view.byteLength < 12 || view.getUint16(0) !== 0xffd8) {
    return {};
  }

  let offset = 2;
  let tiffStart = -1;
  let sofWidth = 0;
  let sofHeight = 0;

  // Locate APP1 (0xFFE1) "Exif\0\0" AND JPEG SOF0/SOF2 frame dimensions in a single pass
  while (offset + 4 <= view.byteLength) {
    while (offset < view.byteLength && view.getUint8(offset) === 0xff) {
      if (offset + 1 < view.byteLength && view.getUint8(offset + 1) === 0xff) {
        offset++;
      } else {
        break;
      }
    }
    if (offset + 4 > view.byteLength || view.getUint8(offset) !== 0xff) break;
    const marker = view.getUint8(offset + 1);
    if (marker === 0xda || marker === 0xd9) break; // SOS / EOI
    const segLen = view.getUint16(offset + 2);
    if (segLen < 2 || offset + 2 + segLen > view.byteLength) break;

    if (tiffStart < 0 && marker === 0xe1 && segLen >= 10) {
      const header = readAscii(view, offset + 4, 4);
      if (header === 'Exif' && view.getUint16(offset + 8) === 0x0000) {
        tiffStart = offset + 10;
      }
    } else if (
      sofWidth === 0 &&
      segLen >= 7 &&
      ((marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf))
    ) {
      sofHeight = view.getUint16(offset + 5);
      sofWidth = view.getUint16(offset + 7);
    }

    if (tiffStart >= 0 && sofWidth > 0) break;
    offset += 2 + segLen;
  }

  const result: ExifPhotoMetadata = {};
  if (sofWidth > 0 && sofHeight > 0) {
    result.width = sofWidth;
    result.height = sofHeight;
  }

  if (tiffStart < 0 || tiffStart + 8 > view.byteLength) {
    return result;
  }

  const byteOrder = view.getUint16(tiffStart);
  const le = byteOrder === 0x4949; // 'II' = little endian, 'MM' = big endian
  if (!le && byteOrder !== 0x4d4d) return result;

  const firstIfdOffset = view.getUint32(tiffStart + 4, le);

  let exifIfdPointer = 0;
  let gpsIfdPointer = 0;
  let orientation = 1;
  let pixelXDim = 0;
  let pixelYDim = 0;
  let make = '';
  let model = '';

  let rawDateTime: string | undefined;
  let rawDateTimeOriginal: string | undefined;
  let rawDateTimeDigitized: string | undefined;
  let rawOffsetTime: string | undefined;
  let rawOffsetTimeOriginal: string | undefined;
  let rawOffsetTimeDigitized: string | undefined;
  let rawSubSecTime: string | undefined;
  let rawSubSecTimeOriginal: string | undefined;
  let rawSubSecTimeDigitized: string | undefined;

  const readIfd = (
    ifdRelOffset: number,
    visitor: (tag: number, type: number, count: number, valueOffset: number) => void
  ) => {
    const start = tiffStart + ifdRelOffset;
    if (start + 2 > view.byteLength) return;
    const entryCount = view.getUint16(start, le);
    for (let i = 0; i < entryCount; i++) {
      const entry = start + 2 + i * 12;
      if (entry + 12 > view.byteLength) break;
      const tag = view.getUint16(entry, le);
      const type = view.getUint16(entry + 2, le);
      const count = view.getUint32(entry + 4, le);

      const typeSizes: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
      const byteCount = (typeSizes[type] ?? 1) * count;
      const valOff = byteCount <= 4 ? entry + 8 : tiffStart + view.getUint32(entry + 8, le);
      if (valOff < 0 || valOff >= view.byteLength) continue;
      visitor(tag, type, count, valOff);
    }
  };

  // IFD0
  readIfd(firstIfdOffset, (tag, _type, count, valOff) => {
    if (tag === 0x010f) make = readAscii(view, valOff, count);
    else if (tag === 0x0110) model = readAscii(view, valOff, count);
    else if (tag === 0x0112 && valOff + 2 <= view.byteLength) orientation = view.getUint16(valOff, le);
    else if (tag === 0x0132) rawDateTime = readAscii(view, valOff, count);
    else if (tag === 0x8769) exifIfdPointer = view.getUint32(valOff, le);
    else if (tag === 0x8825) gpsIfdPointer = view.getUint32(valOff, le);
  });

  if (model) {
    result.cameraModel = make && !model.toLowerCase().startsWith(make.toLowerCase()) ? `${make} ${model}` : model;
  }

  // Exif SubIFD
  if (exifIfdPointer > 0) {
    readIfd(exifIfdPointer, (tag, type, count, valOff) => {
      if (tag === 0x9003) rawDateTimeOriginal = readAscii(view, valOff, count);
      else if (tag === 0x9004) rawDateTimeDigitized = readAscii(view, valOff, count);
      else if (tag === 0x9010) rawOffsetTime = readAscii(view, valOff, count);
      else if (tag === 0x9011) rawOffsetTimeOriginal = readAscii(view, valOff, count);
      else if (tag === 0x9012) rawOffsetTimeDigitized = readAscii(view, valOff, count);
      else if (tag === 0x9290) rawSubSecTime = readAscii(view, valOff, count);
      else if (tag === 0x9291) rawSubSecTimeOriginal = readAscii(view, valOff, count);
      else if (tag === 0x9292) rawSubSecTimeDigitized = readAscii(view, valOff, count);
      else if (tag === 0xa002) {
        pixelXDim =
          type === 3 && valOff + 2 <= view.byteLength
            ? view.getUint16(valOff, le)
            : valOff + 4 <= view.byteLength
              ? view.getUint32(valOff, le)
              : 0;
      } else if (tag === 0xa003) {
        pixelYDim =
          type === 3 && valOff + 2 <= view.byteLength
            ? view.getUint16(valOff, le)
            : valOff + 4 <= view.byteLength
              ? view.getUint32(valOff, le)
              : 0;
      } else if (tag === 0xa404) {
        // DigitalZoomRatio (RATIONAL)
        const dz = readRational(view, valOff, le);
        if (Number.isFinite(dz) && dz > 0 && dz <= 30) {
          result.digitalZoomRatio = Number(dz.toFixed(3));
        }
      } else if (tag === 0xa405) {
        // FocalLengthIn35mmFilm (SHORT)
        const f35 = view.getUint16(valOff, le);
        if (f35 >= 10 && f35 <= 600) {
          result.focalLength35mm = f35;
        }
      }
    });

    if (result.focalLength35mm) {
      // Landscape 35mm baseline (will be refined with actual width/height aspect once image loads)
      const zoom = result.digitalZoomRatio && result.digitalZoomRatio > 1 ? result.digitalZoomRatio : 1;
      const hfov = (2 * Math.atan(18 / (result.focalLength35mm * zoom)) * 180) / Math.PI;
      result.hfovDeg = Number(Math.max(5, Math.min(130, hfov)).toFixed(1));
    }
  }

  // Finalize display-oriented dimensions (swap width/height for EXIF Orientation 5..8)
  const rawW = sofWidth > 0 ? sofWidth : pixelXDim;
  const rawH = sofHeight > 0 ? sofHeight : pixelYDim;
  if (rawW > 0 && rawH > 0) {
    const swap = orientation >= 5 && orientation <= 8;
    result.width = swap ? rawH : rawW;
    result.height = swap ? rawW : rawH;
  }

  // Assemble timezone-aware EXIF creationTime (DateTimeOriginal > DateTimeDigitized > DateTime)
  const parsedDate =
    parseExifDate(
      rawDateTimeOriginal,
      rawOffsetTimeOriginal ?? rawOffsetTime,
      rawSubSecTimeOriginal
    ) ??
    parseExifDate(
      rawDateTimeDigitized,
      rawOffsetTimeDigitized ?? rawOffsetTime,
      rawSubSecTimeDigitized
    ) ??
    parseExifDate(rawDateTime, rawOffsetTime, rawSubSecTime);

  if (parsedDate) {
    result.creationTime = parsedDate.iso;
    result.creationTimeHasTz = parsedDate.hasTz;
  }

  // GPS SubIFD
  if (gpsIfdPointer > 0) {
    const gps: {
      latRef: string;
      lonRef: string;
      latVals?: number[];
      lonVals?: number[];
      altRef: number;
      altVal?: number;
      imgDir?: number;
      timeVals?: number[];
      dateStamp?: string;
    } = {
      latRef: 'N',
      lonRef: 'E',
      altRef: 0,
    };

    readIfd(gpsIfdPointer, (tag, _type, count, valOff) => {
      if (tag === 0x0001) gps.latRef = readAscii(view, valOff, count) || 'N';
      else if (tag === 0x0002 && count >= 3) {
        gps.latVals = [
          readRational(view, valOff, le),
          readRational(view, valOff + 8, le),
          readRational(view, valOff + 16, le),
        ];
      } else if (tag === 0x0003) gps.lonRef = readAscii(view, valOff, count) || 'E';
      else if (tag === 0x0004 && count >= 3) {
        gps.lonVals = [
          readRational(view, valOff, le),
          readRational(view, valOff + 8, le),
          readRational(view, valOff + 16, le),
        ];
      } else if (tag === 0x0005) {
        gps.altRef = view.getUint8(valOff);
      } else if (tag === 0x0006) {
        const v = readRational(view, valOff, le);
        if (Number.isFinite(v)) gps.altVal = v;
      } else if (tag === 0x0007 && count >= 3) {
        // GPSTimeStamp (UTC hours, minutes, seconds)
        gps.timeVals = [
          readRational(view, valOff, le),
          readRational(view, valOff + 8, le),
          readRational(view, valOff + 16, le),
        ];
      } else if (tag === 0x0011) {
        // GPSImgDirection
        const dir = readRational(view, valOff, le);
        if (Number.isFinite(dir) && dir >= 0 && dir <= 360) gps.imgDir = dir;
      } else if (tag === 0x001d) {
        // GPSDateStamp ("YYYY:MM:DD" UTC)
        gps.dateStamp = readAscii(view, valOff, count);
      }
    });

    if (gps.latVals && gps.lonVals && gps.latVals.every(Number.isFinite) && gps.lonVals.every(Number.isFinite)) {
      const lat = dmsToDecimal(gps.latVals[0], gps.latVals[1], gps.latVals[2], gps.latRef);
      const lon = dmsToDecimal(gps.lonVals[0], gps.lonVals[1], gps.lonVals[2], gps.lonRef);
      const alt = gps.altVal !== undefined ? (gps.altRef === 1 ? -gps.altVal : gps.altVal) : 0;
      if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat !== 0 || lon !== 0)) {
        result.location = { lat, lon, alt };
      }
    }

    if (gps.imgDir !== undefined) {
      result.headingDeg = Number(gps.imgDir.toFixed(1));
    }

    const gpsUtc = parseGpsUtcDateTime(gps.dateStamp, gps.timeVals);
    if (gpsUtc) {
      result.gpsUtcTime = gpsUtc;
      if (!result.creationTime) {
        result.creationTime = gpsUtc;
        result.creationTimeHasTz = true;
      }
    }
  }

  return result;
}

/**
 * Reads only the first 256 KB of a JPEG image to extract EXIF metadata rapidly.
 */
export async function extractPhotoExif(file: Blob): Promise<ExifPhotoMetadata> {
  const head = await file.slice(0, Math.min(file.size, 256 * 1024)).arrayBuffer();
  return parseJpegExifBuffer(head);
}
