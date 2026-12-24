// HomeReel's server: the library page for this computer, and for phones and TVs on the same home network.
//   node server/index.cjs
// This computer opens http://127.0.0.1:8460 and needs no approval. For every other device all of these must hold:
// - It is in this computer's own LAN subnet. Everything else is dropped, and so is the router itself: traffic forwarded
//   in from the internet would arrive with the router's address.
// - It uses the HomeReel app (unless "allow browsers" is switched on in the device manager).
// - It was approved on the device manager page (/admin, this computer only), and it still has the network hardware (MAC)
//   address it had then, so a copied cookie does not work on another device.
// The connection is plain HTTP: made for a home network you trust. Never forward this port on your router.
const http = require('http'), fs = require('fs'), path = require('path'), zlib = require('zlib'), crypto = require('crypto'), os = require('os');
const dns = require('dns').promises;
const { spawn, execFile } = require('child_process');
const { root, dataDir, coversDir, config, ffmpeg, writeJson, fault, inLang } = require('./config.cjs');
const library = require('./library.cjs');
const PORT = config.port, HELPER = PORT + 2, APP = 'HomeReel';   // PORT + 1 (UDP) answers the app's search for this computer
const devicesFile = path.join(dataDir, 'devices.json');
const settingsFile = path.join(dataDir, 'access.json');
const apkFile = path.join(root, 'android', 'homereel.apk'), apkInfoFile = path.join(root, 'android', 'homereel.json');
let settings = { appOnly: true };
try { settings = { ...settings, ...JSON.parse(fs.readFileSync(settingsFile, 'utf8')) }; } catch {}
const saveSettings = () => writeJson(settingsFile, settings);
const appUa = ua => /HomeReelApp\/[\d.]+ (phone|tv)\b/.test(String(ua || ''));
const tvUa = ua => /HomeReelApp\/[\d.]+ tv\b/.test(String(ua || ''));

// ---- devices: {id: {token, status: pending|approved|denied, name, ip, mac, host, ua, requestedAt, approvedAt, lastSeen}}
let devices = {};
try { devices = JSON.parse(fs.readFileSync(devicesFile, 'utf8')); } catch {}
const saveDevices = () => writeJson(devicesFile, devices);
const byToken = t => { if (!t) return undefined; const b = Buffer.from(String(t)); return Object.entries(devices).find(([, d]) => { const a = Buffer.from(d.token); return a.length === b.length && crypto.timingSafeEqual(a, b); }); };
function prune() { // pending requests older than a day, denied ones after a day; at most 30 waiting
  const now = Date.now(); let changed = false;
  for (const [id, d] of Object.entries(devices)) if (d.status !== 'approved' && now - Date.parse(d.requestedAt) > 86400000) { delete devices[id]; changed = true; }
  const waiting = Object.entries(devices).filter(([, d]) => d.status === 'pending').sort((a, b) => a[1].requestedAt.localeCompare(b[1].requestedAt));
  while (waiting.length > 30) { delete devices[waiting.shift()[0]]; changed = true; }
  if (changed) saveDevices();
}

