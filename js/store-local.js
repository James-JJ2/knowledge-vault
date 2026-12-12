// 本機模式：資料存在這台裝置瀏覽器的 IndexedDB。
// 也被雲端模式拿來當「待上傳」暫存區（沒網路時照片先存這裡）。

function openDB(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('cards')) db.createObjectStore('cards', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(db, stores, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let result;
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
    result = fn(t);
  });
}

function reqP(r) {
  return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}

export class LocalStore {
  constructor(dbName = 'knowledge-vault') {
    this.dbName = dbName;
    this.kind = 'local';
    this.urls = new Map();
  }

  async init() {
    this.db = await openDB(this.dbName);
    // 請瀏覽器盡量不要清掉資料（iPhone 加入主畫面後較穩定）
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }

  user() { return { id: 'local', email: '', ready: true }; }

  async list() {
    const db = this.db;
    let all;
    await tx(db, ['cards'], 'readonly', t => { reqP(t.objectStore('cards').getAll()).then(r => { all = r; }); });
    return all || [];
  }

  async get(id) {
    let card;
    await tx(this.db, ['cards'], 'readonly', t => { reqP(t.objectStore('cards').get(id)).then(r => { card = r; }); });
    return card || null;
  }

  async create(card, photo, thumb) {
    await tx(this.db, ['cards', 'blobs'], 'readwrite', t => {
      t.objectStore('cards').put(card);
      t.objectStore('blobs').put(photo, `${card.id}:photo`);
      t.objectStore('blobs').put(thumb, `${card.id}:thumb`);
    });
    return card;
  }

  async update(id, patch) {
    const card = await this.get(id);
    if (!card) throw new Error('找不到這張卡');
    const next = { ...card, ...patch, updated_at: new Date().toISOString() };
    await tx(this.db, ['cards'], 'readwrite', t => { t.objectStore('cards').put(next); });
    return next;
  }

  async remove(id) {
    await tx(this.db, ['cards', 'blobs'], 'readwrite', t => {
      t.objectStore('cards').delete(id);
      t.objectStore('blobs').delete(`${id}:photo`);
      t.objectStore('blobs').delete(`${id}:thumb`);
    });
    for (const k of [`${id}:photo`, `${id}:thumb`]) {
      if (this.urls.has(k)) { URL.revokeObjectURL(this.urls.get(k)); this.urls.delete(k); }
    }
  }

  async blob(id, which) {
    let b;
    await tx(this.db, ['blobs'], 'readonly', t => { reqP(t.objectStore('blobs').get(`${id}:${which}`)).then(r => { b = r; }); });
    return b || null;
  }

  async url(card, which) {
    const k = `${card.id}:${which}`;
    if (this.urls.has(k)) return this.urls.get(k);
    const b = await this.blob(card.id, which);
    if (!b) return '';
    const u = URL.createObjectURL(b);
    this.urls.set(k, u);
    return u;
  }

  async photoBlob(card) { return this.blob(card.id, 'photo'); }
  async thumbBlob(card) { return this.blob(card.id, 'thumb'); }
}
