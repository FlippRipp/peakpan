import { describe, expect, it } from 'vitest';
import {
  computeLookAngles,
  evaluateCameraPose,
  findBestTimeForAzimuth,
  projectDirectionToScreen,
  solveSinglePointCalibration,
  unprojectScreenToDirection,
} from '../geo';
import { parseIso6709, parseMp4MoovBuffer } from '../mp4Metadata';
import {
  computeHorizontalFovDeg,
  defaultVideoHfovDeg,
  parseJpegExifBuffer,
  parsePixelFilenameUtc,
  resolveCaptureTimestamp,
} from '../exifMetadata';
import { checkLineOfSight, computeHorizonProfile, createGranCanariaSyntheticDem } from '../dem';
import { estimateFrameShift } from '../motionTracker';
import {
  assessSkylineForAutoAlign,
  extractSkylineWithWeights,
  matchMultiFrameVideoSkyline,
  matchSkylineToHorizon,
  sampleHorizonElevation,
} from '../skylineMatcher';
import {
  compareViewpointsChronologically,
  createGranCanariaDemoTrailGraph,
  projectPointOntoProfile,
  reconstructHikeRoute,
} from '../trailRouter';
import { buildReplayTimeline, evaluateReplayFrame } from '../replayTimeline';
import { repairBrokenGpsStops, snapInferredStopsToTrails } from '../gpsSanitizer';
import { buildSavedHikeRecord } from '../savedHikes';
import { GRAN_CANARIA_DEMO_VIEWPOINTS } from '../../demo/granCanariaDemo';
import type { VideoCalibration, Viewpoint } from '../../types';

describe('geodesy & 3D rectilinear camera projection', () => {
  it('computes accurate bearing and distance from Roque Nublo to Pico de las Nieves', () => {
    const roqueNublo = { lat: 27.9685, lon: -15.6114, alt: 1813 };
    const picoNieves = { lat: 27.9619, lon: -15.5718, alt: 1949 };

    const angles = computeLookAngles(roqueNublo, picoNieves);
    expect(angles.horizontalDistanceM).toBeGreaterThan(3800);
    expect(angles.horizontalDistanceM).toBeLessThan(4100);
    expect(angles.azimuthDeg).toBeGreaterThan(95);
    expect(angles.azimuthDeg).toBeLessThan(106);
    expect(angles.elevationDeg).toBeGreaterThan(1.5);
    expect(angles.elevationDeg).toBeLessThan(2.5);
  });

  it('round-trips projectDirectionToScreen and unprojectScreenToDirection accurately', () => {
    const pose = {
      yawDeg: 112.5,
      pitchDeg: -3.2,
      rollDeg: 1.8,
      hfovDeg: 67,
      aspectRatio: 16 / 9,
    };
    const proj = projectDirectionToScreen(128.4, 4.1, pose);
    expect(proj.inFront).toBe(true);
    expect(proj.inFrame).toBe(true);

    const inv = unprojectScreenToDirection(proj.x, proj.y, pose);
    expect(inv.azimuthDeg).toBeCloseTo(128.4, 3);
    expect(inv.elevationDeg).toBeCloseTo(4.1, 3);
  });

  it('solves single-point landmark calibration so clicked pixel snaps to target peak', () => {
    const cal: VideoCalibration = {
      startYawDeg: 90,
      basePitchDeg: 0,
      rollDeg: 0,
      hfovDeg: 67,
      panRateScale: 1,
      linearSweepDeg: 100,
      keyframes: [],
      calibratedBy: 'default',
    };
    const pose = evaluateCameraPose(cal, 5, 10, 16 / 9);
    const patch = solveSinglePointCalibration(cal, pose, 0.5, 0.5, 152.5, 3.0);
    expect(patch.startYawDeg).toBeCloseTo(102.5, 2);
    expect(patch.basePitchDeg).toBeCloseTo(3.0, 2);
  });

  it('finds best timestamp looking toward a target azimuth', () => {
    const cal: VideoCalibration = {
      startYawDeg: 100,
      basePitchDeg: 0,
      rollDeg: 0,
      hfovDeg: 67,
      panRateScale: 1,
      linearSweepDeg: 200,
      keyframes: [],
      calibratedBy: 'default',
    };
    const t = findBestTimeForAzimuth(cal, 20, 200);
    expect(t).toBeCloseTo(10, 0);
  });

  it('keeps static photos fixed at their heading with zero pan sweep', () => {
    const photoCal: VideoCalibration = {
      startYawDeg: 214.5,
      basePitchDeg: -2.4,
      rollDeg: 0.5,
      hfovDeg: 73,
      panRateScale: 1,
      linearSweepDeg: 0,
      keyframes: [],
      calibratedBy: 'exif-compass',
    };
    const p0 = evaluateCameraPose(photoCal, 0, 1, 4 / 3);
    const pMid = evaluateCameraPose(photoCal, 0.5, 1, 4 / 3);
    const pEnd = evaluateCameraPose(photoCal, 1, 1, 4 / 3);
    expect(p0.yawDeg).toBeCloseTo(214.5, 4);
    expect(pMid.yawDeg).toBeCloseTo(214.5, 4);
    expect(pEnd.yawDeg).toBeCloseTo(214.5, 4);
    expect(pMid.pitchDeg).toBeCloseTo(-2.4, 4);
  });

  it('syncs video camera direction smoothly across optically tracked keyframes', () => {
    const videoCal: VideoCalibration = {
      startYawDeg: 350,
      basePitchDeg: -1,
      rollDeg: 0,
      hfovDeg: 67,
      panRateScale: 1,
      linearSweepDeg: 0,
      keyframes: [
        { timeSec: 0, deltaYawDeg: 0, deltaPitchDeg: 0 },
        { timeSec: 2, deltaYawDeg: 20, deltaPitchDeg: 3 },
        { timeSec: 4, deltaYawDeg: 50, deltaPitchDeg: -1 },
      ],
      calibratedBy: 'skyline',
    };
    const p1 = evaluateCameraPose(videoCal, 1, 4, 16 / 9);
    expect(p1.yawDeg).toBeCloseTo(0, 3); // 350 + 10 wraps cleanly to 0°
    expect(p1.pitchDeg).toBeCloseTo(0.5, 3);

    const p3 = evaluateCameraPose(videoCal, 3, 4, 16 / 9);
    expect(p3.yawDeg).toBeCloseTo(25, 3); // 350 + 35 = 385 -> 25°
    expect(p3.pitchDeg).toBeCloseTo(0, 3);
  });
});