// ---- network: this computer's LAN subnets (IPv4, not loopback, not link-local, not Tailscale/VPN 100.64/10)
const ip4 = s => s.split('.').reduce((n, x) => (n << 8) + (+x), 0) >>> 0;
function lanNets() {
  return Object.values(os.networkInterfaces()).flat().filter(a => a && a.family === 'IPv4' && !a.internal && a.cidr)
    .filter(a => !/^169\.254\./.test(a.address) && !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address))
    .map(a => { const bits = +a.cidr.split('/')[1], mask = bits ? (~0 << (32 - bits)) >>> 0 : 0; return { address: a.address, net: (ip4(a.address) & mask) >>> 0, mask }; });
}
const clean = ip => ip.replace(/^::ffff:/, '');
const isLocal = ip => { ip = clean(ip); return ip === '127.0.0.1' || ip === '::1'; };
const inLan = ip => { ip = clean(ip); return /^\d+\.\d+\.\d+\.\d+$/.test(ip) && !gateways.has(ip) && lanNets().some(n => ((ip4(ip) & n.mask) >>> 0) === n.net); };
// the router (default gateway): never a client, see above
let gateways = new Set();
function refreshGateways() {
  const [cmd, args, find] = process.platform === 'win32' ? ['route', ['print', '-4', '0.0.0.0'], /^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)/gm]
    : process.platform === 'darwin' ? ['route', ['-n', 'get', 'default'], /gateway:\s*(\d+\.\d+\.\d+\.\d+)/g] : ['ip', ['-4', 'route', 'show', 'default'], /default via (\d+\.\d+\.\d+\.\d+)/g];
  execFile(cmd, args, { windowsHide: true, timeout: 5000 }, (e, out) => {
    const s = new Set(); for (const m of String(out || '').matchAll(find)) s.add(m[1]);
    if (s.size) gateways = s;
  });
}
refreshGateways(); setInterval(refreshGateways, 600000).unref();
// MAC of a LAN address, looked up at most every 2 minutes per address
const macCache = new Map();
function macFor(ip, fresh = false) {
  const c = macCache.get(ip);
  if (c && !fresh && Date.now() - c.at < 120000) return c.p;
  const p = macOf(ip); macCache.set(ip, { at: Date.now(), p }); return p;
}
function macOf(ip) { // from the system's neighbour table (same subnet, so the device's own Wi-Fi/Ethernet address)
  const [cmd, args] = process.platform === 'win32' ? ['arp', ['-a', ip]] : process.platform === 'darwin' ? ['arp', ['-n', ip]] : ['ip', ['neigh', 'show', ip]];
  return new Promise(res => execFile(cmd, args, { windowsHide: true, timeout: 3000 }, (e, out) => {
    const m = String(out || '').match(/(?:[0-9a-f]{1,2}[-:]){5}[0-9a-f]{1,2}/i); res(m ? m[0].toUpperCase().split(/[-:]/).map(x => x.padStart(2, '0')).join('-') : '');
  }));
}
async function hostOf(ip) { try { return (await dns.reverse(ip))[0] || ''; } catch { return ''; } } // many routers know DHCP names
function deviceLabel(ua) {
  ua = String(ua || '');
  const model = (ua.match(/Android [\d.]+; ([^;)]+?)(?: Build|\))/) || [])[1];
  const kind = /AFT|BRAVIA|Android TV|GoogleTV|SmartTV|HomeReelApp\/[\d.]+ tv/i.test(ua) ? 'TV' : /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? (/Mobile/.test(ua) ? 'Android phone' : 'Android tablet/TV') : /Windows/.test(ua) ? 'Windows PC' : /Mac OS/.test(ua) ? 'Mac' : 'Device';
  const browser = /HomeReelApp/.test(ua) ? 'HomeReel App' : /EdgA?\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return [model && model !== 'K' ? model : kind, browser].filter(Boolean).join(' · ');
}

