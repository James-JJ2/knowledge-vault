// 知識AI庫：主程式（畫面、路由、收藏流程）
import { CATEGORIES, STATUS, MARKS, MODELS, CATEGORY_FIELDS, PROVIDERS } from './constants.js';
import { getSettings, saveSettings } from './settings.js';
import { LocalStore } from './store-local.js';
import { CloudStore } from './store-cloud.js';
import { compressImage, sha256 } from './image.js';
import { recognize, recognizeSteps, enrich, testGeminiKey, handoffPrompt, parseHandoff } from './ai.js';
import { loadConverter, searchCards } from './search.js';
import { exportZip, importZip } from './backup.js';

export const APP_VERSION = '1.4.0';

const $ = (sel, root = document) => root.querySelector(sel);
const view = $('#view');

const state = {
  settings: getSettings(),
  store: null,
  cards: [],
  loaded: false,
  loadError: '',
  filters: { q: '', category: '', status: '', mark: '' },
  showLimit: 100,
  busy: new Set(),         // 正在辨識的卡
  queue: [],               // 等待辨識的卡
  pendingFiles: [],        // 收藏畫面已選、尚未存檔的照片
  pendingNote: '',
};

// ---------- 小工具 ----------
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function myName() {
  const u = state.store && state.store.user();
  return state.settings.myName || (u && u.email) || '我';
}

function setTitle(title, back = false) {
  $('#pageTitle').textContent = title;
  $('#backBtn').classList.toggle('hidden', !back);
}

function setTab(tab) {
  document.querySelectorAll('.bottombar a').forEach(a => a.classList.toggle('active', a.dataset.tab === tab));
}

function upsertLocal(card) {
  const i = state.cards.findIndex(c => c.id === card.id);
  if (i >= 0) state.cards[i] = card; else state.cards.unshift(card);
}

function statusTag(c) {
  if (state.busy.has(c.id)) return `<span class="tag st-pending"><span class="spinner"></span> ${esc(busyLabel.get(c.id) || '辨識中')}</span>`;
  if (state.queue.includes(c.id)) return '<span class="tag st-pending">排隊辨識中</span>';
  if (c._outbox) return '<span class="tag st-pending">待上傳</span>';
  return `<span class="tag st-${esc(c.status)}">${esc(STATUS[c.status] || c.status)}</span>`;
}

// ---------- 資料 ----------
function makeStore() {
  const s = state.settings;
  if (s.mode === 'cloud' && s.supabaseUrl && s.supabaseAnonKey) return new CloudStore(s);
  return new LocalStore();
}

async function initStore() {
  // 選了雲端模式但還沒填 Supabase 時，先回到本機模式，避免看不懂的畫面
  const st = state.settings;
  if (st.mode === 'cloud' && !(st.supabaseUrl && st.supabaseAnonKey) && !initStore.keepCloud) {
    state.settings = saveSettings({ mode: 'local' });
  }
  state.store = makeStore();
  state.loaded = false;
  state.loadError = '';
  try {
    await state.store.init();
  } catch (err) {
    console.error(err);
    state.loadError = `連線失敗：${err.message}`;
  }
  const badge = $('#modeBadge');
  badge.textContent = state.store.kind === 'cloud' ? '雲端' : '本機';
  if (state.settings.mode === 'cloud' && state.store.kind !== 'cloud') badge.textContent = '本機（雲端未設定）';
}

async function loadCards() {
  try {
    state.cards = await state.store.list();
    state.cards.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    state.loadError = '';
  } catch (err) {
    console.error(err);
    state.loadError = err.message;
  }
  state.loaded = true;
}

function newCard(note, photo_hash) {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    created_by: myName(),
    status: 'pending',
    category: '其他',
    title: '待辨識照片',
    summary: '',
    fields: [],
    ocr_text: '',
    keywords: [],
    todo: [],
    note: note || '',
    enrichment: '',
    enrichment_links: [],
    enriched_by: null,
    enriched_at: null,
    marks: [],
    photo_hash,
    error: null,
    recognized_by: null,
  };
}

// ---------- AI 辨識佇列（一次處理一張，避免手機同時送太多） ----------
const providerFor = new Map(); // 卡片 id -> 這次辨識要用的 AI
function enqueue(ids, provider) {
  for (const id of ids) {
    if (provider) providerFor.set(id, provider);
    if (!state.queue.includes(id) && !state.busy.has(id)) state.queue.push(id);
  }
  runQueue();
}

let running = false;
async function runQueue() {
  if (running) return;
  running = true;
  try {
    while (state.queue.length) {
      const id = state.queue.shift();
      await recognizeCard(id);
    }
  } finally {
    running = false;
  }
}

const busyLabel = new Map();   // 卡片 id -> 目前使用的 AI
const retries = new Map();     // 卡片 id -> 自動重試次數
function canRecognize() {
  return recognizeSteps(state.settings, state.store && state.store.sb).length > 0;
}

async function recognizeCard(id) {
  const card = state.cards.find(c => c.id === id) || await state.store.get(id);
  if (!card) return;
  state.busy.add(id);
  refresh(id);
  try {
    const photo = await state.store.photoBlob(card);
    if (!photo || !photo.size) throw new Error('找不到原圖');
    const provider = providerFor.get(id) || 'gemini';
    providerFor.delete(id);
    const r = await recognize(photo, card.note, state.settings, state.store.sb, provider, label => {
      busyLabel.set(id, `辨識中（${label}）`);
      refresh(id);
    });
    retries.delete(id);
    const patch = { ...r, error: null };
    if (card.status === 'pending') patch.status = 'draft';
    upsertLocal(await state.store.update(id, patch));
  } catch (err) {
    console.warn('辨識失敗', err);
    const patch = { error: err.message };
    if (card.status === 'pending') patch.status = 'pending';
    try { upsertLocal(await state.store.update(id, patch)); } catch { /* ignore */ }
    // 網路或額度這類暫時性問題：自動再試（1 分鐘後、5 分鐘後），照片一直都在
    const n = (retries.get(id) || 0) + 1;
    if ((err.kind === 'temp' || err.kind === 'quota') && n <= 2) {
      retries.set(id, n);
      setTimeout(() => enqueue([id]), n === 1 ? 60e3 : 300e3);
      toast(`辨識失敗，${n === 1 ? '1' : '5'} 分鐘後自動再試`, 4000);
    } else if (err.kind !== 'nokey') {
      toast(`辨識失敗：${err.message}`, 5000);
    }
  } finally {
    state.busy.delete(id);
    busyLabel.delete(id);
    refresh(id);
  }
}

