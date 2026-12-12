// AI 看圖辨識。
// 本機模式：瀏覽器直接用你自己的 Claude API Key 呼叫（Key 只存在這台裝置）。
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

let anthropicMod = null;

async function recognizeLocal(photoBlob, note, settings) {
  if (!settings.apiKey) throw new Error('請先到「設定」填入 Claude API Key');
  if (!anthropicMod) anthropicMod = await import('../lib/anthropic.js');
  const client = new anthropicMod.Anthropic({
    apiKey: settings.apiKey,
    // 本機模式是你自己的裝置用你自己的 Key，才允許瀏覽器直連
    dangerouslyAllowBrowser: true,
  });
  const model = safeModel(settings.model);
  const params = {
    model,
    max_tokens: 8000,
    // 收藏要快（15 秒內），所以用 low effort
    output_config: { effort: 'low', format: { type: 'json_schema', schema: OUTPUT_SCHEMA } },
    system: SYSTEM_PROMPT,
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: await blobToBase64(photoBlob) } },
        { type: 'text', text: userText(note) },
      ],
    }],
  };
  // Opus / Sonnet 被安全機制誤擋時，伺服器自動換模型重試（Haiku 沒有這個功能）
  if (!model.startsWith('claude-haiku')) {
    params.betas = ['server-side-fallback-2026-07-01'];
    params.fallbacks = 'default';
  }
  let res;
  try {
    res = await client.beta.messages.create(params);
  } catch (err) {
    const A = anthropicMod.Anthropic;
    if (err instanceof A.AuthenticationError) throw new Error('Claude API Key 無效，請到「設定」檢查');
    if (err instanceof A.PermissionDeniedError) throw new Error('這把 API Key 沒有使用權限');
    if (err instanceof A.RateLimitError) throw new Error('AI 忙碌中或額度用完，請稍後再試');
    if (err instanceof A.APIConnectionError) throw new Error('連不上 Claude，請檢查網路');
    if (err instanceof A.APIError) throw new Error(`AI 服務錯誤（${err.status}）`);
    throw err;
  }
  return parseResponse(res);
}

export function parseResponse(res) {
  if (res.stop_reason === 'refusal') throw new Error('AI 拒絕處理這張照片，請手動填寫');
  if (res.stop_reason === 'max_tokens') throw new Error('AI 回覆太長被截斷，請重新辨識');
  const text = (res.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('AI 回覆格式不正確，請重新辨識'); }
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
