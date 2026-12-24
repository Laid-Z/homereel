// Local streaming helper for files the browser cannot play directly (wmv/flv/avi/mpg/rmvb… or MP4s with old codecs).
// Listens on 127.0.0.1 only (port + 2) and serves library videos by id (never arbitrary paths):
//   GET /ping                 -> "ok"
//   GET /info?id=vN           -> {duration,start,end,mode:'copy'|'transcode',mime,width,height}
//   GET /frag?id=vN&t=SEC     -> fragmented MP4 from SEC (ftyp+moov, then moof/mdat), source timestamps kept (-copyts)
//   GET /thumb?id=vN&t=SEC    -> small JPEG frame for hover previews
//   GET /release?id=vN        -> drop that video's cached fragments
//   id may also be a grid, "v1@OFFSET@SOUND_v2@..." (2-9 videos): they are composed into one 1920x1080 picture (see below)
// H.264/HEVC video is only re-wrapped (fast, lossless); anything else is encoded as H.264 (GPU if there is one).
// Produced fragments are kept in RAM (2 GB cap, farthest-from-playhead evicted first), so seeking back into already
// streamed time is answered from memory. Exits after 10 idle minutes. Nothing is written to disk.
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { dataDir, config, ffmpeg, videoEncoder, encoderArgs } = require('./config.cjs');
const { probe } = require('./probe.cjs');
const PORT = +process.env.HOMEREEL_STREAM_PORT || config.port + 2, CAP = 2 * 1024 ** 3, IDLE_MS = 10 * 60 * 1000;
const FF = ffmpeg();
if (!FF) { console.error('ffmpeg was not found'); process.exit(1); }

let library = new Map(), libraryMtime = 0;
function videoPath(id) {
  const f = path.join(dataDir, 'library.json'); let m; try { m = fs.statSync(f).mtimeMs; } catch { return null; }
  if (m !== libraryMtime) { const next = new Map(JSON.parse(fs.readFileSync(f, 'utf8')).videos.map(v => [v.id, v])); library = next; libraryMtime = m; }
  const v = library.get(id); return v && fs.existsSync(v.path) ? { p: v.path, v } : null;
}