// 辨識結束時更新目前畫面
function refresh(id) {
  const r = currentRoute();
  if (r.name === 'home') renderList();
  else if (r.name === 'card' && r.id === id && !detailDirty) renderDetail(id);
}

// ---------- 路由 ----------
function currentRoute() {
  const h = location.hash.replace(/^#/, '') || '/';
  const [path] = h.split('?');
  const m = path.match(/^\/card\/([\w-]+)/);
  if (m) return { name: 'card', id: m[1] };
  if (path.startsWith('/add')) return { name: 'add' };
  if (path.startsWith('/settings')) return { name: 'settings' };
  return { name: 'home' };
}

let detailDirty = false;
function route() {
  const r = currentRoute();
  detailDirty = false;
  window.scrollTo(0, 0);
  if (r.name === 'add') renderAdd();
  else if (r.name === 'settings') renderSettings();
  else if (r.name === 'card') renderDetail(r.id);
  else renderHome();
}

// ---------- 畫面一：記憶庫（首頁） ----------
function chipRow(items, key) {
  return items.map(([val, label]) =>
    `<button class="chip${key === 'category' ? '' : ' small'}${state.filters[key] === val ? ' on' : ''}" data-f="${key}" data-v="${esc(val)}">${esc(label)}</button>`).join('');
}

function renderHome() {
  setTitle('知識AI庫');
  setTab('home');
  const needLogin = state.store.kind === 'cloud' && !state.store.user().ready;
  view.innerHTML = `
    <div class="search">
      <input type="search" id="q" placeholder="搜尋任何詞，例如：牛膝 台北" value="${esc(state.filters.q)}" autocomplete="off" enterkeyhint="search">
      <div class="chips">${chipRow([['', '全部'], ...CATEGORIES.map(c => [c, c])], 'category')}</div>
      <div class="chips">${chipRow(Object.entries(STATUS), 'status')}${chipRow(Object.entries(MARKS), 'mark')}</div>
    </div>
    ${needLogin ? '<div class="banner"><span class="grow">雲端模式還沒登入。</span><a class="btn primary" href="#/settings">去登入</a></div>' : ''}
    ${state.loadError ? `<div class="banner err"><span class="grow">${esc(state.loadError)}</span></div>` : ''}
    <div id="pendingBanner"></div>
    <div class="count" id="count"></div>
    <div class="list" id="list"></div>
    <div id="more"></div>`;
  const q = $('#q');
  q.addEventListener('input', () => { state.filters.q = q.value; state.showLimit = 100; renderList(); });
  view.querySelectorAll('.chip[data-f]').forEach(b => b.addEventListener('click', () => {
    const k = b.dataset.f, v = b.dataset.v;
    state.filters[k] = state.filters[k] === v ? '' : v;
    if (k === 'category' && v === '') state.filters.category = '';
    state.showLimit = 100;
    renderHome();
  }));
  renderList();
}

async function renderList() {
  const list = $('#list');
  if (!list) return;
  renderBatch();

  if (!state.loaded) { list.innerHTML = '<div class="empty"><span class="spinner"></span> 載入中…</div>'; return; }
  const found = searchCards(state.cards, state.filters.q, state.filters);
  const anyFilter = state.filters.q || state.filters.category || state.filters.status || state.filters.mark;
  $('#count').textContent = anyFilter ? `找到 ${found.length} 張` : `共 ${state.cards.length} 張`;
  if (!found.length) {
    list.innerHTML = state.cards.length
      ? '<div class="empty">找不到符合的卡片。<br>換個詞試試，或清除篩選。</div>'
      : '<div class="empty">記憶庫還是空的。<br>按下方 <b>＋ 收藏</b>，拍一張照片試試看。</div>';
    $('#more').innerHTML = '';
    return;
  }
  const shown = found.slice(0, state.showLimit);
  list.innerHTML = shown.map(c => `
    <a class="item" href="#/card/${c.id}">
      <img data-thumb="${c.id}" alt="" loading="lazy">
      <div class="body">
        <div class="t">${esc(c.title)}</div>
        <div class="s">${esc(c.summary || c.note || (c.error ? `辨識失敗：${c.error}` : ''))}</div>
        <div class="meta"><span class="tag">${esc(c.category)}</span>${statusTag(c)}${(c.marks || []).map(m => `<span class="tag mark">${esc(MARKS[m] || m)}</span>`).join('')}</div>
      </div>
    </a>`).join('');
  $('#more').innerHTML = found.length > shown.length
    ? `<button class="btn block" id="moreBtn">再顯示 ${Math.min(100, found.length - shown.length)} 張</button>` : '';
  const mb = $('#moreBtn');
  if (mb) mb.onclick = () => { state.showLimit += 100; renderList(); };
  if (state.store.prefetch) await state.store.prefetch(shown).catch(() => {});
  for (const c of shown) {
    const img = list.querySelector(`img[data-thumb="${c.id}"]`);
    if (img) state.store.url(c, 'thumb').then(u => { if (u) img.src = u; }).catch(() => {});
  }
}

// ---------- 批次處理（電腦上一次處理全部） ----------
const batch = { running: false, stop: false, done: 0, total: 0, label: '' };

function renderBatch() {
  const box = $('#pendingBanner');
  if (!box) return;
  const pend = state.cards.filter(c => c.status === 'pending' && !state.busy.has(c.id) && !state.queue.includes(c.id));
  const drafts = state.cards.filter(c => c.status === 'draft');
  const working = state.busy.size + state.queue.length;
  const parts = [];
  if (working) parts.push(`<div class="banner"><span class="spinner"></span><span class="grow">AI 辨識中，還有 ${working} 張</span></div>`);
  if (batch.running) {
    parts.push(`<div class="banner"><span class="spinner"></span><span class="grow">${esc(batch.label)} ${batch.done}/${batch.total}</span><button class="btn" id="batchStop">停止</button></div>`);
  }
  if ((pend.length || drafts.length) && !batch.running) {
    const lastErr = pend.find(c => c.error);
    parts.push(`<div class="banner batchbar"><div class="grow">
        ${pend.length ? `<b>${pend.length} 張待辨識</b>${lastErr ? `<div class="hint err">上次：${esc(lastErr.error)}</div>` : ''}` : ''}
        ${drafts.length ? `<div>${drafts.length} 張可以 AI 上網補全</div>` : ''}
        <select id="batchProvider" style="margin-top:6px">${PROVIDERS.map(p => `<option value="${p.id}"${p.id === (state.settings.provider || 'gemini') ? ' selected' : ''}>${p.label}</option>`).join('')}</select>
        <div class="row" style="margin-top:6px">
          ${pend.length ? `<button class="btn primary" id="batchRecog">🔄 全部重新辨識</button>` : ''}
          ${drafts.length ? `<button class="btn" id="batchEnrich">✨ 全部上網補全</button>` : ''}
        </div></div></div>`);
  }
  box.innerHTML = parts.join('');
  const bp = $('#batchProvider');
  if (bp) bp.onchange = () => { state.settings = saveSettings({ provider: bp.value }); };
  const br = $('#batchRecog');
  if (br) br.onclick = () => {
    const p = bp.value;
    if (p === 'claude' && !state.settings.claudeKey) { toast('請先到「設定」填入 Claude API Key'); return; }
    if (p === 'gemini' && !canRecognize()) { toast('請先到「設定」填入 Gemini API Key（免費）'); return; }
    pend.forEach(c => retries.delete(c.id));
    enqueue(pend.map(c => c.id), p);
    renderList();
  };
  const be = $('#batchEnrich');
  if (be) be.onclick = () => runBatchEnrich(drafts.map(c => c.id), bp.value);
  const bs = $('#batchStop');
  if (bs) bs.onclick = () => { batch.stop = true; bs.disabled = true; };
}

async function runBatchEnrich(ids, provider) {
  if (provider === 'claude' && !state.settings.claudeKey) { toast('請先到「設定」填入 Claude API Key'); return; }
  if (provider === 'gemini' && !state.settings.geminiKey) { toast('AI 補全需要在「設定」填入 Gemini API Key（免費）'); return; }
  Object.assign(batch, { running: true, stop: false, done: 0, total: ids.length, label: 'AI 上網補全中' });
  renderBatch();
  let ok = 0, fail = 0;
  for (const id of ids) {
    if (batch.stop) break;
    const c = state.cards.find(x => x.id === id);
    if (c) {
      try {
        upsertLocal(await state.store.update(id, await enrichPatch(c, provider)));
        ok++;
      } catch (err) {
        console.warn(err);
        fail++;
        if (/額度|Key/.test(err.message)) { toast(err.message, 5000); break; }
      }
    }
    batch.done++;
    renderList();
  }
  batch.running = false;
  toast(`補全完成：成功 ${ok} 張${fail ? `，失敗 ${fail} 張` : ''}`, 4000);
  renderList();
}

async function enrichPatch(c, provider) {
  const r = await enrich(c, state.settings, provider);
  const now = new Date().toISOString();
  const stamp = `【${r.by}・${fmtTime(now)}】`;
  return {
    enrichment: c.enrichment && c.enrichment.trim() ? `${c.enrichment.trim()}\n\n${stamp}\n${r.text}` : `${stamp}\n${r.text}`,
    enrichment_links: [...(c.enrichment_links || []), ...r.links],
    enriched_by: r.by,
    enriched_at: now,
    status: r.found ? 'enriched' : 'needs_check',
  };
}

// 有 Key 時，把之前沒辨識成功的照片自動排進來（開 App、恢復網路、存好 Key 時）
function autoRecognizePending() {
  if (!navigator.onLine || !canRecognize()) return 0;
  const ids = state.cards.filter(c => c.status === 'pending' && !state.busy.has(c.id) && !state.queue.includes(c.id) && !retries.has(c.id)).map(c => c.id);
  if (ids.length) enqueue(ids);
  return ids.length;
}

// ---------- 畫面二：收藏（＋） ----------
function speechSupported() {
  return 'SpeechRecognition' in window || 'webkitSpeechRecognition' in window;
}

function attachMic(btn, textarea) {
  if (!speechSupported()) { btn.classList.add('hidden'); return; }
  let rec = null;
  btn.addEventListener('click', () => {
    if (rec) { rec.stop(); return; }
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    rec = new SR();
    rec.lang = 'zh-TW';
    rec.interimResults = false;
    rec.continuous = false;
    rec.onresult = e => {
      const text = [...e.results].map(r => r[0].transcript).join('');
      textarea.value = (textarea.value ? textarea.value + ' ' : '') + text;
      textarea.dispatchEvent(new Event('input'));
    };
    rec.onerror = e => toast(e.error === 'not-allowed' ? '請允許使用麥克風' : '語音辨識失敗，可改用鍵盤的麥克風聽寫');
    rec.onend = () => { btn.classList.remove('rec'); rec = null; };
    btn.classList.add('rec');
    rec.start();
  });
}

function addFiles(files) {
  const imgs = [...files].filter(f => f.type.startsWith('image/') || /\.(jpe?g|png|heic|heif|webp|gif)$/i.test(f.name || ''));
  if (!imgs.length) { toast('只能收藏圖片'); return; }
  state.pendingFiles.push(...imgs);
  if (currentRoute().name === 'add') renderPreviews();
  else location.hash = '#/add';
}

function renderAdd() {
  setTitle('收藏');
  setTab('add');
  view.innerHTML = `
    <div class="bigbtns">
      <button class="bigbtn" id="camBtn"><span class="ico">📷</span>拍照</button>
      <button class="bigbtn alt" id="pickBtn"><span class="ico">🖼️</span>選照片（可多選）</button>
    </div>
    <input type="file" id="camIn" accept="image/*" capture="environment" hidden>
    <input type="file" id="pickIn" accept="image/*" multiple hidden>
    <div class="drop" id="drop">電腦：把圖片拖到這裡，或按 Ctrl+V 貼上截圖</div>
    <div class="previews" id="previews"></div>
    <label class="f" for="note">備註：為什麼收藏？（可按麥克風用說的）</label>
    <div class="notebox">
      <textarea id="note" placeholder="例如：想跟老婆去吃">${esc(state.pendingNote)}</textarea>
      <button class="mic" id="mic" aria-label="語音輸入">🎤</button>
    </div>
    <button class="btn primary block" id="saveBtn" disabled>存檔並辨識</button>
    <p class="hint" id="addHint"></p>`;
  const camIn = $('#camIn'), pickIn = $('#pickIn');
  $('#camBtn').onclick = () => camIn.click();
  $('#pickBtn').onclick = () => pickIn.click();
  camIn.onchange = () => { addFiles(camIn.files); camIn.value = ''; };
  pickIn.onchange = () => { addFiles(pickIn.files); pickIn.value = ''; };
  const note = $('#note');
  note.addEventListener('input', () => { state.pendingNote = note.value; });
  attachMic($('#mic'), note);
  const drop = $('#drop');
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); addFiles(e.dataTransfer.files); });
  $('#saveBtn').onclick = saveNew;
  const s = state.settings;
  $('#addHint').textContent = state.store.kind === 'cloud'
    ? (state.store.user().ready ? '' : '雲端模式請先到「設定」登入。')
    : (s.geminiKey ? '' : '提醒：這台裝置還沒填 Gemini API Key（每台手機、電腦都要各填一次），照片會先存下，標成「待辨識」。到「設定」貼上後，回首頁按「一鍵重新辨識」。');
  renderPreviews();
}

