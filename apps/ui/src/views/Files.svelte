<script>
  import { run, createBubbler, preventDefault, stopPropagation } from 'svelte/legacy';

  const bubble = createBubbler();
  import { createEventDispatcher, onMount } from 'svelte';
  import * as api from '../lib/api.js';
  import { downloadOwn } from '../lib/savefile.js';
  import { humanSize, humanDate, kindOf, chain, plural } from '../lib/format.js';
  import { qrSvg, qrSave } from '../lib/qr.js';
  import { goto } from '$app/navigation';
  import { base } from '$app/paths';
  import { openHistory } from '../lib/nav.js';
  import { chatPick, cancelPickForChat } from '../lib/chatpick.js';

  /**
   * @typedef {Object} Props
   * @property {string} [dir]
   * @property {boolean} [demo]
   * @property {boolean} [favorites]
   * @property {boolean} [trash]
   */

  /** @type {Props} */
  let {
    dir = '/',
    demo = false,
    favorites = false,
    trash = false
  } = $props();

  const dispatch = createEventDispatcher();

  let items = $state([]);
  let loading = $state(true);
  let error = $state('');
  let notice = $state('');
  /* Ссылка, для которой сейчас показываем картинку QR: { url, name }. */
  let qrShot = $state(null);
  /* Картинку собираем прямо здесь: ссылка никуда не уходит. */
  let qrMark = $derived(qrShot ? qrSvg(qrShot.url) : '');
  let view = $state('tiles');
  let sort = $state('time');
  let asc = $state(false);
  let chatDlg = $state(null);   /* выбор беседы: { items, chats, pick } */
  let picked = $state([]);
  /* Отмеченное помним вместе с самими файлами, а не только номерами: отмечать
     можно сразу в нескольких папках, и при закреплении в беседу в наборе
     должны оказаться все отмеченные файлы, а не только те, что видны сейчас. */
  let pickedInfo = $state({});
  function tileSnap(i) {
    return { fs_id: i.fs_id, server_filename: i.server_filename, size: i.size,
             isdir: !!i.isdir, thumbs: i.thumbs || null };
  }
  function pickRemember() {
    let add = null;
    items.forEach((i) => {
      const k = String(i.fs_id);
      if (picked.some((x) => String(x) === k) && !pickedInfo[k]) (add = add || {})[k] = tileSnap(i);
    });
    if (add) pickedInfo = Object.assign({}, pickedInfo, add);
  }
  function pickForget(ids) {
    const drop = (ids || []).map((x) => String(x));
    if (!drop.length) return;
    const c = Object.assign({}, pickedInfo);
    drop.forEach((k) => { delete c[k]; });
    pickedInfo = c;
  }

  /* ---------- плавность списка ----------
     Плиток в папке бывает много, и если сразу просить у службы все уменьшенные
     копии, страница начинает «заикаться» на прокрутке. Поэтому копию просим
     только для тех плиток, что подходят к экрану, а подписи к строкам считает
     отдельный поток — главный поток занимается только показом. */
  let prep = $state({});
  let tileWorker = null;
  let prepSeq = 0;
  /* Уменьшенные копии плиток страница просит не все сразу, а по мере
     надобности: этим занят сам браузер (отложенная загрузка и разбор
     снимка в отдельном потоке), поэтому значок никогда не «застревает»
     и список остаётся плавным. */
  /* Показываемый список переменился — просим отдельный поток пересчитать подписи. */
  function prepStart() {
    if (!tileWorker || !shown) return;
    const seq = ++prepSeq;
    const rows = shown.map((i) => ({ fs_id: i.fs_id, server_filename: i.server_filename, size: i.size,
                                     isdir: !!i.isdir, server_ctime: i.server_ctime, leftTime: i.leftTime }));
    try { tileWorker.postMessage({ seq: seq, rows: rows }); } catch (e) { /* останутся прежние подписи */ }
  }
  /* Размер плиток: чем меньше карточек в ряду, тем крупнее каждая. Ширина
     ряда и высота превью задаются двумя числами — [ширина, высота]. */
  const TILE = { s: [132, 88], m: [178, 112], l: [244, 152] };
  let tileSize = $state('m');
  try { const v = localStorage.getItem('tb.tiles'); if (v && TILE[v]) tileSize = v; } catch (e) { /* обычный размер */ }
  function setTile(s) {
    tileSize = s;
    try { localStorage.setItem('tb.tiles', s); } catch (e) { /* необязательно */ }
  }
  /* У некоторых файлов уменьшенной копии на стороне службы нет вовсе (мелкие
     тексты, часть картинок). Такую плитку показываем значком, а не пустым
     серым прямоугольником. */
  let noThumb = $state({});
  /* Отметка для тех значков, что не отдались напрямую с узла раздачи: для
     них повторяем показ через наш путь. */
  let thumbVia = $state({});
  /* Не создаём сотни <img> при открытии большой папки. loading="lazy" не
     достаточно надёжен: браузер считает карточки в длинной сетке близкими к
     viewport и начинает качать их почти одновременно. */
  /* Set не копирует весь словарь при каждом пересечении карточки. Svelte 5
     отслеживает мутации реактивных Set, поэтому готовность одной плитки не
     заставляет создавать новый объект размером со весь каталог. */
  let thumbReady = $state(new Set());
  let thumbObserver = null;
  function lazyThumb(node, id) {
    const show = () => {
      /* Не мутируем Set на месте: явная замена гарантирует обновление шаблона
         во всех режимах Svelte 5 и возвращает превью сразу после пересечения. */
      if (!thumbReady.has(id)) thumbReady = new Set(thumbReady).add(id);
      if (thumbObserver) thumbObserver.unobserve(node);
    };
    if (typeof IntersectionObserver !== 'function') {
      show();
      return { destroy() {} };
    }
    /* Один observer на весь каталог вместо отдельного observer на каждую
       карточку. На длинной странице это заметно уменьшает работу браузера
       во время прокрутки и не меняет сам принцип отложенной загрузки. */
    if (!thumbObserver) {
      thumbObserver = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting && entry.target.__showThumb) entry.target.__showThumb();
        });
      }, { root: null, rootMargin: '160px 0px', threshold: 0.01 });
    }
    node.__showThumb = show;
    thumbObserver.observe(node);
    return { destroy() {
      if (thumbObserver) thumbObserver.unobserve(node);
      try { delete node.__showThumb; } catch (e) { node.__showThumb = null; }
    } };
  }
  /* Какой объект сейчас показывает свои действия (на телефоне — по значку «⋯»). */
  let actOpen = $state(null);

  /* Служба отдаёт объекты папки страницами по двести штук. Раньше мы
     показывали только первую страницу — из-за этого в папке «не находилось»
     ничего старше двухсот объектов (например, служебных архивов). Теперь
     после первой страницы досматриваем следующие сами, а очень большие папки
     останавливаем и догружаем по кнопке. */
  const LIST_NUM = 200;
  /* Не создаём тысячи DOM-узлов автоматически: дальше человек догружает
     список явно, когда действительно дошёл до его конца. */
  const LIST_AUTO_MAX = 1200;
  let moreBusy = $state(false);
  let moreLeft = $state(false);
  let loadToken = 0;

  function fetchPage(p) {
    const opt = { page: p, num: LIST_NUM };
    return trash ? api.recycleList(opt) : (favorites ? api.favorites(opt) : api.list(dir, opt));
  }

  async function load() {
    loading = true;
    error = '';
    notice = '';
    thumbReady = new Set();
    noThumb = {};
    thumbVia = {};
    moreLeft = false;
    moreBusy = false;
    const my = ++loadToken;
    /* Отметки сохраняются и при переходе между папками: набор можно собрать
       сразу в нескольких папках и закрепить одним действием. Снимает его сам
       человек («Снять выбор»), либо это делают завершённые дела над набором. */
    try {
      items = await fetchPage(1);
      markAttached(items);
      pickRemember();
      /* Первая страница пришла полной — значит, дальше есть ещё. */
      if (items.length >= LIST_NUM) { moreLeft = true; loadMore(my); }
    } catch (e) {
      error = e && e.message ? e.message : 'Не удалось получить список';
      items = [];
    }
    loading = false;
  }

  /* Следующие страницы: сначала сами, пока они приходят полными; очень
     большие папки останавливаем и показываем кнопку «Показать ещё». Заодно
     следим, что папка не сменилась, — иначе список смешался бы. */
  async function loadMore(my) {
    const guard = my || loadToken;
    if (moreBusy || !moreLeft || guard !== loadToken) return;
    moreBusy = true;
    let page = Math.floor(items.length / LIST_NUM) + 1;
    try {
      while (moreLeft && guard === loadToken && items.length < LIST_AUTO_MAX) {
        const got = await fetchPage(page);
        if (!got.length) { moreLeft = false; break; }
        const seen = new Set(items.map((i) => String(i.fs_id)));
        items = items.concat(got.filter((i) => !seen.has(String(i.fs_id))));
        page += 1;
        if (got.length < LIST_NUM) moreLeft = false;
        else await new Promise((r) => setTimeout(r, 80));   /* не частим с запросами */
      }
    } catch (e) {
      notice = 'Дальше список не подгрузился: ' + (e && e.message ? e.message : 'связь оборвалась') + '.';
    }
    moreBusy = false;
  }



  /* Файлы, уже закреплённые в беседе, отмечаем заранее: человек видит, что уже
     приложено, и не закрепляет одно и то же дважды. Если он снял такую
     отметку сам, второй раз её не ставим (autoPicked это помнит). */
  let autoPicked = new Set();
  function markAttached(list) {
    const already = ($chatPick && $chatPick.already) || [];
    if (!already.length || !list || !list.length) return;
    let addInfo = null;
    let addPicked = null;
    list.forEach((it) => {
      if (!it || it.isdir) return;
      const k = String(it.fs_id);
      if (already.indexOf(k) === -1 || autoPicked.has(k)) return;
      autoPicked.add(k);
      if (!picked.some((x) => String(x) === k)) addPicked = (addPicked || picked.slice()).concat([it.fs_id]);
      if (!pickedInfo[k]) (addInfo = addInfo || {})[k] = tileSnap(it);
    });
    if (addPicked) picked = addPicked;
    if (addInfo) pickedInfo = Object.assign({}, pickedInfo, addInfo);
  }

  /* Начало выбора для беседы: набор собираем заново. Уже закреплённые файлы
     сразу отмечаем — и те, что лежат в других папках тоже: их сведения
     приходят вместе с пометкой. Иначе такой файл не попадал в набор, и при
     повторном закреплении он пропадал из вложения. */
  let pickWasOn = false;
  chatPick.subscribe((p) => {
    const now = !!(p && p.on);
    if (now && !pickWasOn) {
      picked = [];
      pickedInfo = {};
      autoPicked = new Set();
      const ai = (p && p.alreadyItems) || [];
      let ids = null;
      let info = null;
      ai.forEach((it) => {
        if (!it || it.isdir || it.fs_id === null || it.fs_id === undefined || it.fs_id === '' || !it.server_filename) return;
        const k = String(it.fs_id);
        ids = (ids || []).concat([it.fs_id]);
        (info = info || {})[k] = tileSnap(it);
        autoPicked.add(k);
      });
      if (ids) picked = ids;
      if (info) pickedInfo = info;
    }
    pickWasOn = now;
  });

  function sortItems(list, by, up) {
    const l = list.slice();
    const k = up ? 1 : -1;
    let cmp;
    if (by === 'name') cmp = (a, b) => a.server_filename.localeCompare(b.server_filename) * k;
    else if (by === 'size') cmp = (a, b) => (a.size - b.size) * k;
    else cmp = (a, b) => ((a.server_ctime || 0) - (b.server_ctime || 0)) * k;
    /* Папки всегда стоят выше файлов, а внутри каждой из групп — выбранный
       порядок (по умолчанию по дате). Так список не переставляет папки вниз,
       когда дата у них старее, чем у файлов. */
    return l.sort((a, b) => (!!a.isdir === !!b.isdir ? cmp(a, b) : (a.isdir ? -1 : 1)));
  }

  /* Номера файлов приходят и числами, и строками (из пометки о беседе —
     строками). Сравниваем их всегда через строку, иначе отметка «не
     находится» и снятие отметки ставило её заново. */
  function toggle(item) {
    const k = String(item.fs_id);
    if (!picked.some((x) => String(x) === k)) { picked = picked.concat(item.fs_id); pickedInfo = Object.assign({}, pickedInfo, { [k]: tileSnap(item) }); }
    else { picked = picked.filter((x) => String(x) !== k); pickForget([k]); }
  }
  const isPicked = (item) => picked.some((x) => String(x) === String(item.fs_id));
  function toggleAll() {
    if (allPicked) picked = picked.filter((id) => !shownIds.some((x) => String(x) === String(id)));
    else { const have = new Set(picked.map((x) => String(x))); picked = picked.concat(shownIds.filter((id) => !have.has(String(id)))); }
  }
  /* ---------- выделение рамкой ----------
     Тянем по пустому месту — рамка тянется за курсором, а объекты под ней
     отмечаются на ходу. Рамка всегда ДОБАВЛЯЕТ к уже отмеченному, как и
     просил владелец: соседние отметки она не снимает, поэтому набирать можно
     с пропусками. Снять отметку можно флажком или кнопкой «Снять выбор».
     Рамку считаем по видимой части объектов и рисуем поверх окна. */
  let band = $state(null);      /* рамка, как её рисовать в окне (подрезана по видимой части) */
  let bandC = null;     /* та же рамка в точках содержимого списка — по ним считаем попадания */
  let bandPtr = null;   /* где стоит курсор (координаты окна) */
  let bandBase = [];    /* отметки, к которым добавляем */
  let bandMoved = false;/* тянули ли дальше порога — это была рамка, а не щелчок */
  let bandScroll = null;/* прокручиваемый предок списка (тело страницы) */
  let bandDir = 0;      /* куда подматывать список: -1 вверх, 1 вниз, 0 — стоим */
  let bandSpeed = 0;    /* сколько точек за шаг */
  let bandFrame = 0;    /* отметка шага подмотки */
  let holdTimer = 0;    /* удержание объекта превращает клик в выделение */
  let holdId = null;
  let holdPoint = null;
  let holdTriggered = false;
  const BAND_MIN = 6;   /* меньше этого — это щелчок, а не рамка */
  const BAND_ZONE = 64; /* у самого края списка начинаем подматывать */
  const BAND_STEP = 16; /* сколько точек за один шаг подмотки */
  /* Где нажатие означает своё действие и рамку не начинаем: флажок, ссылки,
     окна и полосы с кнопками. Всё остальное место тянется — как в проводнике,
     где рамку можно тянуть и от самого значка, и от кнопок на карточке: если
     тяга выйдет за порог, кнопка не сработает (см. bandEnd), а простой щелчок
     по ней работает как раньше. */
  const BAND_SKIP = 'a, input, label, .tick, .dlg, .dock, .bar, .tools, .crumbs, .up-flag, .put-mask, .rows-head, .share-qr';
  const HOLD_SKIP = 'input, label, a, .t-act, .t-more, .t-btn, .r-act';

  function clearHold() {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = 0; }
    holdId = null;
    holdPoint = null;
  }

  function holdPick(id) {
    const item = items.find((i) => String(i.fs_id) === String(id));
    if (!item || isPicked(item)) return;
    picked = picked.concat(item.fs_id);
    pickedInfo = Object.assign({}, pickedInfo, { [String(item.fs_id)]: tileSnap(item) });
    holdTriggered = true;
  }

  /* Ближайший предок, который прокручивается: список тянется за курсором,
     когда тот уходит за верхний или нижний край видимой части. */
  function bandScrollBox() {
    let n = viewEl;
    while (n && n !== document.body) {
      const st = getComputedStyle(n);
      if (/(auto|scroll)/.test(st.overflowY) && n.scrollHeight > n.clientHeight + 1) return n;
      n = n.parentElement;
    }
    return null;
  }

  /* Точки содержимого списка. Содержимое при подмотке уезжает вместе с рамкой,
     поэтому попадания считаем в этих точках, а не в координатах окна: иначе
     отмеченное, ушедшее за край, снова снималось бы — и больше видимого не
     отобрать. */
  function bandHome() {
    const box = bandScroll || viewEl;
    const q = box.getBoundingClientRect();
    return { q: q, sx: box.scrollLeft || 0, sy: box.scrollTop || 0 };
  }
  function bandToContent(x, y) {
    const a = bandHome();
    return { x: x - a.q.left + a.sx, y: y - a.q.top + a.sy };
  }
  /* Показать рамку: из точек содержимого делаем координаты окна и подрезаем по
     видимой части списка — у края рамка упирается в него и растёт вместе с
     подмоткой. */
  function bandSync() {
    if (!bandC || !viewEl) return;
    const a = bandHome();
    const v = viewEl.getBoundingClientRect();
    const l = Math.max(a.q.left, v.left), r = Math.min(a.q.right, v.right);
    const t = Math.max(a.q.top, v.top), b = Math.min(a.q.bottom, v.bottom);
    const x0 = a.q.left + Math.min(bandC.x0, bandC.x1) - a.sx;
    const x1 = a.q.left + Math.max(bandC.x0, bandC.x1) - a.sx;
    const y0 = a.q.top + Math.min(bandC.y0, bandC.y1) - a.sy;
    const y1 = a.q.top + Math.max(bandC.y0, bandC.y1) - a.sy;
    band = {
      x0: Math.max(l, Math.min(x0, r)), y0: Math.max(t, Math.min(y0, b)),
      x1: Math.max(l, Math.min(x1, r)), y1: Math.max(t, Math.min(y1, b)),
    };
  }
  /* Что попало в рамку — то и отмечено. */
  function bandHits() {
    if (!bandC) return;
    const a = bandHome();
    const ox = a.q.left - a.sx, oy = a.q.top - a.sy;
    const l = Math.min(bandC.x0, bandC.x1) + ox;
    const t = Math.min(bandC.y0, bandC.y1) + oy;
    const r = Math.max(bandC.x0, bandC.x1) + ox;
    const b = Math.max(bandC.y0, bandC.y1) + oy;
    const nodes = viewEl.querySelectorAll('.tile, .row');
    const hit = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const q = nodes[i].getBoundingClientRect();
      if (q.right >= l && q.left <= r && q.bottom >= t && q.top <= b) {
        const id = String(nodes[i].getAttribute('data-id') || '');
        if (id) hit.push(id);
      }
    }
    /* Рамка только добавляет: уезжающее за край остаётся отмеченным, а прежние
       отметки — на месте. */
    const ids = items.filter((i) => hit.indexOf(String(i.fs_id)) !== -1).map((i) => i.fs_id);
    picked = bandBase.concat(ids.filter((x) => bandBase.indexOf(x) === -1));
    pickRemember();
  }

  function bandRoll() {
    bandFrame = 0;
    if (!bandC || !bandScroll || !bandDir) return;
    const was = bandScroll.scrollTop;
    bandScroll.scrollTop = was + bandDir * bandSpeed;
    if (bandScroll.scrollTop === was) { bandDir = 0; return; }
    /* Курсор стоит на месте, а содержимое уезжает: дальний край рамки берём
       заново в точках содержимого — рамка растёт, а вместе с ней и набор. */
    if (bandPtr) {
      const c = bandToContent(bandPtr.x, bandPtr.y);
      bandC = { x0: bandC.x0, y0: bandC.y0, x1: c.x, y1: c.y };
    }
    bandSync();
    bandHits();
    bandFrame = requestAnimationFrame(bandRoll);
  }
  function bandRollTo(y) {
    bandScroll = bandScroll || bandScrollBox();
    if (!bandScroll) return;
    const q = bandScroll.getBoundingClientRect();
    let dir = 0;
    let depth = 0;
    if (y < q.top + BAND_ZONE) { dir = -1; depth = (q.top + BAND_ZONE - y) / BAND_ZONE; }
    else if (y > q.bottom - BAND_ZONE) { dir = 1; depth = (y - (q.bottom - BAND_ZONE)) / BAND_ZONE; }
    if (!dir) { bandDir = 0; return; }
    bandDir = dir;
    bandSpeed = 2 + Math.min(1, Math.max(0, depth)) * BAND_STEP;
    if (!bandFrame) bandFrame = requestAnimationFrame(bandRoll);
  }
  function bandRollStop() {
    bandDir = 0;
    if (bandFrame) { cancelAnimationFrame(bandFrame); bandFrame = 0; }
  }

  function bandStart(e) {
    if (!viewEl || e.button !== 0 || e.pointerType === 'touch') return;
    const t = e.target;
    if (t && t.closest && t.closest(BAND_SKIP)) return;
    clearHold();
    holdTriggered = false;
    const objectNode = t && t.closest ? t.closest('.tile, .row') : null;
    if (objectNode && !(t.closest && t.closest(HOLD_SKIP))) {
      holdId = objectNode.getAttribute('data-id');
      holdPoint = { x: e.clientX, y: e.clientY };
      holdTimer = setTimeout(() => { holdTimer = 0; holdPick(holdId); }, 460);
    }
    bandMoved = false;
    bandBase = picked.slice();
    bandScroll = bandScrollBox();
    bandPtr = { x: e.clientX, y: e.clientY };
    const c = bandToContent(e.clientX, e.clientY);
    bandC = { x0: c.x, y0: c.y, x1: c.x, y1: c.y };
    bandSync();
    /* Тяга не должна заодно выделять текст на странице. */
    if (document.body && document.body.style) document.body.style.userSelect = 'none';
  }
  function bandMove(e) {
    if (!bandC) return;
    if (holdPoint && (Math.abs(e.clientX - holdPoint.x) + Math.abs(e.clientY - holdPoint.y) >= BAND_MIN)) clearHold();
    bandPtr = { x: e.clientX, y: e.clientY };
    if (!bandScroll) bandScroll = bandScrollBox();
    const c = bandToContent(e.clientX, e.clientY);
    bandC = { x0: bandC.x0, y0: bandC.y0, x1: c.x, y1: c.y };
    bandSync();
    if (Math.abs(bandC.x1 - bandC.x0) + Math.abs(bandC.y1 - bandC.y0) < BAND_MIN) return;
    bandMoved = true;
    bandHits();
    bandRollTo(e.clientY);
  }
  function bandEnd() {
    if (!bandC) return;
    clearHold();
    const moved = bandMoved;
    const held = holdTriggered;
    holdTriggered = false;
    bandRollStop();
    bandScroll = null;
    band = null;
    bandC = null;
    bandPtr = null;
    bandMoved = false;
    if (document.body && document.body.style) document.body.style.userSelect = '';
    if (moved || held) {
      /* Рамка уже отметила объекты. Гасим одиночный щелчок, который браузер
         шлёт после отпускания: иначе открылся бы файл под курсором. */
      const stop = (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        window.removeEventListener('click', stop, true);
      };
      window.addEventListener('click', stop, true);
      setTimeout(() => window.removeEventListener('click', stop, true), 500);
    }
  }
  function bandKey(e) {
    if (band && e.key === 'Escape') bandEnd();
  }

  function act(item) {
    if (trash) { notice = 'Из корзины объект не открыть: сначала верните его — и он снова появится на прежнем месте.'; return; }
    if (item.isdir) dispatch('navigate', dir + (dir.endsWith('/') ? '' : '/') + item.server_filename);
    else dispatch('open', { item, dir });
  }

  /* Закрепляем отмеченное в беседе. Файл сначала можно открыть и посмотреть
     (щелчок по названию), отметить можно сразу несколько — в том числе в
     разных папках. Перед закреплением спрашиваем, в какую беседу закрепить:
     можно в новую, а можно в уже заведённую. Папку закрепить нельзя — про это
     говорим прямо. */
  /* Список бесед для выбора: сперва своя запись о беседах, затем копия
     оглавления, и лишь если ничего нет — спрашиваем службу. Так выбор беседы
     доступен и в первый заход на страницу, когда своей записи ещё нет. */
  async function chatTargets() {
    let list = [];
    try { list = api.savedChats() || []; } catch (e) { list = []; }
    if (!list.length) { try { list = (await api.readChatList()) || []; } catch (e) { list = []; } }
    if (!list.length) {
      try {
        const p = await api.recordList('');
        list = ((p && p.list) || []).map((r) => ({ chatId: r.chatId, title: r.title, at: r.at }));
      } catch (e) { list = []; }
    }
    const seen = new Set();
    const out = [];
    list.filter((r) => r && r.chatId).sort((a, b) => (b.at || 0) - (a.at || 0)).forEach((r) => {
      const k = String(r.chatId);
      if (seen.has(k)) return;
      seen.add(k);
      out.push({ chatId: k, title: r.title || 'Беседа', at: r.at || 0 });
    });
    return out.slice(0, 40);
  }

  function attachPicked() {
    const list = pickedItems().filter((i) => !i.isdir);
    if (!list.length) {
      notice = 'К беседе закрепляют файлы, а не папки: раскройте папку и отметьте файлы внутри.';
      return;
    }
    chatDlg = { items: list, chats: [], pick: 'new', busy: true };
    chatTargets().then((rows) => {
      if (chatDlg) chatDlg = Object.assign({}, chatDlg, { chats: rows, busy: false });
    });
  }
  function closeChatDlg() { chatDlg = null; }
  /* Беседа выбрана — отдаём набор пометкой и уходим в беседу. */
  function chatGo() {
    const d = chatDlg;
    if (!d) return;
    chatDlg = null;
    chatPick.set({ on: false,
      items: d.items.map((i) => ({ fs_id: i.fs_id, server_filename: i.server_filename,
                                 size: i.size, thumbs: i.thumbs || null })),
      chatId: d.pick === 'new' ? '' : d.pick,
      fresh: d.pick === 'new' });
    goto(base + '/ai');
  }
  /* Отмена выбора для беседы: снимаем и набор, и пометки из всех папок. */
  function cancelPick() { cancelPickForChat(); picked = []; pickedInfo = {}; }

  /* Скачивание ведём своей стороной: адрес службы наружу не отдаём. Общий
     способ — тот же, что в беседе (lib/savefile.js): файл уходит в загрузки
     одним готовым файлом, с именем и расширением, без новой вкладки. */
  async function download(item) {
    notice = '';
    if (demo) { notice = 'В предпросмотре скачивание отключено — здесь только вид интерфейса.'; return; }
    try { await downloadOwn(item, { say: (m) => { notice = m; } }); }
    catch (e) { notice = (e && e.message) || 'Скачать не получилось.'; }
  }

  async function downloadPicked() {
    if (demo) { notice = 'В предпросмотре скачивание отключено — здесь только вид интерфейса.'; return; }
    const files = pickedItems().filter((i) => i && !i.isdir);
    if (!files.length) { notice = 'Скачивать можно только файлы, а не папки.'; return; }
    /* Каждый файл встаёт в общую очередь скачиваний (lib/savefile.js):
       второй начнётся сразу после первого, ни одно нажатие не теряется.
       Небольшая пауза между постановками сохраняет порядок выбора. */
    for (let n = 0; n < files.length; n += 1) {
      download(files[n]);
      if (n + 1 < files.length) await new Promise((resolve) => setTimeout(resolve, 60));
    }
    if (files.length > 1) notice = 'Поставили в очередь на скачивание: ' + files.length + ' — начнём по одному.';
    picked = [];
  }

  async function sharePicked() {
    const item = pickedItems().find((i) => i && !i.isdir);
    if (!item) { notice = 'Поделиться можно только файлом.'; return; }
    await share(item);
  }

  /* «Поделиться»: наш сервер выдаёт публичную ссылку, а открывается она уже
     без пароля сайта. На самой странице есть предпросмотр и кнопка «Скачать»,
     с которой тоже можно скопировать прямой адрес файла. */
  async function share(item) {
    notice = '';
    qrShot = null;
    if (demo) { notice = 'В предпросмотре «Поделиться» отключено — здесь только вид интерфейса.'; return; }
    if (!item || !item.fs_id) { notice = 'У этого файла нет ссылки, которой можно поделиться.'; return; }
    notice = 'Готовим ссылку…';
    try {
      const s = await api.shareLink({ doc_id: item.fs_id, filename: item.server_filename, size: item.size });
      if (!s || !s.url) { notice = 'Ссылку собрать не вышло.'; return; }
      let on = false;
      try { await navigator.clipboard.writeText(s.url); on = true; } catch (e) { on = false; }
      notice = (on ? 'Ссылка скопирована: ' : 'Ссылка: ') + s.url;
      qrShot = { url: s.url, name: String(item.server_filename || item.title || 'ссылка') };
      try { window.open(s.url, '_blank', 'noopener'); } catch (e) { /* вкладку мог заслонить запрет всплывающих окон — ссылка уже скопирована */ }
    } catch (e) {
      notice = (e && e.message) ? e.message : 'Поделиться не получилось.';
    }
  }

  /* Копируем ссылку из панели с картинкой: ссылка уже собрана, осталось
     положить её в буфер обмена на случай, если первое копирование не прошло. */
  async function copyShot() {
    if (!qrShot || !qrShot.url) return;
    try { await navigator.clipboard.writeText(qrShot.url); notice = 'Ссылка скопирована: ' + qrShot.url; }
    catch (e) { notice = 'Ссылка: ' + qrShot.url; }
  }

  function setSort(by) { if (sort === by) asc = !asc; else { sort = by; asc = false; } }

  /* Значок показываем прямо с узла раздачи: наш сервер его больше не
     перекладывает. Не отдался — один раз повторяем через наш путь; и только
     если и там пусто, ставим вместо него знак вида файла. */
  function thumbSrc(item) {
    const raw = item.thumbs && item.thumbs.url1;
    /* Значок берём по прежнему пути. Через нашу службу его взять нельзя:
       узел значков принимает только свой подписанный путь и с чужого адреса
       отвечает отказом «param error» — проверено на живом узле. Поэтому
       запасной путь остаётся только для повторной попытки. */
    return thumbVia[item.fs_id] ? api.toLocal(raw) : api.toLocalMedia(raw);
  }

  function thumbErr(item) {
    const id = item.fs_id;
    if (!thumbVia[id]) { thumbVia = { ...thumbVia, [id]: true }; return; }
    noThumb = { ...noThumb, [id]: true };
  }

  function sizeOf(item) { return item.isdir ? '' : humanSize(item.size); }

  /* ==================== загрузка файлов в облако ====================
     Три дорожки: кнопкой (выбор в окне системы), перетаскиванием в окно и
     вставкой из буфера обмена. Все три кладут файл в открытую сейчас папку. */
  let fileEl = $state(null);
  let upBusy = $state(false);
  let upName = $state('');
  let upPct = $state(0);
  /* Текущая передача и её «пульт»: пауза, продолжение, отмена. Дорожка та же,
     что и в беседе, поэтому и кнопки ведут себя одинаково. */
  let upJob = $state(null);
  let upPaused = $state(false);
  let upStage = $state('');
  let upParts = $state(null);
  let upSpeed = $state(0);               /* скорость передачи, байт/с (сглаженная) */
  let upDone = $state(0);
  let upAll = $state(0);
  let pendUp = $state(null);

  function pickFiles() {
    if (demo) { notice = 'В предпросмотре загрузка отключена — здесь только вид интерфейса.'; return; }
    if (fileEl) { fileEl.value = ''; fileEl.click(); }
  }
  function onPick(e) {
    const files = Array.prototype.slice.call((e && e.target && e.target.files) || []);
    if (e && e.target) e.target.value = '';
    if (files.length) uploadList(files);
  }

  /* Перетаскивание: считаем входы и выходы, иначе подсветка пропадает,
     стоит курсору пройти над вложенной надписью. */
  let dragDepth = 0;
  let dragging = $state(false);
  function hasFiles(e) {
    const t = e && e.dataTransfer && e.dataTransfer.types;
    return !!t && Array.prototype.indexOf.call(t, 'Files') >= 0;
  }
  function dragIn(e) { if (!hasFiles(e)) return; dragDepth += 1; dragging = true; }
  function dragOver(e) { if (!hasFiles(e)) return; if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; dragging = true; }
  function dragOut() { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) dragging = false; }
  function dragDrop(e) {
    dragDepth = 0; dragging = false;
    const d = e && e.dataTransfer;
    const files = d ? Array.prototype.slice.call(d.files || []) : [];
    if (files.length) uploadList(files);
  }

  /* Вставка из буфера: снимок экрана или скопированный файл. Обычный текст
     не трогаем — он должен попасть в то поле, где стоит курсор. */
  let viewEl = $state(null);
  function onPaste(e) {
    if (demo) return;
    if (!viewEl || viewEl.offsetParent === null) return;
    const d = e && e.clipboardData;
    if (!d) return;
    let list = Array.prototype.slice.call(d.files || []).filter((f) => f && (f.size || f.name));
    if (!list.length && d.items && d.items.length) {
      for (let i = 0; i < d.items.length; i += 1) {
        const it = d.items[i];
        if (it && it.kind === 'file') { const f = it.getAsFile(); if (f) list.push(f); }
      }
    }
    if (!list.length) return;
    if (e.preventDefault) e.preventDefault();
    uploadList(list.map((f, i) => nameFromClip(f, i)));
  }

  /* У снимка из буфера имени нет вовсе — собираем понятное своё. */
  function nameFromClip(f, i) {
    const nm = String((f && f.name) || '');
    if (nm && nm !== 'image.png' && nm !== 'blob') return f;
    const d = new Date();
    const p = (x) => String(x).padStart(2, '0');
    const ext = /png/i.test(f.type) ? 'png' : (/jpe?g/i.test(f.type) ? 'jpg' : (/gif/i.test(f.type) ? 'gif' : (/webp/i.test(f.type) ? 'webp' : 'bin')));
    const name = 'снимок ' + p(d.getDate()) + '.' + p(d.getMonth() + 1) + '_' + p(d.getHours()) + '-' + p(d.getMinutes()) + ' ' + (i + 1) + '.' + ext;
    try { return new File([f], name, { type: f.type || 'application/octet-stream' }); } catch (e) { return f; }
  }

  /* Скорость считаем по байтам, что ушли за пределы счёта отпечатков (отпечатки —
     ещё не передача). Значение сглаживаем, иначе оно скачет на каждом шаге. */
  let spdPrev = { t: 0, b: 0, v: 0 };
  function speedReset() { spdPrev = { t: 0, b: 0, v: 0 }; upSpeed = 0; }
  function speedBytes(bytes) {
    const t = performance.now();
    if (!spdPrev.t) { spdPrev = { t: t, b: bytes, v: 0 }; return; }
    const dt = (t - spdPrev.t) / 1000, db = bytes - spdPrev.b;
    if (dt < 0.35) return;
    if (db >= 0) { const v = db / dt; spdPrev.v = spdPrev.v ? (spdPrev.v * 0.65 + v * 0.35) : v; upSpeed = spdPrev.v; }
    spdPrev.t = t; spdPrev.b = bytes;
  }
  function spdText(v) {
    if (!v || v < 1024) return '';
    const kb = v / 1024;
    if (kb < 1024) return Math.round(kb) + ' КБ/с';
    const mb = kb / 1024;
    return (mb >= 10 ? Math.round(mb) : (Math.round(mb * 10) / 10)) + ' МБ/с';
  }
  function upPause() { if (upJob) { upJob.pause(); upPaused = true; } }
  function upResume() { if (upJob) { upJob.resume(); upPaused = false; } }
  function upCancel() { if (upJob) { upJob.cancel(); upPaused = false; upStage = ''; upParts = null; } }

  /* Перезагрузка страницы оборвала передачу — по записи из хранилища браузера
     её можно дослать с того же места. */
  async function resumePending() {
    const rec = pendUp;
    if (!rec || rec.size <= 0 || upBusy) return;
    notice = ''; pendUp = null; upBusy = true; upAll = 1; upDone = 0; upPct = 0; upName = rec.name; upStage = 'hash'; upPaused = false; upParts = null; speedReset();
    const job = api.resumeUploadJob(rec, (p) => { if (p > upPct) upPct = Math.round(p); speedBytes((rec.size || 0) * Math.max(0, Math.min(1, (p - 8) / 90))); });
    job.onStage((st, info) => { upStage = st; upParts = info || null; });
    upJob = job;
    try { await job.promise; upDone = 1; notice = 'Файл догружен в облако.'; }
    catch (e) {
      if (e && (e.stopped || e.cancelled)) { pendUp = null; notice = 'Загрузка отменена — файл не догружен.'; }
      else { pendUp = rec; notice = (e && e.message) || 'Продолжить загрузку не вышло.'; }
    }
    upBusy = false; upPct = 0; upName = ''; upStage = ''; upParts = null; upJob = null; upAll = 0; upDone = 0;
    await load();
  }
  /* Сколько файлов — столько и слова: «2 файла», «5 файлов». */
  function fileWord(n) { const a = Math.abs(n) % 100, b = a % 10; if (a > 10 && a < 20) return 'файлов'; if (b > 1 && b < 5) return 'файла'; if (b === 1) return 'файл'; return 'файлов'; }
  function dropPending() {
    const rec = pendUp; pendUp = null;
    if (rec && rec.id) { try { api.dropPendingUpload(rec.id); } catch (e) { /* необязательно */ } }
  }

  async function uploadList(files) {
    const list = Array.prototype.slice.call(files || []).filter((f) => f && (f.size || f.name));
    if (!list.length) return;
    if (demo) { notice = 'В предпросмотре загрузка отключена — здесь только вид интерфейса.'; return; }
    notice = '';
    upBusy = true; upAll = list.length; upDone = 0; upPct = 0; upStage = 'hash'; upPaused = false; upParts = null; speedReset();
    const failed = [];
    let stopped = false;
    /* Файлы отправляем разом, а не по одному: несколько передач идут
       одновременно. Держим не больше нескольких сразу, чтобы связь не
       захлебнулась. */
    const pct = list.map(() => 0);
    const jobs = [];
    const calc = () => { upPct = list.length ? Math.round(pct.reduce((a, b) => a + b, 0) / list.length) : 0; };
    const updBytes = () => { let s = 0; for (let q = 0; q < list.length; q++) s += (list[q].size || 0) * Math.max(0, Math.min(1, (pct[q] - 8) / 90)); return s; };
    upName = list.length > 1 ? (list.length + ' ' + fileWord(list.length)) : (list[0].name || 'файл');
    const group = {
      pause() { jobs.forEach((j) => j.pause()); },
      resume() { jobs.forEach((j) => j.resume()); },
      cancel() { jobs.forEach((j) => j.cancel()); },
      isPaused() { return jobs.some((j) => j.isPaused()); },
      isStopped() { return jobs.some((j) => j.isStopped()); },
      promise: null
    };
    upJob = group;
    const AT_ONCE = 3;
    let next = 0;
    let jobsStop = false;
    const pump = async () => {
      for (;;) {
        if (jobsStop) return;
        const k = next; next += 1; if (k >= list.length) return;
        const f = list[k];
        if (list.length === 1) upName = f.name || 'файл';
        const job = api.uploadFileJob(f, (p) => { if (p > pct[k]) pct[k] = Math.round(p); calc(); speedBytes(updBytes()); }, dir);
        job.onStage((st, info) => { upStage = st; upParts = info || null; });
        jobs.push(job);
        try { await job.promise; upDone += 1; pct[k] = 100; calc(); }
        catch (e) { if (e && (e.stopped || e.cancelled)) { stopped = true; jobsStop = true; } else failed.push((f.name || 'файл') + ': ' + ((e && e.message) || 'не принят')); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, list.length) }, () => pump()));
    upBusy = false; upPct = 0; upName = ''; upStage = ''; upParts = null; upJob = null; upPaused = false;
    await load();
    const many = list.length > 1;
    if (stopped) notice = upDone
      ? ('Загрузка отменена. Успели загрузить файлов: ' + upDone + '.')
      : 'Загрузка отменена — ничего не загружено.';
    else if (failed.length) notice = 'Не всё принялось. ' + failed.slice(0, 3).join('; ');
    else notice = many ? ('Загружено файлов: ' + upDone + '.') : ('Файл загружен в «' + title + '».');
    upAll = 0; upDone = 0;
  }

  /* Показываемый список переменился (другая папка, порядок, поиск) — просим
     отдельный поток пересчитать подписи. */
  $effect(() => { if (shown) prepStart(); });

  onMount(() => {
    /* Подписи к строкам считает отдельный поток, а значки плиток просятся у
       службы только для того, что подходит к экрану. Главный поток поэтому
       занимается только показом, и прокрутка списка идёт плавно. */
    try {
      tileWorker = new Worker(new URL('../lib/tiles.worker.js', import.meta.url), { type: 'module' });
      tileWorker.onmessage = (e) => {
        const d = e.data || {};
        if (d.seq !== prepSeq) return;
        prep = d.map || {};
      };
    } catch (e) { tileWorker = null; }
    /* Перезагрузили страницу посреди передачи — предложим продолжить её. */
    api.pendingUploads().then((list) => { if (list && list.length && !upBusy) pendUp = list[0]; }).catch(() => null);
    window.addEventListener('paste', onPaste);
    /* Тянуть рамку и отпускать кнопку мыши удобнее ловить на всём окне: курсор
       легко уходит за пределы списка. */
    window.addEventListener('pointermove', bandMove);
    window.addEventListener('pointerup', bandEnd);
    window.addEventListener('keydown', bandKey);
    return () => {
      window.removeEventListener('paste', onPaste);
      window.removeEventListener('pointermove', bandMove);
      window.removeEventListener('pointerup', bandEnd);
      window.removeEventListener('keydown', bandKey);
      bandRollStop();
    };
  });

  /* ==================== папка, имя, копия, перемещение ==================== */
  /* Одна заслонка на все дела: создание папки, переименование и импорт по
     ссылке. Названия кнопок и подсказки зависят от вида дела. */
  let dlg = $state(null);   /* { kind: 'folder' | 'rename', input: '', item: null } */
  let dlgErr = $state('');
  let dlgBusy = $state(false);

  function openFolder() {
    if (demo) { notice = 'В предпросмотре создание папки отключено.'; return; }
    dlgErr = ''; dlg = { kind: 'folder', input: 'Новая папка', item: null };
  }
  function openRename(item) {
    if (demo) { notice = 'В предпросмотре переименование отключено.'; return; }
    dlgErr = ''; dlg = { kind: 'rename', input: item.server_filename, item: item };
  }
  function closeDlg() { dlg = null; dlgErr = ''; dlgBusy = false; }

  async function dlgGo() {
    const d = dlg;
    if (!d || dlgBusy) return;
    dlgErr = '';
    if (d.kind === 'folder') {
      const name = String(d.input || '').trim();
      if (!name) { dlgErr = 'Введите название папки.'; return; }
      dlgBusy = true;
      try { await api.mkdir(dir, name); closeDlg(); await load(); notice = 'Папка «' + name + '» создана.'; }
      catch (e) { dlgErr = (e && e.message) || 'Папку создать не вышло.'; dlgBusy = false; }
    } else if (d.kind === 'rename') {
      const name = String(d.input || '').trim();
      if (!name) { dlgErr = 'Введите новое имя.'; return; }
      if (name === d.item.server_filename) { dlgErr = 'Имя совпадает с прежним.'; return; }
      dlgBusy = true;
      try {
        await api.renamePath(d.item.path, name);
        const was = d.item.server_filename;
        closeDlg(); await load(); notice = '«' + was + '» переименован в «' + name + '».';
      } catch (e) { dlgErr = (e && e.message) || 'Переименовать не вышло.'; dlgBusy = false; }
    }
  }

  /* Выбор папки назначения — для копирования и перемещения. Ходим по папкам
     так же, как по ним ходит список: показываем только папки. */
  let pk = $state(null);   /* { mode:'copy'|'move', items:[], dir:'/', list:[], busy:false, err:'' } */
  function openPick(mode, list) {
    if (demo) { notice = 'В предпросмотре копирование и перемещение отключены.'; return; }
    const its = (list || []).filter((i) => i && i.path);
    if (!its.length) return;
    pk = { mode: mode, items: its, dir: regularDir(dir), list: [], busy: true, err: '' };
    pickLoad();
  }
  async function pickLoad() {
    const p = pk;
    if (!p) return;
    p.busy = true; p.err = '';
    pk = pk;
    try {
      const sourcePaths = p.items.map((it) => regularDir(it.path || joinPath(dir, it.server_filename)));
      p.list = (await api.list(p.dir, { num: 300 })).filter((i) => {
        if (!i || !i.isdir) return false;
        const candidate = regularDir(joinPath(p.dir, i.server_filename));
        /* Нельзя выбрать саму выделенную папку или её вложенную папку:
           иначе перенос папки внутрь себя завершится ошибкой сервиса. */
        return !sourcePaths.some((src) => candidate === src || candidate.indexOf(src + '/') === 0);
      });
    }
    catch (e) { p.err = (e && e.message) || 'Папку открыть не вышло.'; p.list = []; }
    p.busy = false; pk = pk;
  }
  function pickInto(sub) {
    const p = pk;
    if (!p) return;
    p.dir = joinPath(p.dir, sub);
    pickLoad();
  }
  function pickUp() {
    const p = pk;
    if (!p) return;
    const d = regularDir(p.dir);
    if (d === '/') return;
    p.dir = d.slice(0, d.lastIndexOf('/')) || '/';
    pickLoad();
  }
  function closePick() { pk = null; }
  function transferBlocked(p) {
    if (!p || p.mode !== 'move') return false;
    const dest = regularDir(p.dir);
    return p.items.some((it) => dirOf(it.path || joinPath(dir, it.server_filename)) === dest);
  }

  /* Служебные мелочи путей: полный путь, папка объекта, папка без хвостовой
     черты и хвост имени без расширения — чтобы собрать имя копии. */
  function joinPath(d, name) {
    const a = String(d || '/').replace(/\/+$/g, '');
    return a + '/' + String(name || '').replace(/^\/+/, '');
  }
  function regularDir(d) {
    const s = String(d || '/');
    if (s.length > 1) return s.replace(/\/+$/g, '');
    return '/';
  }
  function dirOf(path) {
    const s = String(path || '');
    const i = s.lastIndexOf('/');
    const d = i > 0 ? s.slice(0, i) : '/';
    return regularDir(d);
  }
  function copyName(name, n) {
    const s = String(name || 'файл');
    const i = s.lastIndexOf('.');
    const base = (i > 0) ? s.slice(0, i) : s;
    const ext = (i > 0) ? s.slice(i) : '';
    return base + ' (копия' + (n > 1 ? ' ' + n : '') + ')' + ext;
  }

  async function runTransfer(mode) {
    const p = pk;
    if (!p || p.busy) return;
    const dest = regularDir(p.dir);
    if (mode === 'move' && transferBlocked(p)) {
      p.err = 'Эти объекты уже находятся в выбранной папке.';
      pk = pk;
      return;
    }
    const opera = mode === 'copy' ? 'copy' : 'move';
    p.busy = true; p.err = ''; pk = pk;
    const list = p.items.map((it) => {
      const src = String(it.path || joinPath(dir, it.server_filename));
      let nm = it.server_filename;
      if (opera === 'copy' && dirOf(src) === dest) nm = copyName(nm, 1);
      return { path: src, dest: dest, newname: nm };
    });
    let ok = false, lastErr = null;
    for (let attempt = 1; attempt <= 3 && !ok; attempt += 1) {
      const tryList = (attempt === 1) ? list : list.map((r) => {
        const src = r.path;
        let nm = r.newname;
        if (opera === 'copy') nm = copyName(nm, attempt);
        return { path: src, dest: r.dest, newname: nm };
      });
      try {
        if (opera === 'copy') await api.copyPaths(tryList); else await api.movePaths(tryList);
        ok = true;
      } catch (e) { lastErr = e; }
    }
    if (!ok) {
      p.err = (lastErr && lastErr.message) || 'Не получилось.';
      p.busy = false; pk = pk;
      return;
    }
    const n = list.length;
    const where = dest === '/' ? 'Мои файлы' : dest.slice(dest.lastIndexOf('/') + 1);
    closePick();
    picked = [];
    await load();
    notice = (opera === 'copy' ? 'Скопировано' : 'Перемещено') + ' в «' + where + '»: ' + n + '.';
  }

  /* Отмеченные файлы: сперва из открытой сейчас папки, затем — сохранённые
     снимки отметок из других папок. */
  function pickedItems() {
    const here = new Map(items.map((i) => [String(i.fs_id), i]));
    return picked.map((id) => here.get(String(id)) || pickedInfo[String(id)]).filter(Boolean);
  }
  function pickPicked(mode) { openPick(mode, pickedItems()); }
  function renameOne(item) { openRename(item); }

  /* ---------- дела корзины ----------
     Удалённый объект лежит в корзине десять дней: всё это время его можно
     вернуть на прежнее место. Окончательная уборка необратима, поэтому
     всегда спрашиваем подтверждение. */
  function leftText(item) {
    const d = Number(item.leftTime);
    if (!d || d < 0) return 'срок хранения на исходе';
    return 'осталось ' + d + ' ' + plural(d, 'день', 'дня', 'дней');
  }
  async function doRestore(list) {
    const its = (list || []).filter((i) => i && i.fs_id);
    if (!its.length) return;
    if (demo) { notice = 'В предпросмотре возврат из корзины отключён — здесь только вид интерфейса.'; return; }
    notice = '';
    try {
      const n = await api.recycleRestore(its.map((i) => i.fs_id));
      picked = [];
      await load();
      notice = 'Вернули на прежние места: ' + n + ' ' + plural(n, 'объект', 'объекта', 'объектов') + '.';
    } catch (e) {
      notice = (e && e.message) || 'Вернуть из корзины не вышло.';
    }
  }
  let gone = $state(null);   /* { items: [], all: false, busy: false, err: '' } — уборка навсегда */
  function openGone(list, all) {
    if (demo) { notice = 'В предпросмотре уборка корзины отключена — здесь только вид интерфейса.'; return; }
    const its = (list || []).filter((i) => i && i.fs_id);
    if (!its.length) return;
    notice = '';
    gone = { items: its, all: !!all, busy: false, err: '' };
  }
  function closeGone() { gone = null; }
  async function doGone() {
    const g = gone;
    if (!g || g.busy) return;
    g.busy = true; g.err = ''; gone = gone;
    try {
      const n = await api.recycleDrop(g.items.map((i) => i.fs_id));
      picked = [];
      gone = null;
      await load();
      notice = 'Убрано навсегда: ' + n + ' ' + plural(n, 'объект', 'объекта', 'объектов') + '.';
    } catch (e) {
      g.err = (e && e.message) || 'Убрать из корзины не вышло.';
      g.busy = false; gone = gone;
    }
  }

  /* Удаление: у одиночного объекта — со строки или плитки, у нескольких — из
     нижней панели. Сперва спрашиваем подтверждение: объекты уезжают в
     корзину, откуда их ещё можно вернуть. */
  let del = $state(null);   /* { items: [], busy: false, err: '' } */
  function openDelete(list) {
    if (demo) { notice = 'В предпросмотре удаление отключено — здесь только вид интерфейса.'; return; }
    const its = (list || []).filter((i) => i && i.path);
    if (!its.length) return;
    notice = '';
    del = { items: its, busy: false, err: '' };
  }
  function closeDel() { del = null; }
  async function doDelete() {
    const d = del;
    if (!d || d.busy) return;
    d.busy = true; d.err = ''; del = del;
    let n = 0;
    let fail = null;
    try { n = await api.deletePaths(d.items.map((i) => i.path)); }
    catch (e) { fail = e; }
    /* Что вышло на самом деле, видно только по списку: бывает, служба удаление
       приняла, а сказать об этом не смогла (или объект уже убрали раньше).
       Поэтому после попытки всегда сверяемся с облаком. */
    picked = [];
    try { await load(); } catch (e) { /* ниже смотрим на признак неудачи */ }
    const listOk = !error;   /* список пришёл — значит, сверяться можно */
    const left = listOk ? d.items.filter((i) => items.some((x) => x.path === i.path)) : [];
    if (listOk && !left.length) {
      const k = n || d.items.length;
      del = null;
      notice = 'Перемещено в корзину: ' + k + ' ' + plural(k, 'объект', 'объекта', 'объектов')
        + '. Вернуть их можно из корзины в течение 10 дней.';
      return;
    }
    d.err = !listOk
      ? 'Облако не показало список, поэтому подтвердить удаление не вышло. Обновите список и повторите.'
      : ((fail && fail.message)
        ? fail.message
        : 'Облако удаление приняло, но объекты остались на месте — подождите пару минут и повторите.');
    d.busy = false; del = del;
  }
  let tileVars = $derived('--tile-min:' + TILE[tileSize][0] + 'px;--tile-thumb:' + TILE[tileSize][1] + 'px');
  run(() => {
    if (dir || favorites || trash) load();
  });
  let shown = $derived(sortItems(items, sort, asc));
  let crumbs = $derived(chain(dir));
  let title = $derived(trash ? 'Корзина' : (favorites ? 'Избранное' : (crumbs[crumbs.length - 1].name === 'Мои файлы' ? 'Мои файлы' : crumbs[crumbs.length - 1].name)));
  let folders = $derived(items.filter((i) => i.isdir).length);
  let filesN = $derived(items.length - folders);
  /* Набор отмеченных — отдельной переменной. Вид плитки/строки пересобирается
     только когда меняется то, что видно прямо в разметке: обращение к самому
     набору из разметки видно сборщику, а вызов помощника — нет, поэтому
     подсветка без этой переменной не обновлялась до перерисовки списка. */
  let pickedSet = $derived(new Set(picked.map((x) => String(x))));
  /* Пока отметок нет, у каждого объекта видны кнопки действий. Как только
     отметка появилась, кнопки у объектов убираем: работа идёт сразу с набором,
     а для отметки на каждом объекте остаётся обычный флажок. */
  let selection = $derived(picked.length > 0);
  let shownIds = $derived(shown.map((i) => i.fs_id));
  let allPicked = $derived(shownIds.length > 0 && shownIds.every((id) => picked.some((x) => String(x) === String(id))));