describe('Pixel MP4 GPS & JPEG EXIF parsers', () => {
  it('parses ISO 6709 GPS coordinates with and without altitude', () => {
    const withAlt = parseIso6709('+27.9685-015.6114+1813.5/');
    expect(withAlt).toEqual({ lat: 27.9685, lon: -15.6114, alt: 1813.5 });

    const noAlt = parseIso6709('+27.9619-015.5718/');
    expect(noAlt).toEqual({ lat: 27.9619, lon: -15.5718, alt: 0 });
  });

  it('extracts ©xyz GPS atom from a synthetic QuickTime/Pixel moov box', () => {
    const coordStr = '+27.9685-015.6114+1813.0/';
    const strBytes = new TextEncoder().encode(coordStr);
    const xyzSize = 8 + 4 + strBytes.length;
    const udtaSize = 8 + xyzSize;
    const moovSize = 8 + udtaSize;

    const buf = new ArrayBuffer(moovSize);
    const view = new DataView(buf);
    const u8 = new Uint8Array(buf);

    const writeTag = (off: number, tag: string) => {
      for (let i = 0; i < 4; i++) u8[off + i] = tag.charCodeAt(i);
    };

    view.setUint32(0, moovSize);
    writeTag(4, 'moov');
    view.setUint32(8, udtaSize);
    writeTag(12, 'udta');
    view.setUint32(16, xyzSize);
    u8[20] = 0xa9;
    u8[21] = 'x'.charCodeAt(0);
    u8[22] = 'y'.charCodeAt(0);
    u8[23] = 'z'.charCodeAt(0);
    view.setUint16(24, strBytes.length);
    view.setUint16(26, 0x15c7);
    u8.set(strBytes, 28);

    const meta = parseMp4MoovBuffer(buf);
    expect(meta.location).toEqual({ lat: 27.9685, lon: -15.6114, alt: 1813 });
  });

  it('extracts GPS, altitude, compass direction, timestamp, and 35mm FOV from synthetic JPEG EXIF', () => {
    // Construct a minimal little-endian JPEG with APP1 Exif header + IFD0 + ExifIFD + GPSIFD
    const buf = new ArrayBuffer(512);
    const view = new DataView(buf);
    const u8 = new Uint8Array(buf);

    // JPEG SOI + APP1
    view.setUint16(0, 0xffd8);
    view.setUint16(2, 0xffe1);
    view.setUint16(4, 480);
    u8.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 6); // "Exif\0\0"

    const tiff = 12;
    view.setUint16(tiff, 0x4949); // little-endian "II"
    view.setUint16(tiff + 2, 42, true);
    view.setUint32(tiff + 4, 8, true); // IFD0 at offset 8

    // IFD0: 2 entries (ExifIFD pointer @ 60, GPSIFD pointer @ 120)
    const ifd0 = tiff + 8;
    view.setUint16(ifd0, 2, true);
    // Entry 0: ExifIFD (0x8769)
    view.setUint16(ifd0 + 2, 0x8769, true);
    view.setUint16(ifd0 + 4, 4, true);
    view.setUint32(ifd0 + 6, 1, true);
    view.setUint32(ifd0 + 10, 60, true);
    // Entry 1: GPSIFD (0x8825)
    view.setUint16(ifd0 + 14, 0x8825, true);
    view.setUint16(ifd0 + 16, 4, true);
    view.setUint32(ifd0 + 18, 1, true);
    view.setUint32(ifd0 + 22, 120, true);

    // ExifIFD at tiff + 60: DateTimeOriginal (0x9003) + FocalLengthIn35mmFilm (0xa405 = 24mm)
    const exifIfd = tiff + 60;
    view.setUint16(exifIfd, 2, true);
    view.setUint16(exifIfd + 2, 0x9003, true);
    view.setUint16(exifIfd + 4, 2, true);
    view.setUint32(exifIfd + 6, 20, true);
    view.setUint32(exifIfd + 10, 260, true); // string at tiff + 260
    const dtBytes = new TextEncoder().encode('2026:12:27 11:30:00\0');
    u8.set(dtBytes, tiff + 260);

    view.setUint16(exifIfd + 14, 0xa405, true);
    view.setUint16(exifIfd + 16, 3, true);
    view.setUint32(exifIfd + 18, 1, true);
    view.setUint16(exifIfd + 22, 24, true);

    // GPSIFD at tiff + 120: LatRef='N', Lat=27°58'06", LonRef='W', Lon=15°36'41", Alt=1813m, ImgDir=105.5°
    const gpsIfd = tiff + 120;
    view.setUint16(gpsIfd, 6, true);
    let e = gpsIfd + 2;
    const writeEntry = (tag: number, type: number, count: number, valOrOff: number) => {
      view.setUint16(e, tag, true);
      view.setUint16(e + 2, type, true);
      view.setUint32(e + 4, count, true);
      view.setUint32(e + 8, valOrOff, true);
      e += 12;
    };
    const writeRat = (relOff: number, num: number, den: number) => {
      view.setUint32(tiff + relOff, num, true);
      view.setUint32(tiff + relOff + 4, den, true);
    };

    writeEntry(0x0001, 2, 2, 0x004e); // 'N\0'
    writeEntry(0x0002, 5, 3, 300); // lat rationals
    writeEntry(0x0003, 2, 2, 0x0057); // 'W\0'
    writeEntry(0x0004, 5, 3, 324); // lon rationals
    writeEntry(0x0006, 5, 1, 348); // alt rational
    writeEntry(0x0011, 5, 1, 356); // GPSImgDirection rational

    writeRat(300, 27, 1);
    writeRat(308, 58, 1);
    writeRat(316, 66, 10); // 6.6" -> ~27.9685
    writeRat(324, 15, 1);
    writeRat(332, 36, 1);
    writeRat(340, 410, 10); // 41.0" -> ~-15.6114
    writeRat(348, 1813, 1);
    writeRat(356, 1055, 10);

    const parsed = parseJpegExifBuffer(buf);
    expect(parsed.location).toBeDefined();
    expect(parsed.location!.lat).toBeCloseTo(27.9685, 3);
    expect(parsed.location!.lon).toBeCloseTo(-15.6114, 3);
    expect(parsed.location!.alt).toBeCloseTo(1813, 1);
    expect(parsed.headingDeg).toBeCloseTo(105.5, 1);
    expect(parsed.focalLength35mm).toBe(24);
    expect(parsed.hfovDeg).toBeCloseTo(73.7, 0);
    expect(parsed.creationTime).toBe('2026-12-27T11:30:00.000Z');
  });
});

