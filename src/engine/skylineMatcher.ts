import type { CameraPose, HorizonProfile, SkylineMatchResult } from '../types';
import { normalizeAngle180, normalizeAngle360 } from './geo';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

export interface SkylineQuality {
  validSkyFraction: number;
  inFrameFraction: number;
  meanBoundaryContrast: number;
  skylineSpanNormY: number;
  skylineStdNormY: number;
  jaggednessRatio: number;
}

export interface ExtractedSkyline {
  skylineNormY: Float32Array;
  weights: Float32Array;
  quality: SkylineQuality;
}

export interface SkylineSuitability {
  hasClearSkyline: boolean;
  reason: string;
  reliefRangeDeg: number;
  reliefStdDeg: number;
}

export interface SkylineMatchOptions {
  weights?: Float32Array;
  priorYawDeg?: number;
  priorSigmaDeg?: number;
}

export interface VideoSkylineSample {
  timeSec: number;
  deltaYawDeg: number;
  deltaPitchDeg: number;
  skylineNormY: Float32Array;
  weights: Float32Array;
  quality?: SkylineQuality;
}

export interface MultiFrameSkylineMatchResult extends SkylineMatchResult {
  panRateScale: number;
}

/**
 * Evaluates whether an extracted skyline represents a genuine, matchable mountain ridge
 * against open sky (rather than ground/trail close-ups, dense trees, fog, or flat horizon).
 */
export function assessSkylineForAutoAlign(
  extracted: Pick<ExtractedSkyline, 'quality'>,
  pose: Pick<CameraPose, 'hfovDeg' | 'aspectRatio'>
): SkylineSuitability {
  const q = extracted.quality;
  const tanHalfHfov = Math.tan((Math.max(12, Math.min(120, pose.hfovDeg)) * 0.5) * DEG2RAD);
  const vfovDeg = 2 * Math.atan(tanHalfHfov / Math.max(pose.aspectRatio, 0.25)) * RAD2DEG;
  const reliefRangeDeg = q.skylineSpanNormY * vfovDeg;
  const reliefStdDeg = q.skylineStdNormY * vfovDeg;

  if (q.inFrameFraction < 0.48) {
    return {
      hasClearSkyline: false,
      reason: 'skyline hugs frame edge or sky is occluded',
      reliefRangeDeg,
      reliefStdDeg,
    };
  }
  if (q.validSkyFraction < 0.42) {
    return {
      hasClearSkyline: false,
      reason: 'no clear open sky above mountain terrain',
      reliefRangeDeg,
      reliefStdDeg,
    };
  }
  if (q.meanBoundaryContrast < 0.24) {
    return {
      hasClearSkyline: false,
      reason: 'weak sky-to-ridge contrast (haze, fog, or uniform texture)',
      reliefRangeDeg,
      reliefStdDeg,
    };
  }
  if (reliefRangeDeg < 2.2 && reliefStdDeg < 0.72) {
    return {
      hasClearSkyline: false,
      reason: 'horizon is too flat (no distinct mountain peaks)',
      reliefRangeDeg,
      reliefStdDeg,
    };
  }
  if (q.jaggednessRatio > 0.26) {
    return {
      hasClearSkyline: false,
      reason: 'noisy foreground foliage/rock edge instead of distant ridge',
      reliefRangeDeg,
      reliefStdDeg,
    };
  }
  return {
    hasClearSkyline: true,
    reason: 'clear mountain skyline detected',
    reliefRangeDeg,
    reliefStdDeg,
  };
}

/**
 * Checks whether a DEM skyline match actually locked with enough confidence & low angular
 * residual to safely override EXIF compass / default camera direction.
 */
export function isReliableSkylineMatch(
  match: Pick<SkylineMatchResult, 'confidence' | 'meanErrorDeg'>,
  isMultiFrameVideo = false
): boolean {
  if (!Number.isFinite(match.confidence) || !Number.isFinite(match.meanErrorDeg)) return false;
  if (isMultiFrameVideo) {
    return match.confidence >= 0.5 && match.meanErrorDeg <= 2.6;
  }
  return match.confidence >= 0.56 && match.meanErrorDeg <= 2.3;
}

/**
 * Extracts the mountain horizon curve `y(x)` (in normalized 0..1 image height) AND per-column
 * confidence weights `weights[c]` using an adaptive horizon-brightness-envelope sky color model
 * + local texture + dynamic programming smoothness.
 *
 * Handles bright blue Mediterranean skies, hazy distant mountain ridges, pale horizon cloud bands,
 * sunlit tan rocks, dark foreground boulders, valley lakes, contrails, and foreground trees.
 */