// ---- small helpers
function cookie(req, name) { const m = (req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)')); return m ? decodeURIComponent(m[1]) : ''; }
const isZh = req => cookie(req, 'hr_lang') === 'zh';
function send(res, status, type, body, extra = {}) { res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', ...extra }); res.end(body); }
const json = (res, status, obj) => send(res, status, 'application/json; charset=utf-8', inLang(obj, isZh(res.req)));
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const readBody = req => new Promise((res, rej) => { let b = ''; req.on('data', d => { b += d; if (b.length > 4000) { req.destroy(); rej(new Error('too large')); } }); req.on('end', () => res(b)); });
const tokenCookie = t => `hr_token=${t}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`;

// ---- pages for devices that are not approved (yet)
const shell = (L, title, inner, script = '') => `<!doctype html><html lang="${L('en', 'zh-CN')}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><meta name="theme-color" content="#141820"><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#090a0c;color:#e8e8e8;font:16px system-ui,sans-serif}
.card{width:min(88vw,420px);padding:30px 26px;background:#141820;border:1px solid #303843;border-radius:14px;text-align:center}
h1{font-size:1.35rem;margin:0 0 10px}p{color:#9fb0c3;line-height:1.6;margin:10px 0}.dev{display:inline-block;margin:6px 0 2px;padding:6px 12px;background:#1d2633;border-radius:6px;color:#d6e6f8}
.spin{width:34px;height:34px;margin:18px auto 6px;border:3px solid #2c3d52;border-top-color:#6cb0ff;border-radius:50%;animation:s 1s linear infinite}@keyframes s{to{transform:rotate(360deg)}}
input{width:100%;box-sizing:border-box;margin:8px 0;padding:12px;font-size:17px;background:#0f141b;color:#fff;border:1px solid #3d526b;border-radius:8px}
button{width:100%;margin-top:6px;padding:13px;font-size:17px;background:#2f6fc7;color:#fff;border:0;border-radius:8px}.bad{color:#ff9c8a}</style></head><body><div class="card">${inner}${langLink(L)}</div>${script}</body></html>`;
const langLink = L => `<p style="font-size:.9rem"><a href="#" style="color:#8cc4ff" onclick="document.cookie='hr_lang=${L('zh', 'en')}; path=/; max-age=31536000; samesite=lax';location.reload();return false">${L('中文', 'English')}</a></p>`;
function requestPage(L, d, inApp, back) {
  return shell(L, L('Connect', '连接影片库'), `<h1>${L('Connect to HomeReel', '连接影片库')}</h1><p>${L('This device is not approved yet. Give it a name and send a request to the computer:', '这台设备还没有获得授权。给它起个名字，向电脑发送申请：')}</p>
<form method="post" action="/request?back=${back}"><input name="name" maxlength="30" placeholder="${L('For example: my phone, living room TV', '例如：我的手机、家里电视')}" value="${esc(d?.name || '')}"><button>${L('Send request', '发送申请')}</button></form>
${d?.status === 'denied' ? `<p class="bad">${L('The computer denied the last request.', '上一次申请被电脑拒绝了。')}</p>` : ''}
${inApp ? '' : `<p style="font-size:.9rem">${L('Android phone or TV? You can also', '安卓手机或电视也可以')} <a href="/app.apk" style="color:#8cc4ff">${L('get the HomeReel app', '下载 HomeReel App')}</a></p>`}`);
}
function appOnlyPage(L) {
  return shell(L, L('Use the app', '请使用 App'), `<h1>${L('Please use the HomeReel app', '请使用 HomeReel App')}</h1><p>${L('Browsers are not allowed here, only the HomeReel app on approved devices.', '影片库只允许已授权设备上的 HomeReel App 访问，浏览器不能直接打开。')}</p>
<p><a href="/app.apk" style="color:#8cc4ff">${L('Download the HomeReel app', '下载 HomeReel App')}</a>${L(', install and open it, then send a request to the computer.', '，安装后打开，再向电脑发送申请。')}</p>`);
}
function blockedPage(L, msg) { return shell(L, L('No access', '无法访问'), `<h1>${L('No access', '无法访问')}</h1><p>${esc(msg)}</p>`); }
function waitingPage(L, d) {
  return shell(L, L('Waiting for approval', '等待批准'), `<h1>${L('Waiting for approval', '等待电脑批准')}</h1><div class="spin"></div><p>${L('Request sent for:', '已向电脑发送申请：')}</p><div class="dev">${esc(d.name)}</div>
<p>${L('On the computer, open “Devices” in HomeReel and approve this device. The library then opens here by itself.', '请在电脑上打开 HomeReel 的“设备”页面，批准这台设备。批准后这里会自动进入影片库。')}</p>`,
  `<script>setInterval(async()=>{try{const s=await (await fetch('/status',{cache:'no-store'})).json();if(s.status!=='pending')location.reload();}catch{}},2000)</script>`);
}

// ---- the library page, compressed once per change of the file
let pageCache = { mtime: 0, gz: null, etag: '' };
function page() {
  const file = path.join(root, 'web', 'index.html'), mtime = fs.statSync(file).mtimeMs;
  if (pageCache.mtime !== mtime) {
    const html = fs.readFileSync(file, 'utf8');
    pageCache = { mtime, gz: zlib.gzipSync(html, { level: 6 }), etag: '"' + crypto.createHash('md5').update(String(mtime)).digest('hex') + '"' };
  }
  return pageCache;
}
const manifest = JSON.stringify({ name: 'HomeReel', short_name: 'HomeReel', start_url: '/', display: 'standalone', background_color: '#090a0c', theme_color: '#141820', icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }] });
const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" rx="20" fill="#1a2d44"/><path d="M36 26l36 22-36 22z" fill="#9fd0ff"/></svg>';
// ---- streaming helper: started on demand, requests passed through unchanged (Range, chunked fragments)
let starting = null, helper = null;
function helperUp() { return new Promise(res => { const r = http.get({ host: '127.0.0.1', port: HELPER, path: '/ping', timeout: 800 }, x => { x.resume(); res(x.statusCode === 200); }); r.on('error', () => res(false)); r.on('timeout', () => { r.destroy(); res(false); }); }); }
async function ensureHelper() {
  if (await helperUp()) return true;
  if (!starting) starting = (async () => {
    helper = spawn(process.execPath, [path.join(__dirname, 'stream.cjs')], { cwd: root, stdio: 'ignore', windowsHide: true, env: { ...process.env, HOMEREEL_STREAM_PORT: String(HELPER) } });
    for (let i = 0; i < 250; i++) { await new Promise(r => setTimeout(r, 100)); if (await helperUp()) return true; }
    return false;
  })().finally(() => { starting = null; });
  return starting;
}
// Transfer log for video requests from phones/TVs: what each device asked for and how fast it actually arrived
// (time to first byte at the PC, bytes sent, duration). Kept in memory only; read through the device manager's diag.
const netLog = [];
function logNet(e) { netLog.push(e); if (netLog.length > 300) netLog.shift(); }
async function proxy(req, res, target, who) {
  const L = (en, zh) => isZh(req) ? zh : en;
  const t0 = Date.now(), rec = { who: who || '?', at: new Date().toISOString(), path: target.slice(0, 60), range: req.headers.range || '', ttfb: 0, bytes: 0, ms: 0 };
  res.on('close', () => { rec.ms = Date.now() - t0; rec.mbps = rec.ms > 300 ? +(rec.bytes * 8 / rec.ms / 1000).toFixed(1) : null; logNet(rec);
    if (rec.bytes > 4e6 || rec.ttfb > 800) console.log(new Date().toLocaleTimeString() + '  sent ' + rec.who + ' ' + rec.path.split('?')[0] + ' ' + rec.range + ' first byte ' + rec.ttfb + 'ms, ' + (rec.bytes / 1e6).toFixed(1) + 'MB / ' + rec.ms + 'ms' + (rec.mbps ? ' = ' + rec.mbps + ' Mbit/s' : '')); });
  const _write = res.write.bind(res); res.write = (c, ...a) => { if (c && c.length) { if (!rec.bytes) rec.ttfb = Date.now() - t0; rec.bytes += c.length; } return _write(c, ...a); };
  let up = null, gone = false;
  res.on('close', () => { gone = true; if (up) up.destroy(); }); // the device closed the stream or seeked: stop the helper's read / ffmpeg for it
  if (!(await ensureHelper())) { send(res, 503, 'text/plain; charset=utf-8', L('The converter did not start.', '转码服务启动失败')); return; }
  if (gone) return;   // it left while the helper was being checked: nothing to fetch
  const headers = {}; for (const k of ['range', 'accept']) if (req.headers[k]) headers[k] = req.headers[k];
  up = http.request({ host: '127.0.0.1', port: HELPER, path: target, method: req.method, headers }, r => {
    const h = { ...r.headers }; delete h['access-control-allow-origin'];
    res.writeHead(r.statusCode, h); r.pipe(res);
    // the helper stopped in mid-stream (drive unplugged, helper ended): end the device's response too, so it retries at once
    r.on('aborted', () => res.destroy()); r.on('error', () => res.destroy());
  });
  up.on('error', () => { if (!res.headersSent) send(res, 502, 'text/plain; charset=utf-8', L('The converter does not answer.', '转码服务没有响应')); else res.destroy(); });
  up.end();
}

