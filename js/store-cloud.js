// 雲端模式：Supabase（登入、資料庫、照片儲存）。
// 沒網路時新收藏先放進本機「待上傳」區，恢復連線後自動上傳。
import { LocalStore } from './store-local.js';

const BUCKET = 'photos';
const COLUMNS = ['id', 'created_at', 'updated_at', 'created_by', 'status', 'category', 'title', 'summary',
  'fields', 'ocr_text', 'keywords', 'todo', 'note', 'enrichment', 'enrichment_links', 'enriched_by',
  'enriched_at', 'marks', 'photo_path', 'thumb_path', 'photo_hash', 'error', 'recognized_by'];

function rowOf(card) {
  const row = {};
  for (const k of COLUMNS) if (k in card) row[k] = card[k];
  return row;
}

export class CloudStore {
  constructor(settings) {
    this.kind = 'cloud';
    this.settings = settings;
    this.signed = new Map(); // path -> { url, exp }
    this.outbox = new LocalStore('knowledge-vault-outbox');
  }

  async init() {
    const { createClient } = await import('../lib/supabase.js');
    const url = this.settings.supabaseUrl.trim().replace(/\/+$/, '');
    this.sb = createClient(url, this.settings.supabaseAnonKey.trim(), {
      auth: { persistSession: true, autoRefreshToken: true, storageKey: 'kv.supabase.auth' },
    });
    await this.outbox.init();
    const { data } = await this.sb.auth.getSession();
    this.session = data.session;
    this.sb.auth.onAuthStateChange((_e, session) => { this.session = session; });
  }

  user() {
    const u = this.session && this.session.user;
    return u ? { id: u.id, email: u.email, ready: true } : { ready: false };
  }

  async signIn(email, password) {
    const { data, error } = await this.sb.auth.signInWithPassword({ email: email.trim(), password });
    if (error) throw new Error(error.message === 'Invalid login credentials' ? 'Email 或密碼錯誤' : error.message);
    this.session = data.session;
  }

  async signOut() {
    await this.sb.auth.signOut();
    this.session = null;
  }

  async list() {
    const pending = (await this.outbox.list()).map(c => ({ ...c, _outbox: true }));
    if (!this.user().ready) return pending;
    const rows = [];
    const PAGE = 1000;
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await this.sb.from('cards').select('*')
        .order('created_at', { ascending: false }).range(from, from + PAGE - 1);
      if (error) throw new Error(`讀取雲端資料失敗：${error.message}`);
      rows.push(...data);
      if (data.length < PAGE) break;
    }
    return [...pending, ...rows];
  }

  async get(id) {
    const o = await this.outbox.get(id);
    if (o) return { ...o, _outbox: true };
    const { data, error } = await this.sb.from('cards').select('*').eq('id', id).maybeSingle();
    if (error) throw new Error(error.message);
    return data;
  }

  async create(card, photo, thumb) {
    try {
      if (!navigator.onLine) throw new Error('offline');
      return await this.upload(card, photo, thumb);
    } catch (err) {
      console.warn('上傳失敗，先存在本機待上傳', err);
      await this.outbox.create(card, photo, thumb);
      return { ...card, _outbox: true };
    }
  }

  async upload(card, photo, thumb) {
    const photo_path = `${card.id}.jpg`;
    const thumb_path = `${card.id}_t.jpg`;
    for (const [path, blob] of [[photo_path, photo], [thumb_path, thumb]]) {
      const { error } = await this.sb.storage.from(BUCKET).upload(path, blob, { contentType: 'image/jpeg', upsert: true });
      if (error) throw new Error(`照片上傳失敗：${error.message}`);
    }
    const row = rowOf({ ...card, photo_path, thumb_path });
    const { data, error } = await this.sb.from('cards').upsert(row).select().single();
    if (error) throw new Error(`存檔失敗：${error.message}`);
    return data;
  }

  // 把待上傳的卡送上雲端，回傳成功上傳的卡
  async flushOutbox() {
    if (!navigator.onLine || !this.user().ready) return [];
    const done = [];
    for (const c of await this.outbox.list()) {
      try {
        const photo = await this.outbox.photoBlob(c);
        const thumb = await this.outbox.thumbBlob(c);
        const saved = await this.upload(c, photo, thumb);
        await this.outbox.remove(c.id);
        done.push(saved);
      } catch (err) {
        console.warn('待上傳失敗，稍後再試', err);
        break;
      }
    }
    return done;
  }

  async update(id, patch) {
    const clean = { ...patch };
    delete clean._outbox;
    if (await this.outbox.get(id)) return { ...(await this.outbox.update(id, clean)), _outbox: true };
    const { data, error } = await this.sb.from('cards').update(rowOf(clean)).eq('id', id).select().single();
    if (error) throw new Error(`更新失敗：${error.message}`);
    return data;
  }

  async remove(id) {
    if (await this.outbox.get(id)) return this.outbox.remove(id);
    const card = await this.get(id);
    const { error } = await this.sb.from('cards').delete().eq('id', id);
    if (error) throw new Error(`刪除失敗：${error.message}`);
    const paths = [card && card.photo_path, card && card.thumb_path].filter(Boolean);
    if (paths.length) await this.sb.storage.from(BUCKET).remove(paths);
  }

  // 一次替多張卡取得縮圖網址，清單載入比較快
  async prefetch(cards, which = 'thumb') {
    const now = Date.now();
    const paths = cards.filter(c => !c._outbox).map(c => c[`${which}_path`])
      .filter(p => p && !(this.signed.get(p) && this.signed.get(p).exp > now));
    for (let i = 0; i < paths.length; i += 200) {
      const chunk = paths.slice(i, i + 200);
      const { data, error } = await this.sb.storage.from(BUCKET).createSignedUrls(chunk, 3600);
      if (error) { console.warn(error); continue; }
      for (const d of data) if (d.signedUrl) this.signed.set(d.path, { url: d.signedUrl, exp: now + 3500e3 });
    }
  }

  async url(card, which) {
    if (card._outbox) return this.outbox.url(card, which);
    const path = card[`${which}_path`];
    if (!path) return '';
    const hit = this.signed.get(path);
    if (hit && hit.exp > Date.now()) return hit.url;
    await this.prefetch([card], which);
    return (this.signed.get(path) || {}).url || '';
  }

  async downloadBlob(path) {
    const { data, error } = await this.sb.storage.from(BUCKET).download(path);
    if (error) throw new Error(`下載照片失敗：${error.message}`);
    return data;
  }

  async photoBlob(card) {
    if (card._outbox) return this.outbox.photoBlob(card);
    return card.photo_path ? this.downloadBlob(card.photo_path) : null;
  }

  async thumbBlob(card) {
    if (card._outbox) return this.outbox.thumbBlob(card);
    return card.thumb_path ? this.downloadBlob(card.thumb_path) : null;
  }
}
