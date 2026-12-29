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
// 垃圾車即時位置：新北市資料開放平臺公開接口（政府資料開放授權條款第1版，每2分鐘更新）
// 該接口 CORS 只允許自家網域，瀏覽器直連會被擋，所以經 Worker 代理＋120秒快取全站共用。
const GARBAGE_API = "https://data.ntpc.gov.tw/api/datasets/28AB4122-60E1-4065-98E5-ABCCB69AACA6/json";
// 主要道路影像（鶯歌8支）：官方串流分佈在 cctvatis3 / cctvatis4 兩台主機，
// 先前前端全部寫死 atis3，掛在 atis4 的路口就播不出來；且瀏覽器跨域直連
// 還可能被 CORS / Referer 檢查擋下（官方站是自家網域所以沒事）。
// 改經 Worker 代理：自動試兩台主機、帶官方 Referer、補 CORS、
// 把播放清單裡的分段網址改寫回本站 /api/cctv/... 同源播放。
const CCTV_CODES = new Set(["C000238","C000224","C000384","C000222","C000221","C000551","C000552","C000017"]);
const CCTV_HOSTS = ["cctvatis3.ntpc.gov.tw", "cctvatis4.ntpc.gov.tw"];
const CCTV_HEADERS = {
  "user-agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36",
  "referer": "https://e.ntpc.gov.tw/layer-info/around",
  "origin": "https://e.ntpc.gov.tw",
  "accept": "*/*",
};

// 一般公車（點開才查站序/即時，快取保護額度）
const GENERAL_ROUTES = {
  NewTaipei: ["702","731","851","917","939副","981","捷運鶯桃福德站-銘傳大學(桃園校區)"],
  Taoyuan: ["103A","265","266","267","5101","L115","L117","T120","T122"],
};
function routeCity(url){
  const route=url.searchParams.get("route")||"";
  const city=url.searchParams.get("city")||"NewTaipei";
  if(BUS_ROUTES.includes(route)) return {route,city:"NewTaipei"};
  if(GENERAL_ROUTES[city] && GENERAL_ROUTES[city].includes(route)) return {route,city};
  return null;
}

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tdxGet(env, path) {
  // TDX 每分鐘次數有限：429（限流）與 5xx 退避重試兩次，避免整支 API 直接 502
  for (let attempt = 0; ; attempt++) {
    const token = await getToken(env);
    const res = await fetch(`${API_BASE}${path}`, {
      headers: { authorization: `Bearer ${token}`, "accept-encoding": "gzip" },
    });
    if (res.ok) return res.json();
    if (res.status === 401 && attempt === 0) { // token 可能失效，清掉重取一次
      tokenCache = { token: null, expiresAt: 0 };
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await sleep(attempt === 0 ? 1300 : 2600);
      continue;
    }
    throw new Error(`TDX ${res.status}`);
  }
}

function zh(v) { return (v && (v.Zh_tw || v.Zh_TW)) || ""; }

function taipeiNow() {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", hour12:false }).formatToParts(new Date());
  const o = Object.fromEntries(parts.map(x=>[x.type,x.value]));
  const date = `${o.year}-${o.month}-${o.day}`;
  const mins = (Number(o.hour)%24)*60 + Number(o.minute);
  const tomorrow = new Date(Date.parse(date+"T00:00:00Z") + 86400000).toISOString().slice(0,10);
  return { date, tomorrow, mins };
}
function normTime(t){const m=String(t||"").match(/(\d{1,2}):(\d{2})/);return m?m[1].padStart(2,"0")+":"+m[2]:""}
function depMins(t) { const m = String(t||"").match(/(\d{1,2}):(\d{2})/); return m ? Number(m[1])*60+Number(m[2]) : null; }

