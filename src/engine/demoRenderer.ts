import type { CameraPose, HorizonProfile, Viewpoint } from '../types';
import { normalizeAngle180, projectDirectionToScreen } from './geo';

const THEME_PALETTES = {
  golden: {
    skyTop: '#162844',
    skyMid: '#3a5d7c',
    skyHorizon: '#d99864',
    sunAz: 255,
    sunEl: 11,
    sunColor: 'rgba(255, 224, 170, 0.72)',
    layers: ['#6c788a', '#4f5d6b', '#38424d', '#242a30'],
    ocean: '#2a4158',
  },
  clear: {
    skyTop: '#0e2c59',
    skyMid: '#2a6298',
    skyHorizon: '#94bfd6',
    sunAz: 165,
    sunEl: 34,
    sunColor: 'rgba(255, 248, 224, 0.55)',
    layers: ['#698299', '#4b6374', '#344751', '#212e35'],
    ocean: '#224a6e',
  },
  midday: {
    skyTop: '#143866',
    skyMid: '#3d77ab',
    skyHorizon: '#b9d4e0',
    sunAz: 190,
    sunEl: 40,
    sunColor: 'rgba(255, 250, 232, 0.5)',
    layers: ['#748996', '#56686e', '#3c4b4e', '#263132'],
    ocean: '#265378',
  },
  alpenglow: {
    skyTop: '#181e36',
    skyMid: '#4c3e59',
    skyHorizon: '#d47c5d',
    sunAz: 278,
    sunEl: 7,
    sunColor: 'rgba(255, 190, 140, 0.78)',
    layers: ['#6e5f70', '#504554', '#37313d', '#211e26'],
    ocean: '#2d3247',
  },
};

export function drawAtmosphericDemoFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  pose: CameraPose,
  horizon: HorizonProfile | null,
  themeName: NonNullable<Viewpoint['demoTheme']>,
  timeSec: number
): void {
  const palette = THEME_PALETTES[themeName] ?? THEME_PALETTES.golden;

  const horizonCenter = projectDirectionToScreen(pose.yawDeg, 0, pose);
  const horizonY = Math.max(0, Math.min(height, horizonCenter.y * height));

  const skyGrad = ctx.createLinearGradient(0, 0, 0, Math.max(horizonY + height * 0.14, height * 0.55));
  skyGrad.addColorStop(0, palette.skyTop);
  skyGrad.addColorStop(0.58, palette.skyMid);
  skyGrad.addColorStop(1, palette.skyHorizon);
  ctx.fillStyle = skyGrad;
  ctx.fillRect(0, 0, width, height);

  const seaGrad = ctx.createLinearGradient(0, horizonY, 0, height);
  seaGrad.addColorStop(0, palette.skyHorizon);
  seaGrad.addColorStop(0.18, palette.ocean);
  seaGrad.addColorStop(1, '#14202c');
  ctx.fillStyle = seaGrad;
  ctx.fillRect(0, horizonY - 2, width, height - horizonY + 2);

  const sunProj = projectDirectionToScreen(palette.sunAz, palette.sunEl, pose);
  if (sunProj.inFront && sunProj.x > -0.3 && sunProj.x < 1.3) {
    const sx = sunProj.x * width;
    const sy = sunProj.y * height;
    const glow = ctx.createRadialGradient(sx, sy, 4, sx, sy, Math.max(width, height) * 0.28);
    glow.addColorStop(0, palette.sunColor);
    glow.addColorStop(1, 'rgba(255, 224, 170, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, width, height);
  }

  ctx.save();
  for (let i = 0; i < 12; i++) {
    const cloudAz = (i * 31 + timeSec * 0.22 + 12) % 360;
    const cloudEl = 8 + ((i * 7) % 14);
    const p = projectDirectionToScreen(cloudAz, cloudEl, pose);
    if (!p.inFront || p.x < -0.25 || p.x > 1.25) continue;
    const cx = p.x * width;
    const cy = p.y * height;
    const rx = (90 + (i % 4) * 42) * (width / 1280);
    const ry = (11 + (i % 3) * 5) * (height / 720);
    const cGrad = ctx.createRadialGradient(cx, cy, ry * 0.2, cx, cy, rx);
    cGrad.addColorStop(0, 'rgba(255, 245, 232, 0.16)');
    cGrad.addColorStop(1, 'rgba(255, 245, 232, 0)');
    ctx.fillStyle = cGrad;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  if (!horizon) return;

  const drawRidgeFill = (
    samples: Array<{ azimuthDeg: number; elevationDeg: number }>,
    fillColor: string,
    rimAlpha: number
  ) => {
    const halfSpan = pose.hfovDeg * 0.72;
    const pts: Array<{ x: number; y: number }> = [];

    const visibleSamples = samples
      .map((s) => ({ ...s, rel: normalizeAngle180(s.azimuthDeg - pose.yawDeg) }))
      .filter((s) => Math.abs(s.rel) <= halfSpan)
      .sort((a, b) => a.rel - b.rel);

    for (const s of visibleSamples) {
      const p = projectDirectionToScreen(s.azimuthDeg, s.elevationDeg, pose);
      if (p.inFront) {
        pts.push({ x: p.x * width, y: p.y * height });
      }
    }

    if (pts.length < 2) return;

    ctx.beginPath();
    ctx.moveTo(pts[0].x, height + 20);
    for (let i = 0; i < pts.length; i++) {
      ctx.lineTo(pts[i].x, pts[i].y);
    }
    ctx.lineTo(pts[pts.length - 1].x, height + 20);
    ctx.closePath();

    const minY = Math.min(...pts.map((p) => p.y));
    const ridgeGrad = ctx.createLinearGradient(0, minY, 0, height);
    ridgeGrad.addColorStop(0, fillColor);
    ridgeGrad.addColorStop(1, '#12161b');
    ctx.fillStyle = ridgeGrad;
    ctx.fill();

    if (rimAlpha > 0) {
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) {
        ctx.lineTo(pts[i].x, pts[i].y);
      }
      ctx.strokeStyle = `rgba(255, 232, 204, ${rimAlpha})`;
      ctx.lineWidth = 1.1;
      ctx.stroke();
    }
  };

  const outerSamples: Array<{ azimuthDeg: number; elevationDeg: number }> = [];
  for (let i = 0; i < horizon.elevationsDeg.length; i++) {
    outerSamples.push({
      azimuthDeg: i * horizon.stepDeg,
      elevationDeg: horizon.elevationsDeg[i],
    });
  }
  drawRidgeFill(outerSamples, palette.layers[0], 0.14);

  for (let b = horizon.ridgeLayers.length - 1; b >= 0; b--) {
    const color = palette.layers[Math.min(palette.layers.length - 1, horizon.ridgeLayers.length - 1 - b)];
    const rim = b === 0 ? 0.2 : 0.1;
    drawRidgeFill(horizon.ridgeLayers[b], color, rim);
  }
}
