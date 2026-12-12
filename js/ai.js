// AI 看圖辨識（Google Gemini，免費額度即可使用）。
// 本機模式：瀏覽器直接用你自己的 Gemini API Key 呼叫（Key 只存在這台裝置）。
// 雲端模式：照片送到 Supabase 的 recognize 函式，Key 只放在伺服器。
// 提示詞與輸出格式要和 supabase/functions/recognize/index.ts 保持一致。
import { CATEGORIES, CATEGORY_FIELDS, DEFAULT_MODEL, MODELS } from './constants.js';
import { blobToBase64 } from './image.js';

export const SYSTEM_PROMPT = `你是「知識情報記憶庫」的整理助理。使用者把生活中看到的資訊拍下來（電視畫面、招牌、海報、菜單、公告、截圖），你要把照片整理成一張日後能用關鍵字找回來的資訊卡。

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

// 組 Gemini generateContent 請求。legacy=true 時改用舊版欄位名稱（新版欄位被拒時重試用）
export function geminiBody(imageB64, note, legacy = false) {
  const generationConfig = legacy
    ? { responseMimeType: 'application/json', responseJsonSchema: OUTPUT_SCHEMA }
    : {
      responseFormat: { text: { mimeType: 'application/json', schema: OUTPUT_SCHEMA } },
      // 收藏要快（15 秒內），思考程度用 low
      thinkingConfig: { thinkingLevel: 'low' },
    };
  return {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{
      role: 'user',
      parts: [
        { inlineData: { mimeType: 'image/jpeg', data: imageB64 } },
        { text: userText(note) },
      ],
    }],
    generationConfig,
  };
}

function geminiError(status, body) {
  const msg = (body && body.error && body.error.message) || '';
  if (status === 400 && /api key/i.test(msg)) return 'Gemini API Key 無效，請到「設定」檢查';
  if (status === 403) return '這把 Gemini API Key 沒有權限（請確認是在 aistudio.google.com 建立的）';
  if (status === 429) return '今天的免費額度用完或太頻繁，請稍後再試，或到「設定」換成 Flash-Lite 模型';
  if (status >= 500) return 'Gemini 服務暫時有問題，請稍後再試';
  return `Gemini 錯誤（${status}）${msg ? '：' + msg : ''}`;
}

async function callGemini(model, key, imageB64, note) {
  let legacy = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    let res;
    try {
      res = await fetch(`${GEMINI_URL}/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(geminiBody(imageB64, note, legacy)),
      });
    } catch {
      throw new Error('連不上 Gemini，請檢查網路');
    }
    const body = await res.json().catch(() => null);
    if (res.ok) return body;
    // 欄位名稱不被接受時，改用舊版欄位再試一次
    if (res.status === 400 && !legacy && /unknown name|invalid json payload|cannot find field|thinking/i.test((body && body.error && body.error.message) || '')) {
      legacy = true;
      continue;
    }
    throw new Error(geminiError(res.status, body));
  }
  throw new Error('Gemini 請求失敗');
}

async function recognizeLocal(photoBlob, note, settings) {
  if (!settings.geminiKey) throw new Error('請先到「設定」填入 Gemini API Key（免費）');
  const body = await callGemini(safeModel(settings.model), settings.geminiKey, await blobToBase64(photoBlob), note);
  return parseResponse(body);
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
  return cleanResult(data);
}

export async function recognize(photoBlob, note, settings, supabase) {
  if (!navigator.onLine) throw new Error('目前沒有網路');
  return settings.mode === 'cloud'
    ? recognizeCloud(photoBlob, note, settings, supabase)
    : recognizeLocal(photoBlob, note, settings);
}
