const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const scriptPath = process.env.ANYROUTER_SCRIPT || path.resolve(__dirname, '../Surge/anyrouter.surge.js');
const modulePath = process.env.ANYROUTER_MODULE || path.resolve(__dirname, '../Surge/AnyRouter自动签到.sgmodule');
const source = fs.readFileSync(scriptPath, 'utf8');
const KEY = 'ANYROUTER_ACCOUNTS', BASE = 'https://anyrouter.top';
const REFRESH = '/api/user/auth/refresh', CHECKIN = '/api/user/checkin';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/155.0.0.0 Safari/537.36';
const NOW = Date.UTC(2026, 11, 2, 1, 30);
const sid = id => `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
const token = (id, secret = 'current') => `${sid(id)}.${secret}`;
const account = (id = 123) => ({ id, refreshToken: token(id), browserRefreshToken: token(id), sessionId: sid(id), userAgent: UA });
const ACCOUNT = account();
const stored = (accounts = [ACCOUNT], version = 2) => ({ [KEY]: JSON.stringify({ version, accounts }) });
const WAF = fs.readFileSync(path.resolve(__dirname, 'fixtures/anyrouter-waf.html'), 'utf8').replace(/arg1='[A-F0-9]+'/i, "arg1='152EAAA776AB045C5B3169B48740D76FC4AB7EEB'");
const SOLVED = '6ad4db7e67b3d49d86bfea4476f43eae7da044ce';
const OK = { success: true, message: 'Check-in successful', data: { quota_awarded: 12500000, checkin_date: '2026-12-02' } };
const STATUS = { success: true, data: { quota_per_unit: 500000, checkin_enabled: true, turnstile_check: false } };
const profile = id => ({ success: true, data: { id, username: `test_${id}`, quota: 62500000, used_quota: 25000000 } });
const checkinStatus = (checked = false) => ({ success: true, data: { enabled: true, min_quota: 1000, max_quota: 12500000, stats: { checked_in_today: checked, records: [] } } });
const bundle = (id = 123) => ({ success: true, data: {
  access_token: `access-${id}`, token_type: 'Bearer', access_expires_at: NOW / 1000 + 3600,
  user: { id, username: `test_${id}`, role: 1 },
  session: { sid: sid(id), current: true, login_method: 'github', ip: '192.0.2.1', user_agent: UA, created_at: NOW / 1000 - 100, last_active_at: NOW / 1000, expires_at: NOW / 1000 + 86400 },
} });
const cookieHeader = (id, secret = 'rotated') => `new_api_refresh=${token(id, secret)}; Path=/api/user/auth; HttpOnly; Secure; SameSite=Strict`;
const refreshReply = (id = 123, secret = 'rotated') => ({ status: 200, headers: { 'Set-Cookie': cookieHeader(id, secret) }, body: bundle(id) });
const request = (headers = {}, url = `${BASE}${REFRESH}`) => ({ url, method: 'POST', headers: { Cookie: `new_api_refresh=${token(123, 'previous')}`, 'User-Agent': UA, ...headers } });
const requestId = req => Number((req.headers['X-Auth-Session'] || '').slice(-12)) || Number((req.headers.Authorization || '').replace('Bearer access-', '')) || 123;
function defaultReply(req) {
  const id = requestId(req);
  if (req.url.endsWith(REFRESH)) return refreshReply(id);
  if (req.url.endsWith('/api/status')) return { status: 200, body: STATUS };
  if (req.url.endsWith('/api/user/self')) return { status: 200, body: profile(id) };
  if (req.url.endsWith(CHECKIN)) return { status: 200, body: req.method === 'GET' ? checkinStatus() : OK };
  return { status: 404, body: { success: false, message: 'Obsolete or unexpected endpoint' } };
}
async function run(options = {}) {
  const values = { ...options.store }, requests = [], writes = [], notifications = [], logs = [], doneResults = [];
  let doneCalls = 0, finish, now = options.now ?? NOW;
  const complete = new Promise(resolve => { finish = resolve; });
  const respond = (method, req, callback) => {
    const captured = { method, ...req }; requests.push(captured);
    const reply = options.reply?.({ request: captured, index: requests.length - 1, values }) ?? defaultReply(captured);
    if (options.elapseMs) now += Math.min(options.elapseMs, req.timeout * 1000);
    queueMicrotask(() => callback(reply.error || null, { status: reply.status, headers: reply.headers || {} }, typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body)));
  };
  const context = {
    Date: class extends Date { static now() { return now; } },
    $persistentStore: { read: key => values[key] ?? null, write: (value, key) => {
      writes.push({ key, value }); if (options.throwWrite) throw new Error('disk error');
      if (options.failWrite) return false; values[key] = value; return true;
    } },
    $httpClient: { get: (req, cb) => respond('GET', req, cb), post: (req, cb) => respond('POST', req, cb) },
    $notification: { post: (...args) => notifications.push(args) },
    $done: result => { doneCalls++; doneResults.push(result); finish(); }, console: { log: (...args) => logs.push(args.join(' ')) },
  };
  if (options.request) {
    context.$request = options.request;
    const res = options.response === undefined ? refreshReply(123, 'current') : options.response;
    if (res) context.$response = { ...res, body: typeof res.body === 'string' ? res.body : JSON.stringify(res.body) };
  }
  vm.runInNewContext(source, context, { filename: scriptPath, timeout: 1000 });
  await complete; await new Promise(resolve => setImmediate(resolve)); assert.equal(doneCalls, 1);
  return { values, requests, writes, notifications, logs, doneResults: JSON.parse(JSON.stringify(doneResults)), now, text: notifications.flat().join('\n') };
}

test('capture saves verified refresh credentials without legacy headers or persisting access tokens', async () => {
  const r = await run({ request: request() });
  assert.deepEqual(JSON.parse(r.values[KEY] || 'null'), { version: 2, accounts: [ACCOUNT] });
  assert.equal(r.requests.length, 0); assert.match(r.text, /已验证登录/);
  assert.doesNotMatch(r.values[KEY], /access-123|previous/);
});
test('full-mode response headers silently update a rotating refresh cookie', async () => {
  const response = refreshReply(); response.headers = [{ field: 'sEt-CoOkIe', value: cookieHeader(123) }];
  const r = await run({ store: stored(), request: { ...request(), headers: [{ field: 'uSer-Agent', value: UA }] }, response });
  assert.equal(JSON.parse(r.values[KEY]).accounts[0].refreshToken, token(123, 'rotated'));
  assert.equal(r.notifications.length, 0);
});
test('unchanged captures neither write nor notify', async () => {
  const r = await run({ store: stored(), request: request() });
  assert.equal(r.writes.length, 0); assert.equal(r.notifications.length, 0);
});
test('recapturing one legacy account preserves other accounts', async () => {
  const legacy = { id: 123, session: 'legacy-session', userAgent: UA }, other = { ...legacy, id: 456 };
  const r = await run({ store: stored([legacy, other], 1), request: request() });
  assert.deepEqual(JSON.parse(r.values[KEY]), { version: 2, accounts: [ACCOUNT, other] });
  assert.match(r.text, /已验证登录/);
});
test('capture accepts arbitrary positive server ids', async () => {
  const r = await run({ store: stored(), request: request(), response: refreshReply(7, 'current') });
  assert.deepEqual(JSON.parse(r.values[KEY]).accounts.map(a => a.id), [123, 7]);
});
const invalidBundles = {
  'missing success': { data: bundle().data }, 'business denial': { success: false, data: bundle().data },
  'wrong token type': { success: true, data: { ...bundle().data, token_type: 'Other' } },
  'missing access token': { success: true, data: { ...bundle().data, access_token: '' } },
  'header injection': { success: true, data: { ...bundle().data, access_token: 'bad\r\nvalue' } },
  'expired access token': { success: true, data: { ...bundle().data, access_expires_at: NOW / 1000 - 1 } },
  'invalid id': { success: true, data: { ...bundle().data, user: { id: 0 } } },
  'mismatched session': { success: true, data: { ...bundle().data, session: { ...bundle().data.session, sid: sid(456) } } },
  'not current': { success: true, data: { ...bundle().data, session: { ...bundle().data.session, current: false } } },
};
for (const [name, body] of Object.entries(invalidBundles)) test(`capture rejects ${name} without overwriting credentials`, async () => {
  const before = stored(), r = await run({ store: before, request: request(), response: { ...refreshReply(), body } });
  assert.deepEqual(r.values, before); assert.equal(r.writes.length, 0); assert.equal(r.notifications.length, 0);
});
test('capture rejects missing, foreign, expired and malformed refresh cookies', async () => {
  for (const headers of [{}, { 'Set-Cookie': cookieHeader(456) }, { 'Set-Cookie': `${cookieHeader(123)}; Domain=evil.test` }, { 'Set-Cookie': `${cookieHeader(123)}; Max-Age=0` }, { 'Set-Cookie': 'new_api_refresh=invalid; Path=/api/user/auth' }]) {
    const r = await run({ request: request(), response: { ...refreshReply(), headers } }); assert.equal(r.writes.length, 0);
  }
});
test('capture ignores failed HTTP responses, HTML challenges and missing responses', async () => {
  for (const response of [null, { ...refreshReply(), status: 401 }, { ...refreshReply(), body: WAF }, { ...refreshReply(), body: 'not JSON' }]) {
    const r = await run({ request: request(), response }); assert.equal(r.writes.length, 0); assert.equal(r.notifications.length, 0);
  }
});
test('capture requires exact HTTPS refresh URL, POST and valid UA', async () => {
  for (const url of ['http://anyrouter.top/api/user/auth/refresh', 'https://anyrouter.top.evil.test/api/user/auth/refresh', 'https://anyrouter.top@evil.test/api/user/auth/refresh', `${BASE}${REFRESH}/extra`, `${BASE}/api/user/self`, `${BASE}/profile`]) assert.equal((await run({ request: request({}, url) })).writes.length, 0, url);
  for (const req of [{ ...request(), method: 'GET' }, request({ 'User-Agent': '' }), request({ 'User-Agent': 'bad\r\nvalue' })]) assert.equal((await run({ request: req })).writes.length, 0);
});
test('storage errors cannot produce capture success or replace previous data', async () => {
  for (const option of [{ failWrite: true }, { throwWrite: true }]) {
    const before = stored(), r = await run({ ...option, store: before, request: request(), response: refreshReply() });
    assert.deepEqual(r.values, before); assert.match(r.text, /保存失败/); assert.doesNotMatch(r.text, /获取成功/);
  }
});
test('corrupt, duplicate and invalid configuration is preserved without requests', async () => {
  for (const value of ['{', JSON.stringify({ version: 99, accounts: [ACCOUNT] }), JSON.stringify({ version: 2, accounts: [ACCOUNT, ACCOUNT] }), JSON.stringify({ version: 2, accounts: [{ ...ACCOUNT, sessionId: sid(456) }] })]) {
    const r = await run({ store: { [KEY]: value } }); assert.equal(r.requests.length, 0); assert.equal(r.values[KEY], value); assert.match(r.text, /存储|配置/);
  }
});
test('legacy sessions require recapture without sending obsolete credentials', async () => {
  const before = stored([{ id: 123, session: 'old-cookie', userAgent: UA }], 1), r = await run({ store: before });
  assert.equal(r.requests.length, 0); assert.deepEqual(r.values, before); assert.match(r.text, /改版.*重新登录|新版.*重新.*抓取/);
});
test('cron refreshes identity, checks status and signs in using endpoint-scoped credentials', async () => {
  const r = await run({ store: stored() });
  assert.deepEqual(r.requests.map(q => [q.method, q.url]), [['POST', `${BASE}${REFRESH}`], ['GET', `${BASE}${CHECKIN}`], ['POST', `${BASE}${CHECKIN}`], ['GET', `${BASE}/api/user/self`], ['GET', `${BASE}/api/status`]]);
  assert.equal(r.requests[0].headers.Cookie, `new_api_refresh=${ACCOUNT.refreshToken}`);
  assert.equal(r.requests[0].headers['X-Auth-Session'], ACCOUNT.sessionId); assert.equal(r.requests[0].headers.Authorization, undefined);
  for (const req of r.requests.slice(1, 4)) { assert.equal(req.headers.Authorization, 'Bearer access-123'); assert.doesNotMatch(req.headers.Cookie || '', /new_api_refresh|session=/); }
  assert.equal(r.requests[4].headers.Authorization, undefined);
  for (const req of r.requests) {
    assert.equal(req.headers['New-API-User'], undefined); assert.equal(req.headers['User-Agent'], UA);
    assert.equal(req['auto-cookie'], false); assert.equal(req['auto-redirect'], false); assert.equal(req['full-header-mode'], true); assert.equal(req.timeout, 4);
  }
  assert.equal(r.requests[2].body, ''); assert.match(r.text, /成功 1，已签到 0，失败 0/); assert.match(r.text, /获得 \$25.00/);
});
test('refresh rotation is saved before later requests even if check-in fails', async () => {
  const r = await run({ store: stored(), reply: ({ request: req, values }) => {
    if (req.url.endsWith(CHECKIN)) { assert.equal(JSON.parse(values[KEY]).accounts[0].refreshToken, token(123, 'rotated')); return { status: 503, body: 'maintenance' }; }
  } });
  assert.equal(JSON.parse(r.values[KEY]).accounts[0].refreshToken, token(123, 'rotated')); assert.doesNotMatch(r.values[KEY], /access-123/); assert.match(r.text, /失败 1/);
});
test('storage failure or concurrent recapture stops before checking in', async () => {
  for (const option of [{ failWrite: true }, { throwWrite: true }, { reply: ({ request: req, values }) => { if (req.url.endsWith(REFRESH)) values[KEY] = JSON.stringify({ version: 2, accounts: [{ ...ACCOUNT, refreshToken: token(123, 'new-browser') }] }); } }]) {
    const r = await run({ ...option, store: stored() }); assert.equal(r.requests.length, 1); assert.match(r.text, /失败 1/);
  }
});
test('refresh validates user and session identity before saving or signing', async () => {
  for (const body of [bundle(456), ...Object.values(invalidBundles)]) {
    const before = stored(), r = await run({ store: before, reply: () => ({ ...refreshReply(), body }) });
    assert.equal(r.requests.length, 1); assert.deepEqual(r.values, before); assert.match(r.text, /失败 1/);
  }
});
test('revocation, refresh races and ambiguous refresh timeout stop without retries', async () => {
  for (const response of [{ status: 401, body: { success: false, code: 'AUTH_SESSION_REVOKED' } }, { status: 409, body: { success: false, code: 'AUTH_REFRESH_RACE' } }, { ...refreshReply(), headers: { 'Set-Cookie': `${cookieHeader(123)}; Max-Age=0` } }, { error: 'timeout' }]) {
    const r = await run({ store: stored(), reply: () => response }); assert.equal(r.requests.length, 1); assert.match(r.text, /失败 1/);
  }
});
test('already-checked-in status skips POST and displays the fresh balance', async () => {
  const r = await run({ store: stored(), reply: ({ request: req }) => req.url.endsWith(CHECKIN) ? { status: 200, body: checkinStatus(true) } : undefined });
  assert.equal(r.requests.filter(q => q.method === 'POST' && q.url.endsWith(CHECKIN)).length, 0);
  assert.match(r.text, /成功 0，已签到 1，失败 0/); assert.match(r.text, /今日已签到/); assert.match(r.text, /剩余额度: \$125.00/); assert.doesNotMatch(r.text, /获得/);
});
test('disabled or malformed check-in status prevents POST', async () => {
  for (const body of [{ success: false, message: 'Check-in feature is not enabled' }, { success: true, data: { enabled: false } }, { success: true, data: { enabled: true, stats: {} } }]) {
    const r = await run({ store: stored(), reply: ({ request: req }) => req.url.endsWith(CHECKIN) ? { status: 200, body } : undefined }); assert.equal(r.requests.length, 2); assert.match(r.text, /失败 1/);
  }
});
test('concurrent already-checked-in response requires server confirmation', async () => {
  for (const confirmed of [true, false]) {
    let reads = 0;
    const r = await run({ store: stored(), reply: ({ request: req }) => req.url.endsWith(CHECKIN) ? { status: 200, body: req.method === 'POST' ? { success: false, message: 'Already checked in today' } : checkinStatus(++reads > 1 && confirmed) } : undefined });
    assert.match(r.text, confirmed ? /已签到 1，失败 0/ : /已签到 0，失败 1/);
    assert.equal(r.requests.filter(q => q.method === 'POST' && q.url.endsWith(CHECKIN)).length, 1);
  }
});
for (const [name, response] of Object.entries({
  '401': { status: 401, body: { success: false } }, '403': { status: 403, body: 'Forbidden' }, '429': { status: 429, body: 'Too Many Requests' },
  'HTML': { status: 200, body: '<html>please log in</html>' }, 'denied': { status: 200, body: { success: false, message: '业务拒绝' } },
  'Turnstile': { status: 200, body: { success: false, message: 'Turnstile verification required' } },
  'missing success': { status: 200, body: { data: OK.data } }, 'string success': { status: 200, body: { ...OK, success: 'true' } },
  'missing reward': { status: 200, body: { success: true, message: '' } },
  'negative reward': { status: 200, body: { ...OK, data: { ...OK.data, quota_awarded: -1 } } },
  'string reward': { status: 200, body: { ...OK, data: { ...OK.data, quota_awarded: '12500000' } } },
  'missing date': { status: 200, body: { ...OK, data: { quota_awarded: 1 } } },
  'timeout': { error: 'connection failed' }, 'redirect': { status: 302, headers: { Location: 'https://other.example/' }, body: '' },
})) test(`check-in ${name} is not retried or treated as success`, async () => {
  const r = await run({ store: stored(), reply: ({ request: req }) => req.method === 'POST' && req.url.endsWith(CHECKIN) ? response : undefined });
  assert.equal(r.requests.length, response.status === 200 && response.body?.success === false ? 4 : 3);
  assert.match(r.text, /成功 0，已签到 0，失败 1/); assert.doesNotMatch(r.text, /获得 \$/);
});
test('structured reward succeeds without message including zero quota', async () => {
  const r = await run({ store: stored(), reply: ({ request: req }) => req.method === 'POST' && req.url.endsWith(CHECKIN) ? { status: 200, body: { success: true, data: { ...OK.data, quota_awarded: 0 } } } : undefined });
  assert.match(r.text, /成功 1，已签到 0，失败 0/); assert.match(r.text, /获得 \$0.00/);
});
test('HTTP and JSON errors preserve gateway and business diagnostics', async () => {
  const r = await run({ store: stored(), reply: () => ({ status: 403, headers: { server: 'ESA', 'x-tengine-error': 'denied by http_custom' }, body: '<html><title>Forbidden</title></html>' }) });
  assert.match(r.text, /HTTP 403.*Forbidden/); assert.match(r.text, /x-tengine-error=denied by http_custom/); assert.match(r.text, /ESA 自定义规则拒绝；登录状态未知/);
  const j = await run({ store: stored(), reply: () => ({ status: 401, body: { error: 'session expired', code: 'AUTH_UNAUTHORIZED' } }) }); assert.match(j.text, /session expired.*AUTH_UNAUTHORIZED/);
});
test('network errors expose the new endpoint and underlying code', async () => {
  const r = await run({ store: stored(), reply: () => ({ error: { code: 'ECONNRESET', message: 'connection reset by peer' } }) });
  assert.match(r.text, /POST \/api\/user\/auth\/refresh/); assert.match(r.text, /ECONNRESET: connection reset by peer/);
});
test('real WAF challenge is solved locally without persisting its cookies', async () => {
  const r = await run({ store: stored(), reply: ({ index }) => index === 0 ? { status: 200, headers: [{ field: 'Set-Cookie', value: 'acw_tc=first; Path=/' }, { field: 'set-cookie', value: 'cdn_sec_tc=second; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/' }], body: WAF } : undefined });
  assert.equal(r.requests.length, 6); assert.equal(r.requests[1].method, 'POST'); assert.match(r.requests[1].headers.Cookie, new RegExp(`acw_sc__v2=${SOLVED}`));
  assert.match(r.requests[1].headers.Cookie, /acw_tc=first/); assert.match(r.requests[1].headers.Cookie, /new_api_refresh=/); assert.doesNotMatch(r.values[KEY], /acw_|cdn_sec/); assert.match(r.text, /成功 1/);
});
test('WAF rejection on check-in retries only that request with an empty body', async () => {
  const r = await run({ store: stored(), reply: ({ index }) => index === 2 ? { status: 403, body: WAF } : undefined });
  assert.deepEqual(r.requests.map(q => q.method), ['POST', 'GET', 'POST', 'POST', 'GET', 'GET']); assert.equal(r.requests[3].body, '');
  assert.match(r.requests[3].headers.Cookie, new RegExp(SOLVED)); assert.doesNotMatch(r.requests[3].headers.Cookie, /new_api_refresh/); assert.match(r.text, /成功 1/);
});
test('unsupported or repeated WAF challenges stop with explicit diagnostics', async () => {
  for (const unsupported of [true, false]) {
    const r = await run({ store: stored(), reply: () => ({ status: 403, body: unsupported ? WAF.replace('0xf,0x23', '0x23,0xf') : WAF }) });
    assert.equal(r.requests.length, unsupported ? 1 : 3); assert.match(r.text, /验证.*格式|验证.*失败/); assert.doesNotMatch(r.text, /arg1=/);
  }
});
test('combined Set-Cookie headers preserve expiry commas and drop expired cookies', async () => {
  const r = await run({ store: stored(), reply: ({ index }) => index === 0 ? { status: 403, headers: { 'Set-Cookie': 'acw_tc=valid; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/, cdn_sec_tc=removed; Max-Age=0; Path=/' }, body: WAF } : undefined });
  assert.match(r.requests[1].headers.Cookie, /acw_tc=valid/); assert.doesNotMatch(r.requests[1].headers.Cookie, /cdn_sec_tc/); assert.match(r.text, /成功 1/);
});
test('multiple accounts run sequentially with isolated tokens, UA and WAF jars', async () => {
  const second = { ...account(456), userAgent: 'second-device-UA' };
  const r = await run({ store: stored([ACCOUNT, second]), reply: ({ index }) => index === 0 ? { status: 403, body: WAF } : undefined });
  const start = r.requests.findIndex(q => q.headers['X-Auth-Session'] === sid(456)); assert.equal(start, 6);
  for (const req of r.requests.slice(start)) { assert.equal(req.headers['User-Agent'], second.userAgent); assert.doesNotMatch(req.headers.Cookie || '', /acw_sc|000000000123/); if (req.headers.Authorization) assert.equal(req.headers.Authorization, 'Bearer access-456'); }
  assert.equal(r.requests.filter(q => q.url.endsWith('/api/status')).length, 1); assert.match(r.text, /成功 2，已签到 0，失败 0/);
});
test('a failed account does not prevent other accounts from checking in', async () => {
  const r = await run({ store: stored([ACCOUNT, account(456)]), reply: ({ request: req }) => requestId(req) === 123 ? { status: 401, body: {} } : undefined }); assert.match(r.text, /成功 1，已签到 0，失败 1/);
});
test('empty or excessive configuration sends no requests', async () => {
  for (const store of [{}, stored(Array.from({ length: 11 }, (_, i) => account(i + 1)))]) { const r = await run({ store }); assert.equal(r.requests.length, 0); assert.match(r.text, /登录|存储|配置/); }
});
test('tokens are redacted and legacy Telegram settings send nothing elsewhere', async () => {
  const r = await run({ store: { ...stored(), TG_BOT_TOKEN: 'test-bot-token' }, reply: ({ request: req }) => req.url.endsWith(CHECKIN) ? { status: 403, body: { message: `denied ${token(123)} ${token(123, 'rotated')} Bearer access-123; reference=123456:request-id` } } : undefined });
  const visible = r.text + r.logs.join('\n'); for (const secret of [token(123), token(123, 'rotated'), 'access-123', 'test-bot-token']) assert.equal(visible.includes(secret), false);
  assert.match(r.text, /reference=123456:request-id/); assert.ok(r.requests.every(q => q.url.startsWith(`${BASE}/`)));
});
test('notifications use fresh quota and server conversion for structured rewards', async () => {
  const r = await run({ store: stored(), reply: ({ request: req }) => {
    if (req.url.endsWith('/api/status')) return { status: 200, body: { ...STATUS, data: { quota_per_unit: 100 } } };
    if (req.url.endsWith('/self')) return { status: 200, body: { success: true, data: { id: 123, quota: 12500, used_quota: 5000 } } };
    if (req.method === 'POST' && req.url.endsWith(CHECKIN)) return { status: 200, body: { ...OK, data: { ...OK.data, quota_awarded: 2500 } } };
  } });
  assert.match(r.text, /获得 \$25.00/); assert.match(r.text, /剩余额度: \$125.00｜已用: \$50.00｜总额度: \$175.00/);
});
test('failed or malformed balance does not erase a confirmed check-in or invent dollars', async () => {
  for (const response of [{ status: 401, body: {} }, { error: 'network failed' }, { status: 200, body: profile(456) }, { status: 200, body: { success: true, data: { id: 123, quota: null } } }]) {
    const r = await run({ store: stored(), reply: ({ request: req }) => req.url.endsWith('/self') ? response : undefined });
    assert.match(r.text, /成功 1，已签到 0，失败 0/); assert.match(r.text, /额度查询失败:/); assert.doesNotMatch(r.text, /剩余额度|\$/); assert.match(r.text, /12500000/);
  }
});
test('invalid conversion configuration preserves confirmed check-in and exposes failure', async () => {
  for (const quota_per_unit of [null, 0, '', -1]) {
    const r = await run({ store: stored(), reply: ({ request: req }) => req.url.endsWith('/api/status') ? { status: 200, body: { success: true, data: { quota_per_unit } } } : undefined });
    assert.match(r.text, /成功 1，已签到 0，失败 0/); assert.match(r.text, /额度查询失败:/); assert.doesNotMatch(r.text, /\$|NaN|Infinity/);
  }
});
test('zero and overdrawn balances do not invent credits', async () => {
  for (const quota of [0, -500000]) {
    const r = await run({ store: stored(), reply: ({ request: req }) => req.url.endsWith('/self') ? { status: 200, body: { success: true, data: { id: 123, quota, used_quota: 1000000 } } } : undefined });
    assert.ok(r.text.includes(`剩余额度: $${(quota / 500000).toFixed(2)}｜已用: $2.00`));
  }
});
test('multi-account totals round raw values and exclude unavailable balances', async () => {
  const r = await run({ store: stored([ACCOUNT, account(456), account(789)]), reply: ({ request: req }) => {
    if (req.url.endsWith('/api/status')) return { status: 200, body: { ...STATUS, data: { quota_per_unit: 3 } } };
    if (req.url.endsWith('/self')) return requestId(req) === 789 ? { status: 500, body: '' } : { status: 200, body: { success: true, data: { id: requestId(req), quota: 1, used_quota: 1 } } };
  } });
  assert.match(r.text, /📊 2\/3 个账号合计（已获取额度）\n剩余额度: \$0.67｜已用: \$0.67｜总额度: \$1.33/);
});
test('module captures refresh responses and preserves daily schedule and shared script URL', () => {
  const module = fs.readFileSync(modulePath, 'utf8'), capture = module.split('\n').find(line => line.startsWith('AnyRouter_Capture'));
  assert.match(capture, /type=http-response(?:,|$)/); assert.match(capture, /requires-body=true(?:,|$)/); assert.match(capture, /full-header-mode=true(?:,|$)/);
  const pattern = new RegExp(capture.match(/pattern=([^,]+)/)[1]); assert.equal(pattern.test(`${BASE}${REFRESH}`), true); assert.equal(pattern.test(`${BASE}${REFRESH}?source=profile`), true);
  for (const url of [`${BASE}/api/user/self`, `${BASE}${REFRESH}/extra`, `https://anyrouter.top.evil.test${REFRESH}`, `http://anyrouter.top${REFRESH}`]) assert.equal(pattern.test(url), false, url);
  const cron = module.split('\n').filter(line => /type=cron(?:,|$)/.test(line)); assert.equal(cron.length, 1); assert.match(cron[0], /cronexp="30 9 \* \* \*"/);
  const paths = [...module.matchAll(/script-path=([^,\n]+)/g)].map(m => m[1]); assert.equal(paths.length, 3); assert.ok(paths.every(url => url === paths[0])); assert.match(module, /hostname\s*=\s*%APPEND% anyrouter\.top/);
});
test('module timeout covers ten slow accounts, concurrent status confirmation and WAF retries', async () => {
  const checked = new Set();
  const r = await run({ store: stored(Array.from({ length: 10 }, (_, i) => account(i + 1))), elapseMs: 4000, reply: ({ request: req, index }) => {
    if (index % 3 < 2) return { status: 403, body: WAF };
    if (!req.url.endsWith(CHECKIN)) return;
    if (req.method === 'POST') { checked.add(requestId(req)); return { status: 200, body: { success: false, message: 'Already checked in today' } }; }
    return { status: 200, body: checkinStatus(checked.has(requestId(req))) };
  } });
  assert.equal(r.requests.length, 153); assert.equal(r.now - NOW, 612000); assert.match(r.text, /成功 0，已签到 10，失败 0/);
  const timeoutSeconds = Number(fs.readFileSync(modulePath, 'utf8').match(/timeout=(\d+)(?:,|$)/m)?.[1]); assert.ok(timeoutSeconds * 1000 > r.now - NOW);
});

