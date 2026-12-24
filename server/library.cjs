// The library: finds the videos in the chosen folders, reads their length and size with ffmpeg, takes a cover picture
// and keeps the list in data/library.json. Nothing is looked up on the internet and no video file is ever changed.
// Next to a video, two things are used if they are there: "<name>.nfo" (the Kodi/Jellyfin format: title, year, genres,
// actors) and a picture "<name>.jpg", "<name>-poster.jpg" or "<name>-thumb.jpg".
const fs = require('node:fs'), fsp = fs.promises, path = require('node:path');
const { execFile } = require('node:child_process');
const { dataDir, coversDir, config, saveConfig, writeJson, ffmpeg, say, fault } = require('./config.cjs');
const { probe } = require('./probe.cjs');

const VIDEO = /\.(mp4|m4v|mkv|webm|mov|avi|wmv|flv|mpg|mpeg|ts|m2ts|vob|3gp|divx|rm|rmvb|asf|ogv)$/i;
const SKIP_DIR = /^(\$RECYCLE\.BIN|System Volume Information|node_modules|\..*)$/i;
const file = path.join(dataDir, 'library.json');
let lib = { next: 1, videos: [] };
try { lib = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw new Error('data/library.json cannot be read: ' + e.message); }
let byId = new Map(), version = Date.now();
function changed(save = true) { byId = new Map(lib.videos.map(v => [v.id, v])); version++; if (save) writeJson(file, lib); }
changed(false);

const win = process.platform === 'win32';
const key = p => win ? p.toLowerCase() : p;
const inside = (p, dir) => { const d = key(path.resolve(dir)), q = key(path.resolve(p)); return q === d || q.startsWith(d.endsWith(path.sep) ? d : d + path.sep); };

// ---- what a file name says
const NOISE = /\b(2160p|1080p|720p|480p|4k|uhd|fhd|hdr10?|web[ .-]?dl|web[ .-]?rip|blu[ .-]?ray|bdrip|dvdrip|hdtv|x26[45]|h\.?26[45]|hevc|av1|aac|ac3|dts|10bit)\b/gi;
function fromName(p) {
  const base = path.basename(p).replace(/\.[^.]+$/, '');
  const d = base.match(/(?<!\d)((?:19|20)\d{2})[-._ ]?(0[1-9]|1[0-2])[-._ ]?(0[1-9]|[12]\d|3[01])(?!\d)/), y = base.match(/[(\[]((?:19|20)\d{2})[)\]]/);
  const title = base.replace(NOISE, ' ').replace(/[._]+/g, ' ').replace(/[(\[]\s*[)\]]/g, ' ').replace(/\s{2,}/g, ' ').replace(/^[\s-]+|[\s-]+$/g, '');
  return { title: title || base, date: d ? `${d[1]}-${d[2]}-${d[3]}` : y ? y[1] : '' };
}
const decode = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&amp;/g, '&').trim();
async function fromNfo(p) {
  let x; try { x = await fsp.readFile(p.replace(/\.[^.]+$/, '.nfo'), 'utf8'); } catch { return {}; }
  const all = (tag, s = x) => [...s.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'gi'))].map(m => decode(m[1])).filter(Boolean);
  return { title: all('title')[0], date: all('premiered')[0] || all('releasedate')[0] || all('year')[0], plot: all('plot')[0],
    tags: [...new Set([...all('genre'), ...all('tag')])], people: [...new Set([...x.matchAll(/<actor>([\s\S]*?)<\/actor>/gi)].flatMap(m => all('name', m[1]).slice(0, 1)))] };
}
const resolution = (w, h) => { const s = Math.min(w, h), l = Math.max(w, h); return !s ? '' : l >= 7000 ? '8K' : l >= 3200 || s >= 2000 ? '4K' : s >= 1400 ? '2K' : s >= 1000 || l >= 1900 ? '1080P' : s >= 700 ? '720P' : s >= 460 ? '480P' : '360P'; };

// ---- cover pictures: a file next to the video, otherwise a frame from 20 % into it
async function makeCover(v) {
  const out = path.join(coversDir, v.id + '.jpg'), stem = v.path.replace(/\.[^.]+$/, '');
  let src = null; for (const s of ['.jpg', '-poster.jpg', '-thumb.jpg', '.jpeg', '.png', '.webp']) if (fs.existsSync(stem + s)) { src = stem + s; break; }
  const run = args => new Promise(res => execFile(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-y', ...args, '-frames:v', '1', '-vf', "scale='min(640,iw)':-2", '-q:v', '4', '-f', 'image2', out], { windowsHide: true, timeout: 60000 }, e => {
    let ok = !e; try { ok = ok && fs.statSync(out).size > 200; } catch { ok = false; } if (!ok) fs.rmSync(out, { force: true }); res(ok); }));
  if (src && await run(['-i', src])) return 'file';
  const t = (v.duration || 0) * 0.2;
  if (await run(['-ss', t.toFixed(2), '-i', v.path]) || (t > 0 && await run(['-i', v.path]))) return 'frame';
  return '';
}

