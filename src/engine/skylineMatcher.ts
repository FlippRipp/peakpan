import type { CameraPose, HorizonProfile, SkylineMatchResult } from '../types';
import { normalizeAngle360 } from './geo';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

/**
 * Extracts the mountain horizon curve `y(x)` (in normalized 0..1 image height)
 * from a video/canvas frame using sky-vs-terrain likelihood + dynamic programming
 * smoothness optimization so clouds or local clutter don't cause jagged jumps.
 */
export function extractSkylineFromImageData(
  imageData: ImageData,
  columns = 96
): Float32Array {
  const { width, height, data } = imageData;
  const maxY = Math.floor(height * 0.88);
  const minY = Math.floor(height * 0.04);
  const rows = maxY - minY;

  // Score each (col, row) pixel as a candidate sky-to-mountain skyline boundary.
  // Works reliably across blue sky, golden hour, alpenglow gradients, and overcast skies
  // by combining upper-vs-lower brightness separation with downward sky->terrain edge strength.
  const scores = new Float32Array(columns * rows);

  for (let c = 0; c < columns; c++) {
    const x = Math.min(width - 1, Math.floor(((c + 0.5) / columns) * width));

    const luma = new Float32Array(rows);
    const blueDiff = new Float32Array(rows);
    for (let r = 0; r < rows; r++) {
      const y = minY + r;
      const idx = (y * width + x) * 4;
      const R = data[idx];
      const G = data[idx + 1];
      const B = data[idx + 2];
      luma[r] = (0.299 * R + 0.587 * G + 0.114 * B) / 255;
      blueDiff[r] = (B - 0.5 * (R + G)) / 255;
    }

    // Prefix sums for O(1) mean brightness above & below candidate horizon row
    const prefixLuma = new Float32Array(rows + 1);
    const prefixBlue = new Float32Array(rows + 1);
    for (let r = 0; r < rows; r++) {
      prefixLuma[r + 1] = prefixLuma[r] + luma[r];
      prefixBlue[r + 1] = prefixBlue[r] + blueDiff[r];
    }

    for (let r = 3; r < rows - 3; r++) {
      const y = minY + r;
      const idxAbove = ((y - 2) * width + x) * 4;
      const idxBelow = ((y + 2) * width + x) * 4;

      const meanAbove = prefixLuma[r] / r;
      const meanBelow = (prefixLuma[rows] - prefixLuma[r]) / (rows - r);
      const regionContrast = meanAbove - meanBelow;

      // Local downward brightness drop (sky immediately above ridge is brighter than mountain below)
      const localAbove = (luma[r - 3] + luma[r - 2] + luma[r - 1]) / 3;
      const localBelow = (luma[r + 1] + luma[r + 2] + luma[r + 3]) / 3;
      const downwardDrop = localAbove - localBelow;

      // Chromatic transition across ridge boundary
      const colorGrad =
        (Math.abs(data[idxAbove] - data[idxBelow]) +
          Math.abs(data[idxAbove + 1] - data[idxBelow + 1]) +
          Math.abs(data[idxAbove + 2] - data[idxBelow + 2])) /
        765;

      const blueAbove = prefixBlue[r] / r;

      scores[c * rows + r] =
        regionContrast * 1.85 +
        Math.max(-0.2, downwardDrop) * 2.4 +
        colorGrad * 1.15 +
        blueAbove * 0.35;
    }
  }

  // Dynamic programming across columns to enforce continuous mountain ridge
  const dp = new Float32Array(columns * rows);
  const back = new Int16Array(columns * rows);
  const maxStep = Math.max(3, Math.floor(rows * 0.045));

  for (let r = 0; r < rows; r++) {
    dp[r] = scores[r];
  }

  for (let c = 1; c < columns; c++) {
    const prevBase = (c - 1) * rows;
    const currBase = c * rows;

    for (let r = 0; r < rows; r++) {
      let bestVal = -Infinity;
      let bestPrev = r;
      const rLo = Math.max(0, r - maxStep);
      const rHi = Math.min(rows - 1, r + maxStep);

      for (let pr = rLo; pr <= rHi; pr++) {
        const penalty = Math.abs(r - pr) * 0.045;
        const v = dp[prevBase + pr] - penalty;
        if (v > bestVal) {
          bestVal = v;
          bestPrev = pr;
        }
      }
      dp[currBase + r] = bestVal + scores[currBase + r];
      back[currBase + r] = bestPrev;
    }
  }

  // Backtrack optimal skyline curve
  let bestEndRow = 0;
  let bestEndVal = -Infinity;
  const lastBase = (columns - 1) * rows;
  for (let r = 0; r < rows; r++) {
    if (dp[lastBase + r] > bestEndVal) {
      bestEndVal = dp[lastBase + r];
      bestEndRow = r;
    }
  }

  const normalizedY = new Float32Array(columns);
  let curR = bestEndRow;
  for (let c = columns - 1; c >= 0; c--) {
    normalizedY[c] = (minY + curR) / height;
    curR = back[c * rows + curR];
  }

  return normalizedY;
}

