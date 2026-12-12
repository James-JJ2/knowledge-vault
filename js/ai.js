// AI 看圖辨識（Google Gemini，免費額度即可使用）。
// 本機模式：瀏覽器直接用你自己的 Gemini API Key 呼叫（Key 只存在這台裝置）。
// 雲端模式：照片送到 Supabase 的 recognize 函式，Key 只放在伺服器。
// 提示詞與輸出格式要和 supabase/functions/recognize/index.ts 保持一致。
import { CATEGORIES, CATEGORY_FIELDS, DEFAULT_MODEL, MODELS, CLAUDE_MODEL } from './constants.js';
import { blobToBase64 } from './image.js';

export const SYSTEM_PROMPT = `你是「知識AI庫」的整理助理。使用者把生活中看到的資訊拍下來（電視畫面、招牌、海報、菜單、公告、截圖），你要把照片整理成一張日後能用關鍵字找回來的資訊卡。

規則：
- 一律使用繁體中文與台灣用語（例如「捷運」「計程車」「網路」「影片」），照片上的簡體字也要轉成繁體。
- category 只能是：${CATEGORIES.join('、')}。
- title：一句話標題，具體到能一眼認出，例如「小姐不熙娣介紹的牛膝牛肉麵」。
- summary：2–3 句重點。
- fields：依分類擷取照片上「看得到」的重點欄位，每個欄位一個 name/value，沒有就不要編造。各分類建議欄位：
${Object.entries(CATEGORY_FIELDS).filter(([, v]) => v.length).map(([k, v]) => `  ${k}：${v.join('、')}`).join('\n')}
  其他：自由擷取重點。
- ocr_text：照片裡認得出的全部文字，照原樣保留換行（簡體轉繁體）。
- keywords：10–20 個繁體中文關鍵字，包含同義詞與常見說法（例如「牛肉麵」「牛肉面」不必重複，但「牛膝」「牛筋」「台北美食」這類要有）。使用者的備註也要納入。
- todo：照片上沒有、但值得之後上網查的資訊，例如「店名」「地址」「營業時間」。
- 使用者的備註說明他為什麼收藏，請一併參考來判斷重點。`;

export const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['category', 'title', 'summary', 'fields', 'ocr_text', 'keywords', 'todo'],
  properties: {
    category: { type: 'string', enum: CATEGORIES },
    title: { type: 'string' },
    summary: { type: 'string' },
    fields: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'value'],
        properties: { name: { type: 'string' }, value: { type: 'string' } },
      },
    },
    ocr_text: { type: 'string' },
    keywords: { type: 'array', items: { type: 'string' } },
    todo: { type: 'array', items: { type: 'string' } },
  },
};

export function userText(note) {
  return note && note.trim()
    ? `使用者的備註：「${note.trim()}」\n請整理這張照片。`
    : '使用者沒有留備註。請整理這張照片。';
}

export function cleanResult(r) {
  const cat = CATEGORIES.includes(r.category) ? r.category : '其他';
  const uniq = arr => [...new Set((arr || []).map(s => String(s).trim()).filter(Boolean))];
  return {
    category: cat,
    title: String(r.title || '').trim() || '未命名',
    summary: String(r.summary || '').trim(),
    fields: (r.fields || []).filter(f => f && f.name && f.value).map(f => ({ name: String(f.name).trim(), value: String(f.value).trim() })),
    ocr_text: String(r.ocr_text || ''),
    keywords: uniq(r.keywords).slice(0, 30),
    todo: uniq(r.todo),
  };
}

function safeModel(model) {
  return MODELS.some(m => m.id === model) ? model : DEFAULT_MODEL;
}

const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

// 組 Gemini generateContent 請求。simple=true 時拿掉思考設定（被拒時重試用）
export function geminiBody(imageB64, note, simple = false, mime = 'image/jpeg') {
  const generationConfig = { responseMimeType: 'application/json', responseJsonSchema: OUTPUT_SCHEMA };
  // 收藏要快（15 秒內），思考程度用 low
  if (!simple) generationConfig.thinkingConfig = { thinkingLevel: 'low' };
  return {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{
      role: 'user',
      parts: [
        { inlineData: { mimeType: mime, data: imageB64 } },
        { text: userText(note) },
      ],
    }],
    generationConfig,
  };
}

// kind：key（Key 有問題，換模型也沒用）、quota（額度用完）、temp（暫時性，可重試）、other
export class AIError extends Error {
  constructor(message, kind = 'other') { super(message); this.kind = kind; }
}

