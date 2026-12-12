// 照片壓縮：最長邊 1600 像素的 JPEG + 400 像素縮圖，保留原圖比例
import { PHOTO_MAX, THUMB_MAX } from './constants.js';

function loadImg(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { resolve(img); setTimeout(() => URL.revokeObjectURL(url), 5000); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('照片格式無法讀取')); };
    img.src = url;
  });
}

// 依序嘗試多種讀圖方式（部分 Android 相簿照片 createImageBitmap / decode() 會失敗）
async function loadBitmap(file) {
  const tries = [];
  if ('createImageBitmap' in window) {
    tries.push(() => createImageBitmap(file, { imageOrientation: 'from-image' }));
    tries.push(() => createImageBitmap(file));
  }
  tries.push(() => loadImg(file));
  let last;
  for (const t of tries) {
    try {
      const b = await t();
      if (b && b.width && b.height) return b;
    } catch (err) { last = err; }
  }
  throw last || new Error('照片格式無法讀取');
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
  try {
    const bmp = await loadBitmap(file);
    const photo = await draw(bmp, PHOTO_MAX, 0.85);
    const thumb = await draw(bmp, THUMB_MAX, 0.75);
    if (bmp.close) bmp.close();
    return { photo, thumb };
  } catch (err) {
    // 壓縮失敗也不能弄丟照片：直接保存原檔
    console.warn('照片壓縮失敗，改存原檔', err);
    const blob = file.slice(0, file.size, file.type || 'image/jpeg');
    return { photo: blob, thumb: blob, raw: true };
  }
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
