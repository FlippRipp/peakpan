import * as maplibregl from 'maplibre-gl';

export interface CrispGeoPoint {
  lat: number;
  lon: number;
  altM: number;
}

export interface CrispPolylineSpec {
  id: string;
  points: CrispGeoPoint[];
  color: [number, number, number]; // 0..1 RGB
  opacity: number; // 0..1
  widthPx: number; // screen-space CSS width (scaled by pixelRatio internally)
  softGlow?: boolean; // soft radial halo falloff instead of crisp edge
  dashPx?: [number, number]; // [dash, gap] in screen pixels
  hoverM?: number; // meters lifted above terrain surface
  minWidthScale?: number; // minimum perspective scale for far segments (default 0.55)
}

export interface CrispConeSpec {
  lat: number;
  lon: number;
  altM: number;
  yawDeg: number;
  hfovDeg: number;
  radiusM: number;
  fillColor: [number, number, number];
  fillOpacity: number;
  outlineColor: [number, number, number];
  outlineOpacity: number;
  outlineWidthPx: number;
  rayColor?: [number, number, number];
  rayOpacity?: number;
  rayWidthPx?: number;
  hoverM?: number;
}

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const EARTH_RADIUS_M = 6371008.8;

function offsetPoint(lat: number, lon: number, bearingDeg: number, distM: number): { lat: number; lon: number } {
  const b = bearingDeg * DEG2RAD;
  const dLat = (distM * Math.cos(b)) / EARTH_RADIUS_M;
  const dLon = (distM * Math.sin(b)) / (EARTH_RADIUS_M * Math.max(0.15, Math.cos(lat * DEG2RAD)));
  return {
    lat: lat + dLat * RAD2DEG,
    lon: lon + dLon * RAD2DEG,
  };
}

/**
 * Computes `out = M * translate(tx, ty, tz)` in Float64 so our GPU vertices can live
 * Relative-To-Center (RTC), giving millimeter Float32 precision even at zoom 22!
 */
function translateMat4Float64(
  m: ArrayLike<number>,
  tx: number,
  ty: number,
  tz: number,
  out: Float32Array
): void {
  for (let i = 0; i < 12; i++) out[i] = m[i];
  out[12] = m[0] * tx + m[4] * ty + m[8] * tz + m[12];
  out[13] = m[1] * tx + m[5] * ty + m[9] * tz + m[13];
  out[14] = m[2] * tx + m[6] * ty + m[10] * tz + m[14];
  out[15] = m[3] * tx + m[7] * ty + m[11] * tz + m[15];
}