// ---- grid: several videos composed into one stream for the TV ----
// A TV box cannot decode four to nine videos at once, so this PC does: each video is decoded and shrunk by the GPU's
// decoder on NVIDIA cards (cuvid -resize), by the CPU elsewhere, placed on a 1920x1080 picture, their sound mixed.
// One shared timeline: at time T video i shows T + its offset; a video that has ended stays black.
const GRID = /^v[1-9]\d{0,8}@\d{1,6}@[01](_v[1-9]\d{0,8}@\d{1,6}@[01]){1,8}$/, GW = 1920, GH = 1080;
// the page's arrangement (bestMultiLayout in index.html): every split into rows or columns, largest even pictures win
function gridLayout(aspects) {
  const n = aspects.length, group = Array(n).fill(0); let best = null;
  const tryGroups = k => { for (const byRows of [true, false]) {
    const len = i => byRows ? aspects[i] : 1 / aspects[i], sums = Array(k).fill(0); for (let i = 0; i < n; i++) sums[group[i]] += len(i);
    let total = 0; for (const s of sums) total += 1 / s;
    const start = [], offset = Array(k).fill(0); let across = 0, score = 0; for (const s of sums) { start.push(across); across += 1 / s / total; }
    const cells = aspects.map((a, i) => { const g = group[i], thick = 1 / sums[g] / total, share = len(i) / sums[g], o = offset[g]; offset[g] += share;
      const cell = byRows ? { x: o, y: start[g], w: share, h: thick } : { x: start[g], y: o, w: thick, h: share }, pw = Math.min(cell.w * GW, cell.h * GH * a); score -= a / (pw * pw); return cell; });
    if (!best || score > best.score * (1 - 1e-9)) best = { score, cells };
  } };
  const walk = (i, used) => { if (i === n) { tryGroups(used); return; } for (let g = 0; g <= used; g++) { group[i] = g; walk(i + 1, Math.max(used, g + 1)); } };
  walk(0, 0);
  // each picture whole and centred in its cell, on even pixels
  return best.cells.map((c, i) => { const a = aspects[i], w = Math.min(c.w * GW, c.h * GH * a), h = w / a, even = v => Math.max(2, Math.floor(v / 2 + 0.01) * 2);
    return { w: even(w), h: even(h), x: Math.floor((c.x * GW + (c.w * GW - w) / 2) / 2 + 0.01) * 2, y: Math.floor((c.y * GH + (c.h * GH - h) / 2) / 2 + 0.01) * 2 }; });
}
async function gridInfo(id) {
  const items = (await Promise.all(id.split('_').map(async part => { const [vid, off, snd] = part.split('@'), vp = videoPath(vid); if (!vp) return null;
    const i = await probe(vp.p); return i.vcodec && i.duration ? { id: vid, file: vp.p, info: i, off: Math.min(+off, Math.max(0, i.duration - 1)), sound: snd === '1' && i.audio } : null; }))).filter(Boolean);
  if (items.length < 2) return null;
  gridLayout(items.map(x => x.info.aspect)).forEach((cell, i) => { items[i].cell = cell; });
  // the frame rate most of the videos have (50 and 60 halved: enough for small pictures)
  const votes = new Map(); for (const x of items) { let f = x.info.fps || 30; if (f > 45) f /= 2; const r = f < 24.5 ? '24000/1001' : f < 27 ? '25' : '30000/1001'; votes.set(r, (votes.get(r) || 0) + 1); }
  const rate = [...votes].sort((a, b) => b[1] - a[1])[0][0], sound = items.some(x => x.sound);
  const duration = Math.max(...items.map(x => x.info.duration - x.off));
  return { grid: items, rate, duration, start: 0, end: duration, mode: 'transcode', vcodec: 'grid', width: GW, height: GH, audio: sound, mime: `video/mp4; codecs="avc1.640028${sound ? ',mp4a.40.2' : ''}"` };
}
const CUVID = { h264: 'h264_cuvid', hevc: 'hevc_cuvid', vp9: 'vp9_cuvid', av1: 'av1_cuvid', mpeg2video: 'mpeg2_cuvid' };
function gridArgs(info, t, useGpu) {
  const args = [], filters = [], sounds = []; let n = 0;
  info.grid.forEach((x, i) => {
    const { w, h } = x.cell, at = t + x.off, i2 = x.info;
    if (at >= i2.duration - 0.5) { filters.push(`color=black:s=${w}x${h}:r=${info.rate},format=yuv420p,setsar=1[v${i}]`); return; }
    const chip = useGpu && !i2.rotated && CUVID[i2.vcodec] && /^420(-10)?$/.test(i2.chroma) && !(i2.vcodec === 'h264' && (i2.width > 4096 || i2.chroma !== '420')) ? CUVID[i2.vcodec] : null;
    if (chip) args.push('-c:v', chip, '-resize', w + 'x' + h); else if (gpuDecode) args.push('-hwaccel', 'cuda');
    args.push('-ss', at.toFixed(3), '-i', x.file);
    filters.push(`[${n}:v:0]fps=${info.rate}:start_time=0,${chip ? '' : `scale=${w}:${h}:flags=fast_bilinear,`}format=yuv420p,setsar=1,tpad=stop=-1:color=black[v${i}]`);
    if (x.sound) { filters.push(`[${n}:a:0]aresample=48000:async=1:first_pts=0,aformat=channel_layouts=stereo[a${i}]`); sounds.push(`[a${i}]`); }
    n++;
  });
  filters.push(info.grid.map((x, i) => `[v${i}]`).join('') + `xstack=inputs=${info.grid.length}:fill=black:layout=${info.grid.map(x => x.cell.x + '_' + x.cell.y).join('|')},pad=${GW}:${GH}:0:0[v]`);
  // silence keeps the sound track going when every video with sound has ended
  if (info.audio) filters.push(`anullsrc=r=48000:cl=stereo[a_];[a_]${sounds.join('')}amix=inputs=${sounds.length + 1}:normalize=0${sounds.length > 1 ? ',alimiter=limit=0.95' : ''}[a]`);
  args.push('-filter_complex', filters.join(';'), '-map', '[v]', ...(info.audio ? ['-map', '[a]'] : []), '-t', Math.max(1, info.duration - t).toFixed(3));
  return args;
}

