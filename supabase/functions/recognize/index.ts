// Supabase Edge Function：雲端模式的 AI 看圖辨識。
// Claude API Key 只放在伺服器（supabase secrets set ANTHROPIC_API_KEY=...），手機上沒有。
// 提示詞與輸出格式要和 js/ai.js 保持一致。
import Anthropic from "npm:@anthropic-ai/sdk";
import { createClient } from "npm:@supabase/supabase-js@2";

const CATEGORIES = ["美食", "店家", "旅遊", "交通", "購物", "知識", "其他"];
const CATEGORY_FIELDS: Record<string, string[]> = {
  美食: ["店名", "地址", "電話", "營業時間", "推薦品項", "價格", "出處"],
  店家: ["店名", "地址", "電話", "營業時間", "推薦品項", "價格", "出處"],
  旅遊: ["地點", "景點", "適合季節", "交通方式", "門票"],
  交通: ["路線", "班次", "票價", "轉乘", "生效日期"],
  購物: ["品名", "品牌", "價格", "購買地點", "優惠期限"],
  知識: ["主題", "重點觀點", "出處"],
};
const MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];

const SYSTEM_PROMPT = `你是「知識情報記憶庫」的整理助理。使用者把生活中看到的資訊拍下來（電視畫面、招牌、海報、菜單、公告、截圖），你要把照片整理成一張日後能用關鍵字找回來的資訊卡。

規則：
- 一律使用繁體中文與台灣用語（例如「捷運」「計程車」「網路」「影片」），照片上的簡體字也要轉成繁體。
- category 只能是：${CATEGORIES.join("、")}。
- title：一句話標題，具體到能一眼認出，例如「小姐不熙娣介紹的牛膝牛肉麵」。
- summary：2–3 句重點。
- fields：依分類擷取照片上「看得到」的重點欄位，每個欄位一個 name/value，沒有就不要編造。各分類建議欄位：
${Object.entries(CATEGORY_FIELDS).map(([k, v]) => `  ${k}：${v.join("、")}`).join("\n")}
  其他：自由擷取重點。
- ocr_text：照片裡認得出的全部文字，照原樣保留換行（簡體轉繁體）。
- keywords：10–20 個繁體中文關鍵字，包含同義詞與常見說法（例如「牛肉麵」「牛肉面」不必重複，但「牛膝」「牛筋」「台北美食」這類要有）。使用者的備註也要納入。
- todo：照片上沒有、但值得之後上網查的資訊，例如「店名」「地址」「營業時間」。
- 使用者的備註說明他為什麼收藏，請一併參考來判斷重點。`;

const OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["category", "title", "summary", "fields", "ocr_text", "keywords", "todo"],
  properties: {
    category: { type: "string", enum: CATEGORIES },
    title: { type: "string" },
    summary: { type: "string" },
    fields: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "value"],
        properties: { name: { type: "string" }, value: { type: "string" } },
      },
    },
    ocr_text: { type: "string" },
    keywords: { type: "array", items: { type: "string" } },
    todo: { type: "array", items: { type: "string" } },
  },
};

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
}

const anthropic = new Anthropic(); // 讀取 ANTHROPIC_API_KEY

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "只接受 POST" }, 405);

  // 只有成員名單上的帳號可以用（避免別人拿你的 Key 去辨識）
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
  });
  const { data: isMember, error: memberErr } = await supabase.rpc("is_member");
  if (memberErr || !isMember) return json({ error: "請先登入成員帳號" }, 401);

  let body: { image?: string; note?: string; model?: string };
  try { body = await req.json(); } catch { return json({ error: "格式錯誤" }, 400); }
  if (!body.image) return json({ error: "沒有收到照片" }, 400);
  const model = MODELS.includes(body.model ?? "") ? body.model! : MODELS[0];
  const note = (body.note ?? "").trim();

  // deno-lint-ignore no-explicit-any
  const params: any = {
    model,
    max_tokens: 8000,
    output_config: { effort: "low", format: { type: "json_schema", schema: OUTPUT_SCHEMA } },
    system: SYSTEM_PROMPT,
    messages: [{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: body.image } },
        { type: "text", text: note ? `使用者的備註：「${note}」\n請整理這張照片。` : "使用者沒有留備註。請整理這張照片。" },
      ],
    }],
  };
  if (!model.startsWith("claude-haiku")) {
    params.betas = ["server-side-fallback-2026-07-01"];
    params.fallbacks = "default";
  }

  try {
    const res = await anthropic.beta.messages.create(params);
    if (res.stop_reason === "refusal") return json({ error: "AI 拒絕處理這張照片，請手動填寫" }, 422);
    if (res.stop_reason === "max_tokens") return json({ error: "AI 回覆太長被截斷，請重新辨識" }, 502);
    const text = res.content.filter((b: { type: string }) => b.type === "text").map((b: { text: string }) => b.text).join("");
    return json(JSON.parse(text));
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) return json({ error: "AI 忙碌中，請稍後再試" }, 429);
    if (err instanceof Anthropic.AuthenticationError) return json({ error: "伺服器的 Claude API Key 無效" }, 500);
    if (err instanceof Anthropic.APIError) return json({ error: `AI 服務錯誤（${err.status}）` }, 502);
    console.error(err);
    return json({ error: "辨識失敗" }, 500);
  }
});
