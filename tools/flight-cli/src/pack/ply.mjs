// Streamed reader for a binary little-endian .ply (the standard 3D Gaussian splat export).
// The file is opened read-only and read in fixed batches of whole rows; it is never loaded whole.
//
//   const ply = openPly(file);              // parses the header, throws a readable message on anything unsupported
//   const x = ply.getter('x');              // (row) => number, valid inside the read callback
//   ply.read(rows => { for (let r = 0; r < rows; r++) x(r); });
//   ply.close();
import { openSync, readSync, closeSync, fstatSync } from 'node:fs';

const TYPES = {
  char: [1, 'Int8'], int8: [1, 'Int8'], uchar: [1, 'Uint8'], uint8: [1, 'Uint8'],
  short: [2, 'Int16'], int16: [2, 'Int16'], ushort: [2, 'Uint16'], uint16: [2, 'Uint16'],
  int: [4, 'Int32'], int32: [4, 'Int32'], uint: [4, 'Uint32'], uint32: [4, 'Uint32'],
  float: [4, 'Float32'], float32: [4, 'Float32'], double: [8, 'Float64'], float64: [8, 'Float64'],
};

/**
 * Parse a .ply header from the first bytes of a file.
 * @param {Buffer} buf  at least the whole header
 * @returns {{ format: string, headerBytes: number, elements: { name: string, count: number, stride: number, fixed: boolean,
 *            props: { name: string, type: string, size: number, offset: number }[] }[] } | null}  null when the header is not complete yet
 */
export function parsePlyHeader(buf) {
  const s = buf.toString('latin1');
  if (!s.startsWith('ply')) throw new Error('not a .ply file (it does not start with "ply")');
  const m = /(^|\n)end_header\r?\n/.exec(s);
  if (!m) return null;
  const headerBytes = m.index + m[0].length;
  const out = { format: '', headerBytes, elements: [] };
  let el = null;
  for (const line of s.slice(0, m.index).split(/\r?\n/)) {
    const w = line.trim().split(/\s+/);
    if (w[0] === 'format') out.format = w[1];
    else if (w[0] === 'element') { el = { name: w[1], count: Number(w[2]), stride: 0, fixed: true, props: [] }; out.elements.push(el); }
    else if (w[0] === 'property' && el) {
      if (w[1] === 'list') { el.fixed = false; el.props.push({ name: w[4], type: 'list', size: 0, offset: -1 }); continue; }
      const t = TYPES[w[1]];
      if (!t) throw new Error(`.ply property "${w[2]}" has an unknown type "${w[1]}"`);
      el.props.push({ name: w[2], type: w[1], size: t[0], offset: el.stride });
      el.stride += t[0];
    }
  }
  return out;
}

/** @param {string} file  @param {{ batchBytes?: number }} [o] */
export function openPly(file, { batchBytes = 32 << 20 } = {}) {
  const fd = openSync(file, 'r');
  try {
    let header = null;
    for (let n = 1 << 16; !header && n <= 1 << 22; n <<= 2) {
      const head = Buffer.alloc(n), got = readSync(fd, head, 0, n, 0);
      header = parsePlyHeader(head.subarray(0, got));
      if (got < n) break;
    }
    if (!header) throw new Error('no end_header line found: the .ply header is missing or damaged');
    if (header.format === 'ascii') throw new Error('this .ply is ASCII. Only binary_little_endian is supported; re-export it as a binary .ply');
    if (header.format === 'binary_big_endian') throw new Error('this .ply is big-endian. Only binary_little_endian is supported; re-export it as a little-endian .ply');
    if (header.format !== 'binary_little_endian') throw new Error(`unsupported .ply format "${header.format}" (expected binary_little_endian)`);
    const vi = header.elements.findIndex(e => e.name === 'vertex');
    if (vi < 0) throw new Error('this .ply has no "vertex" element');
    const vertex = header.elements[vi];
    if (!vertex.fixed) throw new Error('the .ply vertex element has a list property; cannot compute a fixed row size');
    let start = header.headerBytes;
    for (const e of header.elements.slice(0, vi)) {
      if (!e.fixed) throw new Error(`the .ply element "${e.name}" before the vertices has a list property; cannot find where the vertices start`);
      start += e.count * e.stride;
    }
    const { count, stride } = vertex, size = fstatSync(fd).size;
    if (!(count > 0) || !(stride > 0)) throw new Error('this .ply has no vertices');
    if (size < start + count * stride) throw new Error(`the .ply is truncated: the header promises ${count} vertices of ${stride} bytes, the file holds ${Math.max(0, Math.floor((size - start) / stride))}`);

    const batchRows = Math.max(1, Math.min(count, Math.floor(batchBytes / stride)));
    const ab = new ArrayBuffer(Math.ceil(batchRows * stride / 8) * 8);
    const buf = Buffer.from(ab), dv = new DataView(ab), f32 = new Float32Array(ab);
    const props = new Map(vertex.props.map(p => [p.name, p]));

    /** A reader for one property: (row within the current batch) => number. */
    const getter = name => {
      const p = props.get(name);
      if (!p) throw new Error(`.ply has no property "${name}"`);
      if (TYPES[p.type][1] === 'Float32' && stride % 4 === 0 && p.offset % 4 === 0) { const s = stride >> 2, o = p.offset >> 2; return r => f32[r * s + o]; }
      const fn = dv['get' + TYPES[p.type][1]].bind(dv), o = p.offset;
      return r => fn(r * stride + o, true);
    };

    /** Calls onRows(rowsInBatch, rowsBefore) once per batch, in file order. */
    const read = onRows => {
      for (let done = 0; done < count;) {
        const rows = Math.min(batchRows, count - done), want = rows * stride;
        let got = 0;
        while (got < want) { const n = readSync(fd, buf, got, want - got, start + done * stride + got); if (n <= 0) throw new Error('unexpected end of the .ply file'); got += n; }
        onRows(rows, done);
        done += rows;
      }
    };
    return { file, header, vertex, count, stride, has: n => props.has(n), type: n => props.get(n)?.type, getter, read, close: () => closeSync(fd) };
  } catch (e) { closeSync(fd); throw e; }
}