/**
 * Samples the 360-degree DEM horizon profile at an arbitrary azimuth (degrees)
 * with linear interpolation.
 */
export function sampleHorizonElevation(profile: HorizonProfile, azDeg: number): number {
  const n = profile.elevationsDeg.length;
  const norm = normalizeAngle360(azDeg);
  const f = norm / profile.stepDeg;
  const i0 = Math.floor(f) % n;
  const i1 = (i0 + 1) % n;
  const alpha = f - Math.floor(f);
  return profile.elevationsDeg[i0] * (1 - alpha) + profile.elevationsDeg[i1] * alpha;
}

/**
 * Matches a normalized extracted skyline curve `skylineNormY` from a single frame
 * (at relative yaw `frameDeltaYawDeg`) against the full 360-degree DEM `HorizonProfile`.
 *
 * Returns the best-matching absolute `startYawDeg` (for t=0) and `basePitchDeg`.
 */
export function matchSkylineToHorizon(
  skylineNormY: Float32Array,
  profile: HorizonProfile,
  pose: Pick<CameraPose, 'hfovDeg' | 'aspectRatio'>,
  frameDeltaYawDeg = 0,
  frameDeltaPitchDeg = 0
): SkylineMatchResult {
  const cols = skylineNormY.length;
  const tanHalfHfov = Math.tan((pose.hfovDeg * 0.5) * DEG2RAD);
  const tanHalfVfov = tanHalfHfov / Math.max(pose.aspectRatio, 0.1);

  // Convert normalized image columns into relative (dAzDeg, relElDeg)
  const relAz = new Float32Array(cols);
  const obsEl = new Float32Array(cols);
  let meanObsEl = 0;

  for (let c = 0; c < cols; c++) {
    const nx = (c + 0.5) / cols;
    const ny = skylineNormY[c];
    const rx = (nx - 0.5) * 2 * tanHalfHfov;
    const ry = (0.5 - ny) * 2 * tanHalfVfov;
    relAz[c] = Math.atan(rx) * RAD2DEG;
    obsEl[c] = Math.atan(ry / Math.hypot(1, rx)) * RAD2DEG;
    meanObsEl += obsEl[c];
  }
  meanObsEl /= cols;

  // Mean-centered observed skyline shape
  const obsShape = new Float32Array(cols);
  let obsVar = 0;
  for (let c = 0; c < cols; c++) {
    obsShape[c] = obsEl[c] - meanObsEl;
    obsVar += obsShape[c] * obsShape[c];
  }

  function evaluateYaw(centerYawDeg: number): { robustErr: number; pitchOffset: number } {
    let meanDem = 0;
    const demVals = new Float32Array(cols);
    for (let c = 0; c < cols; c++) {
      const v = sampleHorizonElevation(profile, centerYawDeg + relAz[c]);
      demVals[c] = v;
      meanDem += v;
    }
    meanDem /= cols;

    // Trimmed/Huber L1 error to resist foreground trees/rocks or partial clouds
    const residuals = new Float32Array(cols);
    for (let c = 0; c < cols; c++) {
      residuals[c] = Math.abs((demVals[c] - meanDem) - obsShape[c]);
    }
    residuals.sort();
    // Use best 75% of columns so up to 25% occlusion/clouds are ignored!
    const keep = Math.max(8, Math.floor(cols * 0.75));
    let errSum = 0;
    for (let i = 0; i < keep; i++) errSum += residuals[i];

    // Pitch offset aligns DEM elevation with observed elevation:
    // obsEl + cameraPitch ≈ demEl  =>  cameraPitch ≈ median(demEl - obsEl)
    const pitchDiffs = new Float32Array(cols);
    for (let c = 0; c < cols; c++) pitchDiffs[c] = demVals[c] - obsEl[c];
    pitchDiffs.sort();
    const medianPitch = pitchDiffs[Math.floor(cols * 0.5)];

    return { robustErr: errSum / keep, pitchOffset: medianPitch };
  }

  // Coarse 360° search at 1.0° steps
  let bestYaw = 0;
  let bestErr = Infinity;
  let secondBestErr = Infinity;
  let bestPitch = 0;

  const coarseErrors = new Float32Array(360);
  for (let yaw = 0; yaw < 360; yaw += 1) {
    const res = evaluateYaw(yaw);
    coarseErrors[yaw] = res.robustErr;
    if (res.robustErr < bestErr) {
      bestErr = res.robustErr;
      bestYaw = yaw;
      bestPitch = res.pitchOffset;
    }
  }

  // Find second-best distinct peak (> 15° away) to gauge uniqueness/confidence
  for (let yaw = 0; yaw < 360; yaw += 1) {
    const dist = Math.min(Math.abs(yaw - bestYaw), 360 - Math.abs(yaw - bestYaw));
    if (dist > 15 && coarseErrors[yaw] < secondBestErr) {
      secondBestErr = coarseErrors[yaw];
    }
  }

  // Fine 0.1° refinement around bestYaw
  let refinedYaw = bestYaw;
  for (let delta = -1.2; delta <= 1.2; delta += 0.1) {
    const cand = normalizeAngle360(bestYaw + delta);
    const res = evaluateYaw(cand);
    if (res.robustErr < bestErr) {
      bestErr = res.robustErr;
      refinedYaw = cand;
      bestPitch = res.pitchOffset;
    }
  }

  // Confidence combines low angular error + distinctiveness vs second-best match + horizon relief
  const reliefFactor = Math.min(1, Math.sqrt(obsVar / cols) / 2.0);
  const errorScore = Math.exp(-bestErr / 1.8);
  const marginScore = Math.min(1, Math.max(0, (secondBestErr - bestErr) / Math.max(secondBestErr, 0.5)) * 2.2);
  const confidence = Math.max(0.05, Math.min(0.99, errorScore * 0.55 + marginScore * 0.35 + reliefFactor * 0.1));

  const extractedSkylineDeg: Array<{ azimuthDeg: number; elevationDeg: number }> = [];
  for (let c = 0; c < cols; c++) {
    extractedSkylineDeg.push({
      azimuthDeg: normalizeAngle360(refinedYaw + relAz[c]),
      elevationDeg: obsEl[c] + bestPitch,
    });
  }

  const clampedPitch = Math.max(-25, Math.min(25, bestPitch - frameDeltaPitchDeg));

  return {
    startYawDeg: normalizeAngle360(refinedYaw - frameDeltaYawDeg),
    basePitchDeg: Number(clampedPitch.toFixed(2)),
    confidence: Number(confidence.toFixed(2)),
    meanErrorDeg: Number(bestErr.toFixed(2)),
    extractedSkylineDeg,
  };
}
