import { renderDocxPage, clearDocxPage } from '../../src/lib/docxpage.js';

const stage = document.getElementById('stage');
window.__render = async (name) => {
  stage.innerHTML = '';
  const host = document.createElement('div');
  stage.appendChild(host);
  const buf = await (await fetch('./' + name)).arrayBuffer();
  let err = '';
  let res = null;
  try { res = await renderDocxPage(buf, host); } catch (e) { err = String(e && e.message || e); }
  const sh = host.shadowRoot;
  const styles = sh ? [...sh.querySelectorAll('style')].map((s) => s.textContent).join('\n') : '';
  window.__last = { host, buf };
  return {
    name, sizeKb: Math.round(buf.byteLength / 1024), res, err,
    stylesKb: Math.round(styles.length / 1024),
    внешниеСсылки: (styles.match(/url\(\s*['"]?https?:/gi) || []).length,
    импорты: (styles.match(/@import/gi) || []).length,
    опасное: (styles.match(/javascript:/gi) || []).length,
    узлов: sh ? sh.querySelectorAll('*').length : 0,
    ширина: sh && sh.querySelector('section') ? Math.round(sh.querySelector('section').getBoundingClientRect().width) : 0,
    заголовокДокумента: sh ? (sh.querySelector('section') ? sh.querySelector('section').innerText.trim().slice(0, 40) : '-') : '-'
  };
};
window.__clear = () => { if (window.__last) clearDocxPage(window.__last.host); return true; };