function geminiErr(status, body) {
  const msg = (body && body.error && body.error.message) || '';
  if (status === 400 && /api key/i.test(msg)) return new AIError('Gemini API Key 無效，請到「設定」檢查', 'key');
  if (status === 403) return new AIError('這把 Gemini API Key 沒有權限（請確認是在 aistudio.google.com 建立的）', 'key');
  if (status === 429) return new AIError('免費額度用完或太頻繁', 'quota');
  if (status === 404) return new AIError('這個模型目前不能用', 'other');
  if (status >= 500) return new AIError('Gemini 服務暫時有問題', 'temp');
  return new AIError(`Gemini 錯誤（${status}）${msg ? '：' + msg.slice(0, 120) : ''}`, 'other');
}
function geminiError(status, body) { return geminiErr(status, body).message; }

async function callGemini(model, key, imageB64, note, mime) {
  let legacy = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    let res;
    try {
      res = await fetch(`${GEMINI_URL}/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(geminiBody(imageB64, note, legacy, mime)),
        signal: AbortSignal.timeout(90000),
      });
    } catch (err) {
      throw new AIError(err && err.name === 'TimeoutError' ? 'Gemini 超過 90 秒沒回應' : '連不上 Gemini，請檢查網路', 'temp');
    }
    const body = await res.json().catch(() => null);
    if (res.ok) return body;
    // 設定欄位不被接受時（不是 Key 的問題），拿掉思考設定再試一次
    if (res.status === 400 && !legacy && /invalid value|unknown name|invalid json payload|cannot find field|thinking/i.test((body && body.error && body.error.message) || '')) {
      legacy = true;
      continue;
    }
    throw geminiErr(res.status, body);
  }
  throw new AIError('Gemini 請求失敗', 'temp');
}

async function recognizeGemini(model, photoBlob, note, settings) {
  const mime = /^image\/(jpeg|png|webp|heic|heif)$/.test(photoBlob.type) ? photoBlob.type : 'image/jpeg';
  const body = await callGemini(model, settings.geminiKey, await blobToBase64(photoBlob), note, mime);
  const label = (MODELS.find(m => m.id === model) || { label: model }).label.replace(/（.*$/, '');
  return { ...parseResponse(body), recognized_by: label };
}

export function parseResponse(body) {
  if (body && body.promptFeedback && body.promptFeedback.blockReason) throw new Error('Gemini 拒絕處理這張照片，請手動填寫');
  const cand = body && body.candidates && body.candidates[0];
  if (!cand) throw new Error('Gemini 沒有回覆，請重新辨識');
  if (cand.finishReason === 'SAFETY' || cand.finishReason === 'PROHIBITED_CONTENT') throw new Error('Gemini 拒絕處理這張照片，請手動填寫');
  if (cand.finishReason === 'MAX_TOKENS') throw new Error('AI 回覆太長被截斷，請重新辨識');
  const text = ((cand.content && cand.content.parts) || []).filter(p => p.text && !p.thought).map(p => p.text).join('');
  let data;
  try {
    data = JSON.parse(text.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, ''));
  } catch {
    throw new Error('AI 回覆格式不正確，請重新辨識');
  }
  return cleanResult(data);
}

async function recognizeCloud(photoBlob, note, settings, supabase) {
  const { data, error } = await supabase.functions.invoke('recognize', {
    body: { image: await blobToBase64(photoBlob), note: note || '', model: safeModel(settings.model) },
  });
  if (error) {
    let msg = error.message;
    try { const body = await error.context.json(); if (body.error) msg = body.error; } catch { /* ignore */ }
    throw new Error(`雲端辨識失敗：${msg}`);
  }
  if (data && data.error) throw new Error(data.error);
  return { ...cleanResult(data), recognized_by: 'Gemini' };
}

// 依序嘗試多個 AI，第一個成功就用它的結果，全部不使用者手動介入：
//   Gemini（設定選的模型）→ 其他 Gemini 模型 → 雲端伺服器（雲端模式且沒填 Key 時）→ Claude API（有填 Key 時）
// provider = 'claude' 時只用 Claude。onStep(label) 會告訴畫面目前在用哪個 AI。
export function recognizeSteps(settings, supabase, provider = 'gemini') {
  const steps = [];
  if (provider !== 'claude') {
    if (settings.geminiKey) {
      const first = safeModel(settings.model);
      for (const m of [first, ...MODELS.map(x => x.id).filter(id => id !== first)]) {
        steps.push({ label: (MODELS.find(x => x.id === m) || { label: m }).label.replace(/（.*$/, ''), gemini: true,
          run: (p, n) => recognizeGemini(m, p, n, settings) });
      }
    } else if (settings.mode === 'cloud' && supabase) {
      steps.push({ label: 'Gemini（雲端伺服器）', run: (p, n) => recognizeCloud(p, n, settings, supabase) });
    }
  }
  if (settings.claudeKey) steps.push({ label: 'Claude', run: (p, n) => recognizeClaude(p, n, settings) });
  return steps;
}

export async function recognize(photoBlob, note, settings, supabase, provider = 'gemini', onStep = () => {}) {
  if (!navigator.onLine) throw new AIError('目前沒有網路', 'temp');
  const steps = recognizeSteps(settings, supabase, provider);
  if (!steps.length) {
    throw new AIError(provider === 'claude' ? '請先到「設定」填入 Claude API Key' : '請先到「設定」填入 Gemini API Key（免費）', 'nokey');
  }
  const errors = [];
  let skipGemini = false;
  let kind = 'other';
  for (const st of steps) {
    if (st.gemini && skipGemini) continue;
    onStep(st.label);
    try {
      return await st.run(photoBlob, note);
    } catch (err) {
      console.warn(st.label, err);
      errors.push(`${st.label}：${err.message}`);
      kind = err.kind || 'other';
      if (st.gemini && err.kind === 'key') skipGemini = true;
    }
  }
  throw new AIError(errors.join('；'), kind);
}

// ---------- Claude（選用，付費） ----------
let anthropicMod = null;
async function claudeClient(settings) {
  if (!settings.claudeKey) throw new Error('請先到「設定」填入 Claude API Key（選用，付費）');
  if (!anthropicMod) anthropicMod = await import('../lib/anthropic.js');
  // 這台裝置用你自己的 Key，才允許瀏覽器直連
  return new anthropicMod.Anthropic({ apiKey: settings.claudeKey, dangerouslyAllowBrowser: true, timeout: 120000, maxRetries: 1 });
}

function claudeError(err) {
  const A = anthropicMod && anthropicMod.Anthropic;
  if (!A) return err;
  if (err instanceof A.AuthenticationError) return new Error('Claude API Key 無效，請到「設定」檢查');
  if (err instanceof A.PermissionDeniedError) return new Error('這把 Claude API Key 沒有使用權限');
  if (err instanceof A.RateLimitError) return new Error('Claude 忙碌中或額度用完，請稍後再試');
  if (err instanceof A.APIConnectionError) return new Error('連不上 Claude，請檢查網路');
  if (err instanceof A.APIError) return new Error(`Claude 服務錯誤（${err.status}）`);
  return err;
}

async function recognizeClaude(photoBlob, note, settings) {
  const client = await claudeClient(settings);
  let res;
  try {
    res = await client.beta.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 8000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema', schema: OUTPUT_SCHEMA } },
      system: SYSTEM_PROMPT,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: await blobToBase64(photoBlob) } },
          { type: 'text', text: userText(note) },
        ],
      }],
    });
  } catch (err) { throw claudeError(err); }
  if (res.stop_reason === 'refusal') throw new Error('Claude 拒絕處理這張照片，請手動填寫');
  if (res.stop_reason === 'max_tokens') throw new Error('AI 回覆太長被截斷，請重新辨識');
  const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('');
  try { return { ...cleanResult(JSON.parse(text)), recognized_by: 'Claude API' }; } catch { throw new Error('AI 回覆格式不正確，請重新辨識'); }
}

// ---------- AI 補全：上網查照片上沒有的資訊 ----------
const ENRICH_SYSTEM = `你是「知識AI庫」的資料補全助理。使用者給你一張資訊卡（照片辨識出的內容），請上網查證並補上照片上沒有的資訊。

規則：
- 一律使用繁體中文與台灣用語。
- 只寫查得到、有來源的資訊；查不到的項目寫「查不到」，不要猜。
- 依分類補：美食 / 店家補店名、地址、電話、營業時間、公休日、價位；旅遊補地點、交通、門票、開放時間；購物補品牌、價格、購買通路；交通補路線、時刻、票價；知識補出處與重點。
- 格式：每項一行「項目：內容」，最後可加一行「補充：…」。
- 最後一行固定寫「結果：已補全」（主要資訊有查到）或「結果：需確認」（關鍵資訊查不到或有疑問）。`;

function enrichPrompt(card) {
  const fields = (card.fields || []).map(f => `${f.name}：${f.value}`).join('\n');
  return `分類：${card.category}
標題：${card.title}
摘要：${card.summary || ''}
重點欄位：
${fields || '（無）'}
待補全：${(card.todo || []).join('、') || '（未指定，依分類判斷）'}
照片文字：${(card.ocr_text || '').slice(0, 1500)}
使用者備註：${card.note || '（無）'}

請查證並補上缺的資訊。`;
}

function splitResult(text) {
  const lines = String(text || '').trim().split('\n');
  let found = true;
  const last = lines[lines.length - 1] || '';
  const m = last.match(/結果[:：]\s*(已補全|需確認)/);
  if (m) { found = m[1] === '已補全'; lines.pop(); }
  return { text: lines.join('\n').trim(), found };
}

async function enrichGemini(card, settings) {
  if (!settings.geminiKey) throw new Error('請先到「設定」填入 Gemini API Key（免費）');
  const model = safeModel(settings.model);
  const toolSets = [[{ googleSearch: {} }, { googleMaps: {} }], [{ googleSearch: {} }]];
  for (let i = 0; i < toolSets.length; i++) {
    let res;
    try {
      res = await fetch(`${GEMINI_URL}/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': settings.geminiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: ENRICH_SYSTEM }] },
          contents: [{ role: 'user', parts: [{ text: enrichPrompt(card) }] }],
          tools: toolSets[i],
        }),
        signal: AbortSignal.timeout(120000),
      });
    } catch (err) { throw new Error(err && err.name === 'TimeoutError' ? 'Gemini 超過 2 分鐘沒回應，請稍後再試' : '連不上 Gemini，請檢查網路'); }
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      // 這個模型不支援地圖時，只用 Google 搜尋再試一次
      if (res.status === 400 && i === 0) continue;
      throw new Error(geminiError(res.status, body));
    }
    const cand = body && body.candidates && body.candidates[0];
    if (!cand) throw new Error('Gemini 沒有回覆，請再試一次');
    const raw = ((cand.content && cand.content.parts) || []).filter(p => p.text && !p.thought).map(p => p.text).join('');
    const links = [];
    const seen = new Set();
    for (const ch of (cand.groundingMetadata && cand.groundingMetadata.groundingChunks) || []) {
      const src = ch.maps ? 'Google Maps' : 'Google 搜尋';
      const it = ch.maps || ch.web;
      if (it && it.uri && !seen.has(it.uri)) { seen.add(it.uri); links.push({ title: it.title || it.uri, uri: it.uri, source: src }); }
    }
    return { ...splitResult(raw), links, by: 'Gemini（AI）' };
  }
  throw new Error('Gemini 補全失敗');
}