// 每日時刻表補「再下一班」：LiveBoard 只給即將到離站班次。
// 用 OD 時刻表（北上往臺北/板橋、南下往中壢/新竹）補齊，長快取 6 小時省 TDX 額度。
async function odTimetable(env, ctx, origin, dest, date, direction, dayOffset) {
  const path = `/v2/Rail/TRA/DailyTimetable/OD/${origin}/to/${dest}/${date}?$format=JSON`;
  const cache = caches.default;
  const key = new Request(`https://yingge-cache.local/od/${origin}/${dest}/${date}`);
  let rows = null, cached = false;
  const hit = await cache.match(key);
  if (hit) { try { rows = await hit.json(); cached = true; } catch(e) {} }
  if (!rows) {
    rows = await tdxGet(env, path);
    // 空結果不長快取：避免一次異常把時刻表空白 6 小時
    if (ctx && Array.isArray(rows) && rows.length) ctx.waitUntil(cache.put(key, new Response(JSON.stringify(rows), { headers: {"content-type":"application/json", "cache-control":"public, max-age=21600"} })));
  }
  const trains = (Array.isArray(rows) ? rows : []).map(r => {
    const info = r.DailyTrainInfo || r.TrainInfo || {};
    const stop = r.OriginStopTime || {};
    return {
      trainNo: info.TrainNo || "",
      direction,
      trainType: zh(info.TrainTypeName),
      ending: zh(info.EndingStationName),
      arrival: normTime(stop.ArrivalTime),
      departure: normTime(stop.DepartureTime || stop.ArrivalTime),
      delay: 0, platform: "", scheduledOnly: true, dayOffset,
    };
  }).filter(t => t.trainNo && t.departure);
  return { trains, cached };
}

async function handleTrain(env, ctx) {
  const now = taipeiNow();
  let partial = false;
  // 先抓兩站即時看板（2次）；單站看板失敗不整支 502，改靠時刻表補班
  const liveByStation = {};
  for (const st of TRAIN_STATIONS) {
    let rows = [];
    try {
      rows = await tdxGet(env, `/v2/Rail/TRA/LiveBoard/Station/${st.id}?$format=JSON`);
    } catch (e) { partial = true; }
    // 實測 Direction：0=北上（1048往七堵）、1=南下（1283往楊梅），與舊標籤相反，已修正
    liveByStation[st.id] = (Array.isArray(rows) ? rows : []).map((r) => ({
      trainNo: r.TrainNo || "",
      direction: r.Direction === 0 ? "北上" : r.Direction === 1 ? "南下" : "",
      trainType: zh(r.TrainTypeName),
      ending: zh(r.EndingStationName),
      arrival: normTime(r.ScheduledArrivalTime),
      departure: normTime(r.ScheduledDepartureTime || r.ScheduledArrivalTime),
      delay: typeof r.DelayTime === "number" ? r.DelayTime : 0,
      platform: r.Platform || "",
      scheduledOnly: false, dayOffset: 0,
    })).filter(t => t.trainNo && t.departure && t.direction);
  }
  const stations = [];
  for (const st of TRAIN_STATIONS) {
    // 時刻表補「再下一班」：北上往臺北、南下往中壢，今日先行（長快取6小時）
    // TDX 每分鐘次數有限，補班用 allSettled，限流的那支下次查詢自動補齊
    let sched = [], allCached = true;
    // 循序抓（不平行爆打 TDX 限流），單支失敗標 partial、不擋其他方向
    for (const [dest, dir] of [["1000", "北上"], ["1100", "南下"]]) {
      try {
        const r = await odTimetable(env, ctx, st.id, dest, now.date, dir, 0);
        sched.push(...r.trains); if (!r.cached) allCached = false;
      } catch (e) { allCached = false; partial = true; }
    }
    const mergePick = (extra) => {
      const byKey = new Map();
      for (const t of [...sched, ...extra, ...liveByStation[st.id]]) byKey.set(`${t.dayOffset}|${t.trainNo}|${t.departure}`, t);
      const upcoming = [...byKey.values()].map(t => {
        const dm = depMins(t.departure);
        let diff = dm === null ? null : (t.dayOffset*1440 + dm + (t.delay||0)) - now.mins;
        if (diff !== null && diff < -720 && dm < 180) diff += 1440; // 僅凌晨班次視為跨午夜，其餘用明日時刻表
        return { ...t, _diff: diff };
      }).filter(t => t._diff !== null && t._diff >= -3 && t._diff < 1080).sort((a,b) => a._diff - b._diff);
      const picked = [];
      for (const dir of ["北上","南下"]) picked.push(...upcoming.filter(t => t.direction === dir).slice(0,2));
      return picked;
    };
    let picked = mergePick([]);
    // 深夜今日班次不足且今日時刻表已快取時，再補明日時刻表（避免同次請求打太多支被限流）
    if (allCached && now.mins >= 21*60 && picked.length < 4) {
      const extra = [];
      for (const [dest, dir] of [["1000", "北上"], ["1100", "南下"]]) {
        try { extra.push(...(await odTimetable(env, ctx, st.id, dest, now.tomorrow, dir, 1)).trains); }
        catch (e) { partial = true; }
      }
      if (extra.length) picked = mergePick(extra);
    }
    if (!picked.length) partial = true; // 時刻表本應補到次班，空白代表抓取失敗
    stations.push({ id: st.id, name: st.name, trains: picked.map(({_diff, ...t}) => t) });
  }
  return { ok: true, partial, source: "TDX 臺鐵即時看板＋每日時刻表", updatedAt: new Date().toISOString(), stations };
}


