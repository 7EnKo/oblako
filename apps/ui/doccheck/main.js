import { docKind, renderMarkdown, renderDocx, DOCX_STYLE_MAP, tidy } from '../src/lib/docview.js';
import mammoth from 'mammoth/mammoth.browser.js';

const FILES = ['01-otchet-o-prodazhah.docx', '02-putevoditel-islandiya.docx', '03-instrukciya-po-ohrane-truda.docx',
  '04-kosmicheskie-missii.docx', '05-tehnicheskoe-opisanie-api.docx', '06-menyu-na-nedelyu.docx',
  '07-kurs-istorii-iskusstva.docx', '08-biznes-plan-kofeyni.docx', '09-sravnenie-yazykov.docx',
  '10-klinicheskie-rekomendacii.docx', '11-reglament-russkie-stili.docx', '12-snoski-i-kolontituly.docx'];

const MD = '# Отчёт\n\nТекст со **жирным** и `кодом`.\n\n| Ключ | Значение |\n|---|---|\n| Визиты | 1234 |\n\n- первый\n- второй\n\n```js\nconst x = 1;\n```\n';

const count = (s, re) => (s.match(re) || []).length;

window.__run = async () => {
  const out = { md: {}, files: {} };
  const md = renderMarkdown(MD);
  out.md = { h1: count(md, /<h1/g), table: count(md, /<table/g), li: count(md, /<li/g), strong: count(md, /<strong/g), hljs: count(md, /class="hljs"/g), link: count(md, /href=/g) };
  out.kinds = { md: docKind('a.md'), docx: docKind('a.docx'), py: docKind('a.py'), html: docKind('a.html'), txt: docKind('a.txt') };
  for (const f of FILES) {
    const buf = await (await fetch('./' + f)).arrayBuffer();
    let html = '';
    try { html = tidy((await mammoth.convertToHtml({ arrayBuffer: buf }, { styleMap: DOCX_STYLE_MAP })).value || ''); }
    catch (e) { out.files[f] = { error: String((e && e.message) || e).slice(0, 90) }; continue; }
    out.files[f] = {
      h1: count(html, /<h1/g), h2: count(html, /<h2/g), h3: count(html, /<h3/g),
      p: count(html, /<p>/g), li: count(html, /<li>/g), table: count(html, /<table/g),
      strong: count(html, /<strong/g), em: count(html, /<em/g), img: count(html, /<img/g),
      bytes: buf.byteLength,
      text: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90),
      tail: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(-170),
      anchors: count(html, /footnote-ref/g), notes: count(html, /<ol/g)
    };
  }
  document.getElementById('out').textContent = JSON.stringify(out, null, 1);
  return out;
};