const previewUrls = new Map();
function renderPreviews() {
  const box = $('#previews');
  if (!box) return;
  box.innerHTML = state.pendingFiles.map((f, i) => {
    if (!previewUrls.has(f)) previewUrls.set(f, URL.createObjectURL(f));
    return `<div class="pv"><img src="${previewUrls.get(f)}" alt=""><button class="x" data-i="${i}" aria-label="移除">×</button></div>`;
  }).join('');
  box.querySelectorAll('.x').forEach(b => b.onclick = () => {
    const f = state.pendingFiles.splice(+b.dataset.i, 1)[0];
    URL.revokeObjectURL(previewUrls.get(f)); previewUrls.delete(f);
    renderPreviews();
  });
  const btn = $('#saveBtn');
  btn.disabled = !state.pendingFiles.length;
  btn.textContent = state.pendingFiles.length > 1 ? `存檔並辨識（${state.pendingFiles.length} 張）` : '存檔並辨識';
}

async function saveNew() {
  const btn = $('#saveBtn');
  if (state.store.kind === 'cloud' && !state.store.user().ready) { toast('請先到「設定」登入'); return; }
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> 存檔中…';
  const files = state.pendingFiles.slice();
  const note = state.pendingNote.trim();
  const ids = [];
  try {
    for (const f of files) {
      const { photo, thumb } = await compressImage(f);
      const card = newCard(note, await sha256(photo));
      const saved = await state.store.create(card, photo, thumb);
      upsertLocal(saved);
      ids.push(saved.id);
    }
  } catch (err) {
    console.error(err);
    toast(`存檔失敗：${err.message}`, 5000);
    btn.disabled = false;
    btn.textContent = '存檔並辨識';
    return;
  }
  for (const f of files) { URL.revokeObjectURL(previewUrls.get(f)); previewUrls.delete(f); }
  state.pendingFiles = [];
  state.pendingNote = '';
  const canAI = canRecognize();
  toast(canAI ? `已收藏 ${ids.length} 張，AI 辨識中…` : `已收藏 ${ids.length} 張（待辨識）`);
  if (canAI) enqueue(ids);
  location.hash = ids.length === 1 ? `#/card/${ids[0]}` : '#/';
}

