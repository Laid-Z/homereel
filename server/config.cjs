// Settings and paths. Everything personal (folders, library, covers, devices) lives in data/, which git ignores.
const fs = require('node:fs'), path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const root = path.join(__dirname, '..');
const dataDir = path.resolve(process.env.HOMEREEL_DATA || path.join(root, 'data'));
const coversDir = path.join(dataDir, 'covers');
fs.mkdirSync(coversDir, { recursive: true });

const file = path.join(dataDir, 'config.json');
const config = { folders: [], port: 8460, ffmpeg: '', encoder: '', name: '' };
try { Object.assign(config, JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))); }
catch (e) { if (e.code !== 'ENOENT') { console.error('data/config.json cannot be read: ' + e.message); process.exit(1); } }
if (process.env.HOMEREEL_PORT) config.port = +process.env.HOMEREEL_PORT;

// Written to a side file first, so a crash in the middle never leaves half a file.
function writeJson(target, value) { fs.writeFileSync(target + '.tmp', JSON.stringify(value, null, 1)); fs.renameSync(target + '.tmp', target); }
const saveConfig = () => writeJson(file, { folders: config.folders, port: config.port, ffmpeg: config.ffmpeg, encoder: config.encoder, name: config.name });

// ffmpeg: data/config.json "ffmpeg", then FFMPEG_PATH, then a copy in bin/, then the PATH.
let found;
function ffmpeg() {
  if (found !== undefined) return found;
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  for (const c of [config.ffmpeg, process.env.FFMPEG_PATH, path.join(root, 'bin', exe), 'ffmpeg'].filter(Boolean)) {
    try { execFileSync(c, ['-version'], { windowsHide: true, stdio: 'ignore', timeout: 10000 }); return (found = c); } catch {}
  }
  return (found = '');
}

// The first H.264 encoder that really works on this computer (being listed by ffmpeg does not mean the hardware is there).
const quality = {
  h264_nvenc: (b, m) => ['-preset', 'p4', '-tune', 'll', '-rc', 'vbr', '-cq', '23', '-b:v', b, '-maxrate', m, '-bufsize', '12M', '-forced-idr', '1'],
  h264_videotoolbox: (b, m) => ['-b:v', b, '-maxrate', m, '-bufsize', '12M', '-realtime', '1'],
  h264_qsv: (b, m) => ['-preset', 'veryfast', '-b:v', b, '-maxrate', m, '-bufsize', '12M', '-forced_idr', '1'],
  h264_amf: (b, m) => ['-quality', 'speed', '-rc', 'vbr_peak', '-b:v', b, '-maxrate', m, '-bufsize', '12M', '-forced_idr', '1'],
  libx264: (b, m) => ['-preset', 'veryfast', '-tune', 'zerolatency', '-crf', '23', '-maxrate', m, '-bufsize', '12M', '-sc_threshold', '0'],
  h264_mf: (b, m) => ['-b:v', b],   // Windows' own encoder, for ffmpeg builds without libx264
};
let encoder;
function videoEncoder() {
  if (encoder) return encoder;
  const wanted = process.env.HOMEREEL_ENCODER || config.encoder;   // set by hand, if the automatic choice does badly
  if (quality[wanted]) return (encoder = wanted);
  for (const name of Object.keys(quality)) {
    const r = spawnSync(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=640x360:r=30:d=0.3', ...argsFor(name, '2M', '4M'), '-f', 'null', '-'], { windowsHide: true, timeout: 15000 });
    if (r.status === 0) { encoder = name; break; }
  }
  return encoder || (encoder = 'libx264');
}
// IDR every 2 s (not just I-frames): a browser's hardware decoder can only start a cached fragment on a true IDR frame.
const argsFor = (name, bitrate, max) => ['-c:v', name, ...quality[name](bitrate, max), '-force_key_frames', 'expr:gte(t,n_forced*2)', '-g', '600', '-bf', '0', '-profile:v', name === 'h264_mf' ? '100' : 'high', '-pix_fmt', name === 'h264_qsv' ? 'nv12' : 'yuv420p'];
const encoderArgs = (bitrate, max) => argsFor(videoEncoder(), bitrate, max);

// Messages people see exist in English and Chinese; the server picks one per request (cookie hr_lang, see web/lang.js).
const say = (en, zh) => ({ en, zh });
const fault = (en, zh) => Object.assign(new Error(en), { say: say(en, zh) });
const inLang = (obj, zh) => JSON.stringify(obj, (k, v) => v && typeof v === 'object' && v.en !== undefined && v.zh !== undefined ? (zh ? v.zh : v.en) : v);
module.exports = { say, fault, inLang, root, dataDir, coversDir, config, saveConfig, writeJson, ffmpeg, videoEncoder, encoderArgs };
