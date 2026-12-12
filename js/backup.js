// 匯出 / 匯入 zip：photos/ 照片、cards.csv（Excel 可開）、cards.json（完整資料，可再匯入）
import { STATUS, MARKS } from './constants.js';
import { sha256 } from './image.js';

let JSZipMod = null;
async function JSZip() {
  if (!JSZipMod) JSZipMod = (await import('../lib/jszip.js')).JSZip;
  return JSZipMod;
}

const EXPORT_FIELDS = ['id', 'created_at', 'updated_at', 'created_by', 'status', 'category', 'title', 'summary',
  'fields', 'ocr_text', 'keywords', 'todo', 'note', 'enrichment', 'enrichment_links', 'enriched_by',
  'enriched_at', 'marks', 'photo_hash', 'recognized_by'];

function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCSV(cards) {
  const head = ['編號', '收藏時間', '收藏者', '狀態', '分類', '標題', '摘要', '重點欄位', '關鍵字', '待補全',
    '我的備註', '補全資訊', '補全者', '標記', '照片文字', '照片檔'];
  const lines = [head.map(csvCell).join(',')];
  for (const c of cards) {
    lines.push([
      c.id, c.created_at, c.created_by, STATUS[c.status] || c.status, c.category, c.title, c.summary,
      (c.fields || []).map(f => `${f.name}：${f.value}`).join('\n'),
      (c.keywords || []).join('、'), (c.todo || []).join('、'), c.note, c.enrichment, c.enriched_by,
      (c.marks || []).map(m => MARKS[m] || m).join('、'), c.ocr_text, `photos/${c.id}.jpg`,
    ].map(csvCell).join(','));
  }
  // 加 BOM，Excel 打開中文才不會亂碼
  return '﻿' + lines.join('\r\n');
}

export async function exportZip(store, cards, onProgress = () => {}) {
  const Z = await JSZip();
  const zip = new Z();
  const photos = zip.folder('photos');
  const out = [];
  let i = 0;
  for (const c of cards) {
    onProgress(++i, cards.length);
    const rec = {};
    for (const k of EXPORT_FIELDS) rec[k] = c[k] ?? null;
    const photo = await store.photoBlob(c).catch(() => null);
    if (photo) {
      photos.file(`${c.id}.jpg`, photo);
      rec.photo = `photos/${c.id}.jpg`;
      if (!rec.photo_hash) rec.photo_hash = await sha256(photo);
    }
    const thumb = await store.thumbBlob(c).catch(() => null);
    if (thumb) { photos.file(`${c.id}_t.jpg`, thumb); rec.thumb = `photos/${c.id}_t.jpg`; }
    out.push(rec);
  }
  zip.file('cards.json', JSON.stringify({ app: 'knowledge-vault', version: 1, exported_at: new Date().toISOString(), cards: out }, null, 2));
  zip.file('cards.csv', toCSV(cards));
  zip.file('README.txt', '知識AI庫匯出檔\n\ncards.csv：用 Excel 打開瀏覽\ncards.json：完整資料，可在 App 的「設定 → 匯入」整包匯回\nphotos/：原圖（編號.jpg）與縮圖（編號_t.jpg）\n');
  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

// 匯入：重複的卡（同編號或同一張照片）自動略過
export async function importZip(store, file, existing, onProgress = () => {}) {
  const Z = await JSZip();
  const zip = await Z.loadAsync(file);
  const jf = zip.file('cards.json');
  if (!jf) throw new Error('這個 zip 裡沒有 cards.json，不是記憶庫的匯出檔');
  const data = JSON.parse(await jf.async('string'));
  const list = Array.isArray(data) ? data : data.cards || [];
  const ids = new Set(existing.map(c => c.id));
  const hashes = new Set(existing.map(c => c.photo_hash).filter(Boolean));
  let added = 0, skipped = 0, i = 0;
  for (const rec of list) {
    onProgress(++i, list.length);
    if (!rec.id || ids.has(rec.id) || (rec.photo_hash && hashes.has(rec.photo_hash))) { skipped++; continue; }
    const pf = rec.photo && zip.file(rec.photo);
    const tf = rec.thumb && zip.file(rec.thumb);
    const photo = pf ? new Blob([await pf.async('arraybuffer')], { type: 'image/jpeg' }) : new Blob([], { type: 'image/jpeg' });
    const thumb = tf ? new Blob([await tf.async('arraybuffer')], { type: 'image/jpeg' }) : photo;
    const card = {};
    for (const k of EXPORT_FIELDS) card[k] = rec[k] ?? null;
    for (const k of ['fields', 'keywords', 'todo', 'marks', 'enrichment_links']) if (!Array.isArray(card[k])) card[k] = [];
    if (!card.status) card.status = 'draft';
    await store.create(card, photo, thumb);
    ids.add(card.id);
    if (card.photo_hash) hashes.add(card.photo_hash);
    added++;
  }
  return { added, skipped };
}
