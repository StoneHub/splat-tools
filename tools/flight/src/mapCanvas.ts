import type { FlightClearanceReport, Vec2, Vec3 } from '@splat-tools/contracts';
import type { GaussianSplatScene } from '../../play/src/splat/types';

export interface FlightMapState {
  points: Vec2[];
  lookTarget: Vec3;
  lookMode: 'subject' | 'ahead';
  playheadS: number;
  drawMode: boolean;
  clearance: FlightClearanceReport | null;
  samplePath: (points: readonly Vec2[], s: number) => Vec2;
  simplifyStroke: (raw: readonly Vec2[], tolerance?: number, maxPoints?: number) => Vec2[];
}

export interface FlightMapCallbacks {
  onPointsChange: (points: Vec2[]) => void;
  onTargetChange: (target: Vec3) => void;
  onScrubS?: (s: number) => void;
}

/**
 * Interactive top-down XZ Draw-a-Flight map showing the actual Gaussian splat footprint
 * (e.g. Cirrus SR-22 wings/fuselage), live green/red camera-clearance ribbon, freehand stroke
 * drawing, draggable waypoints, and draggable Look-At reticle.
 */
export class FlightMapCanvas {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly cb: FlightMapCallbacks;

  private worldExtent = 7.5; // half-extent in meters ([-7.5, +7.5] XZ)
  private footprintCanvas: HTMLCanvasElement | null = null;
  private state: FlightMapState | null = null;

  private dragKind: 'none' | 'stroke' | 'waypoint' | 'target' = 'none';
  private dragIndex = -1;
  private hoverIndex = -1;
  private rawStroke: Vec2[] = [];

  constructor(canvas: HTMLCanvasElement, cb: FlightMapCallbacks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d')!;
    this.cb = cb;

    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('pointermove', this.onPointerMove);
    this.canvas.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('pointercancel', this.onPointerUp);
    this.canvas.addEventListener('contextmenu', this.onContextMenu);
  }

  /** Pre-renders an orthographic XZ splat density map onto an offscreen canvas for instant 60fps redraws. */
  public setSplatFootprint(scene: GaussianSplatScene): void {
    const size = 420;
    const off = document.createElement('canvas');
    off.width = size;
    off.height = size;
    const octx = off.getContext('2d')!;
    octx.clearRect(0, 0, size, size);

    // Estimate nice world extent from foreground splats (y > 0.12)
    let maxR = 4.5;
    const { count, positions, colors, opacities } = scene;
    for (let i = 0; i < count; i += 4) {
      if (opacities[i] < 0.25) continue;
      const y = positions[i * 3 + 1];
      if (y < 0.12) continue;
      const r = Math.hypot(positions[i * 3], positions[i * 3 + 2]);
      if (r > maxR && r < 14) maxR = r;
    }
    this.worldExtent = Math.min(12, Math.max(5.5, maxR * 1.45));

    const invSpan = size / (this.worldExtent * 2);
    const step = Math.max(1, Math.floor(count / 45_000));
    for (let i = 0; i < count; i += step) {
      const op = opacities[i];
      if (op < 0.16) continue;
      const x = positions[i * 3];
      const y = positions[i * 3 + 1];
      const z = positions[i * 3 + 2];
      const px = (x + this.worldExtent) * invSpan;
      const py = (z + this.worldExtent) * invSpan;
      if (px < 0 || px >= size || py < 0 || py >= size) continue;

      const r = Math.min(255, Math.round(colors[i * 3] * 255));
      const g = Math.min(255, Math.round(colors[i * 3 + 1] * 255));
      const b = Math.min(255, Math.round(colors[i * 3 + 2] * 255));
      const elevated = y > 0.14;
      octx.fillStyle = `rgba(${r},${g},${b},${elevated ? 0.55 : 0.16})`;
      const dot = elevated ? 2.2 : 1.4;
      octx.fillRect(px - dot * 0.5, py - dot * 0.5, dot, dot);
    }

    this.footprintCanvas = off;
    this.render();
  }

