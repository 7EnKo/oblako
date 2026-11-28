import { renderAsync } from 'docx-preview';

const FILES = ['01-otchet-o-prodazhah.docx', '02-putevoditel-islandiya.docx', '03-instrukciya-po-ohrane-truda.docx',
  '04-kosmicheskie-missii.docx', '05-tehnicheskoe-opisanie-api.docx', '06-menyu-na-nedelyu.docx',
  '07-kurs-istorii-iskusstva.docx', '08-biznes-plan-kofeyni.docx', '09-sravnenie-yazykov.docx',
  '10-klinicheskie-rekomendacii.docx', '11-reglament-russkie-stili.docx', '12-snoski-i-kolontituly.docx', 'big-doc.docx'];

const stage = document.getElementById('stage');
const count = (s, re) => (s.match(re) || []).length;

function host() {
  const h = document.createElement('div');
  h.style.background = '#e9edf3';
  const sh = h.attachShadow({ mode: 'open' });
  const body = document.createElement('div');
  stage.appendChild(h);
  return { h, sh, body };
}

async function one(name, shown) {
  const buf = await (await fetch('./' + name)).arrayBuffer();
  const box = host();
  const t = performance.now();
  await renderAsync(buf, box.body, box.sh, {
    inWrapper: true, breakPages: true, renderHeaders: true, renderFooters: true,
    renderFootnotes: true, renderEndnotes: true, useBase64URL: false, className: 'docx'
  });
  box.sh.appendChild(box.body);
  const ms = Math.round(performance.now() - t);
  const html = box.body.innerHTML;
  const rep = {
    ms, kb: Math.round(html.length / 1024),
    pages: box.body.querySelectorAll('section.docx, .docx-page, [class*=page]').length,
    img: box.body.querySelectorAll('img').length,
    table: box.body.querySelectorAll('table').length,
    colores: count(html, /color:\s*(?!inherit|initial|var)/g),
    jc: count(html, /justify/g),
    center: count(html, /center/g),
    right: count(html, /right;/g),
    header: box.body.querySelectorAll('header, .docx-header').length,
    footer: box.body.querySelectorAll('footer, .docx-footer').length,
    bold: box.body.querySelectorAll('b, strong').length,
    tags: [...new Set([...box.body.querySelectorAll('*')].map((e) => e.tagName.toLowerCase()))].join(',').slice(0, 90)
  };
  if (!shown) { box.h.remove(); } else {
    const kids = [...box.body.children].map((e) => e.tagName.toLowerCase() + '.' + (e.className || '-'));
    rep.structure = kids.slice(0, 4).join(' | ') + (kids.length > 4 ? ' ... всего ' + kids.length : '');
    rep.sections = box.body.querySelectorAll('section').length;
    const sec = box.body.querySelector('section');
    if (sec) rep.pageClass = sec.className + ' | ширина ' + Math.round(sec.getBoundingClientRect().width) + 'px, высота ' + Math.round(sec.getBoundingClientRect().height) + 'px';
    rep.headText = (box.body.querySelector('header') ? box.body.querySelector('header').textContent.trim().slice(0, 40) : '-');
    rep.footText = (box.body.querySelector('footer') ? box.body.querySelector('footer').textContent.trim().slice(0, 40) : '-');
    rep.pageBg = getComputedStyle(box.body.querySelector('section') || box.body).backgroundColor;
  }
  return rep;
}

window.__pages = async (onlyShown) => {
  const out = {};
  for (const f of FILES) {
    out[f] = await one(f, onlyShown ? false : false);
  }
  document.getElementById('out').textContent = JSON.stringify(out, null, 1);
  return out;
};

window.__one = async (name) => {
  stage.innerHTML = '';
  const rep = await one(name, true);
  document.getElementById('out').textContent = JSON.stringify(rep, null, 1);
  return rep;
};