// Analytical capsule-SDF screen-space anti-aliased 3D ribbon shaders (WebGL1/2 compatible)
const RIBBON_VERT = `
precision highp float;

attribute vec3 a_posA;
attribute vec3 a_posB;
attribute vec3 a_corner;   // x: 0 at A / 1 at B, y: -1..+1 side, z: cumulative meters at A
attribute float a_segMeters;

uniform mat4 u_matrix;
uniform vec2 u_viewport;
uniform float u_halfWidthPx;
uniform float u_pixelRatio;
uniform float u_minScale;

varying float v_alongPx;
varying float v_perpPx;
varying float v_segLenPx;
varying float v_radiusPx;
varying float v_cumPx;

void main() {
  vec4 clipA = u_matrix * vec4(a_posA, 1.0);
  vec4 clipB = u_matrix * vec4(a_posB, 1.0);

  float eps = 0.0001;
  if (clipA.w < eps && clipB.w < eps) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  float tStart = 0.0;
  float tEnd = 1.0;
  if (clipA.w < eps) {
    tStart = (eps - clipA.w) / (clipB.w - clipA.w);
    clipA = mix(clipA, clipB, tStart);
  } else if (clipB.w < eps) {
    tEnd = (eps - clipB.w) / (clipA.w - clipB.w);
    clipB = mix(clipB, clipA, tEnd);
  }

  vec2 ndcA = clipA.xy / clipA.w;
  vec2 ndcB = clipB.xy / clipB.w;
  vec2 pxA = ndcA * 0.5 * u_viewport;
  vec2 pxB = ndcB * 0.5 * u_viewport;
  vec2 diffPx = pxB - pxA;
  float segLenPx = length(diffPx);

  vec2 dir = segLenPx > 0.001 ? diffPx / segLenPx : vec2(1.0, 0.0);
  vec2 perp = vec2(-dir.y, dir.x);

  float endFlag = a_corner.x;
  float side = a_corner.y;
  vec4 baseClip = mix(clipA, clipB, endFlag);

  // Subtle distance-aware width scaling in screen space:
  // baseClip.w is in camera-space pixels (~u_viewport.y at map center), so close-up lines
  // stay razor-sharp & exact width while distant mountain ridges taper gently for 3D depth!
  float refW = max(200.0, u_viewport.y * 1.1);
  float depthScale = clamp(pow(refW / max(refW, baseClip.w), 0.2), u_minScale, 1.0);
  float radiusPx = max(0.55 * u_pixelRatio, u_halfWidthPx * depthScale);
  float padPx = radiusPx + 1.25 * u_pixelRatio;

  float capExtend = (endFlag * 2.0 - 1.0) * padPx;
  vec2 offsetPx = dir * capExtend + perp * (side * padPx);

  vec4 outClip = baseClip;
  outClip.xy += (offsetPx * 2.0 / u_viewport) * outClip.w;
  // Tiny depth bias prevents z-fighting with the terrain triangle surface while preserving ridge occlusion
  outClip.z -= 0.00011 * outClip.w;

  gl_Position = outClip;
  v_alongPx = endFlag * segLenPx + capExtend;
  v_perpPx = side * padPx;
  v_segLenPx = segLenPx;
  v_radiusPx = radiusPx;

  float pxPerMeter = a_segMeters > 0.01 ? (segLenPx / max(0.01, a_segMeters * max(0.05, 1.0 - tStart))) : 1.0;
  v_cumPx = a_corner.z * clamp(pxPerMeter, 0.05, 40.0) + v_alongPx;
}
`;

const RIBBON_FRAG = `
precision highp float;

uniform vec3 u_color;
uniform float u_opacity;
uniform float u_softGlow;
uniform float u_dashPx;
uniform float u_gapPx;
uniform float u_pixelRatio;

varying float v_alongPx;
varying float v_perpPx;
varying float v_segLenPx;
varying float v_radiusPx;
varying float v_cumPx;

void main() {
  if (u_opacity <= 0.002) discard;

  // Exact analytical capsule signed distance for round caps & seamless round vertex joins
  float dx = max(0.0, max(-v_alongPx, v_alongPx - v_segLenPx));
  float d = length(vec2(dx, v_perpPx));

  float coverage;
  if (u_softGlow > 0.5) {
    float normD = clamp(d / max(0.5, v_radiusPx), 0.0, 1.0);
    coverage = pow(1.0 - normD, 2.2);
  } else {
    float aa = 0.85 * u_pixelRatio;
    coverage = 1.0 - smoothstep(v_radiusPx - aa, v_radiusPx + aa, d);
  }

  if (u_dashPx > 0.5 && u_gapPx > 0.5) {
    float period = u_dashPx + u_gapPx;
    float m = mod(v_cumPx, period);
    float aaDash = 0.9 * u_pixelRatio;
    float dashCov = (1.0 - smoothstep(u_dashPx - aaDash, u_dashPx + aaDash, m)) *
                    smoothstep(0.0, aaDash, m + aaDash * 0.5);
    coverage *= dashCov;
  }

  float a = u_opacity * coverage;
  if (a <= 0.003) discard;
  // Premultiplied alpha as required by MapLibre CustomLayerInterface
  gl_FragColor = vec4(u_color * a, a);
}
`;

// Smooth radial-gradient translucent 3D terrain-hugging view cone fill shaders
const CONE_VERT = `
precision highp float;

attribute vec3 a_pos;
attribute float a_radial; // 0 at apex -> 1 at outer arc

uniform mat4 u_matrix;
varying float v_radial;

void main() {
  vec4 clip = u_matrix * vec4(a_pos, 1.0);
  clip.z -= 0.00008 * clip.w;
  gl_Position = clip;
  v_radial = a_radial;
}
`;

