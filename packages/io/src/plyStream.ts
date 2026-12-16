import type { Bounds3, Sim3Transform, Vec3 } from '@splat-tools/contracts';
import {
  applySim3,
  mat3ToQuaternion,
  mulMat3Vec3,
  multiplyQuaternion,
  normalizeQuaternion,
  type Quaternion
} from './sim3';
import {
  buildShRotationMatrices,
  inferShDegreeFromRestCount,
  rotateShRestInPlace,
  SH_C0,
  SH_COEFFS_PER_CHANNEL,
  type ShDegree
} from './sh';

export type PlyScalarType =
  | 'char' | 'uchar' | 'int8' | 'uint8'
  | 'short' | 'ushort' | 'int16' | 'uint16'
  | 'int' | 'uint' | 'int32' | 'uint32'
  | 'float' | 'float32' | 'double' | 'float64';

export interface PlyProperty {
  name: string;
  type: PlyScalarType;
  byteOffset: number;
  byteLength: number;
}

export interface PlyElement {
  name: string;
  count: number;
}

export interface PlyHeader {
  format: 'binary_little_endian' | 'binary_big_endian' | 'ascii';
  vertexCount: number;
  properties: string[];
  vertexProperties: PlyProperty[];
  vertexStride: number;
  elements: PlyElement[];
  comments: string[];
  headerByteLength: number;
  headerText: string;
  shDegree: ShDegree;
  shRestCount: number;
}

/**
 * Minimal sliceable binary source interface satisfied by browser `File`, `Blob`,
 * and our Node/test `InMemoryByteSource` wrapper — zero full-file RAM requirement.
 */
export interface ByteSource {
  readonly size: number;
  readonly blob?: Blob;
  readSlice(start: number, end: number): Promise<Uint8Array>;
}

export function byteSourceFromUint8Array(bytes: Uint8Array): ByteSource {
  return {
    size: bytes.byteLength,
    async readSlice(start: number, end: number): Promise<Uint8Array> {
      const clampedStart = Math.max(0, Math.min(bytes.byteLength, start));
      const clampedEnd = Math.max(clampedStart, Math.min(bytes.byteLength, end));
      return bytes.subarray(clampedStart, clampedEnd);
    }
  };
}

export function byteSourceFromArrayBuffer(buffer: ArrayBuffer): ByteSource {
  return byteSourceFromUint8Array(new Uint8Array(buffer));
}

export function byteSourceFromBlob(blob: Blob): ByteSource {
  return {
    size: blob.size,
    blob,
    async readSlice(start: number, end: number): Promise<Uint8Array> {
      const slice = blob.slice(start, end);
      return new Uint8Array(await slice.arrayBuffer());
    }
  };
}

const SCALAR_BYTE_LENGTHS: Record<PlyScalarType, number> = {
  char: 1, uchar: 1, int8: 1, uint8: 1,
  short: 2, ushort: 2, int16: 2, uint16: 2,
  int: 4, uint: 4, int32: 4, uint32: 4,
  float: 4, float32: 4, double: 8, float64: 8
};

const END_HEADER_LF = new TextEncoder().encode('end_header\n');
const END_HEADER_CRLF = new TextEncoder().encode('end_header\r\n');

function findHeaderEnd(bytes: Uint8Array): number {
  for (const marker of [END_HEADER_LF, END_HEADER_CRLF]) {
    outer: for (let i = 0; i <= bytes.length - marker.length; i += 1) {
      for (let j = 0; j < marker.length; j += 1) {
        if (bytes[i + j] !== marker[j]) continue outer;
      }
      return i + marker.length;
    }
  }
  return -1;
}

