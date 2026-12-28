import type { GeoPoint } from '../types';

export interface ExifPhotoMetadata {
  location?: GeoPoint;
  headingDeg?: number; // GPSImgDirection (0..360)
  hfovDeg?: number; // Derived from FocalLengthIn35mmFilm if present (landscape default before dims known)
  focalLength35mm?: number;
  digitalZoomRatio?: number;
  creationTime?: string;
  cameraModel?: string;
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

function parseExifDate(raw: string): string | undefined {
  // Format: "YYYY:MM:DD HH:MM:SS"
  const m = raw.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return undefined;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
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
 * timestamp (DateTimeOriginal), camera model, and 35mm focal length -> HFOV.
 */
export function parseJpegExifBuffer(buffer: ArrayBuffer): ExifPhotoMetadata {
  const view = new DataView(buffer);
  if (view.byteLength < 12 || view.getUint16(0) !== 0xffd8) {
    return {};
  }

  let offset = 2;
  let tiffStart = -1;

  // Locate APP1 (0xFFE1) segment containing "Exif\0\0"
  while (offset + 4 <= view.byteLength) {
    if (view.getUint8(offset) !== 0xff) break;
    const marker = view.getUint8(offset + 1);
    if (marker === 0xda || marker === 0xd9) break; // SOS / EOI
    const segLen = view.getUint16(offset + 2);
    if (segLen < 2 || offset + 2 + segLen > view.byteLength) break;

    if (marker === 0xe1 && segLen >= 10) {
      const header = readAscii(view, offset + 4, 4);
      if (header === 'Exif' && view.getUint16(offset + 8) === 0x0000) {
        tiffStart = offset + 10;
        break;
      }
    }
    offset += 2 + segLen;
  }

  if (tiffStart < 0 || tiffStart + 8 > view.byteLength) {
    return {};
  }

  const byteOrder = view.getUint16(tiffStart);
  const le = byteOrder === 0x4949; // 'II' = little endian, 'MM' = big endian
  if (!le && byteOrder !== 0x4d4d) return {};

  const firstIfdOffset = view.getUint32(tiffStart + 4, le);
  const result: ExifPhotoMetadata = {};

  let exifIfdPointer = 0;
  let gpsIfdPointer = 0;
  let make = '';
  let model = '';
  let fallbackDate: string | undefined;

  const readIfd = (ifdRelOffset: number, visitor: (tag: number, type: number, count: number, valueOffset: number) => void) => {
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
    else if (tag === 0x0132) fallbackDate = parseExifDate(readAscii(view, valOff, count));
    else if (tag === 0x8769) exifIfdPointer = view.getUint32(valOff, le);
    else if (tag === 0x8825) gpsIfdPointer = view.getUint32(valOff, le);
  });

  if (model) {
    result.cameraModel = make && !model.toLowerCase().startsWith(make.toLowerCase()) ? `${make} ${model}` : model;
  }

  // Exif SubIFD
  if (exifIfdPointer > 0) {
    readIfd(exifIfdPointer, (tag, _type, count, valOff) => {
      if (tag === 0x9003) {
        // DateTimeOriginal
        result.creationTime = parseExifDate(readAscii(view, valOff, count)) ?? result.creationTime;
      } else if (tag === 0x9004 && !result.creationTime) {
        result.creationTime = parseExifDate(readAscii(view, valOff, count));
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

  if (!result.creationTime && fallbackDate) {
    result.creationTime = fallbackDate;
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
      } else if (tag === 0x0011) {
        // GPSImgDirection
        const dir = readRational(view, valOff, le);
        if (Number.isFinite(dir) && dir >= 0 && dir <= 360) gps.imgDir = dir;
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
