// 照片壓縮：最長邊 1600 像素的 JPEG + 400 像素縮圖，保留原圖比例
import { PHOTO_MAX, THUMB_MAX } from './constants.js';

async function loadBitmap(file) {
  if ('createImageBitmap' in window) {
    try {
      // imageOrientation 讓手機直拍照片的方向正確
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch { /* 部分格式（如舊版 Safari 的 HEIC）改用 <img> */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return img;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function draw(src, max, quality) {
  const w = src.width, h = src.height;
  const scale = Math.min(1, max / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * scale));
  const ch = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement('canvas');
  canvas.width = cw; canvas.height = ch;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, cw, ch);
  ctx.drawImage(src, 0, 0, cw, ch);
  return new Promise((resolve, reject) =>
    canvas.toBlob(b => (b ? resolve(b) : reject(new Error('照片壓縮失敗'))), 'image/jpeg', quality));
}

export async function compressImage(file) {
  const bmp = await loadBitmap(file);
  const photo = await draw(bmp, PHOTO_MAX, 0.85);
  const thumb = await draw(bmp, THUMB_MAX, 0.75);
  if (bmp.close) bmp.close();
  return { photo, thumb };
}

export async function blobToBase64(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < buf.length; i += CH) s += String.fromCharCode.apply(null, buf.subarray(i, i + CH));
  return btoa(s);
}

export async function sha256(blob) {
  const buf = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
