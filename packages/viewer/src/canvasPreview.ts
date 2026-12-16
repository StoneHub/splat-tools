import type { Vec3 } from '@splat-tools/contracts';
import { applySim3 } from '@splat-tools/io';
import type { CameraPose, PickResult, ResidualWhisker, SplatViewerAdapter, ViewerLayer, ViewerPin } from './adapter';

/**
 * Lightweight 3D orbitable software-projected Canvas2D preview adapter.
 * Gives `/merge` v2 immediate interactive 3D orbiting + click-to-pick in ~3 KB
 * without pulling PlayCanvas into the initial bundle; upgraded to PlayCanvas
 * WebGL/WebGPU when full Gaussian splat rendering is loaded.
 */
export class CanvasPreviewViewer implements SplatViewerAdapter {
  readonly backend = 'canvas-2d' as const;
  private canvas: HTMLCanvasElement;
  private layers: ViewerLayer[] = [];
  private pins: ViewerPin[] = [];
  private whiskers: ResidualWhisker[] = [];
  private upSign: 1 | -1 = 1;
  private pickMode = false;
  private pickHandlers = new Set<(result: PickResult) => void>();
  private poseHandlers = new Set<(pose: CameraPose) => void>();
  private yaw = 0.6;
  private pitch = 0.45;
  private distance = 8;
  private target: Vec3 = [0, 0, 0];
  private fov = 60;
  private dragging = false;
  private dragMoved = false;
  private lastX = 0;
  private lastY = 0;
  private projectedPoints: Array<{ x: number; y: number; depth: number; pos: Vec3; index: number }> = [];
  private cleanupFns: Array<() => void> = [];

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.bindEvents();
  }

  private bindEvents(): void {
    const onPointerDown = (e: PointerEvent) => {
      this.dragging = true;
      this.dragMoved = false;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.canvas.setPointerCapture?.(e.pointerId);
    };
    const onPointerMove = (e: PointerEvent) => {
      if (!this.dragging) return;
      const dx = e.clientX - this.lastX;
      const dy = e.clientY - this.lastY;
      if (Math.hypot(dx, dy) > 3) this.dragMoved = true;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.yaw -= dx * 0.008 * this.upSign;
      this.pitch = Math.max(-1.45, Math.min(1.45, this.pitch + dy * 0.008 * this.upSign));
      this.render();
      this.emitPose();
    };
    const onPointerUp = (e: PointerEvent) => {
      if (!this.dragging) return;
      this.dragging = false;
      if (!this.dragMoved && this.pickMode) {
        const rect = this.canvas.getBoundingClientRect();
        const sx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * this.canvas.width;
        const sy = ((e.clientY - rect.top) / Math.max(1, rect.height)) * this.canvas.height;
        this.handleClickPick(sx, sy);
      }
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      this.distance = Math.max(0.5, Math.min(200, this.distance * Math.exp(e.deltaY * 0.0012)));
      this.render();
      this.emitPose();
    };

    this.canvas.addEventListener('pointerdown', onPointerDown);
    this.canvas.addEventListener('pointermove', onPointerMove);
    this.canvas.addEventListener('pointerup', onPointerUp);
    this.canvas.addEventListener('wheel', onWheel, { passive: false });
    this.cleanupFns.push(() => {
      this.canvas.removeEventListener('pointerdown', onPointerDown);
      this.canvas.removeEventListener('pointermove', onPointerMove);
      this.canvas.removeEventListener('pointerup', onPointerUp);
      this.canvas.removeEventListener('wheel', onWheel);
    });
  }

  private handleClickPick(sx: number, sy: number): void {
    let best: { pos: Vec3; index: number; score: number } | null = null;
    for (const pt of this.projectedPoints) {
      const dist = Math.hypot(pt.x - sx, pt.y - sy);
      if (dist > 18) continue;
      const score = dist + pt.depth * 0.01;
      if (!best || score < best.score) {
        best = { pos: pt.pos, index: pt.index, score };
      }
    }
    const result: PickResult = best
      ? { hit: true, position: best.pos, index: best.index }
      : { hit: false };
    for (const handler of this.pickHandlers) handler(result);
  }

  setLayers(layers: readonly ViewerLayer[]): void {
    this.layers = [...layers];
    this.render();
  }

  setPins(pins: readonly ViewerPin[]): void {
    this.pins = [...pins];
    this.render();
  }

  setWhiskers(whiskers: readonly ResidualWhisker[]): void {
    this.whiskers = [...whiskers];
    this.render();
  }

  setUpSign(upSign: 1 | -1): void {
    this.upSign = upSign;
    this.render();
  }

  onPoseChange(handler: (pose: CameraPose) => void): () => void {
    this.poseHandlers.add(handler);
    return () => this.poseHandlers.delete(handler);
  }

  private emitPose(): void {
    if (this.poseHandlers.size === 0) return;
    const pose = this.getPose();
    for (const handler of this.poseHandlers) handler(pose);
  }

  setPose(pose: CameraPose): void {
    this.target = [...pose.t];
    const dx = pose.p[0] - pose.t[0];
    const dy = pose.p[1] - pose.t[1];
    const dz = pose.p[2] - pose.t[2];
    this.distance = Math.max(0.5, Math.hypot(dx, dy, dz));
    this.yaw = Math.atan2(dx, dz);
    this.pitch = Math.asin(Math.max(-0.99, Math.min(0.99, dy / this.distance)));
    this.fov = pose.fov;
    this.render();
  }

  getPose(): CameraPose {
    const cp = Math.cos(this.pitch);
    const p: Vec3 = [
      this.target[0] + this.distance * cp * Math.sin(this.yaw),
      this.target[1] + this.distance * Math.sin(this.pitch),
      this.target[2] + this.distance * cp * Math.cos(this.yaw)
    ];
    return { p, t: [...this.target], fov: this.fov };
  }

  frameScene(): void {
    const first = this.layers[0];
    if (!first) {
      this.render();
      return;
    }
    this.target = [...first.cloud.center];
    this.distance = Math.max(2, first.cloud.radius * 2.6);
    this.yaw = 0.55;
    this.pitch = 0.48;
    this.render();
  }

  setPickMode(enabled: boolean): void {
    this.pickMode = enabled;
    this.canvas.style.cursor = enabled ? 'crosshair' : 'grab';
  }

  onPick(handler: (result: PickResult) => void): () => void {
    this.pickHandlers.add(handler);
    return () => this.pickHandlers.delete(handler);
  }

  resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(160, Math.round(rect.width * dpr));
    const h = Math.max(120, Math.round(rect.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.render();
  }

  render(): void {
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    const w = this.canvas.width || 480;
    const h = this.canvas.height || 320;
    ctx.fillStyle = '#090d14';
    ctx.fillRect(0, 0, w, h);

    if (this.layers.length === 0) {
      ctx.fillStyle = 'rgba(148, 163, 184, 0.65)';
      ctx.font = '13px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Drop a .ply / .sog or load synthetic pair', w / 2, h / 2);
      this.projectedPoints = [];
      return;
    }

    const pose = this.getPose();
    const fwd: Vec3 = [
      pose.t[0] - pose.p[0],
      pose.t[1] - pose.p[1],
      pose.t[2] - pose.p[2]
    ];
    const fLen = Math.hypot(fwd[0], fwd[1], fwd[2]) || 1;
    fwd[0] /= fLen;
    fwd[1] /= fLen;
    fwd[2] /= fLen;

    const right: Vec3 = [-fwd[2], 0, fwd[0]];
    const rLen = Math.hypot(right[0], right[2]) || 1;
    right[0] /= rLen;
    right[2] /= rLen;

    const up: Vec3 = [
      right[1] * fwd[2] - right[2] * fwd[1],
      right[2] * fwd[0] - right[0] * fwd[2],
      right[0] * fwd[1] - right[1] * fwd[0]
    ];

    const focal = (w * 0.5) / Math.tan(((this.fov * Math.PI) / 180) * 0.5);
    const project = (pt: Vec3): { x: number; y: number; depth: number } | null => {
      const rx = pt[0] - pose.p[0];
      const ry = pt[1] - pose.p[1];
      const rz = pt[2] - pose.p[2];
      const depth = rx * fwd[0] + ry * fwd[1] + rz * fwd[2];
      if (depth <= 0.05) return null;
      const cx = rx * right[0] + ry * right[1] + rz * right[2];
      const cy = rx * up[0] + ry * up[1] + rz * up[2];
      return {
        x: w * 0.5 + (cx / depth) * focal,
        y: h * 0.5 - (cy / depth) * focal,
        depth
      };
    };

    const drawList: Array<{ x: number; y: number; depth: number; fill: string; pos: Vec3; index: number }> = [];
    for (const layer of this.layers) {
      const pts = layer.cloud.points;
      const cols = layer.cloud.colors;
      const stride = Math.max(1, Math.ceil(pts.length / 7000));
      const alpha = layer.opacity ?? 0.9;
      for (let i = 0; i < pts.length; i += stride) {
        const world = layer.transform ? applySim3(layer.transform, pts[i]) : pts[i];
        const proj = project(world);
        if (!proj) continue;
        const c = cols[i] ?? [0.7, 0.8, 0.9];
        const r = Math.round((layer.tint ? c[0] * 0.4 + layer.tint[0] * 0.6 : c[0]) * 255);
        const g = Math.round((layer.tint ? c[1] * 0.4 + layer.tint[1] * 0.6 : c[1]) * 255);
        const b = Math.round((layer.tint ? c[2] * 0.4 + layer.tint[2] * 0.6 : c[2]) * 255);
        drawList.push({ x: proj.x, y: proj.y, depth: proj.depth, fill: `rgba(${r},${g},${b},${alpha})`, pos: pts[i], index: i });
      }
    }

    drawList.sort((a, b) => b.depth - a.depth);
    this.projectedPoints = drawList;
    for (const item of drawList) {
      const size = Math.max(2.2, Math.min(7.5, 22 / item.depth));
      ctx.fillStyle = item.fill;
      ctx.fillRect(item.x - size * 0.5, item.y - size * 0.5, size, size);
    }

    for (const w of this.whiskers) {
      const a = project(w.from);
      const b = project(w.to);
      if (!a || !b) continue;
      ctx.strokeStyle = w.outlier ? '#ff4d4f' : '#a3e635';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }

    // Pins
    ctx.font = '700 12px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const pin of this.pins) {
      const proj = project(pin.position);
      if (!proj) continue;
      ctx.globalAlpha = pin.disabled ? 0.35 : 1;
      ctx.fillStyle = pin.outlier ? '#ef4444' : pin.color;
      ctx.beginPath();
      ctx.arc(proj.x, proj.y, pin.selected ? 9 : 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = pin.selected ? '#ffffff' : '#090d14';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = '#090d14';
      ctx.fillText(pin.id, proj.x, proj.y + 0.5);
    }
    ctx.globalAlpha = 1;
  }

  dispose(): void {
    this.cleanupFns.forEach(fn => fn());
    this.cleanupFns = [];
    this.pickHandlers.clear();
    this.poseHandlers.clear();
  }
}
