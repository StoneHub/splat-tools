import type { Bounds3, Sim3Transform, Vec2, Vec3 } from '@splat-tools/contracts';
import { applySim3 } from '@splat-tools/io';
import type { ViewerLayer, ViewerPin } from './adapter';

export interface MinimapViewport {
  width: number;
  height: number;
  padding: number;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  scale: number;
  offsetX: number;
  offsetZ: number;
}

export function computeMinimapViewport(
  boundsList: readonly Bounds3[],
  width: number,
  height: number,
  padding = 18
): MinimapViewport {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (const b of boundsList) {
    minX = Math.min(minX, b.min[0], b.max[0]);
    maxX = Math.max(maxX, b.min[0], b.max[0]);
    minZ = Math.min(minZ, b.min[2], b.max[2]);
    maxZ = Math.max(maxZ, b.min[2], b.max[2]);
  }

  if (!Number.isFinite(minX)) {
    minX = -5;
    maxX = 5;
    minZ = -5;
    maxZ = 5;
  }

  const spanX = Math.max(0.25, maxX - minX);
  const spanZ = Math.max(0.25, maxZ - minZ);
  const usableW = Math.max(1, width - padding * 2);
  const usableH = Math.max(1, height - padding * 2);
  const scale = Math.min(usableW / spanX, usableH / spanZ);
  const offsetX = padding + (usableW - spanX * scale) / 2;
  const offsetZ = padding + (usableH - spanZ * scale) / 2;

  return { width, height, padding, minX, maxX, minZ, maxZ, scale, offsetX, offsetZ };
}

export function worldToMinimap(vp: MinimapViewport, point: Vec3): Vec2 {
  return [
    vp.offsetX + (point[0] - vp.minX) * vp.scale,
    vp.offsetZ + (point[2] - vp.minZ) * vp.scale
  ];
}

export function pickNearestPointOnMinimap(
  points: readonly Vec3[],
  vp: MinimapViewport,
  screenX: number,
  screenY: number,
  maxPixelDistance = 16,
  transform?: Sim3Transform
): { index: number; position: Vec3; pixelDist: number } | null {
  let bestIdx = -1;
  let bestPos: Vec3 | null = null;
  let bestD2 = maxPixelDistance * maxPixelDistance;

  for (let i = 0; i < points.length; i += 1) {
    const world = transform ? applySim3(transform, points[i]) : points[i];
    const [sx, sy] = worldToMinimap(vp, world);
    const dx = sx - screenX;
    const dy = sy - screenY;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestD2) {
      bestD2 = d2;
      bestIdx = i;
      bestPos = points[i];
    }
  }

  return bestIdx >= 0 && bestPos ? { index: bestIdx, position: bestPos, pixelDist: Math.sqrt(bestD2) } : null;
}

export interface ResidualWhisker {
  from: Vec3;
  to: Vec3;
  outlier?: boolean;
}

/**
 * Renders a crisp 2D top-down XZ minimap on an HTMLCanvasElement.
 * Zero WebGL overhead — safe to keep live beside any 3D viewport.
 */
export function renderMinimapCanvas(
  canvas: HTMLCanvasElement,
  layers: readonly ViewerLayer[],
  pins: readonly ViewerPin[],
  whiskers: readonly ResidualWhisker[] = []
): MinimapViewport {
  const ctx = canvas.getContext('2d');
  const width = canvas.width || 320;
  const height = canvas.height || 220;

  const boundsList: Bounds3[] = layers.map(layer => {
    if (!layer.transform) return layer.cloud.bounds;
    const bMin: Vec3 = [Infinity, Infinity, Infinity];
    const bMax: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const pt of layer.cloud.points) {
      const m = applySim3(layer.transform, pt);
      for (let a = 0; a < 3; a += 1) {
        bMin[a] = Math.min(bMin[a], m[a]);
        bMax[a] = Math.max(bMax[a], m[a]);
      }
    }
    return { min: bMin, max: bMax };
  });

  const vp = computeMinimapViewport(boundsList, width, height, 18);
  if (!ctx) return vp;

  ctx.fillStyle = '#0c1018';
  ctx.fillRect(0, 0, width, height);

  // Subtle grid
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
  ctx.lineWidth = 1;
  for (let i = 1; i < 4; i += 1) {
    const gx = (width * i) / 4;
    const gy = (height * i) / 4;
    ctx.beginPath();
    ctx.moveTo(gx, 0);
    ctx.lineTo(gx, height);
    ctx.moveTo(0, gy);
    ctx.lineTo(width, gy);
    ctx.stroke();
  }

  // Splat points
  for (const layer of layers) {
    const pts = layer.cloud.points;
    const cols = layer.cloud.colors;
    const stride = Math.max(1, Math.ceil(pts.length / 8000));
    const alpha = layer.opacity ?? 0.85;
    for (let i = 0; i < pts.length; i += stride) {
      const world = layer.transform ? applySim3(layer.transform, pts[i]) : pts[i];
      const [sx, sy] = worldToMinimap(vp, world);
      const base = cols[i] ?? [0.7, 0.78, 0.9];
      const r = Math.round((layer.tint ? base[0] * 0.45 + layer.tint[0] * 0.55 : base[0]) * 255);
      const g = Math.round((layer.tint ? base[1] * 0.45 + layer.tint[1] * 0.55 : base[1]) * 255);
      const b = Math.round((layer.tint ? base[2] * 0.45 + layer.tint[2] * 0.55 : base[2]) * 255);
      ctx.fillStyle = `rgba(${r},${g},${b},${alpha})`;
      ctx.fillRect(sx - 1.5, sy - 1.5, 3, 3);
    }
  }

  // Residual error whiskers
  for (const w of whiskers) {
    const [x1, y1] = worldToMinimap(vp, w.from);
    const [x2, y2] = worldToMinimap(vp, w.to);
    ctx.strokeStyle = w.outlier ? '#ff4d4f' : '#a3e635';
    ctx.lineWidth = 1.75;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  // Landmark pins
  ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const pin of pins) {
    const [sx, sy] = worldToMinimap(vp, pin.position);
    ctx.globalAlpha = pin.disabled ? 0.35 : 1;
    ctx.fillStyle = pin.outlier ? '#ef4444' : pin.color;
    ctx.beginPath();
    ctx.arc(sx, sy, pin.selected ? 7 : 5.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = pin.selected ? '#ffffff' : '#0c1018';
    ctx.lineWidth = pin.selected ? 2 : 1.25;
    ctx.stroke();
    ctx.fillStyle = '#0b0f17';
    ctx.fillText(pin.id, sx, sy + 0.5);
  }
  ctx.globalAlpha = 1;

  // Axis tag
  ctx.fillStyle = 'rgba(226, 232, 240, 0.55)';
  ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'left';
  ctx.fillText('TOP-DOWN XZ', 8, 12);

  return vp;
}