const CONE_FRAG = `
precision highp float;

uniform vec3 u_color;
uniform float u_opacity;
varying float v_radial;

void main() {
  if (u_opacity <= 0.002) discard;
  // Smooth falloff from bright near stop apex toward translucent outer arc
  float falloff = mix(1.0, 0.22, smoothstep(0.05, 1.0, v_radial));
  float a = u_opacity * falloff;
  if (a <= 0.003) discard;
  gl_FragColor = vec4(u_color * a, a);
}
`;

function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createProgram(
  gl: WebGLRenderingContext,
  vertSrc: string,
  fragSrc: string
): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

interface RibbonGpuDraw {
  vertexData: Float32Array;
  vertexCount: number;
  color: [number, number, number];
  opacity: number;
  widthPx: number;
  softGlow: boolean;
  dashPx: [number, number];
  minWidthScale: number;
}

interface ConeGpuDraw {
  fillVertices: Float32Array;
  fillCount: number;
  fillColor: [number, number, number];
  fillOpacity: number;
  outlineDraw: RibbonGpuDraw | null;
  rayDraw: RibbonGpuDraw | null;
}

/**
 * Native-resolution, depth-tested WebGL 3D custom MapLibre layer for trail lines and view cones.
 *
 * Unlike MapLibre's standard `line` and `fill` layers (which get baked into low-resolution
 * terrain tile RTT textures and blur heavily when zoomed in close), this layer renders directly
 * into the main 3D WebGL framebuffer every frame with:
 * - Analytical capsule-SDF screen-space anti-aliasing (razor-sharp at zoom 10..22+)
 * - True 3D terrain depth occlusion (hidden cleanly behind mountain ridges)
 * - Relative-To-Center (RTC) Float64 projection (zero vertex jitter at close range)
 * - Zero MapLibre terrain RTT flushes or GeoJSON worker churn!
 */
export class Crisp3DVectorLayer implements maplibregl.CustomLayerInterface {
  readonly id: string;
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: maplibregl.Map | null = null;
  private gl: WebGLRenderingContext | null = null;
  private ribbonProg: WebGLProgram | null = null;
  private coneProg: WebGLProgram | null = null;
  private vbo: WebGLBuffer | null = null;

  // Cached uniform/attribute locations
  private rLoc: {
    a_posA: number;
    a_posB: number;
    a_corner: number;
    a_segMeters: number;
    u_matrix: WebGLUniformLocation | null;
    u_viewport: WebGLUniformLocation | null;
    u_halfWidthPx: WebGLUniformLocation | null;
    u_pixelRatio: WebGLUniformLocation | null;
    u_minScale: WebGLUniformLocation | null;
    u_color: WebGLUniformLocation | null;
    u_opacity: WebGLUniformLocation | null;
    u_softGlow: WebGLUniformLocation | null;
    u_dashPx: WebGLUniformLocation | null;
    u_gapPx: WebGLUniformLocation | null;
  } | null = null;

  private cLoc: {
    a_pos: number;
    a_radial: number;
    u_matrix: WebGLUniformLocation | null;
    u_color: WebGLUniformLocation | null;
    u_opacity: WebGLUniformLocation | null;
  } | null = null;

  private originX = 0;
  private originY = 0;
  private hasOrigin = false;
  private terrainExaggeration = 1;
  private is3D = true;

  private polylineSpecs: CrispPolylineSpec[] = [];
  private coneSpec: CrispConeSpec | null = null;

  private ribbonDraws: RibbonGpuDraw[] = [];
  private coneDraw: ConeGpuDraw | null = null;
  private polylinesDirty = true;
  private coneDirty = true;
  private hadFallbackElevation = false;
  private lastSampleZoomBucket = -999;
  private lastSampleMs = 0;
  private idleRedrapeDone = false;
  private onMapIdle: (() => void) | null = null;

  private rtcMatrix = new Float32Array(16);

  constructor(id: string, terrainExaggeration = 1, is3D = true) {
    this.id = id;
    this.terrainExaggeration = terrainExaggeration;
    this.is3D = is3D;
  }