  public updateState(state: FlightMapState): void {
    this.state = state;
    this.render();
  }

  private worldToCanvas(x: number, z: number): [number, number] {
    const w = this.canvas.width;
    const h = this.canvas.height;
    const scale = Math.min(w, h) / (this.worldExtent * 2);
    return [w * 0.5 + x * scale, h * 0.5 + z * scale];
  }

  private canvasToWorld(clientX: number, clientY: number): Vec2 {
    const rect = this.canvas.getBoundingClientRect();
    const cx = ((clientX - rect.left) / rect.width) * this.canvas.width;
    const cy = ((clientY - rect.top) / rect.height) * this.canvas.height;
    const scale = Math.min(this.canvas.width, this.canvas.height) / (this.worldExtent * 2);
    return [
      Number(((cx - this.canvas.width * 0.5) / scale).toFixed(3)),
      Number(((cy - this.canvas.height * 0.5) / scale).toFixed(3))
    ];
  }

  private hitTestHandle(clientX: number, clientY: number): { kind: 'target' | 'waypoint' | 'none'; index: number } {
    if (!this.state) return { kind: 'none', index: -1 };
    const rect = this.canvas.getBoundingClientRect();
    const px = ((clientX - rect.left) / rect.width) * this.canvas.width;
    const py = ((clientY - rect.top) / rect.height) * this.canvas.height;
    const hitRadius = 15 * (this.canvas.width / Math.max(1, rect.width));

    if (this.state.lookMode === 'subject') {
      const [tx, ty] = this.worldToCanvas(this.state.lookTarget[0], this.state.lookTarget[2]);
      if (Math.hypot(px - tx, py - ty) <= hitRadius) {
        return { kind: 'target', index: 0 };
      }
    }

    for (let i = 0; i < this.state.points.length; i++) {
      const [wx, wy] = this.worldToCanvas(this.state.points[i][0], this.state.points[i][1]);
      if (Math.hypot(px - wx, py - wy) <= hitRadius) {
        return { kind: 'waypoint', index: i };
      }
    }
    return { kind: 'none', index: -1 };
  }