// ---------- 畫面三：卡片詳情 ----------
function fieldRow(f, i) {
  return `<div class="kv" data-i="${i}">
      <input type="text" class="fn" value="${esc(f.name)}" placeholder="欄位" list="fieldNames">
      <input type="text" class="fv" value="${esc(f.value)}" placeholder="內容">
      <button class="fdel" aria-label="刪除欄位">×</button>
    </div>`;
}

async function renderDetail(id) {
  setTitle('卡片詳情', true);
  setTab('');
  let c = state.cards.find(x => x.id === id);
  if (!c) { try { c = await state.store.get(id); } catch { /* ignore */ } }
  if (!c) { view.innerHTML = '<div class="empty">找不到這張卡片。<br><a href="#/">回記憶庫</a></div>'; return; }
  const busy = state.busy.has(id) || state.queue.includes(id);
  const suggest = [...new Set([...(CATEGORY_FIELDS[c.category] || []), ...Object.values(CATEGORY_FIELDS).flat()])];
  const mapQ = (c.fields || []).find(f => /地址|地點|店名|景點/.test(f.name));
  view.innerHTML = `
    <div class="hero" id="hero"><img id="heroImg" alt="原圖"></div>
    ${busy ? '<div class="banner"><span class="spinner"></span><span class="grow">AI 辨識中…</span></div>' : ''}
    ${c.error && c.status === 'pending' && !busy ? `<div class="banner err"><span class="grow">辨識失敗：${esc(c.error)}</span></div>` : ''}
    <div class="sec">
      <h3>標題 <span class="src">${c.recognized_by ? `AI（${esc(c.recognized_by)}）` : 'AI'}，可改</span></h3>
      <input type="text" class="title-in" id="title" value="${esc(c.title)}">
      <div class="row" style="margin-top:8px">
        <select id="category" style="flex:1">${CATEGORIES.map(k => `<option${k === c.category ? ' selected' : ''}>${k}</option>`).join('')}</select>
        <select id="status" style="flex:1">${Object.entries(STATUS).map(([k, v]) => `<option value="${k}"${k === c.status ? ' selected' : ''}>${v}</option>`).join('')}</select>
      </div>
    </div>
    <div class="marks">${Object.entries(MARKS).map(([k, v]) => `<button class="chip${(c.marks || []).includes(k) ? ' on' : ''}" data-mark="${k}">${v}</button>`).join('')}</div>
    <div class="sec">
      <h3>摘要 <span class="src">AI</span></h3>
      <textarea id="summary">${esc(c.summary)}</textarea>
    </div>
    <div class="sec">
      <h3>重點欄位 <span class="src">AI</span></h3>
      <div id="fields">${(c.fields || []).map(fieldRow).join('')}</div>
      <datalist id="fieldNames">${suggest.map(s => `<option value="${esc(s)}">`).join('')}</datalist>
      <button class="btn" id="addField">＋ 新增欄位</button>
    </div>
    <div class="sec">
      <h3>待補全 <span class="src">AI</span></h3>
      <input type="text" id="todo" value="${esc((c.todo || []).join('、'))}" placeholder="例如：店名、地址">
    </div>
    <div class="sec">
      <h3>我的備註 <span class="src">${esc(c.created_by || '使用者')}</span></h3>
      <div class="notebox"><textarea id="note">${esc(c.note)}</textarea><button class="mic" id="mic" aria-label="語音輸入">🎤</button></div>
    </div>
    <div class="sec">
      <h3>補全資訊 <span class="src">${c.enriched_by ? `${esc(c.enriched_by)}・${fmtTime(c.enriched_at)}` : 'PC 補全'}</span></h3>
      <textarea id="enrichment" placeholder="上網查到的店名、地址、營業時間、連結…">${esc(c.enrichment)}</textarea>
      ${(c.enrichment_links || []).length ? `<div class="sources"><div class="hint">來源：</div>${c.enrichment_links.map(l => {
        const o = typeof l === 'string' ? { uri: l, title: l } : l;
        return `<a href="${esc(o.uri)}" target="_blank" rel="noopener">${esc(o.title)}</a>${o.source ? ` <span class="srcname" translate="no">${esc(o.source)}</span>` : ''}`;
      }).join('<br>')}</div>` : ''}
    </div>
    <div class="sec">
      <h3>關鍵字 <span class="src">AI，可改</span></h3>
      <input type="text" id="keywords" value="${esc((c.keywords || []).join('、'))}">
    </div>
    <details class="sec">
      <summary style="cursor:pointer;color:var(--muted);font-size:14px">照片文字</summary>
      <pre class="pre">${esc(c.ocr_text || '（沒有）')}</pre>
    </details>
    <div class="savebar"><button class="btn primary block hidden" id="saveDetail" style="margin:0">儲存修改</button></div>
    <div class="sec aibox">
      <h3>用 AI 處理這張卡</h3>
      ${busy ? '<p class="hint"><span class="spinner"></span> AI 辨識中…</p>'
        : c.status === 'pending' ? `<p class="hint err">還沒辨識成功${c.error ? `：${esc(c.error)}` : '（收藏時這台裝置還沒填 Gemini Key）'}。按「重新辨識照片」再試一次。</p>` : ''}
      <select id="provider">${PROVIDERS.map(p => `<option value="${p.id}"${p.id === (state.settings.provider || 'gemini') ? ' selected' : ''}>${p.label}</option>`).join('')}</select>
      <div class="actions" style="margin-top:8px">
        <button class="btn" id="reBtn"${busy ? ' disabled' : ''}>🔄 重新辨識照片</button>
        <button class="btn primary" id="enrichBtn">✨ AI 上網補全</button>
      </div>
      <p class="hint">補全會查店名、地址、營業時間等，結果寫進「補全資訊」，不會覆蓋原本的辨識和備註。</p>
    </div>
    <details class="sec" id="handoffBox"${c.status === 'pending' && !busy ? ' open' : ''}>
      <summary class="sum">辨識不出來？交給你的 Claude App（用付費方案，不用 API）</summary>
      <ol class="steps">
        <li>按「📤 交給 Claude App」：會複製好指令，並把照片分享出去，在分享選單選 <b>Claude</b></li>
        <li>在 Claude 裡貼上指令（長按輸入框 → 貼上），送出</li>
        <li>複製 Claude 的整段回覆，貼到下面，按「套用」</li>
      </ol>
      <button class="btn primary" id="handoffBtn" style="width:100%">📤 交給 Claude App</button>
      <textarea id="handoffIn" placeholder="把 Claude 的回覆整段貼在這裡" style="margin-top:10px"></textarea>
      <button class="btn" id="handoffApply" style="width:100%;margin-top:8px">套用 Claude 的結果</button>
    </details>
    <div class="actions">
      <a class="btn" target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(mapQ ? mapQ.value : c.title)}">🗺️ 在地圖開啟</a>
      <a class="btn" target="_blank" rel="noopener" href="https://www.google.com/search?q=${encodeURIComponent(c.title)}">🔍 上網查</a>
      <button class="btn danger" id="delBtn">🗑️ 刪除</button>
    </div>
    <div class="metaline">收藏者：${esc(c.created_by || '')}　收藏時間：${fmtTime(c.created_at)}${c._outbox ? '<br>還沒上傳到雲端，有網路後會自動上傳' : ''}</div>`;

  state.store.url(c, 'photo').then(u => { if (u) $('#heroImg').src = u; }).catch(() => {});
  $('#hero').onclick = () => { const lb = $('#lightbox'); lb.querySelector('img').src = $('#heroImg').src; lb.classList.remove('hidden', 'zoom'); };

  const saveBtn = $('#saveDetail');
  const dirty = () => { detailDirty = true; saveBtn.classList.remove('hidden'); };
  view.querySelectorAll('input, textarea, select').forEach(el => el.addEventListener('input', dirty));
  attachMic($('#mic'), $('#note'));
  const bindFieldRows = () => view.querySelectorAll('.fdel').forEach(b => b.onclick = () => { b.closest('.kv').remove(); dirty(); });
  bindFieldRows();
  $('#addField').onclick = () => {
    const box = $('#fields');
    box.insertAdjacentHTML('beforeend', fieldRow({ name: '', value: '' }, box.children.length));
    box.lastElementChild.querySelectorAll('input').forEach(el => el.addEventListener('input', dirty));
    bindFieldRows();
    box.lastElementChild.querySelector('.fn').focus();
  };

  saveBtn.onclick = async () => {
    const split = s => s.split(/[、,，;；\n]+/).map(x => x.trim()).filter(Boolean);
    const patch = {
      title: $('#title').value.trim() || '未命名',
      category: $('#category').value,
      status: $('#status').value,
      summary: $('#summary').value,
      fields: [...view.querySelectorAll('#fields .kv')].map(r => ({ name: r.querySelector('.fn').value.trim(), value: r.querySelector('.fv').value.trim() })).filter(f => f.name || f.value),
      todo: split($('#todo').value),
      note: $('#note').value,
      keywords: split($('#keywords').value),
    };
    const enr = $('#enrichment').value;
    if (enr !== (c.enrichment || '')) {
      patch.enrichment = enr;
      patch.enriched_by = myName();
      patch.enriched_at = new Date().toISOString();
      if (enr.trim() && (c.status === 'draft' || c.status === 'pending') && patch.status === c.status) patch.status = 'enriched';
    }
    saveBtn.disabled = true;
    try {
      upsertLocal(await state.store.update(c.id, patch));
      detailDirty = false;
      toast('已儲存');
      renderDetail(c.id);
    } catch (err) {
      toast(err.message, 4000);
      saveBtn.disabled = false;
    }
  };

  view.querySelectorAll('[data-mark]').forEach(b => b.onclick = async () => {
    const k = b.dataset.mark;
    const marks = new Set(c.marks || []);
    marks.has(k) ? marks.delete(k) : marks.add(k);
    b.classList.toggle('on');
    try {
      const saved = await state.store.update(c.id, { marks: [...marks] });
      upsertLocal(saved);
      c = saved;
    } catch (err) { toast(err.message); b.classList.toggle('on'); }
  });

  const providerSel = $('#provider');
  providerSel.addEventListener('change', () => { state.settings = saveSettings({ provider: providerSel.value }); });
  // 這個選單不算「卡片內容被修改」
  providerSel.removeEventListener('input', dirty);
  const needKey = p => {
    if (p === 'claude' && !state.settings.claudeKey) { toast('請先到「設定」填入 Claude API Key（選用，付費）'); return true; }
    if (p === 'gemini' && state.store.kind === 'local' && !state.settings.geminiKey) { toast('請先到「設定」填入 Gemini API Key（免費）'); return true; }
    return false;
  };
  $('#reBtn').onclick = () => {
    const p = providerSel.value;
    if (needKey(p)) return;
    enqueue([c.id], p);
    renderDetail(c.id);
  };
  // 先把原圖讀好，按分享時才不會因為等待而失效
  let photoFile = null;
  state.store.photoBlob(c).then(b => {
    if (b) photoFile = new File([b], `photo-${c.id.slice(0, 8)}.jpg`, { type: b.type || 'image/jpeg' });
  }).catch(() => {});
  const hIn = $('#handoffIn');
  hIn.removeEventListener('input', dirty);
  $('#handoffBtn').onclick = async () => {
    const prompt = handoffPrompt(c);
    let copied = false;
    try { await navigator.clipboard.writeText(prompt); copied = true; } catch { /* 改用下面的方式 */ }
    if (!copied) { hIn.value = prompt; hIn.select(); try { copied = document.execCommand('copy'); } catch { /* ignore */ } if (copied) hIn.value = ''; }
    const noCopy = '指令沒辦法自動複製，已放在下面的框框，請長按全選後複製';
    if (photoFile && navigator.canShare && navigator.canShare({ files: [photoFile] })) {
      try {
        await navigator.share({ files: [photoFile], title: '交給 Claude 辨識' });
        toast(copied ? '指令已複製，到 Claude 貼上後送出' : noCopy, 6000);
        return;
      } catch (err) { if (err && err.name === 'AbortError') return; }
    }
    // 電腦：下載照片，再到 claude.ai 上傳
    if (photoFile) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(photoFile); a.download = photoFile.name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60e3);
    }
    window.open('https://claude.ai/new', '_blank', 'noopener');
    toast(copied ? '指令已複製、照片已下載。到 Claude 上傳照片並貼上指令' : noCopy, 6000);
  };
  $('#handoffApply').onclick = async () => {
    try {
      const r = parseHandoff(hIn.value);
      const patch = { ...r, error: null };
      if (c.status === 'pending') patch.status = 'draft';
      upsertLocal(await state.store.update(c.id, patch));
      toast('已套用 Claude 的結果');
      detailDirty = false;
      renderDetail(c.id);
    } catch (err) { toast(err.message, 5000); }
  };

  $('#enrichBtn').onclick = async () => {
    const p = providerSel.value;
    if (p === 'gemini' && !state.settings.geminiKey) { toast('AI 補全需要在「設定」填入 Gemini API Key（免費）'); return; }
    if (needKey(p)) return;
    if (detailDirty) { toast('請先儲存修改'); return; }
    const btn = $('#enrichBtn');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> 上網查詢中…';
    try {
      const patch = await enrichPatch(c, p);
      const saved = await state.store.update(c.id, patch);
      upsertLocal(saved);
      toast(patch.status === 'enriched' ? '已補全' : '部分資訊查不到，標為「需確認」');
      renderDetail(c.id);
    } catch (err) {
      toast(err.message, 5000);
      btn.disabled = false;
      btn.textContent = '✨ AI 上網補全';
    }
  };

  $('#delBtn').onclick = async () => {
    if (!confirm('確定刪除這張卡？照片也會一起刪除，無法復原。')) return;
    try {
      await state.store.remove(c.id);
      state.cards = state.cards.filter(x => x.id !== c.id);
      toast('已刪除');
      location.hash = '#/';
    } catch (err) { toast(err.message, 4000); }
  };
}