export function extractSkylineWithWeights(
  imageData: ImageData,
  columns = 112
): ExtractedSkyline {
  const { width, height, data } = imageData;
  const minY = Math.floor(height * 0.03);
  const maxY = Math.floor(height * 0.88);
  const rows = Math.max(12, maxY - minY);

  // 1. Estimate clean zenith sky color from the brightest/bluest pixels in the top 14%
  //    (rejects foreground pine branches or rock overhangs entering the top edge)
  const topCandidates: Array<{ score: number; r: number; g: number; b: number; lum: number }> = [];
  const topEndY = Math.min(maxY, Math.max(minY + 4, Math.floor(height * 0.14)));
  const xStep = Math.max(1, Math.floor(width / 80));

  for (let y = minY; y < topEndY; y += 2) {
    for (let x = 0; x < width; x += xStep) {
      const idx = (y * width + x) * 4;
      const rn = data[idx] / 255;
      const gn = data[idx + 1] / 255;
      const bn = data[idx + 2] / 255;
      const lum = 0.299 * rn + 0.587 * gn + 0.114 * bn;
      const score = lum + Math.max(0, bn - rn) * 1.4;
      topCandidates.push({ score, r: rn, g: gn, b: bn, lum });
    }
  }
  topCandidates.sort((a, b) => b.score - a.score);
  const keepTop = Math.max(8, Math.floor(topCandidates.length * 0.35));

  let skyR = 0.55;
  let skyG = 0.72;
  let skyB = 0.92;
  let skyL0 = 0.7;
  if (topCandidates.length > 0) {
    let sr = 0;
    let sg = 0;
    let sb = 0;
    let sl = 0;
    for (let i = 0; i < keepTop; i++) {
      sr += topCandidates[i].r;
      sg += topCandidates[i].g;
      sb += topCandidates[i].b;
      sl += topCandidates[i].lum;
    }
    skyR = sr / keepTop;
    skyG = sg / keepTop;
    skyB = sb / keepTop;
    skyL0 = sl / keepTop;
  }
  const isBlueSky = skyB - skyR > 0.05;

  // 2. Build a smooth per-row global horizon-haze brightness envelope across the frame
  //    (tracks natural zenith -> pale horizon brightening so hazy blue ridges below it stand out!)
  const rowSkyLuma = new Float32Array(rows);
  let runningEnv = skyL0;
  const rowSampleStep = Math.max(2, Math.floor(width / 56));
  const rowVals: number[] = [];

  for (let r = 0; r < rows; r++) {
    const y = minY + r;
    rowVals.length = 0;
    for (let x = 0; x < width; x += rowSampleStep) {
      const idx = (y * width + x) * 4;
      const rn = data[idx] / 255;
      const gn = data[idx + 1] / 255;
      const bn = data[idx + 2] / 255;
      if (!isBlueSky || (bn >= rn - 0.02 && bn >= gn - 0.03)) {
        rowVals.push(0.299 * rn + 0.587 * gn + 0.114 * bn);
      }
    }
    if (rowVals.length >= 6) {
      rowVals.sort((a, b) => a - b);
      const p80 = rowVals[Math.floor(rowVals.length * 0.8)];
      if (p80 > runningEnv) {
        runningEnv = runningEnv * 0.65 + p80 * 0.35;
      }
    }
    rowSkyLuma[r] = runningEnv;
  }

  // 3. Score every (col, row) pixel as a candidate sky-to-mountain skyline boundary
  const scores = new Float32Array(columns * rows);
  const boundaryContrast = new Float32Array(columns * rows);
  const skyProbGrid = new Float32Array(columns * rows);
  const colSkyTop = new Float32Array(columns);
  const luma = new Float32Array(rows);
  const skyProb = new Float32Array(rows);
  const prefSky = new Float32Array(rows + 1);

  for (let c = 0; c < columns; c++) {
    const x = Math.min(width - 1, Math.floor(((c + 0.5) / columns) * width));
    const xl = Math.max(0, x - 2);
    const xr = Math.min(width - 1, x + 2);
    const colBase = c * rows;

    let colEnv = skyL0;
    for (let r = 0; r < rows; r++) {
      const y = minY + r;
      const idx = (y * width + x) * 4;
      const R = data[idx];
      const G = data[idx + 1];
      const B = data[idx + 2];
      const rn = R / 255;
      const gn = G / 255;
      const bn = B / 255;
      const lum = 0.299 * rn + 0.587 * gn + 0.114 * bn;
      luma[r] = lum;

      const idxL = (y * width + xl) * 4;
      const idxR = (y * width + xr) * 4;
      const tex =
        (Math.abs(R - data[idxL]) +
          Math.abs(G - data[idxL + 1]) +
          Math.abs(B - data[idxL + 2]) +
          Math.abs(R - data[idxR]) +
          Math.abs(G - data[idxR + 1]) +
          Math.abs(B - data[idxR + 2])) /
        (6 * 255);

      // Warm rocks (R > B) and green pine trees (G > B) are strongly non-sky
      const nonBlue = Math.max(0, rn - bn) * 3.2 + Math.max(0, gn - bn) * 2.8;

      if (nonBlue < 0.04 && tex < 0.03 && lum >= colEnv - 0.04) {
        colEnv = colEnv * 0.8 + lum * 0.2;
      }

      const refSkyLum = Math.max(colEnv, rowSkyLuma[r] * 0.96);
      const darkDrop = refSkyLum - lum;

      let p: number;
      if (isBlueSky) {
        p = 0.65 - Math.max(0, darkDrop - 0.036) * 6.0 - nonBlue - tex * 3.5;
        if (nonBlue < 0.05 && darkDrop < 0.035) {
          p = Math.max(p, 0.55);
        }
      } else {
        const dSky = Math.abs(rn - skyR) + Math.abs(gn - skyG) + Math.abs(bn - skyB);
        p = 0.55 - Math.max(0, darkDrop - 0.045) * 5.0 - dSky * 0.9 - tex * 3.0;
      }

      const clampedP = Math.max(-1, Math.min(1, p));
      skyProb[r] = clampedP;
      skyProbGrid[colBase + r] = clampedP;
    }

    const topCount = Math.min(10, rows);
    let topSum = 0;
    for (let r = 0; r < topCount; r++) topSum += skyProb[r];
    colSkyTop[c] = topSum / topCount;

    prefSky[0] = 0;
    for (let r = 0; r < rows; r++) {
      prefSky[r + 1] = prefSky[r] + skyProb[r];
    }
    const totalSky = prefSky[rows];

    for (let r = 3; r < rows - 3; r++) {
      // Exact Otsu-style sky-above / terrain-below log-likelihood split
      const seg = (2 * prefSky[r] - totalSky) / rows;
      const locAbove = (skyProb[r - 3] + skyProb[r - 2] + skyProb[r - 1]) / 3;
      const locBelow = (skyProb[r + 1] + skyProb[r + 2] + skyProb[r + 3]) / 3;
      const drop = Math.max(-0.25, locAbove - locBelow);
      const lumDrop = Math.max(-0.1, (luma[r - 2] + luma[r - 1] - luma[r + 1] - luma[r + 2]) * 0.5);
      scores[colBase + r] = seg * 3.4 + drop * 1.15 + lumDrop * 1.45;
      boundaryContrast[colBase + r] = Math.max(0, drop) * 0.65 + Math.max(0, lumDrop) * 1.1;
    }
  }

  // 4. Dynamic programming across columns to enforce continuous mountain ridge
  const dp = new Float32Array(columns * rows);
  const back = new Int16Array(columns * rows);
  const maxStep = Math.max(4, Math.floor(rows * 0.06));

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
        const penalty = Math.abs(r - pr) * 0.032;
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

  // 5. Backtrack optimal skyline curve + assign per-column reliability weights & quality metrics
  let bestEndRow = 0;
  let bestEndVal = -Infinity;
  const lastBase = (columns - 1) * rows;
  for (let r = 0; r < rows; r++) {
    if (dp[lastBase + r] > bestEndVal) {
      bestEndVal = dp[lastBase + r];
      bestEndRow = r;
    }
  }

  const skylineNormY = new Float32Array(columns);
  const weights = new Float32Array(columns);
  const chosenRows = new Int16Array(columns);
  let curR = bestEndRow;
  for (let c = columns - 1; c >= 0; c--) {
    chosenRows[c] = curR;
    const ny = (minY + curR) / height;
    skylineNormY[c] = ny;
    let w = 1.0;
    // Down-weight columns where foreground trees/rocks reach the top edge or skyline clips frame edges
    if (colSkyTop[c] < -0.05) w *= 0.1;
    if (ny < 0.06 || ny > 0.84) w *= 0.2;
    weights[c] = w;
    curR = back[c * rows + curR];
  }

  // 6. Measure skyline clarity (open sky over terrain, boundary contrast, vertical relief, smoothness)
  let inFrameCount = 0;
  let validSkyCount = 0;
  let contrastSum = 0;
  const validNy: number[] = [];

  for (let c = 0; c < columns; c++) {
    const r = chosenRows[c];
    const ny = skylineNormY[c];
    const isInterior = ny >= 0.06 && ny <= 0.84 && colSkyTop[c] >= -0.05;
    if (!isInterior) continue;
    inFrameCount++;

    const colBase = c * rows;
    const aboveEnd = Math.max(1, r - 2);
    let aboveSum = 0;
    for (let rr = 0; rr < aboveEnd; rr++) aboveSum += skyProbGrid[colBase + rr];
    const aboveMean = aboveSum / aboveEnd;

    const belowStart = Math.min(rows - 1, r + 2);
    const belowEnd = Math.min(rows, r + 26);
    let belowSum = 0;
    const belowCnt = Math.max(1, belowEnd - belowStart);
    for (let rr = belowStart; rr < belowEnd; rr++) belowSum += skyProbGrid[colBase + rr];
    const belowMean = belowSum / belowCnt;

    if (aboveMean >= 0.2 && belowMean <= 0.08 && aboveMean - belowMean >= 0.26) {
      validSkyCount++;
      contrastSum += boundaryContrast[colBase + r];
      validNy.push(ny);
    }
  }

  let skylineSpanNormY = 0;
  let skylineStdNormY = 0;
  let jaggednessRatio = 0;

  if (validNy.length >= 6) {
    const sortedNy = [...validNy].sort((a, b) => a - b);
    const p05 = sortedNy[Math.floor(sortedNy.length * 0.05)];
    const p95 = sortedNy[Math.min(sortedNy.length - 1, Math.floor(sortedNy.length * 0.95))];
    skylineSpanNormY = Math.max(0, p95 - p05);

    let meanNy = 0;
    for (const v of validNy) meanNy += v;
    meanNy /= validNy.length;
    let varNy = 0;
    for (const v of validNy) varNy += (v - meanNy) * (v - meanNy);
    skylineStdNormY = Math.sqrt(varNy / validNy.length);

    let stepSum = 0;
    let stepCnt = 0;
    for (let c = 1; c < columns; c++) {
      if (weights[c] >= 0.5 && weights[c - 1] >= 0.5) {
        stepSum += Math.abs(skylineNormY[c] - skylineNormY[c - 1]);
        stepCnt++;
      }
    }
    const meanStep = stepCnt > 0 ? stepSum / stepCnt : 0;
    jaggednessRatio = skylineSpanNormY > 1e-4 ? meanStep / skylineSpanNormY : 1;
  }

  const quality: SkylineQuality = {
    validSkyFraction: validSkyCount / Math.max(1, columns),
    inFrameFraction: inFrameCount / Math.max(1, columns),
    meanBoundaryContrast: validSkyCount > 0 ? contrastSum / validSkyCount : 0,
    skylineSpanNormY,
    skylineStdNormY,
    jaggednessRatio,
  };

  return { skylineNormY, weights, quality };
}