describe('DEM horizon synthesis, line-of-sight, skyline matcher & trail router', () => {
  it('computes 360° horizon and recovers true camera heading from a synthetic skyline', () => {
    const dem = createGranCanariaSyntheticDem();
    const roqueNublo = { lat: 27.9685, lon: -15.6114, alt: 1813 };
    const profile = computeHorizonProfile(dem, roqueNublo, 1.7, { stepDeg: 0.5, maxDistanceM: 32000 });
    expect(profile.elevationsDeg.length).toBe(720);

    const trueYaw = 104;
    const truePitch = -1.5;
    const hfov = 67;
    const aspect = 16 / 9;
    const cols = 72;
    const tanH = Math.tan(((hfov * 0.5) * Math.PI) / 180);
    const tanV = tanH / aspect;

    const skylineNormY = new Float32Array(cols);
    for (let c = 0; c < cols; c++) {
      const nx = (c + 0.5) / cols;
      const rx = (nx - 0.5) * 2 * tanH;
      const relAz = (Math.atan(rx) * 180) / Math.PI;
      const demEl = sampleHorizonElevation(profile, trueYaw + relAz);
      const obsEl = demEl - truePitch;
      const ry = Math.tan((obsEl * Math.PI) / 180) * Math.hypot(1, rx);
      skylineNormY[c] = 0.5 - ry / (2 * tanV);
    }

    const match = matchSkylineToHorizon(skylineNormY, profile, { hfovDeg: hfov, aspectRatio: aspect });
    expect(Math.abs(match.startYawDeg - trueYaw)).toBeLessThan(1.0);
    expect(Math.abs(match.basePitchDeg - truePitch)).toBeLessThan(0.5);
    expect(match.confidence).toBeGreaterThan(0.6);
  });

  it('computes accurate orientation- and digital-zoom-aware HFOV for Pixel photos & portrait videos', () => {
    // 4:3 landscape 24mm equiv (no digital zoom)
    const wideLandscape = computeHorizontalFovDeg(24, 8160, 6128, 1);
    expect(wideLandscape).toBeCloseTo(71.6, 0);

    // 3:4 portrait 105mm telephoto with 1.49x Pixel digital zoom
    const telePortraitZoom = computeHorizontalFovDeg(105, 6128, 8160, 1.49);
    expect(telePortraitZoom).toBeGreaterThan(9.0);
    expect(telePortraitZoom).toBeLessThan(10.2);

    // Portrait 9:16 video vs landscape 16:9 video
    const portraitVid = defaultVideoHfovDeg(1080, 1920);
    const landscapeVid = defaultVideoHfovDeg(1920, 1080);
    expect(portraitVid).toBeGreaterThan(39);
    expect(portraitVid).toBeLessThan(45);
    expect(landscapeVid).toBeGreaterThan(66);
    expect(landscapeVid).toBeLessThan(75);
  });

  it('recovers heading, pitch, and panRateScale from a multi-frame portrait pan video', () => {
    const dem = createGranCanariaSyntheticDem();
    const roqueNublo = { lat: 27.9685, lon: -15.6114, alt: 1813 };
    const profile = computeHorizonProfile(dem, roqueNublo, 1.7, { stepDeg: 0.25, maxDistanceM: 32000 });

    const trueStartYaw = 68;
    const truePitch = -2.2;
    const trueScale = 1.16;
    const hfov = 42;
    const aspect = 9 / 16;
    const tanH = Math.tan(((hfov * 0.5) * Math.PI) / 180);
    const tanV = tanH / aspect;
    const cols = 64;

    const samples = [0, 22, 46, 70, 96, 120].map((rawDeltaYaw, idx) => {
      const skylineNormY = new Float32Array(cols);
      const weights = new Float32Array(cols).fill(1);
      const trueYaw = trueStartYaw + rawDeltaYaw * trueScale;
      for (let c = 0; c < cols; c++) {
        const nx = (c + 0.5) / cols;
        const rx = (nx - 0.5) * 2 * tanH;
        const relAz = (Math.atan(rx) * 180) / Math.PI;
        const demEl = sampleHorizonElevation(profile, trueYaw + relAz);
        const obsEl = demEl - truePitch;
        const ry = Math.tan((obsEl * Math.PI) / 180) * Math.hypot(1, rx);
        skylineNormY[c] = 0.5 - ry / (2 * tanV);
      }
      return {
        timeSec: idx * 2,
        deltaYawDeg: rawDeltaYaw,
        deltaPitchDeg: 0,
        skylineNormY,
        weights,
      };
    });

    const match = matchMultiFrameVideoSkyline(samples, profile, { hfovDeg: hfov, aspectRatio: aspect });
    expect(Math.abs(match.startYawDeg - trueStartYaw)).toBeLessThan(1.5);
    expect(Math.abs(match.basePitchDeg - truePitch)).toBeLessThan(0.8);
    expect(Math.abs(match.panRateScale - trueScale)).toBeLessThan(0.05);
    expect(match.confidence).toBeGreaterThan(0.65);
  });

  it('checks line-of-sight between Roque Nublo and Pico de las Nieves', () => {
    const dem = createGranCanariaSyntheticDem();
    const roqueNublo = { lat: 27.9685, lon: -15.6114, alt: 1813 };
    const picoNieves = { lat: 27.9619, lon: -15.5718, alt: 1949 };
    const los = checkLineOfSight(dem, roqueNublo, 1.7, picoNieves);
    expect(los.visible).toBe(true);
  });

  it('reconstructs walked Gran Canaria hiking route via A* and computes distance & total vertical traversed', () => {
    const dem = createGranCanariaSyntheticDem();
    const graph = createGranCanariaDemoTrailGraph();
    const route = reconstructHikeRoute(GRAN_CANARIA_DEMO_VIEWPOINTS, graph, dem, { snapToTrails: true });

    expect(route.orderedViewpointIds).toHaveLength(4);
    expect(route.legs).toHaveLength(3);
    expect(route.stats.matchedTrailLegs).toBe(3);
    expect(route.stats.totalDistanceM).toBeGreaterThan(12000);
    expect(route.stats.ascentM).toBeGreaterThan(400);
    expect(route.stats.descentM).toBeGreaterThan(400);
    expect(route.stats.totalVerticalM).toBe(route.stats.ascentM + route.stats.descentM);
    expect(route.stats.stopMarkers).toHaveLength(4);
  });

  it('tracks synthetic horizontal pan shift in grayscale frames', () => {
    const w = 160;
    const h = 90;
    const prev = new Float32Array(w * h);
    const curr = new Float32Array(w * h);
    const shiftPx = 9;

    const pattern = (x: number, y: number) =>
      Math.sin(x * 0.17 + y * 0.09) * 60 + Math.cos(x * 0.31 - y * 0.14) * 40 + 120;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        prev[y * w + x] = pattern(x, y);
        curr[y * w + x] = pattern(x + shiftPx, y);
      }
    }

    const est = estimateFrameShift(prev, curr, w, h, 24, 6);
    expect(est.dx).toBeCloseTo(shiftPx, 0);
    expect(Math.abs(est.dy)).toBeLessThanOrEqual(1);
    expect(est.score).toBeGreaterThan(0.95);
  });

  it('converts EXIF DateTimeOriginal + OffsetTimeOriginal (+01:00) + SubSecTimeOriginal to exact UTC', () => {
    // Build minimal little-endian JPEG APP1 EXIF with IFD0 -> ExifIFD containing 0x9003, 0x9011, 0x9291
    const buf = new ArrayBuffer(512);
    const view = new DataView(buf);
    const bytes = new Uint8Array(buf);
    const writeAscii = (off: number, s: string) => {
      for (let i = 0; i < s.length; i++) bytes[off + i] = s.charCodeAt(i);
      bytes[off + s.length] = 0;
    };

    // SOI + APP1 marker + len + "Exif\0\0"
    view.setUint16(0, 0xffd8);
    view.setUint16(2, 0xffe1);
    view.setUint16(4, 300);
    writeAscii(6, 'Exif');
    bytes[10] = 0;
    bytes[11] = 0;

    const tiff = 12;
    view.setUint16(tiff, 0x4949); // II little endian
    view.setUint16(tiff + 2, 42, true);
    view.setUint32(tiff + 4, 8, true); // IFD0 offset = 8

    // IFD0 at tiff + 8: 1 entry -> ExifIFDPointer (0x8769) at tiff + 40
    view.setUint16(tiff + 8, 1, true);
    view.setUint16(tiff + 10, 0x8769, true);
    view.setUint16(tiff + 12, 4, true); // LONG
    view.setUint32(tiff + 14, 1, true);
    view.setUint32(tiff + 18, 40, true);

    // ExifIFD at tiff + 40: 3 entries
    view.setUint16(tiff + 40, 3, true);
    // Entry 0: DateTimeOriginal (0x9003) -> "2026:12:27 13:00:08\0" at tiff + 120 (len 20)
    view.setUint16(tiff + 42, 0x9003, true);
    view.setUint16(tiff + 44, 2, true);
    view.setUint32(tiff + 46, 20, true);
    view.setUint32(tiff + 50, 120, true);
    writeAscii(tiff + 120, '2026:12:27 13:00:08');

    // Entry 1: OffsetTimeOriginal (0x9011) -> "+01:00\0" at tiff + 150 (len 7)
    view.setUint16(tiff + 54, 0x9011, true);
    view.setUint16(tiff + 56, 2, true);
    view.setUint32(tiff + 58, 7, true);
    view.setUint32(tiff + 62, 150, true);
    writeAscii(tiff + 150, '+01:00');

    // Entry 2: SubSecTimeOriginal (0x9291) -> "372\0" inline (len 4)
    view.setUint16(tiff + 66, 0x9291, true);
    view.setUint16(tiff + 68, 2, true);
    view.setUint32(tiff + 70, 4, true);
    writeAscii(tiff + 74, '372');

    const meta = parseJpegExifBuffer(buf);
    expect(meta.creationTimeHasTz).toBe(true);
    expect(meta.creationTime).toBe('2026-12-27T12:00:08.372Z');
  });

  it('interleaves Pixel videos and photos chronologically regardless of local timezone or mtime', () => {
    expect(parsePixelFilenameUtc('PXL_20261227_120008372.jpg')).toBe('2026-12-27T12:00:08.372Z');

    // Video 11:36:08 UTC (mvhd recorded at end 11:36:13Z)
    const tVid1 = resolveCaptureTimestamp({
      kind: 'video',
      fileName: 'PXL_20261227_113608257.mp4',
      mp4CreationTime: '2026-12-27T11:36:13.000Z',
      fallbackMs: Date.parse('2026-12-28T10:00:00Z'), // later copy mtime
    });
    // Photo 12:00:08 UTC (taken with EXIF OffsetTimeOriginal +01:00 -> already converted to 12:00:08.372Z)
    const tPhoto1 = resolveCaptureTimestamp({
      kind: 'photo',
      fileName: 'PXL_20261227_120008372.jpg',
      exifCreationTime: '2026-12-27T12:00:08.372Z',
      exifHasTz: true,
      fallbackMs: Date.parse('2026-12-28T09:00:00Z'),
    });
    // Photo 12:01:58 UTC whose EXIF lacked OffsetTimeOriginal (misread as 13:01:58Z local) -> PXL_ UTC wins!
    const tPhoto2 = resolveCaptureTimestamp({
      kind: 'photo',
      fileName: 'PXL_20261227_120158925.jpg',
      exifCreationTime: '2026-12-27T13:01:58.000Z',
      exifHasTz: false,
    });
    // Video 12:12:24 UTC
    const tVid2 = resolveCaptureTimestamp({
      kind: 'video',
      fileName: 'PXL_20261227_121224788.mp4',
      mp4CreationTime: '2026-12-27T12:12:33.000Z',
    });

    expect(tVid1).toBe('2026-12-27T11:36:08.257Z');
    expect(tPhoto1).toBe('2026-12-27T12:00:08.372Z');
    expect(tPhoto2).toBe('2026-12-27T12:01:58.925Z');
    expect(tVid2).toBe('2026-12-27T12:12:24.788Z');
    expect(Date.parse(tVid1)).toBeLessThan(Date.parse(tPhoto1));
    expect(Date.parse(tPhoto1)).toBeLessThan(Date.parse(tPhoto2));
    expect(Date.parse(tPhoto2)).toBeLessThan(Date.parse(tVid2));
  });

  it('orders hike stops chronologically and excludes unplaced GPS-less stops from trail legs', () => {
    const dem = createGranCanariaSyntheticDem();
    const graph = createGranCanariaDemoTrailGraph();
    const base = GRAN_CANARIA_DEMO_VIEWPOINTS;

    const unplaced: Viewpoint = {
      ...base[0],
      id: 'vp-unplaced',
      name: 'No GPS photo',
      location: { lat: 27.9685, lon: -15.6114, alt: 1813 },
      recordedAt: '2026-12-27T12:00:00Z',
      gpsSource: 'unplaced',
    };

    // Pass stops deliberately shuffled + with an unplaced stop in the middle
    const shuffled = [base[3], unplaced, base[1], base[0], base[2]];
    const sorted = [...shuffled].sort(compareViewpointsChronologically);
    expect(sorted.map((v) => v.id)).toEqual([
      base[0].id,
      base[1].id,
      'vp-unplaced',
      base[2].id,
      base[3].id,
    ]);

    const route = reconstructHikeRoute(shuffled, graph, dem, { snapToTrails: true });
    expect(route.orderedViewpointIds).toEqual([base[0].id, base[1].id, base[2].id, base[3].id]);
    expect(route.legs).toHaveLength(3);
  });

  it('builds cinematic replay timeline with <15m clustering, pure full-bleed HUD fadeout, and video end-orientation zoom-out', () => {
    const dem = createGranCanariaSyntheticDem();
    const graph = createGranCanariaDemoTrailGraph();
    const base = GRAN_CANARIA_DEMO_VIEWPOINTS;

    // Stop 1 (photo at 40 deg) and Stop 2 (video 6m away panning 60 deg -> 170 deg) form one <15m cluster;
    // Stop 3 is far along the trail so it triggers travel -> zoom-in -> media -> zoom-out -> finale.
    const stop1: Viewpoint = {
      ...base[0],
      id: 'rp-1',
      source: 'photo',
      durationSec: 1,
      recordedAt: '2026-12-27T11:00:00Z',
      calibration: { ...base[0].calibration, startYawDeg: 40, linearSweepDeg: 0, keyframes: [] },
    };
    const stop2: Viewpoint = {
      ...base[0],
      id: 'rp-2',
      source: 'video',
      durationSec: 6,
      location: {
        lat: base[0].location.lat + 0.00005, // ~5.5 m north -> inside 15m cluster
        lon: base[0].location.lon,
        alt: base[0].location.alt,
      },
      recordedAt: '2026-12-27T11:01:00Z',
      calibration: {
        ...base[0].calibration,
        startYawDeg: 60,
        linearSweepDeg: 110, // ends at 170 deg!
        panRateScale: 1,
        keyframes: [],
      },
    };
    const stop3: Viewpoint = {
      ...base[1],
      id: 'rp-3',
      source: 'photo',
      durationSec: 1,
      recordedAt: '2026-12-27T11:45:00Z',
      calibration: { ...base[1].calibration, startYawDeg: 250, linearSweepDeg: 0, keyframes: [] },
    };

    const stops = [stop1, stop2, stop3];
    const route = reconstructHikeRoute(stops, graph, dem, { snapToTrails: true });
    const plan = buildReplayTimeline(stops, route);

    // Stop 1 & Stop 2 (<15m apart) merge into cluster 0; Stop 3 is cluster 1
    expect(plan.clusters).toHaveLength(2);
    expect(plan.clusters[0].stops.map((s) => s.viewpoint.id)).toEqual(['rp-1', 'rp-2']);
    expect(plan.clusters[0].entryStop.startYawDeg).toBeCloseTo(40, 1);
    expect(plan.clusters[0].exitStop.endYawDeg).toBeCloseTo(170, 1);

    // During zoom-in on cluster 0, virtual camera dives right down to stop1's exact GPS location & rotation
    const zoomIn0 = plan.segments.find((s) => s.id === 'zoom-in-0')!;
    const fZoomInEnd = evaluateReplayFrame(plan, zoomIn0.endSec - 0.005);
    expect(fZoomInEnd.camera.eyeLat).toBeCloseTo(stop1.location.lat, 4);
    expect(fZoomInEnd.camera.eyeLon).toBeCloseTo(stop1.location.lon, 4);
    expect(fZoomInEnd.camera.firstPersonWeight).toBeGreaterThan(0.95);
    expect(fZoomInEnd.camera.pitch).toBeCloseTo(90 + stop1.calibration.basePitchDeg, 0);
    expect(fZoomInEnd.camera.bearing).toBeCloseTo(40, 0);
    expect(fZoomInEnd.fovCone.visible).toBe(true);
    expect(fZoomInEnd.hud.opacity).toBeLessThan(0.1);

    // During cluster 0 second shot (video rp-2), HUD is completely faded out & crossfade occurs directly
    const media01 = plan.segments.find((s) => s.id === 'media-0-1')!;
    const fCrossfade = evaluateReplayFrame(plan, media01.startSec + 0.15);
    expect(fCrossfade.hud.opacity).toBe(0);
    expect(fCrossfade.media.prevStop?.viewpoint.id).toBe('rp-1');
    expect(fCrossfade.media.activeStop?.viewpoint.id).toBe('rp-2');

    // Start of zoom-out-0 sits at video rp-2's exact GPS location & end orientation (170 deg)
    const zoomOut0 = plan.segments.find((s) => s.id === 'zoom-out-0')!;
    const fZoomOutStart = evaluateReplayFrame(plan, zoomOut0.startSec + 0.05);
    expect(fZoomOutStart.camera.eyeLat).toBeCloseTo(stop2.location.lat, 4);
    expect(fZoomOutStart.camera.eyeLon).toBeCloseTo(stop2.location.lon, 4);
    expect(fZoomOutStart.camera.bearing).toBeCloseTo(170, 0);
    expect(fZoomOutStart.camera.firstPersonWeight).toBeGreaterThan(0.95);
    expect(fZoomOutStart.fovCone.isExitCone).toBe(true);
    expect(fZoomOutStart.fovCone.yawDeg).toBeCloseTo(170, 1);

    // Mid-travel between cluster 0 and cluster 1 has full HUD, aerial gimbal camera (firstPersonWeight = 0)
    const travel1 = plan.segments.find((s) => s.id === 'travel-1')!;
    const fTravelMid = evaluateReplayFrame(plan, (travel1.startSec + travel1.endSec) / 2);
    expect(fTravelMid.camera.firstPersonWeight).toBe(0);
    expect(fTravelMid.camera.eyeAltM).toBeGreaterThan(fTravelMid.camera.groundAltM + 100);
    expect(fTravelMid.hud.opacity).toBe(1);
    expect(fTravelMid.hud.distM).toBeGreaterThan(500);
    expect(fTravelMid.hud.elapsedSec).toBeGreaterThan(600);
    expect(fTravelMid.hud.clockTimeMs).not.toBeNull();

    // End of finale shows summary card at full opacity
    const fEnd = evaluateReplayFrame(plan, plan.totalDurationSec);
    expect(fEnd.phase).toBe('finale');
    expect(fEnd.finaleOpacity).toBe(1);
    expect(fEnd.traveledDistM).toBeCloseTo(plan.totalDistanceM, 0);
  });

  it('detects and repairs broken GPS teleport outliers and snaps inferred stops onto trails', () => {
    const dem = createGranCanariaSyntheticDem();
    const graph = createGranCanariaDemoTrailGraph();
    const base = GRAN_CANARIA_DEMO_VIEWPOINTS;

    // Stop 1 (11:00) & Stop 3 (11:20) are genuine trail stops;
    // Stop 2 (11:10) has a broken stale GPS jump 12 km north (impossible >20 m/s spike!)
    const s1: Viewpoint = {
      ...base[0],
      id: 'gps-1',
      gpsSource: 'exif-metadata',
      recordedAt: '2026-12-27T11:00:00Z',
    };
    const s2Broken: Viewpoint = {
      ...base[0],
      id: 'gps-2-broken',
      gpsSource: 'exif-metadata',
      recordedAt: '2026-12-27T11:10:00Z',
      location: {
        lat: base[0].location.lat + 0.11, // ~12 km away!
        lon: base[0].location.lon + 0.04,
        alt: 300,
      },
    };
    const s3: Viewpoint = {
      ...base[1],
      id: 'gps-3',
      gpsSource: 'exif-metadata',
      recordedAt: '2026-12-27T11:20:00Z',
    };
    const s4Missing: Viewpoint = {
      ...base[1],
      id: 'gps-4-missing',
      gpsSource: 'unplaced',
      recordedAt: '2026-12-27T11:35:00Z',
      location: { lat: 27.9685, lon: -15.6114, alt: 1813 },
    };
    const s5: Viewpoint = {
      ...base[2],
      id: 'gps-5',
      gpsSource: 'mp4-metadata',
      recordedAt: '2026-12-27T11:50:00Z',
    };

    const res = repairBrokenGpsStops([s1, s2Broken, s3, s4Missing, s5], dem);
    expect(res.repairedIds).toEqual(['gps-2-broken']);
    expect(res.inferredUnplacedIds).toEqual(['gps-4-missing']);

    const fixed2 = res.viewpoints.find((v) => v.id === 'gps-2-broken')!;
    expect(fixed2.gpsSource).toBe('inferred');
    // Halfway in time between s1 and s3 -> lat/lon should lie between s1 and s3 (not 12 km north!)
    expect(fixed2.location.lat).toBeCloseTo((s1.location.lat + s3.location.lat) / 2, 3);
    expect(fixed2.location.lon).toBeCloseTo((s1.location.lon + s3.location.lon) / 2, 3);
    expect(fixed2.location.alt).toBeGreaterThan(1000);

    // Snapping inferred stops to the trail graph refines them cleanly onto the walking trail
    const snapped = snapInferredStopsToTrails(res.viewpoints, graph, dem);
    const snapped2 = snapped.find((v) => v.id === 'gps-2-broken')!;
    expect(snapped2.gpsSource).toBe('inferred');
    expect(Math.abs(snapped2.location.lat - fixed2.location.lat)).toBeLessThan(0.05);
  });

  it('serializes Saved Hikes preserving local Termux media links while stripping ephemeral blob URLs', () => {
    const dem = createGranCanariaSyntheticDem();
    const graph = createGranCanariaDemoTrailGraph();
    const base = GRAN_CANARIA_DEMO_VIEWPOINTS;
    const localPhoto: Viewpoint = {
      ...base[0],
      id: 'sv-1',
      source: 'photo',
      imageUrl: '/api/local-media/file?name=PXL_20261227_120008372.jpg',
    };
    const blobVideo: Viewpoint = {
      ...base[1],
      id: 'sv-2',
      source: 'video',
      videoUrl: 'blob:http://localhost:8080/temp-uuid',
    };

    const route = reconstructHikeRoute([localPhoto, blobVideo], graph, dem);
    const record = buildSavedHikeRecord('hike-test-1', 'Roque Nublo Loop', [localPhoto, blobVideo], route);

    expect(record.id).toBe('hike-test-1');
    expect(record.name).toBe('Roque Nublo Loop');
    expect(record.stopCount).toBe(2);
    expect(record.hasLocalMediaLinks).toBe(true);
    expect(record.viewpoints[0].imageUrl).toBe('/api/local-media/file?name=PXL_20261227_120008372.jpg');
    expect(record.viewpoints[1].videoUrl).toBeUndefined();
  });

  it('maintains continuous flowing camera pose and trail distance across all zoom/travel phase seams', () => {
    const dem = createGranCanariaSyntheticDem();
    const graph = createGranCanariaDemoTrailGraph();
    const stops = GRAN_CANARIA_DEMO_VIEWPOINTS;
    const route = reconstructHikeRoute(stops, graph, dem, { snapToTrails: true });
    const plan = buildReplayTimeline(stops, route);

    const wrapAngleDiff = (a: number, b: number) => {
      let d = (b - a) % 360;
      if (d > 180) d -= 360;
      if (d < -180) d += 360;
      return Math.abs(d);
    };

    const seamIds = ['zoom-in-0', 'travel-1', 'zoom-in-1', 'travel-2', 'zoom-in-2', 'finale'];
    for (const segId of seamIds) {
      const seg = plan.segments.find((s) => s.id === segId);
      expect(seg, `segment ${segId} exists`).toBeDefined();
      const t = seg!.startSec;
      const before = evaluateReplayFrame(plan, t - 0.016);
      const after = evaluateReplayFrame(plan, t + 0.016);

      // Trail progress never jumps backward or teleports across a seam
      const dDist = after.traveledDistM - before.traveledDistM;
      expect(dDist, `${segId} dDist non-negative`).toBeGreaterThanOrEqual(-0.01);
      expect(dDist, `${segId} dDist continuous`).toBeLessThan(8);

      // Camera 3D eye pose has zero sudden jump across ±16ms (32ms window)
      expect(Math.abs(after.camera.eyeLat - before.camera.eyeLat), `${segId} lat`).toBeLessThan(0.0005);
      expect(Math.abs(after.camera.eyeLon - before.camera.eyeLon), `${segId} lon`).toBeLessThan(0.0005);
      expect(Math.abs(after.camera.eyeAltM - before.camera.eyeAltM), `${segId} alt`).toBeLessThan(12);
      expect(wrapAngleDiff(before.camera.bearing, after.camera.bearing), `${segId} bearing`).toBeLessThan(5);
      expect(Math.abs(after.camera.pitch - before.camera.pitch), `${segId} pitch`).toBeLessThan(3);
      expect(
        Math.abs(after.camera.firstPersonWeight - before.camera.firstPersonWeight),
        `${segId} fpWeight`
      ).toBeLessThan(0.05);
    }

    // Verify smooth forward glide already starts during the second half of zoom-out-0 before travel-1
    const zoomOut0 = plan.segments.find((s) => s.id === 'zoom-out-0')!;
    const fZoomOutEarly = evaluateReplayFrame(plan, zoomOut0.startSec + 0.2);
    const fZoomOutLate = evaluateReplayFrame(plan, zoomOut0.endSec - 0.05);
    expect(fZoomOutLate.traveledDistM).toBeGreaterThan(fZoomOutEarly.traveledDistM + 20);

    // Verify approach roll-in continues gliding forward during the start of zoom-in-1
    const zoomIn1 = plan.segments.find((s) => s.id === 'zoom-in-1')!;
    const fZoomInStart = evaluateReplayFrame(plan, zoomIn1.startSec + 0.01);
    const fZoomInEnd = evaluateReplayFrame(plan, zoomIn1.endSec - 0.01);
    expect(fZoomInEnd.traveledDistM).toBeGreaterThan(fZoomInStart.traveledDistM + 20);
  });

  it('extracts orientation-adjusted photo and video dimensions directly from JPEG SOF and MP4 tkhd headers', () => {
    // 1. Portrait Pixel JPEG: SOF0 coded 4080x3072 + EXIF Orientation=6 (90 deg CW) -> 3072x4080
    const jpg = new ArrayBuffer(128);
    const jv = new DataView(jpg);
    const jb = new Uint8Array(jpg);
    jv.setUint16(0, 0xffd8); // SOI
    // APP1 Exif (len = 46 -> bytes 2..49)
    jv.setUint16(2, 0xffe1);
    jv.setUint16(4, 46);
    jb.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 6); // "Exif\0\0"
    const tiff = 12;
    jv.setUint16(tiff, 0x4949); // little-endian
    jv.setUint16(tiff + 2, 42, true);
    jv.setUint32(tiff + 4, 8, true); // IFD0 at tiff+8
    jv.setUint16(tiff + 8, 1, true); // 1 entry: Orientation = 6
    jv.setUint16(tiff + 10, 0x0112, true);
    jv.setUint16(tiff + 12, 3, true); // SHORT
    jv.setUint32(tiff + 14, 1, true);
    jv.setUint16(tiff + 18, 6, true);
    // SOF0 marker at offset 50: precision(1) + height(3072) + width(4080)
    jv.setUint16(50, 0xffc0);
    jv.setUint16(52, 11);
    jb[54] = 8;
    jv.setUint16(55, 3072);
    jv.setUint16(57, 4080);

    const exifMeta = parseJpegExifBuffer(jpg);
    expect(exifMeta.width).toBe(3072);
    expect(exifMeta.height).toBe(4080);

    // 2. Portrait Pixel MP4: moov -> trak -> tkhd with coded 1920x1080 and 90 deg rotation matrix (a=0, b=1) -> 1080x1920
    const tkhdLen = 92; // 8-byte box header + 84-byte v0 payload
    const trakLen = 8 + tkhdLen;
    const moovLen = 8 + trakLen;
    const mp4 = new ArrayBuffer(moovLen);
    const mv = new DataView(mp4);
    const mb = new Uint8Array(mp4);
    const putFourCC = (off: number, s: string) => {
      for (let i = 0; i < 4; i++) mb[off + i] = s.charCodeAt(i);
    };
    mv.setUint32(0, moovLen);
    putFourCC(4, 'moov');
    mv.setUint32(8, trakLen);
    putFourCC(12, 'trak');
    mv.setUint32(16, tkhdLen);
    putFourCC(20, 'tkhd');
    // payloadStart = 24; v0 commonStart = 24 + 24 = 48
    const common = 48;
    mv.setInt32(common + 16, 0); // matrix a = 0
    mv.setInt32(common + 20, 65536); // matrix b = 1.0 (90 deg rotation)
    mv.setUint32(common + 52, 1920 * 65536); // coded width = 1920
    mv.setUint32(common + 56, 1080 * 65536); // coded height = 1080

    const mp4Meta = parseMp4MoovBuffer(mp4);
    expect(mp4Meta.width).toBe(1080);
    expect(mp4Meta.height).toBe(1920);
  });

  it('orbits around the path before opposite-facing stops and waits to travel on zoom-out until facing the trail', () => {
    const dem = createGranCanariaSyntheticDem();
    const graph = createGranCanariaDemoTrailGraph();
    const base = GRAN_CANARIA_DEMO_VIEWPOINTS;

    // Leg 0 -> 1 travels ~106 deg (ESE). Make Stop 1 exit facing ~286 deg (180 deg opposite!)
    // and Stop 2 entry facing ~286 deg (180 deg opposite incoming leg 0->1!).
    const stop1: Viewpoint = {
      ...base[0],
      id: 'opp-1',
      source: 'photo',
      durationSec: 1,
      recordedAt: '2026-12-27T11:00:00Z',
      calibration: { ...base[0].calibration, startYawDeg: 286, linearSweepDeg: 0, keyframes: [] },
    };
    const stop2: Viewpoint = {
      ...base[1],
      id: 'opp-2',
      source: 'photo',
      durationSec: 1,
      recordedAt: '2026-12-27T11:45:00Z',
      calibration: { ...base[1].calibration, startYawDeg: 286, linearSweepDeg: 0, keyframes: [] },
    };

    const route = reconstructHikeRoute([stop1, stop2], graph, dem, { snapToTrails: true });
    const plan = buildReplayTimeline([stop1, stop2], route);

    // 1. Angle-adaptive durations give >3.0s for large ~140-180° turns (much calmer than 1.8-2.0s)
    const zoomOut0 = plan.segments.find((s) => s.id === 'zoom-out-0')!;
    const zoomIn1 = plan.segments.find((s) => s.id === 'zoom-in-1')!;
    expect(zoomOut0.endSec - zoomOut0.startSec).toBeGreaterThan(3.0);
    expect(zoomIn1.endSec - zoomIn1.startSec).toBeGreaterThan(3.0);

    // 2. During zoom-out of opposite-facing Stop 1, trail travel stays PAUSED while turning around,
    //    and by the time travel starts, camera bearing is already aligned facing down the outgoing trail!
    const fMidZoomOut = evaluateReplayFrame(
      plan,
      zoomOut0.startSec + (zoomOut0.endSec - zoomOut0.startSec) * 0.6
    );
    expect(fMidZoomOut.traveledDistM).toBeCloseTo(plan.clusters[0].distM, 1);

    const rollStartSec =
      zoomOut0.startSec + (zoomOut0.endSec - zoomOut0.startSec) * plan.clusters[0].exitRollOutStartU;
    const fAtRollStart = evaluateReplayFrame(plan, rollStartSec);
    const outgoingTrailHeading = plan.legRails[1][0].gimbalHeadingDeg;
    const angleDiff = (a: number, b: number) => {
      let d = (b - a) % 360;
      if (d > 180) d -= 360;
      if (d < -180) d += 360;
      return Math.abs(d);
    };
    expect(angleDiff(fAtRollStart.camera.bearing, outgoingTrailHeading)).toBeLessThan(12);

    // 3. Near the end of travel-1 approaching opposite-facing Stop 2, camera has already pre-orbited
    //    around the trail path (>45° turned toward Stop 2) while keeping the camera looking straight at the path!
    const travel1 = plan.segments.find((s) => s.id === 'travel-1')!;
    const fPreOrbitEnd = evaluateReplayFrame(plan, travel1.endSec - 0.02);
    const incomingHeading = plan.legRails[1][plan.legRails[1].length - 1].gimbalHeadingDeg;
    expect(angleDiff(fPreOrbitEnd.camera.bearing, incomingHeading)).toBeGreaterThan(45);
    // Bearing from camera eye to the trail beacon matches camera bearing (trail stays centered on screen!)
    const dLat = fPreOrbitEnd.beacon.lat - fPreOrbitEnd.camera.eyeLat;
    const dLon =
      (fPreOrbitEnd.beacon.lon - fPreOrbitEnd.camera.eyeLon) *
      Math.cos((fPreOrbitEnd.beacon.lat * Math.PI) / 180);
    const eyeToTrailBearing = ((Math.atan2(dLon, dLat) * 180) / Math.PI + 360) % 360;
    expect(angleDiff(fPreOrbitEnd.camera.bearing, eyeToTrailBearing)).toBeLessThan(20);
  });

  it('opens every media stop at the exact closest trail point even when saved stopMarkers have shifted distM', () => {
    const dem = createGranCanariaSyntheticDem();
    const graph = createGranCanariaDemoTrailGraph();
    const stops = GRAN_CANARIA_DEMO_VIEWPOINTS;
    const route = reconstructHikeRoute(stops, graph, dem, { snapToTrails: true });

    // Deliberately perturb intermediate stopMarker distM by +350m (simulating old scale3D drift)
    const driftedRoute = {
      ...route,
      stats: {
        ...route.stats,
        stopMarkers: route.stats.stopMarkers.map((m, idx) =>
          idx === 1 ? { ...m, distM: m.distM + 350 } : m
        ),
      },
    };

    const plan = buildReplayTimeline(stops, driftedRoute);
    const stop1 = plan.clusters[1];
    const proj = projectPointOntoProfile(
      route.stats.profile,
      stop1.lat,
      stop1.lon,
      0,
      route.stats.totalDistanceM
    );

    // Replay cluster distM snaps right back to the exact closest location on the trail profile!
    expect(Math.abs(stop1.distM - proj.distM)).toBeLessThan(5);
  });

  it('accepts clear mountain skylines and rejects ground close-ups, flat horizons, and fog', () => {
    const w = 180;
    const h = 120;
    const makeImg = (fillFn: (x: number, y: number) => [number, number, number]): ImageData => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const [r, g, b] = fillFn(x, y);
          const idx = (y * w + x) * 4;
          data[idx] = r;
          data[idx + 1] = g;
          data[idx + 2] = b;
          data[idx + 3] = 255;
        }
      }
      return { width: w, height: h, data, colorSpace: 'srgb' } as ImageData;
    };

    const pose = { hfovDeg: 66, aspectRatio: w / h };

    // 1. Clear blue sky above distinct mountain peaks -> ACCEPTED
    const clearMountain = makeImg((x, y) => {
      const ridgeY = 46 - 16 * Math.exp(-Math.pow((x - 58) / 22, 2)) - 14 * Math.exp(-Math.pow((x - 132) / 18, 2));
      return y < ridgeY ? [130, 178, 238] : [78, 68, 56];
    });
    const clearRes = assessSkylineForAutoAlign(extractSkylineWithWeights(clearMountain, 96), pose);
    expect(clearRes.hasClearSkyline).toBe(true);

    // 2. Ground / rocky trail photo (no sky) -> REJECTED
    const groundOnly = makeImg((x, y) => {
      const grain = ((x * 37 + y * 17) % 25) - 12;
      return [110 + grain, 95 + grain, 78 + grain];
    });
    const groundRes = assessSkylineForAutoAlign(extractSkylineWithWeights(groundOnly, 96), pose);
    expect(groundRes.hasClearSkyline).toBe(false);

    // 3. Flat ocean/cloud horizon with zero mountain relief -> REJECTED
    const flatHorizon = makeImg((_x, y) => (y < 52 ? [135, 182, 240] : [52, 74, 96]));
    const flatRes = assessSkylineForAutoAlign(extractSkylineWithWeights(flatHorizon, 96), pose);
    expect(flatRes.hasClearSkyline).toBe(false);

    // 4. Uniform dense fog -> REJECTED
    const fog = makeImg((_x, y) => {
      const v = Math.round(205 - y * 0.12);
      return [v, v, v + 3];
    });
    const fogRes = assessSkylineForAutoAlign(extractSkylineWithWeights(fog, 96), pose);
    expect(fogRes.hasClearSkyline).toBe(false);
  });

  it('fades first media in during zoom-in aligning, crossfades cluster media directly without dipping to black, and fades out smoothly', () => {
    const dem = createGranCanariaSyntheticDem();
    const graph = createGranCanariaDemoTrailGraph();
    const base = GRAN_CANARIA_DEMO_VIEWPOINTS;

    const s1: Viewpoint = {
      ...base[0],
      id: 'fade-1',
      source: 'photo',
      durationSec: 1,
      recordedAt: '2026-12-27T11:00:00Z',
    };
    const s2: Viewpoint = {
      ...base[0],
      id: 'fade-2',
      source: 'photo',
      durationSec: 1,
      location: { lat: base[0].location.lat + 0.00004, lon: base[0].location.lon, alt: base[0].location.alt },
      recordedAt: '2026-12-27T11:01:00Z',
    };
    const s3: Viewpoint = {
      ...base[1],
      id: 'fade-3',
      source: 'photo',
      durationSec: 1,
      recordedAt: '2026-12-27T11:40:00Z',
    };

    const route = reconstructHikeRoute([s1, s2, s3], graph, dem, { snapToTrails: true });
    const plan = buildReplayTimeline([s1, s2, s3], route);

    // 1. Fade-in starts during the aligning portion of zoom-in and finishes at opacity 1 right as alignment completes
    const zoomIn0 = plan.segments.find((s) => s.id === 'zoom-in-0')!;
    const fZoomInEarly = evaluateReplayFrame(plan, zoomIn0.startSec + 0.2);
    const fZoomInLateAlign = evaluateReplayFrame(plan, zoomIn0.endSec - 0.35);
    const media00 = plan.segments.find((s) => s.id === 'media-0-0')!;
    const fMediaStart = evaluateReplayFrame(plan, media00.startSec + 0.01);

    expect(fZoomInEarly.media.opacity).toBe(0);
    expect(fZoomInLateAlign.media.activeStop?.viewpoint.id).toBe('fade-1');
    expect(fZoomInLateAlign.media.opacity).toBeGreaterThan(0.15);
    expect(fZoomInLateAlign.media.opacity).toBeLessThan(0.98);
    expect(fMediaStart.media.opacity).toBe(1);

    // 2. Direct crossfade between s1 and s2 keeps overall layer opacity at 1 (zero fade-to-black) while crossfadeAlpha glides 0 -> 1
    const media01 = plan.segments.find((s) => s.id === 'media-0-1')!;
    const fMidCrossfade = evaluateReplayFrame(plan, media01.startSec + 0.45);
    expect(fMidCrossfade.media.opacity).toBe(1);
    expect(fMidCrossfade.media.prevStop?.viewpoint.id).toBe('fade-1');
    expect(fMidCrossfade.media.activeStop?.viewpoint.id).toBe('fade-2');
    expect(fMidCrossfade.media.crossfadeAlpha).toBeGreaterThan(0.2);
    expect(fMidCrossfade.media.crossfadeAlpha).toBeLessThan(0.85);

    // 3. Fade-out during zoom-out lasts ~1s (still smoothly dissolving at +0.65s instead of already gone!)
    const zoomOut0 = plan.segments.find((s) => s.id === 'zoom-out-0')!;
    const fFadeOutMid = evaluateReplayFrame(plan, zoomOut0.startSec + 0.65);
    expect(fFadeOutMid.media.opacity).toBeGreaterThan(0.15);
    expect(fFadeOutMid.media.opacity).toBeLessThan(0.85);
  });

  it('eliminates off-trail GPS stumps, same-node cluster scribbles, and short dead-end side-spurs while preserving real out-and-back hikes', () => {
    const dem = createGranCanariaSyntheticDem();
    const base = GRAN_CANARIA_DEMO_VIEWPOINTS[0];

    // Build a synthetic trail graph with:
    // - Main trail: n0 -> n1 -> n2 -> n3 -> n4 (eastward, ~120 m per step)
    // - Short 40 m dead-end side twig at n2: n2 -> spur1 (should be pruned if GPS drifts onto it)
    // - Long 240 m out-and-back summit branch at n3: n3 -> peakMid -> peakTop (must be preserved!)
    const nodes = new Map([
      ['n0', { id: 'n0', lat: 27.97, lon: -15.61 }],
      ['n1', { id: 'n1', lat: 27.97, lon: -15.6088 }],
      ['n2', { id: 'n2', lat: 27.97, lon: -15.6076 }],
      ['n3', { id: 'n3', lat: 27.97, lon: -15.6064 }],
      ['n4', { id: 'n4', lat: 27.97, lon: -15.6052 }],
      ['spur1', { id: 'spur1', lat: 27.97036, lon: -15.6076 }], // ~40m north dead-end twig
      ['peakMid', { id: 'peakMid', lat: 27.9711, lon: -15.6064 }], // ~122m north
      ['peakTop', { id: 'peakTop', lat: 27.9722, lon: -15.6064 }], // ~244m north
    ]);
    const edges = [
      { from: 'n0', to: 'n1', highway: 'path', name: 'Main Trail' },
      { from: 'n1', to: 'n2', highway: 'path', name: 'Main Trail' },
      { from: 'n2', to: 'n3', highway: 'path', name: 'Main Trail' },
      { from: 'n3', to: 'n4', highway: 'path', name: 'Main Trail' },
      { from: 'n2', to: 'spur1', highway: 'path', name: 'Tiny Side Spur' },
      { from: 'n3', to: 'peakMid', highway: 'path', name: 'Summit Trail' },
      { from: 'peakMid', to: 'peakTop', highway: 'path', name: 'Summit Trail' },
    ];
    const graph = { source: 'osm' as const, nodes, edges, polylines: [] };

    const makeStop = (id: string, lat: number, lon: number, minute: number): Viewpoint => ({
      ...base,
      id,
      name: id,
      location: { lat, lon, alt: 1800 },
      recordedAt: `2026-12-27T11:${String(minute).padStart(2, '0')}:00Z`,
    });

    // Scenario 1: Clustered off-trail photos (45m off n1, all snapping to n1) + one photo drifted onto the 40m side twig
    const stopsWithOffTrailCluster = [
      makeStop('s0', 27.9696, -15.61, 0), // 44m south of n0 -> must not emit start stub
      makeStop('s1', 27.9704, -15.60885, 5), // ~45m north of n1 (same-node cluster photo 1)
      makeStop('s2', 27.97045, -15.60878, 6), // ~50m north of n1 (same-node cluster photo 2)
      makeStop('s3', 27.97038, -15.60872, 7), // ~43m north of n1 (same-node cluster photo 3)
      makeStop('s4', 27.9704, -15.6076, 12), // snaps onto 40m dead-end side twig spur1 -> pruned!
      makeStop('s5', 27.97, -15.6052, 20), // n4
    ];

    const route = reconstructHikeRoute(stopsWithOffTrailCluster, graph, dem, { snapToTrails: true });

    // Every single vertex in fullPath must lie strictly on the main trail (lat === 27.97), with ZERO off-trail or spur1 vertices!
    expect(route.fullPath.length).toBeGreaterThanOrEqual(4);
    for (const pt of route.fullPath) {
      expect(pt.lat).toBeCloseTo(27.97, 5);
    }
    // Every consecutive leg must be strictly continuous (end of leg i === start of leg i+1, zero detached stumps!)
    for (let i = 0; i < route.legs.length - 1; i++) {
      const endA = route.legs[i].coords[route.legs[i].coords.length - 1];
      const startB = route.legs[i + 1].coords[0];
      expect(endA.lat).toBeCloseTo(startB.lat, 6);
      expect(endA.lon).toBeCloseTo(startB.lon, 6);
    }
    // Same-node cluster legs (s1->s2, s2->s3) must stay 0m on the snapped trail node instead of direct off-trail stumps
    expect(route.legs[1].distanceM).toBe(0);
    expect(route.legs[2].distanceM).toBe(0);

    // Scenario 2: Genuine 244m out-and-back summit excursion (n0 -> peakTop -> n4) must be 100% preserved!
    const stopsOutAndBack = [
      makeStop('o0', 27.97, -15.61, 0),
      makeStop('o1', 27.9722, -15.6064, 15), // peakTop (~244m one-way -> 488m round-trip > 160m)
      makeStop('o2', 27.97, -15.6052, 30),
    ];
    const outAndBackRoute = reconstructHikeRoute(stopsOutAndBack, graph, dem, { snapToTrails: true });
    const reachedPeakTop = outAndBackRoute.fullPath.some(
      (pt) => Math.abs(pt.lat - 27.9722) < 1e-5 && Math.abs(pt.lon - -15.6064) < 1e-5
    );
    expect(reachedPeakTop).toBe(true);
  });
});