// 車站當日時刻表（點開才查）：OD 時刻表多目的地合併去重，涵蓋短程終點班次
// 北上往樹林+臺北、南下往桃園+內壢+中壢；每支 OD 快取6小時（odTimetable 內建）
async function handleTrainTimetable(env, ctx, url) {
  const station = url.searchParams.get("station") || "";
  const dir = url.searchParams.get("dir") || "";
  const st = TRAIN_STATIONS.find(x => x.id === station);
  if (!st || !["north","south"].includes(dir)) return { ok:false, error:"bad_params", message:"車站或方向不存在" };
  const direction = dir === "north" ? "北上" : "南下";
  const dests = dir === "north" ? ["1040","1000"] : ["1080","1090","1100"];
  const now = taipeiNow();
  const byKey = new Map(); let okCount = 0;
  for (const dest of dests) {
    try {
      const r = await odTimetable(env, ctx, station, dest, now.date, direction, 0);
      okCount++;
      for (const t of r.trains) byKey.set(`${t.trainNo}|${t.departure}`, t);
    } catch(e) { /* 單支失敗/限流不擋其他目的地 */ }
  }
  if (!okCount) throw new Error("TDX 429");
  const trains = [...byKey.values()]
    .map(t => ({ trainNo:t.trainNo, trainType:t.trainType, ending:t.ending, departure:t.departure }))
    .sort((a,b) => (depMins(a.departure) ?? 9999) - (depMins(b.departure) ?? 9999));
  return { ok:true, source:"TDX 臺鐵每日時刻表", date:now.date, station:st.name, direction, partial: okCount < dests.length, count:trains.length, trains };
}

// 逐路線到站快取：TDX 免費額度每分鐘次數有限，/api/bus 一次查六線很容易撞限流，
// 最後一線（F657）常被擋。逐線快取 120 秒，失敗時先用上一份好資料（10 分鐘內），
// 下次查詢只重試失敗那線，不六線一起重打 TDX。
async function busEtaRows(env, ctx, city, route) {
  const cache = caches.default;
  const key = new Request(`https://yingge-cache.local/bus-eta/${city}/${encodeURIComponent(route)}`);
  let cached = null;
  const hit = await cache.match(key);
  if (hit) { try { cached = await hit.json(); } catch (e) {} }
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL * 1000) return { rows: cached.rows, stale: false };
  try {
    const rows = await tdxGet(env, `/v2/Bus/EstimatedTimeOfArrival/City/${city}/${encodeURIComponent(route)}?$format=JSON`);
    const payload = { rows: Array.isArray(rows) ? rows : [], fetchedAt: Date.now() };
    if (ctx) ctx.waitUntil(cache.put(key, new Response(JSON.stringify(payload), { headers: { "content-type": "application/json", "cache-control": "public, max-age=600" } })));
    return { rows: payload.rows, stale: false };
  } catch (e) {
    if (cached) return { rows: cached.rows, stale: true };
    throw e;
  }
}