export function parsePlyHeaderFromBytes(bytes: Uint8Array): PlyHeader {
  const headerByteLength = findHeaderEnd(bytes);
  if (headerByteLength === -1) throw new Error('PLY header missing end_header');

  const headerText = new TextDecoder('ascii').decode(bytes.subarray(0, headerByteLength));
  const lines = headerText.trimEnd().split(/\r?\n/);
  if (lines[0] !== 'ply') throw new Error('Not a PLY file');

  const formatLine = lines.find(line => line.startsWith('format '));
  const vertexLine = lines.find(line => line.startsWith('element vertex '));
  if (!formatLine || !vertexLine) throw new Error('PLY header missing format or vertex element');

  const format = formatLine.split(/\s+/)[1] as PlyHeader['format'];
  if (!['binary_little_endian', 'binary_big_endian', 'ascii'].includes(format)) {
    throw new Error(`Unsupported PLY format: ${format}`);
  }

  const vertexCount = Number(vertexLine.split(/\s+/)[2]);
  if (!Number.isSafeInteger(vertexCount) || vertexCount < 0) {
    throw new Error('Invalid vertex count');
  }

  const vertexProperties: PlyProperty[] = [];
  const elements: PlyElement[] = [];
  let currentElement: string | null = null;
  let vertexStride = 0;

  for (const line of lines) {
    if (line.startsWith('element ')) {
      const [, name, countText] = line.split(/\s+/);
      const count = Number(countText);
      if (!name || !Number.isSafeInteger(count) || count < 0) {
        throw new Error(`Invalid PLY element: ${line}`);
      }
      currentElement = name;
      elements.push({ name, count });
      continue;
    }
    if (!line.startsWith('property ') || currentElement !== 'vertex') continue;
    const tokens = line.split(/\s+/);
    if (tokens[1] === 'list') {
      throw new Error('Vertex list properties are not supported');
    }
    const type = tokens[1] as PlyScalarType;
    const name = tokens[2];
    const byteLength = SCALAR_BYTE_LENGTHS[type];
    if (!name || !byteLength) {
      throw new Error(`Unsupported vertex property: ${line}`);
    }
    vertexProperties.push({ name, type, byteOffset: vertexStride, byteLength });
    vertexStride += byteLength;
  }

  if (vertexProperties.length === 0) {
    throw new Error('PLY vertex element has no properties');
  }

  const properties = vertexProperties.map(p => p.name);
  const shRestCount = properties.filter(name => name.startsWith('f_rest_')).length;
  const shDegree = inferShDegreeFromRestCount(shRestCount);
  const comments = lines
    .filter(line => line.startsWith('comment '))
    .map(line => line.slice('comment '.length));

  return {
    format,
    vertexCount,
    properties,
    vertexProperties,
    vertexStride,
    elements,
    comments,
    headerByteLength,
    headerText,
    shDegree,
    shRestCount
  };
}

/** Reads only the PLY header prefix (64 KB default, expanding up to 1 MB if needed). */
export async function readPlyHeader(source: ByteSource): Promise<PlyHeader> {
  let windowBytes = Math.min(source.size, 65_536);
  while (windowBytes <= Math.min(source.size, 1_048_576)) {
    const prefix = await source.readSlice(0, windowBytes);
    if (findHeaderEnd(prefix) !== -1) {
      return parsePlyHeaderFromBytes(prefix);
    }
    if (windowBytes >= source.size) break;
    windowBytes = Math.min(source.size, windowBytes * 2);
  }
  throw new Error('PLY header missing end_header within first 1 MB');
}

export function requireFloat32BinaryPly(header: PlyHeader, totalBytes: number): void {
  if (header.format !== 'binary_little_endian') {
    throw new Error(`Streaming splat processing requires binary_little_endian PLY (got ${header.format})`);
  }
  const unsupported = header.vertexProperties.find(p => p.type !== 'float' && p.type !== 'float32');
  if (unsupported) {
    throw new Error(`Streaming splat processing requires float32 properties; ${unsupported.name} is ${unsupported.type}`);
  }
  const expected = header.headerByteLength + header.vertexCount * header.vertexStride;
  if (!Number.isSafeInteger(expected) || expected > totalBytes) {
    throw new Error(`PLY vertex data is truncated (expected ${expected} bytes, source has ${totalBytes})`);
  }
}

export interface PlyVertexChunk {
  readonly startVertex: number;
  readonly vertexCount: number;
  readonly bytes: Uint8Array;
}

export const DEFAULT_PLY_CHUNK_VERTICES = 65_536;
export const DEFAULT_PLY_MAX_CHUNK_BYTES = 16 * 1024 * 1024;