test('browser refresh after days of cron rotations receives the latest known credential', async () => {
  const cron = await run({ store: stored(), reply: ({ request: req }) => req.url.endsWith(REFRESH) ? refreshReply(123, 'day-three') : undefined });
  assert.equal(JSON.parse(cron.values[KEY]).accounts[0].browserRefreshToken, ACCOUNT.browserRefreshToken);
  const headers = { Cookie: `acw_tc=waf; new_api_refresh=${token(123)}; other=keep`, 'User-Agent': UA, 'X-Auth-Session': sid(123) };
  const browser = await run({ store: cron.values, request: request(headers), response: null });
  assert.deepEqual(browser.doneResults, [{ headers: { ...headers, Cookie: `acw_tc=waf; new_api_refresh=${token(123, 'day-three')}; other=keep` } }]);
  assert.equal(browser.requests.length, 0); assert.equal(browser.writes.length, 0); assert.equal(browser.notifications.length, 0);
  const captured = await run({ store: cron.values, request: request(browser.doneResults[0].headers), response: refreshReply(123, 'browser-next') });
  const saved = JSON.parse(captured.values[KEY]).accounts[0];
  assert.equal(saved.refreshToken, token(123, 'browser-next')); assert.equal(saved.browserRefreshToken, token(123, 'browser-next'));
});
test('request synchronization preserves duplicate full-mode headers and cookie fragments', async () => {
  const headers = [{ field: 'cookie', value: 'acw_tc=waf' }, { field: 'Cookie', value: `other=keep; new_api_refresh=${token(123)}` }, { field: 'User-Agent', value: UA }, { field: 'X-Trace', value: 'one' }, { field: 'X-Trace', value: 'two' }];
  const r = await run({ store: stored([{ ...ACCOUNT, refreshToken: token(123, 'rotated') }]), request: { ...request(), headers }, response: null });
  assert.deepEqual(r.doneResults, [{ headers: headers.map((h, i) => i === 1 ? { ...h, value: `other=keep; new_api_refresh=${token(123, 'rotated')}` } : h) }]);
});
test('request synchronization never promotes unknown cookies or cross-session requests', async () => {
  const store = stored([{ ...ACCOUNT, refreshToken: token(123, 'rotated') }]);
  for (const headers of [
    { Cookie: `new_api_refresh=${token(123, 'unobserved-newer')}` }, { Cookie: `new_api_refresh=${token(456)}` },
    { Cookie: `new_api_refresh=${token(123)}; new_api_refresh=${token(123)}` }, { Cookie: '' },
    { Cookie: `new_api_refresh=${token(123)}`, 'X-Auth-Session': sid(456) },
  ]) assert.deepEqual((await run({ store, request: request(headers), response: null })).doneResults, [{}]);
  for (const url of [`${BASE}/api/user/self`, `http://anyrouter.top${REFRESH}`, `https://anyrouter.top.evil.test${REFRESH}`, `${BASE}${REFRESH}/extra`]) {
    assert.deepEqual((await run({ store, request: request({ Cookie: `new_api_refresh=${token(123)}` }, url), response: null })).doneResults, [{}]);
  }
  assert.deepEqual((await run({ store, request: { ...request({ Cookie: `new_api_refresh=${token(123)}` }), method: 'GET' }, response: null })).doneResults, [{}]);
});
test('a browser response with the current token still advances the browser synchronization marker', async () => {
  const r = await run({ store: stored([{ ...ACCOUNT, refreshToken: token(123, 'rotated') }]), request: request(), response: refreshReply() });
  assert.equal(JSON.parse(r.values[KEY]).accounts[0].browserRefreshToken, token(123, 'rotated'));
});
test('cron rereads each account immediately before refreshing to avoid stale iteration snapshots', async () => {
  const r = await run({ store: stored([ACCOUNT, account(456)]), reply: ({ request: req, values }) => {
    if (req.url.endsWith('/api/status')) {
      const latest = JSON.parse(values[KEY]); latest.accounts[1].refreshToken = token(456, 'browser-new'); latest.accounts[1].browserRefreshToken = token(456, 'browser-new'); values[KEY] = JSON.stringify(latest);
    }
    if (req.headers['X-Auth-Session'] === sid(456)) assert.equal(req.headers.Cookie, `new_api_refresh=${token(456, 'browser-new')}`);
  } });
  assert.match(r.text, /成功 2，已签到 0，失败 0/);
});
test('refresh cookie paths must match the refresh endpoint, including deletion cookies', async () => {
  const wrong = cookieHeader(123).replace('Path=/api/user/auth', 'Path=/unrelated');
  const rejected = await run({ request: request(), response: { ...refreshReply(), headers: { 'Set-Cookie': wrong } } });
  assert.equal(rejected.writes.length, 0);
  const accepted = await run({ request: request(), response: { ...refreshReply(), headers: { 'Set-Cookie': [cookieHeader(123), `${wrong}; Max-Age=0`] } } });
  assert.equal(JSON.parse(accepted.values[KEY]).accounts[0].refreshToken, token(123, 'rotated'));
});
test('impossible calendar dates cannot confirm a check-in', async () => {
  for (const checkin_date of ['2026-99-99', '2026-02-30']) {
    const r = await run({ store: stored(), reply: ({ request: req }) => req.method === 'POST' && req.url.endsWith(CHECKIN) ? { status: 200, body: { ...OK, data: { ...OK.data, checkin_date } } } : undefined });
    assert.match(r.text, /失败 1/); assert.doesNotMatch(r.text, /成功 1/);
  }
});
test('rotated cookies are redacted before failed HTTP response parsing', async () => {
  const secret = token(123, 'new-in-error-response');
  const r = await run({ store: stored(), reply: () => ({ status: 503, headers: { 'Set-Cookie': cookieHeader(123, 'new-in-error-response') }, body: { message: `upstream failed ${secret}` } }) });
  assert.equal(r.text.includes(secret), false); assert.match(r.text, /HTTP 503/);
});
test('module installs a full-header request synchronization rule for refresh and logout', () => {
  const module = fs.readFileSync(modulePath, 'utf8'), rule = module.split('\n').find(line => line.startsWith('AnyRouter_RefreshSync'));
  assert.ok(rule); assert.match(rule, /type=http-request(?:,|$)/); assert.match(rule, /full-header-mode=true(?:,|$)/);
  const pattern = new RegExp(rule.match(/pattern=([^,]+)/)[1]); assert.equal(pattern.test(`${BASE}${REFRESH}`), true); assert.equal(pattern.test(`${BASE}/api/user/auth/logout`), true); assert.equal(pattern.test(`${BASE}/api/user/self`), false);
});