async function handleBus(env, url, ctx) {
  const only = url.searchParams.get("route");
  const routes = only && BUS_ROUTES.includes(only) ? [only] : BUS_ROUTES;
  const out = [];
  let partial = false;
  // 六線先用一次 $filter 查詢（TDX 每分鐘次數有限，逐線查六次必撞限流）；
  // 單次查詢失敗或缺線時，只補查缺的那幾線。
  let grouped = null, mode = "per-route";
  if (routes.length > 1) {
    try {
      const filter = routes.map((r) => `RouteName/Zh_tw eq '${r}'`).join(" or ");
      const rows = await tdxGet(env, `/v2/Bus/EstimatedTimeOfArrival/City/NewTaipei?$filter=${encodeURIComponent(filter)}&$format=JSON`);
      if (Array.isArray(rows) && rows.length) {
        grouped = new Map(routes.map((r) => [r, []]));
        for (const row of rows) {
          const name = zh(row.RouteName);
          if (grouped.has(name)) grouped.get(name).push(row);
        }
        if ([...grouped.values()].some((v) => v.length)) mode = "single";
        else grouped = null;
      }
    } catch (e) { grouped = null; }
  }
  for (const route of routes) {
    // TDX v2 新北市市區公車預估到站（免費新巴士 F651–F657）
    let rows = grouped ? grouped.get(route) : null;
    if (!rows || !rows.length) {
      try {
        const r = await busEtaRows(env, ctx, "NewTaipei", route);
        rows = r.rows; if (r.stale) partial = true;
        if (mode === "single") mode = "single+fill";
      } catch (e) {
        rows = rows || []; partial = true;
      }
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
  return { ok: true, partial, mode, source: "TDX 新北市公車預估到站", updatedAt: new Date().toISOString(), routes: out };
}

// 路線站序（路線圖）：TDX 新北公車 StopOfRoute，站序很少變，快取 6 小時省額度
async function handleBusStops(env, url) {
  const rc = routeCity(url);
  if (!rc) return { ok: false, error: "bad_route", message: "路線不存在" };
  const {route, city} = rc;
  const rows = await tdxGet(env, `/v2/Bus/StopOfRoute/City/${city}/${encodeURIComponent(route)}?$format=JSON`);
  const byDir = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    const dir = typeof r.Direction === "number" ? r.Direction : 0;
    const stops = (Array.isArray(r.Stops) ? r.Stops : [])
      .slice()
      .sort((a, b) => (a.StopSequence || 0) - (b.StopSequence || 0))
      .map((st) => zh(st.StopName))
      .filter(Boolean);
    if (!stops.length) continue;
    // 同方向多筆（子路線）取站數最多的一筆
    if (!byDir.has(dir) || stops.length > byDir.get(dir).length) byDir.set(dir, stops);
  }
  const directions = [...byDir.entries()].sort((a, b) => a[0] - b[0]).map(([dir, stops]) => ({
    direction: dir === 0 ? "去程" : dir === 1 ? "返程" : "循環",
    from: stops[0],
    to: stops[stops.length - 1],
    stops,
  }));
  return { ok: true, source: city==="Taoyuan" ? "TDX 桃園市公車路線站序" : "TDX 新北市公車路線站序", updatedAt: new Date().toISOString(), route, directions };
}

// 單一路線即時到站（點開路線才查，120秒快取）
async function handleBusEta(env, url, ctx) {
  const rc = routeCity(url);
  if (!rc) return { ok: false, error: "bad_route", message: "路線不存在" };
  const {route, city} = rc;
  let rows = [], partial = false;
  try { const r = await busEtaRows(env, ctx, city, route); rows = r.rows; partial = r.stale; } catch(e) { rows = []; partial = true; }
  const stops = (Array.isArray(rows) ? rows : [])
    .filter((r) => typeof r.EstimateTime === "number" && r.StopStatus === 0)
    .sort((a, b) => a.EstimateTime - b.EstimateTime)
    .slice(0, 10)
    .map((r) => ({ stop: zh(r.StopName), direction: r.Direction === 0 ? "去程" : r.Direction === 1 ? "返程" : "", minutes: Math.round(r.EstimateTime / 60) }));
  return { ok: true, partial, source: city==="Taoyuan" ? "TDX 桃園市公車預估到站" : "TDX 新北市公車預估到站", updatedAt: new Date().toISOString(), route, stops };
}

// 鶯歌垃圾車即時位置（只回鶯歌區出勤車輛；深夜可能 0 輛屬正常）
async function handleGarbageTrucks() {
  const qs = new URLSearchParams({ "$filter": "cityname eq 鶯歌區" });
  const res = await fetch(`${GARBAGE_API}?${qs}`, {
    headers: { accept: "application/json", "user-agent": "Mozilla/5.0 (yingge-district)" },
  });
  if (!res.ok) throw new Error(`NTPC garbage ${res.status}`);
  const rows = await res.json();
  const trucks = (Array.isArray(rows) ? rows : []).map((r) => ({
    car: r.car || "",
    lineid: r.lineid || "",
    location: r.location || "",
    time: r.time || "",
    lat: parseFloat(r.latitude) || null,
    lng: parseFloat(r.longitude) || null,
  })).filter((t) => t.location || (t.lat && t.lng));
  return {
    ok: true,
    source: "新北市政府環境保護局開放資料（垃圾清運車輛所在位置，約2分鐘更新）",
    updatedAt: new Date().toISOString(),
    count: trucks.length,
    trucks,
  };
}

// 把播放清單內的分段/子清單網址改寫成本站代理路徑（同源，不再跨域）
function rewritePlaylist(text, code, upstreamUrl) {
  const toProxy = (uri) => {
    try {
      const u = new URL(uri, upstreamUrl);
      if (!CCTV_HOSTS.includes(u.hostname)) return uri;
      return `/api/cctv/${code}/${u.hostname}${u.pathname}${u.search}`;
    } catch (e) { return uri; }
  };
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith("#")) return line.replace(/URI="([^"]+)"/g, (m, uri) => `URI="${toProxy(uri)}"`);
    return toProxy(t);
  }).join("\n");
}