export function resolvePlyChunkVertices(vertexStride: number, requestedVertices?: number): number {
  if (requestedVertices !== undefined) return Math.max(1, Math.floor(requestedVertices));
  const safeStride = Math.max(1, vertexStride);
  const byBytes = Math.max(1, Math.floor(DEFAULT_PLY_MAX_CHUNK_BYTES / safeStride));
  return Math.min(DEFAULT_PLY_CHUNK_VERTICES, byBytes);
}

/**
 * Streams raw vertex bytes in bounded chunks (`chunkVertices` default 65,536, capped at <= 16 MiB).
 * Peak memory stays under 16 MiB per chunk even on 5M-splat / 1.2 GB PLY files.
 */
export async function* streamPlyVertexChunks(
  source: ByteSource,
  header: PlyHeader,
  options: { chunkVertices?: number } = {}
): AsyncGenerator<PlyVertexChunk> {
  const chunkVertices = resolvePlyChunkVertices(header.vertexStride, options.chunkVertices);
  const stride = header.vertexStride;
  let cursor = 0;

  while (cursor < header.vertexCount) {
    const count = Math.min(chunkVertices, header.vertexCount - cursor);
    const byteStart = header.headerByteLength + cursor * stride;
    const byteEnd = byteStart + count * stride;
    const bytes = await source.readSlice(byteStart, byteEnd);
    yield { startVertex: cursor, vertexCount: count, bytes };
    cursor += count;
  }
}

export interface SampledSplatCloud {
  header: PlyHeader;
  points: Vec3[];
  colors: Array<[number, number, number]>;
  opacities: number[];
  bounds: Bounds3;
  center: Vec3;
  radius: number;
  solidFraction: number;
}

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));
const clamp01 = (x: number): number => Math.max(0, Math.min(1, x));

/**
 * Streams a PLY file in chunks to build a bounded point/color sample + exact bounds
 * without holding the entire file in RAM.
 */
export async function samplePlyCloud(
  source: ByteSource,
  options: { sampleLimit?: number; opacityMin?: number; chunkVertices?: number } = {}
): Promise<SampledSplatCloud> {
  const header = await readPlyHeader(source);
  requireFloat32BinaryPly(header, source.size);

  const prop = (name: string) => header.vertexProperties.find(p => p.name === name);
  const xProp = prop('x');
  const yProp = prop('y');
  const zProp = prop('z');
  if (!xProp || !yProp || !zProp) throw new Error('PLY is missing x/y/z properties');

  const dc0 = prop('f_dc_0');
  const dc1 = prop('f_dc_1');
  const dc2 = prop('f_dc_2');
  const opProp = prop('opacity');

  const sampleLimit = Math.max(1, options.sampleLimit ?? 50_000);
  const opacityMin = options.opacityMin ?? 0.0;
  const step = Math.max(1, Math.ceil(header.vertexCount / sampleLimit));

  const points: Vec3[] = [];
  const colors: Array<[number, number, number]> = [];
  const opacities: number[] = [];
  const boundsMin: Vec3 = [Infinity, Infinity, Infinity];
  const boundsMax: Vec3 = [-Infinity, -Infinity, -Infinity];
  let visited = 0;
  let solidCount = 0;

  for await (const chunk of streamPlyVertexChunks(source, header, { chunkVertices: options.chunkVertices })) {
    const view = new DataView(chunk.bytes.buffer, chunk.bytes.byteOffset, chunk.bytes.byteLength);
    for (let i = 0; i < chunk.vertexCount; i += 1) {
      const globalIndex = chunk.startVertex + i;
      if (globalIndex % step !== 0) continue;

      const row = i * header.vertexStride;
      const x = view.getFloat32(row + xProp.byteOffset, true);
      const y = view.getFloat32(row + yProp.byteOffset, true);
      const z = view.getFloat32(row + zProp.byteOffset, true);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;

      const alpha = opProp ? sigmoid(view.getFloat32(row + opProp.byteOffset, true)) : 1;
      visited += 1;
      if (alpha >= 0.25) solidCount += 1;
      if (alpha < opacityMin) continue;

      boundsMin[0] = Math.min(boundsMin[0], x);
      boundsMin[1] = Math.min(boundsMin[1], y);
      boundsMin[2] = Math.min(boundsMin[2], z);
      boundsMax[0] = Math.max(boundsMax[0], x);
      boundsMax[1] = Math.max(boundsMax[1], y);
      boundsMax[2] = Math.max(boundsMax[2], z);

      points.push([x, y, z]);
      const r = dc0 ? clamp01(0.5 + SH_C0 * view.getFloat32(row + dc0.byteOffset, true)) : 0.7;
      const g = dc1 ? clamp01(0.5 + SH_C0 * view.getFloat32(row + dc1.byteOffset, true)) : 0.75;
      const b = dc2 ? clamp01(0.5 + SH_C0 * view.getFloat32(row + dc2.byteOffset, true)) : 0.85;
      colors.push([r, g, b]);
      opacities.push(alpha);
    }
  }

  if (points.length === 0) {
    boundsMin[0] = boundsMin[1] = boundsMin[2] = 0;
    boundsMax[0] = boundsMax[1] = boundsMax[2] = 0;
  }

  const center: Vec3 = [
    (boundsMin[0] + boundsMax[0]) / 2,
    (boundsMin[1] + boundsMax[1]) / 2,
    (boundsMin[2] + boundsMax[2]) / 2
  ];
  const radius = Math.max(
    boundsMax[0] - boundsMin[0],
    boundsMax[1] - boundsMin[1],
    boundsMax[2] - boundsMin[2],
    1
  ) / 2;

  return {
    header,
    points,
    colors,
    opacities,
    bounds: { min: boundsMin, max: boundsMax },
    center,
    radius,
    solidFraction: visited > 0 ? solidCount / visited : 0
  };
}

