/**
 * AnyRouter 自动签到 + 会话获取（Surge 一体版）
 * 登录后刷新页面，验证 /api/user/auth/refresh 的响应再保存账号。
 * ANYROUTER_ACCOUNTS v2：保存刷新 Cookie、会话 ID 与原始 UA；访问令牌只留在内存。
 * 使用 Surge iOS 5.9+ / Mac 5.5+。
 */

const BASE = "https://anyrouter.top";
const ACCOUNTS_KEY = "ANYROUTER_ACCOUNTS";
const MAX_ACCOUNTS = 10;
const REQUEST_TIMEOUT = 4;
const REFRESH_PATH = "/api/user/auth/refresh";
const CHECKIN_PATH = "/api/user/checkin";
const WAF_MASK = "3000176000856006061501533003690027800375";
const WAF_PERMUTATION = [
  15, 35, 29, 24, 33, 16, 1, 38, 10, 9, 19, 31, 40, 27, 22, 23,
  25, 13, 6, 11, 39, 18, 20, 8, 14, 21, 32, 26, 2, 30, 7, 4, 17,
  5, 3, 28, 34, 37, 12, 36,
];
const secrets = [];

function redact(value) {
  let text = String(value || "");
  for (const secret of secrets) {
    if (!secret) continue;
    for (const variant of [secret, encodeURIComponent(secret)]) text = text.split(variant).join("[已隐藏]");
  }
  return text.replace(/(?:session|new_api_refresh)\s*=\s*[^;\s]+/gi, "凭据=[已隐藏]")
    .replace(/Bearer\s+[^\s;,"<>]+/gi, "Bearer [已隐藏]")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ");
}

function notify(title, subtitle, body) {
  $notification.post(title, subtitle, redact(body));
}

function headerValues(headers, name) {
  const entries = Array.isArray(headers)
    ? headers.map(item => [item.field, item.value]) : Object.entries(headers || {});
  return entries.filter(([key]) => String(key).toLowerCase() === name.toLowerCase())
    .flatMap(([, value]) => Array.isArray(value) ? value.map(String) : [String(value ?? "")]);
}

function positiveId(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validSession(value) {
  return typeof value === "string" && /^[\x21-\x7e]+$/.test(value) && !/[;,"\\]/.test(value);
}

function validUserAgent(value) {
  return typeof value === "string" && !!value.trim() && !/[\r\n\x00]/.test(value);
}

function refreshSessionId(value) {
  return typeof value === "string" ? value.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.[A-Za-z0-9_-]+$/i)?.[1] || "" : "";
}

function validBundle(result, refreshToken) {
  const data = result?.data, sessionId = refreshSessionId(refreshToken);
  return result?.success === true && positiveId(data?.user?.id) && data?.token_type === "Bearer" &&
    typeof data?.access_token === "string" && /^[A-Za-z0-9._~-]+$/.test(data.access_token) &&
    Number.isSafeInteger(data?.access_expires_at) && data.access_expires_at > Date.now() / 1000 &&
    !!sessionId && data?.session?.sid === sessionId && data.session.current === true;
}

function readAccounts() {
  const raw = $persistentStore.read(ACCOUNTS_KEY);
  if (!raw) return [];
  let record;
  try { record = JSON.parse(raw); }
  catch (error) { throw new Error("账号存储不是有效 JSON，请检查 ANYROUTER_ACCOUNTS"); }
  if (![1, 2].includes(record?.version) || !Array.isArray(record.accounts) || record.accounts.length > MAX_ACCOUNTS) {
    throw new Error("账号存储版本或数量无效，请检查 ANYROUTER_ACCOUNTS");
  }
  const seen = new Set();
  for (const account of record.accounts) {
    const credentialValid = account?.refreshToken !== undefined
      ? !!refreshSessionId(account.refreshToken) && refreshSessionId(account.refreshToken) === account.sessionId &&
        (account.browserRefreshToken === undefined || refreshSessionId(account.browserRefreshToken) === account.sessionId)
      : validSession(account?.session);
    if (!account || !positiveId(account.id) || !credentialValid || !validUserAgent(account.userAgent) || seen.has(account.id)) {
      throw new Error("账号存储包含无效或重复账号，请检查 ANYROUTER_ACCOUNTS");
    }
    seen.add(account.id);
  }
  return record.accounts;
}

function capture() {
  if (!/^https:\/\/anyrouter\.top\/api\/user\/auth\/refresh(?:\?.*)?$/i.test($request.url || "") ||
      String($request.method || "").toUpperCase() !== "POST" || typeof $response === "undefined") return;
  let result;
  try {
    if (Number($response.status ?? $response.statusCode) !== 200) return;
    result = JSON.parse($response.body);
  } catch (error) { return; }
  const jar = {};
  mergeCookies(jar, $response.headers);
  const browserRefreshToken = jar.new_api_refresh;
  const agents = headerValues($request.headers, "User-Agent");
  if (!validBundle(result, browserRefreshToken) || agents.length !== 1 || !validUserAgent(agents[0])) return;
  const id = result.data.user.id, sessionId = result.data.session.sid;
  secrets.push(browserRefreshToken, result.data.access_token);
  const userAgent = agents[0].trim();
  const accounts = readAccounts();
  const index = accounts.findIndex(account => account.id === id);
  const previous = accounts[index];
  // 宽限期内重复刷新可返回同一 Cookie；延迟响应不能覆盖 cron 已推进的凭据。
  const refreshToken = previous?.sessionId === sessionId && previous.browserRefreshToken === browserRefreshToken
    ? previous.refreshToken : browserRefreshToken;
  if (index >= 0 && previous.refreshToken === refreshToken && previous.browserRefreshToken === browserRefreshToken && previous.userAgent === userAgent) return;
  const silent = index >= 0 && accounts[index].sessionId === sessionId && accounts[index].userAgent === userAgent;
  const account = { id, refreshToken, browserRefreshToken, sessionId, userAgent };
  if (index >= 0) accounts[index] = account;
  else {
    if (accounts.length >= MAX_ACCOUNTS) throw new Error(`账号存储最多支持 ${MAX_ACCOUNTS} 个账号，请先移除停用账号`);
    accounts.push(account);
  }
  try {
    if (!$persistentStore.write(JSON.stringify({ version: 2, accounts }), ACCOUNTS_KEY)) throw new Error("write failed");
  } catch (error) {
    notify("AnyRouter CK 获取失败", "保存失败", "原会话已保留，请检查持久化存储后重试");
    return;
  }
  if (!silent) notify("AnyRouter CK 获取成功", `账号 ${id}`, "已验证登录并保存新版刷新凭据、User-Agent 和用户 ID");
}

function syncBrowserCookie() {
  if (!/^https:\/\/anyrouter\.top\/api\/user\/auth\/(?:refresh|logout)(?:\?.*)?$/i.test($request.url || "") ||
      String($request.method || "").toUpperCase() !== "POST") return {};
  const cookies = headerValues($request.headers, "Cookie");
  if (cookies.some(value => /[\r\n]/.test(value))) return {};
  const tokens = cookies.flatMap(value => value.split(";")).map(value => value.trim())
    .filter(value => value.startsWith("new_api_refresh=")).map(value => value.slice("new_api_refresh=".length));
  if (tokens.length !== 1 || !refreshSessionId(tokens[0])) return {};
  const account = readAccounts().find(item => item.browserRefreshToken === tokens[0]);
  if (!account || account.refreshToken === tokens[0]) return {};
  const expected = headerValues($request.headers, "X-Auth-Session");
  if (expected.length > 1 || expected.length === 1 && expected[0] !== account.sessionId) return {};
  // 只同步最后一次实际发给浏览器的完整凭据；未知值可能更新，不能覆盖。
  const replace = value => Array.isArray(value) ? value.map(replace) : String(value).replace(
    /(^|;\s*)new_api_refresh=[^;]*/g, `$1new_api_refresh=${account.refreshToken}`);
  const headers = Array.isArray($request.headers)
    ? $request.headers.map(item => String(item.field).toLowerCase() === "cookie" ? { ...item, value: replace(item.value) } : item)
    : Object.fromEntries(Object.entries($request.headers).map(([key, value]) => [key, key.toLowerCase() === "cookie" ? replace(value) : value]));
  return { headers };
}

function http(method, url, headers) {
  const options = {
    url, headers, timeout: REQUEST_TIMEOUT,
    "auto-cookie": false, "auto-redirect": false, "full-header-mode": true,
  };
  if (method === "POST") options.body = "";
  return new Promise((resolve, reject) => {
    $httpClient[method.toLowerCase()](options, (error, response, data) => {
      if (error) {
        const endpoint = url.replace(/^https?:\/\/[^/]+/i, "").split("?")[0];
        const code = error && typeof error === "object" ? error.code : "";
        const message = error && typeof error === "object" ? error.message || error.localizedDescription : error;
        const rawDetail = [code, message].filter(value => value !== undefined && value !== null && String(value).trim())
          .map(String).join(": ") || "网络层未提供错误详情";
        const detail = redact(rawDetail)
          .replace(/\s+/g, " ").slice(0, 160);
        return reject(new Error(`${method} ${endpoint} 网络请求失败：${detail || "网络层未提供错误详情"}；结果未确认`));
      }
      resolve({ status: Number(response?.status ?? response?.statusCode), headers: response?.headers || {}, body: String(data || "") });
    });
  });
}

function responseReason(response) {
  let reason = "";
  try {
    const parsed = JSON.parse(response.body);
    const fields = ["message", "msg", "error_description", "error", "detail", "description", "reason"];
    reason = fields.map(field => parsed?.[field]).find(value => typeof value === "string" && value.trim())?.trim() || "";
    if (reason && ["string", "number"].includes(typeof parsed?.code)) reason += ` (code: ${parsed.code})`;
  } catch (error) {
    const body = String(response.body || "")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
    reason = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
      || body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]
      || body.match(/id=["']challenge-error-text["'][^>]*>([\s\S]*?)<\//i)?.[1]
      || body.replace(/<[^>]*>/g, " ");
    reason = reason.replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'").replace(/\s+/g, " ").trim();
  }
  if (!reason) reason = "响应正文未提供可读原因";
  reason = redact(reason);
  const gateway = redact(headerValues(response.headers, "x-tengine-error")[0]?.trim() || "").slice(0, 48);
  const server = redact(headerValues(response.headers, "server")[0]?.trim() || "").slice(0, 24);
  const metadata = [];
  if (server) metadata.push(`服务器: ${server}`);
  if (gateway && response.status === 403 && /denied by http_custom/i.test(gateway)) {
    metadata.push("ESA 自定义规则拒绝；登录状态未知");
  }
  if (gateway) metadata.push(`x-tengine-error=${gateway}`);
  const suffix = metadata.length ? `（${metadata.join("；")}）` : "";
  const reasonBudget = Math.max(0, 130 - suffix.length);
  return `${reason.slice(0, reasonBudget)}${suffix}`;
}

function parseResponse(response, label) {
  if (response.status !== 200) {
    const reason = responseReason(response);
    if (reason) throw new Error(`${label} HTTP ${response.status || "未知"}：${reason}`);
    if (response.status === 401) throw new Error(`${label} HTTP 401：登录已失效，请重新登录抓取`);
    throw new Error(`${label} HTTP ${response.status || "未知"}`);
  }
  try { return JSON.parse(response.body); }
  catch (error) {
    const reason = responseReason(response);
    throw new Error(`${label} HTTP ${response.status || "未知"}：返回不是 JSON：${reason || "服务端未提供可读原因"}，结果未确认`);
  }
}

function solveChallenge(body) {
  const arg = body.match(/\barg1\s*=\s*['"]([0-9a-f]{40})['"]/i)?.[1];
  const vector = body.match(/\bfor\s*\(\s*var\s+m\s*=\s*\[([^\]]+)\]/)?.[1];
  const positions = vector?.split(",").map(value => Number(value.trim()));
  if (!arg || !positions || positions.length !== WAF_PERMUTATION.length ||
      positions.some((value, index) => value !== WAF_PERMUTATION[index])) {
    throw new Error("动态验证格式已变化，请更新脚本");
  }
  // 只复现已验证的置换 + XOR 变换；不执行服务器下发的混淆 JavaScript。
  const shuffled = WAF_PERMUTATION.map(position => arg[position - 1]).join("");
  let cookie = "";
  for (let index = 0; index < 40; index += 2) {
    cookie += (parseInt(shuffled.slice(index, index + 2), 16) ^ parseInt(WAF_MASK.slice(index, index + 2), 16)).toString(16).padStart(2, "0");
  }
  return cookie;
}

function mergeCookies(jar, headers) {
  for (const header of headerValues(headers, "Set-Cookie")) {
    for (const cookie of header.split(/,(?=\s*[^;,=\s]+\s*=)/)) {
      const parts = cookie.split(";").map(part => part.trim());
      const index = parts[0].indexOf("=");
      if (index < 1) continue;
      const name = parts[0].slice(0, index), value = parts[0].slice(index + 1);
      if (!["new_api_refresh", "acw_tc", "cdn_sec_tc", "acw_sc__v2"].includes(name)) continue;
      const attribute = key => parts.slice(1).find(part => part.toLowerCase().startsWith(`${key}=`))?.slice(key.length + 1);
      const domain = attribute("domain");
      if (domain && domain.toLowerCase().replace(/^\./, "") !== "anyrouter.top") continue;
      const path = attribute("path");
      if (name === "new_api_refresh" && path && REFRESH_PATH !== path && !REFRESH_PATH.startsWith(path.endsWith("/") ? path : `${path}/`)) continue;
      const maxAge = attribute("max-age"), expires = attribute("expires");
      const expired = maxAge !== undefined ? Number(maxAge) <= 0 : expires && Date.parse(expires) <= Date.now();
      if (!value || expired) delete jar[name];
      else if (validSession(value)) jar[name] = value;
    }
  }
}

function persistRefresh(account, refreshToken) {
  if (refreshSessionId(refreshToken) !== account.sessionId) throw new Error("服务端返回了不一致的刷新会话");
  const latest = readAccounts();
  const index = latest.findIndex(item => item.id === account.id);
  if (index < 0) throw new Error(`账号 ${account.id} 已从本地存储移除`);
  if (latest[index].refreshToken === refreshToken) return;
  if (latest[index].refreshToken !== account.refreshToken) throw new Error(`账号 ${account.id} 的刷新凭据已被更新，请重新验证账号`);
  latest[index] = { ...latest[index], refreshToken };
  if (!$persistentStore.write(JSON.stringify({ version: 2, accounts: latest }), ACCOUNTS_KEY)) {
    throw new Error(`账号 ${account.id} 的新刷新凭据保存失败`);
  }
}

async function api(account, auth, method, path) {
  const jar = auth.cookies;
  for (let attempt = 0; attempt < 3; attempt++) {
    const headers = {
      Accept: "application/json, text/plain, */*",
      "User-Agent": account.userAgent,
      Cookie: Object.keys(jar).filter(name => name !== "new_api_refresh" || path === REFRESH_PATH)
        .map(name => `${name}=${jar[name]}`).join("; "),
      "Cache-Control": "no-store", Referer: `${BASE}/profile`,
    };
    if (path === REFRESH_PATH) {
      if (refreshSessionId(jar.new_api_refresh) !== account.sessionId) throw new Error("服务端已清除或更换刷新会话，请重新登录抓取");
      headers["X-Auth-Session"] = account.sessionId;
    } else if (path !== "/api/status") headers.Authorization = `Bearer ${auth.accessToken}`;
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
      headers.Origin = BASE;
    }
    const response = await http(method, `${BASE}${path}`, headers);
    mergeCookies(jar, response.headers);
    secrets.push(jar.new_api_refresh);
    const challenge = [200, 403].includes(response.status) && /<script\b/i.test(response.body) && response.body.includes("acw_sc__v2");
    if (!challenge) return response;
    if (attempt === 2) {
      const reason = responseReason(response) || "服务端未提供可读原因";
      throw new Error(`动态验证失败：重试已达上限（HTTP ${response.status || "未知"}；${reason}）`);
    }
    try { jar.acw_sc__v2 = solveChallenge(response.body); }
    catch (error) {
      const reason = responseReason(response) || "服务端未提供可读原因";
      throw new Error(`动态验证格式异常（HTTP ${response.status || "未知"}；${reason}）：${error.message}`);
    }
  }
}

async function quotaInfo(account, auth, getUnit) {
  const result = parseResponse(await api(account, auth, "GET", "/api/user/self"), "额度查询");
  if (result?.success !== true || result?.data?.id !== account.id) throw new Error("额度查询的登录状态或用户 ID 无效");
  const { quota, used_quota: used } = result.data;
  if (![quota, used, quota + used].every(Number.isSafeInteger) || used < 0) throw new Error("额度字段缺失或格式无效");
  return { remaining: quota, used, unit: await getUnit(account, auth) };
}

function quotaMessage(quota) {
  const money = value => `$${(value / quota.unit).toFixed(2)}`;
  return `剩余额度: ${money(quota.remaining)}｜已用: ${money(quota.used)}｜总额度: ${money(quota.remaining + quota.used)}`;
}

function accountMessage(result) {
  const icon = { success: "✅", repeat: "🟡", failed: "❌" }[result.kind];
  const balance = result.quota ? quotaMessage(result.quota) : result.quotaError ? `额度查询失败: ${result.quotaError}` : "账户额度: 未获取";
  return `${icon} 账号 ${result.id}\n${result.message}\n${balance}`;
}

function totalsMessage(results) {
  const valid = results.filter(result => result.quota);
  if (results.length < 2 || !valid.length) return "";
  const total = valid.reduce((sum, result) => ({ remaining: sum.remaining + result.quota.remaining, used: sum.used + result.quota.used, unit: result.quota.unit }), { remaining: 0, used: 0 });
  if (![total.remaining, total.used, total.remaining + total.used].every(Number.isSafeInteger)) return "\n\n额度合计失败: 数值超出精确计算范围";
  const label = valid.length === results.length ? `${valid.length} 个账号合计` : `${valid.length}/${results.length} 个账号合计（已获取额度）`;
  return `\n\n📊 ${label}\n${quotaMessage(total)}`;
}

async function refreshAuth(account, auth) {
  const response = await api(account, auth, "POST", REFRESH_PATH);
  const result = parseResponse(response, "登录刷新");
  const issued = {};
  mergeCookies(issued, response.headers);
  secrets.push(issued.new_api_refresh, result?.data?.access_token);
  if (!validBundle(result, issued.new_api_refresh) || result.data.user.id !== account.id || result.data.session.sid !== account.sessionId) {
    throw new Error("登录刷新响应或账号身份无效，请重新登录抓取");
  }
  // 刷新令牌会轮换；先保存，再执行任何后续请求，避免下一次使用旧值。
  persistRefresh(account, issued.new_api_refresh);
  auth.accessToken = result.data.access_token;
}

async function checkedToday(account, auth) {
  const result = parseResponse(await api(account, auth, "GET", CHECKIN_PATH), "签到状态");
  if (result?.success !== true || result?.data?.enabled !== true || typeof result.data.stats?.checked_in_today !== "boolean") {
    throw new Error(`签到状态无效或功能未启用${typeof result?.message === "string" ? `：${redact(result.message)}` : ""}`);
  }
  return result.data.stats.checked_in_today;
}

async function checkin(account, auth) {
  if (await checkedToday(account, auth)) return { kind: "repeat", message: "今日已签到" };
  const result = parseResponse(await api(account, auth, "POST", CHECKIN_PATH), "签到");
  if (result?.success !== true) {
    const message = typeof result?.message === "string" ? `：${redact(result.message).slice(0, 180)}` : "";
    if (result?.success === false && await checkedToday(account, auth)) {
      return { kind: "repeat", message: "今日已签到" };
    }
    throw new Error(`签到未成功${message}`);
  }
  const reward = result?.data?.quota_awarded, date = result?.data?.checkin_date;
  const time = typeof date === "string" ? Date.parse(date) : NaN;
  if (!Number.isSafeInteger(reward) || reward < 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) {
    throw new Error("签到响应缺少有效奖励或日期，结果未确认");
  }
  return { kind: "success", reward, message: `签到成功，获得 ${reward} 原始额度` };
}

async function signAccount(account, getUnit) {
  if (!account.refreshToken) throw new Error("网站已改版，请重新登录并刷新页面抓取新版凭据");
  const auth = { cookies: { new_api_refresh: account.refreshToken }, accessToken: "" };
  await refreshAuth(account, auth);
  const signed = await checkin(account, auth);
  try {
    const quota = await quotaInfo(account, auth, getUnit);
    const message = signed.kind === "success" ? `签到成功，获得 $${(signed.reward / quota.unit).toFixed(2)} 额度` : signed.message;
    return { ...signed, message, quota };
  }
  catch (error) { return { ...signed, quotaError: redact(error.message).slice(0, 180) }; }
}

async function cron() {
  const accounts = readAccounts();
  if (!accounts.length) throw new Error("没有已保存账号，请在 Surge 生效的设备上登录并刷新个人页面");
  secrets.push(...accounts.flatMap(account => [account.refreshToken, account.browserRefreshToken, account.session]));
  // 按账号顺序执行，避免多账号同时触发动态验证或形成突发访问。
  const results = [];
  let unitPromise;
  const getUnit = (account, auth) => unitPromise ||= api(account, auth, "GET", "/api/status").then(response => {
    const result = parseResponse(response, "额度配置");
    const unit = result?.data?.quota_per_unit;
    if (result?.success !== true || typeof unit !== "number" || !Number.isFinite(unit) || unit <= 0) throw new Error("额度换算参数缺失或无效");
    return unit;
  });
  for (const account of accounts) {
    try {
      const latest = readAccounts().find(item => item.id === account.id);
      if (!latest) throw new Error(`账号 ${account.id} 已从本地存储移除`);
      secrets.push(latest.refreshToken, latest.browserRefreshToken);
      results.push({ id: account.id, ...await signAccount(latest, getUnit) });
    }
    catch (error) { results.push({ id: account.id, kind: "failed", message: redact(error.message).slice(0, 180) }); }
  }
  const count = kind => results.filter(result => result.kind === kind).length;
  const summary = `成功 ${count("success")}，已签到 ${count("repeat")}，失败 ${count("failed")}`;
  const state = count("failed") === results.length ? "签到失败" : count("success") === results.length ? "签到成功" : "签到完成";
  const text = results.map(accountMessage).join("\n\n") + totalsMessage(results);
  notify(`[AnyRouter] ${state}（${results.length} 个账号）`, summary, text);
}

(async () => {
  const capturing = typeof $request !== "undefined";
  let result = {};
  try {
    if (capturing && typeof $response === "undefined") result = syncBrowserCookie();
    else if (capturing) capture();
    else await cron();
  } catch (error) {
    notify(capturing ? "AnyRouter CK 获取失败" : "AnyRouter 签到失败", "配置或存储错误", error.message);
  } finally {
    $done(result);
  }
})();
