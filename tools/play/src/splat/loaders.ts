import type { GaussianSplatScene, SplatBounds } from './types';

interface PlyProperty {
  name: string;
  type: string;
  offset: number;
  size: number;
}

/** SH DC coefficient 0.5 / sqrt(pi) used for 3DGS color reconstruction. */
const SH_C0 = 0.28209479177387814;

/**
 * Computes minimum axis-aligned bounding box, center and maximum radius from the
 * center positions of a Gaussian splat scene.
 */
export function computeSplatBounds(positions: Float32Array): SplatBounds {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  const count = positions.length / 3;
  if (count === 0) {
    return {
      min: [0, 0, 0],
      max: [0, 0, 0],
      center: [0, 0, 0],
      radius: 0,
    };
  }

  for (let i = 0; i < count; i++) {
    const i3 = i * 3;
    const x = positions[i3];
    const y = positions[i3 + 1];
    const z = positions[i3 + 2];

    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;

    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const cz = (minZ + maxZ) / 2;

  let maxSqDist = 0;
  for (let i = 0; i < count; i++) {
    const i3 = i * 3;
    const dx = positions[i3] - cx;
    const dy = positions[i3 + 1] - cy;
    const dz = positions[i3 + 2] - cz;
    const distSq = dx * dx + dy * dy + dz * dz;
    if (distSq > maxSqDist) maxSqDist = distSq;
  }

  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    center: [cx, cy, cz],
    radius: Math.sqrt(maxSqDist),
  };
}

/**
 * Returns a deep copy of the splat scene with geometric transformations applied.
 * Useful to standardize arbitrary scanned PLY files into clean stage coordinates.
 */
export function normalizeSplatScene(
  scene: GaussianSplatScene,
  options: {
    recenterXZ?: boolean;
    groundFloor?: boolean;
    flipY?: boolean;
    maxRadius?: number;
  } = {},
): GaussianSplatScene {
  const { recenterXZ = false, groundFloor = false, flipY = false, maxRadius } = options;
  const count = scene.count;

  const pos = new Float32Array(scene.positions);
  const rot = new Float32Array(scene.rotations);

  // 1. Optional Y-up axis flip (y = -y, z = -z; q = (qw, -qz, qy, -qx))
  if (flipY) {
    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      const i4 = i * 4;

      const y = pos[i3 + 1];
      const z = pos[i3 + 2];
      pos[i3 + 1] = -y;
      pos[i3 + 2] = -z;

      const qx = rot[i4];
      const qy = rot[i4 + 1];
      const qz = rot[i4 + 2];
      const qw = rot[i4 + 3];

      rot[i4] = qw;
      rot[i4 + 1] = -qz;
      rot[i4 + 2] = qy;
      rot[i4 + 3] = -qx;
    }
  }

  // 2. Uniform scaling to target maxRadius if needed
  let bounds = computeSplatBounds(pos);
  if (maxRadius !== undefined && maxRadius > 1e-6 && bounds.radius > maxRadius) {
    const s = maxRadius / bounds.radius;
    for (let i = 0; i < count * 3; i++) {
      pos[i] *= s;
    }
    bounds = computeSplatBounds(pos);
  }

  // 3. Recenter XZ by mean
  if (recenterXZ && count > 0) {
    let sumX = 0;
    let sumZ = 0;
    for (let i = 0; i < count; i++) {
      sumX += pos[i * 3];
      sumZ += pos[i * 3 + 2];
    }
    const dx = sumX / count;
    const dz = sumZ / count;
    for (let i = 0; i < count; i++) {
      pos[i * 3] -= dx;
      pos[i * 3 + 2] -= dz;
    }
    bounds = computeSplatBounds(pos);
  }

  // 4. Ground floor shift: move 2nd percentile Y to y = 0
  if (groundFloor && count > 0) {
    const ys = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      ys[i] = pos[i * 3 + 1];
    }
    const sorted = Float32Array.from(ys).sort();
    const floorY = sorted[Math.floor(0.02 * (count - 1))];
    for (let i = 0; i < count; i++) {
      pos[i * 3 + 1] -= floorY;
    }
    bounds = computeSplatBounds(pos);
  }

  return {
    ...scene,
    positions: pos,
    rotations: rot,
    bounds,
  };
}