export interface MergePlyOptions {
  /** Vertices processed per chunk (default 65,536). */
  chunkVertices?: number;
  /** Target output SH degree (default: max(target.shDegree, source.shDegree)). */
  outputShDegree?: ShDegree;
  /** Rotate f_rest_* SH bands using exact Wigner-D matrices (default true). */
  rotateSh?: boolean;
  /** Progress callback (0..1). */
  onProgress?: (fraction: number) => void;
}

function buildCanonicalPropertyList(shDegree: ShDegree, includeNormals: boolean): string[] {
  const props = ['x', 'y', 'z'];
  if (includeNormals) props.push('nx', 'ny', 'nz');
  props.push('f_dc_0', 'f_dc_1', 'f_dc_2');
  const restCount = SH_COEFFS_PER_CHANNEL[shDegree] * 3;
  for (let i = 0; i < restCount; i += 1) {
    props.push(`f_rest_${i}`);
  }
  props.push('opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3');
  return props;
}

function encodePlyHeader(vertexCount: number, properties: readonly string[], comment: string): Uint8Array {
  const lines = [
    'ply',
    'format binary_little_endian 1.0',
    `comment ${comment}`,
    `element vertex ${vertexCount}`,
    ...properties.map(name => `property float ${name}`),
    'end_header'
  ];
  return new TextEncoder().encode(`${lines.join('\n')}\n`);
}

