// Labelled contact sheets, without a browser.
//   const jpeg = await contactSheet([{ image: <png/jpeg Buffer>, label: 'u=0.25\np[...]' }, ...], { cols: 4, title: '...' });
import sharp from 'sharp';

const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
export const FONT = 'Menlo, DejaVu Sans Mono, monospace';

/**
 * @param {{image: Buffer, label?: string}[]} tiles
 * @param {{cols?: number, tileW?: number, aspect?: number, title?: string, quality?: number}} [o]   aspect = width / height
 * @returns {Promise<Buffer>} JPEG
 */
export async function contactSheet(tiles, { cols, tileW = 480, aspect = 1.6, title = '', quality = 85 } = {}) {
  cols ??= tiles.length <= 4 ? 2 : tiles.length <= 9 ? 3 : 4;
  const tileH = Math.round(tileW / aspect), rows = Math.ceil(tiles.length / cols);
  const capH = 34, gap = 4, titleH = title ? 30 : 0;
  const w = cols * tileW + (cols + 1) * gap, h = titleH + rows * (tileH + capH) + (rows + 1) * gap;
  const layers = [], text = [];
  if (title) text.push(`<text x="8" y="20" font-size="14" fill="#fff">${esc(title)}</text>`);
  for (const [i, t] of tiles.entries()) {
    const x = gap + (i % cols) * (tileW + gap), y = titleH + gap + Math.floor(i / cols) * (tileH + capH + gap);
    layers.push({ input: await sharp(t.image).resize(tileW, tileH, { fit: 'fill' }).toBuffer(), left: x, top: y });
    text.push(`<rect x="${x}" y="${y + tileH}" width="${tileW}" height="${capH}" fill="#222"/>`);
    String(t.label ?? '').split('\n').slice(0, 2).forEach((line, k) =>
      text.push(`<text x="${x + 4}" y="${y + tileH + 14 + k * 15}" font-size="12" fill="#eee">${esc(line)}</text>`));
  }
  layers.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" font-family="${FONT}">${text.join('')}</svg>`), left: 0, top: 0 });
  return sharp({ create: { width: w, height: h, channels: 3, background: '#111' } }).composite(layers).jpeg({ quality }).toBuffer();
}