// ---- fMP4 box parsing (to cut ffmpeg's output into init + timed fragments) ----
function readBoxes(buf, from, to) { const out = []; let o = from; while (o + 8 <= to) { let size = buf.readUInt32BE(o); const type = buf.toString('latin1', o + 4, o + 8); let hdr = 8; if (size === 1) { size = Number(buf.readBigUInt64BE(o + 8)); hdr = 16; } if (size < hdr || o + size > to) break; out.push({ type, start: o, end: o + size, body: o + hdr }); o += size; } return out; }
function videoTimescale(moov) { // mdhd timescale of the first trak
  for (const trak of readBoxes(moov, 8, moov.length).filter(b => b.type === 'trak')) {
    const mdia = readBoxes(moov, trak.body, trak.end).find(b => b.type === 'mdia'); if (!mdia) continue;
    const mdhd = readBoxes(moov, mdia.body, mdia.end).find(b => b.type === 'mdhd'); if (!mdhd) continue;
    const ver = moov[mdhd.body]; return moov.readUInt32BE(mdhd.body + (ver === 1 ? 20 : 12));
  } return 90000;
}
// track_ID -> timescale for every trak in a moov
function trackScales(moov) {
  const out = new Map();
  for (const trak of readBoxes(moov, 8, moov.length).filter(b => b.type === 'trak')) {
    const kids = readBoxes(moov, trak.body, trak.end); const tkhd = kids.find(b => b.type === 'tkhd'), mdia = kids.find(b => b.type === 'mdia'); if (!tkhd || !mdia) continue;
    const id = moov.readUInt32BE(tkhd.body + (moov[tkhd.body] === 1 ? 20 : 12));
    const mdhd = readBoxes(moov, mdia.body, mdia.end).find(b => b.type === 'mdhd'); if (!mdhd) continue;
    out.set(id, moov.readUInt32BE(mdhd.body + (moov[mdhd.body] === 1 ? 20 : 12)));
  } return out;
}
// ffmpeg always re-bases fragmented output to 0, so the true start (seconds) is added to every traf's tfdt here.
function shiftMoof(moof, scales, secs) {
  if (!secs) return;
  for (const traf of readBoxes(moof, 8, moof.length).filter(b => b.type === 'traf')) {
    const kids = readBoxes(moof, traf.body, traf.end); const tfhd = kids.find(b => b.type === 'tfhd'), tfdt = kids.find(b => b.type === 'tfdt'); if (!tfhd || !tfdt) continue;
    const ts = scales.get(moof.readUInt32BE(tfhd.body + 4)) || 90000, add = Math.round(secs * ts);
    if (moof[tfdt.body] === 1) moof.writeBigUInt64BE(moof.readBigUInt64BE(tfdt.body + 4) + BigInt(add), tfdt.body + 4);
    else moof.writeUInt32BE((moof.readUInt32BE(tfdt.body + 4) + add) >>> 0, tfdt.body + 4);
  }
}
// Duration (seconds) of the first traf: sum of trun sample durations, or sample count x tfhd default duration.
function fragDur(moof, ts) {
  const traf = readBoxes(moof, 8, moof.length).find(b => b.type === 'traf'); if (!traf) return 0;
  const kids = readBoxes(moof, traf.body, traf.end), tfhd = kids.find(b => b.type === 'tfhd');
  let def = 0; if (tfhd) { const fl = moof.readUInt32BE(tfhd.body) & 0xffffff; let o = tfhd.body + 8; if (fl & 1) o += 8; if (fl & 2) o += 4; if (fl & 8) def = moof.readUInt32BE(o); }
  let total = 0;
  for (const trun of kids.filter(b => b.type === 'trun')) {
    const fl = moof.readUInt32BE(trun.body) & 0xffffff, n = moof.readUInt32BE(trun.body + 4); let o = trun.body + 8; if (fl & 1) o += 4; if (fl & 4) o += 4;
    const per = ((fl & 0x100) ? 4 : 0) + ((fl & 0x200) ? 4 : 0) + ((fl & 0x400) ? 4 : 0) + ((fl & 0x800) ? 4 : 0);
    for (let i = 0; i < n; i++) { total += (fl & 0x100) ? moof.readUInt32BE(o) : def; o += per; }
  } return total / ts;
}
function fragTime(moof, ts) { // tfdt of the first traf
  const traf = readBoxes(moof, 8, moof.length).find(b => b.type === 'traf'); if (!traf) return null;
  const tfdt = readBoxes(moof, traf.body, traf.end).find(b => b.type === 'tfdt'); if (!tfdt) return null;
  const ver = moof[tfdt.body]; const v = ver === 1 ? Number(moof.readBigUInt64BE(tfdt.body + 4)) : moof.readUInt32BE(tfdt.body + 4);
  return v / ts;
}

