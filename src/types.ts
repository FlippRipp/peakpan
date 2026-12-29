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
  calibratedBy: 'default' | 'skyline' | 'manual' | 'landmarks' | 'exif-compass';
}

export interface Viewpoint {
  id: string;
  name: string;
  subtitle?: string;
  location: GeoPoint;
  cameraHeightM: number;
  source: 'demo' | 'video' | 'photo';
  videoUrl?: string;
  imageUrl?: string;
  fileName?: string;
  durationSec: number;
  width: number;
  height: number;
  recordedAt?: string;
  calibration: VideoCalibration;
  demoTheme?: 'golden' | 'midday' | 'alpenglow' | 'clear';
  motionTracked?: boolean;
  gpsSource?: 'mp4-metadata' | 'exif-metadata' | 'inferred' | 'manual' | 'unplaced' | 'demo';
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
  stopNumber?: number;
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

// --- Trail Routing & Hike Reconstruction Types ---

export interface TrailNode {
  id: string;
  lat: number;
  lon: number;
}

export interface TrailEdge {
  from: string;
  to: string;
  highway: string;
  name?: string;
  ref?: string;
}

export interface TrailGraph {
  source: 'osm' | 'gc-sendero';
  nodes: Map<string, TrailNode>;
  edges: TrailEdge[];
  /** Individual trail polylines for map visualization */
  polylines: Array<{ name?: string; ref?: string; highway: string; coords: Array<[number, number]> }>;
}

export interface ReconstructedLeg {
  fromViewpointId: string;
  toViewpointId: string;
  mode: 'osm-trail' | 'gc-sendero' | 'direct';
  trailNames: string[];
  coords: Array<{ lat: number; lon: number }>;
  distanceM: number;
}

export interface ElevationSample {
  distM: number;
  altM: number;
  lat: number;
  lon: number;
}

export interface RouteStopMarker {
  viewpointId: string;
  stopNumber: number;
  name: string;
  source: Viewpoint['source'];
  distM: number;
  altM: number;
  lat: number;
  lon: number;
  recordedAt?: string;
}

export interface HikeStats {
  totalDistanceM: number;
  ascentM: number;
  descentM: number;
  totalVerticalM: number; // ascentM + descentM
  minAltM: number;
  maxAltM: number;
  matchedTrailLegs: number;
  totalLegs: number;
  profile: ElevationSample[];
  stopMarkers: RouteStopMarker[];
}

export interface HikeRoute {
  orderedViewpointIds: string[];
  legs: ReconstructedLeg[];
  fullPath: Array<{ lat: number; lon: number }>;
  stats: HikeStats;
  trailSource: 'osm' | 'gc-sendero';
}

export type MapLayerStyle = 'hybrid' | 'satellite' | 'topo';
export type WorkspaceView = 'route' | 'split' | 'viewer';
