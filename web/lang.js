// The pages are in English; a button marked data-lang switches to Chinese and back. The choice is a cookie, so the
// server (messages, approval page) and the Android app follow it too.
const ZH = /(?:^|;\s*)hr_lang=zh/.test(document.cookie);
const L = (en, zh) => ZH ? zh : en;
const N = (n, one, zh, many = one + 's') => n + ' ' + (ZH ? zh : n === 1 ? one : many);
document.documentElement.lang = ZH ? 'zh-CN' : 'en';
// fixed text in the HTML: data-zh for the text itself, data-zh-title and so on for attributes
function translatePage() {
  if (!ZH) return;
  for (const el of document.querySelectorAll('[data-zh]')) el.textContent = el.dataset.zh;
  for (const a of ['title', 'placeholder', 'aria-label']) for (const el of document.querySelectorAll(`[data-zh-${a}]`)) el.setAttribute(a, el.getAttribute('data-zh-' + a));
}
document.addEventListener('click', e => {
  if (!e.target.closest('[data-lang]')) return;
  document.cookie = 'hr_lang=' + (ZH ? 'en' : 'zh') + '; path=/; max-age=31536000; samesite=lax'; location.reload();
});
