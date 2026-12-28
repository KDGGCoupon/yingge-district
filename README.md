# 鶯歌專區 Yingge District

給鶯歌鄉親的生活查詢站：垃圾車、台鐵、免費新巴士、三鶯捷運。
表頭連 KDGG / PSK / Deals；三站不連回本站（避免稀釋三站 SEO 與品牌）。

## 檔案
- `index.html` — 首頁（四區塊，手機優先）
- `data/garbage-yingge.json` — 鶯歌174清運點（新北環保局開放資料，2026-12-26版）
- `wrangler.toml` — Cloudflare Workers 靜態部署（name=yingge）

## 資料狀態
| 功能 | 狀態 |
|---|---|
| 垃圾車班表/定位/收藏 | ✅ 免金鑰可用 |
| 垃圾車即時位置 | 待 Worker 代理（市府API無CORS） |
| 台鐵時刻 | 連官網查詢；即時看板待 TDX 金鑰 |
| 免費巴士/公車 | 路線+官方班表PDF；即時到站待 TDX 金鑰 |
| 三鶯捷運 | 班距推估明標（TDX不支援新北捷運即時） |

## 本機預覽
`python3 -m http.server 8792 --directory ~/workspace/yingge-district` 開 http://localhost:8792/

## 上線步驟（Huang 本人做，一步一步）
1. GitHub 建空 repo：KDGGCoupon/yingge-district
2. 小幫手一號推文字檔上去
3. Cloudflare 建 Workers 專案 yingge，連 repo 部署
4. 綁自訂網域 yingge.kdggcoupon.com
5. （之後）註冊 TDX 拿金鑰，金鑰放 Worker 後端，串火車/公車即時

## TDX 即時（2026-12-28 串接）
- Worker `src/worker.js`：`/api/train`（鶯歌1070/鳳鳴1075，TDX v2 LiveBoard）、`/api/bus`（F651–F657，TDX v2 新北公車 ETA）
- 金鑰只放 Cloudflare Worker 機密 `TDX_CLIENT_ID` / `TDX_CLIENT_SECRET`，不進 repo；無金鑰回 503 待設定
- 邊緣快取 120 秒共用，保護免費額度；前端按鈕觸發查詢，失敗退回班表/官網