  setTerrainMode(is3D: boolean, exaggeration: number): void {
    if (this.is3D !== is3D || Math.abs(this.terrainExaggeration - exaggeration) > 1e-4) {
      this.is3D = is3D;
      this.terrainExaggeration = exaggeration;
      this.polylinesDirty = true;
      this.coneDirty = true;
      this.idleRedrapeDone = false;
      this.map?.triggerRepaint();
    }
  }

  /**
   * Marks geometry dirty so terrain elevations are re-queried after new Mapterhorn DEM tiles stream in.
   */
  invalidateTerrainElevations(): void {
    let changed = false;
    if (this.polylineSpecs.length > 0) {
      this.polylinesDirty = true;
      changed = true;
    }
    if (this.coneSpec) {
      this.coneDirty = true;
      changed = true;
    }
    if (changed) {
      this.idleRedrapeDone = false;
      this.map?.triggerRepaint();
    }
  }

  setPolylines(specs: CrispPolylineSpec[]): void {
    this.polylineSpecs = specs;
    this.polylinesDirty = true;
    this.idleRedrapeDone = false;
    this.map?.triggerRepaint();
  }

  setCone(spec: CrispConeSpec | null): void {
    this.coneSpec = spec;
    this.coneDirty = true;
    this.idleRedrapeDone = false;
    this.map?.triggerRepaint();
  }

  onAdd(map: maplibregl.Map, gl: WebGLRenderingContext): void {
    this.map = map;
    this.gl = gl;

    this.onMapIdle = () => {
      if (this.idleRedrapeDone || !this.is3D) return;
      this.idleRedrapeDone = true;
      if (this.polylineSpecs.length > 0 || this.coneSpec) {
        this.polylinesDirty = this.polylineSpecs.length > 0;
        this.coneDirty = Boolean(this.coneSpec);
        this.map?.triggerRepaint();
      }
    };
    map.on('idle', this.onMapIdle);

    this.ribbonProg = createProgram(gl, RIBBON_VERT, RIBBON_FRAG);
    this.coneProg = createProgram(gl, CONE_VERT, CONE_FRAG);
    this.vbo = gl.createBuffer();

    if (this.ribbonProg) {
      this.rLoc = {
        a_posA: gl.getAttribLocation(this.ribbonProg, 'a_posA'),
        a_posB: gl.getAttribLocation(this.ribbonProg, 'a_posB'),
        a_corner: gl.getAttribLocation(this.ribbonProg, 'a_corner'),
        a_segMeters: gl.getAttribLocation(this.ribbonProg, 'a_segMeters'),
        u_matrix: gl.getUniformLocation(this.ribbonProg, 'u_matrix'),
        u_viewport: gl.getUniformLocation(this.ribbonProg, 'u_viewport'),
        u_halfWidthPx: gl.getUniformLocation(this.ribbonProg, 'u_halfWidthPx'),
        u_pixelRatio: gl.getUniformLocation(this.ribbonProg, 'u_pixelRatio'),
        u_minScale: gl.getUniformLocation(this.ribbonProg, 'u_minScale'),
        u_color: gl.getUniformLocation(this.ribbonProg, 'u_color'),
        u_opacity: gl.getUniformLocation(this.ribbonProg, 'u_opacity'),
        u_softGlow: gl.getUniformLocation(this.ribbonProg, 'u_softGlow'),
        u_dashPx: gl.getUniformLocation(this.ribbonProg, 'u_dashPx'),
        u_gapPx: gl.getUniformLocation(this.ribbonProg, 'u_gapPx'),
      };
    }

    if (this.coneProg) {
      this.cLoc = {
        a_pos: gl.getAttribLocation(this.coneProg, 'a_pos'),
        a_radial: gl.getAttribLocation(this.coneProg, 'a_radial'),
        u_matrix: gl.getUniformLocation(this.coneProg, 'u_matrix'),
        u_color: gl.getUniformLocation(this.coneProg, 'u_color'),
        u_opacity: gl.getUniformLocation(this.coneProg, 'u_opacity'),
      };
    }
  }