function projectChunkToSchema(
  chunk: PlyVertexChunk,
  inHeader: PlyHeader,
  outProps: readonly string[],
  transform?: Sim3Transform,
  rotateSh = true,
  outputShDegree: ShDegree = 0
): Uint8Array {
  const inOffsets = new Map(inHeader.vertexProperties.map(p => [p.name, p.byteOffset]));
  const outStride = outProps.length * 4;
  const outBytes = new Uint8Array(chunk.vertexCount * outStride);
  const inView = new DataView(chunk.bytes.buffer, chunk.bytes.byteOffset, chunk.bytes.byteLength);
  const outView = new DataView(outBytes.buffer);

  const outIndex = new Map(outProps.map((name, idx) => [name, idx * 4]));
  const propMap: Array<{ inOffset: number; outOffset: number }> = [];
  for (const name of outProps) {
    const inOff = inOffsets.get(name);
    if (inOff !== undefined) {
      propMap.push({ inOffset: inOff, outOffset: outIndex.get(name)! });
    }
  }

  const alignQuat = transform ? normalizeQuaternion(mat3ToQuaternion(transform.rotation)) : null;
  const logScaleDelta = transform ? Math.log(Math.abs(transform.scale)) : 0;
  const shMatrices = transform && rotateSh && outputShDegree > 0 ? buildShRotationMatrices(transform.rotation) : null;
  const restCount = SH_COEFFS_PER_CHANNEL[outputShDegree] * 3;
  const shScratch = restCount > 0 ? new Float32Array(restCount) : null;

  const ox = outIndex.get('x')!;
  const oy = outIndex.get('y')!;
  const oz = outIndex.get('z')!;
  const onx = outIndex.get('nx');
  const ony = outIndex.get('ny');
  const onz = outIndex.get('nz');
  const os0 = outIndex.get('scale_0');
  const os1 = outIndex.get('scale_1');
  const os2 = outIndex.get('scale_2');
  const or0 = outIndex.get('rot_0');
  const or1 = outIndex.get('rot_1');
  const or2 = outIndex.get('rot_2');
  const or3 = outIndex.get('rot_3');
  const ofRest0 = outIndex.get('f_rest_0');

  // Input f_rest channel-major remapping when source SH degree < output SH degree
  const inRestK = SH_COEFFS_PER_CHANNEL[inHeader.shDegree];
  const outRestK = SH_COEFFS_PER_CHANNEL[outputShDegree];
  const copyK = Math.min(inRestK, outRestK);

  for (let v = 0; v < chunk.vertexCount; v += 1) {
    const inRow = v * inHeader.vertexStride;
    const outRow = v * outStride;

    // Copy matching scalar properties (non-f_rest copied directly; f_rest remapped channel-major below)
    for (let m = 0; m < propMap.length; m += 1) {
      const pair = propMap[m];
      outView.setFloat32(outRow + pair.outOffset, inView.getFloat32(inRow + pair.inOffset, true), true);
    }

    // Properly remap channel-major f_rest when input & output SH degrees differ
    if (outputShDegree > 0 && ofRest0 !== undefined && inRestK !== outRestK) {
      for (let i = 0; i < restCount; i += 1) outView.setFloat32(outRow + ofRest0 + i * 4, 0, true);
      if (copyK > 0) {
        const inRest0 = inOffsets.get('f_rest_0');
        if (inRest0 !== undefined) {
          for (let ch = 0; ch < 3; ch += 1) {
            for (let c = 0; c < copyK; c += 1) {
              const val = inView.getFloat32(inRow + inRest0 + (ch * inRestK + c) * 4, true);
              outView.setFloat32(outRow + ofRest0 + (ch * outRestK + c) * 4, val, true);
            }
          }
        }
      }
    }

    if (!transform) continue;

    // Position: p' = s * R * p + t
    const pos: Vec3 = [
      outView.getFloat32(outRow + ox, true),
      outView.getFloat32(outRow + oy, true),
      outView.getFloat32(outRow + oz, true)
    ];
    const moved = applySim3(transform, pos);
    outView.setFloat32(outRow + ox, moved[0], true);
    outView.setFloat32(outRow + oy, moved[1], true);
    outView.setFloat32(outRow + oz, moved[2], true);

    // Optional normals: n' = R * n
    if (onx !== undefined && ony !== undefined && onz !== undefined) {
      const n: Vec3 = [
        outView.getFloat32(outRow + onx, true),
        outView.getFloat32(outRow + ony, true),
        outView.getFloat32(outRow + onz, true)
      ];
      const rn = mulMat3Vec3(transform.rotation, n);
      outView.setFloat32(outRow + onx, rn[0], true);
      outView.setFloat32(outRow + ony, rn[1], true);
      outView.setFloat32(outRow + onz, rn[2], true);
    }

    // Log-scales: log(s * exp(scale_i)) = scale_i + log(s)
    if (os0 !== undefined) outView.setFloat32(outRow + os0, outView.getFloat32(outRow + os0, true) + logScaleDelta, true);
    if (os1 !== undefined) outView.setFloat32(outRow + os1, outView.getFloat32(outRow + os1, true) + logScaleDelta, true);
    if (os2 !== undefined) outView.setFloat32(outRow + os2, outView.getFloat32(outRow + os2, true) + logScaleDelta, true);

    // Quaternion: q' = normalize(q_align * q)
    if (alignQuat && or0 !== undefined && or1 !== undefined && or2 !== undefined && or3 !== undefined) {
      const currentQ = normalizeQuaternion([
        outView.getFloat32(outRow + or0, true),
        outView.getFloat32(outRow + or1, true),
        outView.getFloat32(outRow + or2, true),
        outView.getFloat32(outRow + or3, true)
      ] as Quaternion);
      const nextQ = normalizeQuaternion(multiplyQuaternion(alignQuat, currentQ));
      outView.setFloat32(outRow + or0, nextQ[0], true);
      outView.setFloat32(outRow + or1, nextQ[1], true);
      outView.setFloat32(outRow + or2, nextQ[2], true);
      outView.setFloat32(outRow + or3, nextQ[3], true);
    }

    // Spherical harmonics: exact Wigner-D rotation for bands l=1..3
    if (shMatrices && shScratch && ofRest0 !== undefined) {
      for (let i = 0; i < restCount; i += 1) {
        shScratch[i] = outView.getFloat32(outRow + ofRest0 + i * 4, true);
      }
      rotateShRestInPlace(shScratch, outputShDegree, shMatrices);
      for (let i = 0; i < restCount; i += 1) {
        outView.setFloat32(outRow + ofRest0 + i * 4, shScratch[i], true);
      }
    }
  }

  return outBytes;
}

