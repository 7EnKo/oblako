import mammoth from 'mammoth/mammoth.browser.js';
import * as dv from '../../src/lib/docview.js';
import '../../src/app.css';

const stage = document.getElementById('stage');
const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
const near = (x) => Math.round(x);
const count = (s, re) => (s.match(re) || []).length;

async function insert(html) {
  const t = performance.now();
  stage.innerHTML = html;
  await frame();
  return near(performance.now() - t);
}

/* сколько раз поток браузера замирал надолго, пока шёл разбор */
async function watchStalls(job) {
  let worst = 0;
  let stop = false;
  const tick = () => {
    const t0 = performance.now();
    requestAnimationFrame(() => {
      const gap = performance.now() - t0;
      if (gap > worst) worst = gap;
      if (!stop) tick();
    });
  };
  tick();
  await job;
  stop = true;
  await frame();
  return near(worst);
}

window.__bench = async () => {
  const out = {};
  const buf = await (await fetch('./big-doc.docx')).arrayBuffer();
  out.sizeKb = Math.round(buf.byteLength / 1024);
  const urls = [];

  /* 1. мгновенный текст: сколько ждёт человек, прежде чем увидит содержимое */
  let t = performance.now();
  const q = await dv.quickDocText(buf);
  out.quick = { ms: near(performance.now() - t), chars: (q && q.text || '').length };
  out.quick.paintMs = await insert('<pre class="doc-quick">' + dv.esc(q.text) + '</pre>');
  stage.innerHTML = '';

  /* 2. полный разбор в отдельном потоке: сколько окно остаётся живым */
  t = performance.now();
  const job = dv.parseDocxOffThread(buf.slice(0));
  out.worker = { stallMs: await watchStalls(job), ms: near(performance.now() - t) };
  const res = (await job) || {};
  out.worker.htmlKb = Math.round((res.html || '').length / 1024);
  out.worker.imgs = (res.images || []).length;
  t = performance.now();
  const clean = dv.tidy(res.html || '');
  out.worker.tidyMs = near(performance.now() - t);
  out.worker.cleanKb = Math.round(clean.length / 1024);
  out.worker.placeholder = count(clean, /data-di=/g);
  out.worker.paintMs = await insert(clean);
  t = performance.now();
  dv.mountDocImages(stage, res.images || [], urls);
  const first = stage.querySelector('img[data-di]');
  if (first) { first.scrollIntoView({ block: 'center' }); await new Promise((r) => setTimeout(r, 600)); }
  out.worker.imgsShown = count(stage.innerHTML, /blob:/g);
  out.worker.imgsLeft = count(stage.innerHTML, /data-di=/g);
  out.worker.mountMs = near(performance.now() - t);
  dv.releaseDocImages(urls);
  stage.innerHTML = '';

  /* 3. как было: разбор целиком в окне, картинки сразу в тексте */
  t = performance.now();
  const r1 = await mammoth.convertToHtml({ arrayBuffer: buf }, { styleMap: dv.DOCX_STYLE_MAP });
  const raw1 = r1.value || '';
  out.old = { parseMs: near(performance.now() - t), rawKb: Math.round(raw1.length / 1024), img: count(raw1, /<img/g) };
  t = performance.now();
  const html1 = dv.tidy(raw1);
  out.old.tidyMs = near(performance.now() - t);
  out.old.paintMs = await insert(html1);
  stage.innerHTML = '';

  document.getElementById('out').textContent = JSON.stringify(out, null, 1);
  return out;
};

/* Показать готовый документ так же, как в окне приложения: нужно, чтобы
   убедиться, что вид не пострадал. */
window.__show = async (where) => {
  const buf = await (await fetch('./big-doc.docx')).arrayBuffer();
  const res = (await dv.parseDocxOffThread(buf.slice(0))) || {};
  const clean = dv.tidy(res.html || '');
  window.__urls = window.__urls || [];
  stage.innerHTML = '<div class="doc-view docx">' + clean + '</div>';
  dv.mountDocImages(stage, res.images || [], window.__urls);
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const box = stage.querySelector(where || 'table');
  if (box) box.scrollIntoView({ block: 'center' });
  await new Promise((r) => setTimeout(r, 800));
  return { h1: count(clean, /<h1/g), h2: count(clean, /<h2/g), table: count(clean, /<table/g), img: count(clean, /<img/g), blob: count(stage.innerHTML, /blob:/g) };
};