  onRemove(map: maplibregl.Map, gl: WebGLRenderingContext): void {
    if (this.onMapIdle) {
      map.off('idle', this.onMapIdle);
      this.onMapIdle = null;
    }
    if (this.vbo) gl.deleteBuffer(this.vbo);
    if (this.ribbonProg) gl.deleteProgram(this.ribbonProg);
    if (this.coneProg) gl.deleteProgram(this.coneProg);
    this.vbo = null;
    this.ribbonProg = null;
    this.coneProg = null;
    this.rLoc = null;
    this.cLoc = null;
    this.gl = null;
    this.map = null;
  }

  private sampleSurfaceAltM(lat: number, lon: number, fallbackAltM: number, hoverM: number): number {
    if (!this.is3D) return 0;
    const map = this.map;
    let base = fallbackAltM * this.terrainExaggeration;
    let gotLiveDem = false;
    if (map && map.getTerrain()) {
      try {
        const q = map.queryTerrainElevation([lon, lat]);
        if (q !== null && Number.isFinite(q)) {
          base = q;
          gotLiveDem = true;
        }
      } catch {
        // Fallback to provided DEM elevation
      }
    }
    if (!gotLiveDem) {
      this.hadFallbackElevation = true;
    }
    return base + hoverM;
  }

  private ensureOrigin(lat: number, lon: number): void {
    if (this.hasOrigin) return;
    const mc = maplibregl.MercatorCoordinate.fromLngLat([lon, lat], 0);
    this.originX = mc.x;
    this.originY = mc.y;
    this.hasOrigin = true;
  }

  private toRtc(lat: number, lon: number, altM: number): [number, number, number] {
    this.ensureOrigin(lat, lon);
    const mc = maplibregl.MercatorCoordinate.fromLngLat([lon, lat], altM);
    return [mc.x - this.originX, mc.y - this.originY, mc.z];
  }

  private buildRibbonGeometry(
    points: CrispGeoPoint[],
    color: [number, number, number],
    opacity: number,
    widthPx: number,
    softGlow: boolean,
    dashPx: [number, number],
    hoverM: number,
    minWidthScale: number
  ): RibbonGpuDraw | null {
    if (points.length < 2 || opacity <= 0.002 || widthPx <= 0.05) return null;

    const nSegs = points.length - 1;
    // 6 vertices per segment * 10 floats per vertex:
    // a_posA(3), a_posB(3), a_corner(3), a_segMeters(1)
    const floatsPerVert = 10;
    const data = new Float32Array(nSegs * 6 * floatsPerVert);
    let offset = 0;

    let prevPt = points[0];
    let prevRtc = this.toRtc(
      prevPt.lat,
      prevPt.lon,
      this.sampleSurfaceAltM(prevPt.lat, prevPt.lon, prevPt.altM, hoverM)
    );
    let cumMeters = 0;

    const cosLat = Math.max(0.2, Math.cos(prevPt.lat * DEG2RAD));

    const emitVert = (
      a: [number, number, number],
      b: [number, number, number],
      endFlag: number,
      side: number,
      cumM: number,
      segM: number
    ) => {
      data[offset++] = a[0];
      data[offset++] = a[1];
      data[offset++] = a[2];
      data[offset++] = b[0];
      data[offset++] = b[1];
      data[offset++] = b[2];
      data[offset++] = endFlag;
      data[offset++] = side;
      data[offset++] = cumM;
      data[offset++] = segM;
    };

    for (let i = 1; i < points.length; i++) {
      const curPt = points[i];
      const curRtc = this.toRtc(
        curPt.lat,
        curPt.lon,
        this.sampleSurfaceAltM(curPt.lat, curPt.lon, curPt.altM, hoverM)
      );
      const segM = Math.hypot(
        (curPt.lat - prevPt.lat) * 111320,
        (curPt.lon - prevPt.lon) * 111320 * cosLat
      );

      // Two triangles forming quad (A,-1), (B,-1), (B,+1) and (A,-1), (B,+1), (A,+1)
      emitVert(prevRtc, curRtc, 0, -1, cumMeters, segM);
      emitVert(prevRtc, curRtc, 1, -1, cumMeters, segM);
      emitVert(prevRtc, curRtc, 1, 1, cumMeters, segM);

      emitVert(prevRtc, curRtc, 0, -1, cumMeters, segM);
      emitVert(prevRtc, curRtc, 1, 1, cumMeters, segM);
      emitVert(prevRtc, curRtc, 0, 1, cumMeters, segM);

      cumMeters += segM;
      prevPt = curPt;
      prevRtc = curRtc;
    }

    return {
      vertexData: data,
      vertexCount: nSegs * 6,
      color,
      opacity,
      widthPx,
      softGlow,
      dashPx,
      minWidthScale,
    };
  }

