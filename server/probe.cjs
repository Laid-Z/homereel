// Reads a video's length, size, codecs and frame rate from what "ffmpeg -i" prints.
const { execFile } = require('node:child_process');
const { ffmpeg } = require('./config.cjs');
const probes = new Map();
const probing = new Map();   // probes on their way, so two requests for one file share one ffmpeg
function probe(file, fresh = false) {
  if (fresh) probes.delete(file);
  if (probes.has(file)) return Promise.resolve(probes.get(file));
  if (probing.has(file)) return probing.get(file);
  const p = probe1(file).finally(() => probing.delete(file)); probing.set(file, p); return p;
}
function probe1(file) {
  return new Promise(res => execFile(ffmpeg(), ['-hide_banner', '-i', file], { windowsHide: true, timeout: 30000 }, (e, so, se) => {
    const t = String(se);
    const dur = (t.match(/Duration: (\d+):(\d+):([\d.]+)/) || []).slice(1).map(Number);
    const start = +((t.match(/start: (-?[\d.]+)/) || [])[1] || 0);
    const vl = t.match(/Stream #\S+.*?Video: (\w+)(?: \(([^)]*)\))?[^\n]*?(\d{2,5})x(\d{2,5})/);
    const al = t.match(/Stream #\S+.*?Audio: (\w+)/);
    const vcodec = vl ? vl[1] : null, profile = vl ? (vl[2] || '') : '', width = vl ? +vl[3] : 0, height = vl ? +vl[4] : 0;
    // frame rate of the video stream ("23.98 fps"), for the TV to switch its output to match; NTSC rates made exact
    const vline = (t.match(/Stream #\S+.*?Video:[^\n]*/) || [''])[0];
    let fps = +((vline.match(/([\d.]+) fps/) || vline.match(/([\d.]+) tbr/) || [])[1] || 0);
    for (const n of [24, 30, 60, 120]) if (Math.abs(fps - n * 1000 / 1001) < 0.01) fps = n * 1000 / 1001;
    const duration = dur.length === 3 ? dur[0] * 3600 + dur[1] * 60 + dur[2] : 0;
    let mode = 'transcode', vmime = 'avc1.640028';
    if (vcodec === 'h264' && !/4:2:2|4:4:4|High 10/i.test(profile)) { mode = 'copy'; vmime = /Baseline/i.test(profile) ? 'avc1.42e01f' : /Main/i.test(profile) ? 'avc1.4d401f' : 'avc1.640028'; }
    else if (vcodec === 'hevc' && !/Main 4:2:2|Rext/i.test(profile)) { mode = 'copy'; vmime = /Main 10/i.test(profile) ? 'hvc1.2.4.L153.B0' : 'hvc1.1.6.L153.B0'; }
    // shape as shown: pixel aspect and phone-style rotation included (used by the grid)
    const dar = (vline.match(/DAR (\d+):(\d+)/) || []).slice(1).map(Number), rotated = /rotation of -?(90|270)\./.test(t);
    let aspect = dar.length === 2 && dar[1] ? dar[0] / dar[1] : height ? width / height : 16 / 9; if (rotated) aspect = 1 / aspect;
    const acodec = al ? al[1] : '';
    // can a browser usually play the file as it is? (anything else is re-wrapped or encoded while it plays)
    const direct = /\.(mp4|m4v|mov|webm|mkv)$/i.test(file) && (mode === 'copy' || /^(vp8|vp9|av1)$/.test(vcodec || '')) && (!acodec || /^(aac|mp3|opus|vorbis|flac)$/.test(acodec));
    const info = { direct, rotated90: rotated, aspect, rotated: /rotation of -?(?!0\.)\d/.test(t), chroma: (vline.match(/yuvj?(4\d\d)p?(10|12)?/) || []).slice(1).join('-').replace(/-$/, ''), duration, start: Math.max(0, start), end: Math.max(0, start) + duration, mode, vcodec, width, height, fps, audio: !!al,
      mime: `video/mp4; codecs="${vmime}${al ? ',mp4a.40.2' : ''}"` };
    if (vcodec && duration) probes.set(file, info);   // a failed look (drive waking up, timeout) is not remembered
    res(info);
  }));
}
module.exports = { probe };