test('logout synchronizes only the captured browser cookie so server revocation still works', async () => {
  const headers = { Cookie: `new_api_refresh=${token(123)}`, 'User-Agent': UA };
  const r = await run({ store: stored([{ ...ACCOUNT, refreshToken: token(123, 'rotated') }]), request: request(headers, `${BASE}/api/user/auth/logout`), response: null });
  assert.deepEqual(r.doneResults, [{ headers: { ...headers, Cookie: `new_api_refresh=${token(123, 'rotated')}` } }]);
});

test('delayed duplicate browser refresh cannot roll cron credentials back to the previous generation', async () => {
  for (const incoming of ['previous', 'current']) {
    const captured = await run({ request: request(), response: refreshReply(123, 'current') });
    const cron = await run({ store: captured.values, reply: ({ request: req }) => req.url.endsWith(REFRESH) ? refreshReply(123, 'cron-next') : undefined });
    const delayed = await run({ store: cron.values, request: request({ Cookie: `new_api_refresh=${token(123, incoming)}` }), response: refreshReply(123, 'current') });
    const saved = JSON.parse(delayed.values[KEY]).accounts[0];
    assert.equal(saved.refreshToken, token(123, 'cron-next'));
    assert.equal(saved.browserRefreshToken, token(123, 'current'));
    const next = await run({ store: delayed.values });
    assert.equal(next.requests[0].headers.Cookie, `new_api_refresh=${token(123, 'cron-next')}`);
    const browser = await run({ store: delayed.values, request: request({ Cookie: `new_api_refresh=${token(123, 'current')}` }), response: null });
    assert.equal(browser.doneResults[0].headers.Cookie, `new_api_refresh=${token(123, 'cron-next')}`);
  }
});
test('generic business error from concurrent unique-key check-in is verified against server status', async () => {
  let reads = 0;
  const r = await run({ store: stored(), reply: ({ request: req }) => req.url.endsWith(CHECKIN) ? { status: 200, body: req.method === 'POST' ? { success: false, message: 'Check-in failed, please try again later' } : checkinStatus(++reads > 1) } : undefined });
  assert.match(r.text, /成功 0，已签到 1，失败 0/);
  assert.equal(r.requests.filter(q => q.method === 'POST' && q.url.endsWith(CHECKIN)).length, 1);
});