  private rebuildPolylines(): void {
    this.polylinesDirty = false;
    const out: RibbonGpuDraw[] = [];
    for (const spec of this.polylineSpecs) {
      const draw = this.buildRibbonGeometry(
        spec.points,
        spec.color,
        spec.opacity,
        spec.widthPx,
        Boolean(spec.softGlow),
        spec.dashPx ?? [0, 0],
        spec.hoverM ?? 2.5,
        spec.minWidthScale ?? 0.55
      );
      if (draw) out.push(draw);
    }
    this.ribbonDraws = out;
  }

  private rebuildCone(): void {
    this.coneDirty = false;
    const spec = this.coneSpec;
    if (!spec || spec.radiusM <= 1 || (spec.fillOpacity <= 0.002 && spec.outlineOpacity <= 0.002)) {
      this.coneDraw = null;
      return;
    }

    const hoverM = spec.hoverM ?? 2.6;
    const angularSteps = 18;
    const radialRings = 6;
    const startAz = spec.yawDeg - spec.hfovDeg * 0.5;

    // Build terrain-hugging polar grid [ring][step]
    const gridRtc: Array<Array<[number, number, number]>> = [];
    const gridGeo: Array<Array<CrispGeoPoint>> = [];

    for (let r = 0; r <= radialRings; r++) {
      const rFrac = r / radialRings;
      const distM = spec.radiusM * rFrac;
      const ringRtc: Array<[number, number, number]> = [];
      const ringGeo: Array<CrispGeoPoint> = [];

      for (let s = 0; s <= angularSteps; s++) {
        const az = startAz + (spec.hfovDeg * s) / angularSteps;
        const geo = r === 0 ? { lat: spec.lat, lon: spec.lon } : offsetPoint(spec.lat, spec.lon, az, distM);
        const altM = this.sampleSurfaceAltM(geo.lat, geo.lon, spec.altM, hoverM);
        ringRtc.push(this.toRtc(geo.lat, geo.lon, altM));
        ringGeo.push({ lat: geo.lat, lon: geo.lon, altM: spec.altM });
      }
      gridRtc.push(ringRtc);
      gridGeo.push(ringGeo);
    }

    // Build fill triangles (4 floats per vert: x, y, z, radialFrac)
    const fillTris: number[] = [];
    const pushFillVert = (p: [number, number, number], rFrac: number) => {
      fillTris.push(p[0], p[1], p[2], rFrac);
    };

    for (let r = 0; r < radialRings; r++) {
      const f0 = r / radialRings;
      const f1 = (r + 1) / radialRings;
      for (let s = 0; s < angularSteps; s++) {
        const p00 = gridRtc[r][s];
        const p01 = gridRtc[r][s + 1];
        const p10 = gridRtc[r + 1][s];
        const p11 = gridRtc[r + 1][s + 1];
        if (r === 0) {
          pushFillVert(p00, f0);
          pushFillVert(p10, f1);
          pushFillVert(p11, f1);
        } else {
          pushFillVert(p00, f0);
          pushFillVert(p10, f1);
          pushFillVert(p11, f1);
          pushFillVert(p00, f0);
          pushFillVert(p11, f1);
          pushFillVert(p01, f0);
        }
      }
    }

    // Build crisp vector perimeter outline (left radial -> outer arc -> right radial)
    const outlinePts: CrispGeoPoint[] = [];
    for (let r = 0; r <= radialRings; r++) outlinePts.push(gridGeo[r][0]);
    for (let s = 1; s <= angularSteps; s++) outlinePts.push(gridGeo[radialRings][s]);
    for (let r = radialRings - 1; r >= 0; r--) outlinePts.push(gridGeo[r][angularSteps]);

    const outlineDraw =
      spec.outlineOpacity > 0.002
        ? this.buildRibbonGeometry(
            outlinePts,
            spec.outlineColor,
            spec.outlineOpacity,
            spec.outlineWidthPx,
            false,
            [0, 0],
            hoverM + 0.35,
            0.65
          )
        : null;

    // Optional crisp center look ray
    let rayDraw: RibbonGpuDraw | null = null;
    if (spec.rayColor && (spec.rayOpacity ?? 0) > 0.002 && (spec.rayWidthPx ?? 0) > 0.1) {
      const rayPts: CrispGeoPoint[] = [];
      const raySteps = 6;
      for (let r = 0; r <= raySteps; r++) {
        const distM = spec.radiusM * 1.06 * (r / raySteps);
        const geo = r === 0 ? { lat: spec.lat, lon: spec.lon } : offsetPoint(spec.lat, spec.lon, spec.yawDeg, distM);
        rayPts.push({ lat: geo.lat, lon: geo.lon, altM: spec.altM });
      }
      rayDraw = this.buildRibbonGeometry(
        rayPts,
        spec.rayColor,
        spec.rayOpacity ?? 0.85,
        spec.rayWidthPx ?? 2.0,
        false,
        [0, 0],
        hoverM + 0.55,
        0.65
      );
    }

    this.coneDraw = {
      fillVertices: new Float32Array(fillTris),
      fillCount: fillTris.length / 4,
      fillColor: spec.fillColor,
      fillOpacity: spec.fillOpacity,
      outlineDraw,
      rayDraw,
    };
  }

