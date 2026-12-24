// Write a 3D Gaussian splat .ply for tests from points in flight world.
//   splatPly(syntheticPoints())                    standard all-float layout
//   splatPly(points, { layout: 'mixed' })          other property types in between, so the row size is not a multiple of 4
//   splatPly(points, { layout: 'rot' })            all-float with the full rotation quaternion rot_0..rot_3
// A point is { p: [x, y, z], rgb: [r, g, b], a?: opacity 0..1, s?: largest axis in scene units,
//              scales?: [a, b, c] the three axes (instead of s), rot?: [w, x, y, z] }.
// The 'float' and 'mixed' layouts carry no full rotation, so a reader must take the axes as the world axes.
const SH_C0 = 0.28209479177387814;
const SIZE = { float: 4, double: 8, uchar: 1, short: 2 };
const LAYOUTS = {
  float: [['float', 'f_dc_0'], ['float', 'f_dc_1'], ['float', 'f_dc_2'], ['float', 'opacity'], ['float', 'rot_0'], ['float', 'scale_0'], ['float', 'scale_1'], ['float', 'scale_2'], ['float', 'x'], ['float', 'y'], ['float', 'z']],
  rot: [['float', 'x'], ['float', 'y'], ['float', 'z'], ['float', 'f_dc_0'], ['float', 'f_dc_1'], ['float', 'f_dc_2'], ['float', 'opacity'], ['float', 'scale_0'], ['float', 'scale_1'], ['float', 'scale_2'], ['float', 'rot_0'], ['float', 'rot_1'], ['float', 'rot_2'], ['float', 'rot_3']],
  mixed: [['uchar', 'tag'], ['double', 'x'], ['float', 'y'], ['float', 'z'], ['short', 'pad'], ['float', 'f_dc_0'], ['float', 'f_dc_1'], ['float', 'f_dc_2'], ['uchar', 'flag'], ['float', 'opacity'], ['float', 'scale_0'], ['float', 'scale_1'], ['float', 'scale_2']],
};

/** @returns {Buffer} the bytes of a .ply file */
export function splatPly(points, { flip = [-1, -1, 1], layout = 'float', format = 'binary_little_endian', omit = [], extraHeader = '' } = {}) {
  const props = LAYOUTS[layout].filter(([, n]) => !omit.includes(n)), stride = props.reduce((s, [t]) => s + SIZE[t], 0);
  const header = ['ply', `format ${format} 1.0`, 'comment made by test/fixtures/ply.mjs', extraHeader, `element vertex ${points.length}`,
    ...props.map(([t, n]) => `property ${t} ${n}`), 'end_header', ''].filter((l, i, a) => l !== '' || i === a.length - 1).join('\n');
  const body = Buffer.alloc(points.length * stride);
  points.forEach((q, i) => {
    const a = Math.min(0.999, Math.max(0.001, q.a ?? 0.98)), s = Math.log(q.s ?? 0.02), sc = q.scales?.map(Math.log) ?? [s, s - 1, s - 2], r = q.rot ?? [1, 0, 0, 0];
    const val = {
      x: q.p[0] * flip[0], y: q.p[1] * flip[1], z: q.p[2] * flip[2],
      f_dc_0: (q.rgb[0] / 255 - 0.5) / SH_C0, f_dc_1: (q.rgb[1] / 255 - 0.5) / SH_C0, f_dc_2: (q.rgb[2] / 255 - 0.5) / SH_C0,
      opacity: Math.log(a / (1 - a)), scale_0: sc[0], scale_1: sc[1], scale_2: sc[2], rot_0: r[0], rot_1: r[1], rot_2: r[2], rot_3: r[3], tag: 7, pad: -3, flag: 1,
    };
    let o = i * stride;
    for (const [t, n] of props) {
      if (t === 'float') body.writeFloatLE(val[n], o); else if (t === 'double') body.writeDoubleLE(val[n], o);
      else if (t === 'uchar') body.writeUInt8(val[n], o); else body.writeInt16LE(val[n], o);
      o += SIZE[t];
    }
  });
  return Buffer.concat([Buffer.from(header, 'latin1'), body]);
}

/** Run a command function with console.log captured; returns { code, out }. */
export async function capture(fn) {
  const lines = [], log = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try { return { code: await fn(), out: lines.join('\n') }; } finally { console.log = log; }
}