interface PlyHeader {
  readonly format: 'ascii' | 'binary_little_endian' | 'binary_big_endian';
  readonly vertexCount: number;
  readonly properties: readonly PlyProperty[];
  readonly headerEndIndex: number;
}
function getPlyTypeSize(type: string): number {
  switch (type) {
    case 'char':
    case 'int8':
    case 'uchar':
    case 'uint8':
      return 1;
    case 'short':
    case 'int16':
    case 'ushort':
    case 'uint16':
      return 2;
    case 'int':
    case 'int32':
    case 'uint':
    case 'uint32':
      return 4;
    case 'float':
    case 'float32':
      return 4;
    case 'double':
    case 'float64':
      return 8;
    default:
      return 1;
  }
}

function parsePlyHeader(buffer: ArrayBuffer): PlyHeader {
  const bytes = new Uint8Array(buffer);

  let headerEndIdx = -1;
  let endHeaderFound = false;
  let vertexCount = 0;

  // Search for end_header and determine element counts
  let lineStart = 0;
  let lineCount = 0;
  const properties: PlyProperty[] = [];
  let currentVertexProps: PlyProperty[] | null = null;
  let format: PlyHeader['format'] | null = null;

  let idx = 0;
  while (idx < Math.min(bytes.length, 65536)) {
    if (bytes[idx] === 0x0a /* \n */) {
      const lineStr = new TextDecoder('ascii').decode(bytes.slice(lineStart, idx)).trim();
      const parts = lineStr.split(/\s+/);

      if (lineCount === 0) {
        if (parts[0] !== 'ply') {
          throw new Error('Invalid PLY file: missing "ply" magic header.');
        }
      } else if (parts[0] === 'format') {
        if (parts[1] === 'ascii') format = 'ascii';
        else if (parts[1] === 'binary_little_endian') format = 'binary_little_endian';
        else if (parts[1] === 'binary_big_endian') format = 'binary_big_endian';
        else throw new Error(`Unsupported PLY format: ${parts[1]}`);
      } else if (parts[0] === 'element' && parts[1] === 'vertex') {
        vertexCount = parseInt(parts[2], 10);
        currentVertexProps = properties; // start pushing vertex props
      } else if (parts[0] === 'element') {
        currentVertexProps = null; // ignore properties of other elements
      } else if (parts[0] === 'end_header') {
        headerEndIdx = idx + 1;
        endHeaderFound = true;
        break;
      } else if (parts[0] === 'property' && currentVertexProps) {
        const pType = parts[1];
        const pName = parts[2];
        const size = getPlyTypeSize(pType);
        currentVertexProps.push({
          name: pName,
          type: pType,
          offset: 0, // set later
          size,
        });
      }

      lineStart = idx + 1;
      lineCount++;
    }
    idx++;
  }

  if (!endHeaderFound || headerEndIdx === -1) {
    throw new Error('Invalid PLY file: missing "end_header".');
  }
  if (!currentVertexProps || currentVertexProps.length === 0) {
    throw new Error('Invalid PLY file: missing vertex properties.');
  }
  if (!format) {
    throw new Error('Invalid PLY file: missing "format" declaration.');
  }

  // Calculate byte offsets for properties
  let offset = 0;
  for (const p of currentVertexProps) {
    p.offset = offset;
    offset += p.size;
  }

  return {
    format,
    vertexCount,
    properties: currentVertexProps,
    headerEndIndex: headerEndIdx,
  };
}

/**
 * Parses a standard 3DGS PLY file (binary or ascii format).
 */