// ---- scanning
let state = { running: false, step: '', done: 0, total: 0, added: 0, removed: 0, moved: 0, failed: 0, notes: [], finishedAt: 0 };
let cancel = false;
async function walk(dir, out) {
  let list; try { list = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return e; }
  for (const e of list) {
    if (cancel) return;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIR.test(e.name)) { const err = await walk(p, out); if (err) state.notes.push(say('Folder skipped, it cannot be read: ' + p, '读不了这个文件夹，已跳过：' + p)); } }
    else if (e.isFile() && VIDEO.test(e.name) && !/^\._/.test(e.name)) out.push(p);
  }
}
async function pool(items, n, work) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length && !cancel) await work(items[i++]); })); }

async function scan() {
  if (state.running) return false;
  cancel = false; state = { running: true, step: say('Looking for videos', '查找视频'), done: 0, total: 0, added: 0, removed: 0, moved: 0, failed: 0, notes: [], finishedAt: 0 };
  try {
    if (!ffmpeg()) throw fault('ffmpeg was not found. Please install it first (see the README).', '没有找到 ffmpeg，请先安装（见 README）');
    // A folder that cannot be read now (drive unplugged) keeps its videos in the library.
    const files = [], offline = [];
    for (const f of config.folders) {
      const before = files.length, bad = await walk(f, files);
      // an empty folder that had videos is most likely a mount point whose drive is not connected
      if (bad || (files.length === before && lib.videos.some(v => inside(v.path, f)))) { files.length = before; offline.push(f); state.notes.push(say('Not available or empty now, its videos stay listed: ' + f, '现在打不开或是空的，保留原有记录：' + f)); }
    }
    if (cancel) return true;
    const onDisk = new Map(files.map(p => [key(p), p])), known = new Map(lib.videos.map(v => [key(v.path), v]));
    // a readable parent with an unreadable sub-folder must not drop that sub-folder's videos either
    const missing = lib.videos.filter(v => !onDisk.has(key(v.path)) && !offline.some(f => inside(v.path, f)) && !(config.folders.some(f => inside(v.path, f)) && unreadable(v.path)));
    const jobs = [];
    for (const [k, p] of onDisk) {
      let st; try { st = await fsp.stat(p); } catch { continue; }
      let v = known.get(k);
      if (!v) { // moved or renamed: same size and same time stamp as one that disappeared
        const i = missing.findIndex(m => m.size === st.size && Math.abs(m.mtime - st.mtimeMs) < 2000);
        if (i >= 0) { v = missing.splice(i, 1)[0]; const auto = v.title === fromName(v.path).title; v.path = p; if (auto && !v.edited) v.title = fromName(p).title; state.moved++; }
      }
      if (!v) { v = { id: 'v' + lib.next++, path: p, isNew: true }; }
      else if (v.size === st.size && Math.abs(v.mtime - st.mtimeMs) < 2000 && v.duration) continue;
      jobs.push({ v, st });
    }
    const gone = new Set(missing.map(v => v.id));
    if (gone.size) { lib.videos = lib.videos.filter(v => !gone.has(v.id)); for (const id of gone) fs.rmSync(path.join(coversDir, id + '.jpg'), { force: true }); state.removed = gone.size; }
    changed();
    state.step = say('Reading details and making covers', '读取信息和封面'); state.total = jobs.length;
    let since = Date.now();
    await pool(jobs, 3, async ({ v, st }) => {
      const info = await probe(v.path, true);
      state.done++;
      if (!info.vcodec || !info.duration) { state.failed++; state.notes.push(say('Not a playable video, or incomplete: ' + v.path, '不是能播放的视频，或文件不完整：' + v.path)); return; }
      const nfo = await fromNfo(v.path), name = fromName(v.path);
      Object.assign(v, { size: st.size, mtime: st.mtimeMs, addedAt: v.addedAt || new Date().toISOString(), createdAt: new Date(st.birthtimeMs || st.mtimeMs).toISOString(),
        duration: Math.round(info.duration), width: info.rotated90 ? info.height : info.width, height: info.rotated90 ? info.width : info.height, direct: info.direct, vr: /(^|[^a-z])(vr|sbs)([^a-z]|$)|(180|360)[ _x.-]*(sbs|vr|lr|mono)|fisheye/i.test(path.basename(v.path)) });
      v.resolution = resolution(v.width, v.height);
      if (!v.edited) Object.assign(v, { title: nfo.title || name.title, date: nfo.date || name.date, plot: nfo.plot || '', tags: nfo.tags || [], people: nfo.people || [] });
      v.cover = await makeCover(v);
      if (v.isNew) { delete v.isNew; lib.videos.push(v); state.added++; }
      if (Date.now() - since > 5000) { since = Date.now(); changed(); }
    });
    changed();
  } catch (e) { state.notes.push(e.say || e.message); state.error = e.message; }
  finally { state.running = false; state.cancelled = cancel; state.step = ''; state.finishedAt = Date.now(); state.notes = state.notes.slice(0, 50); }
  return true;
}
// is the nearest folder above this file there, but closed to us?
function unreadable(p) { const dir = path.dirname(p); if (!fs.existsSync(dir)) return false; try { fs.readdirSync(dir); return false; } catch { return true; } }

