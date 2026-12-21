<!-- ============================================================
  Страницы PDF-документа — только сами страницы.

  Просмотрщик браузера показывает документ вместе с полосой инструментов
  (там и правка, и рисование), а нам нужны только страницы. Поэтому каждую
  страницу рисуем сами, в холст, и показываем подряд, как листы. Лист
  рисуется, когда подходит к виду, — длинный документ не тормозит.

  Первая страница заодно становится снимком для истории просмотра: тогда
  у документа в истории видно его начало, а не пустой белый лист.

  Библиотека разбора PDF весит много и собирается отдельным куском —
  только когда документ и правда открыли. Если документ не поддался
  (заперт паролем, оборвалась связь), говорим наверх — там покажут
  прежней рамкой браузера, но уже без полосы инструментов.
  ============================================================ -->
<script>
  import { onMount, tick } from 'svelte';
  import { histImageThumb } from './history.js';

  let { src = '', alt = '', onfirst, onfail } = $props();

  let boxEl = $state(null);
  let pages = $state(0);
  let done = $state({});

  let doc = null;
  let io = null;
  let alive = true;
  let drawing = {};
  let libP = null;

  onMount(() => {
    start();
    return () => {
      alive = false;
      try { io?.disconnect(); } catch (e) { /* необязательно */ }
      try { doc?.destroy?.(); } catch (e) { /* необязательно */ }
      doc = null;
    };
  });

  async function start() {
    try {
      if (!src) throw new Error('нет адреса');
      const { lib, Worker } = await loadLib();
      let bytes = await grab(src);
      if (!bytes && alt) bytes = await grab(alt);
      if (!bytes) throw new Error('файл не скачался');
      if (!alive) return;
      /* Свой поток на каждый документ: две панели друг другу не мешают. */
      try { lib.GlobalWorkerOptions.workerPort = new Worker(); } catch (e) { /* обойдёмся общим */ }
      const task = lib.getDocument({ data: bytes, isEvalSupported: false });
      doc = await task.promise;
      if (!alive) return;
      pages = Number(doc.numPages) || 0;
      if (!pages) throw new Error('пустой документ');
      await tick();
      /* Снимок для истории — до показа страниц: так первая страница
         рисуется по очереди, а не двумя холстами разом. */
      await firstThumb();
      if (alive) watch();
    } catch (e) {
      if (alive) { try { onfail?.(); } catch (e2) { /* необязательно */ } }
    }
  }

  function loadLib() {
    if (!libP) {
      libP = (async () => {
        const lib = await import('pdfjs-dist');
        /* Разбор идёт в отдельном потоке. Сборщик кладёт его обычным
           скриптом рядом со страницей: файл .mjs раздача отдаёт без
           указания вида, и браузер отказывается его запускать. */
        const W = await import('pdfjs-dist/build/pdf.worker.min.mjs?worker');
        const Worker = W.default || W;
        return { lib, Worker };
      })().catch((e) => { libP = null; throw e; });
    }
    return libP;
  }

  /* Байты документа: сперва по данному адресу, потом по запасному
     (он же — через нашу службу, если прямой адрес закрыт чужим правилом). */
  async function grab(u) {
    try {
      const r = await fetch(u, { credentials: 'same-origin' });
      if (!r.ok) return null;
      const len = Number(r.headers.get('content-length') || 0);
      /* Огромный документ целиком в память не берём — его покажет
         просмотрщик браузера, как и прежде. */
      if (len > 160 * 1024 * 1024) return null;
      const ab = await r.arrayBuffer();
      return new Uint8Array(ab);
    } catch (e) { return null; }
  }

  /* Следим за листами: подошёл к виду — рисуем. */
  function watch() {
    if (!boxEl) return;
    try { io?.disconnect(); } catch (e) { /* необязательно */ }
    if (typeof IntersectionObserver === 'undefined') {
      for (let i = 1; i <= pages; i++) draw(i);
      return;
    }
    io = new IntersectionObserver((list) => {
      for (const en of list) {
        if (!en.isIntersecting) continue;
        const n = Number(en.target.getAttribute('data-pg') || 0);
        if (n) draw(n);
      }
    }, { root: null, rootMargin: '700px 0px' });
    for (const el of boxEl.querySelectorAll('.pdf-pg')) io.observe(el);
  }

  async function draw(n) {
    if (!doc || done[n] || drawing[n]) return;
    drawing[n] = true;
    try {
      const page = await doc.getPage(n);
      const host = boxEl ? boxEl.querySelector('.pdf-pg[data-pg="' + n + '"]') : null;
      if (!host || !alive) return;
      const base = page.getViewport({ scale: 1 });
      const cssW = Math.max(180, Math.round(host.clientWidth || (boxEl ? boxEl.clientWidth : 0) || 540));
      const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
      const vp = page.getViewport({ scale: (cssW / base.width) * dpr });
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(vp.width));
      c.height = Math.max(1, Math.round(vp.height));
      c.style.width = '100%';
      c.style.height = 'auto';
      const g = c.getContext('2d');
      if (!g) throw new Error('нет холста');
      await page.render({ canvasContext: g, viewport: vp }).promise;
      if (!alive || !host.isConnected) return;
      host.style.aspectRatio = 'auto';
      host.innerHTML = '';
      host.appendChild(c);
      done = Object.assign({}, done, { [n]: 1 });
    } catch (e) {
      /* Лист не нарисовался — оставим пустой лист: остальной документ цел. */
      done = Object.assign({}, done, { [n]: 2 });
    } finally {
      drawing[n] = false;
    }
  }

  /* Снимок для истории: начало документа крупным планом.
     Считаем по ширине — карточка в истории шириной около 540 точек, и
     прежний расчёт по длинной стороне делал узкий высокий лист шириной в
     сотню точек: на карточке он расплывался. Если лист очень длинный,
     берём его верх: в карточке всё равно видно начало страницы. */
  async function firstThumb() {
    try {
      const page = await doc.getPage(1);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(4, 760 / Math.max(1, base.width));
      const vp = page.getViewport({ scale });
      const w = Math.max(1, Math.round(vp.width));
      const h = Math.max(1, Math.min(Math.round(vp.height), 1600));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const g = c.getContext('2d');
      if (!g) return;
      await page.render({ canvasContext: g, viewport: vp }).promise;
      const url = histImageThumb(c, 1600);
      if (url && alive) { try { onfirst?.(url); } catch (e) { /* необязательно */ } }
    } catch (e) { /* без снимка в истории останется прежний значок */ }
  }
</script>

<div class="pdf-pages" bind:this={boxEl} aria-label="Страницы документа">
  {#each Array(pages) as _, i (i)}
    <div class="pdf-pg" class:on={!!done[i + 1]} data-pg={i + 1}></div>
  {/each}
</div>