  private onPointerDown = (ev: PointerEvent): void => {
    if (!this.state || ev.button !== 0) return;
    const hit = this.hitTestHandle(ev.clientX, ev.clientY);
    if (hit.kind === 'target') {
      this.dragKind = 'target';
      this.canvas.setPointerCapture(ev.pointerId);
      return;
    }
    if (hit.kind === 'waypoint' && !this.state.drawMode) {
      this.dragKind = 'waypoint';
      this.dragIndex = hit.index;
      this.canvas.setPointerCapture(ev.pointerId);
      return;
    }

    if (this.state.drawMode) {
      this.dragKind = 'stroke';
      this.rawStroke = [this.canvasToWorld(ev.clientX, ev.clientY)];
      this.canvas.setPointerCapture(ev.pointerId);
      this.render();
      return;
    }

    // In Edit mode, clicking near a segment inserts a new waypoint!
    const worldPt = this.canvasToWorld(ev.clientX, ev.clientY);
    const pts = this.state.points;
    let bestEdge = 0;
    let bestDist = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const d = distPointToSeg(worldPt, a, b);
      if (d < bestDist) {
        bestDist = d;
        bestEdge = i;
      }
    }
    if (bestDist < 0.75) {
      const next = [...pts];
      next.splice(bestEdge + 1, 0, worldPt);
      this.cb.onPointsChange(next);
      this.dragKind = 'waypoint';
      this.dragIndex = bestEdge + 1;
      this.canvas.setPointerCapture(ev.pointerId);
    }
  };

  private onPointerMove = (ev: PointerEvent): void => {
    if (!this.state) return;
    if (this.dragKind === 'stroke') {
      const pt = this.canvasToWorld(ev.clientX, ev.clientY);
      const prev = this.rawStroke[this.rawStroke.length - 1];
      if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) >= 0.12) {
        this.rawStroke.push(pt);
        this.render();
      }
      return;
    }
    if (this.dragKind === 'waypoint' && this.dragIndex >= 0) {
      const pt = this.canvasToWorld(ev.clientX, ev.clientY);
      const next = this.state.points.map((p, i) => (i === this.dragIndex ? pt : p));
      this.cb.onPointsChange(next);
      return;
    }
    if (this.dragKind === 'target') {
      const pt = this.canvasToWorld(ev.clientX, ev.clientY);
      this.cb.onTargetChange([pt[0], this.state.lookTarget[1], pt[1]]);
      return;
    }

    const hit = this.hitTestHandle(ev.clientX, ev.clientY);
    const nextHover = hit.kind === 'waypoint' ? hit.index : -1;
    this.canvas.style.cursor =
      hit.kind !== 'none' ? 'grab' : this.state.drawMode ? 'crosshair' : 'pointer';
    if (nextHover !== this.hoverIndex) {
      this.hoverIndex = nextHover;
      this.render();
    }
  };

  private onPointerUp = (ev: PointerEvent): void => {
    if (this.canvas.hasPointerCapture(ev.pointerId)) {
      this.canvas.releasePointerCapture(ev.pointerId);
    }
    if (this.dragKind === 'stroke' && this.state) {
      if (this.rawStroke.length >= 4) {
        const simplified = this.state.simplifyStroke(this.rawStroke, 0.28, 20);
        if (simplified.length >= 3) {
          this.cb.onPointsChange(simplified);
        }
      }
      this.rawStroke = [];
    }
    this.dragKind = 'none';
    this.dragIndex = -1;
    this.render();
  };

  private onContextMenu = (ev: MouseEvent): void => {
    ev.preventDefault();
    if (!this.state || this.state.points.length <= 3) return;
    const hit = this.hitTestHandle(ev.clientX, ev.clientY);
    if (hit.kind === 'waypoint') {
      const next = this.state.points.filter((_, i) => i !== hit.index);
      this.cb.onPointsChange(next);
    }
  };

  public render(): void {
    const ctx = this.ctx;
    const w = this.canvas.width;
    const h = this.canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Background & metric grid
    ctx.fillStyle = '#070b13';
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(148,163,184,0.11)';
    ctx.lineWidth = 1;
    const stepM = 1;
    const limit = Math.ceil(this.worldExtent);
    for (let m = -limit; m <= limit; m += stepM) {
      const [gx] = this.worldToCanvas(m, 0);
      const [, gy] = this.worldToCanvas(0, m);
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, h);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, gy);
      ctx.lineTo(w, gy);
      ctx.stroke();
    }

    // Center axes
    const [cx, cy] = this.worldToCanvas(0, 0);
    ctx.strokeStyle = 'rgba(148,163,184,0.22)';
    ctx.beginPath();
    ctx.moveTo(cx, 0);
    ctx.lineTo(cx, h);
    ctx.moveTo(0, cy);
    ctx.lineTo(w, cy);
    ctx.stroke();

    // Splat top-down footprint
    if (this.footprintCanvas) {
      const size = Math.min(w, h);
      ctx.drawImage(this.footprintCanvas, (w - size) * 0.5, (h - size) * 0.5, size, size);
    }

    if (!this.state) return;

    // Violation S lookup for color-coding ribbon segments
    const violationBins = new Set<number>();
    const samples = 96;
    if (this.state.clearance && !this.state.clearance.ok) {
      for (const v of this.state.clearance.violations) {
        const bin = Math.floor((((v.s % 1) + 1) % 1) * samples);
        violationBins.add(bin);
        violationBins.add((bin + samples - 1) % samples);
        violationBins.add((bin + 1) % samples);
      }
    }

    // Smooth closed flight curve
    if (this.state.points.length >= 3) {
      for (let i = 0; i < samples; i++) {
        const s0 = i / samples;
        const s1 = (i + 1) / samples;
        const p0 = this.state.samplePath(this.state.points, s0);
        const p1 = this.state.samplePath(this.state.points, s1);
        const [x0, y0] = this.worldToCanvas(p0[0], p0[1]);
        const [x1, y1] = this.worldToCanvas(p1[0], p1[1]);
        const isHit = violationBins.has(i);
        ctx.strokeStyle = isHit ? '#f87171' : '#38bdf8';
        ctx.lineWidth = isHit ? 3.4 : 2.6;
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.stroke();
      }

      // Direction arrow & live camera playhead
      const camXZ = this.state.samplePath(this.state.points, this.state.playheadS);
      const aheadXZ = this.state.samplePath(this.state.points, (this.state.playheadS + 0.02) % 1);
      const [px, py] = this.worldToCanvas(camXZ[0], camXZ[1]);
      const [ax, ay] = this.worldToCanvas(aheadXZ[0], aheadXZ[1]);
      const angle = Math.atan2(ay - py, ax - px);

      // Sightline from camera to Look-At target
      if (this.state.lookMode === 'subject') {
        const [tx, ty] = this.worldToCanvas(this.state.lookTarget[0], this.state.lookTarget[2]);
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(250,204,21,0.55)';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.lineTo(tx, ty);
        ctx.stroke();
        ctx.restore();
      }

      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(angle);
      ctx.fillStyle = '#4ade80';
      ctx.strokeStyle = '#052e16';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(10, 0);
      ctx.lineTo(-7, -6);
      ctx.lineTo(-4, 0);
      ctx.lineTo(-7, 6);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // Active freehand stroke preview
    if (this.rawStroke.length > 1) {
      ctx.strokeStyle = '#e879f9';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      this.rawStroke.forEach((p, idx) => {
        const [sx, sy] = this.worldToCanvas(p[0], p[1]);
        if (idx === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      });
      ctx.stroke();
    }

    // Waypoint handles
    this.state.points.forEach((pt, idx) => {
      const [wx, wy] = this.worldToCanvas(pt[0], pt[1]);
      const active = idx === this.dragIndex || idx === this.hoverIndex;
      ctx.fillStyle = active ? '#e0f2fe' : '#0f172a';
      ctx.strokeStyle = active ? '#38bdf8' : '#7dd3fc';
      ctx.lineWidth = active ? 2.4 : 1.6;
      ctx.beginPath();
      ctx.arc(wx, wy, active ? 6.5 : 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    });

    // Look-At target crosshair (when in subject mode)
    if (this.state.lookMode === 'subject') {
      const [tx, ty] = this.worldToCanvas(this.state.lookTarget[0], this.state.lookTarget[2]);
      ctx.strokeStyle = '#facc15';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(tx, ty, 7, 0, Math.PI * 2);
      ctx.moveTo(tx - 11, ty);
      ctx.lineTo(tx + 11, ty);
      ctx.moveTo(tx, ty - 11);
      ctx.lineTo(tx, ty + 11);
      ctx.stroke();
    }

    // Scale label
    ctx.fillStyle = 'rgba(148,163,184,0.72)';
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText(`Top-Down XZ · ±${this.worldExtent.toFixed(1)}m`, 10, h - 10);
  }

  public dispose(): void {
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('pointercancel', this.onPointerUp);
    this.canvas.removeEventListener('contextmenu', this.onContextMenu);
  }
}

function distPointToSeg(p: Vec2, a: Vec2, b: Vec2): number {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const wx = p[0] - a[0];
  const wy = p[1] - a[1];
  const lenSq = vx * vx + vy * vy;
  const t = lenSq > 1e-8 ? Math.max(0, Math.min(1, (wx * vx + wy * vy) / lenSq)) : 0;
  return Math.hypot(p[0] - (a[0] + t * vx), p[1] - (a[1] + t * vy));
}