// ---- device manager (this computer only)
const tvApi = require('./tv-api.cjs');
const langJs = fs.readFileSync(path.join(root, 'web', 'lang.js'), 'utf8');
const adminHtml = fs.readFileSync(path.join(root, 'web', 'admin.html'), 'utf8');
// a name other than these in the address means a web page elsewhere tricked the browser into calling this computer
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
async function admin(req, res, u) {
  const L = (en, zh) => isZh(req) ? zh : en;
  // only from this computer, only addressed as 127.0.0.1/localhost (no DNS-rebinding), and API calls must carry the
  // custom header (a plain form post from another web page cannot set it, and the browser blocks a scripted one)
  const host = String(req.headers.host || '');
  if (!isLocal(req.socket.remoteAddress || '') || !LOCAL_HOST.test(host)) { send(res, 403, 'text/plain; charset=utf-8', L('The device manager opens only on the computer that runs HomeReel.', '设备管理只能在运行 HomeReel 的电脑上打开。')); return; }
  if (u.pathname === '/admin') { send(res, 200, 'text/html; charset=utf-8', adminHtml); return; }
  if (req.headers['x-library-admin'] !== '1') { send(res, 403, 'text/plain', 'Forbidden'); return; }
  if (u.pathname === '/admin/api/state' && req.method === 'GET') {
    prune();
    const list = Object.entries(devices).map(([id, d]) => ({ id, status: d.status, name: d.name, ip: d.ip, mac: d.mac, host: d.host, label: deviceLabel(d.ua), app: appUa(d.ua), tvOnline: tvOnline(id), requestedAt: d.requestedAt, approvedAt: d.approvedAt, lastSeen: d.lastSeen }));
    json(res, 200, { addresses: lanNets().map(n => 'http://' + n.address + ':' + PORT), settings, app: apkInfo(), devices: list }); return;
  }
  if (u.pathname === '/admin/api/library' && req.method === 'GET') { json(res, 200, { folders: config.folders, scan: library.scanState(), count: library.all().length, ffmpeg: !!ffmpeg(), version: library.version() }); return; }
  if (u.pathname === '/admin/api/browse' && req.method === 'GET') { try { json(res, 200, await library.browse(u.searchParams.get('path') || '')); } catch { json(res, 400, { error: L('This folder cannot be opened.', '打不开这个文件夹') }); } return; }
  if (req.method === 'POST' && /^\/admin\/api\/library\/\w+$/.test(u.pathname)) {
    let b = {}; try { b = JSON.parse(await readBody(req) || '{}'); } catch {}
    try {
      switch (u.pathname.slice(19)) {
        case 'add': json(res, 200, { ok: true, path: library.addFolder(b.path) }); library.scan(); return;
        case 'remove': if (library.scanState().running) throw fault('A scan is running. Stop it first.', '正在扫描，请先停止'); library.removeFolder(String(b.path)); json(res, 200, { ok: true }); return;
        case 'scan': library.scan(); json(res, 200, { ok: true }); return;
        case 'cancel': library.cancelScan(); json(res, 200, { ok: true }); return;
        case 'edit': { const v = library.edit(String(b.id), b); if (!v) throw fault('This video is not in the library.', '没有这部影片'); json(res, 200, library.pub(v, true)); return; }
      }
    } catch (e) { json(res, 400, { error: e.say || e.message }); return; }
    send(res, 404, 'text/plain', 'Not found'); return;
  }
  if (req.method === 'POST' && u.pathname.startsWith('/admin/api/')) {
    let b = {}; try { b = JSON.parse(await readBody(req) || '{}'); } catch {}
    const action = u.pathname.slice(11), d = devices[b.id];
    if (action === 'diag') { json(res, 200, { ...Object.fromEntries(diag), _net: netLog, _seeks: seekLog }); return; }
    if (action === 'settings') { if (typeof b.appOnly === 'boolean') settings.appOnly = b.appOnly; saveSettings(); json(res, 200, { ok: true, settings }); return; }
    if (action === 'stop') { json(res, 200, { ok: true }); console.log('Stopped from the device manager.'); setTimeout(() => process.exit(0), 300); return; }
    if (!d) { json(res, 404, { error: L('This device is not listed.', '没有这台设备') }); return; }
    if (action === 'approve') { if (!d.mac && !isLocal(d.ip || '')) { json(res, 409, { error: L('Still looking up the network address of this device. Try again in a few seconds.', '还没查到这台设备的网络硬件地址，请几秒后再批准。') }); return; } d.status = 'approved'; d.approvedAt = new Date().toISOString(); if (b.name) d.name = String(b.name).slice(0, 30); }
    else if (action === 'deny') d.status = 'denied';
    else if (action === 'revoke' || action === 'remove') delete devices[b.id];
    else if (action === 'rename') d.name = String(b.name || '').slice(0, 30) || d.name;
    else { json(res, 400, { error: 'unknown action' }); return; }
    saveDevices(); console.log(new Date().toLocaleTimeString() + '  ' + action + ': ' + (d.name || b.id)); json(res, 200, { ok: true }); return;
  }
  send(res, 404, 'text/plain', 'Not found');
}

