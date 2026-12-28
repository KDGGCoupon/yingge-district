// 鶯歌專區 TDX 即時資料代理
// 金鑰只讀 Cloudflare Worker 機密環境變數，絕不寫進程式碼/repo：
//   TDX_CLIENT_ID、TDX_CLIENT_SECRET（Huang 本人在 Cloudflare 後台貼上）
// 強快取保護免費額度：邊緣快取 120 秒，全站共用同一份，不分訪客重打 TDX。
const TOKEN_URL = "https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token";
const API_BASE = "https://tdx.transportdata.tw/api/basic";
const CACHE_TTL = 120; // 秒
const TRAIN_STATIONS = [
  { id: "1070", name: "鶯歌站" },
  { id: "1075", name: "鳳鳴站" },
];
const BUS_ROUTES = ["F651", "F652", "F653", "F655", "F656", "F657"];

let tokenCache = { token: null, expiresAt: 0 };

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

async function getToken(env) {
  const now = Date.now();
  if (tokenCache.token && now < tokenCache.expiresAt - 60000) return tokenCache.token;
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: String(env.TDX_CLIENT_ID).trim(),
    client_secret: String(env.TDX_CLIENT_SECRET).trim(),
  });
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) throw new Error(`TDX token ${res.status}`);
  const data = await res.json();
  tokenCache = {
    token: data.access_token,
    expiresAt: now + (data.expires_in || 86400) * 1000,
  };
  return tokenCache.token;
}

async function tdxGet(env, path) {
  const token = await getToken(env);
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { authorization: `Bearer ${token}`, "accept-encoding": "gzip" },
  });
  if (res.status === 401) { // token 可能失效，清掉重取一次
    tokenCache = { token: null, expiresAt: 0 };
    const token2 = await getToken(env);
    const res2 = await fetch(`${API_BASE}${path}`, {
      headers: { authorization: `Bearer ${token2}`, "accept-encoding": "gzip" },
    });
    if (!res2.ok) throw new Error(`TDX ${res2.status}`);
    return res2.json();
  }
  if (!res.ok) throw new Error(`TDX ${res.status}`);
  return res.json();
}

function zh(v) { return (v && (v.Zh_tw || v.Zh_TW)) || ""; }

async function handleTrain(env) {
  const stations = [];
  for (const st of TRAIN_STATIONS) {
    // TDX v2 臺鐵車站即時看板
    const rows = await tdxGet(env, `/v2/Rail/TRA/LiveBoard/Station/${st.id}?$format=JSON`);
    const list = (Array.isArray(rows) ? rows : []).map((r) => ({
      trainNo: r.TrainNo || "",
      direction: r.Direction === 0 ? "南下" : r.Direction === 1 ? "北上" : "",
      trainType: zh(r.TrainTypeName),
      ending: zh(r.EndingStationName),
      arrival: r.ScheduledArrivalTime || "",
      departure: r.ScheduledDepartureTime || "",
      delay: typeof r.DelayTime === "number" ? r.DelayTime : 0,
      platform: r.Platform || "",
    })).sort((a, b) => (a.departure || a.arrival).localeCompare(b.departure || b.arrival)).slice(0, 12);
    stations.push({ id: st.id, name: st.name, trains: list });
  }
  return { ok: true, source: "TDX 臺鐵即時看板", updatedAt: new Date().toISOString(), stations };
}

async function handleBus(env, url) {
  const only = url.searchParams.get("route");
  const routes = only && BUS_ROUTES.includes(only) ? [only] : BUS_ROUTES;
  const out = [];
  for (const route of routes) {
    // TDX v2 新北市市區公車預估到站（免費新巴士 F651–F657）
    let rows = [];
    try {
      rows = await tdxGet(env, `/v2/Bus/EstimatedTimeOfArrival/City/NewTaipei/${route}?$format=JSON`);
    } catch (e) {
      rows = [];
    }
    const stops = (Array.isArray(rows) ? rows : [])
      .filter((r) => typeof r.EstimateTime === "number" && r.StopStatus === 0)
      .sort((a, b) => a.EstimateTime - b.EstimateTime)
      .slice(0, 8)
      .map((r) => ({
        stop: zh(r.StopName),
        direction: r.Direction === 0 ? "去程" : r.Direction === 1 ? "返程" : "",
        minutes: Math.round(r.EstimateTime / 60),
      }));
    out.push({ route, stops });
  }
  return { ok: true, source: "TDX 新北市公車預估到站", updatedAt: new Date().toISOString(), routes: out };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }
    if (url.pathname !== "/api/train" && url.pathname !== "/api/bus") {
      return json({ ok: false, error: "not_found" }, 404);
    }
    if (!env.TDX_CLIENT_ID || !env.TDX_CLIENT_SECRET) {
      return json({
        ok: false,
        error: "tdx_not_configured",
        message: "即時資料待設定：TDX 金鑰尚未放入 Cloudflare Worker 機密",
      }, 503, { "cache-control": "no-store" });
    }
    // 邊緣快取：同路徑（含 route 參數）120 秒內共用，不重打 TDX
    const cache = caches.default;
    const cacheKey = new Request(url.toString(), { method: "GET" });
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
    try {
      const data = url.pathname === "/api/train" ? await handleTrain(env) : await handleBus(env, url);
      const res = json(data, 200, { "cache-control": `public, max-age=${CACHE_TTL}` });
      ctx.waitUntil(cache.put(cacheKey, res.clone()));
      return res;
    } catch (e) {
      const m = String(e && e.message || "").match(/(token )?([0-9]{3})/);
      return json({ ok: false, error: "tdx_error", message: "TDX 即時資料暫時抓不到，請稍後再試", detail: m ? (m[1] ? "token_" : "api_") + m[2] : String(e && e.name || "unknown") }, 502,
        { "cache-control": "no-store" });
    }
  },
};
