// 繁簡互通搜尋：輸入詞和卡片內容都先轉成同一種寫法（簡→繁）再比對。
// 畫面上顯示的內容不受影響，只用在背景比對。

let convert = null;     // OpenCC 轉換函式，載入完成前用原文比對
let loading = null;

export function loadConverter() {
  if (!loading) {
    loading = import('../lib/opencc.js')
      .then(m => { convert = m.OpenCC.Converter({ from: 'cn', to: 'tw' }); })
      .catch(err => { console.warn('繁簡轉換載入失敗，暫用原文比對', err); });
  }
  return loading;
}

export function normalize(text) {
  let s = String(text || '').toLowerCase();
  // 全形英數轉半形
  s = s.replace(/[！-～]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  if (convert) s = convert(s);
  // 台/臺 等異體字統一
  s = s.replace(/臺/g, '台');
  return s;
}

// 每張卡依欄位權重建立索引：標題 > 關鍵字 > 重點欄位 > 其他
const cache = new Map(); // id -> { stamp, parts }

function fieldsText(fields) {
  return (fields || []).map(f => `${f.name} ${f.value}`).join(' ');
}

function indexCard(card) {
  const stamp = `${card.updated_at}|${convert ? 1 : 0}`;
  const hit = cache.get(card.id);
  if (hit && hit.stamp === stamp) return hit.parts;
  const parts = [
    [normalize(card.title), 8],
    [normalize((card.keywords || []).join(' ')), 4],
    [normalize(fieldsText(card.fields)), 2],
    [normalize([card.summary, card.ocr_text, card.note, card.enrichment, card.category].join(' ')), 1],
  ];
  cache.set(card.id, { stamp, parts });
  return parts;
}

export function searchCards(cards, query, filters = {}) {
  const terms = normalize(query).split(/\s+/).filter(Boolean);
  const out = [];
  for (const c of cards) {
    if (filters.category && c.category !== filters.category) continue;
    if (filters.status && c.status !== filters.status) continue;
    if (filters.mark && !(c.marks || []).includes(filters.mark)) continue;
    if (!terms.length) { out.push({ c, score: 0 }); continue; }
    const parts = indexCard(c);
    let score = 0, all = true;
    for (const t of terms) {
      let best = 0;
      for (const [text, w] of parts) if (w > best && text.includes(t)) best = w;
      if (!best) { all = false; break; }
      score += best;
    }
    if (all) out.push({ c, score });
  }
  out.sort((a, b) => (b.score - a.score) || String(b.c.created_at).localeCompare(String(a.c.created_at)));
  return out.map(x => x.c);
}