// ---------- 畫面四：設定 ----------
function renderSettings() {
  setTitle('設定');
  setTab('settings');
  const s = state.settings;
  const cloud = s.mode === 'cloud';
  const user = state.store.user();
  view.innerHTML = `
    ${!s.geminiKey && state.store.kind !== 'cloud' ? '<div class="banner"><span class="grow">第一步：到 <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">aistudio.google.com/apikey</a> 拿免費金鑰，貼到下面，按「儲存並測試」。</span></div>' : ''}

    <div class="sec">
      <h3>① 填入 Gemini API Key（免費，只存在這台裝置）</h3>
      ${state.store.kind === 'cloud' ? '<p class="hint" style="margin:0 0 6px">雲端模式也是用這把 Key 辨識和補全，每台裝置各填一次。</p>' : ''}
      <div class="row keyrow">
        <input type="password" id="apiKey" value="${esc(s.geminiKey)}" placeholder="貼上 AIza 開頭的金鑰" autocomplete="off" style="flex:1">
        <button class="btn primary" id="testGemini">儲存並測試</button>
      </div>
      <p class="hint" id="geminiStatus">${s.geminiKey ? '✅ 已儲存' : '還沒填'}</p>
      <p class="hint">到 <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">aistudio.google.com/apikey</a> 用 Google 帳號登入 →「Create API key」，免費、不用信用卡。<br>注意：免費額度送出的照片，Google 可能拿來改進模型，私密照片請勿收藏。</p>
    </div>

    <div class="sec">
      <h3>Gemini 模型</h3>
      <select id="model">${MODELS.map(m => `<option value="${m.id}"${m.id === s.model ? ' selected' : ''}>${m.label}</option>`).join('')}</select>
    </div>

    <div class="sec">
      <h3>我的名字</h3>
      <input type="text" id="myName" value="${esc(s.myName)}" placeholder="例如：本人、老婆（顯示在「誰收藏」）">
    </div>

    <div class="sec">
      <h3>外觀</h3>
      <div class="seg seg3">${[['auto', '跟隨系統'], ['light', '淺色'], ['dark', '深色']].map(([k, v]) => `<button data-theme="${k}" class="${(s.theme || 'auto') === k ? 'on' : ''}">${v}</button>`).join('')}</div>
    </div>

    <div class="sec">
      <h3>匯出、匯入</h3>
      <p class="hint">匯出整個記憶庫成一個 zip（照片 + Excel 可開的 cards.csv + 完整資料 cards.json）。匯入時重複的卡自動略過。</p>
      <div class="row" style="margin-top:10px">
        <button class="btn primary" id="exportBtn">⬇️ 匯出 zip</button>
        <button class="btn" id="importBtn">⬆️ 匯入 zip</button>
        <input type="file" id="importIn" accept=".zip,application/zip" hidden>
      </div>
      <p class="hint" id="ioStatus"></p>
    </div>

    <details class="sec" ${s.claudeKey ? 'open' : ''}>
      <summary class="sum">進階：也想用 Claude（付費，選用）</summary>
      <div class="row keyrow">
        <input type="password" id="claudeKey" value="${esc(s.claudeKey)}" placeholder="sk-ant-…（不用 Claude 就留空）" autocomplete="off" style="flex:1">
        <button class="btn" id="saveClaude">儲存</button>
      </div>
      <p class="hint">填了之後，卡片詳情可以改選 Claude 重新辨識或補全。到 <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noopener">console.anthropic.com</a> 建立，依用量計費。</p>
    </details>

    <details class="sec"${cloud ? ' open' : ''}>
      <summary class="sum">之後和老婆共用（雲端模式，現在不用設定）</summary>
      <p class="hint">想讓兩個人、多台手機看到同一個記憶庫時才需要。要先申請免費的 Supabase 帳號（不用裝程式），步驟見 <a href="https://github.com/James-JJ2/knowledge-vault#雲端模式手機和電腦同步夫妻共用" target="_blank" rel="noopener">說明文件</a>。</p>
    <div style="margin-top:10px">
      
      <div class="seg"><button data-mode="local" class="${cloud ? '' : 'on'}">本機模式</button><button data-mode="cloud" class="${cloud ? 'on' : ''}">雲端模式</button></div>
      <p class="hint">${cloud ? '資料存在 Supabase，兩人登入後看到同一個庫，手機和電腦同步。正式使用請用這個。' : '現在用的是本機模式：資料存在這台裝置，不用另外申請帳號，拍照辨識只要上面的 Gemini Key。'}</p>
    </div>
    ${cloud ? `
    <div class="sec">
      <h3>雲端連線（Supabase）</h3>
      <label class="f" for="sbUrl">Project URL</label>
      <input type="url" id="sbUrl" value="${esc(s.supabaseUrl)}" placeholder="https://xxxx.supabase.co">
      <label class="f" for="sbKey">公開金鑰（anon / publishable key）</label>
      <input type="text" id="sbKey" value="${esc(s.supabaseAnonKey)}" placeholder="eyJ… 或 sb_publishable_…">
      <button class="btn primary block" id="sbSave">儲存並連線</button>
      ${state.loadError ? `<p class="hint err">${esc(state.loadError)}</p>` : ''}
    </div>
    ${state.store.kind === 'cloud' ? `
    <div class="sec">
      <h3>登入帳號</h3>
      ${user.ready ? `
        <p>已登入：<b>${esc(user.email)}</b></p>
        <button class="btn" id="logout">登出</button>` : `
        <label class="f" for="email">Email</label>
        <input type="email" id="email" autocomplete="username">
        <label class="f" for="pw">密碼</label>
        <input type="password" id="pw" autocomplete="current-password">
        <button class="btn primary block" id="login">登入</button>
        <p class="hint">帳號由管理者在 Supabase 建立，並加入成員名單後才看得到記憶庫。</p>`}
    </div>` : ''}` : ''}
    </details>


    <div class="metaline">知識AI庫 v${APP_VERSION}・${state.cards.length} 張卡片<br><button class="btn" id="updateBtn" style="margin-top:6px">檢查更新</button></div>`;

  view.querySelectorAll('[data-mode]').forEach(b => b.onclick = async () => {
    if (b.dataset.mode === s.mode) return;
    state.settings = saveSettings({ mode: b.dataset.mode });
    initStore.keepCloud = b.dataset.mode === 'cloud';
    await switchStore();
    renderSettings();
  });
  view.querySelectorAll('[data-theme]').forEach(b => b.onclick = () => {
    state.settings = saveSettings({ theme: b.dataset.theme });
    applyTheme();
    renderSettings();
  });
  $('#myName').onchange = e => { state.settings = saveSettings({ myName: e.target.value.trim() }); toast('已儲存'); };
  $('#model').onchange = e => { state.settings = saveSettings({ model: e.target.value }); toast('已儲存'); };
  const ck = $('#claudeKey');
  const saveClaude = () => { state.settings = saveSettings({ claudeKey: ck.value.trim() }); toast(ck.value.trim() ? '已儲存 Claude Key' : '已清除 Claude Key'); };
  ck.onchange = saveClaude;
  ck.onkeydown = e => { if (e.key === 'Enter') saveClaude(); };
  $('#saveClaude').onclick = saveClaude;
  const ak = $('#apiKey');
  const gs = $('#geminiStatus');
  const saveGemini = async (test) => {
    const key = ak.value.trim();
    state.settings = saveSettings({ geminiKey: key });
    if (!key) { gs.textContent = '還沒填'; gs.className = 'hint'; return; }
    gs.textContent = '✅ 已儲存'; gs.className = 'hint ok';
    if (!test) { toast('已儲存 API Key'); return; }
    gs.innerHTML = '<span class="spinner"></span> 測試中…'; gs.className = 'hint';
    const r = await testGeminiKey(key, state.settings.model);
    gs.textContent = r.ok ? '✅ 已儲存，測試成功，可以開始收藏了' : `❌ 已儲存，但測試失敗：${r.message}`;
    if (r.ok) {
      retries.clear();
      const n = autoRecognizePending();
      if (n) toast(`開始辨識之前存下的 ${n} 張照片`);
    }
    gs.className = r.ok ? 'hint ok' : 'hint err';
  };
  ak.onchange = () => saveGemini(false);
  ak.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); saveGemini(true); } };
  $('#testGemini').onclick = () => saveGemini(true);
  const sbSave = $('#sbSave');
  if (sbSave) sbSave.onclick = async () => {
    state.settings = saveSettings({ supabaseUrl: $('#sbUrl').value.trim(), supabaseAnonKey: $('#sbKey').value.trim() });
    sbSave.disabled = true;
    await switchStore();
    renderSettings();
    toast(state.loadError ? '連線失敗' : '已連線');
  };
  const login = $('#login');
  if (login) login.onclick = async () => {
    login.disabled = true;
    try {
      await state.store.signIn($('#email').value, $('#pw').value);
      await state.store.flushOutbox();
      await loadCards();
      toast('登入成功');
      renderSettings();
    } catch (err) { toast(err.message, 4000); login.disabled = false; }
  };
  const logout = $('#logout');
  if (logout) logout.onclick = async () => { await state.store.signOut(); state.cards = []; await loadCards(); renderSettings(); };

  $('#exportBtn').onclick = async () => {
    const st = $('#ioStatus');
    try {
      const blob = await exportZip(state.store, state.cards, (i, n) => { st.textContent = `打包中 ${i}/${n}…`; });
      const a = document.createElement('a');
      const d = new Date();
      a.href = URL.createObjectURL(blob);
      a.download = `knowledge-vault-backup-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.zip`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60e3);
      st.textContent = `已匯出 ${state.cards.length} 張`;
    } catch (err) { st.textContent = `匯出失敗：${err.message}`; }
  };
  $('#importBtn').onclick = () => $('#importIn').click();
  $('#importIn').onchange = async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    const st = $('#ioStatus');
    if (state.store.kind === 'cloud' && !state.store.user().ready) { st.textContent = '請先登入'; return; }
    try {
      const r = await importZip(state.store, f, state.cards, (i, n) => { st.textContent = `匯入中 ${i}/${n}…`; });
      await loadCards();
      st.textContent = `匯入完成：新增 ${r.added} 張，略過重複 ${r.skipped} 張`;
    } catch (err) { st.textContent = `匯入失敗：${err.message}`; }
  };
  $('#updateBtn').onclick = async () => {
    const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
    if (reg) await reg.update();
    toast('已檢查，若有新版會自動套用');
    setTimeout(() => location.reload(), 1200);
  };
}