  private drawRibbon(
    gl: WebGLRenderingContext,
    draw: RibbonGpuDraw,
    vw: number,
    vh: number,
    pixelRatio: number
  ): void {
    const loc = this.rLoc;
    if (!this.ribbonProg || !loc || !this.vbo || draw.vertexCount === 0) return;

    gl.useProgram(this.ribbonProg);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, draw.vertexData, gl.DYNAMIC_DRAW);

    const stride = 10 * 4;
    if (loc.a_posA >= 0) {
      gl.enableVertexAttribArray(loc.a_posA);
      gl.vertexAttribPointer(loc.a_posA, 3, gl.FLOAT, false, stride, 0);
    }
    if (loc.a_posB >= 0) {
      gl.enableVertexAttribArray(loc.a_posB);
      gl.vertexAttribPointer(loc.a_posB, 3, gl.FLOAT, false, stride, 3 * 4);
    }
    if (loc.a_corner >= 0) {
      gl.enableVertexAttribArray(loc.a_corner);
      gl.vertexAttribPointer(loc.a_corner, 3, gl.FLOAT, false, stride, 6 * 4);
    }
    if (loc.a_segMeters >= 0) {
      gl.enableVertexAttribArray(loc.a_segMeters);
      gl.vertexAttribPointer(loc.a_segMeters, 1, gl.FLOAT, false, stride, 9 * 4);
    }

    gl.uniformMatrix4fv(loc.u_matrix, false, this.rtcMatrix);
    gl.uniform2f(loc.u_viewport, vw, vh);
    gl.uniform1f(loc.u_halfWidthPx, draw.widthPx * 0.5 * pixelRatio);
    gl.uniform1f(loc.u_pixelRatio, pixelRatio);
    gl.uniform1f(loc.u_minScale, draw.minWidthScale);
    gl.uniform3f(loc.u_color, draw.color[0], draw.color[1], draw.color[2]);
    gl.uniform1f(loc.u_opacity, draw.opacity);
    gl.uniform1f(loc.u_softGlow, draw.softGlow ? 1.0 : 0.0);
    gl.uniform1f(loc.u_dashPx, draw.dashPx[0] * pixelRatio);
    gl.uniform1f(loc.u_gapPx, draw.dashPx[1] * pixelRatio);

    gl.drawArrays(gl.TRIANGLES, 0, draw.vertexCount);

