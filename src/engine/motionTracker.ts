import type { PanKeyframe } from '../types';

export interface MotionTrackResult {
  keyframes: PanKeyframe[];
  totalSweepDeg: number;
  maxPitchDeltaDeg: number;
}

/**
 * Estimates frame-to-frame pixel shift (dx, dy) between two downscaled grayscale
 * images using normalized cross-correlation across terrain-focused horizontal bands.
 * Positive dx means scene features moved LEFT in the image (camera panned RIGHT / clockwise).
 */
export function estimateFrameShift(
  prevGray: Float32Array,
  currGray: Float32Array,
  width: number,
  height: number,
  maxDx = 36,
  maxDy = 10
): { dx: number; dy: number; score: number } {
  // Focus on middle & lower-middle terrain band (y = 25%..80%) to avoid moving clouds
  const yStart = Math.floor(height * 0.28);
  const yEnd = Math.floor(height * 0.78);
  const xStart = maxDx + 6;
  const xEnd = width - maxDx - 6;

  let bestDx = 0;
  let bestDy = 0;
  let bestScore = -Infinity;

  // Coarse 2px grid search first
  for (let dy = -maxDy; dy <= maxDy; dy += 2) {
    for (let dx = -maxDx; dx <= maxDx; dx += 2) {
      const score = computeNcc(prevGray, currGray, width, xStart, xEnd, yStart, yEnd, dx, dy, 2);
      if (score > bestScore) {
        bestScore = score;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }

  // Fine 1px refinement around best coarse match
  let refinedDx = bestDx;
  let refinedDy = bestDy;
  let refinedScore = bestScore;

  for (let dy = bestDy - 2; dy <= bestDy + 2; dy++) {
    for (let dx = bestDx - 2; dx <= bestDx + 2; dx++) {
      if (Math.abs(dx) > maxDx || Math.abs(dy) > maxDy) continue;
      const score = computeNcc(prevGray, currGray, width, xStart, xEnd, yStart, yEnd, dx, dy, 1);
      if (score > refinedScore) {
        refinedScore = score;
        refinedDx = dx;
        refinedDy = dy;
      }
    }
  }

  // Sub-pixel parabolic refinement along X
  let subDx = refinedDx;
  if (Math.abs(refinedDx) < maxDx) {
    const left = computeNcc(prevGray, currGray, width, xStart, xEnd, yStart, yEnd, refinedDx - 1, refinedDy, 1);
    const right = computeNcc(prevGray, currGray, width, xStart, xEnd, yStart, yEnd, refinedDx + 1, refinedDy, 1);
    const denom = 2 * (left - 2 * refinedScore + right);
    if (Math.abs(denom) > 1e-6) {
      subDx += Math.max(-0.5, Math.min(0.5, (left - right) / denom));
    }
  }

  // Note: If feature at x in prev appears at (x - dx) in curr, camera rotated clockwise (+yaw)
  return { dx: subDx, dy: refinedDy, score: refinedScore };
}

function computeNcc(
  prev: Float32Array,
  curr: Float32Array,
  width: number,
  xStart: number,
  xEnd: number,
  yStart: number,
  yEnd: number,
  dx: number,
  dy: number,
  stride: number
): number {
  let sumA = 0;
  let sumB = 0;
  let sumAA = 0;
  let sumBB = 0;
  let sumAB = 0;
  let n = 0;

  for (let y = yStart; y < yEnd; y += stride) {
    const rowA = y * width;
    const rowB = (y - dy) * width;
    for (let x = xStart; x < xEnd; x += stride) {
      const a = prev[rowA + x];
      const b = curr[rowB + (x - dx)];
      sumA += a;
      sumB += b;
      sumAA += a * a;
      sumBB += b * b;
      sumAB += a * b;
      n++;
    }
  }

  if (n < 16) return -1;
  const meanA = sumA / n;
  const meanB = sumB / n;
  const varA = sumAA - n * meanA * meanA;
  const varB = sumBB - n * meanB * meanB;
  const denom = Math.sqrt(Math.max(varA * varB, 1e-6));
  return (sumAB - n * meanA * meanB) / denom;
}

function imageDataToGray(data: Uint8ClampedArray, width: number, height: number): Float32Array {
  const gray = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) {
    gray[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  }
  return gray;
}

function seekVideo(video: HTMLVideoElement, timeSec: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onSeeked = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Failed to seek video frame'));
    };
    const cleanup = () => {
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
    };
    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onError, { once: true });
    video.currentTime = timeSec;
  });
}

/**
 * Samples keyframes across a Pixel pan video and optically tracks cumulative
 * horizontal & vertical camera rotation `(deltaYawDeg, deltaPitchDeg)`.
 */
export async function trackVideoPanMotion(
  videoUrl: string,
  hfovDeg: number,
  options?: { sampleCount?: number; onProgress?: (fraction: number) => void }
): Promise<MotionTrackResult> {
  const video = document.createElement('video');
  video.src = videoUrl;
  video.muted = true;
  video.playsInline = true;
  video.crossOrigin = 'anonymous';
  video.preload = 'auto';

  await new Promise<void>((resolve, reject) => {
    video.addEventListener('loadedmetadata', () => resolve(), { once: true });
    video.addEventListener('error', () => reject(new Error('Could not load video for motion tracking')), { once: true });
  });

  const duration = Math.max(video.duration || 1, 0.2);
  const aspect = video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9;

  const w = 200;
  const h = Math.max(80, Math.round(w / aspect));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D context unavailable');

  const sampleCount = options?.sampleCount ?? Math.min(48, Math.max(16, Math.round(duration * 3)));
  const degPerPxX = hfovDeg / w;
  const vfovDeg = (2 * Math.atan(Math.tan((hfovDeg * Math.PI) / 360) / aspect) * 180) / Math.PI;
  const degPerPxY = vfovDeg / h;

  const keyframes: PanKeyframe[] = [];
  let prevGray: Float32Array | null = null;
  let cumYaw = 0;
  let cumPitch = 0;
  let maxPitchDelta = 0;

  for (let i = 0; i < sampleCount; i++) {
    const t = Math.min(duration - 0.03, (duration * i) / Math.max(sampleCount - 1, 1));
    await seekVideo(video, t);
    ctx.drawImage(video, 0, 0, w, h);
    const frame = ctx.getImageData(0, 0, w, h);
    const currGray = imageDataToGray(frame.data, w, h);

    if (prevGray) {
      const shift = estimateFrameShift(prevGray, currGray, w, h);
      // Only trust shift if correlation is reasonably coherent
      if (shift.score > 0.25) {
        cumYaw += shift.dx * degPerPxX;
        cumPitch -= shift.dy * degPerPxY;
        maxPitchDelta = Math.max(maxPitchDelta, Math.abs(cumPitch));
      }
    }

    keyframes.push({
      timeSec: t,
      deltaYawDeg: Number(cumYaw.toFixed(3)),
      deltaPitchDeg: Number(cumPitch.toFixed(3)),
    });

    prevGray = currGray;
    options?.onProgress?.((i + 1) / sampleCount);
  }

  video.src = '';
  return {
    keyframes,
    totalSweepDeg: Number(cumYaw.toFixed(2)),
    maxPitchDeltaDeg: Number(maxPitchDelta.toFixed(2)),
  };
}
