// 共用常數：分類、狀態、標記、AI 模型

export const CATEGORIES = ['美食', '店家', '旅遊', '交通', '購物', '知識', '其他'];

export const STATUS = {
  pending: '待辨識',
  draft: '初步辨識',
  enriched: '已補全',
  needs_check: '需確認',
};

export const MARKS = {
  want: '想去',
  visited: '去過',
  important: '重要',
};

// 各分類要擷取的重點欄位（給 AI 參考，也用在卡片詳情的「新增欄位」建議）
export const CATEGORY_FIELDS = {
  美食: ['店名', '地址', '電話', '營業時間', '推薦品項', '價格', '出處'],
  店家: ['店名', '地址', '電話', '營業時間', '推薦品項', '價格', '出處'],
  旅遊: ['地點', '景點', '適合季節', '交通方式', '門票'],
  交通: ['路線', '班次', '票價', '轉乘', '生效日期'],
  購物: ['品名', '品牌', '價格', '購買地點', '優惠期限'],
  知識: ['主題', '重點觀點', '出處'],
  其他: [],
};

// Google Gemini 免費額度可用的看圖模型（2026/12 確認）
export const MODELS = [
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash（最準，預設）' },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite（較快，每日額度較多）' },
  { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash-Lite（備用）' },
];
export const DEFAULT_MODEL = 'gemini-3.8-flash';

export const PHOTO_MAX = 1600; // 原圖最長邊
export const THUMB_MAX = 400;  // 縮圖最長邊

// 電腦上重新辨識 / 補全時可以選的 AI
export const PROVIDERS = [
  { id: 'gemini', label: 'Gemini（免費，可查 Google 搜尋與地圖）' },
  { id: 'claude', label: 'Claude（付費，需填 Claude Key）' },
];
export const CLAUDE_MODEL = 'claude-opus-5-5';
