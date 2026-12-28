import type { CameraPose, GeoPoint, VideoCalibration } from '../types';

export const EARTH_RADIUS_M = 6371008.8;
const REFRACTION_K = 0.13; // standard atmospheric refraction coefficient
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

export function normalizeAngle360(deg: number): number {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
}

export function normalizeAngle180(deg: number): number {
  let a = ((deg + 180) % 360 + 360) % 360 - 180;
  if (a === -180) a = 180;
  return a;
}

export function compassLabel(deg: number): string {
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const idx = Math.round(normalizeAngle360(deg) / 22.5) % 16;
  return dirs[idx];
}

export interface ENUOffset {
  east: number;
  north: number;
  up: number;
}

/**
 * Converts target lat/lon/alt into a local tangent East-North-Up (meters) vector
 * relative to origin using spherical Earth approximation accurate to <0.3% over 100 km.
 */
export function latLonAltToENU(origin: GeoPoint, target: GeoPoint): ENUOffset {
  const lat0 = origin.lat * DEG2RAD;
  const dLat = (target.lat - origin.lat) * DEG2RAD;
  const dLon = (target.lon - origin.lon) * DEG2RAD;

  const north = dLat * EARTH_RADIUS_M;
  const east = dLon * EARTH_RADIUS_M * Math.cos(lat0);
  const horizDistSq = east * east + north * north;

  // Account for Earth curvature drop and standard atmospheric refraction
  const curvatureDrop = (horizDistSq * (1 - REFRACTION_K)) / (2 * EARTH_RADIUS_M);
  const up = target.alt - origin.alt - curvatureDrop;

  return { east, north, up };
}

export interface LookAngles {
  azimuthDeg: number; // 0..360 (0 = North, 90 = East)
  elevationDeg: number; // -90..+90
  horizontalDistanceM: number;
  slantDistanceM: number;
  elevationDeltaM: number;
}

export function computeLookAngles(origin: GeoPoint, target: GeoPoint): LookAngles {
  const { east, north, up } = latLonAltToENU(origin, target);
  const horizontalDistanceM = Math.hypot(east, north);
  const slantDistanceM = Math.hypot(horizontalDistanceM, up);

  const azimuthDeg = normalizeAngle360(Math.atan2(east, north) * RAD2DEG);
  const elevationDeg = horizontalDistanceM < 1e-3
    ? (up >= 0 ? 90 : -90)
    : Math.atan2(up, horizontalDistanceM) * RAD2DEG;

  return {
    azimuthDeg,
    elevationDeg,
    horizontalDistanceM,
    slantDistanceM,
    elevationDeltaM: target.alt - origin.alt,
  };
}

/**
 * Evaluates the camera's (yaw, pitch, roll) at timestamp `timeSec` for a video pan.
 */
export function evaluateCameraPose(
  calibration: VideoCalibration,
  timeSec: number,
  durationSec: number,
  aspectRatio: number
): CameraPose {
  const safeDuration = Math.max(durationSec, 0.001);
  const t = Math.max(0, Math.min(safeDuration, timeSec));
  const kf = calibration.keyframes;

  let deltaYaw = 0;
  let deltaPitch = 0;

  if (kf.length >= 2) {
    if (t <= kf[0].timeSec) {
      deltaYaw = kf[0].deltaYawDeg;
      deltaPitch = kf[0].deltaPitchDeg;
    } else if (t >= kf[kf.length - 1].timeSec) {
      deltaYaw = kf[kf.length - 1].deltaYawDeg;
      deltaPitch = kf[kf.length - 1].deltaPitchDeg;
    } else {
      // Binary search for bracketing keyframes
      let lo = 0;
      let hi = kf.length - 1;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (kf[mid].timeSec <= t) lo = mid;
        else hi = mid;
      }
      const a = kf[lo];
      const b = kf[hi];
      const span = Math.max(b.timeSec - a.timeSec, 1e-6);
      const alpha = (t - a.timeSec) / span;
      deltaYaw = a.deltaYawDeg + (b.deltaYawDeg - a.deltaYawDeg) * alpha;
      deltaPitch = a.deltaPitchDeg + (b.deltaPitchDeg - a.deltaPitchDeg) * alpha;
    }
  } else {
    const frac = t / safeDuration;
    deltaYaw = calibration.linearSweepDeg * frac;
    deltaPitch = 0;
  }

  return {
    yawDeg: normalizeAngle360(calibration.startYawDeg + deltaYaw * calibration.panRateScale),
    pitchDeg: calibration.basePitchDeg + deltaPitch * calibration.panRateScale,
    rollDeg: calibration.rollDeg,
    hfovDeg: calibration.hfovDeg,
    aspectRatio,
  };
}

/**
 * Finds the timestamp in a video pan whose camera yaw is closest to `targetAzimuthDeg`.
 * Great for auto-seeking when jumping from one viewpoint to another!
 */
export function findBestTimeForAzimuth(
  calibration: VideoCalibration,
  durationSec: number,
  targetAzimuthDeg: number,
  samples = 120
): number {
  let bestTime = durationSec * 0.5;
  let bestErr = Infinity;

  for (let i = 0; i <= samples; i++) {
    const t = (durationSec * i) / samples;
    const pose = evaluateCameraPose(calibration, t, durationSec, 16 / 9);
    const err = Math.abs(normalizeAngle180(pose.yawDeg - targetAzimuthDeg));
    if (err < bestErr) {
      bestErr = err;
      bestTime = t;
    }
  }
  return bestTime;
}