</script>

<div class="files-view" class:sel={selection} bind:this={viewEl} tabindex="-1"
     onpointerdown={bandStart}
     ondragstart={preventDefault(bubble('dragstart'))}
     ondragenter={preventDefault(dragIn)}
     ondragover={preventDefault(dragOver)}
     ondragleave={preventDefault(dragOut)}
     ondrop={preventDefault(dragDrop)}>

  <input class="hidden-file" type="file" multiple bind:this={fileEl} onchange={onPick} aria-hidden="true" tabindex="-1" />

  {#if $chatPick.on}
    <div class="demo-flag">
      Выбираете файлы для беседы. Отметьте нужные флажками — можно сразу в нескольких папках: отметки при переходе между папками сохраняются. Затем нажмите «Закрепить в беседе» внизу и выберите, в какую беседу их вложить.
      Посмотреть файл можно, щёлкнув по его названию. Файлы, уже закреплённые в беседе, отмечены заранее — ненужную отметку можно снять.
      <button class="mini-btn tiny" onclick={cancelPick}>Отмена</button>
    </div>
  {/if}

  <!-- Рамка выделения: тянется за курсором поверх списка. -->
  {#if band && (Math.abs(band.x1 - band.x0) > 5 || Math.abs(band.y1 - band.y0) > 5)}
    <div class="band" style={'left:' + Math.min(band.x0, band.x1) + 'px;top:' + Math.min(band.y0, band.y1) + 'px;width:' + Math.abs(band.x1 - band.x0) + 'px;height:' + Math.abs(band.y1 - band.y0) + 'px'}></div>
  {/if}

  {#if !trash && !favorites && crumbs.length > 1}
    <nav class="crumbs">
      {#each crumbs as c, i}
        {#if i > 0}<span class="sep">›</span>{/if}
        {#if i === crumbs.length - 1}
          <span class="now">{c.name}</span>
        {:else}
          <button onclick={() => dispatch('navigate', c.path)}>{c.name}</button>
        {/if}
      {/each}
    </nav>
  {/if}

  <div class="bar">
    <h1>{title}</h1>
    <span class="chip">{folders} {plural(folders, 'папка', 'папки', 'папок')} · {filesN} {plural(filesN, 'файл', 'файла', 'файлов')}</span>
    {#if !error}
      <button class="chip hist-open" onclick={() => openHistory(dir)} title="Недавние файлы: то, что уже смотрели, с миниатюрами — можно вернуться к любому">История</button>
    {/if}
    {#if !error && !trash && !favorites}
      <button class="chip act-add" onclick={pickFiles} title="Загрузить файлы с компьютера в эту папку — можно выбрать сразу несколько">⬆ Загрузить</button>
      {#if !favorites}
        <button class="chip act-add" onclick={openFolder} title="Создать папку внутри этой папки">＋ Папка</button>
      {/if}
    {/if}
  </div>

  {#if !error}
    <div class="tools">
      <div class="tools-l">
        <div class="seg">
          <button class="icon-only" class:on={sort === 'time'} onclick={() => setSort('time')} title="Сначала новые; щёлкните ещё раз — перевернётся" aria-label="Порядок по дате">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5l3.2 2"/></svg>
            {#if sort === 'time'}<span class="dir">{asc ? '↑' : '↓'}</span>{/if}
          </button>
          <button class="icon-only" class:on={sort === 'name'} onclick={() => setSort('name')} title="По названию; щёлкните ещё раз — перевернётся" aria-label="Порядок по имени">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16M4 12h11M4 18h6"/></svg>
            {#if sort === 'name'}<span class="dir">{asc ? '↑' : '↓'}</span>{/if}
          </button>
          <button class="icon-only" class:on={sort === 'size'} onclick={() => setSort('size')} title="По размеру; щёлкните ещё раз — перевернётся" aria-label="Порядок по размеру">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5.5 20V10M12 20V4M18.5 20v-7"/></svg>
            {#if sort === 'size'}<span class="dir">{asc ? '↑' : '↓'}</span>{/if}
          </button>
        </div>
        <div class="seg">
          <button class="icon-only" class:on={view === 'tiles'} onclick={() => (view = 'tiles')} title="Карточками, с превью" aria-label="Показать плитками">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="4" y="4" width="7" height="7" rx="1.6"/><rect x="13" y="4" width="7" height="7" rx="1.6"/><rect x="4" y="13" width="7" height="7" rx="1.6"/><rect x="13" y="13" width="7" height="7" rx="1.6"/></svg>
          </button>
          <button class="icon-only" class:on={view === 'list'} onclick={() => (view = 'list')} title="Списком, в одну строку на объект" aria-label="Показать списком">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="3.5" y="4.5" width="4" height="4" rx="1.2"/><rect x="3.5" y="10" width="4" height="4" rx="1.2"/><rect x="3.5" y="15.5" width="4" height="4" rx="1.2"/><path d="M10.5 6.5h10M10.5 12h10M10.5 17.5h10"/></svg>
          </button>
        </div>
        {#if view === 'tiles'}
          <div class="seg">
          <button class="icon-only" class:on={tileSize === 's'} onclick={() => setTile('s')} title="Больше карточек в ряду — каждая мельче" aria-label="Мелкие карточки">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="4" y="4" width="5.5" height="5.5" rx="1.3"/><rect x="11.5" y="4" width="5.5" height="5.5" rx="1.3"/><rect x="4" y="11.5" width="5.5" height="5.5" rx="1.3"/><rect x="11.5" y="11.5" width="5.5" height="5.5" rx="1.3"/><rect x="19" y="11.5" width="1.5" height="5.5" rx=".6"/><rect x="19" y="4" width="1.5" height="5.5" rx=".6"/></svg>
          </button>
          <button class="icon-only" class:on={tileSize === 'm'} onclick={() => setTile('m')} title="Обычный размер карточек" aria-label="Обычные карточки">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="4" y="4" width="7.5" height="7.5" rx="1.6"/><rect x="12.5" y="4" width="7.5" height="7.5" rx="1.6"/><rect x="4" y="12.5" width="7.5" height="7.5" rx="1.6"/><rect x="12.5" y="12.5" width="7.5" height="7.5" rx="1.6"/></svg>
          </button>
          <button class="icon-only" class:on={tileSize === 'l'} onclick={() => setTile('l')} title="Меньше карточек в ряду — каждая крупнее" aria-label="Крупные карточки">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2.4"/></svg>
          </button>
          </div>
        {/if}
      </div>
      <div class="tools-r">
        {#if items.length}
          <div class="seg">
            <button class="icon-only" class:on={allPicked} onclick={toggleAll}
                    title={allPicked ? 'Снять все отметки на этой странице' : 'Отметить все объекты на этой странице'}
                    aria-label={allPicked ? 'Снять отметки' : 'Выбрать все'}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="3.5" y="3.5" width="17" height="17" rx="4.5"/><path d="M8 12.4l3 3 5.5-6.4"/></svg>
            </button>
          </div>
        {/if}
        {#if trash && items.length}
          <div class="seg">
            <button class="danger icon-only" onclick={() => openGone(items, true)}
                    title="Убрать из корзины все объекты окончательно — вернуть их после этого будет нельзя" aria-label="Очистить корзину">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M9.5 7V5h5v2M6.5 7l1 12.5h9L17.5 7M10.5 10.5v6M13.5 10.5v6"/></svg>
            </button>
          </div>
        {/if}
      </div>
    </div>
  {/if}

  {#if upBusy}
    <div class="up-flag">
      <span class="up-txt">
        {#if upStage === 'hash'}Готовим «{upName}» к отправке — считаем отпечатки
        {:else if upStage === 'finish'}Закрепляем «{upName}» в облаке…
        {:else}Отправляем в облако («{title}»): {upName}{#if upParts}{' · '}частей {upParts.done} из {upParts.total} готово{#if upParts.busy}, ещё {upParts.busy} идут{/if}{/if}{/if}
        {upAll > 1 ? (' — готово ' + upDone + ' из ' + upAll) : ''}{upSpeed ? ' · ' + spdText(upSpeed) : ''}{upPaused ? ' · пауза' : ''}
      </span>
      <span class="up-bar"><i style="width:{Math.max(2, Math.min(100, Math.round(upPct)))}%"></i></span>
      <span class="up-pct">{Math.round(upPct)}%</span>
      {#if upJob && upStage !== 'finish'}
        {#if upPaused}
          <button class="up-act" onclick={upResume} title="Дошлём только недостающие части">Продолжить</button>
        {:else}
          <button class="up-act" onclick={upPause} title="Передачу можно продолжить с того же места">Пауза</button>
        {/if}
        <button class="up-act" onclick={upCancel} title="Прервать передачу файла">Отменить</button>
      {/if}
    </div>
  {/if}

  {#if pendUp && !upBusy}
    <div class="demo-flag">Перезагрузка страницы оборвала передачу «{pendUp.name}».
      <button class="up-act" onclick={resumePending} title="Дошлём только недостающие части">Продолжить</button>
      <button class="up-act" onclick={dropPending} title="Забыть эту передачу">Не продолжать</button>
    </div>
  {/if}

  {#if error}
    <div class="err">{error}</div>
  {/if}
  {#if notice}
    <div class="demo-flag">{notice}</div>
  {/if}

  {#if qrShot}
    <div class="share-qr">
      <div class="share-qr-pic">{@html qrMark}</div>
      <div class="share-qr-text">
        <div class="share-qr-name" title={qrShot.name}>{qrShot.name}</div>
        <div class="share-qr-hint">Код ведёт на эту же ссылку. Наведите камеру телефона — откроется без пароля сайта.</div>
        <div class="share-qr-btns">
          <button class="chip" onclick={copyShot}>Копировать ссылку</button>
          <button class="chip" onclick={() => qrSave(qrShot.url, qrShot.name)}>Скачать картинку</button>
          <button class="chip" onclick={() => (qrShot = null)}>Закрыть</button>
        </div>
      </div>
    </div>
  {/if}

  {#if dragging}
    <div class="put-mask"><div class="put-box">Отпустите — сложим в «{title}»</div></div>
  {/if}

  {#if loading}
    <div class="grid" style="{tileVars}">
      {#each [1, 2, 3, 4, 5, 6, 7, 8] as s (s)}
        <div class="skeleton"></div>
      {/each}
    </div>
  {:else if items.length === 0 && !error}
    {#if trash}
      <div class="note">
        <h3>Корзина пуста</h3>
        <p>Здесь появляются удалённые объекты. Они лежат в корзине десять дней — всё это время их можно вернуть на прежнее место.</p>
      </div>
    {:else if favorites}
      <div class="note">
        <h3>В избранном пока пусто</h3>
        <p>Сюда попадают файлы, которые вы отметили звёздочкой в своём аккаунте TeraBox. Загляните позже — список читается прямо из аккаунта.</p>
      </div>
    {:else}
      <div class="note">
        <h3>Здесь пока пусто</h3>
        <p>В этой папке нет файлов. Загрузите их кнопкой «Загрузить», перетащите в окно или вставьте из буфера обмена — либо загляните в другую папку.</p>
      </div>
    {/if}
  {:else if view === 'tiles'}
    <div class="grid" style="{tileVars}">
      {#each shown as item (item.fs_id)}
        {@const pi = prep[item.fs_id] || null}
        {@const k = pi || kindOf(item)}
        <div class={'tile' + (pickedSet.has(String(item.fs_id)) ? ' on picked' : '')} data-id={item.fs_id}>
          <div class="t-top">
            <label class="tick" title={pickedSet.has(String(item.fs_id)) ? 'Отметка стоит — снять' : 'Отметить для общего действия'}>
              <input type="checkbox" checked={pickedSet.has(String(item.fs_id))} onchange={() => toggle(item)}
                     aria-label={'Отметить ' + item.server_filename} />
            </label>
            <button class="thumb" use:lazyThumb={item.fs_id} onclick={() => act(item)} title={item.server_filename}>
            {#if item.thumbs && item.thumbs.url1 && !item.isdir && !noThumb[item.fs_id] && thumbReady.has(item.fs_id)}
              <img src={thumbSrc(item)} alt={item.server_filename} loading="lazy" fetchpriority="low" decoding="async" draggable="false"
                   onerror={() => thumbErr(item)} />
            {:else}
              <div class="ico-box {k.cls}" style="width:46px;height:46px;font-size:13px;border-radius:12px">
                {item.isdir ? '📁' : (k.ext ? k.ext.slice(0, 4).toUpperCase() : 'ФАЙЛ')}
              </div>
            {/if}
            {#if !item.isdir}<span class="badge">{k.label}</span>{/if}
            </button>

            <!-- Индивидуальные действия доступны только до выделения. После
                 удержания объектом управляет единая нижняя панель — так кнопки
                 не дублируются на карточке и внизу окна. -->
            {#if !selection}
              <button class="t-more" aria-label="Действия с объектом"
                      title="Открыть, переименовать, копировать, переместить, удалить, скачать, поделиться"
                      onclick={() => (actOpen = actOpen === item.fs_id ? null : item.fs_id)}>⋯</button>
              <div class="t-act" class:on={actOpen === item.fs_id}>
                {#if trash}
                  <button class="t-btn" title="Вернуть из корзины на прежнее место" onclick={() => doRestore([item])}>↩</button>
                  <button class="t-btn danger" title="Убрать из корзины окончательно — вернуть будет нельзя" onclick={() => openGone([item], false)}>🗑</button>
                {:else}
                  <button class="t-btn" title="Открыть" onclick={() => act(item)}>↗</button>
                  <button class="t-btn" title="Переименовать" onclick={() => renameOne(item)}>✎</button>
                  <button class="t-btn" title="Скопировать в другую папку" onclick={() => openPick('copy', [item])}>⧉</button>
                  <button class="t-btn" title="Переместить в другую папку" onclick={() => openPick('move', [item])}>⇄</button>
                  <button class="t-btn danger" title="Удалить — объект уедет в корзину" onclick={() => openDelete([item])}>🗑</button>
                  {#if !item.isdir}
                    <button class="t-btn" title="Скачать" onclick={() => download(item)}>↓</button>
                    <button class="t-btn" title="Поделиться — получить ссылку, открывается без пароля сайта" onclick={() => share(item)}>⇪</button>
                  {/if}
                {/if}
              </div>
            {/if}
          </div>

          <button class="f-name" onclick={() => act(item)} title={item.server_filename}>{item.server_filename}</button>

          <div class="f-meta">
            <span>{item.isdir ? 'папка' : (pi ? pi.sizeText : sizeOf(item))}</span>
            <span>{trash ? (pi ? pi.leftText : leftText(item)) : (pi ? pi.shortDate : humanDate(item.server_ctime).slice(0, 10))}</span>
          </div>
        </div>
      {/each}
    </div>
  {:else}
    <div class="rows">
      <div class="rows-head">
        <span></span>
        <span>Имя</span>
        <span>Размер</span>
        <span class="h-date">{trash ? 'Осталось' : 'Изменён'}</span>
        <span></span>
      </div>
      {#each shown as item (item.fs_id)}
        {@const pi = prep[item.fs_id] || null}
        {@const k = pi || kindOf(item)}
        <div class={'row' + (pickedSet.has(String(item.fs_id)) ? ' on picked' : '')} data-id={item.fs_id}>
          <input type="checkbox" checked={pickedSet.has(String(item.fs_id))} onchange={() => toggle(item)} aria-label="Выбрать" />
          <button class="r-name" onclick={() => act(item)} title={item.server_filename}>
            <span class="ico-box {k.cls}">{item.isdir ? '📁' : (k.ext ? k.ext.slice(0, 3).toUpperCase() : 'Ф')}</span>
            <span>{item.server_filename}</span>
          </button>
          <span class="r-size">{item.isdir ? 'папка' : (pi ? pi.sizeText : sizeOf(item))}</span>
          <span class="r-date">{trash ? (pi ? pi.leftText : leftText(item)) : (pi ? pi.fullDate : humanDate(item.server_ctime).slice(0, 16))}</span>
          <div class="r-acts" class:off={selection}>
            {#if trash}
              <button class="r-act chip" onclick={() => doRestore([item])} title="Вернуть из корзины на прежнее место">↩</button>
              <button class="r-act chip del" onclick={() => openGone([item], false)} title="Убрать из корзины окончательно — вернуть будет нельзя">🗑</button>
            {:else}
              <button class="r-act chip" onclick={() => renameOne(item)} title="Переименовать">✎</button>
              <button class="r-act chip" onclick={() => openPick('copy', [item])} title="Скопировать в другую папку">⧉</button>
              <button class="r-act chip" onclick={() => openPick('move', [item])} title="Переместить в другую папку">⇄</button>
              <button class="r-act chip del" onclick={() => openDelete([item])} title="Удалить — объект уедет в корзину">🗑</button>
              {#if !item.isdir}
                <button class="r-act chip" onclick={() => share(item)} title="Поделиться — получить ссылку, открывается без пароля сайта">⇪</button>
                <button class="r-act chip" onclick={() => download(item)} title="Скачать">↓</button>
              {/if}
            {/if}
          </div>
        </div>
      {/each}
    </div>
  {/if}

  {#if !loading && !error && items.length}
    <div class="more-bar">
      <span class="mini">
        Показано объектов: {items.length}{#if moreBusy} · подгружаем остальные…{/if}{#if moreLeft && !moreBusy} · есть ещё{/if}
      </span>
      {#if moreLeft && !moreBusy}
        <button class="chip act-add" onclick={() => loadMore()}
                title="Показать следующие объекты этой папки">Показать ещё {LIST_NUM}</button>
      {/if}
    </div>
  {/if}

  {#if picked.length > 0}
    <div class="dock">
      <span class="count">Выбрано: {picked.length}</span>
      {#if trash}
        <button class="btn primary icon-only" title="Вернуть на место" aria-label="Вернуть на место" onclick={() => doRestore(pickedItems())}>↩</button>
        <button class="btn danger icon-only" title="Убрать навсегда" aria-label="Убрать навсегда" onclick={() => openGone(pickedItems(), false)}>🗑</button>
      {:else}
        <button class="btn primary icon-only" title="Скачать" aria-label="Скачать" onclick={downloadPicked}>↓</button>
        {#if picked.length === 1 && pickedItems()[0] && !pickedItems()[0].isdir}
          <button class="btn icon-only" title="Поделиться" aria-label="Поделиться" onclick={sharePicked}>⇪</button>
        {/if}
        <button class="btn icon-only" title="Копировать в другую папку" aria-label="Копировать в другую папку" onclick={() => pickPicked('copy')}>⧉</button>
        <button class="btn icon-only" title="Переместить в другую папку" aria-label="Переместить в другую папку" onclick={() => pickPicked('move')}>⇄</button>
        <button class="btn danger icon-only" title="Удалить" aria-label="Удалить" onclick={() => openDelete(pickedItems())}>🗑</button>
        <button class="btn icon-only" class:primary={$chatPick.on} title="Закрепить в беседе" aria-label="Закрепить в беседе" onclick={attachPicked}>📌</button>
      {/if}
      <button class="btn icon-only" title="Снять выбор" aria-label="Снять выбор" onclick={() => (picked = [])}>×</button>
    </div>
  {/if}

  {#if chatDlg}
    <div class="dlg-back" onclick={closeChatDlg}>
      <div class="dlg" onclick={stopPropagation(bubble('click'))}>
        <div class="dlg-t">Куда закрепить файлы</div>
        <div class="dlg-s">Отмечено файлов: {chatDlg.items.length}. Выберите беседу — файлы встанут в поле ввода вопросов, и их можно будет отправить.</div>
        <div class="dlg-list">
          <button class="dlg-item" class:on={chatDlg.pick === 'new'}
                  onclick={() => (chatDlg = Object.assign({}, chatDlg, { pick: 'new' }))}>
            <span class="di-t">Новая беседа</span>
            <span class="di-s">Начать новую беседу и вложить файлы в неё</span>
          </button>
          {#each chatDlg.chats as c (c.chatId)}
            <button class="dlg-item" class:on={chatDlg.pick === c.chatId}
                    onclick={() => (chatDlg = Object.assign({}, chatDlg, { pick: c.chatId }))}>
              <span class="di-t">{c.title || 'Беседа'}</span>
              <span class="di-s">от {humanDate(Math.floor((c.at || 0) / 1000))}</span>
            </button>
          {/each}
        </div>
        {#if chatDlg.busy}
          <div class="dlg-h">Собираю список бесед…</div>
        {:else if !chatDlg.chats.length}
          <div class="dlg-h">Заведённых бесед не нашлось — файлы уйдут в новую.</div>
        {/if}
        <div class="dlg-b">
          <button class="btn" onclick={closeChatDlg}>Отмена</button>
          <button class="btn primary" onclick={chatGo}>Закрепить</button>
        </div>
      </div>
    </div>
  {/if}

  {#if dlg}
    <div class="dlg-back" onclick={closeDlg}>
      <div class="dlg" onclick={stopPropagation(bubble('click'))}>
        <div class="dlg-t">
          {dlg.kind === 'folder' ? 'Новая папка' : 'Переименовать'}
        </div>
        {#if dlg.kind === 'folder'}
          <div class="dlg-s">Папка появится внутри «{title}».</div>
          <input class="dlg-in" bind:value={dlg.input} placeholder="Название папки"
                 onkeydown={(e) => (e.key === 'Enter' ? dlgGo() : null)} />
        {:else if dlg.kind === 'rename'}
          <div class="dlg-s">Новое имя для «{dlg.item.server_filename}».</div>
          <input class="dlg-in" bind:value={dlg.input} placeholder="Новое имя"
                 onkeydown={(e) => (e.key === 'Enter' ? dlgGo() : null)} />
        {/if}
        {#if dlgErr}<div class="dlg-e">{dlgErr}</div>{/if}
        <div class="dlg-b">
          <button class="btn" onclick={closeDlg} disabled={dlgBusy}>Отмена</button>
          <button class="btn primary" onclick={dlgGo} disabled={dlgBusy}>
            {dlg.kind === 'folder' ? 'Создать' : 'Готово'}
          </button>
        </div>
      </div>
    </div>
  {/if}

  {#if pk}
    <div class="dlg-back" onclick={closePick}>
      <div class="dlg wide" onclick={stopPropagation(bubble('click'))}>
        <div class="dlg-t">{pk.mode === 'copy' ? 'Скопировать в…' : 'Переместить в…'}</div>
        <div class="dlg-s">Выбрано объектов: {pk.items.length}. Куда положить?</div>
        <div class="pk-top">
          <button class="chip" onclick={pickUp} disabled={regularDir(pk.dir) === '/'}>↑ Наверх</button>
          <span class="pk-dir">{pk.dir === '/' ? 'Мои файлы' : pk.dir}</span>
        </div>
        <div class="pk-list">
          {#if pk.busy}<div class="pk-empty"><span class="pv-spin"></span>Открываем папку…</div>
          {:else if pk.err}<div class="pk-empty">{pk.err}</div>
          {:else if !pk.list.length}<div class="pk-empty">Вложенных папок нет.</div>
          {:else}
            {#each pk.list as f (f.fs_id)}
              <button class="pk-item" onclick={() => pickInto(f.server_filename)} title="Открыть папку">
                <span>📁</span><span class="pk-name">{f.server_filename}</span>
              </button>
            {/each}
          {/if}
        </div>
        {#if pk.err}<div class="dlg-e">{pk.err}</div>{/if}
        {#if !pk.busy && transferBlocked(pk)}
          <div class="dlg-h">Выбранные объекты уже находятся в этой папке — выберите другую папку.</div>
        {/if}
        <div class="dlg-b">
          <button class="btn" onclick={closePick} disabled={pk.busy}>Отмена</button>
          <button class="btn primary" onclick={() => runTransfer(pk.mode)} disabled={pk.busy || transferBlocked(pk)}>
            Положить сюда {pk.dir === '/' ? '(в «Мои файлы»)' : ''}
          </button>
        </div>
      </div>
    </div>
  {/if}

  {#if del}
    <div class="dlg-back" onclick={closeDel}>
      <div class="dlg" onclick={stopPropagation(bubble('click'))}>
        <div class="dlg-t">Удаление</div>
        <div class="dlg-s">
          {#if del.items.length === 1}
            Переместить «{del.items[0].server_filename}» в корзину?
          {:else}
            Переместить в корзину {del.items.length} {plural(del.items.length, 'объект', 'объекта', 'объектов')}?
          {/if}
        </div>
        <div class="dlg-h">Объекты будут окончательно удалены через 10 дней; всё это время их можно вернуть из корзины — раздел «Корзина» есть в левом меню.</div>
        {#if del.err}<div class="dlg-e">{del.err}</div>{/if}
        <div class="dlg-b">
          <button class="btn" onclick={closeDel} disabled={del.busy}>Отмена</button>
          <button class="btn danger" onclick={doDelete} disabled={del.busy}>
            {del.busy ? 'Удаляем…' : 'Удалить'}
          </button>
        </div>
      </div>
    </div>
  {/if}

  {#if gone}
    <div class="dlg-back" onclick={closeGone}>
      <div class="dlg" onclick={stopPropagation(bubble('click'))}>
        <div class="dlg-t">Убрать навсегда</div>
        <div class="dlg-s">
          {#if gone.all}
            Убрать из корзины все объекты ({gone.items.length})?
          {:else if gone.items.length === 1}
            Убрать «{gone.items[0].server_filename}» из корзины навсегда?
          {:else}
            Убрать из корзины навсегда {gone.items.length} {plural(gone.items.length, 'объект', 'объекта', 'объектов')}?
          {/if}
        </div>
        <div class="dlg-h">Это действие не отменить: после него восстановить объекты уже не получится.</div>
        {#if gone.err}<div class="dlg-e">{gone.err}</div>{/if}
        <div class="dlg-b">
          <button class="btn" onclick={closeGone} disabled={gone.busy}>Отмена</button>
          <button class="btn danger" onclick={doGone} disabled={gone.busy}>
            {gone.busy ? 'Убираем…' : 'Убрать навсегда'}
          </button>
        </div>
      </div>
    </div>
  {/if}
</div>