// ---- RAM cache: per video, runs of consecutive fragments ----
// run = { init: Buffer, frags: [{t, buf}], live: bool, listeners: Set<fn> }
const cache = new Map(); let bytes = 0, playhead = new Map(), current = null;
function evict() {
  if (bytes <= CAP) return;
  const all = []; for (const [id, runs] of cache) for (const r of runs) r.frags.forEach((f, i) => all.push({ id, r, i, f, d: Math.abs(f.t - (playhead.get(id) || 0)) + (id === current ? 0 : 1e9) }));
  all.sort((a, b) => b.d - a.d);
  for (const x of all) { if (bytes <= CAP * 0.9) break; if (!x.f.buf) continue; bytes -= x.f.buf.length; x.f.buf = null; }
  for (const [id, runs] of cache) for (const r of runs) { r.frags = r.frags.filter(f => f.buf); } // drop holes (a run must stay contiguous)
  for (const [id, runs] of cache) cache.set(id, runs.filter(r => r.frags.length || r.live));
}
function release(id) { for (const r of cache.get(id) || []) for (const f of r.frags) if (f.buf) bytes -= f.buf.length; cache.delete(id); }

// ---- hover thumbnails: prefetched in the background, kept in RAM ----
// When a video is opened, STOPS evenly spaced keyframe stills (192 px JPEG, ~4 KB each) are grabbed one at a time,
// decoding keyframes only. A hover is answered at once with the nearest still; the exact frame follows on request.
// Prefetching waits while a seek is being served (hard disks are slow at that) and stops when another video opens.
const STOPS = 100;
const thumbs = new Map(); // id -> { d, stills: Map<index, Buffer>, exact: Map<sec, Buffer>, job }
let lastSeekAt = 0;
// Keyframes-only decoding is fastest; some formats (RealVideo in .rm/.avi) give nothing that way, so they are
// remembered and grabbed with normal decoding.
const noKeySkip = new Set();
function grabOnce(file, t, keysOnly) {
  return new Promise(res => execFile(FF, ['-hide_banner', '-loglevel', 'error', ...(keysOnly ? ['-skip_frame', 'nokey'] : []), '-ss', t.toFixed(2), '-i', file,
    '-frames:v', '1', '-vf', 'scale=192:-2', '-q:v', '5', '-f', 'image2', 'pipe:1'], { windowsHide: true, encoding: 'buffer', timeout: 30000, maxBuffer: 4 << 20 },
    (e, so) => res(!e && so && so.length > 100 ? so : null)));
}
async function grabStill(file, t) {
  if (!noKeySkip.has(file)) { const b = await grabOnce(file, t, true); if (b) return b; noKeySkip.add(file); }
  return grabOnce(file, t, false);
}
function startThumbs(id, file, info) {
  for (const [k, th] of thumbs) if (k !== id) { th.stop = true; thumbs.delete(k); }
  if (thumbs.has(id) || !info.duration) return;
  const th = { d: info.duration, stills: new Map(), exact: new Map(), stop: false }; thumbs.set(id, th);
  // coarse first (every 16th stop), then fill in, so the whole bar has something early
  const order = []; for (let step = 16; step >= 1; step >>= 1) for (let i = 0; i < STOPS; i += step) if (!order.includes(i)) order.push(i);
  (async () => {
    for (const i of order) {
      while (!th.stop && Date.now() - lastSeekAt < 2500) await new Promise(r => setTimeout(r, 300));
      if (th.stop) return;
      const buf = await grabStill(file, Math.min(th.d - 0.5, (i + 0.5) / STOPS * th.d)); if (buf) th.stills.set(i, buf);
    }
  })();
}
function nearestStill(th, t) {
  const i = Math.max(0, Math.min(STOPS - 1, Math.floor(t / th.d * STOPS)));
  for (let o = 0; o < STOPS; o++) { if (th.stills.has(i - o)) return th.stills.get(i - o); if (th.stills.has(i + o)) return th.stills.get(i + o); }
  return null;
}