/**
 * Streams a merged binary_little_endian PLY combining `target` + Sim3-transformed `source`
 * in bounded vertex chunks. Automatically normalizes mismatched SH degrees and rotates
 * `f_rest_*` spherical harmonics via Wigner-D matrices.
 */
export async function* streamMergedPlyChunks(
  target: ByteSource,
  source: ByteSource,
  transform: Sim3Transform,
  options: MergePlyOptions = {}
): AsyncGenerator<Uint8Array> {
  const targetHeader = await readPlyHeader(target);
  const sourceHeader = await readPlyHeader(source);
  requireFloat32BinaryPly(targetHeader, target.size);
  requireFloat32BinaryPly(sourceHeader, source.size);

  const outputShDegree: ShDegree =
    options.outputShDegree ?? (Math.max(targetHeader.shDegree, sourceHeader.shDegree) as ShDegree);
  const includeNormals =
    targetHeader.properties.includes('nx') && sourceHeader.properties.includes('nx');
  const outProps = buildCanonicalPropertyList(outputShDegree, includeNormals);
  const outStride = outProps.length * 4;
  const targetChunkVertices = resolvePlyChunkVertices(
    Math.max(targetHeader.vertexStride, outStride),
    options.chunkVertices
  );
  const sourceChunkVertices = resolvePlyChunkVertices(
    Math.max(sourceHeader.vertexStride, outStride),
    options.chunkVertices
  );
  const totalVertices = targetHeader.vertexCount + sourceHeader.vertexCount;
  const rotateSh = options.rotateSh ?? true;

  yield encodePlyHeader(
    totalVertices,
    outProps,
    `tools.monroes.space/merge merged target(${targetHeader.vertexCount}) + aligned source(${sourceHeader.vertexCount}) SH${outputShDegree}`
  );

  let processed = 0;
  for await (const chunk of streamPlyVertexChunks(target, targetHeader, { chunkVertices: targetChunkVertices })) {
    yield projectChunkToSchema(chunk, targetHeader, outProps, undefined, false, outputShDegree);
    processed += chunk.vertexCount;
    options.onProgress?.(processed / Math.max(1, totalVertices));
  }

  for await (const chunk of streamPlyVertexChunks(source, sourceHeader, { chunkVertices: sourceChunkVertices })) {
    yield projectChunkToSchema(chunk, sourceHeader, outProps, transform, rotateSh, outputShDegree);
    processed += chunk.vertexCount;
    options.onProgress?.(processed / Math.max(1, totalVertices));
  }
}

export async function collectMergedPlyBytes(
  target: ByteSource,
  source: ByteSource,
  transform: Sim3Transform,
  options: MergePlyOptions = {}
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for await (const chunk of streamMergedPlyChunks(target, source, transform, options)) {
    chunks.push(chunk);
    totalBytes += chunk.byteLength;
  }
  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}