async function enrichClaude(card, settings) {
  const client = await claudeClient(settings);
  const messages = [{ role: 'user', content: enrichPrompt(card) }];
  let res;
  try {
    // 網路搜尋是伺服器端工具；遇到 pause_turn 就把回覆接回去繼續
    for (let i = 0; i < 4; i++) {
      res = await client.beta.messages.create({
        model: CLAUDE_MODEL,
        max_tokens: 8000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: 'low' },
        system: ENRICH_SYSTEM,
        tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 5, user_location: { type: 'approximate', country: 'TW', timezone: 'Asia/Taipei' } }],
        messages,
      });
      if (res.stop_reason !== 'pause_turn') break;
      messages.push({ role: 'assistant', content: res.content });
    }
  } catch (err) { throw claudeError(err); }
  if (res.stop_reason === 'refusal') throw new Error('Claude 拒絕處理這張卡');
  const raw = res.content.filter(b => b.type === 'text').map(b => b.text).join('');
  const links = [];
  const seen = new Set();
  for (const b of res.content) {
    if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) {
      for (const r of b.content) {
        if (r.type === 'web_search_result' && r.url && !seen.has(r.url)) { seen.add(r.url); links.push({ title: r.title || r.url, uri: r.url, source: '網路搜尋' }); }
      }
    }
  }
  return { ...splitResult(raw), links: links.slice(0, 8), by: 'Claude（AI）' };
}

