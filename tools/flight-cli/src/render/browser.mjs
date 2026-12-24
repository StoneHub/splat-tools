// Chrome side of the render session: open the viewer page on a splat, wait until it is fully loaded, and turn
// poses into pixels. The page (page.html) does the rendering off screen, so the window size does not set the output size.
import sharp from 'sharp';
import { chromium } from 'playwright-core';

export const WINDOW = [960, 600];        // the on-screen preview only; frames are rendered off screen at their own size
const ARGS = ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-unsafe-webgpu', '--force-color-profile=srgb',
  '--hide-scrollbars', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
  '--disable-features=CalculateNativeWinOcclusion'];

/**
 * @param {{origin: string, contentUrl: string, headless?: boolean, flip?: number[]|null, renderer?: string, budget?: number,
 *          timeout?: number, onLog?: (s: string) => void}} o
 * @returns {Promise<{browser, page, info, loadMs: number}>}
 */
export async function openViewer({ origin, contentUrl, headless = false, flip = null, renderer, budget, timeout = 900000, onLog = () => {} }) {
  const t0 = Date.now();
  const launch = { headless, args: ARGS };
  if (process.env.FLIGHT_CHROME) launch.executablePath = process.env.FLIGHT_CHROME; else launch.channel = 'chrome';
  const browser = await chromium.launch(launch);
  try {
    const page = await browser.newPage({ viewport: { width: WINDOW[0], height: WINDOW[1] }, deviceScaleFactor: 1 });
    const errors = [];
    page.on('pageerror', e => { errors.push(e.message); onLog(`page error: ${e.message}`); });
    page.on('console', m => { if (m.type() === 'error' || /^(Renderer|SuperSplat)/.test(m.text())) onLog(`page: ${m.text()}`); });
    const q = new URLSearchParams({ content: contentUrl });
    if (flip) q.set('flip', flip.join(','));
    if (renderer) q.set('renderer', renderer);
    if (budget) q.set('budget', String(budget));
    await page.goto(`${origin}/?${q}`);
    let last = -1;
    for (;;) {
      const s = await page.evaluate(() => ({ status: window.__flight?.status, progress: window.__flight?.progress, error: window.__flight?.error }));
      if (s.status === 'ready') break;
      if (s.status === 'error') throw new Error(`viewer failed: ${s.error}`);
      if (Date.now() - t0 > timeout) throw new Error(`viewer did not load in ${timeout / 1000} s (progress ${s.progress}%)`);
      if (s.progress !== last && s.progress % 10 === 0) { last = s.progress; onLog(`loading ${s.progress}%`); }
      await page.waitForTimeout(250);
    }
    const info = await page.evaluate(() => window.__flight.info);
    return { browser, page, info, loadMs: Date.now() - t0 };
  } catch (e) { await browser.close().catch(() => {}); throw e; }
}

/**
 * Render one pose. Returns raw RGBA plus timings; encode with `encodeImage`.
 * @param {{width?: number, height?: number, ss?: number, settle?: number}} o   settle: extra frames after the splat order is current
 */
export async function shootRaw(page, pose, o = {}) {
  const r = await page.evaluate(([pose, o]) => window.__flight.shoot(pose, o), [pose, o]);
  return { width: r.width, height: r.height, ms: r.ms, waited: r.waited, splats: r.splats, rgba: Buffer.from(r.data, 'base64') };
}

/** Raw RGBA -> PNG (lossless, fast settings) or JPEG. Alpha is dropped: the page renders on an opaque black background. */
export function encodeImage({ rgba, width, height }, type = 'png') {
  const img = sharp(rgba, { raw: { width, height, channels: 4 } }).removeAlpha();
  return type === 'png' ? img.png({ compressionLevel: 3 }).toBuffer() : img.jpeg({ quality: 88 }).toBuffer();
}
