import type { PanKeyframe } from '../types';
import { extractSkylineWithWeights, type VideoSkylineSample } from './skylineMatcher';

export interface MotionTrackResult {
  keyframes: PanKeyframe[];
  totalSweepDeg: number;
  maxPitchDeltaDeg: number;
  sampledSkylines: VideoSkylineSample[];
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
    if (Math.abs(video.currentTime - timeSec) < 0.005 && video.readyState >= 2) {
      resolve();
      return;
    }

    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
      if (err) reject(err);
      else resolve();
    };

    const onSeeked = () => finish();
    const onError = () => finish(new Error('Failed to seek video frame'));
    const timer = window.setTimeout(() => finish(), 2500);

    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onError, { once: true });
    video.currentTime = timeSec;
  });
}

function releaseVideoElement(video: HTMLVideoElement): void {
  try {
    video.pause();
    video.removeAttribute('src');
    video.load();
  } catch {
    // ignore cleanup errors
  }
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
  video.muted = true;
  video.playsInline = true;
  video.crossOrigin = 'anonymous';
  // Use 'metadata' instead of 'auto' so Chrome streams keyframes on demand via Range
  // instead of buffering entire 200MB+ 4K Pixel MP4s into mobile RAM.
  video.preload = 'metadata';

  const canvas = document.createElement('canvas');

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(loadTimer);
        video.removeEventListener('loadeddata', onReady);
        video.removeEventListener('canplay', onReady);
        video.removeEventListener('error', onErr);
        if (err) reject(err);
        else resolve();
      };
      const onReady = () => finish();
      const onErr = () => finish(new Error('Could not load video for motion tracking'));
      const loadTimer = window.setTimeout(
        () => finish(new Error('Timed out loading video for motion tracking')),
        12000
      );
      video.addEventListener('loadeddata', onReady, { once: true });
      video.addEventListener('canplay', onReady, { once: true });
      video.addEventListener('error', onErr, { once: true });
      video.src = videoUrl;
      video.load();
    });

    const duration = Math.max(
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 1,
      0.2
    );
    const aspect =
      video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9;

    // Use crisp width for both portrait (9:16) and landscape (16:9) Pixel videos
    const w = aspect < 1 ? 168 : 220;
    const h = Math.max(96, Math.min(360, Math.round(w / aspect)));
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas 2D context unavailable');

    const sampleCount = options?.sampleCount ?? Math.min(36, Math.max(14, Math.round(duration * 2.5)));
    const degPerPxX = hfovDeg / w;
    const vfovDeg = (2 * Math.atan(Math.tan((hfovDeg * Math.PI) / 360) / aspect) * 180) / Math.PI;
    const degPerPxY = vfovDeg / h;
    const maxDx = Math.max(24, Math.min(44, Math.floor(w * 0.22)));
    const maxDy = Math.max(8, Math.min(18, Math.floor(h * 0.08)));

    // Capture ~8 evenly spaced skylines across the pan video for multi-frame panoramic DEM alignment
    const targetSkylineSamples = Math.min(9, Math.max(4, Math.round(duration * 0.9)));
    const skylineStride = Math.max(
      1,
      Math.floor((sampleCount - 1) / Math.max(1, targetSkylineSamples - 1))
    );

    const keyframes: PanKeyframe[] = [];
    const sampledSkylines: VideoSkylineSample[] = [];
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
        const shift = estimateFrameShift(prevGray, currGray, w, h, maxDx, maxDy);
        // Only trust shift if correlation is reasonably coherent
        if (shift.score > 0.25) {
          cumYaw += shift.dx * degPerPxX;
          cumPitch -= shift.dy * degPerPxY;
          maxPitchDelta = Math.max(maxPitchDelta, Math.abs(cumPitch));
        }
      }

      const dYaw = Number(cumYaw.toFixed(3));
      const dPitch = Number(cumPitch.toFixed(3));
      keyframes.push({
        timeSec: t,
        deltaYawDeg: dYaw,
        deltaPitchDeg: dPitch,
      });

      if (i % skylineStride === 0 || i === sampleCount - 1) {
        const { skylineNormY, weights, quality } = extractSkylineWithWeights(frame, 64);
        sampledSkylines.push({
          timeSec: t,
          deltaYawDeg: dYaw,
          deltaPitchDeg: dPitch,
          skylineNormY,
          weights,
          quality,
        });
      }

      prevGray = currGray;
      options?.onProgress?.((i + 1) / sampleCount);
    }

    return {
      keyframes,
      totalSweepDeg: Number(cumYaw.toFixed(2)),
      maxPitchDeltaDeg: Number(maxPitchDelta.toFixed(2)),
      sampledSkylines,
    };
  } finally {
    releaseVideoElement(video);
    canvas.width = 0;
    canvas.height = 0;
  }
}
