import type { Vec3 } from '@splat-tools/contracts';
import { buildBinaryPly, type SyntheticSplatPoint } from '@splat-tools/io';

/**
 * Builds a deterministic COLMAP-oriented (-Y up) outdoor demo PLY featuring
 * foreground meadow & treeline, a distant Table-Rock-style mountain ridge,
 * and 2 isolated sky floaters so `/sky` is immediately testable before dropping a file.
 */
export function buildFixSkyDemoPly(): Uint8Array {
  const pts: SyntheticSplatPoint[] = [];

  // 1. Meadow ground grid
  for (let gx = -12; gx <= 12; gx += 1) {
    for (let gz = -12; gz <= 12; gz += 1) {
      const x = gx * 0.7;
      const z = gz * 0.7;
      const rolling = Math.sin(x * 0.35) * Math.cos(z * 0.35) * 0.35;
      const y = 1.2 + rolling; // +Y down in COLMAP
      const shade = 0.88 + 0.12 * Math.sin(gx * 1.3 + gz * 0.7);
      pts.push({
        position: [x, y, z],
        rgb: [0.24 * shade, 0.38 * shade, 0.21 * shade],
        opacity: 0.95,
        scale: [-2.2, -2.2, -2.2]
      });
    }
  }

  // 2. Central outcrop / cabin foreground
  for (let ix = -2; ix <= 2; ix += 1) {
    for (let iy = 0; iy < 4; iy += 1) {
      for (let iz = -2; iz <= 2; iz += 1) {
        pts.push({
          position: [ix * 0.55, 0.6 - iy * 0.45, iz * 0.55],
          rgb: iy === 3 ? [0.48, 0.34, 0.26] : [0.56, 0.47, 0.36],
          opacity: 0.96,
          scale: [-2.3, -2.3, -2.3]
        });
      }
    }
  }

  // 3. 360-degree distant treeline / horizon ring
  for (let b = 0; b < 72; b += 1) {
    const azRad = ((b * 5 + 2.5) * Math.PI) / 180;
    const warm = 0.5 + 0.5 * Math.cos(azRad - 0.6);
    for (let row = 0; row < 3; row += 1) {
      const elRad = ((-1 + row * 3.5) * Math.PI) / 180;
      const dist = 12 + row * 0.4;
      const cosEl = Math.cos(elRad);
      pts.push({
        position: [
          dist * cosEl * Math.cos(azRad),
          -dist * Math.sin(elRad),
          dist * cosEl * Math.sin(azRad)
        ],
        rgb: [
          0.54 + 0.2 * warm - row * 0.02,
          0.66 + 0.08 * warm,
          0.78 - 0.12 * warm + row * 0.03
        ],
        opacity: 0.93,
        scale: [-2.0, -2.0, -2.0]
      });
    }
  }

  // 4. Connected distant Table Rock ridge (az 25..70 deg, elev -1..+16 deg)
  for (let col = 0; col < 10; col += 1) {
    const baseAz = 26 + col * 4.5;
    const crest = 15 - Math.abs(col - 4.5) * 1.1;
    for (let el = -1; el <= crest; el += 3.5) {
      for (let sub = 0; sub < 2; sub += 1) {
        const azRad = ((baseAz + sub * 1.4) * Math.PI) / 180;
        const elRad = ((el + sub * 0.7) * Math.PI) / 180;
        const dist = 24 + sub * 0.3;
        const cosEl = Math.cos(elRad);
        pts.push({
          position: [
            dist * cosEl * Math.cos(azRad),
            -dist * Math.sin(elRad),
            dist * cosEl * Math.sin(azRad)
          ],
          rgb: [0.51, 0.63, 0.79],
          opacity: 0.94,
          scale: [-1.9, -1.9, -1.9]
        });
      }
    }
  }

  // 5. Two isolated sky floaters well above the skyline
  const floaters: Array<{ az: number; el: number; dist: number; rgb: [number, number, number]; opacity: number; scale: Vec3 }> = [
    { az: 46, el: 40, dist: 30, rgb: [0.64, 0.76, 0.92], opacity: 0.24, scale: [-0.2, -0.2, -0.2] },
    { az: 220, el: 48, dist: 28, rgb: [0.03, 0.03, 0.05], opacity: 0.25, scale: [-0.1, -0.1, -0.1] }
  ];
  for (const f of floaters) {
    const azRad = (f.az * Math.PI) / 180;
    const elRad = (f.el * Math.PI) / 180;
    pts.push({
      position: [
        f.dist * Math.cos(elRad) * Math.cos(azRad),
        -f.dist * Math.sin(elRad),
        f.dist * Math.cos(elRad) * Math.sin(azRad)
      ],
      rgb: f.rgb,
      opacity: f.opacity,
      scale: f.scale
    });
  }

  return buildBinaryPly(pts, 0);
}