/**
 * Backwards-compatible wrapper returning only the normalized skyline curve `y(x)`.
 */
export function extractSkylineFromImageData(
  imageData: ImageData,
  columns = 96
): Float32Array {
  return extractSkylineWithWeights(imageData, columns).skylineNormY;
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

function weightedMedian(values: Float32Array, weights: Float32Array): number {
  const n = values.length;
  const items: Array<{ v: number; w: number }> = new Array(n);
  let totalW = 0;
  for (let i = 0; i < n; i++) {
    const w = Math.max(0.001, weights[i]);
    items[i] = { v: values[i], w };
    totalW += w;
  }
  items.sort((a, b) => a.v - b.v);
  const half = totalW * 0.5;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    acc += items[i].w;
    if (acc >= half) return items[i].v;
  }
  return items[n - 1]?.v ?? 0;
}

/**
 * Matches a normalized extracted skyline curve `skylineNormY` from a single frame
 * (at relative yaw `frameDeltaYawDeg`) against the full 360-degree DEM `HorizonProfile`.
 *
 * Combines weighted trimmed L1 elevation error + first-derivative ridge slope matching
 * + optional soft EXIF compass heading prior, and refines around the top 3 coarse valleys.
 */
export function matchSkylineToHorizon(
  skylineNormY: Float32Array,
  profile: HorizonProfile,
  pose: Pick<CameraPose, 'hfovDeg' | 'aspectRatio'>,
  frameDeltaYawDeg = 0,
  frameDeltaPitchDeg = 0,
  options?: SkylineMatchOptions
): SkylineMatchResult {
  const cols = skylineNormY.length;
  const weights = options?.weights ?? new Float32Array(cols).fill(1);
  const tanHalfHfov = Math.tan((pose.hfovDeg * 0.5) * DEG2RAD);
  const tanHalfVfov = tanHalfHfov / Math.max(pose.aspectRatio, 0.1);

  const relAz = new Float32Array(cols);
  const obsEl = new Float32Array(cols);
  let wSum = 0;
  let wMeanObs = 0;

  for (let c = 0; c < cols; c++) {
    const nx = (c + 0.5) / cols;
    const ny = skylineNormY[c];
    const rx = (nx - 0.5) * 2 * tanHalfHfov;
    const ry = (0.5 - ny) * 2 * tanHalfVfov;
    relAz[c] = Math.atan(rx) * RAD2DEG;
    obsEl[c] = Math.atan(ry / Math.hypot(1, rx)) * RAD2DEG;
    const w = Math.max(0.02, weights[c]);
    wSum += w;
    wMeanObs += obsEl[c] * w;
  }
  wMeanObs /= Math.max(wSum, 1e-6);

  // Observed skyline variance & slope (dEl / dAz) for ridge crest locking
  let obsVar = 0;
  const obsSlope = new Float32Array(cols);
  for (let c = 0; c < cols; c++) {
    const d = obsEl[c] - wMeanObs;
    obsVar += d * d * Math.max(0.02, weights[c]);
    if (c > 0 && c < cols - 1) {
      const dAz = Math.max(0.05, relAz[c + 1] - relAz[c - 1]);
      obsSlope[c] = (obsEl[c + 1] - obsEl[c - 1]) / dAz;
    }
  }
  obsVar /= Math.max(wSum, 1e-6);

  const priorYaw = options?.priorYawDeg;
  const priorSigma = options?.priorSigmaDeg ?? 42;

  const demVals = new Float32Array(cols);
  const pitchDiffs = new Float32Array(cols);

  function evaluateYaw(centerYawDeg: number): {
    score: number;
    robustErr: number;
    pitchOffset: number;
  } {
    for (let c = 0; c < cols; c++) {
      const v = sampleHorizonElevation(profile, centerYawDeg + relAz[c]);
      demVals[c] = v;
      pitchDiffs[c] = v - obsEl[c];
    }

    // Optimal pitch aligning DEM to observed skyline (robust weighted median)
    const pitchOffset = weightedMedian(pitchDiffs, weights);

    // Weighted Huber L1 residual: resists foreground tree spikes without discarding real mountain peaks
    // when part of the horizon is flat sea/clouds!
    const huberDelta = 1.6;
    let huberSum = 0;
    let slopeErrSum = 0;
    let slopeWSum = 0;

    for (let c = 0; c < cols; c++) {
      const w = Math.max(0.02, weights[c]);
      const err = Math.abs(demVals[c] - (obsEl[c] + pitchOffset));
      const huber = err <= huberDelta ? err : huberDelta + 0.35 * (err - huberDelta);
      huberSum += huber * w;

      if (c > 0 && c < cols - 1 && w > 0.35 && weights[c - 1] > 0.35 && weights[c + 1] > 0.35) {
        const dAz = Math.max(0.05, relAz[c + 1] - relAz[c - 1]);
        const demSlope = (demVals[c + 1] - demVals[c - 1]) / dAz;
        slopeErrSum += Math.min(1.2, Math.abs(demSlope - obsSlope[c])) * w;
        slopeWSum += w;
      }
    }

    const robustErr = huberSum / Math.max(wSum, 1e-6);
    const slopeErr = slopeWSum > 0 ? slopeErrSum / slopeWSum : 0;

    // Soft compass prior penalty (if EXIF compass direction is known)
    let priorPenalty = 0;
    if (priorYaw !== undefined && Number.isFinite(priorYaw)) {
      const dPrior = Math.abs(normalizeAngle180(centerYawDeg - priorYaw));
      // Saturates gently so a genuinely bad compass reading can still be overridden by a sharp skyline
      priorPenalty = 0.45 * (1 - Math.exp(-(dPrior * dPrior) / (2 * priorSigma * priorSigma)));
    }

    // Natural handheld camera pitch prior: mountain photos are typically near level (±8°);
    // prevents the matcher from inventing ±16° fake camera tilts to force a wrong cliff to fit!
    const pitchNorm = pitchOffset / 11;
    const pitchPenalty = pitchNorm * pitchNorm * 0.22 + Math.max(0, Math.abs(pitchOffset) - 12) * 0.14;

    const score = robustErr + slopeErr * 0.65 + priorPenalty + pitchPenalty;
    return { score, robustErr, pitchOffset };
  }

  // Coarse 360° search at 1.0° steps
  const coarseScores = new Float32Array(360);
  for (let yaw = 0; yaw < 360; yaw += 1) {
    coarseScores[yaw] = evaluateYaw(yaw).score;
  }

  // Pick top 3 distinct local minima (> 14° apart) for fine 0.1° refinement
  const topCandidates: number[] = [];
  for (let k = 0; k < 3; k++) {
    let bestY = -1;
    let bestS = Infinity;
    for (let yaw = 0; yaw < 360; yaw++) {
      const tooClose = topCandidates.some(
        (prev) => Math.abs(normalizeAngle180(yaw - prev)) < 14
      );
      if (tooClose) continue;
      if (coarseScores[yaw] < bestS) {
        bestS = coarseScores[yaw];
        bestY = yaw;
      }
    }
    if (bestY >= 0) topCandidates.push(bestY);
  }

  let bestScore = Infinity;
  let bestErr = Infinity;
  let refinedYaw = topCandidates[0] ?? 0;
  let bestPitch = 0;

  for (const seedYaw of topCandidates) {
    for (let delta = -1.2; delta <= 1.201; delta += 0.1) {
      const cand = normalizeAngle360(seedYaw + delta);
      const res = evaluateYaw(cand);
      if (res.score < bestScore) {
        bestScore = res.score;
        bestErr = res.robustErr;
        refinedYaw = cand;
        bestPitch = res.pitchOffset;
      }
    }
  }

  // Second-best distinct valley (> 15° away) for confidence estimation
  let secondBestScore = Infinity;
  for (let yaw = 0; yaw < 360; yaw++) {
    if (Math.abs(normalizeAngle180(yaw - refinedYaw)) > 15 && coarseScores[yaw] < secondBestScore) {
      secondBestScore = coarseScores[yaw];
    }
  }

  const reliefFactor = Math.min(1, Math.sqrt(obsVar) / 1.8);
  const errorScore = Math.exp(-bestErr / 1.8);
  const marginScore = Math.min(
    1,
    Math.max(0, (secondBestScore - bestScore) / Math.max(secondBestScore, 0.4)) * 2.4
  );
  const confidence = Math.max(
    0.05,
    Math.min(0.99, errorScore * 0.52 + marginScore * 0.36 + reliefFactor * 0.12)
  );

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

/**
 * Matches a FULL PAN VIDEO by jointly fitting multiple extracted keyframes (spanning 60°–240°+)
 * against the 360° DEM HorizonProfile AND calibrating `panRateScale` simultaneously!
 *
 * Far more accurate and unambiguous than matching a single 42° portrait video frame.
 */
export function matchMultiFrameVideoSkyline(
  samples: VideoSkylineSample[],
  profile: HorizonProfile,
  poseBase: Pick<CameraPose, 'hfovDeg' | 'aspectRatio'>,
  options?: { priorYawDeg?: number; priorSigmaDeg?: number }
): MultiFrameSkylineMatchResult {
  if (samples.length === 0) {
    return {
      startYawDeg: options?.priorYawDeg ?? 0,
      basePitchDeg: 0,
      confidence: 0.05,
      meanErrorDeg: 99,
      extractedSkylineDeg: [],
      panRateScale: 1,
    };
  }
  if (samples.length === 1) {
    const single = matchSkylineToHorizon(
      samples[0].skylineNormY,
      profile,
      poseBase,
      samples[0].deltaYawDeg,
      samples[0].deltaPitchDeg,
      { weights: samples[0].weights, ...options }
    );
    return { ...single, panRateScale: 1 };
  }

  const tanHalfHfov = Math.tan((poseBase.hfovDeg * 0.5) * DEG2RAD);
  const tanHalfVfov = tanHalfHfov / Math.max(poseBase.aspectRatio, 0.1);

  // Subsample each keyframe to ~28 clean points + compute per-point local slope so peaks never get lost
  const stridePerFrame = Math.max(1, Math.floor(samples[0].skylineNormY.length / 28));
  interface ObsPoint {
    localAz: number;
    deltaYaw: number;
    obsEl: number;
    obsSlope: number;
    deltaPitch: number;
    weight: number;
  }
  const pts: ObsPoint[] = [];
  let totalW = 0;

  for (const s of samples) {
    const cols = s.skylineNormY.length;
    const frameAz = new Float32Array(cols);
    const frameEl = new Float32Array(cols);
    for (let c = 0; c < cols; c++) {
      const nx = (c + 0.5) / cols;
      const ny = s.skylineNormY[c];
      const rx = (nx - 0.5) * 2 * tanHalfHfov;
      const ry = (0.5 - ny) * 2 * tanHalfVfov;
      frameAz[c] = Math.atan(rx) * RAD2DEG;
      frameEl[c] = Math.atan(ry / Math.hypot(1, rx)) * RAD2DEG;
    }

    for (let c = 0; c < cols; c += stridePerFrame) {
      const w = Math.max(0.02, s.weights[c] ?? 1);
      if (w < 0.15) continue;
      const cPrev = Math.max(0, c - 1);
      const cNext = Math.min(cols - 1, c + 1);
      const dAz = Math.max(0.05, frameAz[cNext] - frameAz[cPrev]);
      const obsSlope = (frameEl[cNext] - frameEl[cPrev]) / dAz;
      pts.push({
        localAz: frameAz[c],
        deltaYaw: s.deltaYawDeg,
        obsEl: frameEl[c],
        obsSlope,
        deltaPitch: s.deltaPitchDeg,
        weight: w,
      });
      totalW += w;
    }
  }

  if (pts.length < 10) {
    const single = matchSkylineToHorizon(
      samples[0].skylineNormY,
      profile,
      poseBase,
      samples[0].deltaYawDeg,
      samples[0].deltaPitchDeg,
      { weights: samples[0].weights, ...options }
    );
    return { ...single, panRateScale: 1 };
  }

  const nPts = pts.length;
  const pitchDiffs = new Float32Array(nPts);
  const ptWeights = new Float32Array(nPts);
  for (let i = 0; i < nPts; i++) ptWeights[i] = pts[i].weight;

  // Estimate pan sweep magnitude: only search scale aggressively if the video actually panned > 15°
  const minDelta = Math.min(...samples.map((s) => s.deltaYawDeg));
  const maxDelta = Math.max(...samples.map((s) => s.deltaYawDeg));
  const rawSpanDeg = Math.abs(maxDelta - minDelta);
  const scaleGrid =
    rawSpanDeg >= 15
      ? [0.75, 0.85, 0.92, 1.0, 1.08, 1.18, 1.3]
      : [1.0];

  const priorYaw = options?.priorYawDeg;
  const priorSigma = options?.priorSigmaDeg ?? 45;

  function evalPose(startYawDeg: number, scale: number): {
    score: number;
    robustErr: number;
    basePitch: number;
  } {
    const slopeStep = 0.5;
    let slopeErrSum = 0;

    for (let i = 0; i < nPts; i++) {
      const p = pts[i];
      const az = startYawDeg + p.deltaYaw * scale + p.localAz;
      const demEl = sampleHorizonElevation(profile, az);
      pitchDiffs[i] = demEl - (p.obsEl + p.deltaPitch * scale);

      const demSlope =
        (sampleHorizonElevation(profile, az + slopeStep) -
          sampleHorizonElevation(profile, az - slopeStep)) /
        (2 * slopeStep);
      slopeErrSum += Math.min(1.2, Math.abs(demSlope - p.obsSlope)) * p.weight;
    }

    const basePitch = weightedMedian(pitchDiffs, ptWeights);

    // Weighted Huber L1 loss keeps sharp mountain peaks even when much of the pan faces flat ocean
    const huberDelta = 1.6;
    let huberSum = 0;
    for (let i = 0; i < nPts; i++) {
      const err = Math.abs(pitchDiffs[i] - basePitch);
      const huber = err <= huberDelta ? err : huberDelta + 0.35 * (err - huberDelta);
      huberSum += huber * pts[i].weight;
    }
    const robustErr = huberSum / Math.max(totalW, 1e-6);
    const slopeErr = slopeErrSum / Math.max(totalW, 1e-6);

    // Gentle regularization toward scale = 1.0 and natural near-level handheld camera pitch
    const scaleReg = (scale - 1) * (scale - 1) * 0.25;
    const pitchNorm = basePitch / 11;
    const pitchPen = pitchNorm * pitchNorm * 0.22 + Math.max(0, Math.abs(basePitch) - 12) * 0.14;
    let priorPen = 0;
    if (priorYaw !== undefined && Number.isFinite(priorYaw)) {
      const dP = Math.abs(normalizeAngle180(startYawDeg - priorYaw));
      priorPen = 0.4 * (1 - Math.exp(-(dP * dP) / (2 * priorSigma * priorSigma)));
    }

    return { score: robustErr + slopeErr * 0.65 + scaleReg + pitchPen + priorPen, robustErr, basePitch };
  }

  // Coarse 360° (step 2°) × scale grid search
  let bestScore = Infinity;
  let bestErr = Infinity;
  let bestYaw = 0;
  let bestScale = 1;
  let bestPitch = 0;

  const bestPerYaw = new Float32Array(180).fill(Infinity);
  const topSeeds: Array<{ yaw: number; scale: number; score: number }> = [];

  for (const sc of scaleGrid) {
    for (let yi = 0; yi < 180; yi++) {
      const yaw = yi * 2;
      const res = evalPose(yaw, sc);
      if (res.score < bestPerYaw[yi]) bestPerYaw[yi] = res.score;
      if (res.score < bestScore) {
        bestScore = res.score;
        bestErr = res.robustErr;
        bestYaw = yaw;
        bestScale = sc;
        bestPitch = res.basePitch;
      }
      topSeeds.push({ yaw, scale: sc, score: res.score });
    }
  }

  // Refine around top 3 distinct yaw valleys (0.2° yaw × 0.02 scale)
  topSeeds.sort((a, b) => a.score - b.score);
  const refinedSeeds: Array<{ yaw: number; scale: number }> = [];
  for (const s of topSeeds) {
    if (refinedSeeds.length >= 3) break;
    if (!refinedSeeds.some((r) => Math.abs(normalizeAngle180(r.yaw - s.yaw)) < 14)) {
      refinedSeeds.push({ yaw: s.yaw, scale: s.scale });
    }
  }

  for (const seed of refinedSeeds) {
    const scMin = rawSpanDeg >= 15 ? Math.max(0.65, seed.scale - 0.08) : 1.0;
    const scMax = rawSpanDeg >= 15 ? Math.min(1.4, seed.scale + 0.08) : 1.0;
    const scStep = rawSpanDeg >= 15 ? 0.02 : 1.0;
    for (let sc = scMin; sc <= scMax + 1e-4; sc += scStep) {
      for (let dy = -2.0; dy <= 2.01; dy += 0.2) {
        const candYaw = normalizeAngle360(seed.yaw + dy);
        const res = evalPose(candYaw, sc);
        if (res.score < bestScore) {
          bestScore = res.score;
          bestErr = res.robustErr;
          bestYaw = candYaw;
          bestScale = sc;
          bestPitch = res.basePitch;
        }
      }
    }
  }

  // Second-best distinct valley (> 18° away) for uniqueness confidence
  let secondBest = Infinity;
  for (let yi = 0; yi < 180; yi++) {
    const yaw = yi * 2;
    if (Math.abs(normalizeAngle180(yaw - bestYaw)) > 18 && bestPerYaw[yi] < secondBest) {
      secondBest = bestPerYaw[yi];
    }
  }

  const errorScore = Math.exp(-bestErr / 1.9);
  const marginScore = Math.min(
    1,
    Math.max(0, (secondBest - bestScore) / Math.max(secondBest, 0.4)) * 2.5
  );
  const spanBonus = Math.min(0.15, (rawSpanDeg / 120) * 0.15);
  const confidence = Math.max(
    0.08,
    Math.min(0.99, errorScore * 0.5 + marginScore * 0.35 + spanBonus)
  );

  // Build visualization skyline points for the matched panoramic sweep
  const extractedSkylineDeg: Array<{ azimuthDeg: number; elevationDeg: number }> = [];
  for (let i = 0; i < nPts; i += 2) {
    const p = pts[i];
    extractedSkylineDeg.push({
      azimuthDeg: normalizeAngle360(bestYaw + p.deltaYaw * bestScale + p.localAz),
      elevationDeg: p.obsEl + p.deltaPitch * bestScale + bestPitch,
    });
  }

  const clampedPitch = Math.max(-25, Math.min(25, bestPitch));

  return {
    startYawDeg: Number(normalizeAngle360(bestYaw).toFixed(2)),
    basePitchDeg: Number(clampedPitch.toFixed(2)),
    panRateScale: Number(bestScale.toFixed(3)),
    confidence: Number(confidence.toFixed(2)),
    meanErrorDeg: Number(bestErr.toFixed(2)),
    extractedSkylineDeg,
  };
}