// ---- casting ("play on the TV"): phones and this PC send commands, a TV app picks them up through a long poll.
// Commands: {type:'play', id, t} | {type:'toggle'} | {type:'seek', by} | {type:'seekTo', t} | {type:'stop'}
// A grid of 2-9 videos is cast as id "v1@OFFSET@SOUND_v2@..."; stream.cjs composes it into one picture.
// Every page (this PC, phones) reads the same TV state from 'targets', so all remote bars agree whoever cast what.
const tvs = new Map();   // device id -> {waiter, timer, queue:[{cmd, at}], seen, status}
const tvEntry = id => { let e = tvs.get(id); if (!e) { e = { waiter: null, timer: 0, queue: [], seen: 0, status: null }; tvs.set(id, e); } return e; };
const tvOnline = id => { const e = tvs.get(id); return !!e && devices[id]?.status === 'approved' && (!!e.waiter || Date.now() - e.seen < 45000); };
function deliver(e, cmd) {
  if (e.waiter) { const r = e.waiter; e.waiter = null; clearTimeout(e.timer); json(r, 200, cmd); return; }
  e.queue = e.queue.filter(q => Date.now() - q.at < 30000).slice(-4); e.queue.push({ cmd, at: Date.now() });
}
const CASTABLE = /^(v\d{1,9}|v\d{1,9}@\d{1,6}@[01](_v\d{1,9}@\d{1,6}@[01]){1,8})$/;
async function cast(req, res, action, fromId) {
  const L = (en, zh) => isZh(req) ? zh : en;
  if (action === 'targets' && req.method === 'GET') {
    const list = Object.entries(devices).filter(([id, d]) => d.status === 'approved' && tvUa(d.ua) && tvOnline(id) && id !== fromId)
      .map(([id, d]) => { const s = tvs.get(id).status; return { id, name: d.name, status: s && Date.now() - s.at < 15000 ? { ...s, age: Date.now() - s.at } : null }; });
    json(res, 200, { targets: list }); return;
  }
  if (action === 'send' && req.method === 'POST') {
    let b = {}; try { b = JSON.parse(await readBody(req) || '{}'); } catch {}
    const target = devices[b.target], c = b.cmd || {};
    if (!target || target.status !== 'approved' || !tvOnline(b.target)) { json(res, 404, { error: L('This TV is not online. Open the HomeReel app on it.', '这台电视不在线。请在电视上打开 HomeReel App。') }); return; }
    let cmd;
    if (c.type === 'play' && CASTABLE.test(c.id)) cmd = { type: 'play', id: c.id, t: Math.max(0, +c.t || 0) };
    else if (c.type === 'toggle' || c.type === 'stop') cmd = { type: c.type };
    else if (c.type === 'seek' && isFinite(+c.by)) cmd = { type: 'seek', by: Math.max(-3600, Math.min(3600, +c.by)) };
    else if (c.type === 'seekTo' && isFinite(+c.t)) cmd = { type: 'seekTo', t: Math.max(0, Math.min(86400, +c.t)) };
    // one video of a grid: seek it alone, show it alone (and back), hear it alone, mark it on the TV
    else if (c.type === 'grid') cmd = { type: 'grid' };
    else if (['tile', 'focus', 'solo', 'mark'].includes(c.type) && /^v\d{1,9}$/.test(c.v)) {
      cmd = { type: c.type, v: c.v };
      if (c.type === 'tile') { if (isFinite(+c.by) && c.by != null) cmd.by = Math.max(-3600, Math.min(3600, +c.by)); else cmd.t = Math.max(0, Math.min(86400, +c.t || 0)); }
    }
    else { json(res, 400, { error: 'bad command' }); return; }
    deliver(tvEntry(b.target), cmd);
    console.log(new Date().toLocaleTimeString() + '  cast to ' + target.name + ': ' + cmd.type + (cmd.id ? ' ' + cmd.id : ''));
    json(res, 200, { ok: true }); return;
  }
  send(res, 404, 'text/plain', 'Not found');
}
const diag = new Map();   // device id -> latest display/playback report (see web/tv.html)
const seekLog = [];       // phone/TV page: how long each jump took until the picture moved again
function apkInfo() { try { return JSON.parse(fs.readFileSync(apkInfoFile, 'utf8')); } catch { return null; } }

