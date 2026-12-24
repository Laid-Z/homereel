// Small JSON API for the TV page (web/tv.html), used by approved devices only. The TV never loads the whole library:
// this computer answers sorted, filtered pages of 30 items.
//   GET /api/tv/home                       -> {rows:[{key,title,items}]}
//   GET /api/tv/list?key=K&offset=N        -> {title,total,items}   K: recent | random:SEED | vr | actor:NAME | cat:NAME | folder:NAME | search:Q
//   GET /api/tv/actors?offset=N            -> {total,items:[{name,photo,count}]}
//   GET /api/tv/movie?id=vN                -> full record for the detail screen
const library = require('./library.cjs'), { say } = require('./config.cjs');
const PAGE = 30;
let cache = { version: 0 };
const counts = (all, of) => { const m = new Map(); for (const v of all) for (const x of of(v)) m.set(x, (m.get(x) || 0) + 1); return [...m].sort((a, b) => b[1] - a[1]); };
function data() {
  if (cache.version === library.version()) return cache;
  const all = library.all().map(v => library.pub(v, false));
  cache = { version: library.version(), all, byId: new Map(all.map(v => [v.id, v])), recent: [...all].sort((a, b) => String(b.addedAt || '').localeCompare(String(a.addedAt || ''))),
    actors: counts(all, v => v.people).map(([name, count]) => ({ name, count, photo: '' })), topCats: counts(all, v => v.tags).slice(0, 4).map(x => x[0]), topFolders: counts(all, v => [v.folder]).slice(0, 6).map(x => x[0]),
    text: all.map(v => [v.title, v.file, v.folder, v.people.join(' '), v.tags.join(' ')].join(' ').toLowerCase()) };
  return cache;
}
// what a poster card needs, nothing more
const card = v => ({ id: v.id, code: '', t: v.title, p: v.cover, vr: v.vr });

function seeded(seed) { let s = seed >>> 0 || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
function shuffle(list, seed) { const a = [...list], r = seeded(seed); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

function listFor(key) {
  const d = data(), [kind, ...rest] = String(key).split(':'), arg = rest.join(':');
  switch (kind) {
    case 'recent': return { title: say('Recently added', '最近添加'), list: d.recent };
    case 'random': return { title: say('Random picks', '随机推荐'), list: shuffle(d.all, +arg || 1) };
    case 'vr': return { title: 'VR', list: d.recent.filter(v => v.vr) };
    case 'folder': return { title: arg, list: d.recent.filter(v => v.folder === arg) };
    case 'actor': return { title: arg, list: d.recent.filter(v => v.people.includes(arg)) };
    case 'cat': return { title: arg, list: d.recent.filter(v => v.tags.includes(arg)) };
    case 'search': {
      const words = arg.toLowerCase().split(/\s+/).filter(Boolean);
      if (!words.length) return { title: say('Search', '搜索'), list: [] };
      const hits = [];
      for (let i = 0; i < d.all.length && hits.length < 300; i++) if (words.every(w => d.text[i].includes(w))) hits.push(d.all[i]);
      return { title: say('Search: ' + arg, '搜索：' + arg), list: hits };
    }
    default: return { title: '', list: [] };
  }
}

function handle(u) {
  const d = data(), offset = Math.max(0, +u.searchParams.get('offset') || 0);
  switch (u.pathname) {
    case '/api/tv/home': {
      const seed = Math.floor(Math.random() * 1e9);
      const keys = ['recent', 'random:' + seed, ...d.topFolders.map(f => 'folder:' + f), ...d.topCats.map(c => 'cat:' + c), 'vr'];
      return { rows: keys.map(key => { const l = listFor(key); return { key, title: l.title, total: l.list.length, items: l.list.slice(0, PAGE).map(card) }; }).filter(r => r.items.length) };
    }
    case '/api/tv/list': {
      const l = listFor(u.searchParams.get('key') || '');
      return { title: l.title, total: l.list.length, items: l.list.slice(offset, offset + PAGE).map(card) };
    }
    case '/api/tv/actors':
      return { total: d.actors.length, items: d.actors.slice(offset, offset + PAGE * 2) };
    case '/api/tv/movie': {
      const v = d.byId.get(u.searchParams.get('id') || '');
      if (!v) return null;
      return { id: v.id, code: '', title: v.title, poster: v.cover, actors: v.people.map(name => ({ name, photo: '' })), categories: v.tags, plot: v.plot,
        maker: v.folder, date: v.date, runtime: Math.round(v.duration / 60), resolution: v.resolution, region: '', vr: v.vr, stream: v.stream };
    }
  }
  return undefined;
}
module.exports = { handle };
