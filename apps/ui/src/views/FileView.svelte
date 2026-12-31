<script>
  import { stopPropagation } from 'svelte/legacy';

  /* Показ собственного файла из облака: документ Word открывается упрощённым
     видом из стилей самого документа, а «как в Word» — страницами. Тексты и
     разметку показываем своим разбором, картинки, звук, видео и страницы PDF —
     как есть. Если содержимое получить не удалось, окно честно об этом скажет и
     предложит скачать файл. */
  import { onMount, onDestroy, tick, createEventDispatcher } from 'svelte';
  import * as api from '../lib/api.js';
  import { qrSvg, qrSave } from '../lib/qr.js';
  import { extOfName, docKind, isCodeName, codeLang, renderMarkdown, renderCodeFile,
    renderDocx, DOCX_STYLE_MAP, tidy,
    docxTablePlan, docxLayoutPlan, decorateDocx, docxWarn, docHasRevisions,
    quickDocText, renderPlain } from '../lib/docview.js';
  import ZipList from '../lib/ZipList.svelte';
  /* Надпись о ходе работы и кнопка «Скачать архив в браузер» — общие детали
     с показом в беседе: одна и та же разметка, одно и то же решение. */
  import Busy from '../lib/Busy.svelte';
  import ArcChip from '../lib/ArcChip.svelte';
  /* Выполнение кода файла прямо здесь: правка, запуск в песочнице, вывод. */
  import JsRun from '../lib/JsRun.svelte';
  import { isJsName } from '../lib/jsrun.js';
  /* История просмотра: недавние файлы с миниатюрами. */
  import PvHistory from '../lib/PvHistory.svelte';
  import { histKey, histAdd, histItemOf, histImageThumb, histSnip, histTextFromHtml, histListLines, histWord } from '../lib/history.js';
  /* Припомненное содержимое: память страницы и постоянное хранилище браузера. */
  import { pvGet, pvPut, pvArcAdd } from '../lib/pvstore.js';
  /* Своя область: история и припомненное содержимое облака не смешиваются
     с историей беседы — обе панели пользуются одной кладкой. */
  import { pvUseScope } from '../lib/pvscope.js';
  /* Запоминание упаковок — из общей кладки, что и у панели беседы. */
  import { withRememberArc, rememberedArc } from '../lib/pvremember.js';
  /* Общая рамка боковой панели — одна на облако и беседу. */
  import PvPanel from '../lib/PvPanel.svelte';
  import { fileSnap } from '../lib/snap.js';
  /* Страницы PDF — только листы, без полосы инструментов просмотрщика. */
  import PdfPages from '../lib/PdfPages.svelte';
  pvUseScope('cloud');
  /* Виды файлов и решение о показе — общие с беседой с помощником. */
  import { previewMode, isTextName, looksLikePackage, looksArchive, archiveSignature,
    readArchive, renderEntryHtml, entryMode, openArcEntry, textFromBytes, looksBinary, centerBody, opensForSure,
    isMhtmlText, mhtmlToHtml, mhtmlNote, browserPack, noReaderPack, singleGzName, gunzipBytes,
    partialListNote, partialArchiveNote, saveEntryCopy,
    serverArc as makeServerArc } from '../lib/preview.js';
  import { renderDocxBody, paginateDocxHost, clearDocxPage, showDocxPage, docxPageAt, setDocxPageRevisions, refitDocxTables } from '../lib/docxpage.js';
  /* Ширина и «зажим» боковой панели — те же правила, что и в беседе. */
  import { pvSavedWidth, pvSaveWidth, pvForgetWidth, pvWidthStyle, pvClampWidth } from '../lib/pvpanel.js';
  import mammoth from 'mammoth/mammoth.browser.js';
  import { humanSize } from '../lib/format.js';
  import { downloadOwn, downloadShown, startDownload } from '../lib/savefile.js';

  
  /**
   * @typedef {Object} Props
   * @property {any} [item]
   * @property {boolean} [hidden] - Панель можно свернуть и вернуть: свёрнутая остаётся рядом, чтобы
показать её снова можно было одной кнопкой.
   */

  /** @type {Props} */
  let { item = null, hidden = false } = $props();

  let pvWidth = $state(pvSavedWidth());
  let pvPanelEl = $state(null);
  let pvGrip = $state(null);
  let pvWidthStyleNow = $derived(pvWidthStyle(pvWidth));
  /* «Заполнение по ширине»: снимок растёт вместе с панелью — во всю её ширину,
     а по высоте прокручивается. Так же ведёт себя панель и в беседе. */
  let pvFit = $state(true);
  function pvGripDown(e) {
    if (e.button !== undefined && e.button !== 0) return;
    const box = pvPanelEl ? pvPanelEl.getBoundingClientRect() : null;
    pvGrip = { x: e.clientX, startW: box ? box.width : (pvWidth || 600) };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* необязательно */ }
    e.preventDefault();
  }
  function pvGripMove(e) {
    if (!pvGrip) return;
    pvWidth = pvClampWidth(pvGrip.startW + (pvGrip.x - e.clientX));
  }
  function pvGripUp() { if (pvGrip) { pvGrip = null; if (pvWidth) pvSaveWidth(pvWidth); } }
  function pvGripReset() { pvWidth = 0; pvForgetWidth(); }
  /* Заполнение по ширине включается только для картинки: у остальных видов
     свой размер задан их собственными правилами. */
  let pvFillNow = $derived(mode === 'pic' && !!link && pvFit);

  const dispatch = createEventDispatcher();
  const name = String((item && (item.server_filename || item.title)) || 'Файл');
  const ext = extOfName(name);
  const kind = docKind(name);
  /* Как показывать файл, решает один общий разбор — тот же, что и в беседе
     с помощником. Поэтому расходиться предпросмотрам больше нечем. */
  const modeOf = previewMode(name);
  const codey = modeOf === 'code';          /* текст программы: показываем с подсветкой */
  const lang = codey ? codeLang(name) : ''; /* язык для подсветки и надписи вверху */
  const mode = modeOf === 'image' ? 'pic'
    : (modeOf === 'sound' ? 'audio'
      : (modeOf === 'word' ? 'docx' : modeOf));

  let busy = $state(true);
  let note = $state('');
  /* Незнакомый вид не отказываемся смотреть: сперва пробуем показать, и лишь
     если не вышло — предлагаем скачать. hard — человек уже нажал
     «Попробовать посмотреть», canTry — кнопку показываем. */
  let hard = $state(false);
  let canTry = $state(false);
  /* Архив, скачанный в браузер по явной просьбе человека: пока его нет,
     часть записей открыть нечем — их нельзя выдать по частям. */
  let arcLocal = $state(false);
  let arcPct = $state(0);
  let arcGot = $state(0);
  let arcTotal = $state(0);
  let arcSpeed = $state('');
  let arcLeft = $state('');
  let arcBusy = $state(false);
  /* Ссылка, для которой сейчас показываем картинку QR: { url, name }. */
  let shot = $state(null);
  /* Картинку собираем прямо здесь: ссылка никуда не уходит. */
  let shotMark = $derived(shot ? qrSvg(shot.url) : '');
  let html = $state('');
  let text = $state('');
  let link = $state('');
  let buf = $state(null);
  let zip = null;           /* разобранный архив: перечень и сами записи */
  /* Раскрытые упаковки: верхняя — та, что открыта сейчас. Так упаковка внутри
     упаковки (например, сжатая копия внутри выгрузки) открывается своим
     перечнем, а не превращается в мусор на экране. */
  let zstack = [];
  let zDepth = $state(0);           /* сколько упаковок раскрыто — для кнопки «назад» */
  let zipPath = $state('');         /* что открыто сейчас: имя файла и путь по упаковкам */
  let entries = $state([]);         /* записи архива — для общего перечня */
  let unpacked = $state(0);         /* сколько в архиве в распакованном виде */
  let part = $state(false);         /* перечень длинный: показаны первые записи */
  let entryName = $state('');       /* выбранная запись архива */
  let entryHtml = $state('');       /* показ выбранной записи */
  let entryNote = $state('');       /* пояснение про выбранную запись */
  let entryPage = $state('');       /* выбранная запись, если это веб-страница */
  let pageSnap = $state('');        /* страница из снимка (mhtml), развёрнутая для показа */
  let entryText = $state('');       /* текст выбранной записи: для переключателей вверху */
  let entrySrc = $state(false);     /* запись-код показать без подсветки */
  let entryFull = $state(false);    /* запись-разметку показать её исходником */
  let showPage = $state(true);      /* веб-страница: страница или её исходный код */
  let showSrc = $state(false);      /* в разметке: показывать исходный текст */
  let small = $state(false);        /* картинка показана уменьшенной копией */
  let pageOn = $state(false);       /* документ Word: страницы «как в Word» */
  let revOn = $state(true);         /* документ Word: показывать ли правки рецензента */
  let hasRev = $state(false);       /* есть ли в документе правки */
  let pageEl = $state(null);
  let pageReady = false;
  let pagesN = $state(0);
  let page = $state(0);
  let bodyEl = $state(null);
  let srcUrl = '';
  /* Код файла можно выполнить не выходя из панели: включаем редактор с выводом. */
  let runOn = $state(false);
  /* История просмотра: лента недавних файлов поверх окна показа. */
  let histOn = $state(false);
  let histMorph = $state(false);   /* во время перехода карточка текущего файла — на месте окна */
  let imgEl = $state(null);        /* показанная картинка: с неё делаем миниатюру */
  let remembered = '';             /* какой файл уже записали в историю */
  let rememberedThumb = false;     /* была ли у него миниатюра-картинка */
  /* Документ PDF: первая страница, нарисованная при показе, — она и станет
     снимком в истории вместо пустого белого листа. pdfFail — документ не
     поддался разбору, тогда показываем его прежней рамкой браузера. */
  let pdfThumb = $state('');
  let pdfFail = $state(false);
  let rememberedList = false;      /* был ли у него перечень упаковки */
  /* Что сейчас показано как код: выбранная запись архива или сам файл. */
  const shownCode = $derived(entryName && entryText ? entryText : text);
  const shownName = $derived(entryName && entryText ? entryName : name);
  /* Выполнять можно только код: остальные файлы показываем как раньше. */
  const canRun = $derived(!busy && !!shownCode && isJsName(shownName));

  /* Запоминаем открытый файл в истории просмотра: имя, время, миниатюру
     и самое нужное, чтобы открыть его снова после перезагрузки. */
  function remember() {
    if (!item) return;
    const k = histKey(item, name);
    const pic = mode === 'pic' && !!imgEl && imgEl.complete && imgEl.naturalWidth > 0;
    let thumb = pic ? histImageThumb(imgEl) : '';
    /* Снимок из списка файлов: его копию держит наша служба, поэтому у записи
       в истории картинка остаётся и тогда, когда снимок с самого файла взять
       не выходит (файл отдан узлом хранилища — чужой источник). */
    if (!thumb && (mode === 'pic' || mode === 'video') && item.thumbs) {
      const th = item.thumbs.url1 || item.thumbs.url2 || '';
      if (th) thumb = api.toLocalMedia(th);
    }
    /* Начало документа PDF: страницу нарисовали при показе — её и кладём
       в историю, чтобы документ узнавался по первой странице. */
    if (!thumb && mode === 'pdf' && pdfThumb) thumb = pdfThumb;
    /* Упаковка: перечень её записей — он нужен и для снимка, и для
       припомненного содержимого (чтобы перечень появлялся сразу). */
    const list = mode === 'archive' && entries.length
      ? histListLines(entries, humanSize, 60)
      : null;
    const hasList = !!(list && list.length);
    const t = text || entryText || (html ? histTextFromHtml(html) : '');
    const lines = histSnip(t);
    /* Снимок файла: одна картинка на любой файл — у картинок сама картинка,
       у остальных как выглядит их показ (первые строки, перечень записей
       или страница-заготовка). Поэтому в записи всегда есть что показать,
       и разбирать строки при показе не приходится. */
    const snap = thumb ? '' : fileSnap({ mode, name, ext, text: t, lines, list });
    const picShot = !!(thumb || snap);
    if (remembered === k && (rememberedThumb || !picShot) && (rememberedList || !hasList)) return;
    remembered = k; rememberedThumb = picShot; rememberedList = hasList;
    /* Содержимое помним по размеру: мелкое — целиком, крупное — первыми
       строками (их видно и в истории, а сам файл читается заново). Картинки,
       звук и видео содержимым не помним: их адреса коротко живут, а для
       узнавания у записи есть снимок. */
    if (!(mode === 'pic' || mode === 'video' || mode === 'audio' || mode === 'pdf')) {
      pvPut(k, {
        mode, at: Date.now(), note, small,
        text: mode === 'archive' ? '' : text,
        html, entryText, link,
        lines,
        list: mode === 'archive' ? entries.map((e) => ({ name: e.name, size: e.size || 0, dir: !!e.dir })) : null,
        unpacked, part
      });
    }
    histAdd({
      key: k, name, ext: (extOfName(name) || '').toLowerCase(), at: Date.now(),
      thumb: thumb || snap, list, word: histWord(mode),
      src: !thumb && pic && link ? link : '', item: histItemOf(item, name)
    });
  }
  /* Картинка доехала — теперь с неё можно сделать миниатюру. */
  function picLoaded() { remembered = ''; rememberedThumb = false; remember(); }
  /* Первая страница PDF нарисована — она становится снимком в истории. */
  function pdfFirst(url) {
    if (!url) return;
    pdfThumb = url;
    remembered = ''; rememberedThumb = false;
    remember();
  }

  /* Открыть или закрыть историю. Как в телефоне: текущее окно уменьшается и
     встаёт в список недавних, а при выборе файла — разворачивается обратно.
     Где переходы вида не поддерживаются, просто переключаем. */
  function morphToggle() {
    const open = !histOn;
    const plain = () => { histOn = open; histMorph = open; };
    if (typeof document === 'undefined' || !document.startViewTransition) { plain(); return; }
    const el = bodyEl;
    if (open && el) { try { el.style.viewTransitionName = 'pv-morph'; } catch (e) { /* необязательно */ } }
    let tr = null;
    try {
      tr = document.startViewTransition(async () => {
        plain();
        await tick();
        /* Обратный путь: имя перехода переходит с карточки на само окно.
           При открытии, наоборот, снимаем его с окна — иначе та же метка
           окажется и на окне, и на карточке, и браузер откажет переходу. */
        if (el) { try { el.style.viewTransitionName = open ? '' : 'pv-morph'; } catch (e) { /* необязательно */ } }
      });
    } catch (e) { plain(); return; }
    const done = () => { if (el) { try { el.style.viewTransitionName = ''; } catch (e) { /* необязательно */ } } };
    /* Переход может быть отменён (быстрый щелчок, панель закрылась) — это не беда,
       но необработанный отказ браузер пишет в консоль, поэтому гасим его. */
    if (tr) {
      if (tr.ready && tr.ready.catch) tr.ready.catch(() => {});
      if (tr.updateCallbackDone && tr.updateCallbackDone.catch) tr.updateCallbackDone.catch(() => {});
      if (tr.finished && tr.finished.then) tr.finished.then(done, done); else done();
    } else done();
  }

  /* Выбрали карточку в истории: тот же файл — просто вернуть окно;
     другой — открыть его тем же путём, что и из списка файлов. */
  function histPick(e) {
    const h = e.detail || {};
    if (!h.item) return;
    if (h.key === histKey(item, name)) { morphToggle(); return; }
    dispatch('open', { item: h.item, dir: h.dir || '' });
  }

  /* Файл показан — кладём его в историю (один раз; для картинки ещё раз,
     когда у неё будет готов снимок для миниатюры). */
  $effect(() => {
    if (busy) return;
    if (!(text || html || link || entries.length)) return;
    remember();
  });

  const size = Number((item && item.size) || 0);

  /* Преобразование документа считает служба облака; готовый файл появляется
     в облаке (папка «Format Conversion»). Набор направлений зависит от вида
     открытого файла. */
  let convOpen = $state(false);
  let convBusy = $state('');
  let convNote = $state('');
  let convLink = $state('');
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
    const nm = convName || name;
    startDownload(api.blobUrl(convLink, nm, '', true), nm, 0, { say: (m) => { note = m; } });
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
  const TOO_BIG = 24000000;         /* крупнее — не разбираем, только предложим скачать */
  /* Архив разбирается по оглавлению, а записи читаются по одной — его можно
     взять и покрупнее, иначе целые выгрузки оставались бы неоткрытыми. */
  const TOO_BIG_ARCHIVE = 160000000;

  onMount(load);
  onDestroy(() => { try { if (pageEl) clearDocxPage(pageEl); } catch (e) {} });

  /* Адрес файла берём у службы: у своих файлов он есть, у вложений беседы — нет. */
  /* Файл не открылся: если он из облака (у него есть номер в облаке),
     напоминаем, что под другим аккаунтом служба его не отдаст. */
  function withAcctHint(s) {
    const it = item || {};
    if (!it.fs_id) return s;
    return s + ' Если файл открывался под другим аккаунтом, переключите аккаунт вверху и откройте его снова.';
  }
  async function linkOf() {
    if (srcUrl) return srcUrl;
    try {
      const raw = await api.downloadLink(item.fs_id, item);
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
    /* Ни по адресу, ни из сведений файл не пришёл — читаем его прямо из
       облака по месту в нём. Этот путь работает и там, где служба не даёт
       ни адреса, ни сведений: без него многие тексты и код не открывались. */
    if (item && item.path) {
      try { const b = await api.fetchCloudBytes(item.path); if (b && b.byteLength) return b; } catch (e) { /* пусто */ }
    }
    return null;
  }


  /* Текстом можно показать далеко не каждый файл: упаковки, таблицы и тому
     подобное превратились бы в мусор на экране. Смотрим на начало файла и на
     расширение — только потом решаем показывать. */


  /* Запись архива: показываем тем же правилом, что и отдельный файл. Вид
     записи решают её собственные байты, а не имя: файл с именем «.tar»
     нередко оказывается сжатой упаковкой, а имя «.txt» — двоичной выгрузкой.
     Раньше запись разбиралась в текст всегда — и крупный двоичный слепок
     замирал страницей, вместо того чтобы открыться. */
  async function openEntry(nm) {
    entryName = nm; entryHtml = ''; entryPage = ''; entryNote = '';
    entryText = ''; entrySrc = false; entryFull = false;
    runOn = false;
    const list = (zip && zip.entries) || [];
    const e = Object.assign({}, list.filter((x) => x.name === nm)[0] || {});
    /* В перечне с помощника признак «текстовая запись» — это отметка, а не
       сам текст: убираем её, чтобы за неё не приняли показ записи. */
    if (e.text === true) e.text = '';
    entryNote = 'Читаем запись…';
    const r = await Promise.race([
      openArcEntry(zip, e, nm).catch(() => ({ kind: 'none' })),
      new Promise((done) => setTimeout(() => done({ kind: 'slow' }), 120000))
    ]);
    if (entryName !== nm) return;
    if (r.kind === 'slow') {
      entryText = '';
      entryNote = browserPack(name)
        ? 'Запись не открылась — ждём ответа слишком долго. Скачайте архив в браузер: записи откроются здесь же.'
        : 'Запись не открылась — ждём ответа слишком долго. Скачать её можно кнопкой напротив.';
      return;
    }
    /* Упаковка внутри упаковки: открываем её так же, как отдельный архив, —
       своим перечнем записей и кнопкой «назад» к прежней. */
    if (r.kind === 'archive') {
      zstack.push({ handle: zip, entries: entries, unpacked: unpacked, part: part,
        title: zipPath, name: name });
      zip = r.arc; entries = r.arc.entries; unpacked = r.arc.unpacked; part = r.arc.partial;
      zDepth = zstack.length;
      zipPath = (zipPath ? zipPath + ' \u203a ' : '') + nm;
      entryName = ''; entryNote = '';
      if (!r.arc.whole) entryNote = 'Часть упаковки не дошла — часть записей может не читаться.';
      return;
    }
    if (r.kind === 'binary' || r.kind === 'packed') {
      entryNote = 'Внутри записи не текст — её можно скачать кнопкой напротив.';
      return;
    }
    if (r.kind === 'big') {
      entryNote = 'Запись крупная — показывать её здесь не станем. Скачать её можно кнопкой напротив.';
      return;
    }
    const text = r.text || '';
    if (!text) {
      entryNote = arcLocal
        ? 'Запись не прочиталась — её можно скачать кнопкой напротив.'
        : (browserPack(name)
          ? 'Сначала скачайте архив в браузер — тогда эта запись откроется.'
          : 'Эту запись здесь не открыть: скачайте архив и откройте на устройстве.');
      return;
    }
    entryNote = '';
    /* Запись показываем тем же правилом, что и отдельный файл: страница —
       как страница, код и разметка — как текст. Снимок веб-страницы (mhtml)
       разворачиваем: в нём сама страница лежит под служебной обёрткой. */
    entryText = text;
    if (entryMode(nm) === 'page') {
      const got = isMhtmlText(text, nm) ? mhtmlToHtml(text, '') : { html: '', inlined: 0 };
      if (got.html) { entryPage = got.html; return; }
      if (isMhtmlText(text, nm)) { entryNote = mhtmlNote(false); entryFull = true; return; }
      entryPage = text;
      return;
    }
    entryHtml = renderEntryHtml(text, nm);
  }

  /* Вернуться к прежней упаковке. */
  function zipBack() {
    const up = zstack.pop();
    if (!up) return;
    zip = up.handle; entries = up.entries; unpacked = up.unpacked; part = up.part;
    zDepth = zstack.length;
    const cut = zipPath.lastIndexOf(' \u203a ');
    zipPath = cut > 0 ? zipPath.slice(0, cut) : '';
    entryName = ''; entryHtml = ''; entryText = ''; entryPage = ''; entryNote = '';
    runOn = false;
  }

  /* Скачать одну запись из архива, не выгружая весь архив. */
  async function saveEntry(nm) {
    /* Имя берём без папки внутри архива — папка не должна попадать в название
       скачанного файла. */
    const only = String(nm || '').split('/').pop() || 'запись';
    try {
      /* Запись уже показывали — её содержимое у нас в руках: отдаём эту же
         копию, за тем же файлом в службу не ходим. Проверяем это первым делом:
         иначе скачивание пошло бы к службе и тянуло запись заново. */
      const rec = ((zip && zip.entries) || []).filter((x) => x.name === nm)[0] || {};
      if (saveEntryCopy(nm, only, Number(rec.size) || 0)) {
        entryNote = 'Отдаю уже загруженную копию — заново её не скачиваем.';
        return;
      }
      /* Запись в архиве скачиваем тем же общим способом, что и в беседе:
         служба достаёт из архива только эту запись и отдаёт её готовым файлом.
         Раньше здесь открывалась новая вкладка, которая потом закрывалась, —
         так же, как в беседе, скачивание идёт без неё. */
      if (zip && zip.entryUrl) {
        const href = zip.entryUrl(nm);
        if (href) {
          /* Размер записи известен по перечню: мелкую забираем готовым файлом,
             крупную отдаём браузеру потóком, не тянем целиком в память
             страницы. Если прежняя ссылка на архив не сработает — попросим
             свежую по номеру файла. */
          const getUrl = async (fresh) => {
            if (!item || !item.fs_id) return '';
            if (fresh) api.forgetLink(item.fs_id);
            try {
              const raw = await api.downloadLink(item.fs_id, item);
              return raw && raw !== '#' ? api.blobUrl(raw, name, nm, true) : '';
            } catch (e) { return ''; }
          };
          const ok = await startDownload(href, only, Number(rec.size) || 0,
            { say: (m) => { entryNote = m; } }, { getUrl: getUrl });
          if (ok) return;
        }
      }
      const u8 = zip && zip.readEntry ? await zip.readEntry(nm) : null;
      if (!u8) {
        entryNote = arcLocal
          ? 'Запись в архиве не нашлась.'
          : (browserPack(name)
            ? 'Сначала скачайте архив в браузер — тогда эту запись можно будет скачать.'
            : 'Эту запись здесь не открыть: скачайте архив и откройте на устройстве.');
        return;
      }
      const href = URL.createObjectURL(new Blob([u8], { type: 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = href;
      a.download = only;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 5000);
    } catch (e) { entryNote = 'Запись скачать не удалось.'; }
  }

  /* Уменьшенной копии может не оказаться вовсе (служба отдаёт не всё). Тогда
     убираем её и просто ждём полный снимок — так на экране не мелькает значок
     «битой» картинки. */
  function thumbFail() {
    if (small) { link = ''; small = false; note = 'Уменьшенной копии нет — готовим сам файл…'; }
  }

  /* Скачать архив в браузер — по явной просьбе человека и с показом хода,
     как при загрузке файла в облако. Пока архив не скачан, записи, которые
     нельзя выдать по частям, открыть нечем. */
  async function grabArchive() {
    if (arcBusy) return;
    if (arcLocal) { note = 'Архив уже скачан в браузер.'; return; }
    arcBusy = true; note = ''; arcPct = 0; arcGot = 0; arcSpeed = ''; arcLeft = '';
    arcTotal = Number(size) || 0;
    try {
      const l = await linkOf();
      if (!l) { note = 'Служба не дала адрес архива — скачать в браузер не выйдет.'; busy = false; return; }
      const r = await fetch(l, { credentials: 'same-origin' });
      if (!r.ok || !r.body) { note = 'Архив не отдался — попробуйте ещё раз.'; busy = false; return; }
      const total = arcTotal || Number(r.headers.get('Content-Length')) || Number(size) || 0;
      arcTotal = total;
      const rd = r.body.getReader();
      const parts = [];
      let got = 0, lastT = Date.now(), lastGot = 0;
      while (true) {
        const chunk = await rd.read();
        if (chunk.done) break;
        parts.push(chunk.value);
        got += chunk.value.byteLength;
        arcGot = got;
        arcPct = total ? Math.min(99, Math.round((got / total) * 100)) : 0;
        const now = Date.now();
        if (now - lastT > 900) {
          const rate = (got - lastGot) / ((now - lastT) / 1000);
          arcSpeed = rate > 0 ? humanSize(Math.round(rate)) : '';
          if (total > got && rate > 0) {
            const secs = Math.round((total - got) / rate);
            arcLeft = secs > 90 ? Math.round(secs / 60) + ' мин' : Math.max(1, secs) + ' с';
          } else arcLeft = '';
          lastT = now; lastGot = got;
        }
      }
      const all = new Uint8Array(got);
      let at = 0;
      for (const p of parts) { all.set(p, at); at += p.byteLength; }
      buf = all;
      const z = await readArchive(all);
      if (z && z.entries.length) {
        zip = withRememberArc(z, histKey(item, name)); entries = z.entries; unpacked = z.unpacked; part = z.partial;
        zstack = []; zDepth = 0; zipPath = ''; text = ''; html = '';
        arcLocal = true; arcPct = 100; arcSpeed = ''; arcLeft = ''; note = '';
      } else {
        note = 'Архив скачался (' + humanSize(got) + '), но разобрать его не удалось — скачать можно кнопкой вверху.';
      }
    } catch (e) {
      note = 'Архив скачать не удалось: ' + String((e && e.message) || e);
    }
    arcBusy = false;
  }

  function tryHardView() { hard = true; load(); }

  /* Ход чтения записи по частям: видно, сколько уже взято. */
  function partProgress(got, total) {
    const p = total ? Math.round((got / total) * 100) : 0;
    entryNote = 'Читаем запись по частям: ' + p + '%';
  }

  /* Перечень упаковки собираем по частям на помощнике: тогда и крупный архив,
     и rar, и 7z открываются перечнем без полной загрузки файла — так же, как
     это делается в беседе. Записи читаются тоже по одной, а не все разом. */
  const SRV_ARC_MIN = 1.5 * 1024 * 1024;
  /* Сбор перечня и чтение записей у помощника — без надписей: этим пользуются
     и при первом открытии, и по нужде из припомненного. */
  async function buildArc() {
    try {
      const raw = await api.downloadLink(item.fs_id, item);
      if (!raw || raw === '#') return null;
      const res = await fetch(api.inspectUrl(raw, name), { credentials: 'same-origin' });
      const d = await res.json();
      if (!d || d.error || d.kind !== 'zip' || !(d.entries || []).length) return null;
      /* Запись читаем тем же общим устройством, что и в беседе: спросить у
         помощника про одну запись, а если он не ответил вовремя — достать её
         из самого архива, взятого в браузер. */
      return withRememberArc(makeServerArc({
        entries: d.entries, unpacked: d.unpacked || 0, partial: !!d.partial, whole: !d.partial,
        size: Number(d.size) || Number(item && item.size) || 0,
        pieceUrl: (nm) => api.pieceUrl(raw, name, nm),
        entryUrl: (nm) => api.blobUrl(raw, name, nm, true),
        selfUrl: api.blobUrl(raw, name, '', false),
        onPart: partProgress,
        maxSelf: TOO_BIG_ARCHIVE
      }), histKey(item, name));
    } catch (e) { return null; }
  }
  async function serverArc() {
    /* Пока перечень собирается, человек видит, что именно мы сейчас делаем. */
    note = 'Собираем перечень записей архива…';
    await tick();
    return buildArc();
  }
  function showServerArc(srv) {
    zip = withRememberArc(srv, histKey(item, name)); entries = srv.entries; unpacked = srv.unpacked; part = srv.partial;
    zstack = []; zDepth = 0; zipPath = '';
    text = '';
    note = srv.partial
      ? (browserPack(name) ? partialListNote(name) : partialArchiveNote(name))
      : '';
    busy = false;
  }

  async function load() {
    busy = true;
    note = 'Открываем файл…';
    canTry = false;
    runOn = false;
    /* Уже смотрели этот файл? Показываем припомненное и не спрашиваем службу
       заново. Мелкий текст и документ лежат целиком — их показываем сразу.
       Крупный текст лежит первыми строками: их показываем сразу, а сам файл
       читаем следом. У упаковки лежит только перечень записей — он появляется
       сразу, а архив читаем следом, чтобы можно было открывать записи. */
    const cached = await pvGet(histKey(item, name));
    if (cached && cached.mode === mode) {
      if (mode === 'archive') {
        /* У упаковки помним только перечень: показываем его сразу, а сам
           архив всё равно читаем следом, иначе записи открыть нечем. */
        /* Перечень и открытые прежде записи уже есть — архив заново не
           загружаем: показываем, что помним, а службу спросим только за ту
           запись, которой у нас ещё нет. */
        if (cached.list && cached.list.length) {
          entries = cached.list.map((x) => Object.assign({}, x));
          unpacked = cached.unpacked || 0;
          part = !!cached.part;
          zip = rememberedArc(cached, histKey(item, name), () => buildArc());
          zstack = []; zDepth = 0; zipPath = '';
          busy = false;
          note = '';
          return;
        }
      } else if (cached.full) {
        text = cached.text || '';
        html = cached.html || '';
        entryText = cached.entryText || '';
        link = cached.link || '';
        small = !!cached.small;
        /* Содержимое лежит целиком — показываем его молча, без надписей. */
        note = '';
        busy = false;
        return;
      } else if (cached.lines && cached.lines.length) {
        text = cached.lines.join('\n');
        note = 'Показываю первые строки из памяти — читаю файл целиком…';
        await tick();
      }
    }
    try {
      if (mode === 'pic' || mode === 'video' || mode === 'audio' || mode === 'pdf') {
        /* Картинку показываем сразу той же небольшой копией, что уже видна в
           списке файлов: окно её уже держит в памяти, поэтому она появляется
           мгновенно — так же, как это делается в беседе. Полный снимок
           подставляем следом, когда он придёт. */
        const th = mode === 'pic' ? ((item.thumbs && (item.thumbs.url1 || item.thumbs.url2)) || '') : '';
        if (th) { link = api.toLocalMedia(th); small = true; busy = false; }
        note = 'Готовим сам файл…';
        await tick();
        const full = await linkOf();
        if (full) { link = full; small = false; note = ''; }
        else if (small) note = 'Показана уменьшенная копия: сам файл служба пока не отдаёт.';
        else note = withAcctHint('Показать файл не получилось — служба не дала ни адреса, ни копии.');
        busy = false;
        return;
      }
      /* Форматы, которые не разбирает никто: ни браузер, ни служба. Говорим
         об этом сразу и качать архив в браузер не предлагаем — это не поможет. */
      if (mode === 'archive' && noReaderPack(name)) {
        busy = false; canTry = false;
        note = 'Формат ' + (extOfName(name) || '').toUpperCase()
          + ' посмотреть нельзя — ни браузер, ни служба его не разбирают. Скачайте файл и откройте на устройстве.';
        return;
      }
      /* Обычный .gz — это один сжатый файл, а не упаковка: разжимаем его
         прямо здесь и показываем содержимое. */
      if (mode === 'archive' && singleGzName(name)) {
        if (size && size > TOO_BIG) {
          busy = false;
          note = 'Файл крупный — целиком показывать его не станем. Скачать можно кнопкой вверху.';
          return;
        }
        note = 'Разжимаем сжатый файл…';
        await tick();
        const l1 = await linkOf();
        let un = null;
        if (l1) {
          try {
            const rr = await fetch(l1, { credentials: 'same-origin' });
            if (rr.ok) un = await gunzipBytes(new Uint8Array(await rr.arrayBuffer()));
          } catch (e) { un = null; }
        }
        if (un && !looksBinary(un)) { text = textFromBytes(un); note = ''; busy = false; return; }
        note = un
          ? 'Внутри сжатого файла не текст — скачайте его и откройте на устройстве.'
          : 'Разжать этот файл здесь не получилось — скачайте его и откройте на устройстве.';
        busy = false;
        return;
      }
      /* Упаковку раскрываем перечнем по частям — как это делается в беседе:
         сам архив при этом не качается. Если перечень собрать не вышло —
         работаем как раньше, файлом целиком. */
      if (mode === 'archive') {
        const srv = await serverArc();
        if (srv) { showServerArc(srv); return; }
      }
      /* Архив целиком в браузер сами не тянем: это делает человек кнопкой в
         шапке просмотра, и только после этого записи читаются здесь же. */
      if (mode === 'archive' && !arcLocal) {
        note = 'Сначала скачайте архив в браузер — кнопка «Скачать архив в браузер» вверху просмотра.';
        busy = false;
        return;
      }
      if (size && size > (mode === 'archive' ? TOO_BIG_ARCHIVE : TOO_BIG)) {
        note = mode === 'archive'
          ? 'Архив крупный — показывать его целиком не станем. Скачать можно кнопкой вверху.'
          : 'Файл крупный — целиком показывать его не станем. Скачать можно кнопкой вверху.';
        busy = false;
        return;
      }
      note = 'Читаем файл…';
      await tick();
      buf = await bytesOf();
      if (!buf) {
        note = withAcctHint('Служба не дала содержимое этого файла. Скачать его можно кнопкой вверху.');
        busy = false;
        return;
      }
      /* Файл не текст и не документ с разметкой — показывать его текстом
         нельзя, иначе на экране будет мусор. */
      if ((mode === 'text' || mode === 'code') && looksBinary(buf)) {
        note = opensForSure(name)
          ? 'Файл помечен как текст, но внутри не текст — показать его не получится. Скачать можно кнопкой вверху.'
          : 'Такой файл показать не получится — скачайте его кнопкой вверху.';
        busy = false;
        return;
      }
      text = textFromBytes(buf);
      pageSnap = '';
      /* Снимок веб-страницы одним файлом (mhtml) разворачиваем в одну
         самостоятельную страницу: в файле сама страница лежит под служебной
         обёрткой письма, а картинки и стили вшиваем внутрь. Не вышло —
         показываем исходный текст и говорим об этом. */
      if (mode === 'page' && isMhtmlText(text, name)) {
        const got = mhtmlToHtml(text, '');
        if (got.html) { pageSnap = got.html; note = mhtmlNote(true); }
        else { showPage = false; note = mhtmlNote(false); }
      }
      if (mode === 'docx') await buildSimple();
      else if (mode === 'md') { html = renderMarkdown(text); }
      else if (mode === 'code') { html = renderCodeFile(text, name); }
      /* Упаковку разбираем здесь же — тем же разбором, что и беседа. Вид
         бывает не понять по имени, поэтому решает ещё и само содержимое. */
      else if (mode === 'archive' || (mode === 'other' && looksArchive(buf))) {
        const sig = archiveSignature(buf);
        const z = looksArchive(buf) ? await readArchive(buf) : null;
        if (z && z.entries.length) {
          zip = withRememberArc(z, histKey(item, name)); entries = z.entries; unpacked = z.unpacked; part = z.partial;
          zstack = []; zDepth = 0; zipPath = '';
          text = '';
          if (!z.whole) note = 'Часть архива не дошла — часть записей может не читаться.';
        } else if (sig === 'rar' || sig === '7z') {
          /* Такие упаковки целиком разобрать не можем. Пробуем собрать
             перечень по частям у помощника — так они и открываются без
             полной загрузки. Если и это не вышло — зовём скачать. */
          const srv = await serverArc();
          if (srv) { showServerArc(srv); return; }
          if (hard) note = 'Пробовали разобрать — эта упаковка нам пока не по зубам. Скачать её можно кнопкой вверху.';
          else {
            note = 'Эту упаковку сразу разобрать не удалось.';
            canTry = true;
          }
          text = '';
        } else {
          const srv = await serverArc();
          if (srv) { showServerArc(srv); return; }
          if (hard) note = 'Пробовали прочитать — не вышло. Скачать архив можно кнопкой вверху.';
          else {
            note = 'Этот архив сразу прочитать не удалось.';
            canTry = true;
          }
          text = '';
        }
      }
      /* Вид не распознан и упаковки внутри нет — показывать нечего. */
      else if (mode === 'other') {
        /* Вид незнакомый. Если внутри обычный текст — показываем его сразу:
           незнакомое имя файла вовсе не значит, что смотреть нечего. Если
           внутри не текст — сначала пробуем, а не получилось — скачать. */
        if (!looksBinary(buf)) {
          text = textFromBytes(buf);
          note = 'Вид файла незнакомый, но содержимое читается — показываем его текстом.';
        } else if (hard) {
          note = 'Пробовали показать — не вышло: внутри незнакомый набор данных. Скачать файл можно кнопкой вверху.';
          text = '';
        } else {
          note = 'Вид этого файла нам незнаком.';
          canTry = true;
          text = '';
        }
      }
      if (!html && !text && note === 'Открываем файл…')
        note = 'Файл пуст или содержимое прочитать не удалось. Скачать его можно кнопкой вверху.';
      else if (note === 'Открываем файл…') note = '';
      /* Файл дочитан — надпись «показываю из памяти» убираем: она своё дело сделала. */
      if ((text || html) && note.indexOf('из памяти') >= 0) note = '';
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
    if (e.key === 'Escape') dispatch('hide');
    else if (pageOn && e.key === 'PageDown') { e.preventDefault(); step(1); }
    else if (pageOn && e.key === 'PageUp') { e.preventDefault(); step(-1); }
  }

  /* Скачивание из боковой панели идёт тем же общим способом, что и в беседе:
     один готовый файл в загрузки, с именем и расширением, без новой вкладки.
     Если файл уже открыт, байты у окна уже есть — берём их по тому же адресу,
     по которому шёл показ: скачивание начинается сразу, без похода в облако. */
  async function save() {
    note = '';
    const say = (m) => { note = m; };
    if (srcUrl && await downloadShown(srcUrl, item, { say })) return;
    await downloadOwn(item, { say });
  }

  /* «Поделиться»: наш сервер выдаёт публичную ссылку, а открывается она уже
     без пароля сайта. На странице есть предпросмотр и кнопка «Скачать». */
  async function shareIt() {
    if (!item || !item.fs_id) { note = 'У этого файла нет ссылки, которой можно поделиться.'; return; }
    note = 'Готовим ссылку…';
    shot = null;
    try {
      const s = await api.shareLink({ doc_id: item.fs_id, filename: name, size });
      if (!s || !s.url) { note = 'Ссылку собрать не вышло.'; return; }
      let on = false;
      try { await navigator.clipboard.writeText(s.url); on = true; } catch (e) { on = false; }
      note = (on ? 'Ссылка скопирована: ' : 'Ссылка: ') + s.url;
      shot = { url: s.url, name: String(name || 'ссылка') };
      try { window.open(s.url, '_blank', 'noopener'); } catch (e) { /* вкладку мог заслонить запрет всплывающих окон — ссылка уже скопирована */ }
    } catch (e) {
      note = (e && e.message) ? e.message : 'Поделиться не получилось.';
    }
  }

  /* Копируем ссылку из панели с картинкой — на случай, если при выдаче
     ссылки буфер обмена был занят. */
  async function copyShot() {
    if (!shot || !shot.url) return;
    try { await navigator.clipboard.writeText(shot.url); note = 'Ссылка скопирована: ' + shot.url; }
    catch (e) { note = 'Ссылка: ' + shot.url; }
  }
</script>

<svelte:window onkeydown={onKey} />

{#if hidden}
  <button class="chip pv-again" title="Вернуть окно просмотра на место" onclick={() => dispatch('show')}>
    Показать просмотр
  </button>
{/if}

<PvPanel open={!hidden} label="Просмотр файла" {name} title={name}>
  {#snippet head()}
    {#if mode === 'code' && lang}<span class="pv-pages" title="Язык файла">{lang}</span>{/if}
    {#if size}<span class="pv-pages">{humanSize(size)}</span>{/if}
    <ArcChip name={name} hasArchive={mode === 'archive'} hasEntries={entries.length > 0}
             local={arcLocal} busy={arcBusy} got={arcGot} pct={arcPct}
             on={stopPropagation(grabArchive)} />
    {#if pageOn && pagesN > 1}<span class="pv-count">{page + 1} / {pagesN}</span>{/if}
    
  {/snippet}
  {#snippet tools()}
      <button class="chip small hist-open" class:on={histOn} title="Недавние файлы: то, что уже смотрели, с миниатюрами — можно вернуться к любому"
              onclick={morphToggle}>История</button>
      {#if canRun}
        <button class="chip small" title="Выполнить код этого файла прямо в панели: перед запуском его можно править, а вывод появится рядом"
                onclick={() => (runOn = !runOn)}>{runOn ? 'Показать код' : 'Выполнить код'}</button>
      {/if}
      <button class="chip small" title="Поделиться файлом — ссылка открывается без пароля сайта"
              onclick={stopPropagation(shareIt)}>Поделиться</button>
      {#if mode === 'docx' && buf}
        <button class="chip small" title="Упрощённый вид из стилей документа или страницы — как в Word"
                onclick={toWord}>{pageOn ? 'Упрощённый вид' : 'Как в Word'}</button>
      {/if}
      {#if mode === 'docx' && buf && hasRev}
        <button class="chip small" title="Показать документ с правками рецензента или уже без них"
                onclick={toggleRev}>{revOn ? 'Без правок' : 'С правками'}</button>
      {/if}
      {#if mode === 'md' && html}
        <button class="chip small" title="Показать разметку или исходный текст"
                onclick={() => (showSrc = !showSrc)}>{showSrc ? 'С разметкой' : 'Исходник'}</button>
      {/if}
      {#if mode === 'code' && html}
        <button class="chip small" title="Показать код с подсветкой или как обычный текст"
                onclick={() => (showSrc = !showSrc)}>{showSrc ? 'С подсветкой' : 'Без подсветки'}</button>
      {/if}
      {#if mode === 'pic' && link}
        <button class="chip small" title="Заполнение по ширине: снимок занимает всю ширину панели и прокручивается по высоте"
                onclick={() => (pvFit = !pvFit)}>{pvFit ? 'Уместить' : 'По ширине'}</button>
      {/if}
      {#if mode === 'page' && text}
        <button class="chip small" title="Показать страницу или её исходный код"
                onclick={() => (showPage = !showPage)}>{showPage ? 'Исходник' : 'Страница'}</button>
      {/if}
      {#if entryName && entryMode(entryName) === 'code'}
        <button class="chip small" title="Показать код записи с подсветкой или как обычный текст"
                onclick={() => (entrySrc = !entrySrc)}>{entrySrc ? 'С подсветкой' : 'Без подсветки'}</button>
      {/if}
      {#if entryPage}
        <button class="chip small" title="Показать страницу записи или её исходный код"
                onclick={() => (entryFull = !entryFull)}>{entryFull ? 'Страница' : 'Исходник'}</button>
      {/if}
      {#if entryName && entryMode(entryName) === 'md'}
        <button class="chip small" title="Показать разметку записи или её исходный текст"
                onclick={() => (entryFull = !entryFull)}>{entryFull ? 'С разметкой' : 'Исходник'}</button>
      {/if}
      {#if convTargets.length}
        <span class="conv-wrap">
          <button class="chip small" title="Преобразовать файл на сервере — готовый документ появится в облаке"
                  disabled={!!convBusy}
                  onclick={stopPropagation(() => (convOpen = !convOpen))}>{convBusy || 'Преобразовать'}</button>
          {#if convOpen}
            <span class="conv-menu" onclick={stopPropagation(() => {})}>
              {#each convTargets as t (t.key)}
                <button class="conv-item" onclick={() => convert(t.key)}>{t.label}</button>
              {/each}
            </span>
          {/if}
        </span>
      {/if}
      <button class="icon-btn" title="Скачать" onclick={save}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
      </button>
      <button class="icon-btn" title="Свернуть просмотр" onclick={() => dispatch('hide')}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="#fff" stroke-width="1.3" stroke-linecap="round"></path></svg>
      </button>
  {/snippet}

  {#if convNote}
    <div class="conv-note">
      <span>{convNote}</span>
      {#if convLink}<button class="chip small" onclick={convSave}>Скачать результат</button>{/if}
    </div>
  {/if}

  {#if shot}
    <div class="share-qr tight">
      <div class="share-qr-pic">{@html shotMark}</div>
      <div class="share-qr-text">
        <div class="share-qr-name" title={shot.name}>{shot.name}</div>
        <div class="share-qr-hint">Код ведёт на эту же ссылку — наведите камеру телефона.</div>
        <div class="share-qr-btns">
          <button class="chip small" onclick={copyShot}>Копировать ссылку</button>
          <button class="chip small" onclick={() => qrSave(shot.url, name)}>Скачать картинку</button>
          <button class="chip small" onclick={() => (shot = null)}>Закрыть</button>
        </div>
      </div>
    </div>
  {/if}

  <div class="pv-body" class:jr-fill={runOn && canRun} class:center={centerBody({ busy, single: !html && !text && !link, list: (mode === 'archive' && entries.length) || 0 }) && !pvFillNow && mode !== 'pdf'} class:fill={pvFillNow} bind:this={bodyEl} onscroll={onScroll}>
    {#if busy && !text && !(mode === 'archive' && entries.length)}
      <div class="pv-note"><Busy text="Открываем файл…" /></div>
    {:else if runOn && canRun}
      <JsRun code={shownCode} name={shownName} />
    {:else if mode === 'pic' && link}
      <img class="pv-media" class:pv-fill={pvFillNow} src={link} alt={name} onerror={thumbFail} bind:this={imgEl} onload={picLoaded} />
      {#if small}<div class="mini" style="margin:8px 0 0">{note}</div>{/if}
    {:else if mode === 'video' && link}
      <video class="pv-media" src={link} controls playsinline></video>
    {:else if mode === 'audio' && link}
      <audio class="pv-audio" src={link} controls></audio>
    {:else if mode === 'pdf' && link}
      {#if pdfFail}
        <!-- Разбор не поддался: показываем прежней рамкой браузера, но без
             полосы инструментов и правки. -->
        <iframe class="pv-doc" src={link + '#toolbar=0&navpanes=0&view=FitH'} title={name}></iframe>
      {:else}
        <PdfPages src={link} onfirst={pdfFirst} onfail={() => (pdfFail = true)} />
      {/if}
    {:else if mode === 'docx' && buf}
      {#if pageOn}
        <div class="docx-page" bind:this={pageEl}></div>
      {:else if html}
        <div class="doc-view docx" class:norev={!revOn} onclick={docLink}>{@html html}</div>
      {:else}
        <div class="pv-note"><Busy text={note} /></div>
      {/if}
      {#if note && !pageOn}<div class="mini" style="margin:10px 2px 0"><Busy text={note} /></div>{/if}
    {:else if mode === 'md' && html}
      {#if showSrc}<pre class="code-view">{text}</pre>{:else}<div class="doc-view" onclick={docLink}>{@html html}</div>{/if}
    {:else if mode === 'code' && html}
      {#if showSrc}<pre class="code-view">{text}</pre>{:else}<div class="doc-view code" onclick={docLink}>{@html html}</div>{/if}
    {:else if mode === 'page' && text}
      {#if showPage}<iframe class="doc-frame" sandbox="allow-scripts" srcdoc={pageSnap || text} title={name}></iframe>
      {:else}<pre class="code-view">{text}</pre>{/if}
    {:else if mode === 'archive' && entries.length}
      {#if zDepth}
        <div class="zip-up">
          <button class="chip small" onclick={zipBack} title="Вернуться к прежней упаковке">← назад</button>
          <span class="mini zip-up-name" title={zipPath}>{zipPath}</span>
        </div>
      {/if}
      <ZipList {entries} {unpacked} partial={part} active={entryName} onOpen={openEntry} onDownload={saveEntry} />
      {#if arcGot && !arcLocal}
        <div class="arc-dl">
          <div class="arc-dl-line">
            <span>Скачиваем архив в браузер: {arcPct ? arcPct + '%' : 'начали'}</span>
            <span>{humanSize(arcGot)}{arcTotal ? ' из ' + humanSize(arcTotal) : ''}</span>
          </div>
          <div class="arc-dl-bar"><span style="width:{arcPct > 1 ? arcPct : 2}%"></span></div>
          {#if arcSpeed}
            <div class="mini" style="margin:6px 2px 0">Скорость: {arcSpeed}/с{#if arcLeft} · осталось примерно {arcLeft}{/if}</div>
          {/if}
        </div>
      {/if}
      {#if note}<div class="mini" style="margin:10px 2px 0"><Busy text={note} /></div>{/if}
      {#if note && part}
        <div style="margin:8px 2px 0">
          <ArcChip name={name} hasArchive={mode === 'archive'} hasEntries={entries.length > 0}
                   local={arcLocal} busy={arcBusy} got={arcGot} pct={arcPct}
                   on={stopPropagation(grabArchive)} />
        </div>
      {/if}
      {#if entryNote}<div class="mini" style="margin:10px 2px 0"><Busy text={entryNote} /></div>{/if}
      {#if entryName && (entrySrc || entryFull)}
        <pre class="code-view">{entryText}</pre>
      {:else}
        {#if entryPage}<iframe class="doc-frame" sandbox="allow-scripts" srcdoc={entryPage} title={entryName}></iframe>{/if}
        {#if entryHtml}<div class="doc-view" onclick={docLink}>{@html entryHtml}</div>{/if}
      {/if}
    {:else if text}
      {#if note}<div class="mini" style="margin:0 2px 8px"><Busy text={note} /></div>{/if}
      <pre class="code-view">{text}</pre>
    {:else}
      <div class="pv-note">{note || 'Показать этот файл не получилось. Скачать его можно кнопкой вверху.'}</div>
      {#if canTry}
        <div style="display:flex;flex-direction:column;align-items:center;gap:6px;margin-top:12px">
          <button class="btn" onclick={tryHardView}>Попробовать посмотреть</button>
          <span class="mini">Если не получится — файл всегда можно скачать кнопкой вверху.</span>
        </div>
      {/if}
    {/if}
  </div>

  {#if pageOn && pagesN > 1}
    <button class="pv-nav left" onclick={() => step(-1)} title="Предыдущая страница">‹</button>
    <button class="pv-nav right" onclick={() => step(1)} title="Следующая страница">›</button>
  {/if}

  {#if histOn}
    <div class="hist-over">
      <PvHistory current={histKey(item, name)} morph={histMorph}
                 on:pick={histPick} on:close={morphToggle} />
    </div>
  {/if}
</PvPanel>