async function switchStore() {
  await initStore();
  await loadCards();
}

// ---------- Android 從相簿「分享」進來的照片 ----------
async function takeSharedFiles() {
  if (!('caches' in window)) return;
  const cache = await caches.open('kv-share');
  const keys = await cache.keys();
  if (!keys.length) return;
  const files = [];
  for (const req of keys) {
    const res = await cache.match(req);
    if (req.url.endsWith('/shared-text')) {
      const t = (await res.text()).trim();
      if (t) state.pendingNote = (state.pendingNote ? state.pendingNote + ' ' : '') + t;
    } else {
      const blob = await res.blob();
      files.push(new File([blob], decodeURIComponent(res.headers.get('x-name') || 'shared.jpg'), { type: blob.type || 'image/jpeg' }));
    }
    await cache.delete(req);
  }
  if (files.length) state.pendingFiles.push(...files);
}

// ---------- 深色 / 淺色 ----------
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
function isDark() {
  const t = state.settings.theme || 'auto';
  return t === 'dark' || (t === 'auto' && darkQuery.matches);
}
function applyTheme() {
  const dark = isDark();
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name=theme-color]').content = dark ? '#16211e' : '#1f6f5c';
  const btn = $('#themeBtn');
  btn.textContent = dark ? '☀️' : '🌙';
  btn.setAttribute('aria-label', dark ? '切換成淺色' : '切換成深色');
}

