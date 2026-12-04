<script>
  /* Показ собственного файла из облака: документ Word открывается упрощённым
     видом из стилей самого документа, а «как в Word» — страницами. Тексты и
     разметку показываем своим разбором, картинки, звук, видео и страницы PDF —
     как есть. Если содержимое получить не удалось, окно честно об этом скажет и
     предложит скачать файл. */
  import { onMount, onDestroy, tick, createEventDispatcher } from 'svelte';
  import * as api from '../lib/api.js';
  import { extOfName, docKind, renderMarkdown, renderDocx, DOCX_STYLE_MAP, tidy,
    docxTablePlan, docxLayoutPlan, decorateDocx, docxWarn, docHasRevisions,
    quickDocText, renderPlain } from '../lib/docview.js';
  import { renderDocxBody, paginateDocxHost, clearDocxPage, showDocxPage, docxPageAt, setDocxPageRevisions, refitDocxTables } from '../lib/docxpage.js';
  import mammoth from 'mammoth/mammoth.browser.js';
  import { humanSize } from '../lib/format.js';

  export let item = null;

  const dispatch = createEventDispatcher();
  const name = String((item && (item.server_filename || item.title)) || 'Файл');
  const ext = extOfName(name);
  const kind = docKind(name);
  const PICS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'heic'];
  const VIDS = ['mp4', 'webm', 'mov', 'm4v', 'ogv'];
  const AUDS = ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus'];
  const mode = PICS.indexOf(ext) >= 0 ? 'pic'
    : (VIDS.indexOf(ext) >= 0 ? 'video'
      : (AUDS.indexOf(ext) >= 0 ? 'audio'
        : (ext === 'pdf' ? 'pdf' : kind)));

  let busy = true;
  let note = '';
  let html = '';
  let text = '';
  let link = '';
  let buf = null;
  let showSrc = false;      /* в разметке: показывать исходный текст */
  let small = false;        /* картинка показана уменьшенной копией */
  let pageOn = false;       /* документ Word: страницы «как в Word» */
  let revOn = true;         /* документ Word: показывать ли правки рецензента */
  let hasRev = false;       /* есть ли в документе правки */
  let pageEl = null;
  let pageReady = false;
  let pagesN = 0;
  let page = 0;
  let bodyEl = null;
  let srcUrl = '';

  const size = Number((item && item.size) || 0);

  /* Преобразование документа считает служба облака; готовый файл появляется
     в облаке (папка «Format Conversion»). Набор направлений зависит от вида
     открытого файла. */
  let convOpen = false;
  let convBusy = '';
  let convNote = '';
  let convLink = '';
  let convName = '';
  const convTargets = (() => { try { return api.convertTargets(ext); } catch (e) { return []; } })();

  async function convert(key) {
    convOpen = false;
    convNote = '';
    convLink = '';
    const md5 = String((item && item.md5) || '');
    convBusy = 'Преобразуем…';
    try {
      let opts;
      if (md5) {
        /* Файл уже в облаке: преобразуем его по отпечатку — содержимое
           читать не нужно, поэтому преобразование доступно всегда. */
        opts = {
          md5: md5, size: size, ext: ext, filename: name, cnvType: key,
          onStage: () => { convBusy = 'Преобразуем…'; }
        };
      } else {
        let bytes = buf;
        if (!bytes) { convBusy = 'Читаем файл…'; bytes = await bytesOf(); }
        if (!bytes) { convBusy = ''; convNote = 'Не удалось прочитать файл для преобразования.'; return; }
        convBusy = 'Готовим файл…';
        opts = {
          bytes: bytes, ext: ext, filename: name, cnvType: key,
          onStage: (s) => { convBusy = s === 'prepare' ? 'Готовим файл…' : (s === 'upload' ? 'Отправляем…' : 'Преобразуем…'); },
          onProgress: (p) => { convBusy = 'Отправляем… ' + p + '%'; }
        };
      }
      const res = await api.convertDocument(opts);
      convBusy = '';
      convName = res.filename || '';
      convLink = res.dlink || '';
      convNote = convLink
        ? 'Готово: файл сохранён в облаке, папка «Format Conversion».'
        : 'Готово: файл сохранён в облаке (папка «Format Conversion»), ссылку получить не удалось.';
    } catch (e) {
      convBusy = '';
      convNote = (e && e.message) || 'Преобразовать не удалось.';
    }
  }

  function convSave() {
    if (!convLink) return;
    const via = api.blobUrl(convLink, convName || name, '', true);
    if (via) window.location.href = via; else convNote = 'Ссылку получить не удалось.';
  }

  /* Ссылки внутри документа не должны уводить со страницы: адрес в этом
     окне — часть самого приложения. По ссылке на сноску или оглавление
     прокручиваем к нужному месту, внешнюю открываем отдельной вкладкой. */
  function docLink(e) {
    const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    const href = a.getAttribute('href') || '';
    if (!href) return;
    if (href.charAt(0) === '#') {
      e.preventDefault();
      let t = null;
      try { t = document.getElementById(decodeURIComponent(href.slice(1))); } catch (err) { t = null; }
      if (!t) return;
      if (t.scrollIntoView) { try { t.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (err) { t.scrollIntoView(); } }
      t.classList.add('doc-flash');
      setTimeout(() => t.classList.remove('doc-flash'), 1200);
    } else if (/^https?:/i.test(href)) {
      e.preventDefault();
      try { window.open(a.href, '_blank', 'noopener'); } catch (err) { /* окно не открылось — ничего не делаем */ }
    }
  }
  const TOO_BIG = 24000000;   /* крупнее — не разбираем, только предложим скачать */

  onMount(load);
  onDestroy(() => { try { if (pageEl) clearDocxPage(pageEl); } catch (e) {} });

  /* Адрес файла берём у службы: у своих файлов он есть, у вложений беседы — нет. */
  async function linkOf() {
    if (srcUrl) return srcUrl;
    try {
      const raw = await api.downloadLink(item.fs_id);
      if (raw && raw !== '#') srcUrl = api.blobUrl(raw, name, '', false);
    } catch (e) { /* ниже попробуем другой путь */ }
    return srcUrl;
  }

  /* Сам файл: сначала по адресу, затем — из сведений о файле. */
  async function bytesOf() {
    const l = await linkOf();
    if (l) {
      try {
        const r = await fetch(l, { credentials: 'same-origin' });
        if (r.ok) { const b = await r.arrayBuffer(); if (b && b.byteLength) return b; }
      } catch (e) { /* попробуем сведения */ }
    }
    try { const b = await api.bytesOfDetail(item); if (b && b.byteLength) return b; } catch (e) { /* пусто */ }
    return null;
  }

  function textOf(b) {
    try { return new TextDecoder('utf-8').decode(b); } catch (e) { return ''; }
  }

  /* Текстом можно показать далеко не каждый файл: упаковки, таблицы и тому
     подобное превратились бы в мусор на экране. Смотрим на начало файла и на
     расширение — только потом решаем показывать. */
  const TEXTY = ['md', 'markdown', 'txt', 'text', 'csv', 'tsv', 'json', 'jsonl', 'log',
    'xml', 'html', 'htm', 'css', 'scss', 'less', 'js', 'mjs', 'cjs', 'ts', 'jsx', 'tsx',
    'vue', 'svelte', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'php', 'sh', 'bash', 'ps1',
    'bat', 'cmd', 'yml', 'yaml', 'ini', 'cfg', 'conf', 'toml', 'env', 'sql', 'c', 'h',
    'cc', 'cpp', 'hpp', 'cs', 'swift', 'lua', 'r', 'pl', 'tex', 'diff', 'patch', 'gradle',
    'proto', 'graphql', 'gql', 'srt', 'vtt', 'svg'];

  function looksBinary(b) {
    const n = Math.min(b.byteLength, 4000);
    const head = new Uint8Array(b, 0, n);
    for (let i = 0; i < n; i++) if (head[i] === 0) return true;
    return false;
  }

  async function load() {
    busy = true;
    note = 'Открываем файл…';
    try {
      if (mode === 'pic' || mode === 'video' || mode === 'audio' || mode === 'pdf') {
        link = await linkOf();
        if (!link && mode === 'pic') {
          /* Картинку служба отдаёт не всегда: тогда показываем ту самую
             уменьшенную копию, что уже видна в списке файлов. */
          const th = (item.thumbs && (item.thumbs.url1 || item.thumbs.url2)) || '';
          if (th) { link = api.toLocal(th); small = true; }
        }
        note = link ? (small ? 'Показана уменьшенная копия: сам файл служба пока не отдаёт.' : '')
          : 'Показать файл не получилось — служба не дала ни адреса, ни копии.';
        busy = false;
        return;
      }
      /* Файл такого вида мы всё равно не покажем: незачем тянуть его
         содержимое — сразу предлагаем скачать. */
      if (kind === 'text' && TEXTY.indexOf(ext) < 0) {
        note = 'Такой файл показать не получится — скачать его можно кнопкой вверху.';
        busy = false;
        return;
      }
      if (size && size > TOO_BIG) {
        note = 'Файл крупный — целиком показывать его не станем. Скачать можно кнопкой вверху.';
        busy = false;
        return;
      }
      buf = await bytesOf();
      if (!buf) {
        note = 'Служба не дала содержимое этого файла. Скачать его можно кнопкой вверху.';
        busy = false;
        return;
      }
      /* Файл не текст и не документ с разметкой — показывать его текстом
         нельзя, иначе на экране будет мусор. */
      if ((kind === 'text') && TEXTY.indexOf(ext) < 0 && looksBinary(buf)) {
        note = 'Такой файл показать не получится — скачайте его кнопкой вверху.';
        busy = false;
        return;
      }
      text = textOf(buf);
      if (mode === 'docx') await buildSimple();
      else if (mode === 'md') { html = renderMarkdown(text); }
      if (!html && !text) note = 'Файл пуст или содержимое прочитать не удалось. Скачать его можно кнопкой вверху.';
      else if (note === 'Открываем файл…') note = '';
      busy = false;
    } catch (e) {
      note = 'Открыть файл не удалось: ' + String((e && e.message) || e);
      busy = false;
    }
  }

  /* Упрощённый вид: разметка из стилей документа по умолчанию. Если собрать
     её не удалось, показываем хотя бы текст — окно не должно остаться пустым. */
  async function buildSimple() {
    let out = '';
    let warn = '';
    let msgs = null;
    try {
      const r = await mammoth.convertToHtml({ arrayBuffer: buf }, { styleMap: DOCX_STYLE_MAP });
      out = tidy(r.value || '');
      msgs = r.messages || [];
    } catch (e) { out = ''; }
    if (!out) { try { out = tidy(await renderDocx(buf)); } catch (e) { out = ''; } }
    if (!out) {
      try {
        const q = await quickDocText(buf);
        if (q && q.text) { out = renderPlain(q.text); text = q.text; }
      } catch (e) { out = ''; }
    }
    if (out) {
      /* Таблицы и вид абзацев берём из самого файла: границы, шапку и ширины
         столбцов, выравнивание, отступы, цвет, размер и шрифт текста,
         разрывы страниц. */
      let plan = null;
      try { plan = await docxTablePlan(buf); } catch (e) { plan = null; }
      let layout = null;
      try { layout = await docxLayoutPlan(buf); } catch (e) { layout = null; }
      out = decorateDocx(out, { tables: plan, layout: layout });
      warn = docxWarn(msgs, layout);
      hasRev = docHasRevisions(layout);
      revOn = true;
    }
    html = out;
    note = html ? warn : 'Разметку документа собрать не удалось — попробуйте вид «как в Word».';
  }

  /* «Как в Word»: тот же документ, но разбитый на страницы. */
  async function toWord() {
    if (pageOn) { pageOn = false; note = ''; return; }
    if (!buf) return;
    pageOn = true;
    pageReady = false;
    pagesN = 0;
    page = 0;
    note = 'Разбиваем документ на страницы…';
    await tick();
    if (!pageEl) return;
    let r = null;
    try { r = await renderDocxBody(buf, pageEl); } catch (e) { r = null; }
    pageReady = !!(r && r.ok);
    if (!pageReady) {
      pageOn = false;
      note = html ? 'Разбить на страницы не удалось — документ показан упрощённым видом.'
        : 'Разбить на страницы не удалось. Скачать файл можно кнопкой вверху.';
      return;
    }
    try { pagesN = paginateDocxHost(pageEl) || 0; } catch (e) { pagesN = 0; }
    setDocxPageRevisions(pageEl, revOn);
    try { refitDocxTables(pageEl); } catch (e) {}
    note = pagesN > 1 ? '' : 'Показан документ целиком: разбить его на страницы не удалось.';
  }

  /* Правки рецензента: показываем зачёркнутое и зелёное либо сам итоговый
     текст — и в упрощённом виде, и на страницах «как в Word». */
  function toggleRev() {
    revOn = !revOn;
    if (pageOn && pageEl) setDocxPageRevisions(pageEl, revOn);
  }

  function step(d) {
    if (!pageEl || !bodyEl || pagesN < 2) return;
    const n = Math.max(0, Math.min(pagesN - 1, page + d));
    if (n === page) return;
    page = n;
    showDocxPage(pageEl, page, bodyEl);
  }

  function onScroll() {
    if (!pageOn || !pageEl || !bodyEl) return;
    const n = docxPageAt(pageEl, bodyEl);
    if (n >= 0 && n !== page) page = n;
  }

  function onKey(e) {
    if (e.key === 'Escape') dispatch('close');
    else if (pageOn && e.key === 'PageDown') { e.preventDefault(); step(1); }
    else if (pageOn && e.key === 'PageUp') { e.preventDefault(); step(-1); }
  }

  async function save() {
    try {
      const l = await linkOf();
      if (!l) { note = 'Ссылку на файл получить не удалось.'; return; }
      const raw = await api.downloadLink(item.fs_id);
      const via = raw && raw !== '#' ? api.blobUrl(raw, name, '', true) : '';
      if (via) window.location.href = via;
      else note = 'Ссылку на файл получить не удалось.';
    } catch (e) { note = 'Не удалось начать скачивание.'; }
  }
</script>

<svelte:window on:keydown={onKey} />

<aside class="pv open" aria-label="Просмотр файла">
  <div class="pv-bar">
    <span class="pv-name" title={name}>{name}</span>
    {#if size}<span class="pv-pages">{humanSize(size)}</span>{/if}
    {#if pageOn && pagesN > 1}<span class="pv-count">{page + 1} / {pagesN}</span>{/if}
    <span class="pv-tools">
      {#if mode === 'docx' && buf}
        <button class="chip small" title="Упрощённый вид из стилей документа или страницы — как в Word"
                on:click={toWord}>{pageOn ? 'Упрощённый вид' : 'Как в Word'}</button>
      {/if}
      {#if mode === 'docx' && buf && hasRev}
        <button class="chip small" title="Показать документ с правками рецензента или уже без них"
                on:click={toggleRev}>{revOn ? 'Без правок' : 'С правками'}</button>
      {/if}
      {#if mode === 'md' && html}
        <button class="chip small" title="Показать разметку или исходный текст"
                on:click={() => (showSrc = !showSrc)}>{showSrc ? 'С разметкой' : 'Исходник'}</button>
      {/if}
      {#if convTargets.length}
        <span class="conv-wrap">
          <button class="chip small" title="Преобразовать файл на сервере — готовый документ появится в облаке"
                  disabled={!!convBusy}
                  on:click|stopPropagation={() => (convOpen = !convOpen)}>{convBusy || 'Преобразовать'}</button>
          {#if convOpen}
            <span class="conv-menu" on:click|stopPropagation={() => {}}>
              {#each convTargets as t (t.key)}
                <button class="conv-item" on:click={() => convert(t.key)}>{t.label}</button>
              {/each}
            </span>
          {/if}
        </span>
      {/if}
      <button class="icon-btn" title="Скачать" on:click={save}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
      </button>
      <button class="icon-btn" title="Закрыть" on:click={() => dispatch('close')}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="#fff" stroke-width="1.3" stroke-linecap="round"></path></svg>
      </button>
    </span>
  </div>

  {#if convNote}
    <div class="conv-note">
      <span>{convNote}</span>
      {#if convLink}<button class="chip small" on:click={convSave}>Скачать результат</button>{/if}
    </div>
  {/if}

  <div class="pv-body" class:center={busy || (!html && !text && !link)} bind:this={bodyEl} on:scroll={onScroll}>
    {#if busy}
      <div class="pv-note">Открываем файл…</div>
    {:else if mode === 'pic' && link}
      <img class="pv-media" src={link} alt={name} />
      {#if small}<div class="mini" style="margin:8px 0 0">{note}</div>{/if}
    {:else if mode === 'video' && link}
      <video class="pv-media" src={link} controls playsinline></video>
    {:else if mode === 'audio' && link}
      <audio class="pv-audio" src={link} controls></audio>
    {:else if mode === 'pdf' && link}
      <iframe class="pv-doc" src={link} title={name}></iframe>
    {:else if mode === 'docx' && buf}
      {#if pageOn}
        <div class="docx-page" bind:this={pageEl}></div>
      {:else if html}
        <div class="doc-view docx" class:norev={!revOn} on:click={docLink}>{@html html}</div>
      {:else}
        <div class="pv-note">{note}</div>
      {/if}
      {#if note && !pageOn}<div class="mini" style="margin:10px 2px 0">{note}</div>{/if}
    {:else if mode === 'md' && html}
      {#if showSrc}<pre class="code-view">{text}</pre>{:else}<div class="doc-view" on:click={docLink}>{@html html}</div>{/if}
    {:else if text}
      <pre class="code-view">{text}</pre>
    {:else}
      <div class="pv-note">{note || 'Показать этот файл не получилось. Скачать его можно кнопкой вверху.'}</div>
    {/if}
  </div>

  {#if pageOn && pagesN > 1}
    <button class="pv-nav left" on:click={() => step(-1)} title="Предыдущая страница">‹</button>
    <button class="pv-nav right" on:click={() => step(1)} title="Следующая страница">›</button>
  {/if}
</aside>