// ---- folders
function addFolder(raw) {
  // pasted paths may carry quotes or invisible marks (Explorer's "Copy as path")
  let p = String(raw || '').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').trim().replace(/^["“”]+|["“”]+$/g, '').trim();
  if (win && /^[A-Za-z]:$/.test(p)) p += '\\';
  if (!path.isAbsolute(p)) throw fault('Please enter the full path.', '请写完整路径');
  p = path.resolve(p);
  let st; try { st = fs.statSync(p); } catch { throw fault('Folder not found: ' + p, '找不到这个文件夹：' + p); }
  if (!st.isDirectory()) throw fault('This is not a folder: ' + p, '这不是文件夹：' + p);
  const over = config.folders.find(f => inside(p, f)); if (over) throw fault('Already covered by this folder: ' + over, '已经包含在这个文件夹里了：' + over);
  config.folders = config.folders.filter(f => !inside(f, p)).concat(p); saveConfig(); return p;
}
// Removing a folder only takes its videos out of the library; the files stay where they are.
function removeFolder(p) {
  config.folders = config.folders.filter(f => f !== p); saveConfig();
  const out = lib.videos.filter(v => !config.folders.some(f => inside(v.path, f)));
  for (const v of out) fs.rmSync(path.join(coversDir, v.id + '.jpg'), { force: true });
  lib.videos = lib.videos.filter(v => !out.includes(v)); changed();
}
// Folder chooser of the settings page (this computer only).
async function browse(p) {
  if (!p) {
    if (win) { const drives = []; for (let c = 65; c <= 90; c++) { const d = String.fromCharCode(c) + ':\\'; if (fs.existsSync(d)) drives.push({ name: d, path: d }); } return { path: '', parent: null, folders: drives }; }
    p = '/';
  }
  p = path.resolve(p);
  const list = (await fsp.readdir(p, { withFileTypes: true })).filter(e => e.isDirectory() && !SKIP_DIR.test(e.name)).map(e => ({ name: e.name, path: path.join(p, e.name) })).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const up = path.dirname(p); return { path: p, parent: up === p ? (win ? '' : null) : up, folders: list };
}

function edit(id, patch) {
  const v = byId.get(id); if (!v) return null;
  const words = x => [...new Set((Array.isArray(x) ? x : []).map(s => String(s).trim().slice(0, 60)).filter(Boolean))].slice(0, 60);
  if (typeof patch.title === 'string' && patch.title.trim()) v.title = patch.title.trim().slice(0, 300);
  if (typeof patch.date === 'string') v.date = /^(\d{4}(-\d{2}-\d{2})?)?$/.test(patch.date) ? patch.date : v.date;
  if (patch.tags) v.tags = words(patch.tags); if (patch.people) v.people = words(patch.people);
  v.edited = true; changed(); return v;
}

// What the pages get. Full paths are only told to this computer; phones and TVs see the folder's name.
const pub = (v, local) => ({ id: v.id, title: v.title, date: v.date || '', plot: v.plot || '', tags: v.tags || [], people: v.people || [], folder: path.basename(path.dirname(v.path)) || path.dirname(v.path), file: path.basename(v.path), ...(local ? { path: v.path } : {}),
  createdAt: v.createdAt, addedAt: v.addedAt, duration: v.duration, width: v.width, height: v.height, resolution: v.resolution, vr: !!v.vr, stream: !v.direct, size: v.size, cover: v.cover ? `/covers/${v.id}.jpg?${Math.round(v.mtime / 1000)}` : '' });

module.exports = { all: () => lib.videos, get: id => byId.get(id), pub, version: () => version, scan, scanState: () => state, cancelScan: () => { cancel = true; }, addFolder, removeFolder, browse, edit, inside };
