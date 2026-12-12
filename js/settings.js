// 設定存在這台裝置的 localStorage（不會上傳）
import { DEFAULT_MODEL } from './constants.js';

const KEY = 'kv.settings.v1';

const defaults = {
  mode: 'local',          // 'local' | 'cloud'
  apiKey: '',             // 本機模式用的 Claude API Key
  model: DEFAULT_MODEL,
  supabaseUrl: '',
  supabaseAnonKey: '',
  myName: '',             // 顯示在「誰收藏」的名字，例如「本人」「老婆」
};

export function getSettings() {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(KEY) || '{}') };
  } catch {
    return { ...defaults };
  }
}

export function saveSettings(patch) {
  const next = { ...getSettings(), ...patch };
  localStorage.setItem(KEY, JSON.stringify(next));
  return next;
}