// One bad request (a malformed address or cookie, a file briefly locked) must never stop the service.
process.on('unhandledRejection', e => console.error('unhandled: ' + (e && e.stack || e)));
const server = http.createServer((req, res) => { handle(req, res).catch(e => { console.error('request failed: ' + (e && e.message)); try { if (!res.headersSent) send(res, 400, 'text/plain', 'Bad request'); else res.destroy(); } catch {} }); });
async function handle(req, res) {
  const L = (en, zh) => isZh(req) ? zh : en;
  const ip = req.socket.remoteAddress || '';
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/admin' || u.pathname.startsWith('/admin/')) { await admin(req, res, u); return; }
  if (!isLocal(ip) && !inLan(ip)) { req.socket.destroy(); return; } // not on this router's network

  const owner = isLocal(ip);   // this computer: no approval needed
  if (owner && !LOCAL_HOST.test(req.headers.host || '')) { send(res, 403, 'text/plain', 'Forbidden'); return; }
  if (owner && req.method === 'POST' && req.headers['x-library-admin'] !== '1' && !cookie(req, 'hr_token') && u.pathname !== '/request') { send(res, 403, 'text/plain', 'Forbidden'); return; }
  const found = byToken(cookie(req, 'hr_token')) || (owner && u.pathname !== '/request' && !(appUa(req.headers['user-agent'])) ? ['', { status: 'approved', name: 'This computer', owner: true }] : undefined), id = found?.[0], d = found?.[1];
  const ua = req.headers['user-agent'] || '';
  if (u.pathname === '/manifest.webmanifest') { send(res, 200, 'application/manifest+json', manifest); return; }
  if (u.pathname === '/lang.js') { send(res, 200, 'text/javascript; charset=utf-8', langJs); return; }
  if (u.pathname === '/icon.svg') { send(res, 200, 'image/svg+xml', icon); return; }
  if (u.pathname === '/app.apk' || u.pathname === '/app') { // the Android app itself (just a shell, so no approval needed)
    const apk = apkFile;
    if (!fs.existsSync(apk)) { send(res, 404, 'text/plain; charset=utf-8', L('The app is not on this computer yet: put homereel.apk into the android folder (see the README).', '这台电脑上还没有 App 安装包：请把 homereel.apk 放进 android 文件夹（见 README）')); return; }
    res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Length': fs.statSync(apk).size, 'Content-Disposition': 'attachment; filename="homereel.apk"', 'Cache-Control': 'no-store' });
    fs.createReadStream(apk).pipe(res); return;
  }
  if (settings.appOnly && !appUa(ua) && !isLocal(ip)) { // browsers: only the app download
    if (u.pathname === '/' || u.pathname === '/index.html' || u.pathname === '/tv') send(res, 200, 'text/html; charset=utf-8', appOnlyPage(L));
    else send(res, 403, 'text/plain; charset=utf-8', L('Please use the HomeReel app', '请使用 HomeReel App'));
    return;
  }
  if (u.pathname === '/status') { json(res, 200, { status: d ? d.status : 'none' }); return; }
  if (u.pathname === '/request' && req.method === 'POST') {
    let name = ''; try { name = new URLSearchParams(await readBody(req)).get('name') || ''; } catch {}
    prune();
    const now = new Date().toISOString(), addr = clean(ip);
    const entry = d && d.status !== 'approved' ? d : { token: crypto.randomBytes(24).toString('hex') };
    Object.assign(entry, { status: 'pending', name: name.trim().slice(0, 30) || deviceLabel(req.headers['user-agent']), ip: addr, ua: String(req.headers['user-agent'] || '').slice(0, 200), requestedAt: now });
    const key = id && d === entry ? id : crypto.randomBytes(6).toString('hex');
    devices[key] = entry; saveDevices();
    console.log(new Date().toLocaleTimeString() + '  new device asks: ' + entry.name + '  ' + addr);
    Promise.all([macOf(addr), hostOf(addr)]).then(([mac, host]) => { if (devices[key]) { devices[key].mac = mac; devices[key].host = host; saveDevices(); } });
    res.writeHead(303, { Location: u.searchParams.get('back') === '/tv' ? '/tv' : '/', 'Set-Cookie': tokenCookie(entry.token), 'Cache-Control': 'no-store' }); res.end(); return;
  }
  if (!d || d.status !== 'approved') {
    if (u.pathname === '/' || u.pathname === '/index.html' || u.pathname === '/tv') send(res, 200, 'text/html; charset=utf-8', d?.status === 'pending' ? waitingPage(L, d) : requestPage(L, d, /HomeReelApp/.test(req.headers["user-agent"] || ""), u.pathname === '/tv' ? '/tv' : '/'));
    else send(res, 401, 'text/plain; charset=utf-8', L('This device is not approved.', '这台设备还没有获得授权'));
    return;
  }
  if (!isLocal(ip)) { // the same device as at approval: compare its network hardware address
    let mac = await macFor(clean(ip));
    if (d.mac && mac !== d.mac) mac = await macFor(clean(ip), true);
    if (!d.mac && mac) { d.mac = mac; saveDevices(); }
    if (!mac || mac !== d.mac) {
      console.log(new Date().toLocaleTimeString() + '  refused: ' + d.name + ' has another network address (' + (mac || 'unknown') + ')');
      if (u.pathname === '/' || u.pathname === '/tv') send(res, 403, 'text/html; charset=utf-8', blockedPage(L, L('This is not the device that was approved: its network hardware address differs. Remove its access on the Devices page of the computer, then ask again.', '这台设备和电脑批准时的不是同一台设备（网络硬件地址不同）。请在电脑的设备管理页撤销后重新申请。')));
      else send(res, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }
  }
  if (!d.owner && (!d.lastSeen || Date.now() - Date.parse(d.lastSeen) > 600000 || d.ip !== clean(ip))) { d.lastSeen = new Date().toISOString(); d.ip = clean(ip); saveDevices(); }

  try {
    if (u.pathname === '/tv') { // the light TV page (web/tv.html), read fresh so edits show without a restart
      const gz = zlib.gzipSync(fs.readFileSync(path.join(root, 'web', 'tv.html')));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip', 'Content-Length': gz.length, 'Cache-Control': 'no-store' });
      res.end(gz); return;
    }
    if (u.pathname === '/api/cast/wait') { // a TV app waiting for commands (long poll, up to 25 s)
      if (!tvUa(ua)) { send(res, 403, 'text/plain', 'Forbidden'); return; }
      const e = tvEntry(id); e.seen = Date.now();
      e.queue = e.queue.filter(q => Date.now() - q.at < 30000);
      if (e.queue.length) { json(res, 200, e.queue.shift().cmd); return; }
      if (e.waiter) { clearTimeout(e.timer); json(e.waiter, 200, { type: 'none' }); }
      e.waiter = res; e.timer = setTimeout(() => { if (e.waiter === res) { e.waiter = null; e.seen = Date.now(); json(res, 200, { type: 'none' }); } }, 25000);
      res.on('close', () => { if (e.waiter === res) { e.waiter = null; clearTimeout(e.timer); e.seen = Date.now(); } });
      return;
    }
    if (u.pathname === '/api/cast/status' && req.method === 'POST') { // what the TV is playing, for the remote bar
      let b = {}; try { b = JSON.parse(await readBody(req) || '{}'); } catch {}
      tvEntry(id).status = { id: String(b.id || '').slice(0, 200), title: String(b.title || '').slice(0, 200), t: +b.t || 0, d: +b.d || 0, paused: !!b.paused, at: Date.now() };
      if (Array.isArray(b.tiles)) Object.assign(tvEntry(id).status, { focus: String(b.focus || '').slice(0, 12), solo: String(b.solo || '').slice(0, 12),
        tiles: b.tiles.slice(0, 9).map(x => ({ id: String(x && x.id || '').slice(0, 12), title: String(x && x.title || '').slice(0, 200), t: +(x && x.t) || 0, d: +(x && x.d) || 0 })) });
      tvEntry(id).seen = Date.now(); json(res, 200, { ok: true }); return;
    }
    if (u.pathname === '/api/diag' && req.method === 'POST') { // playback/display measurements from a device (kept in memory)
      let b = {}; try { b = JSON.parse(await readBody(req) || '{}'); } catch {}
      if (b.kind === 'seek') { seekLog.push({ who: d.name, at: new Date().toISOString(), ...b }); if (seekLog.length > 200) seekLog.shift();
        console.log(new Date().toLocaleTimeString() + '  jump ' + d.name + ' ' + JSON.stringify(b)); json(res, 200, { ok: true }); return; }
      diag.set(id, { name: d.name, at: new Date().toISOString(), ...b });
      console.log(new Date().toLocaleTimeString() + '  display report: ' + d.name + ' ' + JSON.stringify(b).slice(0, 300));
      json(res, 200, { ok: true }); return;
    }
    if (u.pathname.startsWith('/api/cast/')) { await cast(req, res, u.pathname.slice(10), id); return; }
    if (u.pathname === '/api/app/version') { json(res, 200, apkInfo() || {}); return; }
    if (u.pathname === '/api/app/download') {
      if (!fs.existsSync(apkFile)) { send(res, 404, 'text/plain', 'Not found'); return; }
      res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Length': fs.statSync(apkFile).size, 'Cache-Control': 'no-store' });
      fs.createReadStream(apkFile).pipe(res); return;
    }
    if (u.pathname === '/api/library') { // the whole list for the library page (compressed; ~1 KB per 5 videos)
      const tag = '"' + library.version() + (d.owner ? 'l' : 'r') + '"';
      if (req.headers['if-none-match'] === tag) { res.writeHead(304, { ETag: tag }); res.end(); return; }
      const gz = zlib.gzipSync(JSON.stringify({ local: !!d.owner, videos: library.all().map(v => library.pub(v, !!d.owner)) }));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', 'Content-Length': gz.length, ETag: tag, 'Cache-Control': 'no-cache' }); res.end(gz); return;
    }
    if (u.pathname.startsWith('/api/tv/')) {
      const out = tvApi.handle(u);
      if (out === undefined || out === null) { send(res, 404, 'text/plain; charset=utf-8', 'Not found'); return; }
      const gz = zlib.gzipSync(inLang(out, isZh(req)));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', 'Content-Length': gz.length, 'Cache-Control': 'no-store' });
      res.end(gz); return;
    }
    if (u.pathname === '/' || u.pathname === '/index.html') {
      const p = page();
      if (req.headers['if-none-match'] === p.etag) { res.writeHead(304, { ETag: p.etag }); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip', 'Content-Length': p.gz.length, ETag: p.etag, 'Cache-Control': 'no-cache' });
      res.end(p.gz); return;
    }
    if (u.pathname.startsWith('/stream/')) { await proxy(req, res, u.pathname.slice(7) + u.search, d?.name); return; }
    // cover pictures: fixed names only
    const cover = /^\/covers\/(v[1-9]\d{0,8})\.jpg$/.exec(u.pathname), file = cover && path.join(coversDir, cover[1] + '.jpg');
    let st; try { st = file && fs.statSync(file); } catch {}
    if (!st) { send(res, 404, 'text/plain; charset=utf-8', 'Not found'); return; }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': st.size, 'Cache-Control': 'private, max-age=2592000' });
    const rs = fs.createReadStream(file); rs.on('error', () => res.destroy()); rs.pipe(res);
  } catch (e) { if (!res.headersSent) send(res, 500, 'text/plain; charset=utf-8', 'Error'); else res.destroy(); }
}

server.listen(PORT, '0.0.0.0', () => {
  console.log('HomeReel\n  This computer:  http://127.0.0.1:' + PORT + '\n  Phones and TVs: ' + (lanNets().map(n => 'http://' + n.address + ':' + PORT).join('  ') || '(no network)') + '\n  Devices:        http://127.0.0.1:' + PORT + '/admin' + (ffmpeg() ? '' : '\n\n  ffmpeg was not found: see README.'));
});
// LAN discovery for the Android app: it broadcasts "HOMEREEL_DISCOVER" to UDP (port + 1) and this answers with the address.
const dgram = require('dgram'), disco = dgram.createSocket({ type: 'udp4', reuseAddr: true });
disco.on('message', (msg, from) => {
  if (String(msg).trim() !== 'HOMEREEL_DISCOVER' || !inLan(from.address)) return;
  const n = lanNets().find(x => ((ip4(from.address) & x.mask) >>> 0) === x.net);
  disco.send(JSON.stringify({ app: 'homereel', name: config.name || 'HomeReel', url: 'http://' + n.address + ':' + PORT }), from.port, from.address);
});
disco.on('error', e => console.error('Discovery: ' + e.message));
disco.bind(PORT + 1, '0.0.0.0');

server.on('error', e => { console.error(e.code === 'EADDRINUSE' ? 'Port ' + PORT + ' is in use: HomeReel is probably already running.' : e.message); process.exit(1); });
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(0));
process.on('exit', () => { if (helper) helper.kill(); });
