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
// YouBike：新北市資料開放平臺「公共自行車租賃系統(YouBike2.0)」（政府資料開放授權條款第1版，每5分鐘更新）
// 只抓鶯歌區站點，Worker 代理＋180秒快取全站共用，不耗 TDX 額度。
const YOUBIKE_API = "https://data.ntpc.gov.tw/api/datasets/010e5b15-3823-4b20-b401-b1cf000550c5/json";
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
let tokenPromise = null;
// 所有外部 fetch 都要有逾時：TDX 卡住時不能讓使用者無限等
async function fetchTimeout(url, opts = {}, ms = 6000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctrl.signal }); }
  finally { clearTimeout(timer); }
}
// 逾時要蓋到讀完內容：只蓋標頭的話，TDX 內容卡住還是會無限等
async function fetchJsonTimeout(url, opts = {}, ms = 6000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    if (!res.ok) return { ok: false, status: res.status, data: null };
    return { ok: true, status: res.status, data: await res.json() };
  } finally { clearTimeout(timer); }
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

async function getToken(env, timeoutMs = 4000) {
  const now = Date.now();
  if (tokenCache.token && now < tokenCache.expiresAt - 60000) return tokenCache.token;
  if (tokenPromise) return tokenPromise; // 平行查詢共用同一次取 token，不重打
  tokenPromise = (async () => {
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: String(env.TDX_CLIENT_ID).trim(),
      client_secret: String(env.TDX_CLIENT_SECRET).trim(),
    });
    const res = await fetchJsonTimeout(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    }, timeoutMs);
    if (!res.ok) throw new Error(`TDX token ${res.status}`);
    const data = res.data;
    tokenCache = {
      token: data.access_token,
      expiresAt: Date.now() + (data.expires_in || 86400) * 1000,
    };
    return tokenCache.token;
  })();
  try { return await tokenPromise; } finally { tokenPromise = null; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tdxGet(env, path, opts = {}) {
  // TDX 每分鐘次數有限：429（限流）與 5xx 退避重試，避免整支 API 直接 502。
  // 每支 fetch 有逾時、整體有 deadline，卡住就快速失敗走備援，不讓使用者等超過約8秒。
  const deadline = opts.deadline || (Date.now() + 12000);
  const maxRetries = opts.retries ?? 2;
  for (let attempt = 0; ; attempt++) {
    const remain = deadline - Date.now();
    if (remain < 800) throw new Error("TDX timeout");
    const token = await getToken(env, Math.min(4000, remain));
    const res = await fetchJsonTimeout(`${API_BASE}${path}`, {
      headers: { authorization: `Bearer ${token}`, "accept-encoding": "gzip" },
    }, Math.min(opts.timeoutMs || 6000, Math.max(800, deadline - Date.now())));
    if (res.ok) return res.data;
    if (res.status === 401 && attempt === 0 && deadline - Date.now() > 2000) {
      tokenCache = { token: null, expiresAt: 0 };
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
      const wait = attempt === 0 ? 700 : 1400;
      if (deadline - Date.now() < wait + 1500) throw new Error(`TDX ${res.status}`);
      await sleep(wait);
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
async function odTimetable(env, ctx, origin, dest, date, direction, dayOffset, opts = {}) {
  const path = `/v2/Rail/TRA/DailyTimetable/OD/${origin}/to/${dest}/${date}?$format=JSON`;
  const cache = caches.default;
  const key = new Request(`https://yingge-cache.local/od/${origin}/${dest}/${date}`);
  let rows = null, cached = false;
  const hit = await cache.match(key);
  if (hit) { try { rows = await hit.json(); cached = true; } catch(e) {} }
  if (!rows) {
    rows = await tdxGet(env, path, opts);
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
  const deadline = Date.now() + 7000; // 整支 /api/train 上限約7秒，逾時快速走備援
  const q = { deadline, timeoutMs: 3500, retries: 1 };
  let partial = false;
  // 兩站即時看板平行查（原本循序，TDX 慢時時間直接疊加）；單站失敗不整支 502
  const liveByStation = {};
  const liveFailed = {};
  let dataUpdatedAt = null;
  await Promise.all(TRAIN_STATIONS.map(async (st) => {
    let rows = [];
    try {
      rows = await tdxGet(env, `/v2/Rail/TRA/LiveBoard/Station/${st.id}?$format=JSON`, q);
    } catch (e) { partial = true; liveFailed[st.id] = true; }
    for (const r of Array.isArray(rows) ? rows : []) {
      const t = r.UpdateTime || r.SrcUpdateTime || "";
      if (t && (!dataUpdatedAt || t > dataUpdatedAt)) dataUpdatedAt = t;
    }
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
  }));
  // 時刻表補班：一律平行查（多數命中6小時快取，幾乎不打 TDX）。
  // 不能只在即時看板不足2班時才補：看板偶爾回「下一班正常、再下一班跳到3小時後」
  // 的異常組合，班數夠卻漏掉中間多班；一律與時刻表合併，中間班次以「表定」補齊。
  const schedByStation = {};
  const schedFailed = {};
  const schedOk = {}; // schedOk[stationId][direction] = 該方向時刻表是否完整取得（主目的地＋跳空時補查的短程終點）
  // 即時看板本身是否需要時刻表補班：不足2班、跳空>2小時、或下一班太遠。
  // 時刻表查不到時，只有真的需要補班的方向才標不完整；看板已完整時不因補班失敗嚇使用者。
  const needFill = {};
  for (const st of TRAIN_STATIONS) {
    needFill[st.id] = {};
    for (const dir of ["北上", "南下"]) {
      const d = liveByStation[st.id].filter(t => t.direction === dir)
        .map(t => (depMins(t.departure) ?? 0) + (t.delay || 0) - now.mins)
        .filter(x => x >= -3).sort((a, b) => a - b);
      needFill[st.id][dir] = d.length < 2 || (d[1] - d[0]) > 120 || d[0] > 120;
    }
  }
  // 時刻表循序查（多數命中6小時快取幾乎即時）：平行打4支會撞 TDX 每分鐘限流，
  // 連即時看板一起失敗；需要補班的方向優先查，補班失敗不重試。
  const schedJobs = [];
  for (const st of TRAIN_STATIONS) {
    schedByStation[st.id] = [];
    schedOk[st.id] = { "北上": false, "南下": false };
    for (const [dest, dir] of [["1000", "北上"], ["1100", "南下"]]) schedJobs.push([st, dest, dir]);
  }
  schedJobs.sort((a, b) => (needFill[b[0].id][b[2]] ? 1 : 0) - (needFill[a[0].id][a[2]] ? 1 : 0));
  for (const [st, dest, dir] of schedJobs) {
    try {
      const r = await odTimetable(env, ctx, st.id, dest, now.date, dir, 0, { ...q, retries: 0 });
      schedByStation[st.id].push(...r.trains);
      schedOk[st.id][dir] = true;
    } catch (e) { if (needFill[st.id][dir]) { partial = true; schedFailed[st.id] = true; } }
  }
  const stations = [];
  let gapSuspect = false;
  for (const st of TRAIN_STATIONS) {
    const sched = schedByStation[st.id];
    let stationFailed = !!liveFailed[st.id] || !!schedFailed[st.id];
    const mergePick = (extra) => {
      const byKey = new Map();
      for (const t of [...sched, ...extra, ...liveByStation[st.id]]) byKey.set(`${t.dayOffset}|${t.trainNo}|${t.departure}`, t);
      const upcoming = [...byKey.values()].map(t => {
        const dm = depMins(t.departure);
        let diff = dm === null ? null : (t.dayOffset*1440 + dm + (t.delay||0)) - now.mins;
        if (diff !== null && diff < -720 && dm < 180) diff += 1440;
        return { ...t, _diff: diff };
      }).filter(t => t._diff !== null && t._diff >= -3 && t._diff < 1080).sort((a,b) => a._diff - b._diff);
      const picked = [];
      for (const dir of ["北上","南下"]) picked.push(...upcoming.filter(t => t.direction === dir).slice(0,2));
      return picked;
    };
    let picked = mergePick([]);
    // 連續性檢查：白天時段同方向前兩班跳空超過2小時，代表可能漏班。
    // 先補查短程終點時刻表（北上往樹林、南下往桃園/內壢）填補；補齊後仍跳空且
    // 時刻表完整取得，代表時刻表本身就沒中間班次（真跳空）；時刻表沒拿完整則標
    // 不完整，且不讓這份異常資料覆蓋上一份完整快取（見 fetch 處理 gapSuspect）。
    const gapDirs = (list) => ["北上", "南下"].filter((dir) => {
      const d = list.filter(t => t.direction === dir);
      if (d.length >= 2) return d[0].dayOffset === 0 && (depMins(d[0].departure) ?? 0) >= 300 && (d[1]._diff - d[0]._diff) > 120;
      if (d.length === 1) return now.mins >= 300 && now.mins < 21 * 60 && d[0]._diff > 120;
      return now.mins >= 300 && now.mins < 21 * 60;
    });
    let suspectDirs = gapDirs(picked);
    const extraChecked = new Set();
    if (suspectDirs.length && deadline - Date.now() > 2500) {
      suspectDirs.forEach((dir) => extraChecked.add(dir));
      const extraDests = { "北上": ["1040"], "南下": ["1080", "1090"] };
      const extra = [];
      for (const dir of suspectDirs) for (const dest of extraDests[dir]) {
        try { extra.push(...(await odTimetable(env, ctx, st.id, dest, now.date, dir, 0, { ...q, retries: 0 })).trains); }
        catch (e) { schedOk[st.id][dir] = false; partial = true; schedFailed[st.id] = true; }
      }
      if (extra.length) { schedByStation[st.id].push(...extra); picked = mergePick([]); }
      suspectDirs = gapDirs(picked).filter((dir) => !schedOk[st.id][dir] || !extraChecked.has(dir));
    } else {
      suspectDirs = suspectDirs.filter((dir) => !schedOk[st.id][dir] || !extraChecked.has(dir));
    }
    if (suspectDirs.length) { partial = true; stationFailed = true; gapSuspect = true; }
    if (now.mins >= 21*60 && picked.length < 4 && deadline - Date.now() > 2500) {
      const extra = [];
      await Promise.all([["1000", "北上"], ["1100", "南下"]].map(async ([dest, dir]) => {
        try { extra.push(...(await odTimetable(env, ctx, st.id, dest, now.tomorrow, dir, 1, { ...q, retries: 0 })).trains); }
        catch (e) { partial = true; stationFailed = true; }
      }));
      if (extra.length) picked = mergePick(extra);
    }
    const status = picked.length ? (stationFailed ? "partial" : "ok") : (stationFailed ? "unavailable" : "no_service");
    if (status === "unavailable") partial = true;
    stations.push({ id: st.id, name: st.name, status, partial: stationFailed, trains: picked.map(({_diff, ...t}) => t) });
  }
  return { ok: true, partial, gapSuspect, source: "臺鐵即時看板＋每日時刻表", dataUpdatedAt, updatedAt: new Date().toISOString(), stations };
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
  // date=tomorrow：22:00後查明天清晨前3班用；只接受 today/tomorrow，不開放任意日期
  const date = url.searchParams.get("date") === "tomorrow" ? now.tomorrow : now.date;
  const byKey = new Map(); let okCount = 0;
  for (const dest of dests) {
    try {
      const r = await odTimetable(env, ctx, station, dest, date, direction, date === now.tomorrow ? 1 : 0);
      okCount++;
      for (const t of r.trains) byKey.set(`${t.trainNo}|${t.departure}`, t);
    } catch(e) { /* 單支失敗/限流不擋其他目的地 */ }
  }
  if (!okCount) throw new Error("TDX 429");
  const trains = [...byKey.values()]
    .map(t => ({ trainNo:t.trainNo, trainType:t.trainType, ending:t.ending, departure:t.departure }))
    .sort((a,b) => (depMins(a.departure) ?? 9999) - (depMins(b.departure) ?? 9999));
  // 查得到請求卻一班都沒有（北上時刻表曾空白）：視為資料暫時無法取得，不回空白時刻表
  if (!trains.length) return { ok:false, status:"unavailable", error:"timetable_unavailable", message:"時刻表資料暫時無法取得，請稍後再試", date, station:st.name, direction, partial:true, count:0, trains:[] };
  return { ok:true, status: okCount < dests.length ? "partial" : "ok", source:"臺鐵每日時刻表", date, station:st.name, direction, partial: okCount < dests.length, count:trains.length, trains };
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
    // 單次查詢成功時，某線沒資料＝當下無即時預估（如清晨未發車），不再逐線補查，
    // 免得每2分鐘多打2支TDX撞限流、整支變慢甚至逾時。只有單次查詢失敗才逐線查。
    let rows = grouped ? grouped.get(route) : null;
    if (!grouped) {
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
  return { ok: true, partial, mode, source: "新北市公車預估到站", updatedAt: new Date().toISOString(), routes: out };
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
    const detail = (Array.isArray(r.Stops) ? r.Stops : [])
      .slice()
      .sort((a, b) => (a.StopSequence || 0) - (b.StopSequence || 0))
      .map((st) => ({ name: zh(st.StopName), uid: st.StopUID || "", id: st.StopID || "", sequence: st.StopSequence || 0 }))
      .filter((st) => st.name);
    if (!detail.length) continue;
    // 同方向多筆（子路線）取站數最多的一筆
    if (!byDir.has(dir) || detail.length > byDir.get(dir).length) byDir.set(dir, detail);
  }
  const directions = [...byDir.entries()].sort((a, b) => a[0] - b[0]).map(([dir, detail]) => ({
    direction: dir === 0 ? "去程" : dir === 1 ? "返程" : "循環",
    directionCode: dir,
    from: detail[0].name,
    to: detail[detail.length - 1].name,
    stops: detail.map((x) => x.name),
    stopsDetail: detail,
  }));
  return { ok: true, source: city==="Taoyuan" ? "桃園市公車路線站序" : "新北市公車路線站序", updatedAt: new Date().toISOString(), route, directions };
}

// 單一路線即時到站（點開路線才查，120秒快取）
async function handleBusEta(env, url, ctx) {
  const rc = routeCity(url);
  if (!rc) return { ok: false, error: "bad_route", message: "路線不存在" };
  const {route, city} = rc;
  let rows = [], partial = false;
  try { const r = await busEtaRows(env, ctx, city, route); rows = r.rows; partial = r.stale; } catch(e) { rows = []; partial = true; }
  const all = (Array.isArray(rows) ? rows : []).map((r) => ({
    stop: zh(r.StopName),
    uid: r.StopUID || "",
    id: r.StopID || "",
    direction: r.Direction === 0 ? "去程" : r.Direction === 1 ? "返程" : "循環",
    directionCode: typeof r.Direction === "number" ? r.Direction : 0,
    sequence: r.StopSequence || 0,
    minutes: typeof r.EstimateTime === "number" ? Math.max(0, Math.round(r.EstimateTime / 60)) : null,
    status: typeof r.StopStatus === "number" ? r.StopStatus : null,
    nextBusTime: normTime(r.NextBusTime),
    plate: r.PlateNumb || "",
  })).filter((x) => x.stop);
  // 有即時預估的排前面給摘要用；完整清單 stopsAll 給站序逐站對應（含尚未發車/末班已過）
  const stops = all.filter((x) => x.minutes !== null && x.status === 0)
    .sort((a, b) => a.minutes - b.minutes).slice(0, 10);
  const dataUpdatedAt = (Array.isArray(rows) ? rows : []).map(r => r.UpdateTime || r.SrcUpdateTime || "").filter(Boolean).sort().pop() || null;
  return { ok: true, partial, source: city==="Taoyuan" ? "桃園市公車預估到站" : "新北市公車預估到站", dataUpdatedAt, updatedAt: new Date().toISOString(), route, stops, stopsAll: all, total: all.length, liveCount: stops.length };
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

// 主要道路影像串流位址：TDX 路況 CCTV 清單給每支攝影機的 VideoStreamURL（精確主機/路徑），
// 前端先問這裡拿正確位址再直連播放；串流本身官方主機擋資料中心 IP，只能訪客瀏覽器直連。
const CCTV_CODES=["C000238","C000224","C000384","C000222","C000221","C000551","C000552","C000017"];
async function handleCctv(env){
  const filter=CCTV_CODES.map(c=>`CCTVID eq '${c}'`).join(" or ");
  const rows=await tdxGet(env,`/v2/Road/Traffic/CCTV/City/NewTaipei?$filter=${encodeURIComponent(filter)}&$format=JSON`);
  const list=Array.isArray(rows)?rows:(rows&&Array.isArray(rows.CCTVs)?rows.CCTVs:[]);
  const cams={};
  for(const r of list){
    const id=r.CCTVID||r.CctvID||"";
    if(CCTV_CODES.includes(id)) cams[id]={url:r.VideoStreamURL||"",link:r.LinkURL||""};
  }
  return {ok:true,source:"新北市路況攝影機",updatedAt:new Date().toISOString(),count:Object.keys(cams).length,cams};
}

// 鶯歌區 YouBike 即時可借/可還（前端再依鳳鳴車站/鶯桃福德捷運/鳳鳴鳳福鳳祥生活圈分組優先顯示）
async function handleYouBike() {
  const qs = new URLSearchParams({ "$filter": "sarea eq 鶯歌區", "size": "200" });
  const res = await fetch(`${YOUBIKE_API}?${qs}`, {
    headers: { accept: "application/json", "user-agent": "Mozilla/5.0 (yingge-district)" },
  });
  if (!res.ok) throw new Error(`NTPC youbike ${res.status}`);
  const rows = await res.json();
  const stations = (Array.isArray(rows) ? rows : []).map((r) => ({
    sno: r.sno || "",
    name: String(r.sna || "").replace(/^YouBike2\.0E?_/, ""),
    address: r.ar || "",
    borrow: parseInt(r.sbi_quantity, 10) || 0,
    return: parseInt(r.bemp, 10) || 0,
    electric: parseInt(r.eyb_quantity, 10) || 0,
    total: parseInt(r.tot_quantity, 10) || 0,
    active: String(r.act) === "1",
    lat: parseFloat(r.lat) || null,
    lng: parseFloat(r.lng) || null,
    mday: r.mday || "",
  })).filter((x) => x.name && x.lat && x.lng);
  if (!stations.length) throw new Error("NTPC youbike empty");
  const dataUpdatedAt = stations.map(x => x.mday).filter(Boolean).sort().pop() || null;
  return {
    ok: true,
    source: "新北市政府交通局開放資料（YouBike2.0，每5分鐘更新）",
    dataUpdatedAt,
    updatedAt: new Date().toISOString(),
    count: stations.length,
    stations,
  };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // 落地頁無尾斜線一律 301 到有尾斜線版（與 canonical/sitemap 一致，保留 query）
    if (["/fengming-train", "/yingge-train", "/yingge-garbage", "/yingge-youbike", "/yingge-bus"].includes(url.pathname)) {
      return Response.redirect(url.origin + url.pathname + "/" + url.search, 301);
    }
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }
    if (!["/api/train", "/api/train-timetable", "/api/bus", "/api/bus-stops", "/api/bus-eta", "/api/garbage-trucks", "/api/cctv", "/api/youbike"].includes(url.pathname)) {
      return json({ ok: false, error: "not_found" }, 404, { "cache-control": "no-store" });
    }
    // 垃圾車/YouBike 走新北開放資料，不需 TDX 金鑰；邊緣快取全站共用
    if (url.pathname === "/api/garbage-trucks" || url.pathname === "/api/youbike") {
      const isYb = url.pathname === "/api/youbike";
      const cache = caches.default;
      const cacheKey = new Request(url.toString(), { method: "GET" });
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
      try {
        const data = isYb ? await handleYouBike() : await handleGarbageTrucks();
        const res = json(data, 200, { "cache-control": `public, max-age=${isYb ? 180 : CACHE_TTL}` });
        ctx.waitUntil(cache.put(cacheKey, res.clone()));
        return res;
      } catch (e) {
        return json({ ok: false, error: isYb ? "youbike_error" : "garbage_error", message: isYb ? "YouBike 即時資料暫時抓不到，請稍後再試" : "垃圾車即時資料暫時抓不到，請稍後再試或用官方查詢" }, 502,
          { "cache-control": "no-store" });
      }
    }
    if (!env.TDX_CLIENT_ID || !env.TDX_CLIENT_SECRET) {
      return json({
        ok: false,
        error: "tdx_not_configured",
        message: "即時資料暫時無法取得，請稍後再試",
      }, 503, { "cache-control": "no-store" });
    }
    // 邊緣快取：同路徑（含 route 參數）120 秒內共用，不重打 TDX
    const cache = caches.default;
    const cacheKey = new Request(url.toString(), { method: "GET" });
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
    const trainStaleKey = new Request("https://yingge-cache.local/train-last-good");
    try {
      let data = url.pathname === "/api/train" ? await handleTrain(env, ctx)
        : url.pathname === "/api/train-timetable" ? await handleTrainTimetable(env, ctx, url)
        : url.pathname === "/api/bus-stops" ? await handleBusStops(env, url)
        : url.pathname === "/api/bus-eta" ? await handleBusEta(env, url, ctx)
        : url.pathname === "/api/cctv" ? await handleCctv(env)
        : await handleBus(env, url, ctx);
      // 站序快取24小時（路線少變，省TDX額度）、時刻表快取6小時；partial（部分抓取失敗）只快取30秒，讓下次查詢能補齊，不把空白留住
      // 火車全站都抓不到時，先回10分鐘內的上一份好資料並標明較舊，不讓使用者看空白
      // 跳空異常（gapSuspect）或全站無班次：不覆蓋上一份完整快取；
      // 上一份完整且班次還沒過期就先回上一份並標明較舊，否則回本次但標不完整、短快取。
      const trainUsable = (d) => (d.stations || []).some(st => st.trains && st.trains.length);
      if (url.pathname === "/api/train" && (!trainUsable(data) || data.gapSuspect)) {
        const staleHit = await cache.match(trainStaleKey);
        if (staleHit) {
          try {
            const stale = await staleHit.json();
            const nowM = taipeiNow().mins;
            const staleFresh = (stale.stations || []).every(st => (st.trains || []).every(t => {
              const dm = depMins(t.departure);
              return dm === null || (t.dayOffset || 0) > 0 || dm + (t.delay || 0) >= nowM - 3;
            }));
            if (trainUsable(stale) && !stale.gapSuspect && (staleFresh || !trainUsable(data))) {
              data = { ...stale, partial: true, stale: true, message: "即時資料暫時無法取得，以下是稍早的資料，請以台鐵官網為準" };
            }
          } catch (e) {}
        }
      } else if (url.pathname === "/api/train" && trainUsable(data) && !data.partial && !data.gapSuspect) {
        // 只用完整資料更新備援快取，不完整/跳空異常不覆蓋上一份完整資料
        ctx.waitUntil(cache.put(trainStaleKey, new Response(JSON.stringify(data), { headers: { "content-type": "application/json", "cache-control": "public, max-age=600" } })));
      }
      const ttl = data.stale ? 15 : data.partial ? 30 : url.pathname === "/api/bus-stops" ? 86400 : (url.pathname === "/api/train-timetable" || url.pathname === "/api/cctv") ? 21600 : CACHE_TTL;
      const res = json(data, data.ok === false ? 400 : 200, { "cache-control": data.ok === false ? "no-store" : `public, max-age=${ttl}` });
      ctx.waitUntil(cache.put(cacheKey, res.clone()));
      return res;
    } catch (e) {
      if (url.pathname === "/api/train") {
        const staleHit = await cache.match(trainStaleKey).catch(() => null);
        if (staleHit) {
          try {
            const stale = await staleHit.json();
            if ((stale.stations || []).some(st => st.trains && st.trains.length)) {
              return json({ ...stale, partial: true, stale: true, message: "即時資料暫時無法取得，以下是稍早的資料，請以台鐵官網為準" }, 200, { "cache-control": "public, max-age=15" });
            }
          } catch (e2) {}
        }
        return json({ ok: false, error: "train_unavailable", message: "火車即時資料暫時無法取得，請稍後再查或看台鐵官網" }, 502, { "cache-control": "no-store" });
      }
      const m = String(e && e.message || "").match(/(token )?([0-9]{3})/);
      return json({ ok: false, error: "tdx_error", message: "即時資料暫時抓不到，請稍後再試", detail: m ? (m[1] ? "token_" : "api_") + m[2] : String(e && e.name || "unknown") }, 502,
        { "cache-control": "no-store" });
    }
  },
};