// ---- keyframe index for files without one (FLV): built once in the background, then copy-mode seeks skip the probe ----
const keyIndex = new Map(); // file -> sorted keyframe times (0-based), or 'building'
function buildKeyIndex(file, start) {
  if (keyIndex.has(file)) return; keyIndex.set(file, 'building');
  const ff = spawn(FF, ['-hide_banner', '-loglevel', 'error', '-i', file, '-map', '0:v:0', '-c', 'copy', '-copyts', '-f', 'framecrc', '-'], { windowsHide: true });
  let rest = '', tb = null; const keys = [];
  ff.stdout.on('data', d => { const lines = (rest + d).split('\n'); rest = lines.pop();
    for (const l of lines) { if (!tb) { const m = l.match(/#tb 0: (\d+)\/(\d+)/); if (m) tb = (+m[1]) / (+m[2]); continue; }
      if (/^0,/.test(l) && /F=0x[13579bdf]/i.test(l)) keys.push(+l.split(',')[1] * tb - start); } });
  ff.on('close', code => { if (code === 0 && keys.length) keyIndex.set(file, keys.sort((a, b) => a - b)); else keyIndex.delete(file); });
}
// Timestamp of the keyframe a copy-mode seek to t really starts at (ffmpeg re-bases output to 0 there).
function keyAt(file, t, start) {
  const idx = keyIndex.get(file);
  if (Array.isArray(idx)) { let lo = 0, hi = idx.length - 1, best = 0; while (lo <= hi) { const m = (lo + hi) >> 1; if (idx[m] <= t + 0.001) { best = idx[m]; lo = m + 1; } else hi = m - 1; } return Promise.resolve(Math.max(0, best)); }
  return new Promise(res => execFile(FF, ['-hide_banner', '-loglevel', 'error', '-ss', t.toFixed(3), '-i', file, '-map', '0:v:0', '-c', 'copy', '-copyts', '-frames:v', '1', '-f', 'framecrc', '-'],
    { windowsHide: true, timeout: 15000 }, (e, so) => {
      const tb = String(so).match(/#tb 0: (\d+)\/(\d+)/), row = String(so).match(/^0,\s*(-?\d+),/m);
      res(tb && row ? Math.max(0, (+row[1]) * (+tb[1]) / (+tb[2]) - start) : t);
    }));
}
// Media time is 0-based (file start_time removed); every run is stamped with its true start via -output_ts_offset,
// so fragments land at the right place in the browser's buffer and in the RAM cache.
// Transcoded files are decoded on the NVIDIA GPU (-hwaccel cuda) instead of the CPU; codecs the GPU cannot decode
// (RealVideo, old DivX etc.) fall back to CPU decoding inside ffmpeg. If the GPU cannot be used at all, ffmpeg is
// restarted once without it and GPU decoding stays off until the helper restarts.
let gpuDecode = videoEncoder() === 'h264_nvenc';
async function produce(id, file, info, t, onFrag, onEnd) {
  // Stands in for the ffmpeg process (callers use kill() and stdout pause/resume), across a CPU-decoding restart.
  const handle = { ff: null, killed: false, kill() { this.killed = true; if (this.ff) this.ff.kill(); }, get stdout() { return this.ff.stdout; } };
  const run = useGpu => {
    let gotOutput = false, err = '';
    const ff = startFF(file, info, t, at, useGpu, f => { gotOutput = true; onFrag(f); }, () => {
      if (useGpu && !gotOutput && !handle.killed && (info.grid || /cuda|hwaccel|device|nvdec|cuvid/i.test(err))) {
        if (info.grid) { handle.ff = run(false); return; }   // one video the GPU's decoder refuses: the slower way for this grid only
        gpuDecode = false; process.stderr.write('[stream] GPU decoding unavailable; using CPU decoding.\n');
        handle.ff = run(false); return;
      }
      onEnd();
    }, d => { err += d; });
    return ff;
  };
  const at = info.mode === 'copy' ? await keyAt(file, t, info.start) : t;
  handle.ff = run(info.mode !== 'copy' && gpuDecode);
  return handle;
}
function startFF(file, info, t, at, useGpu, onFrag, onEnd, onErr) {
  const args = info.grid ? ['-hide_banner', '-loglevel', 'error', ...gridArgs(info, t, useGpu)] : ['-hide_banner', '-loglevel', 'error', ...(useGpu ? ['-hwaccel', 'cuda'] : []), '-ss', t.toFixed(3), '-i', file, '-map', '0:v:0', '-map', '0:a:0?'];
  if (info.mode === 'copy') { args.push('-c:v', 'copy'); if (info.vcodec === 'hevc') args.push('-tag:v', 'hvc1'); }
  else args.push(...encoderArgs(info.grid ? '9M' : '6M', info.grid ? '14M' : '12M'));
  args.push('-c:a', 'aac', '-ac', '2', '-b:a', '160k', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', 'pipe:1'); // one fragment per GOP: every fragment starts on a keyframe
  const ff = spawn(FF, args, { windowsHide: true });
  let pend = Buffer.alloc(0), init = null, ts = 90000, moof = null, scales = new Map();
  ff.stdout.on('data', chunk => {
    pend = Buffer.concat([pend, chunk]); let used = 0;
    for (const b of readBoxes(pend, 0, pend.length)) {
      if (b.type === 'ftyp') { used = b.end; continue; }
      if (b.type === 'moov') { init = Buffer.concat([pend.subarray(0, b.end)]); const mv = pend.subarray(b.start, b.end); ts = videoTimescale(mv); scales = trackScales(mv); onFrag({ init }); used = b.end; continue; }
      if (b.type === 'moof') { moof = Buffer.from(pend.subarray(b.start, b.end)); shiftMoof(moof, scales, at); used = b.end; continue; }
      if (b.type === 'mdat' && moof) { const buf = Buffer.concat([moof, pend.subarray(b.start, b.end)]); const t0 = fragTime(moof, ts); onFrag({ t: t0, end: t0 + fragDur(moof, ts), buf }); moof = null; used = b.end; continue; }
      used = b.end;
    }
    pend = pend.subarray(used);
  });
  ff.on('close', () => onEnd());
  ff.stderr.on('data', d => { onErr(String(d)); process.stderr.write('[ffmpeg] ' + d); });
  return ff;
}

let lastHit = Date.now();
let openFiles = 0; // /file responses still being read (one long request can cover minutes of VR playback)
setInterval(() => { if (!openFiles && Date.now() - lastHit > IDLE_MS) process.exit(0); }, 30000).unref();

// One bad request must never take the helper (and every stream it is serving) down.
const server = http.createServer((req, res) => { handle(req, res).catch(e => { console.error('request failed: ' + (e && e.message)); try { if (!res.headersSent) res.statusCode = 500; res.end(); } catch {} }); });
async function handle(req, res) {
  lastHit = Date.now();
  res.setHeader('Cache-Control', 'no-store');
  // only the library server talks to this one: a web page open in a browser must not reach it
  if (req.headers.origin || !/^127\.0\.0\.1(:\d+)?$/.test(req.headers.host || '')) { res.statusCode = 403; res.end(); return; }
  const u = new URL(req.url, 'http://127.0.0.1'); const id = u.searchParams.get('id') || '';
  if (u.pathname === '/ping') { res.end('ok'); return; }
  if (u.pathname === '/debug') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ bytes, current, runs: [...cache].map(([k, rs]) => [k, rs.map(r => ({ live: r.live, n: r.frags.length, from: r.frags[0] && r.frags[0].t, to: r.frags.length && r.frags[r.frags.length - 1].t }))]) })); return; }
  const grid = GRID.test(id), vp = grid ? { p: id } : /^v[1-9]\d{0,8}$/.test(id) ? videoPath(id) : null;
  if (!vp) { res.statusCode = 404; res.end('not found'); return; }
  if (u.pathname === '/file' && !grid) {
    // The original file as-is (no transcode), with Range support.
    let st; try { st = fs.statSync(vp.p); } catch { res.statusCode = 404; res.end(); return; }
    const ext = path.extname(vp.p).toLowerCase();
    res.setHeader('Content-Type', ext === '.webm' ? 'video/webm' : ext === '.mkv' ? 'video/x-matroska' : 'video/mp4');
    res.setHeader('Accept-Ranges', 'bytes');
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    let start = 0, end = st.size - 1;
    if (m) {
      if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(end, +m[2]); } else if (m[2]) start = Math.max(0, st.size - +m[2]);
      if (start > end || start >= st.size) { res.statusCode = 416; res.setHeader('Content-Range', 'bytes */' + st.size); res.end(); return; }
      res.statusCode = 206; res.setHeader('Content-Range', `bytes ${start}-${end}/${st.size}`);
    }
    res.setHeader('Content-Length', Math.max(0, end - start + 1));
    if (req.method === 'HEAD' || !st.size) { res.end(); return; }
    if (m) lastSeekAt = Date.now();   // a player is jumping in this file: thumbnail grabbing waits (same USB drive)
    const rs = fs.createReadStream(vp.p, { start, end }); openFiles++; let done = false;
    const fin = () => { if (!done) { done = true; openFiles--; lastHit = Date.now(); } };
    rs.pipe(res); res.on('close', () => { rs.destroy(); fin(); }); rs.on('error', () => { fin(); res.destroy(); });
    return;
  }
  const info = grid ? await gridInfo(id) : await probe(vp.p);
  if (grid && (!info || !['/info', '/frag', '/release'].includes(u.pathname))) { res.statusCode = 404; res.end('not found'); return; }
  if (grid && u.pathname === '/info') { const { grid: items, ...rest } = info; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ...rest, cells: items.map(x => ({ ...x.cell, id: x.id, d: x.info.duration, audio: x.info.audio })) })); return; }
  if (u.pathname === '/info') {
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(info));
    if (u.searchParams.get('thumbs') !== '0') startThumbs(id, vp.p, info);   // the TV's native player shows no thumbnails
    if (info.mode === 'copy' && /\.flv$/i.test(vp.p)) buildKeyIndex(vp.p, info.start);
    return;
  }
  if (u.pathname === '/release') { release(id); const th = thumbs.get(id); if (th) { th.stop = true; thumbs.delete(id); } res.end('ok'); return; }
  if (u.pathname === '/thumb') {
    // ?near=1: the nearest prefetched still right away (204 if none yet); otherwise the keyframe at t, remembered.
    const t = Math.max(0, +u.searchParams.get('t') || 0); let th = thumbs.get(id);
    if (!th) { startThumbs(id, vp.p, info); th = thumbs.get(id); }   // first touch of the seek bar on a phone: start collecting stills
    res.setHeader('Content-Type', 'image/jpeg');
    if (u.searchParams.get('near')) { const b = th && nearestStill(th, t); if (b) res.end(b); else { res.statusCode = 204; res.end(); } return; }
    const key = Math.round(t); let b = th && th.exact.get(key);
    if (!b) { let gone = false; req.on('close', () => { gone = true; }); b = await grabStill(vp.p, t); if (b && th && th.exact.size < 400) th.exact.set(key, b); if (gone) return; }
    if (b) res.end(b); else { res.statusCode = 204; res.end(); }
    return;
  }
  if (u.pathname !== '/frag') { res.statusCode = 404; res.end(); return; }
  // ---- /frag ----
  if (current && current !== id) release(current);
  current = id; lastSeekAt = Date.now();
  const t = Math.max(0, +u.searchParams.get('t') || 0); playhead.set(id, t);
  res.setHeader('Content-Type', 'video/mp4');
  const runs = cache.get(id) || []; cache.set(id, runs);
  let closed = false, ff = null, sentUpTo = -1;
  // Backpressure: when the browser stops reading (it buffers ~2 min ahead), stop reading ffmpeg too, so it pauses.
  const send = buf => { if (closed) return; if (!res.write(buf) && ff && !ff.stdout.isPaused()) { ff.stdout.pause(); res.once('drain', () => ff && ff.stdout.resume()); } };
  openFiles++;   // one /frag response carries the whole stream: the idle exit must not fire in the middle of it
  req.on('close', () => { if (!closed) { openFiles--; lastHit = Date.now(); } closed = true; if (ff) ff.kill(); });
  // 1) answer from RAM if a cached run covers t
  // RAM cache is used for encoded output only: re-wrapped (copy) sources may have open GOPs, and they re-seek in ~0.1 s anyway.
  let run = info.mode !== 'transcode' ? null : runs.find(r => r.frags.length && r.frags[0].t <= t + 0.01 && (r.frags.length > 1 ? r.frags[r.frags.length - 1].t >= t : false));
  if (run) {
    send(run.init); let i = 0; while (i + 1 < run.frags.length && run.frags[i + 1].t <= t) i++;
    for (; i < run.frags.length; i++) { send(run.frags[i].buf); sentUpTo = run.frags[i].end || run.frags[i].t; playhead.set(id, run.frags[i].t); }
  }
  if (closed) return;
  if (u.searchParams.get('nocont') && sentUpTo >= 0) { res.end(); return; }
  // 2) continue (or start) live production exactly where the cached data ends (no overlap between runs)
  const from = sentUpTo >= 0 ? sentUpTo : t;
  if (from >= info.duration - 0.5) { res.end(); return; }
  const live = { init: null, frags: [], live: true }; runs.push(live);
  ff = await produce(id, vp.p, info, from, f => {
    // Each ffmpeg run has its own encoder parameters, so its init segment always goes out before its fragments
    // (MSE accepts a new init segment between media segments).
    if (f.init) { live.init = f.init; send(f.init); return; }
    if (f.t == null) return;
    if (info.mode === 'transcode') { live.frags.push(f); bytes += f.buf.length; } playhead.set(id, f.t);
    if (f.t >= sentUpTo - 0.01) { send(f.buf); sentUpTo = f.end || f.t; }
    evict();
  }, () => { live.live = false; if (!closed) res.end(); });
  if (closed) ff.kill();
}
server.on('error', e => { if (e.code === 'EADDRINUSE') process.exit(0); throw e; });
server.listen(PORT, '127.0.0.1', () => console.log('stream server on 127.0.0.1:' + PORT));