// ---------- 啟動 ----------
async function main() {
  applyTheme();
  darkQuery.addEventListener('change', applyTheme);
  $('#themeBtn').onclick = () => {
    state.settings = saveSettings({ theme: isDark() ? 'light' : 'dark' });
    applyTheme();
    if (currentRoute().name === 'settings') renderSettings();
  };
  $('#backBtn').onclick = () => (history.length > 1 ? history.back() : (location.hash = '#/'));
  $('#lightbox').onclick = e => {
    const lb = e.currentTarget;
    if (!lb.classList.contains('zoom') && window.innerWidth < 900) lb.classList.add('zoom');
    else lb.classList.add('hidden');
  };
  window.addEventListener('hashchange', route);

  // 電腦：任何畫面都可以 Ctrl+V 貼上截圖、拖放圖片
  document.addEventListener('paste', e => {
    const files = [...(e.clipboardData ? e.clipboardData.files : [])];
    if (files.length && !(e.target.matches && e.target.matches('input[type=text], textarea') && !files.length)) {
      e.preventDefault();
      addFiles(files);
    }
  });
  document.addEventListener('dragover', e => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
  document.addEventListener('drop', e => {
    if (e.defaultPrevented || !e.dataTransfer || !e.dataTransfer.files.length) return;
    e.preventDefault();
    addFiles(e.dataTransfer.files);
  });

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(err => console.warn('離線功能未啟用', err));
  }

  await initStore();
  await takeSharedFiles().catch(err => console.warn(err));
  if (state.pendingFiles.length && currentRoute().name !== 'add') location.hash = '#/add';
  route();
  await loadCards();
  route();

  loadConverter().then(() => { if (currentRoute().name === 'home') renderList(); });
  autoRecognizePending();

  const onOnline = async () => {
    if (state.store.flushOutbox) {
      const up = await state.store.flushOutbox().catch(() => []);
      if (up.length) { await loadCards(); toast(`已上傳 ${up.length} 張`); }
    }
    autoRecognizePending();
    if (currentRoute().name === 'home') renderList();
  };
  window.addEventListener('online', onOnline);
  if (navigator.onLine) onOnline();
}

main();
