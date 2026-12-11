import * as THREE from 'three';

/**
 * Generates crisp procedural CanvasTextures for dynamic NeDO cloth, curtains, and paper
 * so they integrate with studio-grade material fidelity inside the Gaussian Splat stage.
 */

export function createSilkTexture(baseHex: string, accentHex: string): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;

  const grad = ctx.createLinearGradient(0, 0, size, size);
  grad.addColorStop(0, baseHex);
  grad.addColorStop(0.5, accentHex);
  grad.addColorStop(1, baseHex);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  // Fine diagonal silk twill micro-weave
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.075)';
  ctx.lineWidth = 1;
  for (let i = -size; i < size * 2; i += 4) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i + size, size);
    ctx.stroke();
  }

  // Subtle woven border hem
  ctx.strokeStyle = 'rgba(255, 245, 230, 0.25)';
  ctx.lineWidth = 6;
  ctx.strokeRect(8, 8, size - 16, size - 16);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 4;
  return tex;
}

export function createLinenTexture(): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#ddd2c1';
  ctx.fillRect(0, 0, size, size);

  // Slubbed warp & weft threads
  for (let y = 0; y < size; y += 3) {
    const shade = 200 + ((y * 17) % 24);
    ctx.fillStyle = `rgba(${shade}, ${shade - 12}, ${shade - 28}, 0.35)`;
    ctx.fillRect(0, y, size, 1.5);
  }
  for (let x = 0; x < size; x += 3) {
    const shade = 195 + ((x * 23) % 26);
    ctx.fillStyle = `rgba(${shade}, ${shade - 14}, ${shade - 30}, 0.32)`;
    ctx.fillRect(x, 0, 1.5, size);
  }

  // Terracotta atelier border stripe
  ctx.strokeStyle = 'rgba(168, 78, 52, 0.55)';
  ctx.lineWidth = 5;
  ctx.strokeRect(14, 14, size - 28, size - 28);
  ctx.strokeStyle = 'rgba(168, 78, 52, 0.28)';
  ctx.lineWidth = 2;
  ctx.strokeRect(24, 24, size - 48, size - 48);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 4;
  return tex;
}

export function createCurtainTexture(): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;

  const grad = ctx.createLinearGradient(0, 0, 0, size);
  grad.addColorStop(0, '#ebe3d5');
  grad.addColorStop(0.75, '#e2d7c5');
  grad.addColorStop(1, '#cfc2ad');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  // Vertical jacquard pinstripe + subtle weave
  for (let x = 0; x < size; x += 16) {
    ctx.fillStyle = 'rgba(120, 102, 82, 0.08)';
    ctx.fillRect(x, 0, 2, size);
  }
  for (let y = 0; y < size; y += 4) {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.07)';
    ctx.fillRect(0, y, size, 1);
  }

  // Weighted bottom hem stitch
  ctx.fillStyle = 'rgba(140, 118, 94, 0.25)';
  ctx.fillRect(0, size - 18, size, 3);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = 4;
  return tex;
}

export function createPaperTexture(variant: 'cream' | 'blueprint' | 'terracotta'): THREE.CanvasTexture {
  const w = 256;
  const h = 320;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  if (variant === 'blueprint') {
    ctx.fillStyle = '#1d3e6e';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(186, 224, 255, 0.22)';
    ctx.lineWidth = 1;
    for (let x = 16; x < w; x += 16) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    for (let y = 16; y < h; y += 16) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    // Architectural elevation sketch
    ctx.strokeStyle = 'rgba(225, 242, 255, 0.85)';
    ctx.lineWidth = 2;
    ctx.strokeRect(18, 18, w - 36, h - 36);
    ctx.beginPath();
    ctx.arc(w * 0.5, h * 0.42, 46, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeRect(w * 0.28, h * 0.56, w * 0.44, h * 0.24);
  } else if (variant === 'terracotta') {
    ctx.fillStyle = '#d97252';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(255, 245, 232, 0.45)';
    ctx.lineWidth = 2;
    ctx.strokeRect(14, 14, w - 28, h - 28);
    // Diagonal origami fold guide lines
    ctx.setLineDash([6, 6]);
    ctx.beginPath();
    ctx.moveTo(14, 14);
    ctx.lineTo(w - 14, h - 14);
    ctx.moveTo(w - 14, 14);
    ctx.lineTo(14, h - 14);
    ctx.stroke();
    ctx.setLineDash([]);
  } else {
    ctx.fillStyle = '#f7f3ea';
    ctx.fillRect(0, 0, w, h);
    // Fine stationery rules + archival margin
    ctx.strokeStyle = 'rgba(92, 118, 150, 0.18)';
    ctx.lineWidth = 1;
    for (let y = 44; y < h - 28; y += 18) {
      ctx.beginPath();
      ctx.moveTo(26, y);
      ctx.lineTo(w - 26, y);
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(188, 92, 78, 0.35)';
    ctx.beginPath();
    ctx.moveTo(42, 20);
    ctx.lineTo(42, h - 20);
    ctx.stroke();
    // Title block
    ctx.fillStyle = 'rgba(42, 46, 54, 0.55)';
    ctx.fillRect(54, 24, 96, 5);
    ctx.fillRect(54, 33, 62, 3);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}
