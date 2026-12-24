// End-to-end check: makes small sample videos with ffmpeg, starts HomeReel with an empty library in a temporary folder
// (test/tmp, removed afterwards), and tests scanning, playing, converting, the TV grid, device approval and casting.
//   node test/smoke.cjs
const fs = require('node:fs'), path = require('node:path'), http = require('node:http'), os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const tmp = path.join(__dirname, 'tmp'), media = path.join(tmp, 'media 媒体'), PORT = 8570;
fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(path.join(media, 'Films'), { recursive: true }); fs.mkdirSync(path.join(media, 'Holiday', 'Beach'), { recursive: true });
process.env.HOMEREEL_DATA = path.join(tmp, 'data'); process.env.HOMEREEL_PORT = String(PORT);
const { ffmpeg, encoderArgs, videoEncoder } = require('../server/config.cjs');
let bad = 0; const ok = (name, good, note = '') => { if (!good) bad++; console.log((good ? '  ok    ' : '  FAIL  ') + name + (note !== '' ? '   ' + note : '')); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
function call(p, { method = 'GET', headers = {}, body, port = PORT, raw } = {}) {
  return new Promise((res, rej) => { const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, x => { const b = []; x.on('data', c => b.push(c)); x.on('end', () => {
    let d = Buffer.concat(b); if (x.headers['content-encoding'] === 'gzip') d = require('node:zlib').gunzipSync(d); let j; if (!raw) try { j = JSON.parse(d); } catch {} res({ code: x.statusCode, headers: x.headers, data: d, json: j }); }); });
  r.on('error', rej); r.setTimeout(60000, () => r.destroy(new Error('timeout ' + p))); r.end(body && JSON.stringify(body)); });
}
const own = { 'X-Library-Admin': '1' }, admin = (p, body) => call('/admin/api/' + p, { method: body ? 'POST' : 'GET', headers: own, body });
function make(name, size, seconds, codec) {
  const r = spawnSync(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=${size}:r=30:d=${seconds}`, '-f', 'lavfi', '-i', `sine=f=440:d=${seconds}`, ...codec, '-shortest', path.join(media, name)], { windowsHide: true, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('cannot make ' + name + ': ' + r.stderr);
}
async function scanned() { for (let i = 0; i < 300; i++) { const s = (await admin('library')).json; if (!s.scan.running && s.scan.finishedAt) return s; await sleep(200); } throw new Error('scan did not end'); }
const list = async () => (await call('/api/library')).json.videos;

async function main() {
  if (!ffmpeg()) throw new Error('ffmpeg was not found');
  console.log('ffmpeg: found, encoder: ' + videoEncoder());
  const h264 = [...encoderArgs('4M', '8M'), '-c:a', 'aac'];
  make('Holiday/Beach/Beach.Day.2024-05-31.1080p.WEB-DL.mp4', '1920x1080', 20, h264); make('Holiday/Phone portrait.mp4', '720x1280', 20, h264); make('Films/Big.mkv', '1280x720', 12, h264);
  make('Films/Story CD1.avi', '640x480', 10, ['-c:v', 'mpeg4', '-c:a', 'mp3']); make('Films/Dome 180 SBS.mp4', '1440x720', 8, h264);
  fs.writeFileSync(path.join(media, 'Films/broken.mp4'), 'not a video');
  fs.writeFileSync(path.join(media, 'Films/Big.nfo'), '<movie><title>Big &amp; Sharp</title><year>2020</year><genre>Test</genre><actor><name>Sample Person</name><role>x</role></actor></movie>');
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.cjs')], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true, env: process.env });
  let log = ''; server.stdout.on('data', d => { log += d; });
  try {
    for (let i = 0; i < 60; i++) { try { await call('/icon.svg'); break; } catch { await sleep(150); } }
    console.log('Library');
    ok('pages load', (await call('/')).code === 200 && (await call('/admin', { headers: own })).code === 200);
    const nope = await admin('library/add', { path: path.join(tmp, 'nope') }); ok('a missing folder is refused', nope.code === 400 && nope.json.error.startsWith('Folder not found'));
    ok('a pasted path with quotes works', (await admin('library/add', { path: '"' + media + '"' })).code === 200);
    let s = await scanned(), v = await list(); const by = n => v.find(x => x.file.startsWith(n));
    ok('five videos found, the broken one reported', v.length === 5 && s.scan.failed === 1, `${v.length} found, ${s.scan.failed} failed`);
    ok('title and date from the file name', by('Beach')?.title === 'Beach Day 2024-05-31' && by('Beach').date === '2024-05-31', by('Beach')?.title);
    ok('title, tag and person from the .nfo', by('Big')?.title === 'Big & Sharp' && by('Big').tags[0] === 'Test' && by('Big').people[0] === 'Sample Person');
    ok('portrait size, VR and conversion flags', by('Phone')?.height === 1280 && by('Dome')?.vr && by('Story')?.stream && !by('Beach')?.stream);
    ok('every video has a cover', (await Promise.all(v.map(x => call(x.cover, { raw: true })))).every(r => r.code === 200 && r.data[0] === 0xff));
    const story = by('Story').id, beach = by('Beach').id, phone = by('Phone').id;
    await admin('library/edit', { id: story, title: 'My Story', tags: ['Mine'] });
    fs.renameSync(path.join(media, 'Films/Story CD1.avi'), path.join(media, 'Films/Moved CD1.avi')); fs.rmSync(path.join(media, 'Films/Dome 180 SBS.mp4'));
    await admin('library/scan', {}); await sleep(200); s = await scanned(); v = await list();
    ok('a renamed file keeps its record, a deleted one goes', v.length === 4 && v.find(x => x.id === story)?.title === 'My Story' && by('Moved')?.id === story, `moved ${s.scan.moved}, removed ${s.scan.removed}`);
    fs.renameSync(media, media + '-away'); await admin('library/scan', {}); await sleep(200); await scanned();
    ok('an unplugged drive does not empty the library', (await list()).length === 4); fs.renameSync(media + '-away', media);

    console.log('Playing');
    const part = await call('/stream/file?id=' + beach, { headers: { Range: 'bytes=0-99' }, raw: true });
    ok('original file with Range', part.code === 206 && part.data.length === 100);
    const info = await call('/stream/info?id=' + story), frag = await call('/stream/frag?id=' + story + '&t=0', { raw: true });
    ok('an AVI is converted while it plays', info.json?.mode === 'transcode' && frag.code === 200 && frag.data.includes('moof'), `${frag.data.length} bytes`);
    ok('preview picture', (await call('/stream/thumb?id=' + beach + '&t=5', { raw: true })).data[0] === 0xff);
    const grid = `${beach}@0@1_${phone}@3@0_${story}@0@0`, gi = await call('/stream/info?id=' + grid), gf = await call('/stream/frag?id=' + grid + '&t=0', { raw: true });
    ok('three videos in one TV picture', gi.json?.width === 1920 && gf.data.includes('moof'), `${gf.data.length} bytes`);
    ok('unknown videos are refused', (await call('/stream/info?id=v999')).code === 404);

    console.log('Access');
    ok('a changed address name is refused', (await call('/api/library', { headers: { Host: 'example.com' } })).code === 403);
    ok('the manager needs its own header', (await call('/admin/api/library')).code === 403);
    ok('no way out of the covers folder', (await call('/covers/../library.json')).code === 404 && (await call('/covers/%2e%2e/library.json')).code === 404);
    const ua = { 'User-Agent': 'HomeReelApp/1.9 tv' };
    ok('an unknown app gets nothing', (await call('/api/library', { headers: ua })).code === 401 && (await call('/stream/file?id=' + beach, { headers: ua })).code === 401);
    const asked = await call('/request', { method: 'POST', headers: { ...ua, 'Content-Type': 'application/x-www-form-urlencoded' } }), tv = { ...ua, Cookie: asked.headers['set-cookie'][0].split(';')[0] };
    ok('waiting is not approved', (await call('/api/tv/home', { headers: tv })).code === 401);
    const devices = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'devices.json'))), id = Object.keys(devices)[0];
    await admin('approve', { id }); const home = await call('/api/tv/home', { headers: tv });
    ok('approved TV gets its page', home.code === 200 && home.json.rows.length > 0 && (await call('/tv', { headers: tv })).code === 200, home.json?.rows?.map(r => r.title).join(', '));
    const zh = { ...tv, Cookie: tv.Cookie + '; hr_lang=zh' };
    ok('English unless Chinese is chosen', home.json.rows[0].title === 'Recently added' && (await call('/api/tv/home', { headers: zh })).json.rows[0].title === '最近添加' && (await call('/lang.js', { raw: true })).code === 200);
    ok('no full paths leave this computer', !(await call('/api/library', { headers: tv })).data.includes('path"'));

    console.log('Casting');
    const wait = () => call('/api/cast/wait', { headers: tv }), send = cmd => call('/api/cast/send', { method: 'POST', headers: own, body: { target: id, cmd } });
    let w = wait(); await sleep(200); const targets = (await call('/api/cast/targets')).json.targets;
    ok('the TV is offered as a target', targets.length === 1);
    await send({ type: 'play', id: grid, t: 0 }); ok('play a grid', (await w).json.id === grid);
    w = wait(); await sleep(100); await send({ type: 'tile', v: beach, by: 30 }); ok('move one video of it', (await w).json.by === 30);
    ok('nonsense is refused', (await send({ type: 'play', id: '../x' })).code === 400);
    await admin('revoke', { id }); ok('a revoked TV is out at once', (await call('/api/tv/home', { headers: tv })).code === 401);
  } finally { server.kill(); await sleep(500); try { await call('/ping', { port: PORT + 2 }).then(() => call('/release?id=v1', { port: PORT + 2 })); } catch {} }
  if (/error/i.test(log)) console.log(log);
}
main().catch(e => { bad++; console.error(e); }).finally(async () => { await sleep(300); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); console.log(bad ? `\n${bad} check(s) failed` : '\nAll checks passed'); process.exit(bad ? 1 : 0); });