    if (loc.a_posA >= 0) gl.disableVertexAttribArray(loc.a_posA);
    if (loc.a_posB >= 0) gl.disableVertexAttribArray(loc.a_posB);
    if (loc.a_corner >= 0) gl.disableVertexAttribArray(loc.a_corner);
    if (loc.a_segMeters >= 0) gl.disableVertexAttribArray(loc.a_segMeters);
  }

  private drawConeFill(gl: WebGLRenderingContext, cone: ConeGpuDraw): void {
    const loc = this.cLoc;
    if (!this.coneProg || !loc || !this.vbo || cone.fillCount === 0 || cone.fillOpacity <= 0.002) {
      return;
    }

    gl.useProgram(this.coneProg);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, cone.fillVertices, gl.DYNAMIC_DRAW);

    const stride = 4 * 4;
    if (loc.a_pos >= 0) {
      gl.enableVertexAttribArray(loc.a_pos);
      gl.vertexAttribPointer(loc.a_pos, 3, gl.FLOAT, false, stride, 0);
    }
    if (loc.a_radial >= 0) {
      gl.enableVertexAttribArray(loc.a_radial);
      gl.vertexAttribPointer(loc.a_radial, 1, gl.FLOAT, false, stride, 3 * 4);
    }

    gl.uniformMatrix4fv(loc.u_matrix, false, this.rtcMatrix);
    gl.uniform3f(loc.u_color, cone.fillColor[0], cone.fillColor[1], cone.fillColor[2]);
    gl.uniform1f(loc.u_opacity, cone.fillOpacity);

    gl.drawArrays(gl.TRIANGLES, 0, cone.fillCount);

    if (loc.a_pos >= 0) gl.disableVertexAttribArray(loc.a_pos);
    if (loc.a_radial >= 0) gl.disableVertexAttribArray(loc.a_radial);
  }

  render(gl: WebGLRenderingContext, options: maplibregl.CustomRenderMethodInput): void {
    if (!this.gl || !this.vbo) return;

    if (this.is3D && this.map) {
      const nowMs = performance.now();
      const zoomBucket = Math.round(this.map.getZoom() * 2);
      const zoomLodChanged = zoomBucket !== this.lastSampleZoomBucket && nowMs - this.lastSampleMs >= 160;
      const retryFallback = this.hadFallbackElevation && nowMs - this.lastSampleMs >= 200;
      if (zoomLodChanged || retryFallback) {
        if (this.polylineSpecs.length > 0) this.polylinesDirty = true;
        if (this.coneSpec) this.coneDirty = true;
        this.idleRedrapeDone = false;
      }
      if (this.polylinesDirty || this.coneDirty) {
        this.hadFallbackElevation = false;
        this.lastSampleZoomBucket = zoomBucket;
        this.lastSampleMs = nowMs;
      }
    }

    if (this.polylinesDirty) this.rebuildPolylines();
    if (this.coneDirty) this.rebuildCone();
    if (!this.hasOrigin || (this.ribbonDraws.length === 0 && !this.coneDraw)) return;

    const mainMatrix = options.defaultProjectionData?.mainMatrix ?? options.modelViewProjectionMatrix;
    translateMat4Float64(mainMatrix, this.originX, this.originY, 0, this.rtcMatrix);

    const vw = gl.drawingBufferWidth || 1;
    const vh = gl.drawingBufferHeight || 1;
    const canvasW = this.map?.getCanvas().clientWidth || vw;
    const pixelRatio = Math.max(1, vw / Math.max(1, canvasW));

    // Read terrain depth buffer (occludes cleanly behind mountain ridges!) without writing depth
    // so transparent glows, casing, core, and cone fill composite smoothly in order.
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    for (const draw of this.ribbonDraws) {
      this.drawRibbon(gl, draw, vw, vh, pixelRatio);
    }

    if (this.coneDraw) {
      this.drawConeFill(gl, this.coneDraw);
      if (this.coneDraw.outlineDraw) {
        this.drawRibbon(gl, this.coneDraw.outlineDraw, vw, vh, pixelRatio);
      }
      if (this.coneDraw.rayDraw) {
        this.drawRibbon(gl, this.coneDraw.rayDraw, vw, vh, pixelRatio);
      }
    }

    gl.depthMask(true);
  }
}
