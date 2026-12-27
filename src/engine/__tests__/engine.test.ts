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
import { checkLineOfSight, computeHorizonProfile, createGranCanariaSyntheticDem } from '../dem';
import { estimateFrameShift } from '../motionTracker';
import { matchSkylineToHorizon, sampleHorizonElevation } from '../skylineMatcher';
import type { VideoCalibration } from '../../types';

describe('geodesy & 3D rectilinear camera projection', () => {
  it('computes accurate bearing and distance from Roque Nublo to Pico de las Nieves', () => {
    const roqueNublo = { lat: 27.9685, lon: -15.6114, alt: 1813 };
    const picoNieves = { lat: 27.9619, lon: -15.5718, alt: 1949 };

    const angles = computeLookAngles(roqueNublo, picoNieves);
    // Pico de las Nieves is ~3.95 km ESE (~100.6°) and slightly above Roque Nublo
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
    const pose = evaluateCameraPose(cal, 5, 10, 16 / 9); // yaw = 140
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
});

describe('Pixel MP4 GPS metadata parser', () => {
  it('parses ISO 6709 GPS coordinates with and without altitude', () => {
    const withAlt = parseIso6709('+27.9685-015.6114+1813.5/');
    expect(withAlt).toEqual({ lat: 27.9685, lon: -15.6114, alt: 1813.5 });

    const noAlt = parseIso6709('+27.9619-015.5718/');
    expect(noAlt).toEqual({ lat: 27.9619, lon: -15.5718, alt: 0 });
  });

  it('extracts ©xyz GPS atom from a synthetic QuickTime/Pixel moov box', () => {
    const coordStr = '+27.9685-015.6114+1813.0/';
    const strBytes = new TextEncoder().encode(coordStr);

    // Build ©xyz box: 8 header + 2 len + 2 lang + string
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
});

describe('DEM horizon synthesis, line-of-sight & skyline matcher', () => {
  it('computes 360° horizon and recovers true camera heading from a synthetic skyline', () => {
    const dem = createGranCanariaSyntheticDem();
    const roqueNublo = { lat: 27.9685, lon: -15.6114, alt: 1813 };
    const profile = computeHorizonProfile(dem, roqueNublo, 1.7, { stepDeg: 0.5, maxDistanceM: 32000 });

    expect(profile.elevationsDeg.length).toBe(720);

    // Generate a synthetic observed skyline centered at trueYaw = 104°, pitch = -1.5°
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

  it('checks line-of-sight between Roque Nublo and Pico de las Nieves', () => {
    const dem = createGranCanariaSyntheticDem();
    const roqueNublo = { lat: 27.9685, lon: -15.6114, alt: 1813 };
    const picoNieves = { lat: 27.9619, lon: -15.5718, alt: 1949 };
    const los = checkLineOfSight(dem, roqueNublo, 1.7, picoNieves);
    expect(los.visible).toBe(true);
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
});