export async function enrich(card, settings, provider = 'gemini') {
  if (!navigator.onLine) throw new Error('目前沒有網路');
  return provider === 'claude' ? enrichClaude(card, settings) : enrichGemini(card, settings);
}

// 設定畫面的「儲存並測試」：查一下這把 Key 能不能用這個模型（不花辨識額度）
export async function testGeminiKey(key, model) {
  try {
    const res = await fetch(`${GEMINI_URL}/${safeModel(model)}`, { headers: { 'x-goog-api-key': key } });
    if (res.ok) return { ok: true };
    const body = await res.json().catch(() => null);
    return { ok: false, message: geminiError(res.status, body) };
  } catch {
    return { ok: false, message: '連不上 Google，請檢查網路' };
  }
}

// ---------- 交給 Claude App（用你自己的 Claude 付費方案，不用 API） ----------
export function handoffPrompt(card) {
  return `${SYSTEM_PROMPT}

請整理我附上的照片，只回覆一段 JSON（不要其他文字），格式：
{"category":"美食","title":"一句話標題","summary":"2–3 句重點","fields":[{"name":"店名","value":"…"}],"ocr_text":"照片上的全部文字","keywords":["關鍵字1","關鍵字2"],"todo":["照片上沒有、值得之後查的項目"]}

${userText(card && card.note)}`;
}

export function parseHandoff(text) {
  const t = String(text || '');
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('找不到 Claude 回覆的 JSON，請把 Claude 的整段回覆貼上');
  let data;
  try { data = JSON.parse(t.slice(a, b + 1)); } catch { throw new Error('Claude 回覆的格式不完整，請整段重新複製'); }
  return { ...cleanResult(data), recognized_by: 'Claude App' };
}
