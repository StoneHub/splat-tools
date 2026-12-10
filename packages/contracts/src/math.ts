export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
export type Mat3 = [Vec3, Vec3, Vec3];

export interface Sim3Transform {
  scale: number;
  rotation: Mat3;
  translation: Vec3;
}

export interface Bounds3 {
  min: Vec3;
  max: Vec3;
}

export interface ValidationSuccess<T> {
  ok: true;
  value: T;
  errors: [];
}

export interface ValidationFailure {
  ok: false;
  errors: string[];
}

export type ValidationResult<T> = ValidationSuccess<T> | ValidationFailure;

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isVec2(value: unknown): value is Vec2 {
  return Array.isArray(value) && value.length === 2 && value.every(isFiniteNumber);
}

export function isVec3(value: unknown): value is Vec3 {
  return Array.isArray(value) && value.length === 3 && value.every(isFiniteNumber);
}

export function isMat3(value: unknown): value is Mat3 {
  return Array.isArray(value) && value.length === 3 && value.every(isVec3);
}

export function isSim3Transform(value: unknown): value is Sim3Transform {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    isFiniteNumber(candidate.scale) &&
    candidate.scale > 0 &&
    isMat3(candidate.rotation) &&
    isVec3(candidate.translation)
  );
}
