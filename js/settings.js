// 設定存在這台裝置的 localStorage（不會上傳）
import { DEFAULT_MODEL } from './constants.js';

const KEY = 'kv.settings.v1';

const defaults = {
  mode: 'local',          // 'local' | 'cloud'
  geminiKey: '',          // 本機模式用的 Google Gemini API Key（免費）
  claudeKey: '',          // 選用：Claude API Key（付費），用於電腦上改用 Claude 辨識 / 補全
  provider: 'gemini',     // 卡片詳情預設使用的 AI
  model: DEFAULT_MODEL,
  supabaseUrl: '',
  supabaseAnonKey: '',
  theme: 'auto',          // 'auto' | 'light' | 'dark'
  myName: '',             // 顯示在「誰收藏」的名字，例如「本人」「老婆」
};

export function getSettings() {
  try {
    const s = { ...defaults, ...JSON.parse(localStorage.getItem(KEY) || '{}') };
    // 舊版存的是 Claude 模型，改成 Gemini 預設
    if (!String(s.model).startsWith('gemini')) s.model = DEFAULT_MODEL;
    return s;
  } catch {
    return { ...defaults };
  }
}

export function saveSettings(patch) {
  const next = { ...getSettings(), ...patch };
  localStorage.setItem(KEY, JSON.stringify(next));
  return next;
}