export function parsePlySplat(
  buffer: ArrayBuffer,
  name = 'splat_scene.ply',
  options: { normalize?: boolean; flipY?: boolean; maxScale?: number } = {},
): GaussianSplatScene {
  const maxScale = options.maxScale ?? 1000.0;
  const header = parsePlyHeader(buffer);
  const { vertexCount, properties, format, headerEndIndex } = header;

  const propMap = new Map<string, PlyProperty>();
  for (const p of properties) {
    propMap.set(p.name, p);
  }

  // Default values for missing attributes
  const hasFdc = properties.some((p) => p.name === 'f_dc_0');
  const hasRgbUchar = properties.some((p) => p.name === 'red');
  const hasOpacity = propMap.has('opacity');
  const hasScale = propMap.has('scale_0');
  const hasRot = propMap.has('rot_0');

  const positions = new Float32Array(vertexCount * 3);
  const scales = new Float32Array(vertexCount * 3);
  const rotations = new Float32Array(vertexCount * 4);
  const colors = new Float32Array(vertexCount * 3);
  const opacities = new Float32Array(vertexCount);

  if (format === 'ascii') {
    const text = new TextDecoder('utf-8').decode(new Uint8Array(buffer, headerEndIndex));
    const lines = text.split(/\r?\n/);

    let lineIdx = 0;
    for (let i = 0; i < vertexCount; i++) {
      while (lineIdx < lines.length && lines[lineIdx].trim() === '') {
        lineIdx++;
      }
      if (lineIdx >= lines.length) break;

      const tokens = lines[lineIdx].trim().split(/\s+/);
      lineIdx++;

      if (tokens.length < properties.length) {
        throw new Error(`Truncated PLY file at vertex ${i}.`);
      }

      const getVal = (propName: string): number => {
        const prop = propMap.get(propName);
        if (!prop) return 0;
        // Find index of property in properties list
        const propIdx = properties.indexOf(prop);
        return parseFloat(tokens[propIdx]);
      };

      const i3 = i * 3;
      const i4 = i * 4;

      // Position
      positions[i3] = getVal('x');
      positions[i3 + 1] = getVal('y');
      positions[i3 + 2] = getVal('z');

      // Colors
      if (hasFdc) {
        colors[i3] = Math.max(0, Math.min(1, 0.5 + SH_C0 * getVal('f_dc_0')));
        colors[i3 + 1] = Math.max(0, Math.min(1, 0.5 + SH_C0 * getVal('f_dc_1')));
        colors[i3 + 2] = Math.max(0, Math.min(1, 0.5 + SH_C0 * getVal('f_dc_2')));
      } else if (hasRgbUchar) {
        colors[i3] = Math.max(0, Math.min(1, getVal('red') / 255));
        colors[i3 + 1] = Math.max(0, Math.min(1, getVal('green') / 255));
        colors[i3 + 2] = Math.max(0, Math.min(1, getVal('blue') / 255));
      } else {
        colors[i3] = 0.8;
        colors[i3 + 1] = 0.8;
        colors[i3 + 2] = 0.8;
      }

      // Opacity
      opacities[i] = hasOpacity ? 1 / (1 + Math.exp(-getVal('opacity'))) : 0.95;

      // Scale
      if (hasScale) {
        scales[i3] = Math.min(maxScale, Math.max(1e-4, Math.exp(getVal('scale_0'))));
        scales[i3 + 1] = Math.min(maxScale, Math.max(1e-4, Math.exp(getVal('scale_1'))));
        scales[i3 + 2] = Math.min(maxScale, Math.max(1e-4, Math.exp(getVal('scale_2'))));
      } else {
        scales[i3] = 0.015;
        scales[i3 + 1] = 0.015;
        scales[i3 + 2] = 0.015;
      }

      // Rotation (PLY stores w, x, y, z)
      if (hasRot) {
        let w = getVal('rot_0');
        let x = getVal('rot_1');
        let y = getVal('rot_2');
        let z = getVal('rot_3');
        const len = Math.hypot(w, x, y, z);
        if (len > 1e-8) {
          w /= len;
          x /= len;
          y /= len;
          z /= len;
        } else {
          w = 1;
          x = 0;
          y = 0;
          z = 0;
        }
        rotations[i4] = x;
        rotations[i4 + 1] = y;
        rotations[i4 + 2] = z;
        rotations[i4 + 3] = w;
      } else {
        rotations[i4] = 0;
        rotations[i4 + 1] = 0;
        rotations[i4 + 2] = 0;
        rotations[i4 + 3] = 1;
      }
    }
  } else {
    const view = new DataView(buffer);
    const byteOffsetBase = headerEndIndex;

    for (let i = 0; i < vertexCount; i++) {
      const startOffset = byteOffsetBase + i * properties.reduce((sum, p) => sum + p.size, 0);
      if (startOffset + properties.reduce((sum, p) => sum + p.size, 0) > buffer.byteLength) {
        throw new Error(`Truncated PLY file: not enough bytes for vertex ${i}.`);
      }

      const readProp = (propName: string): number => {
        const prop = propMap.get(propName);
        if (!prop) return 0;
        const offset = startOffset + prop.offset;
        switch (prop.type) {
          case 'float':
          case 'float32':
            return view.getFloat32(offset, true);
          case 'double':
          case 'float64':
            return view.getFloat64(offset, true);
          case 'int':
          case 'int32':
            return view.getInt32(offset, true);
          case 'uint':
          case 'uint32':
            return view.getUint32(offset, true);
          case 'short':
          case 'int16':
            return view.getInt16(offset, true);
          case 'ushort':
          case 'uint16':
            return view.getUint16(offset, true);
          case 'char':
          case 'int8':
            return view.getInt8(offset);
          case 'uchar':
          case 'uint8':
            return view.getUint8(offset);
          default:
            return 0;
        }
      };

      const i3 = i * 3;
      const i4 = i * 4;

      positions[i3] = readProp('x');
      positions[i3 + 1] = readProp('y');
      positions[i3 + 2] = readProp('z');

      if (hasFdc) {
        colors[i3] = Math.max(0, Math.min(1, 0.5 + SH_C0 * readProp('f_dc_0')));
        colors[i3 + 1] = Math.max(0, Math.min(1, 0.5 + SH_C0 * readProp('f_dc_1')));
        colors[i3 + 2] = Math.max(0, Math.min(1, 0.5 + SH_C0 * readProp('f_dc_2')));
      } else if (hasRgbUchar) {
        colors[i3] = Math.max(0, Math.min(1, readProp('red') / 255));
        colors[i3 + 1] = Math.max(0, Math.min(1, readProp('green') / 255));
        colors[i3 + 2] = Math.max(0, Math.min(1, readProp('blue') / 255));
      } else {
        colors[i3] = 0.8;
        colors[i3 + 1] = 0.8;
        colors[i3 + 2] = 0.8;
      }

      opacities[i] = hasOpacity ? 1 / (1 + Math.exp(-readProp('opacity'))) : 0.95;

      if (hasScale) {
        scales[i3] = Math.min(maxScale, Math.max(1e-4, Math.exp(readProp('scale_0'))));
        scales[i3 + 1] = Math.min(maxScale, Math.max(1e-4, Math.exp(readProp('scale_1'))));
        scales[i3 + 2] = Math.min(maxScale, Math.max(1e-4, Math.exp(readProp('scale_2'))));
      } else {
        scales[i3] = 0.015;
        scales[i3 + 1] = 0.015;
        scales[i3 + 2] = 0.015;
      }

      if (hasRot) {
        let w = readProp('rot_0');
        let x = readProp('rot_1');
        let y = readProp('rot_2');
        let z = readProp('rot_3');
        const len = Math.hypot(w, x, y, z);
        if (len > 1e-8) {
          w /= len;
          x /= len;
          y /= len;
          z /= len;
        } else {
          w = 1;
          x = 0;
          y = 0;
          z = 0;
        }
        rotations[i4] = x;
        rotations[i4 + 1] = y;
        rotations[i4 + 2] = z;
        rotations[i4 + 3] = w;
      } else {
        rotations[i4] = 0;
        rotations[i4 + 1] = 0;
        rotations[i4 + 2] = 0;
        rotations[i4 + 3] = 1;
      }
    }
  }

  let scene: GaussianSplatScene = {
    name,
    sourceFormat: 'ply',
    count: vertexCount,
    positions,
    scales,
    rotations,
    colors,
    opacities,
    bounds: computeSplatBounds(positions),
  };

  if (options.normalize || options.flipY) {
    scene = normalizeSplatScene(scene, { flipY: options.flipY ?? false });
  }

  return scene;
}