export interface ScreenProjection {
  x: number; // normalized 0..1 (0 = left edge, 1 = right edge)
  y: number; // normalized 0..1 (0 = top edge, 1 = bottom edge)
  inFront: boolean;
  inFrame: boolean;
}

/**
 * Rectilinear (pinhole) 3D projection from world (azimuthDeg, elevationDeg)
 * to normalized screen coordinates (x, y) using full yaw/pitch/roll camera rotation.
 *
 * World frame: X = East, Y = North, Z = Up.
 * Camera frame: cx = right, cy = up, cz = forward.
 */
export function projectDirectionToScreen(
  azimuthDeg: number,
  elevationDeg: number,
  pose: CameraPose
): ScreenProjection {
  const az = azimuthDeg * DEG2RAD;
  const el = elevationDeg * DEG2RAD;

  // Unit vector in world ENU
  const cosEl = Math.cos(el);
  const wx = cosEl * Math.sin(az); // East
  const wy = cosEl * Math.cos(az); // North
  const wz = Math.sin(el); // Up

  // 1. Rotate by -yaw around world Up (Z) so camera forward lies in Y-Z plane
  const yaw = pose.yawDeg * DEG2RAD;
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const x1 = wx * cy - wy * sy; // camera right before roll
  const y1 = wx * sy + wy * cy; // camera horizontal forward
  const z1 = wz; // world up

  // 2. Rotate by -pitch around camera right (X1)
  const pitch = pose.pitchDeg * DEG2RAD;
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const x2 = x1;
  const forward = y1 * cp + z1 * sp;
  const up2 = -y1 * sp + z1 * cp;

  // 3. Rotate by roll around camera forward axis
  const roll = pose.rollDeg * DEG2RAD;
  const cr = Math.cos(roll);
  const sr = Math.sin(roll);
  const right = x2 * cr - up2 * sr;
  const up = x2 * sr + up2 * cr;

  if (forward <= 1e-4) {
    return { x: right >= 0 ? 2 : -1, y: 0.5, inFront: false, inFrame: false };
  }

  const tanHalfHfov = Math.tan((pose.hfovDeg * 0.5) * DEG2RAD);
  const tanHalfVfov = tanHalfHfov / Math.max(pose.aspectRatio, 0.1);

  const ndcX = (right / forward) / tanHalfHfov; // -1..+1
  const ndcY = (up / forward) / tanHalfVfov; // -1..+1

  const x = 0.5 + ndcX * 0.5;
  const y = 0.5 - ndcY * 0.5;
  const inFrame = x >= -0.05 && x <= 1.05 && y >= -0.05 && y <= 1.05;

  return { x, y, inFront: true, inFrame };
}

/**
 * Inverse rectilinear projection: given normalized screen point (nx, ny) in [0, 1],
 * returns the world (azimuthDeg, elevationDeg) that pixel looks toward.
 */
export function unprojectScreenToDirection(
  nx: number,
  ny: number,
  pose: CameraPose
): { azimuthDeg: number; elevationDeg: number } {
  const tanHalfHfov = Math.tan((pose.hfovDeg * 0.5) * DEG2RAD);
  const tanHalfVfov = tanHalfHfov / Math.max(pose.aspectRatio, 0.1);

  const right = (nx - 0.5) * 2 * tanHalfHfov;
  const up = (0.5 - ny) * 2 * tanHalfVfov;
  const forward = 1.0;

  // Inverse roll
  const roll = pose.rollDeg * DEG2RAD;
  const cr = Math.cos(roll);
  const sr = Math.sin(roll);
  const x2 = right * cr + up * sr;
  const up2 = -right * sr + up * cr;

  // Inverse pitch
  const pitch = pose.pitchDeg * DEG2RAD;
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const x1 = x2;
  const y1 = forward * cp - up2 * sp;
  const z1 = forward * sp + up2 * cp;

  // Inverse yaw
  const yaw = pose.yawDeg * DEG2RAD;
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const wx = x1 * cy + y1 * sy;
  const wy = -x1 * sy + y1 * cy;
  const wz = z1;

  const horiz = Math.hypot(wx, wy);
  return {
    azimuthDeg: normalizeAngle360(Math.atan2(wx, wy) * RAD2DEG),
    elevationDeg: Math.atan2(wz, horiz) * RAD2DEG,
  };
}

/**
 * Given a user clicking pixel (nx, ny) on the current video frame and saying
 * "that pixel is actually at known world (targetAzDeg, targetElDeg)",
 * returns the exact adjustment to `startYawDeg` and `basePitchDeg`.
 */
export function solveSinglePointCalibration(
  currentCalibration: VideoCalibration,
  currentPose: CameraPose,
  clickNx: number,
  clickNy: number,
  targetAzDeg: number,
  targetElDeg: number
): Partial<VideoCalibration> {
  const clicked = unprojectScreenToDirection(clickNx, clickNy, currentPose);
  const dYaw = normalizeAngle180(targetAzDeg - clicked.azimuthDeg);
  const dPitch = targetElDeg - clicked.elevationDeg;

  return {
    startYawDeg: normalizeAngle360(currentCalibration.startYawDeg + dYaw),
    basePitchDeg: Math.max(-45, Math.min(45, currentCalibration.basePitchDeg + dPitch)),
    calibratedBy: 'landmarks',
  };
}

export function formatDistance(meters: number): string {
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(meters < 10000 ? 1 : 0)} km`;
}

export function formatElevationDelta(deltaM: number): string {
  const sign = deltaM >= 0 ? '+' : '−';
  return `${sign}${Math.abs(Math.round(deltaM))} m`;
}
