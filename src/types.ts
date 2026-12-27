export interface GeoPoint {
  lat: number;
  lon: number;
  alt: number; // meters above sea level
}

export interface PanKeyframe {
  timeSec: number;
  deltaYawDeg: number; // relative to t = 0
  deltaPitchDeg: number; // relative to t = 0
}

export interface VideoCalibration {
  startYawDeg: number; // compass heading at t = 0 (0 = N, 90 = E, 180 = S, 270 = W)
  basePitchDeg: number; // camera vertical pitch at t = 0 (+ = looking up)
  rollDeg: number; // horizon roll (+ = clockwise)
  hfovDeg: number; // horizontal field of view in degrees
  panRateScale: number; // multiplier on tracked/linear pan curve
  linearSweepDeg: number; // total pan sweep if keyframes are empty (+ = clockwise)
  keyframes: PanKeyframe[];
  calibratedBy: 'default' | 'skyline' | 'manual' | 'landmarks';
}

export interface Viewpoint {
  id: string;
  name: string;
  subtitle?: string;
  location: GeoPoint;
  cameraHeightM: number;
  source: 'demo' | 'video';
  videoUrl?: string;
  fileName?: string;
  durationSec: number;
  width: number;
  height: number;
  recordedAt?: string;
  calibration: VideoCalibration;
  demoTheme?: 'golden' | 'midday' | 'alpenglow' | 'clear';
  motionTracked?: boolean;
  gpsSource?: 'mp4-metadata' | 'manual' | 'demo';
}

export interface Peak {
  id: string;
  name: string;
  location: GeoPoint;
  prominenceM?: number;
  category: 'peak' | 'rock' | 'pass' | 'village';
}

export interface CameraPose {
  yawDeg: number;
  pitchDeg: number;
  rollDeg: number;
  hfovDeg: number;
  aspectRatio: number; // width / height
}

export interface RidgeSample {
  azimuthDeg: number;
  elevationDeg: number;
  distanceM: number;
}

export interface HorizonProfile {
  origin: GeoPoint;
  stepDeg: number;
  elevationsDeg: Float32Array;
  distancesM: Float32Array;
  ridgeLayers: RidgeSample[][];
  source: 'terrarium' | 'synthetic-gc';
}

export interface ProjectedPin {
  id: string;
  kind: 'viewpoint' | 'peak';
  label: string;
  subtitle?: string;
  azimuthDeg: number;
  elevationDeg: number;
  distanceM: number;
  elevationDeltaM: number;
  altitudeM: number;
  screenX: number; // 0..1
  screenY: number; // 0..1
  inFrame: boolean;
  visible: boolean;
  occludedByM: number;
  targetViewpointId?: string;
}

export interface SkylineMatchResult {
  startYawDeg: number;
  basePitchDeg: number;
  confidence: number; // 0..1
  meanErrorDeg: number;
  extractedSkylineDeg: Array<{ azimuthDeg: number; elevationDeg: number }>;
}