/**
 * Parses the standard antimatter15 `.splat` format (32 bytes per splat).
 */
export function parseDotSplat(
  buffer: ArrayBuffer,
  name = 'splat_scene.splat',
  options: { normalize?: boolean; flipY?: boolean; maxScale?: number } = {},
): GaussianSplatScene {
  const maxScale = options.maxScale ?? 1000.0;
  if (buffer.byteLength % 32 !== 0 || buffer.byteLength === 0) {
    throw new Error(`Invalid .splat file size: ${buffer.byteLength} (must be a multiple of 32).`);
  }

  const count = buffer.byteLength / 32;
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  const positions = new Float32Array(count * 3);
  const scales = new Float32Array(count * 3);
  const rotations = new Float32Array(count * 4);
  const colors = new Float32Array(count * 3);
  const opacities = new Float32Array(count);

  for (let i = 0; i < count; i++) {
    const offset = i * 32;
    const i3 = i * 3;
    const i4 = i * 4;

    positions[i3] = view.getFloat32(offset, true);
    positions[i3 + 1] = view.getFloat32(offset + 4, true);
    positions[i3 + 2] = view.getFloat32(offset + 8, true);

    scales[i3] = Math.min(maxScale, Math.max(1e-4, view.getFloat32(offset + 12, true)));
    scales[i3 + 1] = Math.min(maxScale, Math.max(1e-4, view.getFloat32(offset + 16, true)));
    scales[i3 + 2] = Math.min(maxScale, Math.max(1e-4, view.getFloat32(offset + 20, true)));

    colors[i3] = bytes[offset + 24] / 255;
    colors[i3 + 1] = bytes[offset + 25] / 255;
    colors[i3 + 2] = bytes[offset + 26] / 255;

    opacities[i] = bytes[offset + 27] / 255;

    let w = (bytes[offset + 28] - 128) / 128;
    let x = (bytes[offset + 29] - 128) / 128;
    let y = (bytes[offset + 30] - 128) / 128;
    let z = (bytes[offset + 31] - 128) / 128;

    const len = Math.hypot(w, x, y, z);
    if (len > 1e-8) {
      w /= len;
      x /= len;
      y /= len;
      z /= len;
    } else {
      w = 1;
      x = 0;
      y = 0;
      z = 0;
    }

    rotations[i4] = x;
    rotations[i4 + 1] = y;
    rotations[i4 + 2] = z;
    rotations[i4 + 3] = w;
  }

  let scene: GaussianSplatScene = {
    name,
    sourceFormat: 'splat',
    count,
    positions,
    scales,
    rotations,
    colors,
    opacities,
    bounds: computeSplatBounds(positions),
  };

  if (options.normalize || options.flipY) {
    scene = normalizeSplatScene(scene, { flipY: options.flipY ?? false });
  }

  return scene;
}

/**
 * Automatically dispatches PLY vs SPLAT parsing based on filename extension or buffer magic.
 */
export function parseSplatFile(
  buffer: ArrayBuffer,
  filename: string,
  options: { normalize?: boolean; flipY?: boolean; maxScale?: number } = {},
): GaussianSplatScene {
  const ext = filename.toLowerCase().split('.').pop();
  if (ext === 'ply') {
    return parsePlySplat(buffer, filename, options);
  }
  if (ext === 'splat') {
    return parseDotSplat(buffer, filename, options);
  }

  // Magic bytes check
  const view = new DataView(buffer);
  if (buffer.byteLength >= 3) {
    const magic = view.getUint8(0) === 0x70 && view.getUint8(1) === 0x6c && view.getUint8(2) === 0x79; // "ply"
    if (magic) {
      return parsePlySplat(buffer, filename, options);
    }
  }

  return parseDotSplat(buffer, filename, options);
}