async function fetchCctvUpstream(url) {
  return fetch(url, { headers: CCTV_HEADERS, signal: AbortSignal.timeout(8000), redirect: "follow" });
}

// /api/cctv/<code>/live.m3u8            → 自動找對的主機抓播放清單並改寫
// /api/cctv/<code>/<host>/hls/<code>/…  → 代理分段（.ts）或子清單（.m3u8）
async function handleCctv(request, url) {
  const parts = url.pathname.split("/").filter(Boolean); // ["api","cctv",code,...]
  const code = parts[2] || "";
  if (!CCTV_CODES.has(code)) return json({ ok: false, error: "bad_cctv" }, 404, { "cache-control": "no-store" });
  const cors = { "access-control-allow-origin": "*" };

  if (parts.length === 4 && parts[3] === "live.m3u8") {
    // 兩台主機平行試，哪台回合法播放清單用哪台（掛錯台通常 404/逾時）
    const attempts = CCTV_HOSTS.map(async (host) => {
      const upstream = `https://${host}/hls/${code}/live.m3u8`;
      const res = await fetchCctvUpstream(upstream);
      if (!res.ok) throw new Error(`${host} ${res.status}`);
      const text = await res.text();
      if (!text.includes("#EXTM3U")) throw new Error(`${host} not playlist`);
      return { host, upstream, text };
    });
    try {
      const win = await Promise.any(attempts);
      return new Response(rewritePlaylist(win.text, code, win.upstream), {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl; charset=utf-8", "cache-control": "no-store", "x-cctv-host": win.host, ...cors },
      });
    } catch (e) {
      return json({ ok: false, error: "cctv_unavailable", message: "這支影像暫時抓不到，請點官方頁面看" }, 502, { "cache-control": "no-store", ...cors });
    }
  }

  const host = parts[3] || "";
  const rest = parts.slice(4).join("/");
  if (!CCTV_HOSTS.includes(host) || !rest.startsWith(`hls/${code}/`) || rest.includes("..")) {
    return json({ ok: false, error: "bad_cctv_path" }, 404, { "cache-control": "no-store" });
  }
  const upstream = `https://${host}/${rest}${url.search}`;
  try {
    const res = await fetchCctvUpstream(upstream);
    if (!res.ok) return json({ ok: false, error: "cctv_segment", status: res.status }, 502, { "cache-control": "no-store", ...cors });
    if (rest.endsWith(".m3u8")) {
      const text = await res.text();
      return new Response(rewritePlaylist(text, code, upstream), {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl; charset=utf-8", "cache-control": "no-store", "x-cctv-host": host, ...cors },
      });
    }
    return new Response(res.body, {
      status: 200,
      headers: {
        "content-type": res.headers.get("content-type") || "video/mp2t",
        "cache-control": "public, max-age=60",
        "x-cctv-host": host,
        ...cors,
      },
    });
  } catch (e) {
    return json({ ok: false, error: "cctv_segment_error" }, 502, { "cache-control": "no-store", ...cors });
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }
    // 主要道路影像代理：不需 TDX 金鑰
    if (url.pathname.startsWith("/api/cctv/")) {
      return handleCctv(request, url);
    }
    if (!["/api/train", "/api/train-timetable", "/api/bus", "/api/bus-stops", "/api/bus-eta", "/api/garbage-trucks"].includes(url.pathname)) {
      return json({ ok: false, error: "not_found" }, 404, { "cache-control": "no-store" });
    }
    // 垃圾車走新北開放資料，不需 TDX 金鑰；120秒邊緣快取全站共用
    if (url.pathname === "/api/garbage-trucks") {
      const cache = caches.default;
      const cacheKey = new Request(url.toString(), { method: "GET" });
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
      try {
        const data = await handleGarbageTrucks();
        const res = json(data, 200, { "cache-control": `public, max-age=${CACHE_TTL}` });
        ctx.waitUntil(cache.put(cacheKey, res.clone()));
        return res;
      } catch (e) {
        return json({ ok: false, error: "garbage_error", message: "垃圾車即時資料暫時抓不到，請稍後再試或用官方查詢" }, 502,
          { "cache-control": "no-store" });
      }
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
      const data = url.pathname === "/api/train" ? await handleTrain(env, ctx)
        : url.pathname === "/api/train-timetable" ? await handleTrainTimetable(env, ctx, url)
        : url.pathname === "/api/bus-stops" ? await handleBusStops(env, url)
        : url.pathname === "/api/bus-eta" ? await handleBusEta(env, url, ctx)
        : await handleBus(env, url, ctx);
      // 站序/時刻表快取6小時；partial（部分抓取失敗）只快取30秒，讓下次查詢能補齊，不把空白留住
      const ttl = data.partial ? 30 : (url.pathname === "/api/bus-stops" || url.pathname === "/api/train-timetable") ? 21600 : CACHE_TTL;
      const res = json(data, data.ok === false ? 400 : 200, { "cache-control": data.ok === false ? "no-store" : `public, max-age=${ttl}` });
      ctx.waitUntil(cache.put(cacheKey, res.clone()));
      return res;
    } catch (e) {
      const m = String(e && e.message || "").match(/(token )?([0-9]{3})/);
      return json({ ok: false, error: "tdx_error", message: "TDX 即時資料暫時抓不到，請稍後再試", detail: m ? (m[1] ? "token_" : "api_") + m[2] : String(e && e.name || "unknown") }, 502,
        { "cache-control": "no-store" });
    }
  },
};
