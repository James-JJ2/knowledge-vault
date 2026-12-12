"""
知識情報記憶庫：掃描機器人（PC 補全）範例

做的事：
  1. 用機器人帳號登入 Supabase
  2. 抓出狀態是「初步辨識」(draft) 的卡
  3. 交給 enrich(card)（換成你調好的查詢、文字清洗邏輯）
  4. 把補全資訊寫回「補全資訊」欄，不覆蓋原始辨識和備註，並記錄補全者是機器人
  5. 補完標「已補全」(enriched)，查不到標「需確認」(needs_check)

安裝：  pip install requests
設定（環境變數，或直接改下面的預設值）：
  KV_SUPABASE_URL   例如 https://xxxx.supabase.co
  KV_SUPABASE_KEY   公開金鑰（anon / publishable key），和 App 設定裡填的一樣
  KV_BOT_EMAIL      機器人帳號 Email（要先加進 members 成員名單）
  KV_BOT_PASSWORD   機器人帳號密碼
執行：  python enrich_example.py            # 只看會補什麼，不寫回
        python enrich_example.py --write    # 真的寫回
"""
import os
import sys
from datetime import datetime, timezone

import requests

SUPABASE_URL = os.environ.get("KV_SUPABASE_URL", "").rstrip("/")
SUPABASE_KEY = os.environ.get("KV_SUPABASE_KEY", "")
BOT_EMAIL = os.environ.get("KV_BOT_EMAIL", "")
BOT_PASSWORD = os.environ.get("KV_BOT_PASSWORD", "")
BOT_NAME = "機器人"
TIMEOUT = 30


def login() -> str:
    r = requests.post(
        f"{SUPABASE_URL}/auth/v1/token?grant_type=password",
        headers={"apikey": SUPABASE_KEY},
        json={"email": BOT_EMAIL, "password": BOT_PASSWORD},
        timeout=TIMEOUT,
    )
    r.raise_for_status()
    return r.json()["access_token"]


def headers(token: str) -> dict:
    return {
        "apikey": SUPABASE_KEY,
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
        "Prefer": "return=representation",
    }


def fetch_drafts(token: str, limit: int = 50) -> list:
    r = requests.get(
        f"{SUPABASE_URL}/rest/v1/cards",
        headers=headers(token),
        params={
            "status": "eq.draft",
            "select": "id,title,category,summary,fields,ocr_text,keywords,todo,note,enrichment",
            "order": "created_at.asc",
            "limit": str(limit),
        },
        timeout=TIMEOUT,
    )
    r.raise_for_status()
    return r.json()


def save(token: str, card_id: str, enrichment: str, links: list, found: bool) -> None:
    r = requests.patch(
        f"{SUPABASE_URL}/rest/v1/cards",
        headers=headers(token),
        params={"id": f"eq.{card_id}"},
        json={
            "enrichment": enrichment,
            "enrichment_links": links,
            "enriched_by": BOT_NAME,
            "enriched_at": datetime.now(timezone.utc).isoformat(),
            "status": "enriched" if found else "needs_check",
        },
        timeout=TIMEOUT,
    )
    r.raise_for_status()


def enrich(card: dict) -> tuple[str, list, bool]:
    """
    換成你自己的補全邏輯。
    card 內容：title、category、summary、fields（[{name, value}]）、ocr_text、keywords、todo（待補全項目）、note
    回傳：(補全文字, 相關連結清單, 是否查到)
    """
    fields = {f["name"]: f["value"] for f in card.get("fields") or []}
    todo = card.get("todo") or []
    name = fields.get("店名") or card.get("title", "")

    # 範例：這裡只示範格式。實際上可以呼叫搜尋 API、地圖 API，或你調好的文字清洗程式。
    lines = []
    links = []
    if name:
        links.append("https://www.google.com/maps/search/?api=1&query=" + requests.utils.quote(name))
    for item in todo:
        lines.append(f"{item}：（待查）")
    found = False  # 真的查到資料時改成 True
    return "\n".join(lines), links, found


def main() -> None:
    write = "--write" in sys.argv
    if not (SUPABASE_URL and SUPABASE_KEY and BOT_EMAIL and BOT_PASSWORD):
        sys.exit("請先設定 KV_SUPABASE_URL、KV_SUPABASE_KEY、KV_BOT_EMAIL、KV_BOT_PASSWORD")
    token = login()
    cards = fetch_drafts(token)
    print(f"找到 {len(cards)} 張「初步辨識」的卡")
    for card in cards:
        text, links, found = enrich(card)
        print(f"- {card['title']} → {'已補全' if found else '需確認'}")
        if text:
            print("  " + text.replace("\n", "\n  "))
        if write:
            save(token, card["id"], text, links, found)
    if not write:
        print("（試跑模式，沒有寫回。加 --write 才會寫回）")


if __name__ == "__main__":
    main()
