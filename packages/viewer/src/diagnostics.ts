import type { Vec3 } from '@splat-tools/contracts';
import { addVec3, applySim3, normVec3, scaleVec3, subVec3 } from '@splat-tools/io';
import type { ResidualWhisker, ViewerLayer, ViewerPin } from './adapter';
import type { PlayCanvasPixelRatioPolicy } from './playcanvas';

export type DiagnosticLineStyle = 'pin' | 'disabled' | 'selected' | 'residual' | 'outlier';

export interface DiagnosticLine3D {
  readonly start: Vec3;
  readonly end: Vec3;
  readonly color: string;
  readonly style: DiagnosticLineStyle;
}

export interface CameraBasis3D {
  readonly right: Vec3;
  readonly up: Vec3;
  readonly distance: number;
}

export const DEFAULT_CONTROL_SENSITIVITY = 0.7;
const MIN_CONTROL_SENSITIVITY = 0.15;
const MAX_CONTROL_SENSITIVITY = 2.5;

const clampSensitivity = (value: number): number =>
  Math.min(MAX_CONTROL_SENSITIVITY, Math.max(MIN_CONTROL_SENSITIVITY, value));

const normalizeOr = (v: Vec3, fallback: Vec3): Vec3 => {
  const len = normVec3(v);
  return len < 1e-8 ? fallback : scaleVec3(v, 1 / len);
};

export function wheelZoomFactor(deltaY: number, sensitivity = DEFAULT_CONTROL_SENSITIVITY): number {
  const direction = deltaY > 0 ? 1 : -1;
  return Math.exp(direction * 0.13 * clampSensitivity(sensitivity));
}

export function navigationMoveStep(
  distance: number,
  dt: number,
  speedMultiplier = 1,
  sensitivity = DEFAULT_CONTROL_SENSITIVITY
): number {
  const baseSpeed = Math.max(0.0005, distance * 0.25);
  return baseSpeed * speedMultiplier * clampSensitivity(sensitivity) * Math.min(Math.max(dt, 0), 0.05);
}

export function computeEffectivePixelRatio(
  devicePixelRatio: number,
  cssWidth: number,
  cssHeight: number,
  policy: PlayCanvasPixelRatioPolicy,
  moving: boolean
): number {
  const safeDpr = Math.max(1, Number.isFinite(devicePixelRatio) ? devicePixelRatio : 1);
  const cap = moving ? policy.moving : policy.still;
  let dpr = Math.min(safeDpr, cap);
  if (moving && cssWidth > 0 && cssHeight > 0 && policy.movingPixels > 0) {
    const maxDprByBudget = Math.sqrt(policy.movingPixels / (cssWidth * cssHeight));
    dpr = Math.max(0.75, Math.min(dpr, maxDprByBudget));
  }
  return dpr;
}

export function computeCombinedBounds(layers: readonly ViewerLayer[]): { center: Vec3; radius: number } {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];

  for (const layer of layers) {
    if (!layer.transform) {
      for (let a = 0; a < 3; a += 1) {
        min[a] = Math.min(min[a], layer.cloud.bounds.min[a]);
        max[a] = Math.max(max[a], layer.cloud.bounds.max[a]);
      }
      continue;
    }

    const pts = layer.cloud.points;
    const stride = Math.max(1, Math.ceil(pts.length / 4096));
    for (let i = 0; i < pts.length; i += stride) {
      const world = applySim3(layer.transform, pts[i]);
      for (let a = 0; a < 3; a += 1) {
        min[a] = Math.min(min[a], world[a]);
        max[a] = Math.max(max[a], world[a]);
      }
    }
  }

  if (!Number.isFinite(min[0])) {
    return { center: [0, 0, 0], radius: 3 };
  }

  const center: Vec3 = [
    (min[0] + max[0]) * 0.5,
    (min[1] + max[1]) * 0.5,
    (min[2] + max[2]) * 0.5
  ];
  const radius =
    Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2], 1) * 0.5;
  return { center, radius };
}

/**
 * Generates camera-aligned 3D pin crosshairs and residual error whisker segments
 * for rendering inside PlayCanvas via `app.drawLines`.
 */
export function buildDiagnosticLines3D(
  pins: readonly ViewerPin[],
  whiskers: readonly ResidualWhisker[],
  basis: CameraBasis3D
): DiagnosticLine3D[] {
  const lines: DiagnosticLine3D[] = [];
  const diagA = normalizeOr(addVec3(basis.right, basis.up), basis.right);
  const diagB = normalizeOr(subVec3(basis.right, basis.up), basis.up);
  const baseSize = Math.max(0.0005, basis.distance * 0.015);

  for (const pin of pins) {
    const size = baseSize * (pin.selected ? 1.55 : 1.0);
    const style: DiagnosticLineStyle = pin.disabled
      ? 'disabled'
      : pin.outlier
        ? 'outlier'
        : pin.selected
          ? 'selected'
          : 'pin';
    const color = pin.outlier ? '#ff4d4f' : pin.color;
    lines.push(
      {
        start: subVec3(pin.position, scaleVec3(basis.right, size)),
        end: addVec3(pin.position, scaleVec3(basis.right, size)),
        color,
        style
      },
      {
        start: subVec3(pin.position, scaleVec3(basis.up, size)),
        end: addVec3(pin.position, scaleVec3(basis.up, size)),
        color,
        style
      }
    );
    if (pin.selected) {
      lines.push(
        {
          start: subVec3(pin.position, scaleVec3(diagA, size * 0.9)),
          end: addVec3(pin.position, scaleVec3(diagA, size * 0.9)),
          color: '#ffffff',
          style: 'selected'
        },
        {
          start: subVec3(pin.position, scaleVec3(diagB, size * 0.9)),
          end: addVec3(pin.position, scaleVec3(diagB, size * 0.9)),
          color: '#ffffff',
          style: 'selected'
        }
      );
    }
  }

  for (const whisker of whiskers) {
    const style: DiagnosticLineStyle = whisker.outlier
      ? 'outlier'
      : whisker.selected
        ? 'selected'
        : 'residual';
    lines.push({
      start: whisker.from,
      end: whisker.to,
      color: whisker.outlier ? '#ff4d4f' : '#a3e635',
      style
    });
  }

  return lines;
}
