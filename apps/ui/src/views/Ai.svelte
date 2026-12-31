<script>
  import { run as run_1, preventDefault, stopPropagation, createBubbler } from 'svelte/legacy';

  /* Панель ввода не должна прятаться за нижней полосой браузера и за экранной
     клавиатурой: высоту беседы берём из живого замера видимой части окна. */
  onMount(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    const set = () => {
      const h = Math.round((vv && vv.height) || window.innerHeight || 0);
      if (h > 120) document.documentElement.style.setProperty('--app-h', h + 'px');
    };
    set();
    if (vv) { vv.addEventListener('resize', set); vv.addEventListener('scroll', set); }
    window.addEventListener('orientationchange', set);
    return () => {
      if (vv) { vv.removeEventListener('resize', set); vv.removeEventListener('scroll', set); }
      window.removeEventListener('orientationchange', set);
    };
  });

  const bubble_1 = createBubbler();
  import { onMount, onDestroy, tick } from 'svelte';
  import * as api from '../lib/api.js';
  import { niceText, plainText, niceUserText } from '../lib/aiText.js';
  import { extOf, sizeText, toTypeOf, kindOf, dedupeGroups, mergeFiles, withoutCopies, originalsOf, splitAttachments } from '../lib/aiAttach.js';
  import { chatPick, startPickForChat, takePickForChat } from '../lib/chatpick.js';
  import { saveName, startDownload } from '../lib/savefile.js';
  import { chatNav, msgNav, titleFrom, when, wipeSnapshots } from '../lib/store.js';
  import { cnyRub, cnyRubKnown } from '../lib/rate.js';
  import { stepTick, stepTitle, stepAlt, slimSteps, ruPhrase, addAnswerEvents, deriveAnswer, eventKey, contentKey } from '../lib/aiSteps.js';
  import { esc, docKind, isCodeName, codeLang, renderCodeFile, renderMarkdown, renderDocx, DOCX_STYLE_MAP, tidy,
    docxTablePlan, docxLayoutPlan, decorateDocx, docxWarn, docHasRevisions,
    parseDocxOffThread, mountDocImages, releaseDocImages,
    quickDocText, renderPlain } from '../lib/docview.js';
  import ZipList from '../lib/ZipList.svelte';
  /* Надпись о ходе работы и кнопка «Скачать архив в браузер» — общие детали
     с показом в облаке: одна и та же разметка, одно и то же решение. */
  import Busy from '../lib/Busy.svelte';
  import ArcChip from '../lib/ArcChip.svelte';
  /* Запуск кода файла прямо в панели беседы — тем же устройством, что и в облаке. */
  import JsRun from '../lib/JsRun.svelte';
  /* История просмотра: недавние файлы с миниатюрами — та же лента, что и в облаке. */
  import PvHistory from '../lib/PvHistory.svelte';
  import { openItem } from '../lib/nav.js';
  import { histKey, histAdd, histItemOf, histImageThumb, histSnip, histTextFromHtml, histListLines, histWord } from '../lib/history.js';
  /* Своя область: у беседы свой список недавних и своё припомненное
     содержимое — история облака от неё не зависит, и наоборот. */
  import { pvUseScope } from '../lib/pvscope.js';
  /* Припомненное содержимое: та же память, что и у панели облака. */
  import { pvGet, pvPut } from '../lib/pvstore.js';
  /* Запоминание упаковок — из общей кладки, что и у панели облака. */
  import { withRememberArc, rememberedArc } from '../lib/pvremember.js';
  import { fileSnap } from '../lib/snap.js';
  /* Общая рамка боковой панели — одна на облако и беседу. */
  import PvPanel from '../lib/PvPanel.svelte';
  /* Страницы PDF — только листы, без полосы инструментов просмотрщика. */
  import PdfPages from '../lib/PdfPages.svelte';
  pvUseScope('chat');
  import { isJsName } from '../lib/jsrun.js';
  /* Виды файлов и решение о показе — общие с облаком: одни и те же правила. */
  import { isHtmlName as isPageName, isPackageName, looksLikePackage, looksArchive,
    previewMode, readArchive, entryMode, renderEntryHtml, centerBody,
    isMhtmlText, mhtmlToHtml, mhtmlNote, openArcEntry, browserPack, noReaderPack,
    singleGzName, gunzipBytes, textFromBytes, looksBinary, serverArc,
    partialListNote, partialArchiveNote, saveEntryCopy } from '../lib/preview.js';
import { looksPacked, gzToZip, tarToZip } from '../lib/repack.js';
  import { pvSavedWidth, pvSaveWidth, pvForgetWidth, pvWidthStyle, pvClampWidth } from '../lib/pvpanel.js';
  import { renderDocxBody, paginateDocxHost, clearDocxPage, showDocxPage, docxPageAt, setDocxPageRevisions } from '../lib/docxpage.js';
  import mammoth from 'mammoth/mammoth.browser.js';
  import JSZip from 'jszip';
  import { createVirtualizer } from '@tanstack/svelte-virtual';

  
  /**
   * @typedef {Object} Props
   * @property {boolean} [demo]
   * @property {string} [chat] - Номер открытой беседы в адресе страницы: по нему после перезагрузки
возвращаемся в ту же беседу, а не к общему списку.
   */

  /** @type {Props} */
  let { demo = false, chat = '' } = $props();

  /* Сколько сообщений показываем сразу при входе в беседу. Старые
     подгружаются порциями при прокрутке вверх. */
  /* Порция переписки — как в официальном клиенте: он берёт по 20 сообщений
     за один запрос, поэтому старые сообщения подходят вдвое быстрее. */
  /* Порция истории — 10 сообщений (примерно пять ваших реплик с ответами),
     как в официальной ленте: короткие порции приезжают и читаются плавно. */
  const HIST_SIZE = 10;
  /* Сколько всего сообщений держим в слепке беседы на своём устройстве.
     Раньше здесь стояло двадцать: старшие строки нигде не сохранялись, и
     каждое открытие беседы читало их у службы заново. Теперь копия держит
     куда больше строк — сколько помещается по числу и по объёму. */
  const MAX_SNAP = 800;
  const MAX_SNAP_BYTES = 3000000;
  /* Сколько строк копии показываем сразу при открытии. Одна порция беседы —
     столько же, сколько даёт и служба (HIST_SIZE): 10 строк — это 5 вопросов
     и 5 ответов. Больше строк сразу — больше памяти под картинки и тексты
     ответов, поэтому число выбирает сам читатель, а выбор помним на
     устройстве. Старшее ждёт в запасе и подаётся кнопкой «Загрузить ещё». */
  const SHOW_WAYS = [10, 20, 40, 6];
  const SHOW_KEY = 'tb.ai.showRows';
  let showRows = $state(10);
  try { const v = Number(localStorage.getItem(SHOW_KEY) || 0); if (SHOW_WAYS.indexOf(v) >= 0) showRows = v; } catch (e) { showRows = 10; }
  function toggleShowRows() {
    const i = SHOW_WAYS.indexOf(showRows);
    showRows = SHOW_WAYS[(i + 1) % SHOW_WAYS.length];
    try { localStorage.setItem(SHOW_KEY, String(showRows)); } catch (e) { /* необязательно */ }
  }
  /* Сколько копий бесед держим в памяти за сессию. Возврат в недавно
     открытую беседу рисуется из своей копии сразу, поэтому копий нужно
     несколько; но память не должна расти с каждой посещённой беседой, и
     самые давние копии мы отпускаем. */
  const SNAP_KEEP = 3;

  const GREET = 'Здравствуйте! Я ваш помощник. Напишите вопрос или задачу — отвечу по делу.\n\nЕсли нужен план, список идей или разбор текста, просто скажите, что нужно.';
  const SUGGEST = [
    'Разбери мой текст по пунктам',
    'Придумай план на неделю',
    'Объясни простыми словами',
    'Помоги написать письмо',
    'Предложи идеи для проекта'
  ];

  let dialogs = $state([]);
  let currentId = $state('');
  /* Корзина удалённых бесед: показать её в панели — дело панели, а держим
     список здесь, чтобы он обновлялся сразу же после удаления или возврата. */
  let trashList = $state([]);
  let messages = $state([]);
  /* Сверились ли мы со службой по последним сообщениям этой беседы именно
     сейчас. Пока показан только наш слепок из памяти — слово о конце ответа
     ещё не спрошено, и живой вид показывать нельзя. */
  let tailFresh = false;
  /* Держим вид у низа, пока беседа догружается после перезагрузки. */
  let stickyBottom = false;
  let bottomPin = 0;
  let bottomPinAt = 0;
  let input = $state('');
  /* Черновик сообщения у каждой беседы свой: набранное сохраняется и при
     переключении беседы, и после перезагрузки страницы, а отправка его стирает.
     Ключ — номер беседы; у ещё не заведённой беседы ключ «new». */
  const DRAFT_KEY = 'tb.drafts';
  const DRAFT_LAST = 'tb.drafts.last';
  let drafts = $state({});
  try {
    const got = JSON.parse(localStorage.getItem(DRAFT_KEY) || '{}');
    if (got && typeof got === 'object') drafts = got;
  } catch (e) { drafts = {}; }
  let draftLast = '';
  try { draftLast = localStorage.getItem(DRAFT_LAST) || ''; } catch (e) { draftLast = ''; }
  let draftTimer = 0;
  /* Ключ черновика: у заведённой беседы — её номер, у новой — свой ключ этой
     беседы. Тогда набранное в двух новых беседах не смешивается, а после
     перезагрузки подхватывается последний черновик. */
  function draftKey() {
    let k = '';
    if (chatId) k = 'c:' + chatId;
    else if (curDlg && curDlg.draftKey) k = curDlg.draftKey;
    else k = draftLast || 'new';
    draftLast = k;
    return k;
  }
  /* Запись в память страницы делаем не на каждую букву, а с небольшой
     задержкой: набор текста от неё не тормозит. */
  function draftWrite() {
    if (draftTimer) return;
    draftTimer = setTimeout(() => {
      draftTimer = 0;
      try {
        localStorage.setItem(DRAFT_KEY, JSON.stringify(drafts));
        localStorage.setItem(DRAFT_LAST, draftLast || '');
      } catch (e) { /* необязательно */ }
    }, 500);
  }
  /* Набор текста: недописанное кладём в память сразу, а запись на устройство
     делаем с небольшой задержкой (см. draftWrite) — набор от неё не тормозит.
     Так черновик остаётся и если страницу перезагрузить, не переключая беседу. */
  function draftTouch(v) {
    const k = draftKey();
    const t = String(v != null ? v : (input || ''));
    if (t.trim()) { if (drafts[k] !== t) drafts[k] = t; }
    else if (drafts[k] !== undefined) { delete drafts[k]; }
    draftWrite();
  }
  function draftKeep() {
    /* Заход на страницу: беседы ещё нет, и поле пустое — стирать нечего.
       Без этой оговорки первый же вызов затирал недописанное, и после
       перезагрузки черновик пропадал. */
    if (!input && !curDlg) return;
    const k = draftKey();
    const t = String(input || '');
    if (t.trim()) drafts = Object.assign({}, drafts, { [k]: t });
    else if (drafts[k] !== undefined) { const c = Object.assign({}, drafts); delete c[k]; drafts = c; }
    draftWrite();
  }
  function draftTake() { input = String(drafts[draftKey()] || ''); }
  /* Единственный признак «получаем события этого ответа»: горит, пока мы
     принимаем ответ — своим потоком, привязкой после перезагрузки или
     присмотром за беседой. По нему же горит кнопка «Остановить». Закрывает
     его только слово службы: она одна знает, дописан ответ или нет. Отдельные
     отметки (поток, присмотр, догон, таймер доделки) убраны — по ним и
     расходилось поведение то кнопок, то сторожей. */
  let busy = $state(false);
  let gate = $state('');
  let loadingHistory = false;
  /* Список бесед для левой панели: служба отдаёт его порцией до ста
     записей и вместе с ней сообщает, что за ней есть ещё. */
  let listCursor = $state('');
  let listHasMore = $state(false);
  let listBusy = $state(false);
  /* Служба отдаёт список бесед до сотни записей за раз и сообщает, что за
     ними есть ещё (has_more), но курсор продолжения не принимает: на все
     попытки — и по курсору, и по отсечке по времени, и запросом большего
     размера — приходит пустой список. Признак «дальше служба не отдаёт»
     ставим после такой пустой попытки, чтобы человек видел предел, а не
     молча упирался в него. */
  let listDead = $state(false);
  /* Номера бесед, уже подтверждённые службой (со всех догруженных страниц). */
  let listLive = [];
  let histPage = 1;
  let histHasMore = $state(false);
  let histBusy = $state(false);
  let histCreate = 0;
  /* Размер порции у текущего листания. Ставится при открытии беседы по
     выбранному показу и дальше не меняется, пока листаем: иначе соседние
     порции считались бы в разных единицах и стык поехал бы. */
  let histStep = HIST_SIZE;
  let histPrefetch = null;
  let histFill = Promise.resolve();
  let answersLeft = 0;   // сколько ответов сейчас читаем — остальное подождёт
  /* Ответы, которые читаются прямо сейчас. Один и тот же файл ответа
     запрашиваем один раз: порция бывает прочитана за время, пока её строки
     встают на экран, и второй заход качал бы те же мегабайты заново. */
  const reads = new Set();
  /* Файлы ответов, которые уже разобраны в этой сессии. У старого ответа файл
     весит мегабайты, и повторный разбор на каждом круге присмотра зря съедал
     и память, и главный поток. Копию ответа мы не держим: просто больше не
     перечитываем файл, а показываем то, что уже разобрали. */
  const readDone = new Set();
  function markRead(asset) {
    if (!asset) return;
    readDone.add(asset);
    if (readDone.size > 300) readDone.delete(readDone.values().next().value);
  }

  /* Замер памяти — пишется только когда в хранилище страницы стоит отметка
     dbg.on. Нужен, чтобы видеть, что именно растёт: число сообщений на экране,
     бесед, собранных копий и разобранных файлов ответов. */
  function memNote(what) {
    try {
      const m = typeof performance !== 'undefined' ? performance.memory : null;
      if (!m) return;
      dbg('память:' + what, {
        мбайт: Math.round(m.usedJSHeapSize / 1048576),
        сообщений: messages.length,
        бесед: dialogs.length,
        копий: dialogs.filter((d) => d.msgs && d.msgs.length).length,
        разборов: readDone.size
      });
    } catch (e) { /* необязательно */ }
  }
  /* Отложенный разбор старых ответов: пока идёт ответ, они не читаются. */
  let laterFill = false;
  let laterTimer = null;
  function laterRelease() {
    if (laterTimer) return;
    laterTimer = setTimeout(() => { laterTimer = null; fillMissing(); }, 5000);
  }
  /* Добираем ответы, которые не стали читать, пока шёл текущий ответ. */
  function fillMissing() {
    const need = messages.filter((m) => m.role === 'ai' && m.asset && !m.enriched && !reads.has(m.id));
    laterFill = false;
    if (need.length) prefill(need).catch(() => {});
  }

  /* Читаем ответы небольшими порциями. У каждого ответа файл весит больше
     мегабайта, и если запустить их все разом, разбор забьёт главный поток:
     окно подвисало, а браузер писал «страница не отвечает». По два за раз
     уже прочитанные появляются на экране, остальные идут следом. */
  /* Первая порция читается маленькой: она нужна, чтобы первые строки
     появились на экране сразу. Следующие порции читаются шире: файлы ответов
     берутся из копий (с устройства или из общей копии на нашем сервере),
     ждать друг друга им незачем, а разбор идёт между кадрами. */
  const WIDE_READ = 5;
  async function inBatches(items, size, fn) {
    const arr = items || [];
    if (!arr.length) return;
    const wide = Math.max(size, WIDE_READ);
    let i = 0;
    while (i < arr.length) {
      const n = i === 0 ? size : wide;
      await Promise.all(arr.slice(i, i + n).map((x) => Promise.resolve(x).then(fn).catch(() => {})));
      i += n;
    }
  }
  let logEl = $state();
  /* ---------- показ беседы окном ----------
     В дереве держим только видимые строки и небольшой запас сверху и снизу,
     а остальным место отмеряем распорками. Так память не растёт с числом
     прогруженных страниц. Разметка и стили строк остаются прежними. */
  let aboveH = $state(0);                 /* высота того, что стоит над строками (кнопка «Загрузить ещё») */
  let vOn = $state(false);                /* включён ли показ окном */
  const vz = createVirtualizer({
    count: 0,
    getScrollElement: () => logEl,
    estimateSize: () => 260,
    overscan: 6,
    scrollMargin: 0,
    /* Строку узнаём по её собственному номеру, а не по месту в списке:
       когда сверху встают старшие строки, номера мест сдвигаются, и мерки
       высот, записанные по номеру места, оказывались бы у чужих строк —
       от этого лента и уезжала. */
    getItemKey: (i) => { const m = messages[i]; return (m && m.id) || ('i' + i); }
  });
  /* Место чтения держим сами (см. holdResize): своя поправка окна на тот же
     сдвиг давала мелкое дрожание ленты. */
  try { $vz.shouldAdjustScrollPositionOnItemSizeChange = () => false; } catch (e) { /* необязательно */ }
  let vzCount = $state(-1), vzMargin = $state(-1), vzOn = $state(null), vzHead = $state(''), vzTail = $state('');
  /* Размер строки меряем по её же настоящей высоте: строки у нас меняются
     (разворачиваются «Размышления», подходят картинки). */
  function vmeasure(node, on) {
    let ro = null;
    const run = () => { if (!on) return; try { $vz.measureElement(node); } catch (e) { /* не мешаем показу */ } };
    /* Высоту строки слушаем всегда, даже без «оконного» показа: если строка
       над читателем подрастёт (дочитался ответ, подставились картинки), место
       чтения надо удержать, иначе лента уедет у него из-под глаз. */
    const watch = () => {
      if (ro) return;
      try { ro = new ResizeObserver(() => { run(); holdResize(); }); ro.observe(node); } catch (e) { ro = null; }
    };
    run(); watch();
    return {
      update(now) { on = !!now; run(); },
      destroy() { if (ro) { ro.disconnect(); ro = null; } }
    };
  }
  function virtBottom() {
    if (!vOn || !messages.length) return;
    try { $vz.scrollToIndex(messages.length - 1, { align: 'end' }); } catch (e) { /* необязательно */ }
  }
  /* Файлы, приложенные к следующему вопросу (выбираются из вашего облака), и
     окно выбора с содержимым ваших папок. */
  let attach = $state([]);
  let pickOpen = $state(false);
  let pickDir = $state('/');
  let pickItems = $state([]);
  let pickSel = $state([]);
  let pickBusy = $state(false);
  let pickErr = $state('');
  /* Приложить можно и файл со своего устройства: выбор, загрузка и
     подсказка, когда файл просто перетащили в окно беседы. */
  let attOpen = $state(false);
  let fileEl = $state(null);
  let upBusy = $state(false);
  let upName = $state('');
  let upPct = $state(0);
  /* «Пульт» текущей передачи: пауза, продолжение, отмена — и в беседе, и в
     облаке кнопки работают через него. */
  let upJob = $state(null);
  let upPaused = $state(false);
  let upStage = $state('');
  let upParts = $state(null);
  let upFiles = $state(null);            /* сколько файлов уже ушло, когда отправляем сразу несколько */
  let upSpeed = $state(0);               /* скорость передачи, байт/с (сглаженная) */
  let upErr = $state('');
  /* Файл, который агент не принимает как есть (архив tar, снимок страницы
     mhtml): держим его на виду и объясняем, что делать, вместо отправки наугад. */
  let attNote = $state(null);
  /* Незаконченная передача, которую нашла перезагрузка страницы. */
  let pendUp = $state(null);
  /* Короткая строка-подсказка внизу беседы: что происходит сейчас. */
  let sayLine = $state('');
  let sayBusy = $state(false);
  let sayTimer = 0;
  /* busy = true — показываем крутящийся значок, чтобы было видно: идёт подготовка файла. */
  function say(msg, busy) {
    sayLine = String(msg || '');
    sayBusy = !!busy;
    if (sayTimer) clearTimeout(sayTimer);
    sayTimer = setTimeout(() => { sayLine = ''; sayBusy = false; }, 9000);
  }
  /* ---------- Общий замок беседы ----------
     Второй вопрос не должен уходить в беседу, где ответ уже пишется — ни из
     этой вкладки, ни из соседней. Отметку о такой беседе держит служба, а мы
     ставим её перед отправкой, подтверждаем, пока ответ идёт, и отпускаем,
     когда он закончился. Если отметок нет (адрес недоступен), отправка
     работает как раньше. */
  let lockChat = '';
  let lockTimer = 0;

  /* Ответ ещё живёт в этой вкладке: пишется свой поток или идёт присмотр. */
  function lockAlive() {
    return !!busy || !!tailOpen() || !!freshEmptyTail();
  }

  /* Признак жизни: пока ответ идёт, отметка не должна истекать. Как только
     ответ закончился, отметка отпускается сама — иначе беседа осталась бы
     занятой навсегда. */
  function startLockBeat() {
    if (lockTimer) return;
    const beat = () => {
      lockTimer = 0;
      if (!lockChat) return;
      if (!lockAlive()) { releaseLock(); return; }
      api.chatPing(lockChat).catch(() => {});
      lockTimer = setTimeout(beat, 4000);
    };
    lockTimer = setTimeout(beat, 4000);
  }

  /* Взять беседу под себя. Отметку чужой вкладки не отбираем. */
  async function holdLock(cid) {
    if (demo || !cid || !lockAlive()) return false;
    if (lockChat !== cid) {
      const r = await api.chatPing(cid).catch(() => null);
      if (!(r && r.ok && r.mine)) return false;
      const old = lockChat;
      lockChat = cid;
      if (old && old !== cid) api.chatFree(old).catch(() => {});
    }
    startLockBeat();
    return true;
  }

  function releaseLock() {
    if (lockTimer) { clearTimeout(lockTimer); lockTimer = 0; }
    const cid = lockChat;
    lockChat = '';
    if (cid) api.chatFree(cid).catch(() => {});
  }

  /* Перед отправкой вопроса: не идёт ли в этой беседе другой ответ. */
  async function lockBeforeSend() {
    if (demo || !chatId) return true;
    if (lockChat === chatId) return true;
    /* Две независимые проверки — отметка между вкладками и слово самой
       службы — идут разом: по очереди они и давали паузу перед отправкой. */
    const [st, svc] = await Promise.all([
      api.chatState(chatId).catch(() => null),
      api.agentAnswerState(chatId).catch(() => null)
    ]);
    /* Слово самой службы: ответ в этой беседе пишется прямо сейчас. */
    if (svc && svc.ok && svc.running) {
      say('В этой беседе уже идёт ответ — дождитесь его окончания');
      return false;
    }
    if (!(st && st.ok)) return true;
    if (st.busy && !st.mine) {
      /* Отметка осталась от брошенной попытки: забираем, только если молчит. */
      const take = await api.chatSteal(chatId).catch(() => null);
      if (!(take && take.ok && take.mine)) {
        say('В этой беседе уже идёт ответ — дождитесь его окончания');
        return false;
      }
      say('Прежний ответ в этой беседе оборвался — продолжаю с нового вопроса');
    }
    const cl = await api.chatClaim(chatId).catch(() => null);
    if (cl && cl.ok && cl.busy && !cl.mine) {
      say('В этой беседе уже идёт ответ — дождитесь его окончания');
      return false;
    }
    lockChat = chatId;
    startLockBeat();
    return true;
  }

  let upVerify = $state(false);
  let dragging = $state(false);
  let dragDepth = 0;
  let demoTimer = null;
  let pendingChat = $state('');
  let adopting = {};          /* ожидание по номерам, которые прямо сейчас заводим */
  /* Беседы, показанные из своей копии оглавления. Если служба их не
     подтвердит — уходят из панели: копия лишь ускоряет показ. */
  let fromCopyChats = [];
  let hashLock = false;
  /* Пока текущий вопрос не принят, следующую отправку не начинаем: второй
     Enter (или второе нажатие кнопки) уходил вторым вопросом. */
  let sendLock = false;
  let lastChat = $state(null);


  let stream = null;
  let chatId = $state('');
  let queryId = '';
  let messageId = '';
  let gotText = false;
  /* Вопрос, который сейчас в работе: нужен, чтобы после перезагрузки
     страницы поднять тот же ответ и продолжить его показывать. */
  let inflightText = '';
  /* Приложенные к вопросу файлы и черновик незаконченного ответа: нужны,
     чтобы после перезагрузки показать продолжение, а не пустые точки. */
  let inflightAtts = [];
  let liveDraftText = '';
  let liveDraftSteps = null;
  let draftFlush = 0;
  let resumeRebuild = false;
  /* Возврат к своему ответу: служба проигрывает накопленное С НАЧАЛА.
     resumeBehind — показ пока стоит на месте (человек уже читает этот ответ),
     resumeLen — сколько знаков проиграл поток с самого начала. Как только
     поток доходит до показанного места, дальше показываем только новое. */
  let resumeBehind = false;
  let resumeLen = 0;
  /* Номера ответа, по которым привязка к потоку уже не удалась: второй раз
     к тому же ответу не ломимся — доводим присмотром за беседой. */
  let failedResume = '';
  /* Вопрос заново не отправляем и к тому же ответу второй раз не привязываемся:
     это и давало дубликат вопроса и второй ответ. Догон идёт одним путём —
     поток, а когда он отвалился, чтение файла ответа. */
  /* Что именно сказала служба при сбое: показываем её же слова. */
  let lastFailText = '';
  let restoreDone = '';
  /* Сколько раз подряд список сообщений оказался пустым: ждём его, чтобы
     следить именно за той репликой ответа, которую видно. */
  let emptyWait = 0;
  let restoreTimer = 0;
  /* Когда привязываемся к прежнему ответу после перезагрузки: следим, не
     замолчало ли соединение — тогда отпускаем его и добираем ответ из
     беседы, а не ждём вечно. */
  let lastChunkAt = 0;
  /* Когда от потока последний раз пришёл хоть какой-то байт. Служба шлёт
     служебные пометки и без нового текста — по ним видно, что связь жива,
     хотя лента шагов сейчас не растёт. */
  let lastByteAt = 0;
  let resumeQuiet = 0;
  /* Пока ответ пишется, поток время от времени замолкает: отдал накопленное
     и молчит, не закрывая обмен (обычно это долгое раздумье). В такую тишину
     показ подтягиваем из самой беседы — иначе текст ответа и лента шагов
     замирают на том, что успело прийти, хотя служба всё это время работает. */
  let quietPull = 0;
  const STREAM_QUIET_MS = 5000;
  const QUIET_PULL_MS = 4000;
  /* Поток к службе служба закрывает после каждой порчи связи, а новый поток
     снова отдаёт ход рассуждений. Прежде первый обрыв принимался за
     окончательный — и лента размышлений замирала до самого конца ответа, хотя
     служба работала и кнопка «Остановить» горела. Отсюда две отметки: сколько
     поток может молчать, прежде чем сочтём связь мёртвой, и как часто вообще
     позволено переподключаться (чтобы не было бури из соединений). */
  /* Сколько терпеть без новых шагов ответа, прежде чем перечитать хвост
     заново. Служба отдаёт накопленное при каждом подключении, а сама по
     ходу шлёт далеко не всё: без этой докачки лента догоняла бы вершину
     раз в полминуты, а то и реже. */
  const STREAM_REFRESH_MS = 12000;
  const STREAM_ATTACH_MS = 8000;
  /* Свежий ход размышлений после закрытия связи служба отдаёт только при
     новом подключении (там весь ответ с начала). Ходить за ним часто — дорого,
     редко — лента отстаёт. Поэтому шаг выбирается сам: если за прошлое
     подключение вершина ответа продвинулась, следующее берём скоро; если нет —
     ждём дольше. Так лента не отстаёт, когда ответ пишется, и не гоняет его
     зря, когда он стоит. */
  const STREAM_QUICK_MS = 8000;
  const STREAM_SLOW_MS = 30000;
  let streamSilentTarget = STREAM_SLOW_MS;
  let streamOpenedAt = 0;
  let tipAtRenew = -1;
  let lastStreamAttachAt = 0;
  let streamAttachTries = 0;
  /* Присмотр за ответом, который остался недописанным после перезагрузки:
     один путь догона — пока живой поток ведёт ответ, слушаем поток; поток
     отвалился — читаем файл ответа до слова службы «ответ закончен». */
  let finishTimer = $state(0);
  /* Пока оборванный перезагрузкой ответ не выложен, показываем его как живой:
     «печатает ответ…», «Обдумываю…» с идущими секундами и «Остановить».
     Отдельной отметки «догоняю» больше нет — этим ответом занят общий признак
     «получаем события»; здесь остаётся только номер такой реплики. */
  let recoverMid = '';
  let recoverAt = 0;
  let recoverTick = 0;
  /* Ответ остаётся на месте при росте текста, только пока читатель внизу.
     Стоит отмотать вверх — и лента больше не дёргается к низу. */
  let stickBottom = true;
  /* Сколько времени считаем ответ «свежим»: если страницу перезагрузили
     недавно, ответ ещё идёт и к нему можно вернуться. */
  const RESTORE_WINDOW = 15 * 60 * 1000;
  /* Сколько ждём молчания потока, прежде чем считать его оборванным. Служба
     подолгу думает молча — за это время поток рвать нельзя: рвётся он только
     тогда, когда ответа на самом деле уже нет. */
  const QUIET_MS = 60000;

  let n = 0;
  const uid = () => 'm' + Date.now() + '-' + (++n);

  /* Время отправки ставим сразу: у своих сообщений служба отдаст его позже,
     а до того счётчик у ответа уже должен идти. */
  const aiMsg = (text, status) => ({ id: uid(), role: 'ai', text: text || '', status: status || 'done', created: Date.now() });
  const userMsg = (text, atts) => ({ id: uid(), role: 'user', text: text, status: 'done', src: 'typed', created: Date.now(), attachments: (atts && atts.length) ? atts : [] });

  let openAt = 0;

  onMount(() => {
    api.mark('вход на страницу', performance.now());
    window.addEventListener('resize', fitDocxPages);
    /* Набор, отмеченный в разделе «Мои файлы», мог быть собран, пока беседа
       была закрыта; а если она открыта — забираем его сразу по пометке. */
    takePickedForChat();
    chatPick.subscribe((p) => { if (p && p.items && p.items.length) void takePickedForChat(); });
    if (demo) {
      dialogs = [{ id: 'demo', chatId: 'demo-chat', title: 'Пример беседы', at: Date.now(), msgs: [{ role: 'ai', text: GREET, status: 'done' }] }];
      openDialog('demo');
      return;
    }
    /* Убираем всё, что копили прежние сборки у вас на устройстве: переписку
       браузер больше не держит — список бесед и ответы берём у службы. */
    wipeSnapshots();
    /* Разовая уборка: стираем копии бесед, что копили прежние сборки. Строки
       беседы устройство больше не держит — ни в памяти, ни в хранилище. */
    api.wipeChatCopies();
    dialogs = [];
    refreshTrash();
    /* Если в адресе есть беседа — откроем именно её, когда список
       подгрузится. Иначе — ту, в которой были в прошлый раз. */
    if (chat) pendingChat = String(chat);
    /* Номер беседы берём и прямо из адреса: так её открывает сам агент. Если
       в списке службы записи уже нет, а переписка по номеру цела — заведём
       беседу сами, и она встанет в панель как обычная. */
    if (!pendingChat) pendingChat = addrChat();
    const back = pendingChat ? null : pickStart();
    if (back) openDialog(back.id);
    else if (!pendingChat) startChat(true);
    refreshHistory();
    if (pendingChat) tryOpenPending();
    /* Адресом владеет сам клиент: на старте он выставляет его заново, поэтому
       номер беседы читаем ещё и на каждое изменение адреса. */
    window.addEventListener('hashchange', onHashChat);
    /* Перезагрузили страницу посреди передачи — предложим продолжить её. */
    api.pendingUploads().then((list) => { if (list && list.length && !upBusy) pendUp = list[0]; }).catch(() => null);
  });

  /* Какую беседу открыть при возврате на страницу: ту, которую читали
     последней, иначе — самую свежую из уже начатых. Пустую заготовку
     не показываем — иначе кажется, что открылся новый диалог. */
  /* Открываем беседу по её номеру из адреса; если списка ещё нет,
     отложим и попробуем после его загрузки. */
  function byChat(cid) {
    const want = String(cid || '');
    if (!want) return null;
    return dialogs.filter((d) => d.chatId && String(d.chatId) === want)[0] || null;
  }

  /* Номер беседы из адреса — читаем в любой момент, а не только на входе. */
  function addrChat() {
    try {
      const h = String(location.hash || '');
      return h.indexOf('#/ai/') === 0 ? (decodeURIComponent(h.slice(5)) || '') : '';
    } catch (e) { return ''; }
  }

  /* Адрес сменился на номер беседы, которой в панели ещё нет, — заводим её. */
  function onHashChat() {
    const cid = addrChat();
    if (!cid || byChat(cid)) return;
    pendingChat = cid;
    tryOpenPending();
  }

  function tryOpenPending() {
    if (!pendingChat) return;
    const cid = String(pendingChat);
    const d = byChat(cid);
    pendingChat = '';
    if (d) { openDialog(d.id); return; }
    /* Записи в списке службы нет, а переписка по номеру, возможно, цела:
       заводим беседу сами — она встанет в панель как обычная. Если номер
       остался от другого аккаунта (аккаунт переключили) или беседы по нему
       и правда больше нет — не оставляем человека без беседы: открываем
       новый чат. Номер при этом из адреса уходит — его ставит сам чат. */
    adoptById(cid, true).then((ok) => {
      const dd = byChat(cid);
      if (ok && dd) {
        /* Беседа уже открыта — второй раз её не перезагружаем. */
        if (currentId !== dd.id) openDialog(dd.id);
        return;
      }
      if (!currentId || !messages.length) startChat();
    });
  }

  /* Беседа, пропавшая из списка службы, но живая по номеру: держим её у
     себя и показываем наравне с прочими. Пустой номер (ни названия, ни
     строк) в список не тащим. */
  /* Заведение одной и той же беседы могут попросить сразу двое (вход
     на страницу и адрес в пути): второй ждёт тот же ответ, а не получает
     «нет» — иначе он решал бы, что беседу не завести, и открывал новый
     диалог. Так после перезагрузки перед нужной беседой и мелькал пустой чат. */
  async function adoptById(cid, quiet) {
    if (!cid || demo) return false;
    if (byChat(cid)) return true;
    if (adopting[cid]) return adopting[cid];
    adopting[cid] = (async () => {
      let info = { name: '', rows: 0, reachable: false, ok: false };
      try { info = await api.savedChatInfo(cid); } catch (e) { info = { name: '', rows: 0, reachable: false, ok: false }; }
      if (!info.ok) { if (!quiet) say('Беседу по этому номеру служба не отдаёт'); return false; }
      let d = byChat(cid);
      if (!d) {
        d = { id: 'k' + cid, chatId: cid, title: info.name || 'Беседа', at: Date.now(),
              remote: true, saved: true, restored: api.wasRestored(cid), loaded: false, msgs: [] };
        dialogs = [d].concat(dialogs);
        dialogs = dialogs.slice();
      }
      api.saveChatRecord(cid, info.name || d.title, d.at || Date.now());
      saveChatListCopy();
      return true;
    })();
    try { return await adopting[cid]; } finally { delete adopting[cid]; }
  }

  /* Беседы, которые держим у себя всегда: их запись из списка службы пропала,
     а переписка по номеру цела. Заводим их при каждом входе, если служба по
     этому номеру отвечает, — тогда они в панели наравне с прочими и не
     пропадают при обновлении страницы. */
  /* Бесед «постоянного хранения» по номеру быть не должно: номер принадлежит
     одному аккаунту, и в другом он показывался бы как чужая беседа (так и
     вышло с «Ревизией кода»). Заводим только то, что служба отдаёт в текущем
     аккаунте. */
  const HELD_CHATS = [];

  async function seedLostChats() {
    const have = new Set(api.savedChats().map((r) => r.chatId));
    for (const cid of HELD_CHATS) {
      if (byChat(cid) || have.has(cid)) continue;
      await adoptById(cid, true);
    }
  }

  /* Обновляем корзину — она приходит с нашей машины вместе с общей записью. */
  function refreshTrash() { trashList = api.trashChats(); }

  /* Восстановленные беседы служба отдаёт медленнее прочих: их последнюю
     порцию начинаем читать заранее, пока человек ещё смотрит на панель, —
     тогда открытие идёт из готового. Заготовка живёт недолго: если беседу
     успели дописать, свежее чтение её заменит. */
  const tailPre = new Map();
  function prefetchTail(chatId) {
    const k = String(chatId || '');
    if (!k || demo) return;
    const had = tailPre.get(k);
    if (had && (Date.now() - had.at) < 60000) return;
    const size = portionSize();
    const at = Date.now();
    tailPre.set(k, { at: at, size: size, promise: readPage(k, 1, size, at).catch(() => null) });
  }

  /* Вернуть беседу из корзины: она снова в списке и помечена как восстановленная. */
  function restoreFromTrash(chatId, title) {
    const cid = String(chatId || '');
    if (!cid) return;
    api.restoreChat(cid, title);
    if (!byChat(cid)) {
      const d = { id: 'k' + cid, chatId: cid, title: title || 'Беседа', at: Date.now(),
                  remote: true, saved: true, restored: true, loaded: false, msgs: [] };
      dialogs = [d].concat(dialogs);
      dialogs = dialogs.slice();
    }
    saveChatListCopy();
    refreshTrash();
    prefetchTail(cid);
  }

  /* Очистить корзину целиком по просьбе человека. */
  function emptyTrash() { api.clearTrash(); refreshTrash(); }

  /* Держим адрес страницы в соответствии с открытой беседой. */
  function setHash(cid) {
    const want = cid ? '#/ai/' + encodeURIComponent(cid) : '#/ai';
    if (location.hash !== want) {
      hashLock = true;
      location.hash = want;
    }
  }

  function pickStart() {
    /* Своего списка бесед браузер не помнит: при входе открываем беседу из
       адреса, а иначе — новую; прошлые подтянутся списком от службы. */
    return null;
  }

  onDestroy(() => {
    window.removeEventListener('resize', fitDocxPages);
    closeStream();
    clearTimeout(recheckTimer);
    if (finishTimer) { clearTimeout(finishTimer); finishTimer = 0; }
    endRecover();
    disarmRestoreGuard();
    recheckTimer = 0;
    if (bottomPin) { clearInterval(bottomPin); bottomPin = 0; }
    if (demoTimer) clearInterval(demoTimer);
  });

  /* ---------- список бесед ---------- */

  /* Сообщение целиком — текст, вложения и готовые файлы ответа: из такой
     записи беседа, начатая здесь, показывается сразу при возврате к ней. */
  function copyMsg(m) {
    return {
      role: m.role,
      text: m.text,
      status: m.status === 'loading' ? 'stopped' : m.status,
      asset: m.asset || '',
      messageId: m.messageId || '',
      queryId: m.queryId || '',
      created: Number(m.created || 0),
      answerTime: Number(m.answerTime || 0),
      endedAt: Number(m.endedAt || 0),
      docModify: !!m.docModify,
      meituModify: !!m.meituModify,
      attachments: m.attachments || [],
      blocks: m.blocks || [],
      /* Ленту шагов тоже сохраняем: иначе после возврата в беседу она пропадёт. */
      steps: slimSteps(m.steps),
      /* Отметки службы об окончании/отмене ответа — вместе с ним: иначе
         из памяти браузера ответ вернулся бы как незаконченный. */
      canceled: !!m.canceled,
      over: !!m.over
    };
  }
  /* Ответ считается законченным, только когда об этом сказала служба (или его
     отменили). Пока она молчит, сообщение в свою копию не кладём вовсе: после
     обновления страницы его надо показать заново — с начала и вместе с шагами
     размышления, — а не как готовый ответ. */
  function finishedMsg(m) {
    if (!m) return false;
    if (m.role !== 'ai') return true;
    return !!(m.canceled || m.over || Number(m.answerTime || 0) > 0
      || m.status === 'done' || m.status === 'gone');
  }

  /* Обрезаем список строк до предела по числу и по объёму. Объём считаем по
     строкам сразу, одним проходом: прежде каждая примерка пересобирала весь
     оставшийся список целиком, и на длинной беседе это занимало время. */
  function trimRows(rows, maxRows, maxBytes) {
    let arr = rows || [];
    if (arr.length > maxRows) arr = arr.slice(-maxRows);
    if (!arr.length) return arr;
    let total = 0;
    let cut = arr.length - 1;
    for (let i = arr.length - 1; i >= 0; i--) {
      let one = 0;
      try { one = JSON.stringify(arr[i]).length + 1; } catch (e) { one = 0; }
      if (total + one > maxBytes && i < arr.length - 1) break;
      total += one;
      cut = i;
    }
    return cut > 0 ? arr.slice(cut) : arr;
  }

  function storeMsgs(d, list) {
    /* Копии беседы ни в памяти, ни на устройстве больше нет: строки браузер
       не держит. Здесь только отметка времени последней отрисовки — по ней
       видно, какие беседы открывали недавно; сама беседа и её ответы читаются
       у службы, а содержимое ответов подтягивается из кэша. */
    if (!d) return;
    d.snapAt = Date.now();
  }


  /* Оставляем копии только у нескольких последних бесед: остальные отпускаем
     по времени последнего показа. Так возврат в недавнюю беседу остаётся
     мгновенным, а память не растёт с каждой посещённой беседой. */
  function keepSnaps(keep) {
    const held = dialogs.filter((x) => x && x.msgs && x.msgs.length);
    if (held.length <= SNAP_KEEP) return;
    held.filter((x) => x !== keep)
      .sort((a, b) => (a.snapAt || 0) - (b.snapAt || 0))
      .slice(0, held.length - SNAP_KEEP)
      .forEach((x) => { x.msgs = []; x.snapAt = 0; });
  }

  function syncCurrent() {
    const d = dialogs.filter((x) => x.id === currentId)[0];
    if (!d) return;
    /* Держим только то, что открыто в этой сессии: возврат к беседе, начатой
       здесь, покажет её сразу. На устройстве лежит лишь последняя порция
       беседы — чтобы показ не ждал сети после обновления страницы. */
    storeMsgs(d, messages);
    if (d.title === 'Новый диалог') {
      const u = messages.filter((m) => m.role === 'user')[0];
      if (u) d.title = titleFrom(u.text);
    }
    dialogs = dialogs.slice();
  }

  /* прошлые беседы из аккаунта подмешиваем к списку */
  async function refreshHistory() {
    if (demo || loadingHistory) return;
    if (!pendingChat) pendingChat = addrChat();
    loadingHistory = true;
    try {
      /* Запись о беседах — убранные, возвращённые, корзина — живёт у нас на
         машине. Спрашиваем её в самом начале: тогда чужое изменение (удалили
         беседу в другом браузере) видно и здесь. */
      try { await api.storePull(); refreshTrash(); } catch (e) { /* машина недоступна */ }
      /* Сперва — своя копия списка бесед: панель наполняется сразу, как
         только открылась страница, и вход перестаёт ждать службу. В копии
         только оглавление — номер, название, время, без переписки. Слово
         копии — не последнее: следом список спрашивается у службы, и чего
         в её списке нет, то из панели уходит. */
      if (!dialogs.filter((d) => d.remote).length) {
        const copy = await api.readChatList();
        const keptIds = new Set(api.savedChats().map((r) => r.chatId));
        if (copy.length) {
          const seeded = [];
          copy.forEach((r) => {
            if (keptIds.has(r.chatId)) return;
            if (dialogs.filter((d) => d.chatId && d.chatId === r.chatId).length) return;
            seeded.push({
              id: 's' + r.chatId, chatId: r.chatId, title: r.title || 'Беседа', at: r.at,
              remote: true, loaded: false, msgs: [], fromCopy: true
            });
          });
          if (seeded.length) {
            fromCopyChats = seeded.map((s) => s.chatId);
            dialogs = dialogs.concat(seeded);
            dialogs = dialogs.slice();
            /* Оглавление уже есть — открываем беседу из адреса, не
               дожидаясь ответа службы. */
            tryOpenPending();
          }
        }
      }
      const page = await api.recordList('');
      /* Служба иногда ещё называет удалённую беседу — не показываем её. */
      const records = api.withoutDeletedChats((page && page.list) || []);
      gate = '';
      listCursor = (page && page.nextCursor) || '';
      listHasMore = !!(page && page.hasMore);
      listDead = false;
      /* Список читаем заново с самого начала: подтверждения по беседам
         собираем только по показанным страницам. */
      listLive = [];
      const live = [];
      records.forEach((r) => {
        live.push(r.chatId);
        listLive.push(r.chatId);
        const same = dialogs.filter((d) => d.chatId && d.chatId === r.chatId)[0];
        if (same) {
          if (!same.msgs || !same.msgs.length) same.title = r.title || same.title;
          same.at = same.at || r.at;
          /* Беседа есть в аккаунте — значит она «из аккаунта», даже если эта
             пометка не дожила до нас от прошлого раза. От неё зависит, откуда
             берутся старые сообщения, поэтому восстанавливаем её здесь. */
          same.remote = true;
          delete same.fromCopy;
          return;
        }
        dialogs = dialogs.concat([{
          id: 's' + r.chatId, chatId: r.chatId, title: r.title, at: r.at, remote: true,
          restored: api.wasRestored(r.chatId), loaded: false, msgs: []
        }]);
      });
      /* Из копии остаётся то, что подтвердила служба, — и то, что ещё живо по
         номеру: такие беседы переносим в свой список и держим сами, чтобы они
         не пропадали при обновлении страницы. */
      if (fromCopyChats.length) {
        const alive = new Set(live);
        const cut = dialogs.filter((d) => d.fromCopy && !alive.has(d.chatId) && d.chatId);
        dialogs = dialogs.filter((d) => !d.fromCopy || alive.has(d.chatId));
        fromCopyChats = [];
        if (cut.length) {
          const seen = await Promise.all(cut.slice(0, 6).map(async (d) => {
            let info = { name: '', rows: 0, reachable: false, ok: false };
            try { info = await api.savedChatInfo(d.chatId); } catch (e) { info = { name: '', rows: 0, reachable: false, ok: false }; }
            /* Запись была у человека в панели: если служба по номеру отвечает,
               беседу оставляем — терять её нельзя. */
            return { d: d, name: info.name || '', ok: !!info.ok };
          }));
          seen.forEach((r) => {
            if (!r.ok) return;
            r.d.fromCopy = false; r.d.saved = true; r.d.remote = true;
            if (r.name) r.d.title = r.name;
            if (!byChat(r.d.chatId)) dialogs = dialogs.concat([r.d]);
            api.saveChatRecord(r.d.chatId, r.name || r.d.title, r.d.at || Date.now());
          });
          dialogs = dialogs.slice();
        }
      }
      /* Беседы, которых служба больше не называет: держим те, чья переписка
         по номеру цела. Те, что служба по этому номеру не отдаёт вовсе
         (например, номер из другого аккаунта), из своего списка убираем —
         чтобы в панели не стояла пустая беседа. */
      /* Беседу из адреса открываем, не дожидаясь сверки остальных записей:
         иначе вход в восстановленную беседу ждал, пока служба ответит по всем
         сразу. */
      tryOpenPending();
      const kept = api.savedChats().filter((r) => r.chatId && !byChat(r.chatId));
      /* Спрашиваем службу обо всех таких беседах разом: по одной они
         выстраивались в долгую очередь, и панель наполнялась рывками. */
      const keptSeen = await Promise.all(kept.map(async (r) => {
        let info = { name: '', rows: 0, reachable: false, ok: false };
        try { info = await api.savedChatInfo(r.chatId); } catch (e) { info = { name: '', rows: 0, reachable: false, ok: false }; }
        /* Беседу показываем только тогда, когда служба отвечает по ней именно
           в этом аккаунте: иначе в панели оказалась бы беседа, записанная за
           другим аккаунтом. Не ответила — запись остаётся до следующего раза. */
        return { r: r, info: info };
      }));
      keptSeen.forEach((x) => {
        if (!x.info.ok || byChat(x.r.chatId)) return;
        dialogs = dialogs.concat([{ id: 'k' + x.r.chatId, chatId: x.r.chatId,
          title: x.info.name || x.r.title || 'Беседа', at: x.r.at || 0, remote: true, saved: true,
          restored: api.wasRestored(x.r.chatId), loaded: false, msgs: [] }]);
      });
      dialogs = dialogs.slice();
      /* Заводим беседы, которые держим у себя всегда, если их ещё нет. */
      await seedLostChats();
      dialogs = dialogs.slice();
      /* Обновляем свою копию оглавления — на следующий вход панель
         наполнится из неё. Пишем весь известный список, а не только первую
         страницу: иначе догруженные беседы пропадали бы после перезагрузки. */
      saveChatListCopy();
      dialogs = dialogs.slice();
      /* Восстановленные беседы читаются у службы дольше прочих — начинаем
         читать их заранее, пока человек смотрит на панель. Немного погодя,
         чтобы не спорить за сеть с самим списком. */
      const preList = dialogs.filter((d) => d.restored && d.chatId).slice(0, 3);
      if (preList.length) setTimeout(() => preList.forEach((d) => prefetchTail(d.chatId)), 400);
    } catch (e) {
      if (!demo) gate = (e && e.message) ? e.message : 'Не получилось загрузить прошлые беседы';
    } finally {
      loadingHistory = false;
      /* Список пришёл — теперь можно открыть беседу из адреса. */
      tryOpenPending();
    }
  }

  /* Догрузка следующей страницы списка бесед. Служба отдаёт список
     страницами по 20 записей; вместе с каждой страницей приходит метка
     следующей. Просим её, когда человек дошёл до низа панели или нажал
     «Показать ещё беседы». */
  async function loadMoreChats() {
    if (demo || listBusy || !listCursor) return;
    listBusy = true;
    try {
      const page = await api.recordList(listCursor);
      /* Служба иногда ещё называет удалённую беседу — не показываем её. */
      const records = api.withoutDeletedChats((page && page.list) || []);
      listCursor = (page && page.nextCursor) || '';
      listHasMore = !!(page && page.hasMore);
      const fresh = [];
      records.forEach((r) => {
        listLive.push(r.chatId);
        const same = dialogs.filter((d) => d.chatId && d.chatId === r.chatId)[0];
        if (same) {
          if (!same.msgs || !same.msgs.length) same.title = r.title || same.title;
          same.at = same.at || r.at;
          same.remote = true;
          delete same.fromCopy;
          return;
        }
        fresh.push({ id: 's' + r.chatId, chatId: r.chatId, title: r.title, at: r.at, remote: true, loaded: false, msgs: [] });
      });
      /* Пустая порция при признаке «есть ещё»: служба дальше беседы не отдаёт.
         Не прячем это молча — ставим отметку, по ней панель говорит своё. */
      if (!fresh.length) listDead = true; else listDead = false;
      if (fresh.length) dialogs = dialogs.concat(fresh);
      /* Оглавление на устройстве держим в согласии с показанным списком. */
      saveChatListCopy();
      dialogs = dialogs.slice();
    } catch (e) {
      gate = (e && e.message) ? e.message : 'Не получилось показать ещё беседы';
    } finally {
      listBusy = false;
    }
  }

  function startChat(restore) {
    if (demo) return;
    draftKeep();
    histPrefetch = null;
    histFill = Promise.resolve();
    stickBottom = true;
    resetMine();
    /* Беседа, открытая при заходе на страницу: если в памяти есть недописанное
       (черновик последней беседы), она продолжает именно его — так набранный
       текст возвращается и после перезагрузки страницы. */
    const lastKey = draftLast;
    const dk = (restore && lastKey && drafts[lastKey] !== undefined) ? lastKey : ('n:' + Date.now() + '-' + (++n));
    const d = { id: 'd' + Date.now() + '-' + (++n), chatId: '', title: 'Новый диалог', at: Date.now(), remote: false, msgs: [],
                draftKey: dk };
    dialogs = [d].concat(dialogs);
    currentId = d.id;
    curDlg = d;
    chatId = '';
    draftTake();
    messages = [aiMsg(GREET)];
    syncCurrent();
    setHash('');
    scrollDown();
  }

  function newChat() {
    closeStream();
    busy = false;
    gate = '';
    if (demo) {
      const d = { id: 'demo' + Date.now(), chatId: 'demo-chat', title: 'Пример беседы', at: Date.now(), msgs: [{ role: 'ai', text: GREET, status: 'done' }] };
      dialogs = [d].concat(dialogs).slice(0, 20);
      openDialog(d.id);
      return;
    }
    startChat();
  }

  function openDialog(id) {
    /* Та же беседа, в которой ответ уже пишется на этой странице: заново её
       не открываем. Идущий ответ видно по одному признаку — «получаем
       события»; по нему же горит кнопка «Остановить». */
    if (id === currentId && busy && messages.length) return;
    /* Набранное в прежней беседе кладём в её черновик, а из новой берём то,
       что было набрано в ней раньше. */
    draftKeep();
    openAt = performance.now();
    closeStream();
    /* Беседу открываем заново (в том числе после перезагрузки страницы):
       вопрос из неё сами не переотправляем — именно из-за этого в беседе
       появлялся второй такой же вопрос и второй ответ. */
    busy = false;
    if (finishTimer) { clearTimeout(finishTimer); finishTimer = 0; }
    endRecover();
    restoreDone = '';
    histPrefetch = null;
    histFill = Promise.resolve();
    stickBottom = true;
    countDone = false;
    histPage = 1;
    histHasMore = false;
    histBusy = false;
    const d = dialogs.filter((x) => x.id === id)[0];
    if (!d) return;
    /* Копии, собранные для других бесед, держим недолго: возврат в недавно
       открытую беседу рисуется из своей копии сразу, а память не растёт с
       каждой посещённой беседой — самые давние копии отпускаем. */
    keepSnaps(d);
    /* Число своих сообщений не переносим из прошлого раза и ничего не
       запоминаем: каждое открытие беседы собирает список заново. Так номера
       не могут оказаться устаревшими, а лишней памяти о числах не остаётся. */
    resetMine(true);
    currentId = id;
    curDlg = d;
    chatId = d.chatId || '';
    draftTake();
    setHash(chatId);
    memNote('открытие');

    /* Беседа из аккаунта: последнюю порцию читаем у службы — тем же порядком,
       что и старые сообщения (сперва служба, затем содержимое ответов из
       кэша). Никакой копии беседы ни в памяти, ни на устройстве не держим. */
    if (d.chatId) { openFromDevice(d); return; }
    messages = [aiMsg(GREET)];
    dialogs = dialogs.slice();
    scrollDown();
  }

  /* Показ беседы из собранной копии. Копия — только начало показа: сразу
     после неё мы тихо спрашиваем службу, и её порция либо дописывается к
     показанному, либо заменяет его целиком. Пока сверки не было, живой вид
     не включается — иначе над старым ответом загорится «идёт». */
  function showSnap(d, snap, olderInCopy, firstUser) {
    /* Продолжение чтения — то же самое, что было при сохранении копии: тот
       же отсчёт времени и тот же номер следующей страницы. Тогда старшие
       строки подходят строго следом за сохранёнными, без пропусков и
       повторов. Копия прежней сборки этих отметок не знает: для неё считаем
       от текущего времени, как было. */
    histCreate = Number(d.cursor || 0) || Date.now();
    histPage = Number(d.page || 0) || 1;
    histStep = portionSize();
    /* Сколько строк показываем сразу, а сколько уходит в запас кнопке: в копии
       теперь лежит куда больше строк, чем нужно на один экран. */
    const shown = snap.length > showRows ? snap.slice(-showRows) : snap;
    d.copyOlder = snap.length > shown.length ? snap.slice(0, snap.length - shown.length) : [];
    /* Сколько старших строк лежит в запасе копии на устройстве: их подаёт
       кнопка «Загрузить ещё» без похода в службу. */
    const olderLeft = (olderInCopy === undefined) ? d.copyOlder.length : olderInCopy;
    if (firstUser) d.firstUser = firstUser;
    histHasMore = olderLeft > 0 || (d.hasMore !== false && !!d.chatId);
    d.loaded = true;
    messages = toUi(shown);
    /* Текст и вложения этих ответов взяты из копии беседы на устройстве: файл
       ответа заново не читался. В панели «Источники» это показано отдельной
       строкой, а не как «ещё не читался». */
    messages = messages.map((m) => (m && m.role !== 'user' && !m.src ? Object.assign({}, m, { snapText: true }) : m));
    api.mark('беседа:копия на экране', performance.now() - openAt, { реплик: messages.length, своя_копия: true });
    /* Начатый ответ поднимаем из своей памяти сразу — так же, как когда о
       беседе ничего не известно. Иначе после обновления страницы под
       вопросом оставалось пустое место, а кнопка остановки превращалась
       в отправку. */
    showPendingNow(d);
    dialogs = dialogs.slice();
    scrollDown();
    /* Пока показан только наш слепок из памяти, живым ничего не объявляем:
       службу ещё не спрашивали. Иначе «идёт» вставало над старым
       сообщением — и читатель оказывался на нём, а потом приезжали
       остальные последние сообщения беседы. */
    tailFresh = false;
    /* После перезагрузки ведём читателя к самым последним сообщениям и
       держим его там, пока свежая часть беседы не дойдёт: без этого вид
       застревал на старом сообщении, а новые появлялись ниже, и до низа
       приходилось домётывать руками. */
    stickBottom = true;
    /* Держим вид у последних сообщений, пока свежая часть беседы догружается:
       иначе позицию перебивало сохранённое место чтения, и читателя бросало
       к старому сообщению. */
    startBottomPin();
    /* Ответы этой беседы уже прочитаны — показываем сразу, без похода
       в сеть; файлы подтягиваются по мере надобности. */
    histFill = fillAnswers(messages).then(() => {
      if (currentId !== d.id) return;
      storeMsgs(d, messages);
      /* Место чтения не трогаем: к низу тянемся только если читатель и так внизу. */
      if (nearBottom()) scrollDown();
      /* Заодно тихо готовим следующую порцию старых сообщений, как при
         открытии беседы с нуля: тогда кнопка «Загрузить ещё» отвечает сразу,
         а если старше ничего нет — она сама уходит с глаз. */
      if (histHasMore) scheduleOlder(d);
      /* Ответ мог остаться недописанным: возвращаемся к нему и
         продолжаем показывать с того же места. Спрашивать про это службу
         будем только после свежей сверки — см. ниже. */
    }).catch(() => {});
    /* Свежую сверку заводим сразу, не дожидаясь чтения файлов ответов.
       На беседе с большим ответом именно это ожидание держало экран
       без идущей генерации и без новых сообщений десятки секунд. */
    if (d.chatId) freshCheck(d);
  }

  /* Тихо сверяемся с беседой в аккаунте: если там появилось новое, оно
     допишется к уже показанному. */
  function freshCheck(d) {
    /* ПРИСМОТР УБРАН: тихую сверку хвоста сразу после открытия беседы не
       делаем — последнюю порцию уже прочитали при открытии. */
    return;
    if (currentId !== d.id || busy) return;
    refreshNewest(d).then(() => {
      if (currentId !== d.id) return;
      tailFresh = true;      /* службу спросили — теперь её слово решает */
      /* К низу тянемся только если читатель и так внизу: иначе тихая
         сверка выдёргивала вид вниз прямо во время чтения истории. */
      if (nearLogBottom()) { stickBottom = true; scrollDown(); }
      /* Ленту НЕ стираем: продолжение ответа соберёт её заново само,
         а если служба промолчит — останется прежний показ. */
      maybeRestore(d);
      liveTakeOver(d);
      if (!busy) watchTail(d, true);
    });
  }

  /* Беседа из аккаунта без копии в памяти: заглядываем в копию на устройстве.
     Она даёт мгновенный показ и после обновления страницы. Не забрали (или
     копии нет) — открываем свежей порцией у службы, как раньше. */
  /* Беседа из аккаунта: последнюю порцию читаем у службы, содержимое ответов
     подтягивается из кэша на устройстве. Прежней копии беседы — ни в памяти,
     ни на устройстве — больше нет: беседа всегда приходит от службы. */
  async function openFromDevice(d) {
    /* Экран освобождаем сразу: пока идёт чтение, на нём не должно оставаться
       содержимое другой беседы. */
    messages = [];
    dialogs = dialogs.slice();
    loadTailFresh(d);
  }

  /* Одинаковое сообщение узнаём по его номеру в беседе, а у своих
     сообщений (номер им выдают не сразу) — по роли и тексту. */
  function sameKey(m) {
    return (m.role || '') + '|' + String(m.text || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  }

  /* Превращаем ответ службы в то, что показываем на экране. У сообщений,
     которые уже показаны, оставляем прежнее место в списке: тогда при
     обновлении браузер не перерисовывает их заново, а значит не
     перезагружает проигрыватели и не сбрасывает место чтения. */
  function toUi(list, prev) {
    const src = prev || [];
    const byNum = Object.create(null);
    const byText = Object.create(null);
    /* Каждое показанное сообщение достаётся только одному новому: иначе два
       пузыря получали один и тот же ключ, и один из них пропадал с экрана. */
    const used = new Set();
    /* Номер последнего ответа в списке. Всё, что раньше него, уже не «в пути»:
       служба успела ответить на следующее сообщение, а пустое место так и
       осталось пустым. Такие показываем спокойно, без бесконечных точек. */
    let lastAiIdx = -1;
    (list || []).forEach((raw, i) => { if (raw && raw.role !== 'user') lastAiIdx = i; });
    src.forEach((m) => {
      if (m.messageId && !byNum[m.messageId]) byNum[m.messageId] = m;
      const k = sameKey(m);
      if (!byText[k]) byText[k] = [];
      byText[k].push(m);
    });
    const out = (list || []).map((raw, idx) => {
      const m = raw || {};
      /* Это уже готовое сообщение с экрана — показываем как есть. */
      if (typeof m.id === 'string' && m.id && typeof m.status === 'string') { used.add(m); return m; }
      let old = (m.messageId && byNum[m.messageId] && !used.has(byNum[m.messageId])) ? byNum[m.messageId] : null;
      if (!old) {
        const arr = byText[sameKey(m)] || [];
        while (arr.length && (!arr[0] || used.has(arr[0]))) arr.shift();
        if (arr.length) old = arr.shift();
      }
      if (old) used.add(old);
      const blocks = (m.blocks && m.blocks.length) ? m.blocks : ((old && old.blocks) || []);
      const attachments = (m.attachments && m.attachments.length) ? m.attachments : ((old && old.attachments) || []);
      const text = String(m.text || '').trim() ? m.text : ((old && old.text) || '');
      /* Пустым сообщение остаётся только пока ответ не выложен; если текст
         уже есть, показываем его готовым — иначе под полным ответом
         оставалась бы надпись «Ответ ещё готовится…». */
      let status;
      const hasAny = !!String(text || '').trim() || blocks.length || attachments.length;
      /* Служба может закрыть обмен сама: генерацию остановили (в том числе
         со стороны другого клиента) или у ответа уже есть время окончания.
         Тогда над ответом больше не работают: пустое место под такой
         отметкой — не «ответ в пути», а остановленный ответ. Ждать и
         оживлять его нельзя — иначе страница крутит «Обдумываю…» без конца
         после перезагрузки. */
      /* Отменён ли обмен — решает только сама служба (её отметка в беседе),
         как в официальном клиенте. Наша своя памятка об остановке сюда не
         вмешивается: служба нередко дописывает ответ после нашей остановки,
         и тогда по её слову ответ готов — а по нашей памятке он навсегда
         оставался «остановленным», да ещё и с живым видом над ним. */
      const isCanceled = !!m.canceled;
      const over = isCanceled || !!m.over || Number(m.answerTime || 0) > 0;
      const role = m.role || (old && old.role) || 'ai';
      const gone = isGone(m) || (idx < lastAiIdx && !hasAny);
      if (isCanceled && !hasAny) status = 'stopped';
      else if (hasAny) status = 'done';
      else if (gone) status = 'gone';
      /* Нет слова службы о конце и нет текста — это ровно то, что официальный
         клиент зовёт «ответ ещё пишется»: он показывает живой ход размышления.
         Своих надписей «готовится/ідёт» не выдумываем. */
      else status = 'loading';
      return {
        id: (old && old.id) || uid(),
        role: role,
        text: text,
        status: status,
        asset: m.asset || (old && old.asset) || '',
        note: status === 'stopped' ? 'Ответ отменён' : (status === 'gone' ? 'Ответ не сохранился в беседе' : ((old && old.note) || '')),
        messageId: m.messageId || (old && old.messageId) || '',
        queryId: m.queryId || (old && old.queryId) || '',
        /* Сколько шло чтение, которое принесло эту строку (у своих сообщений). */
        qread: m.qread || (old && old.qread) || null,
        /* Когда ответ появился и когда служба закрыла обмен. Без этих
           отметок закрытый ответ снова считался бы идущим после
           перезагрузки — именно так и появлялось вечное «Обдумываю…» */
        created: Number(m.created || (old && old.created) || 0),
        answerTime: Number(m.answerTime || (old && old.answerTime) || 0),
        docModify: !!(m.docModify || (old && old.docModify)),
        meituModify: !!(m.meituModify || (old && old.meituModify)),
        blocks: blocks,
        attachments: attachments,
        steps: m.steps || (old && old.steps) || null,
        /* События ответа: из них выводится лента шагов. Держим их только у
           того ответа, который ещё может дописываться, — у закрытого лента
           уже собрана, а сами события хранить незачем. */
        events: over ? [] : (m.events || (old && old.events) || []),
        thinkOpen: (old && typeof old.thinkOpen === 'boolean') ? old.thinkOpen : undefined,
        /* Какие блоки размышления человек раскрыл, а какие нет. Без переноса
           этой отметки пересборка реплики (сверка с беседой, возврат к потоку)
           снова сжимала уже раскрытый блок — он сворачивался на глазах. */
        thinkParts: (old && old.thinkParts) ? Object.assign({}, old.thinkParts) : undefined,
        /* Секунды, что мы считаем сами, пока ответ дописывается после
           перезагрузки: настоящего хода рассуждений ещё нет. */
        thinkSecs: Number((old && old.thinkSecs) || 0),
        enriched: !!(old && old.enriched) || blocks.length > 0,
        /* Служба закрыла обмен (отмена или время окончания) — за таким
           ответом больше не присматриваем и живой вид не включаем. */
        over: over,
        canceled: isCanceled,
        saved: !!(m.asset || (old && old.asset)),
        /* Откуда взято сообщение. Уже показанному оставляем прежнюю пометку:
           своё сообщение, набранное на этой странице, этой пометки не теряет,
           когда служба выложит его в беседу. У своего сообщения из новой
           порции видно, откуда пришли сами строки беседы (устройство своих
           строк не держит): наш сервер отдал копию или сходил в удалённый
           аккаунт. */
        src: (old && old.src) ? old.src : ((role === 'user') ? (m.qsrc || 'remote') : ''),
        /* Когда мы сами увидели, что ответ закрылся (если служба не дала
           своего времени окончания) — чтобы счётчик остановился на нём. */
        endedAt: Number(m.endedAt || (old && old.endedAt) || 0),
        stat: (old && old.stat) || null
      };
    });
    /* На всякий случай: ключи должны быть разными, иначе список теряет пузырь. */
    const seen = new Set();
    /* Сверяемся и с уже показанным списком: строка, собранная заново, берёт
       прежний ключ у своей же прежней записи. Если такая запись на экране
       осталась (её не признали знакомой при подстановке старой порции),
       получались две строки с одним ключом — и весь список начинал путаться:
       часть реплик пропадала, часть задваивалась, «Размышления» уезжали
       вниз. Новому двойнику даём собственный ключ, а лишнюю строку убираем
       при слиянии списка. */
    src.forEach((m) => { if (m && m.id) seen.add(m.id); });
    out.forEach((x) => {
      if (seen.has(x.id)) x.id = uid();
      seen.add(x.id);
    });
    return out;
  }

  /* Готовим ответ: текст и вложения в том виде, в каком их показывает сам клиент.
     Копий браузер не держит — всегда читаем сам файл ответа. */
  async function readAnswer(asset, fresh, onLate) {
    /* Файл ответа читаем один раз — как сам клиент. Второй заход «по адресу
       со меткой свежести» ответа не давал (служба на такую метку отвечает
       пустой страницей), но занимал те же секунды: из-за него порция старых
       сообщений стояла на месте вдвое дольше. */
    let out = { text: '', blocks: [], payloads: [], done: false, empty: true, src: '', stat: null };
    try {
      const r = await api.answerParts(asset, !!fresh);
      /* Тяжёлый вид файлов (картинки, превью, содержимое) читается фоном, а
         короткий показ уходит наверх сразу: текст ответа больше не стоит в
         ожидании файлов, которые облако отдаёт секундами. */
      const late = (typeof onLate === 'function') ? onLate : null;
      const blocks = await api.enrichFiles(r.groups, late ? { fast: true, onLate: late } : null);
      /* События ответа отдаём как есть: лента шагов выводится из них одним
         и тем же правилом — что в живом ответе, что в переписке. */
      out = { text: r.text || '', blocks: blocks, payloads: r.payloads || [], done: !!r.done, empty: !(String(r.text || '').trim() || (blocks && blocks.length)), src: r.src || '', stat: r.stat || null };
      if (devOpen) devCount();
    } catch (e) { /* не открылось — попробуем позже */ }
    /* Ответ закрыт — файл больше не перечитываем: разбор старых ответов
       весит мегабайты, а копию мы не держим. */
    if (out.done && (String(out.text || '').trim() || (out.blocks && out.blocks.length))) markRead(asset);
    return out;
  }

  /* Тексты ответов лежат отдельными файлами на их хранилище — забираем их
     сразу для всей страницы, как это делает сам сайт. */
  /* Все ответы страницы забираем сразу и параллельно: у каждого сообщения
     своя ниточка, ждать друг друга им не нужно. */
  /* Вложения, которые вы прикладывали сами: подтягиваем размер и превью. */
  async function fillAttachments(list) {
    const tAtt = performance.now();
    /* Ваши файлы и готовые файлы ответа — в одном месте, для всех сообщений.
       Как в официальном клиенте: сведения обо всех файлах порции спрашиваем
       одним запросом, а не по запросу на сообщение — так порция собирается
       заметно быстрее. */
    const withFiles = list.filter((m) => m.attachments && m.attachments.length && m.attachments.some((a) => a && !a.preview));
    if (!withFiles.length) return;
    const flat = [];
    const marks = withFiles.map((m) => {
      const from = flat.length;
      flat.push.apply(flat, m.attachments);
      return { m: m, from: from, n: m.attachments.length };
    });
    let done = null;
    try { done = await api.enrichAttachments(flat); } catch (e) { return; }
    if (!done || done.length !== flat.length) return;
    marks.forEach((k) => {
      const got = done.slice(k.from, k.from + k.n);
      upd(k.m, (x) => { x.attachments = got; });
    });
    api.mark('порция:вложения', performance.now() - tAtt, { файлов: flat.length });
  }

  /* Порция целиком: читаем ответы ВСЕЙ порции сразу (как родной клиент) и
     раскладываем их по сообщениям напрямую — до того, как порция попадёт на
     экран. Поэтому сообщение появляется сразу целым — текст и файлы вместе,
     без промежуточного «сначала файлы, потом текст». */
  async function fillListWhole(list, onStep) {
    const tWhole = performance.now();
    /* Сведения о файлах и сами ответы читаем врозь, а не друг за другом:
       каждое из двух ожиданий идёт по нескольку секунд, и в сумме порция
       собиралась ровно на столько дольше. */
    const att = fillAttachments(list).catch(() => null);
    const need = (list || []).filter((m) => m && m.role === 'ai' && m.asset && !m.enriched && !readDone.has(m.asset));
    if (need.length) {
      let doneN = 0;
      if (onStep) onStep(0, need.length);
      await Promise.all(need.map(async (m) => {
      /* Ответ, который пишется прямо сейчас, ведёт живой поток: файл ответа его
         не переписывает, иначе уже показанный ход мог бы откатиться назад. */
      if (busy && messages.length && messages[messages.length - 1] === m) {
        doneN++; if (onStep) onStep(doneN, need.length);
        return;
      }
      /* У дописывающегося ответа — свежая версия файла, у готового — обычная. */
      try {
        const r = await readAnswer(m.asset, !m.over, (bl) => {
          if (bl && bl.length) upd(m, (x) => { x.blocks = bl; });
        }).catch(() => null);
        if (r) {
          upd(m, (x) => {
            if (r.src) { x.src = r.src; x.stat = r.stat; }
            if (String(r.text || '').trim()) x.text = r.text;
            if (r.blocks && r.blocks.length) x.blocks = r.blocks;
            /* Лента шагов — из событий ответа: тем же правилом, что в живом ответе. */
            applyEvents(x, r.payloads, false, true);
            x.enriched = !r.empty;
            if (r.done) x.done = true;
          });
        }
      } finally {
        doneN++;
        if (onStep) onStep(doneN, need.length);
      }
      }));
      /* «Прочитано» отмечаем здесь же — после закрытия всех чтений. */
      api.mark('порция:ответы прочитаны', performance.now() - tWhole, { ответов: need.length });
    }
    await att;
  }

  async function fillAnswers(list) {
    answersLeft++;
    /* Как и в prefill: во время ответа старые файлы не разбираем — иначе
       страница не отвечает, пока набираешь текст. */
    if (busy) { laterFill = true; laterRelease(); answersLeft--; return; }
    const order = list.filter((m) => m.role === 'ai' && m.asset && !m.enriched && !reads.has(m.id) && !readDone.has(m.asset));
    await Promise.all([
      fillAttachments(list),
      inBatches(order, 2, async (m) => {
      reads.add(m.id);
      try {
        /* У дописывающегося ответа — свежая версия файла, у готового — обычная. */
        const r = await readAnswer(m.asset, !m.over, (bl) => {
          if (bl && bl.length) upd(m, (x) => { x.blocks = bl; });
        });
        /* Откуда взяли файл — видно в панели разработчика. */
        upd(m, (x) => { if (r.src) { x.src = r.src; x.stat = r.stat; } });
        /* Ответ отменён службой (в том числе со стороны другого клиента):
           показываем то, что успело прийти, но дальше его не ждём —
           ни повторов, ни «Обдумываю…» над пустым местом. */
        if (m.canceled) {
          patch(m.id, (x) => {
            if (!r.empty) { if (String(r.text || '').trim()) x.text = r.text; if (r.blocks && r.blocks.length) x.blocks = r.blocks; }
            applyEvents(x, r.payloads, false, true);
            const any = !!String(x.text || '').trim() || !!(x.blocks && x.blocks.length);
            x.status = any ? 'done' : 'stopped';
            x.note = any ? '' : 'Ответ отменён';
            x.enriched = true;
          }, false);
          return;
        }
        if (r.empty) {
          /* Ответ уже есть, но пока пуст: служба может дописывать его.
             Показываем «готовится» и заглядываем в него ещё раз. */
          const liveNow = (m.id === newestAiId());
          patch(m.id, (x) => {
            if (!String(x.text || '').trim() && !(x.blocks && x.blocks.length)) {
              /* «Готовится» показываем только у самого свежего ответа: у более
                 старых обмен уже закрыт, и ждать под ними нечего. */
              x.status = liveNow ? 'waiting' : 'gone';
              x.note = liveNow ? 'Ответ ещё готовится…' : 'Ответ не сохранился в беседе';
            }
            x.enriched = true;
          }, false);
          retryAnswer(m.id, m.asset, 3);
          return;
        }
        patch(m.id, (x) => {
          /* Как в официальном клиенте: текст самого сообщения остаётся на
             месте, даже если в файле ответа текста нет. Иначе в беседе
             оставались одни только файлы. */
          if (String(r.text || '').trim()) x.text = r.text;
          if (r.blocks && r.blocks.length) x.blocks = r.blocks;
          applyEvents(x, r.payloads, false, true);
          x.status = 'done';
          x.note = '';
          x.enriched = true;
        }, false);
      } catch (e) {
        patch(m.id, (x) => {
          /* Файл ответа мог ещё не открыться — это не повод показывать
             ошибку: продолжаем за ним присматривать. */
          if (!String(x.text || '').trim() && !(x.blocks && x.blocks.length)) {
            /* Ждём только самый свежий ответ: у старых обмен уже закрыт. */
            const liveNow = (m.id === newestAiId());
            x.status = liveNow ? 'waiting' : 'gone';
            x.note = liveNow ? 'Ответ ещё готовится…' : 'Ответ не сохранился в беседе';
            return;
          }
          x.status = 'done'; x.note = 'Сохранённый ответ не открылся'; x.enriched = true;
        }, false);
      } finally { reads.delete(m.id); }
    }) ]);
    answersLeft--;
  }

  /* Ответ бывает ещё не дописан в тот момент, когда мы его читаем:
     тогда через несколько секунд читаем тот же файл заново. */
  async function retryAnswer(mid, asset, left) {
    if (!mid || !asset || left <= 0) return;
    await new Promise((res) => setTimeout(res, 4000));
    if (!messages.some((m) => m.id === mid)) return;   /* сообщение уже сменилось */
    try {
      const r = await readAnswer(asset, true, (bl) => {
        if (bl && bl.length) patch(mid, (x) => { x.blocks = bl; }, false);
      });
      if (!r.empty) {
        patch(mid, (x) => { x.text = r.text; x.blocks = r.blocks; if (r.src) { x.src = r.src; x.stat = r.stat; } applyEvents(x, r.payloads, false, true); x.status = 'done'; x.note = ''; x.enriched = true; });
        return;
      }
    } catch (e) { /* попробуем ещё раз */ }
    if (left <= 1) return;   /* не сдаёмся: за ответом присматривает и общий сторож */
    retryAnswer(mid, asset, left - 1);
  }

  /* Сколько ждём ответ, который служба ещё не выложила. Всё, что старше,
     считаем не «в пути», а пустым местом — иначе старые сообщения после
     перезагрузки снова выглядят как идущая генерация. */
  const FRESH_MS = 5 * 60 * 1000;
  function isGone(m) {
    if (!m || m.role !== 'ai') return false;
    if (m.canceled || Number(m.answerTime || 0) > 0) return false;
    if (String(m.text || '').trim() || (m.blocks && m.blocks.length) || (m.attachments && m.attachments.length)) return false;
    if (!m.created) return false;
    return (Date.now() - m.created) > FRESH_MS;
  }

  /* Ждать «текст вот-вот выложат» имеет смысл только у самого свежего ответа.
     У более старых пустых ответов обмен давно закрыт: надпись «Ответ ещё
     готовится…» под ними ложная — именно из-за неё после перезагрузки
     казалось, что старый ответ всё ещё грузится. */
  function newestAiId() {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m && m.role === 'ai') return m.id;
    }
    return '';
  }

  /* Последняя реплика беседы, если это ответ службы. Так же, как в официальном
     клиенте: недописанным бывает только самый последний ответ. */
  function tailAi() {
    const last = messages.length ? messages[messages.length - 1] : null;
    return (last && last.role === 'ai') ? last : null;
  }

  /* Ответы, которые остановили мы сами в этой сессии: их больше не ждём.
     Про всё остальное спрашиваем службу — она одна знает, закрыт ли обмен. */
  let stopCache = { chat: '', at: 0, ids: new Set() };
  function stoppedLocally(mid) {
    if (!mid || !chatId) return false;
    if (stopCache.chat !== chatId) stopCache = { chat: chatId, at: Date.now(), ids: new Set() };
    return stopCache.ids.has(String(mid));
  }

  /* Ответы, которые служба ещё не выложила: сам текст лежит отдельным
     файлом и появляется не сразу — иногда заметно позже, чем показывает
     сам сайт. За такими сообщениями присматриваем, пока текст не придёт. */
  function pendingAnswers() {
    /* За недописанным текстом присматриваем только у самого последнего ответа —
       как это делает официальный клиент: старые обмены служба уже закрыла.
       Небольшая отсрочка после закрытия обмена — на случай, когда текст
       выкладывают на несколько секунд позже; затем присмотр прекращается. */
    const t = tailAi();
    if (!t || !t.asset) return [];
    if (t.canceled || stoppedLocally(t.messageId)) return [];
    if (svcSaysClosed() && t.created && (Date.now() - t.created) > 3 * 60 * 1000) return [];
    if (String(t.text || '').trim() || (t.blocks && t.blocks.length)) return [];
    const closed = Number(t.answerTime || 0) * 1000;
    if (closed) return (Date.now() - closed) > 90 * 1000 ? [] : [t];
    return isGone(t) ? [] : [t];
  }

  /* Свежий ответ, который служба ещё не выложила: ни текста, ни файла. За ним
     тоже присматриваем — иначе после перезагрузки он остался бы навсегда
     «Ответ ещё готовится…». Вопрос при этом никуда не отправляем. */
  function freshEmptyTail() {
    /* Служба ещё не завела ответ: последняя реплика в беседе — мой вопрос. */
    const last = messages.length ? messages[messages.length - 1] : null;
    if (!last || last.role !== 'user') return null;
    return last;
  }

  /* Ответ порции приходит позже строки: обновляем сообщение и, если оно уже
     стоит на экране, обновляем и саму строку. Если строка ещё в запасе (её
     порцию только готовят), хватает самого сообщения — на экран оно попадёт
     уже наполненным. */
  function upd(m, fn) {
    if (!m) return;
    fn(m);
    if (messages.some((x) => x.id === m.id)) patch(m.id, (x) => fn(x), false);
  }

  /* То же самое, но для порции, которая пока лежит «в запасе» и ещё не на экране. */
  async function prefill(list) {
    answersLeft++;
    /* Пока за текущим ответом работает поток, тяжёлые файлы старых ответов не
       читаем: у старого ответа файл весит больше мегабайта, а его разбор
       занимает главный поток — из-за этого окно подвисало, а набранный текст
       отставал. Как только ответ закончится, добёрем (см. fillMissing). */
    if (busy) { laterFill = true; laterRelease(); answersLeft--; return; }
    /* Готовый ответ открываем у каждого сообщения, у которого он есть, — так
       же, как это делает сам клиент при разборе старой беседы: он смотрит не
       на то, как строка выглядит на экране, а на то, что у сообщения есть
       файл ответа. Раньше здесь стояла оговорка «только у ответов, которые
       выглядят пишущимися», и у ответа с вложениями текст не открывался
       вовсе: на экране оставались одни файлы. */
    const order = list.filter((m) => m.role === 'ai' && m.asset && !reads.has(m.id) && !readDone.has(m.asset));
    await Promise.all([
      fillAttachments(list),
      inBatches(order, 2, async (m) => {
      reads.add(m.id);
      try {
        /* У дописывающегося ответа просим свежую версию файла, у готового —
           обычную (её держит копия браузера). */
        const r = await readAnswer(m.asset, !m.over, (bl) => {
          if (bl && bl.length) upd(m, (x) => { x.blocks = bl; });
        });
        /* Откуда взяли файл — видно в панели разработчика. */
        upd(m, (x) => { if (r.src) { x.src = r.src; x.stat = r.stat; } });
        upd(m, (x) => {
          /* Текст, пришедший в самом сообщении, пустым ответом не затираем. */
          if (String(r.text || '').trim()) x.text = r.text;
          if (r.blocks && r.blocks.length) x.blocks = r.blocks;
          applyEvents(x, r.payloads, false, true);
          x.enriched = true;
          const got = !!String(x.text || '').trim() || !!(x.blocks && x.blocks.length);
          if (got) { x.status = 'done'; x.note = ''; return; }
          /* Файл ответа пуст. Обмен закрыт — ждать нечего; обмен открыт —
             ответ ещё пишется, за ним присматривает сторож. */
          if (m.over) { x.status = 'gone'; x.note = 'Ответ не сохранился в беседе'; }
          else { x.status = 'loading'; x.note = ''; }
        });
      } catch (e) {
        upd(m, (x) => {
          x.enriched = true;
          if (!String(x.text || '').trim() && m.over) x.note = 'Сохранённый ответ не открылся';
        });
      } finally { reads.delete(m.id); }
    }) ]);
    api.mark('добор старых ответов', performance.now() - openAt, { ответов: order.length });
    answersLeft--;
  }

  /* Заранее забираем следующую, более старую порцию — чтобы прокрутка вверх
     была мгновенной. Строки её встают сразу, а ответы читаются после того,
     как порция уже на экране — как в самом клиенте. */
  /* Старые сообщения подаём только по просьбе читателя: у начала ленты стоит
     кнопка, и порцию заказывает она одна. Ни прокрутка, ни таймер их больше не
     подтягивают — а всё остальное как было: порция встаёт на место сразу,
     ответы дочитываются в её строках, место чтения держится. */
  function loadOlderMore() {
    if (demo || histBusy || !histHasMore) return;
    loadOlder();
  }

  /* Следующую (более старую) порцию просим только когда ответы уже на экране
     и браузер свободен: иначе она отбирает время у того, что человек читает. */
  function scheduleOlder(d) {
    if (!d || !histHasMore) return;
    setTimeout(() => {
      if (currentId !== d.id || histBusy || histPrefetch) return;
      /* Раньше порция ждала, пока «успокоятся» ответы. У беседы с незакрытым
         ответом это не наступает никогда — и порция не заказывалась вовсе.
         Теперь следующую порцию просим сразу: пока человек листает к началу
         ленты, она уже лежит готовой. */
      prefetchOlder(d);
    }, 400);
  }

  async function prefetchOlder(d, gate) {
    if (demo || !d || !d.chatId || !histHasMore) return;
    const page = histPage + 1;
    if (histPrefetch && histPrefetch.chatId === d.chatId && histPrefetch.page === page) return;
    histPrefetch = { chatId: d.chatId, dialogId: d.id, page: page, createTime: histCreate, list: null, hasMore: false, busy: true, promise: null };
    try {
      /* Обещание порции кладём рядом с ней самой: если читатель дойдёт до
         начала ленты, пока запрос ещё в пути, он дождётся этой же порции,
         а не станет просить её заново. */
      const task = readPage(d.chatId, page, histStep, histCreate);
      histPrefetch.promise = task.catch(() => null);
      const r = await task;
      if (currentId !== d.id || !histPrefetch || histPrefetch.page !== page) return;
      const list = toUi(r.list);
      histPrefetch.list = list;
      histPrefetch.hasMore = !!r.hasMore;
      histPrefetch.busy = false;
      if (!list.length) { histHasMore = false; return; }
      if (gate) { try { await gate; } catch (e) { /* не мешаем */ } }
      if (currentId !== d.id) return;
      /* Порция лежит готовой, но на экран её подаёт только кнопка: сама она
         не подставляется. Зато её ответы можно тихо подтянуть заранее —
         тогда кнопка ответит сразу. */
      setTimeout(() => warmNext(), 300);
    } catch (e) {
      if (histPrefetch && histPrefetch.page === page) histPrefetch = null;
    }
  }

  /* Что сейчас на экране и чего служба пока не выложила: только что заданный
     вопрос и идущий ответ. Нужно, чтобы свежая порция беседы с задержкой
     не унесла их с экрана. */
  function pendingPair() {
    const u = messages.filter((m) => m.role === 'user' && String(m.text || '').trim());
    if (!u.length) return null;
    const q = u[u.length - 1];
    const ai = messages.filter((m) => m.role === 'ai' && (String(m.text || '').trim() || (m.steps && m.steps.parts && m.steps.parts.length)));
    return { q: q, a: ai.length ? ai[ai.length - 1] : null };
  }

  /* Дописываем к свежей порции беседы то, чего в ней ещё нет. Без этого
     вопрос и идущий ответ исчезали бы с экрана на время, пока служба их
     не выложит (а после перезагрузки вновь появлялись бы). */
  function keepLocalTail(list) {
    const p = pendingPair();
    if (!p) return;
    const t = String(p.q.text || '').trim();
    if (list.some((m) => m.role === 'user' && String(m.text || '').trim() === t)) return;
    list.push(p.q);
    if (p.a) list.push(p.a);
  }

  /* Одно правило чтения страниц беседы: порция читается ОТ ТЕКУЩЕГО ВРЕМЕНИ
     назад. «Сейчас» — это отсчёт на момент чтения, а не время открытия беседы:
     с прежней отметкой страница не содержала только что показанного обмена, и
     показ пересобирался без своего вопроса с идущим ответом. Старые порции
     идут от того же отсчёта, что и свежая, — тогда листание к началу ленты
     ничего не пропускает и не повторяет. */
  function readPage(chatId, page, size, from) {
    return api.messageList(chatId, page, from || Date.now(), size);
  }

  /* Размер порции чтения беседы равен выбранному показу (6, 10, 20 или 40).
     Тогда номер страницы и размер всегда в одних единицах: «страница 2 по 6» —
     это ровно предыдущие шесть записей, а не «записи 11–20 считая с конца».
     Прежде порция чтения была всегда 10, и на выборе «6 строк» четыре записи
     между порциями пропускались — их не показывал ни экран, ни кнопка. */
  function portionSize() { return Math.max(1, Number(showRows) || HIST_SIZE); }

  /* открываем беседу, которую начали не здесь: берём переписку из аккаунта */
  /* Свежая порция последних сообщений: спросили службу → дочитали ответы всей
     порции сразу → и только потом показали одной отрисовкой. Так открывается
     беседа и так же работает «Загрузить ещё»: ничего не выходит на экран
     частями, поэтому лента не дёргается. */
  async function loadTailFresh(d) {
    /* Пока на этой странице пишется ответ (в том числе когда мы догоняем
       оборванный), показанное не подменяем: свежая порция беседы может ещё
       не содержать наш вопрос — и тогда вопрос вместе с идущим ответом
       исчезли бы с экрана. */
    if (busy) return;
    const token = d.id;
    /* Сколько строк показать при открытии — выбирает читатель (6/10/20/40).
       Размер порции чтения равен выбранному показу, поэтому одна порция — это
       и есть весь показ: «страница 1 по 6» — последние шесть записей, а
       «страница 2 по 6» — ровно предыдущие шесть. Отсчёт времени один на всё
       листание — тогда «Загрузить ещё» продолжит с того же места. */
    const show = portionSize();      /* сколько показать и каким размером читать */
    histStep = show;
    const from = Date.now();
    const tList = performance.now();
    let rows = [];
    let hasMore = false;
    let page = 0;
    let name = '';
    try {
      /* Заготовка, снятая при возврате беседы из корзины: тот же размер
         порции и свежее время — можно не ждать службу. */
      let first = null;
      const pre = tailPre.get(d.chatId);
      if (pre && pre.size === histStep && (Date.now() - pre.at) < 60000) {
        tailPre.delete(d.chatId);
        try { first = await pre.promise; } catch (e) { first = null; }
        if (currentId !== token) return;
      }
      if (!first) {
        first = await readPage(d.chatId, 1, histStep, from);
        if (currentId !== token) return;
      }
      if (first && first.list && first.list.length) {
        name = first.name || '';
        rows = first.list.slice();
        hasMore = !!first.hasMore;
        page = 1;
      }
    } catch (e) { /* ниже отдадим то, что успели собрать */ }
    api.mark('служба: список беседы', performance.now() - tList, { строк: rows.length, от_открытия: Math.round(performance.now() - openAt) });
    if (currentId !== token) return;
    if (!rows.length) {
      /* Беседа, которую ведут прямо сейчас: вопрос и идущий ответ оставляем
         на экране — в порции службы их ещё нет. */
      const keep = [];
      keepLocalTail(keep);
      messages = keep.length ? keep : [aiMsg(GREET)];
      dialogs = dialogs.slice();
      scrollDown();
      return;
    }
    if (name) d.title = name;
    const list = toUi(rows);
    histCreate = from;
    histPage = page;
    histHasMore = hasMore;
    d.loaded = true;
    keepLocalTail(list);
    /* Выбран показ целиком — дочитываем файлы ответов до показа строк. */
    if (!partialLoad) {
      await fillListWhole(list);
      if (currentId !== token) return;
    }
    messages = list.length > show ? list.slice(-show) : list;
    dialogs = dialogs.slice();
    /* Строки беседы показываем сразу, как только они пришли от службы, а не
       после чтения файлов ответов. Раньше порция ждала все ответы целиком —
       и на беседе с большим идущим ответом экран оставался пустым десятки
       секунд, а вместе с ним не было видно и самого хода генерации. */
    storeMsgs(d, messages);
    api.mark('беседа:порция на экране', performance.now() - openAt, { реплик: messages.length, всего_в_порции: list.length });
    tailFresh = true;
    stickBottom = true;
    scrollDown();
    /* Следующую порцию тихо готовим заранее — кнопка тогда отвечает сразу. */
    if (histHasMore) scheduleOlder(d);
    /* Ответ мог остаться недописанным: подхватываем его и продолжаем. */
    showPendingNow(d);
    maybeRestore(d);
    liveTakeOver(d);
    if (!busy) watchTail(d, true);
    /* Тексты, шаги и файлы ответов дочитываем вдогонку — каждый ответ
       встаёт на своё место, когда готов. */
    histFill = fillListWhole(list).then(() => {
      if (currentId !== token) return;
      /* Слепок беседы обновляем, когда ответы дочитаны. */
      storeMsgs(d, messages);
    }).catch(() => {});
  }

  async function loadRemote(d, keep) {
    /* keep — оставить на экране то, что уже показано, и заменить его
       только когда придёт полная переписка из аккаунта. */
    if (!keep) messages = [];
    busy = false;
    histPage = 1;
    histHasMore = false;
    histBusy = false;
    histCreate = Date.now();
    histStep = portionSize();
    histPrefetch = null;
    try {
      const r = await readPage(d.chatId, 1, histStep, histCreate);
      if (currentId !== d.id) return;
      const list = toUi(r.list, keep ? messages : []);
      /* Выбран показ целиком — дочитываем файлы ответов до показа строк. */
      if (!partialLoad) {
        await fillListWhole(list);
        if (currentId !== d.id) return;
      }
      if (r.name) d.title = r.name;
      d.loaded = true;
      histHasMore = !!r.hasMore;
      messages = list.length ? list : (keep && messages.length ? messages : [aiMsg('В этой беседе пока нет сообщений.')]);
      tailFresh = true;
      dialogs = dialogs.slice();
      scrollDown();
      if (histHasMore) scheduleOlder(d);
      /* Живой ход генерации включаем сразу по строкам: тексты и файлы ответов
         дочитываются вдогонку, не задерживая ни показ, ни присмотр. */
      watchTail(d, true);
      maybeRestore(d);
      liveTakeOver(d);
      histFill = fillAnswers(list).then(() => {
        if (currentId !== d.id) return;
        if (histHasMore && !histPrefetch) scheduleOlder(d);
        /* Полный слепок беседы: текст, вложения и готовые файлы ответов. */
        storeMsgs(d, messages);
        scrollDown();
      }).catch(() => {});
    } catch (e) {
      /* Беседу уже сменили — в открытую ничего не пишем. */
      if (currentId !== d.id) return;
      if (e && e.errno === 2) gate = e.message;
      if (!keep || !messages.length) messages = [aiMsg('Прошлая беседа не открылась: ' + ((e && e.message) || 'неизвестная причина'))];
    }
  }

  /* Место листания держим только в памяти этой сессии. На устройстве лежит
     лишь последняя показанная порция беседы, старшие сообщения всегда
     читаются у службы. */
  /* Тихо сверяем самую свежую часть беседы: если появилось новое —
     дописываем только его. Уже показанное не перерисовываем: так не
     перезагружаются проигрыватели и не сбивается место чтения. */
  async function refreshNewest(d) {
    try {
      /* Сверяем от текущего времени: страница с прежней отметкой (из момента
         открытия) заканчивалась на ней и не содержала только что показанного
         обмена — и показ пересобирался без своего сообщения с идущим ответом.
         Размер сверки не больше показанного окна: иначе свежая порция тихо
         расширяла бы показ за выбранное число строк. */
      const r = await readPage(d.chatId, 1, Math.max(1, Math.min(HIST_SIZE, Number(showRows) || HIST_SIZE)));
      if (currentId !== d.id) return;
      /* Служба сказала, есть ли записи старше показанной порции: по её слову
         живёт кнопка «Загрузить ещё». Старше мы ещё не листали (histPage 1) —
         значит её ответ и есть правда про глубину. */
      if (histPage <= 1) histHasMore = !!r.hasMore;
      const fresh = r.list || [];
      if (!fresh.length) return;
      const merged = mergeFresh(messages, fresh);
      const same = merged.length === messages.length
        && merged.every((m, i) => messages[i] && (m.messageId || '') === (messages[i].messageId || '') && m.role === messages[i].role);
      if (same) {
        /* Состав тот же — остаётся только дописать недополученный ответ. */
        /* В уже показанное сообщение дописываем то, что служба выложила
           позже: текст ответа, его файл и вложения. */
        const later = toUi(fresh, messages);
        later.forEach((fm) => {
          const cur = messages.filter((x) => x.id === fm.id)[0];
          if (!cur || cur === fm) return;
          const got = (fm.asset && fm.asset !== cur.asset)
            || (fm.text && (!String(cur.text || '').trim() || cur.draft))
            || (fm.attachments && fm.attachments.length && !(cur.attachments && cur.attachments.length))
            || (fm.blocks && fm.blocks.length && !(cur.blocks && cur.blocks.length));
          /* Отметку «служба закрыла обмен» переносим всегда — даже когда
             нового текста нет. Иначе закрытый ответ после перезагрузки
             оставался бы идущим, и страница следила бы за ним без конца. */
          const closed = (fm.over && !cur.over) || (fm.canceled && !cur.canceled)
            || (Number(fm.answerTime || 0) > 0 && !Number(cur.answerTime || 0));
          if (!got && !closed) return;
          patch(cur.id, (x) => {
            if (fm.over && !x.over) x.over = true;
            if (fm.canceled && !x.canceled) x.canceled = true;
            if (Number(fm.answerTime || 0) && !Number(x.answerTime || 0)) x.answerTime = Number(fm.answerTime);
            if (fm.asset && fm.asset !== x.asset) x.asset = fm.asset;
            if (fm.text && (x.draft || !String(x.text || '').trim())) { x.text = fm.text; x.draft = false; }
            if (fm.attachments && fm.attachments.length && !(x.attachments && x.attachments.length)) x.attachments = fm.attachments;
            if (fm.blocks && fm.blocks.length && !(x.blocks && x.blocks.length)) x.blocks = fm.blocks;
            if (fm.steps && (!x.steps || x.draft)) x.steps = fm.steps;
            x.enriched = !!(x.blocks && x.blocks.length);
            if (x.asset && !String(x.text || '').trim() && !(x.blocks && x.blocks.length)) {
              /* Отменённый службой ответ обратно в «живой вид» не поднимаем. */
              x.status = x.canceled ? 'stopped' : 'loading';
              x.note = x.canceled ? 'Ответ отменён' : '';
            }
            /* Текст уже показан, а ждать больше нечего — убираем надпись
               «готовится»: иначе она оставалась под готовым ответом. */
            if (String(x.text || '').trim() && (x.enriched || !x.asset)) { x.status = 'done'; x.note = ''; }
            /* Обмен закрыт, а текста нет: над ответом больше не работают.
               Файл ответа обещан — забираем текст; файла нет — показываем
               пустое место честно, без бесконечного «Обдумываю…». */
            if (x.over && !String(x.text || '').trim() && !(x.blocks && x.blocks.length)) {
              if (x.asset && !x.enriched) { x.status = 'loading'; x.note = ''; }
              else { x.status = x.canceled ? 'stopped' : 'gone'; x.note = x.canceled ? 'Ответ отменён' : 'Ответ не сохранился в беседе'; }
            }
          }, false);
        });
        /* Страховка на случай, когда сверить по номерам не удалось: служба
           уже закрыла последний ответ — закрываем и у себя. */
        const ft = fresh[fresh.length - 1];
        const mt = messages[messages.length - 1];
        if (ft && mt && mt.role !== 'user' && ft.role !== 'user' && !mt.over
            && (Number(ft.answerTime || 0) > 0 || ft.canceled)) {
          patch(mt.id, (x) => {
            x.over = true;
            if (Number(ft.answerTime || 0) && !Number(x.answerTime || 0)) x.answerTime = Number(ft.answerTime);
            if (ft.canceled) x.canceled = true;
            if (!String(x.text || '').trim() && !(x.blocks && x.blocks.length)) {
              if (x.asset && !x.enriched) { x.status = 'loading'; x.note = ''; }
              else { x.status = x.canceled ? 'stopped' : 'gone'; x.note = x.canceled ? 'Ответ отменён' : 'Ответ не сохранился в беседе'; }
            }
          }, false);
        }
        const tail = messages.filter((m) => m.role === 'ai' && m.asset
          && (!String(m.text || '').trim() || !m.enriched));
        if (tail.length) await fillAnswers(tail);
        if (currentId !== d.id) return;
        storeMsgs(d, messages);
        /* Ответ ещё не пришёл — значит служба выложит его позже.
           Продолжаем за ним присматривать, сколько бы это ни заняло. */
        if (pendingAnswers().length || freshEmptyTail()) watchTail(d);
        return;
      }
      const atBottom = stickBottom;
      const next = toUi(merged, messages);
      /* Пока свой вопрос с ответом ещё в работе, показ только дополняем:
         свежая порция беседы может ещё не содержать их — и тогда они
         исчезли бы с экрана сами, без всякой перезагрузки. */
      /* Наш вопрос с идущим ответом держим на экране всегда: свежая порция
         беседы может ещё их не содержать. Если они в ней уже есть, ничего не
         добавляется — прежнее условие «только пока пишется» здесь было лишним. */
      keepLocalTail(next);
      /* Ответы читаем только у новых сообщений: у показанных всё уже есть. */
      const missing = next.filter((m) => m.role === 'ai' && m.asset && !m.enriched);
      messages = next;
    tailFresh = true;
      if (missing.length) await fillAnswers(missing);
      await tick();
      storeMsgs(d, messages);
      if (atBottom && !answerGoing()) scrollDown();
    } catch (e) { /* не вышло — остаётся то, что показано */ }
  }

  /* Сводим переписку из аккаунта с тем, что уже на экране. Свои сообщения
     (у них нет номера от службы) узнаём по роли и тексту: в аккаунте они
     лежат с номерами и с готовыми файлами ответов, поэтому показываем
     версию оттуда и не задваиваем. */
  function mergeFresh(mine, fresh) {
    const list = fresh || [];
    const ids = {};
    list.forEach((m) => { if (m.messageId) ids[m.messageId] = 1; });
    const older = mine.filter((m) => m.messageId && !ids[m.messageId]);
    const local = mine.filter((m) => !m.messageId);
    const taken = list.map(() => false);
    const at = local.map(() => -1);      /* >=0 — своё сообщение нашлось в беседе */
    const place = local.map(() => -1);   /* >=0 — поставить сразу после реплики беседы с этим номером */
    local.forEach((m, i) => {
      if (m.role !== 'user') return;
      const t = String(m.text || '').trim();
      if (!t) return;
      /* Ищем с конца: у повторов («продолжай», «дальше») своё сообщение должно
         сойтись с самой свежей его копией в беседе, а не с прежней — иначе
         ответ привязывался бы не к тому вопросу и лента переставлялась. */
      for (let k = list.length - 1; k >= 0; k--) {
        if (taken[k] || list[k].role !== 'user') continue;
        if (String(list[k].text || '').trim() !== t) continue;
        taken[k] = true;
        at[i] = k;
        return;
      }
    });
    /* Ответ идёт сразу за своим сообщением: если в беседе он уже есть —
       показываем его, там и файлы ответа. */
    local.forEach((m, i) => {
      if (m.role !== 'ai') return;
      const prev = at[i - 1];
      if (prev === undefined || prev < 0) return;
      const next = list[prev + 1];
      if (next && next.role === 'ai') {
        /* В аккаунте этот ответ может быть ещё пустым: то, что уже пришло
           потоком, не теряем — иначе живой ответ пропадал бы с экрана. */
        if (String(m.text || '').trim() && !String(next.text || '').trim()) next.text = m.text;
        if (m.blocks && m.blocks.length && !(next.blocks && next.blocks.length)) next.blocks = m.blocks;
        if (m.attachments && m.attachments.length && !(next.attachments && next.attachments.length)) next.attachments = m.attachments;
        if (m.steps && !next.steps) next.steps = m.steps;
        /* События ответа переносим вместе с лентой: из них она собирается,
           когда сообщение перестраивается (например, после сверки с беседой). */
        if (m.events && m.events.length && !(next.events && next.events.length)) next.events = m.events;
        /* Раскрытые блоки размышления переносим вместе с лентой: иначе при
           пересборке реплики по беседе они снова сжимались. */
        if (m.thinkParts && !next.thinkParts) next.thinkParts = m.thinkParts;
        if (m.docModify) next.docModify = true;
        if (m.meituModify) next.meituModify = true;
        /* Считаем реплику найденной всегда: иначе она попадёт в список
           ещё раз рядом с версией из аккаунта и ответ задвоится. */
        at[i] = prev + 1;
        return;
      }
      /* Ответа в беседе ещё нет: свою реплику ставим сразу за своим
         вопросом, а не в конец ленты — иначе два вопроса вставали рядом,
         а ответ уезжал далеко вниз. */
      place[i] = prev;
    });
    /* Свои реплики, которым в беседе места не нашлось (приветствие и любой
       местный текст), возвращаем туда же, где они и стояли. Иначе после
       сверки с беседой приветствие уезжало в конец и оказывалось позже
       ответа — а ещё перекрывало собой «самый свежий ответ», из-за чего тот
       перестал дожидаться. */
    /* Сборка: реплики беседы по порядку, а сразу за каждой — свои, что к ней
       встали. Так ответ не отрывается от своего вопроса. */
    const afterAt = {};
    local.forEach((m, i) => {
      if (place[i] < 0) return;
      if (!afterAt[place[i]]) afterAt[place[i]] = [];
      afterAt[place[i]].push(m);
    });
    const merged = [];
    for (let k = 0; k < list.length; k++) {
      merged.push(list[k]);
      const own = afterAt[k];
      if (own) for (const m of own) merged.push(m);
    }
    let firstAnchor = -1;
    local.forEach((m, i) => { if (at[i] >= 0 && firstAnchor < 0) firstAnchor = i; });
    const before = [];
    const after = [];
    local.forEach((m, i) => {
      if (at[i] >= 0 || place[i] >= 0) return;
      const kept = (m.role === 'ai' && !String(m.text || '').trim()) ? Object.assign({}, m, { wait: true, text: '' }) : m;
      if (firstAnchor < 0 || i < firstAnchor) before.push(kept);
      else after.push(kept);
    });
    return older.concat(before, merged, after);
  }

  let recheckTimer = 0;
  let recheckId = '';
  let recheckTries = 0;

  /* Ответ, который ещё не показан целиком: у него либо нет текста, либо не
     подтянулись его файлы. Именно за ним и следим. */
  function pendingTail() {
    /* Как в официальном клиенте: недописанным считаем только САМЫЙ последний
       ответ беседы и только пока у него нет времени окончания. Остановленный
       ответ служба закрывает — время окончания появляется, — и после
       перезагрузки он уже не выглядит как идущий. */
    const m = tailAi();
    if (!m) return null;
    if (m.canceled || m.over) return null;
    if (stoppedLocally(m.messageId)) return null;
    if (Number(m.answerTime || 0) > 0) return null;
    /* Ответ, остановленный где-то ещё, служба больше не пишет: признак «идёт»
       держим только у совсем свежей реплики либо когда служба прямо сказала,
       что работа продолжается. Иначе после перезагрузки читателя тянуло
       к давно остановленному сообщению. */
    if (svcSaysClosed() && m.created && (Date.now() - m.created) > 3 * 60 * 1000) return null;
    if (String(m.text || '').trim() || (m.blocks && m.blocks.length)) return (m.asset && !m.enriched) ? m : null;
    return m;
  }

  /* Последний ответ ещё НЕ закрыт службой: у него нет времени окончания и он
     не помечен отменённым. Это и есть правило официального клиента для
     «обмен ещё идёт» — по нему видно, нужно ли продолжать присмотр.
     Отличается от pendingTail() тем, что не зависит от того, показан ли уже
     текст или файлы ответа. */
  function tailOpen() {
    const m = tailAi();
    if (!m) return null;
    if (m.canceled || m.over) return null;
    if (stoppedLocally(m.messageId)) return null;
    if (Number(m.answerTime || 0) > 0) return null;
    if (svcSaysClosed() && m.created && (Date.now() - m.created) > 3 * 60 * 1000) return null;
    return m;
  }

  /* Оборванный ответ снова показываем ЖИВЫМ — как это делает сам клиент,
     когда возвращаешься в беседу: точки, «Обдумываю…» с идущими секундами
     и кнопка «Остановить», а не безликое «Ответ ещё готовится…» с кнопкой
     отправки. Заодно заново привязываемся к тому же ответу: служба отдаёт
     его ещё раз и продолжает с того же места. */
  function liveTakeOver(d) {
    if (demo || !d || !d.chatId) return false;
    /* После перезагрузки живой вид не надеваем: он включал кнопку «Остановить»,
       писал «Ошибка генерации» и красную отметку там, где ответ уже закончен.
       Живой вид — только для ответа, который мы начали на этой же странице. */
    /* Оборванный ответ — это ответ, который служба ещё пишет: показываем его
       живым и так же, и после обновления страницы. Нового вопроса при этом
       не появляется: привязка идёт по номерам самого ответа. */
    if (busy || stream) return false;        /* ответ уже ведётся живьём */
    const m = pendingTail();
    if (!m) return false;
    /* Ответ служба уже закрыла (время окончания или отмена) — живой вид
       ему не надеваем: именно из-за этого после перезагрузки висело
       бесконечное «Обдумываю…» с кнопкой «Остановить». */
    if (m.over) return false;
    /* Берём на себя только тот ответ, которого на экране ещё нет: если
       текст уже показан, живой вид ему только помешает. */
    if (String(m.text || '').trim() || (m.blocks && m.blocks.length)) return false;
    const last = messages[messages.length - 1];
    if (last && last.role === 'user') return false;   /* ждём не ответ, а вопрос */
    busy = true;
    gotText = false;
    stickBottom = nearBottom();
    beginRecoverLook(m.id);
    syncCurrent();
    dbg('живой вид:беру оборванный ответ', m.id);
    finishAfterReload(d, m.id);
    /* Живой вид сам ничего не выясняет: без присмотра страница замирала бы
       на «Обдумываю…» даже когда служба уже закрыла обмен. Присмотр доводит
       ответ до конца и тихо снимает живой вид. */
    watchTail(d, true);
    return true;
  }

  /* Присмотр за хвостом беседы. Правило одно: ответ жив, пока служба не
     закрыла обмен. Пока обмена не закрыто, время от времени заглядываем в
     беседу и прямо спрашиваем службу; как только она закрыла — присмотр
     заканчивается сам. Ни числа попыток, ни брошенных кругов здесь нет. */
  function watchTail(d, force) {
    if (!d || !d.chatId || demo) return;
    const token = d.id;
    /* Жив ли ответ: у последней реплики нет отметки о закрытии обмена либо
       служба ещё не завела ответ на мой вопрос. */
    const alive = () => !!tailOpen() || !!freshEmptyTail();
    if (force) { clearTimeout(recheckTimer); recheckTimer = 0; recheckId = ''; recheckTries = 0; }
    if (recheckTimer) return;
    if (!alive()) return;
    /* Очень старый пустой ответ: служба его уже не допишет — закрываем
       спокойно, без вечных повторных загрузок. */
    const gone = pendingTail();
    if (gone && isGone(gone) && !busy && !stream) { restTail(gone); return; }
    /* Ответ пишется, а на экране только надпись «готовится»: показываем его
       живым и даём кнопку «Остановить». Дальше присмотр ведёт живой вид. */
    if (liveTakeOver(d)) return;
    if (recheckId !== token) { recheckId = token; recheckTries = 0; }
      if (!lockChat && d.chatId) holdLock(d.chatId);
    const step = () => {
      recheckTimer = 0;
      if (currentId !== token) return;
      /* Пока пишет наш собственный поток, заглядывать незачем — он сам
         сообщит об окончании. */
      if (stream) { recheckTimer = setTimeout(step, 5000); return; }
      if (!alive()) { restLiveView(); return; }
      recheckTries++;
      memNote('присмотр');
      dbg('присмотр:шаг', { круг: recheckTries, жив: alive() });
      /* Заглядываем в саму беседу: служба выкладывает туда текст, файлы и
         отметку о том, что обмен закрыт. */
      refreshNewest(d).then(() => {
        if (currentId !== token) return;
        if (!alive()) { restLiveView(); return; }
        const t = pendingTail();
        if (t && isGone(t) && !busy && !stream) { restTail(t); return; }
        /* И прямо спрашиваем службу: она одна знает, живой ли ответ. */
        return askTailSvc(d).catch(() => null).then((s) => {
          if (currentId !== token) return;
          if (s && s.ok && !s.running && !s.done) { settleTail(); return; }
          if (!alive()) { restLiveView(); return; }
          recheckTimer = setTimeout(step, recheckTries < 12 ? 6000 : 12000);
        });
      }).catch(() => {
        if (currentId === token) recheckTimer = setTimeout(step, 12000);
      });
    };
    recheckTimer = setTimeout(step, 3000);
  }

  /* Очень старый пустой ответ: служба его уже не допишет, но и ругаться
     нельзя — ни красной отметки в списке, ни вечных повторных загрузок.
     Закрываем его спокойно, с понятной подсказкой. */
  function restTail(m) {
    if (!m) return;
    /* Ответ ведётся у нас живьём (идёт поток): закрывать его нельзя — он
       дописывается прямо сейчас, и пометка «не сохранилась» была бы ложью.
       Его доведёт до конца сам поток. */
    if (busy || stream) return;
    patch(m.id, (x) => {
      if (String(x.text || '').trim() || (x.blocks && x.blocks.length)) { x.status = 'done'; x.note = ''; return; }
      /* Слов нет — о них скажет общая пометка noteFor(); своей подсказки
         «задайте вопрос ещё раз» этому ответу не нужно. */
      x.status = 'done';
      x.note = '';
      x.steps = closeSteps(x.steps);
    }, false);
  }

  /* Если ответ так и не пришёл за всё время наблюдения, показываем честный
     итог вместо бесконечного «готовится»: текст, если он уже есть, и
     понятную подсказку, если текста нет вовсе. */
  function settleTail() {
    const m = pendingTail();
    if (!m) return;
    patch(m.id, (x) => {
      if (String(x.text || '').trim() || (x.blocks && x.blocks.length)) { x.status = 'done'; x.note = ''; return; }
      if (!isGone(m)) {
        /* Совсем недавно начат — значит, служба просто долго пишет.
           Пугающую ошибку не показываем, беседу не помечаем сбоем. */
        x.status = 'waiting';
        x.note = 'Ответ всё ещё готовится — служба пишет его прямо сейчас';
        return;
      }
      x.status = 'failed';
      x.note = (lastFailText ? 'Служба сообщила: «' + lastFailText + '». ' : '') + 'Ответ не пришёл — нажмите «Повторить отправку» под ответом';
      x.steps = closeSteps(x.steps);
    }, false);
  }

  /* Что о последнем ответе говорит сама служба: идёт он ещё или уже закончен. */
  /* Официальное слово службы об этой беседе: идёт ли ещё работа над ответом.
     Ответ, остановленный где-то ещё (в родном клиенте), служба больше не
     пишет — и мы не должны считать его незаконченным. */
  let svcRun = { at: 0, running: false, state: '' };
  function svcRunningNow() {
    /* Свежее (в пределах минуты) подтверждение службы, что обмен ещё идёт. */
    return !!svcRun.running && (Date.now() - svcRun.at) < 60 * 1000;
  }
  /* Служба прямо сказала, что над ответом больше не работает. Пока такого
     слова нет — молчание за отказ не считаем: иначе долгий ответ после
     перезагрузки выглядел бы остановленным. */
  function svcSaysClosed() {
    return !!svcRun.at && (Date.now() - svcRun.at) < 60 * 1000 && !svcRun.running;
  }
  function askTailSvc(d) {
    if (demo || !d || !d.chatId) return Promise.resolve(null);
    return api.agentAnswerState(d.chatId).then((s) => {
      if (s && s.ok) svcRun = { at: Date.now(), running: !!s.running, state: String(s.state || '') };
      return s;
    }).catch(() => null);
  }

  /* Держим вид у низа, пока свежая часть беседы догружается и пока идёт
     незаконченный ответ: иначе позицию перебивает сохранённое место чтения
     и читателя бросает к старому сообщению. Удержание снимается само через
     некоторое время и сразу — как только читатель взялся листать сам. */
  /* Слежка за лентой — по образцу официального клиента. Внизу ли читатель,
     решает накопленное движение вверх (а не одно событие), а каждое изменение
     ленты, пока читатель внизу, немедленно возвращает вид к низу. Именно это
     удерживает последние сообщения на экране при подгрузке переписки. */
  let logWatch = null, logWatchEl = $state(null);
  let logLastTop = 0, logUpAcc = 0, logLastH = 0;
  let logOpenAt = 0, logExAt = 0;
  /* Место прокрутки ленты меняем только через местную ссылку. Прямое обращение
     к самому узлу Svelte принимает за изменение состояния, снова запускает
     слежку за низом, а та заводит очередной таймер — от этого лента уходила
     в бесконечный круг. */
  function holdBottomNow() {
    const el = logEl;
    if (el) el.scrollTop = el.scrollHeight;
    virtBottom();
  }
  let lastEnterId = '';
  function nearLogBottom() {
    if (!logEl) return true;
    return (logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight) < 120;
  }
  /* Подключаем слежку к самой ленте. Ничего не прокручиваем: только слушаем. */
  function attachLogWatch() {
    if (!logEl || logWatchEl === logEl) return;
    if (logWatch && logWatch.disconnect) { try { logWatch.disconnect(); } catch (e) { /* уже отключён */ } }
    try { logEl.removeEventListener('scroll', onLogScroll); } catch (e) { /* окна ещё нет */ }
    logEl.addEventListener('scroll', onLogScroll, { passive: true });
    logWatchEl = logEl;
    try {
      logWatch = new MutationObserver(() => {
        if (!stickBottom || answerGoing()) return;
        requestAnimationFrame(holdBottomNow);
      });
      logWatch.observe(logEl, { childList: true, subtree: true, characterData: true });
    } catch (e) { logWatch = null; }
    logLastTop = logEl.scrollTop; logLastH = logEl.scrollHeight; logUpAcc = 0;
  }
  /* Вход в беседу (в том числе после перезагрузки) — держим низ. При обычной
     перерисовке ленты место читателя не трогаем: иначе подгрузка старых
     сообщений снова утаскивала вид к низу. */
  function watchLogBottom() {
    if (!logEl) return;
    try { if (typeof history !== 'undefined' && history.scrollRestoration) history.scrollRestoration = 'manual'; } catch (e) { /* не критично */ }
    const entered = lastEnterId !== currentId;
    lastEnterId = currentId;
    attachLogWatch();
    if (!entered && !nearLogBottom()) return;
    logOpenAt = Date.now();
    logUpAcc = 0;
    stickBottom = true;
    attemptScrollToBottom();
  }
  /* Короткая подстраховка на первые мгновения: пока лента ещё собирается,
     несколько раз доводим вид до низа (сами по себе изменения ленты тоже
     тянут вид вниз — см. слежку выше). */
  function attemptScrollToBottom() {
    /* Один таймер на все случаи: повторный заход только продлевает подстраховку,
       а не заводит второй круг вместе с первым. */
    if (bottomPin) clearInterval(bottomPin);
    let n = 0;
    bottomPin = setInterval(() => {
      n++;
      if (stickBottom && !answerGoing()) holdBottomNow();
      if (n >= 8) { clearInterval(bottomPin); bottomPin = 0; }
    }, 250);
  }
  function startBottomPin() { watchLogBottom(); }
  function stopBottomPin() { if (logEl) holdBottomNow(); }


  /* Пока ответ готовится, заглядываем в беседу время от времени:
     он появится сам, без перезагрузки страницы. */
  /* Служба закрыла обмен, а строка в памяти ещё считалась «открытой»:
     тихо возвращаем страницу в обычный вид — без красных отметок,
     без «Ошибка генерации» и без повторных загрузок переписки. */
  function restLiveView() {
    const t = tailAi();
    const empty = !!(t && t.role !== 'user' && !String(t.text || '').trim() && !(t.blocks && t.blocks.length));
    const closed = empty ? Number(t.answerTime || 0) * 1000 : 0;
    /* Служба закрыла обмен, за текстом заглядывали, а его так и нет:
       показываем пустое место честно — без «готовится» и без точек. */
    if (empty && closed && (Date.now() - closed) > 90 * 1000) {
      patch(t.id, (x) => {
        if (x.asset && !x.enriched) { x.status = 'loading'; x.note = ''; }
        else { x.status = x.canceled ? 'stopped' : 'gone'; x.note = x.canceled ? 'Ответ отменён' : 'Ответ не сохранился в беседе'; }
      }, false);
    }
    if (stream) return;   /* свой поток ещё пишет — не мешаем */
    if (recoverMid) endRecover();
    if (busy) { busy = false; syncCurrent(); }
  }

  /* «Поделиться»: открываем доступ к файлу, получаем публичную ссылку и сразу
     кладём её в буфер обмена. Ссылка открывается без пароля сайта; на самой
     странице есть предпросмотр и кнопка «Скачать», с которой тоже можно
     скопировать прямой адрес файла. */
  async function share(f, ctx) {
    if (!f || !f.doc_id) { say('У этого файла нет ссылки, которой можно поделиться'); return; }
    try {
      await api.fileShare(f.doc_id, true);
      const c = ctx || {};
      /* Номера беседы и ответа передаём вместе с файлом: по ним служба
         охотнее отдаёт адрес вложения, да и потом, когда подпись адреса
         выйдет, свежий адрес проще спросить по этим же номерам. */
      const s = await api.shareLink(Object.assign({}, f, {
        chatId: c.chatId || f.chatId || f.chat_id || '',
        queryId: c.queryId || f.queryId || f.query_id || ''
      }));
      if (!s || !s.url) { say('Ссылку собрать не вышло'); return; }
      let on = false;
      try { await navigator.clipboard.writeText(s.url); on = true; } catch (e) { on = false; }
      say((on ? 'Ссылка скопирована — откройте её кому нужно. ' : 'Ссылка: ') + s.url);
      try { window.open(s.url, '_blank', 'noopener'); } catch (e) { /* вкладку мог заслонить запрет всплывающих окон — ссылка уже скопирована */ }
    } catch (e) {
      say((e && e.message) || 'Поделиться не получилось');
    }
  }
  function pvShare() { if (pv) { const f = pv.cur || pv.items[pv.index]; if (f) share(f, pvCtx); } }

  /* Место чтения: запоминаем строку, которая перед глазами, и где её верх
     стоит в окне ленты. */
  function readSpot() {
    if (!logEl) return null;
    /* Якорь — первая строка, которая начинается в окне ленты (или ниже).
       Тогда строка над ней может расти вверх: её низ остаётся на месте, а
       всё, что ниже читателя, растёт вниз. */
    let id = '';
    const box = logEl.getBoundingClientRect();
    const list = logEl.querySelectorAll('.msg[data-mid]');
    for (let i = 0; i < list.length; i++) {
      if (list[i].getBoundingClientRect().top >= box.top - 2) { id = list[i].getAttribute('data-mid') || ''; break; }
    }
    if (!id) id = topVisibleId();
    if (!id) return null;
    const el = logEl.querySelector('[data-mid="' + id + '"]');
    if (!el) return null;
    return { id: id, off: el.getBoundingClientRect().top - logEl.getBoundingClientRect().top, at: Date.now() };
  }

  /* Возвращаем эту строку на то же место экрана. В «оконном» показе место
     берём из раскладки самого окна: строки выше видимых ещё не мерены и стоят
     по средней высоте, а в разметке их и вовсе нет — по одному лишь месту в
     разметке прежнюю позицию не вернуть. */
  function placeSpot(sp) {
    if (!logEl || !sp) return;
    /* Читатель сам взялся листать после того, как мы запомнили место, —
       больше его не держим. Нажатие на саму кнопку «Загрузить ещё» тоже
       помечается как касание, но оно было до запоминания, и ему не верим. */
    if (sp.at && logUserAt > sp.at) { pendingSpot = null; return; }
    /* Строка на экране — сверяемся по ней самой: только так видно настоящее
       место с учётом того, что строки над ней уже померены. */
    const now = logEl.querySelector('[data-mid="' + sp.id + '"]');
    if (now) {
      const d = now.getBoundingClientRect().top - logEl.getBoundingClientRect().top - sp.off;
      if (Math.abs(d) > 1) logEl.scrollTop += d;
      return;
    }
    /* Строки нет в разметке (окно её ещё не нарисовало) — считаем по
       раскладке окна: строки выше видимых стоят по средней высоте. */
    if (vOn) {
      const i = messages.findIndex((m) => m && m.id === sp.id);
      if (i >= 0) {
        try {
          const it = $vz.getMeasurements()[i];
          if (it && it.key === sp.id) {
            const want = Math.max(0, it.start - aboveH - sp.off);
            if (Math.abs(logEl.scrollTop - want) > 0.5) logEl.scrollTop = want;
          }
        } catch (e) { /* необязательно */ }
      }
    }
  }

  /* Место чтения, которое удерживаем прямо сейчас: подгрузка старых и
     переключение «оконного» показа идут вместе, и якорь у них один. */
  let pendingSpot = null;
  /* Где читатель стоит сейчас: строка у верхнего края ленты и её место.
     Пока строки над ней подрастают, держим её на месте — тогда то, что выше
     читателя, растёт вверх, а то, что ниже, — вниз, как он и просил. */
  let keepSpot = null;
  let keepAt = 0;
  function holdResize() {
    if (!logEl) return;
    const sp = pendingSpot || keepSpot;
    if (!sp) return;
    /* У самого низа читатель держится за низ — там своя слежка, не мешаем ей. */
    if (stickBottom && nearLogBottom()) return;
    /* Читатель сам листает — не мешаем ему. */
    if (Date.now() - logUserAt < 250) return;
    /* Свежесть места здесь уже проверена по времени, поэтому отметку ручной
       прокрутки не сверяем — иначе одна случайная прокрутка колесом
       навсегда закрывала бы удержание. */
    placeSpot({ id: sp.id, off: sp.off, at: 0 });
  }
  function keepReading() {
    /* Пока идёт удержание после подгрузки, место уже запомнено — не читаем
       его заново: промежуточные поправки давали бы накопленный сдвиг. */
    if (pendingSpot) return;
    const now = Date.now();
    if (now - keepAt < 80) return;
    keepAt = now;
    const sp = readSpot();
    if (sp) keepSpot = sp;
  }

  /* Держим строку на месте несколько раз подряд: высоты строк устаиваются не
     сразу (картинки, развёрнутые «Размышления», дочитанные ответы). */
  let spotRaf = 0;
  function settleSpot(sp) {
    if (!sp) return;
    pendingSpot = sp;
    keepSpot = sp;
    const until = Date.now() + 1500;
    placeSpot(sp);
    if (spotRaf) { try { cancelAnimationFrame(spotRaf); } catch (e) { /* необязательно */ } spotRaf = 0; }
    /* Держим строку на месте каждый кадр, пока устаиваются высоты строк.
       Именно каждый кадр, а не по таймеру: поправка до отрисовки не видна, а
       поправки по таймеру читатель видел как рывки-тряску. */
    const step = () => {
      spotRaf = 0;
      if (pendingSpot !== sp) return;
      if (Date.now() > until) { pendingSpot = null; return; }
      placeSpot(sp);
      spotRaf = requestAnimationFrame(step);
    };
    spotRaf = requestAnimationFrame(step);
  }

  /* Запоминаем место чтения: держимся за первое видимое сообщение и после
     подстановки старых возвращаем его на то же место на экране. */
  function captureAnchor(id) {
    if (!logEl || !id) return null;
    const el = logEl.querySelector('[data-mid="' + id + '"]');
    if (!el) return null;
    const box = logEl.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const visible = r.bottom > box.top + 2 && r.top < box.bottom - 2;
    const top = r.top;
    return () => {
      if (!visible || !logEl || !el.isConnected) return;
      const box = logEl;
      const d = el.getBoundingClientRect().top - top;
      if (d && box) box.scrollTop += d;
    };
  }

  /* Ставим порцию старых строк на место и удерживаем место чтения. Строки
     встают сразу, а ответы (текст и файлы) подставляются в них по мере
     чтения — как в официальной ленте. */
  async function placeOlder(d, older, anchorId, filled) {
    const spot = readSpot();
    const fix = spot ? null : captureAnchor(anchorId || (messages.length ? messages[0].id : ''));
    messages = uniqRows(older.concat(messages));
    await tick();
    if (spot) settleSpot(spot);
    if (fix) fix();
    /* И ещё раз на следующем кадре: высоты строк устаиваются чуть позже,
       так место чтения закрепляется точно и лента не дёргается. */
    requestAnimationFrame(() => { if (fix) fix(); });
    storeMsgs(d, messages);
    memNote('порция');
    /* filled — у порции уже есть хозяин: либо её прочитали перед показом, либо
       чтение вот-вот начнёт сам вызвавший. Второй раз ту же порцию не читаем:
       раньше её читали и здесь, и рядом — вдвое больше запросов и вдвое
       дольше ожидание. */
    if (!filled && (older.some((m) => m.role === 'ai' && m.asset && !m.enriched)
        || older.some((m) => (m.attachments || []).some((a) => a && !a.preview)))) {
      prefill(older).then(() => { storeMsgs(d, messages); }).catch(() => {});
    }
  }

  /* Тихая доготовка следующей порции: пока читатель смотрит эту, файлы ответов
     следующей ложатся в копию на устройстве. Тогда следующий шаг — почти
     мгновенный, а в хранилище мы не ходим повторно. Файлы при этом не
     разбираем: разбор идёт потом, когда ответ и впрямь показывается. */
  let warmBusy = false;
  function warmNext() {
    if (demo || warmBusy || busy || !histHasMore) return;
    const p = histPrefetch;
    if (!p || !p.list || !p.list.length) return;
    const need = p.list.filter((m) => m && m.role === 'ai' && m.asset && !readDone.has(m.asset));
    if (!need.length) return;
    warmBusy = true;
    inBatches(need, WIDE_READ, (m) => api.warmAnswerCopy(m.asset).catch(() => null))
      .then(() => {
        warmBusy = false;
        /* Одна порция доготовлена — тихо берёмся за следующую: пока читатель
           смотрит эту, файлы той, что за ней, ложатся на устройство. */
        const q = histPrefetch;
        if (q && q.chatId) {
          const dd = dialogs.filter((x) => x.id === q.dialogId)[0];
          if (dd) warmAhead(dd, q.page);
        }
      })
      .catch(() => { warmBusy = false; });
  }

  /* Доготовка на две порции вперёд: файлы ответов следующих порций ложатся в
     копию на устройстве заранее. Тогда листание вверх остаётся мгновенным и
     на втором шаге — а в хранилище мы за тем же файлом не ходим повторно.
     Глубже двух порций не заходим: незачем тянуть всю беседу. */
  let warmAheadKey = '';
  let warmAheadAt = 0;
  function warmAhead(d, fromPage) {
    if (demo || busy || !d || !d.chatId || !histHasMore) return;
    const key = d.chatId + '#' + fromPage;
    if (warmAheadKey === key) return;
    if (Date.now() - warmAheadAt < 3000) return;
    warmAheadKey = key;
    warmAheadAt = Date.now();
    (async () => {
      let page = fromPage;
      for (let k = 0; k < 2; k++) {
        page++;
        let r = null;
        try { r = await readPage(d.chatId, page, histStep, histCreate); } catch (e) { return; }
        if (currentId !== d.id) return;
        const list = toUi((r && r.list) || []);
        const need = list.filter((m) => m && m.role === 'ai' && m.asset && !readDone.has(m.asset));
        if (need.length) {
          try { await inBatches(need, WIDE_READ, (m) => api.warmAnswerCopy(m.asset).catch(() => null)); } catch (e) { /* пусто */ }
        }
        if (!r || !r.hasMore || !list.length) return;
      }
    })().catch(() => {});
  }

  /* Кнопка «Загрузить ещё» у начала ленты: старые сообщения подаём только
     по просьбе читателя. Сначала пробуем свой слепок — из уже полученных
     записей порция встаёт мгновенно; если слепок исчерпан, берём следующую
     страницу у службы. */
  async function loadOlder() {
    const tOlder = performance.now();
    if (demo || histBusy || !histHasMore || !logEl) return;
    const d = dialogs.filter((x) => x.id === currentId)[0];
    if (!d) return;
    /* Занятыми помечаем себя до ожидания: пока порция идёт, кнопка больше
       не запускает подгрузку. */
    histBusy = true;
    const anchorId = messages.length ? messages[0].id : '';
    try {
      /* Старшие записи читаем у службы — тем же порядком, что и открытие
         беседы. Копии беседы на устройстве больше нет. */
      if (!d.chatId) { histHasMore = false; return; }
      /* Пометку «беседа из аккаунта» могло не донести прошлое сохранение —
         для чтения старых сообщений достаточно самого номера беседы. */
      if (!d.remote) d.remote = true;
      const page = histPage + 1;
      /* Граница переписки — та же, что при входе в беседу («сейчас»), а
         дальность задаётся номером страницы: так порции идут строго одна за
         другой, без пропусков. */
      const mine = histPrefetch && histPrefetch.chatId === d.chatId && histPrefetch.dialogId === d.id && histPrefetch.page === page ? histPrefetch : null;
      /* Порция уже в пути: второй раз не просим, а дожидаемся этой же. */
      if (mine && mine.busy) {
        /* Порция уже в пути. Дожидаемся именно её: раньше ожидание обрывалось
           через четыре секунды, и следом уходил второй запрос — читатель ждал
           два ответа службы подряд вместо одного. Свой срок оставляем только
           как страховку от молчания службы. */
        if (mine.promise) {
          try {
            await Promise.race([mine.promise, new Promise((z) => setTimeout(z, 30000))]);
          } catch (e) { /* ниже попросим заново */ }
        }
        await tick();
        if (currentId !== d.id) return;
      }
      let list, hasMore;
      if (mine && mine.list) {
        list = mine.list;
        hasMore = !!mine.hasMore;
        histPrefetch = null;
      } else {
        const r = await readPage(d.chatId, page, histStep, histCreate);
        if (currentId !== d.id) return;
        list = toUi(r.list);
        hasMore = !!r.hasMore;
      }
      /* Одна порция — один запрос (десять сообщений, как в официальной ленте),
         поэтому второй запрос подряд не нужен: он только удваивал ожидание. */
      if (!list.length) { histHasMore = false; return; }
      histPage = page;
      histHasMore = hasMore;
      const older = dropKnown(list);
      if (!older.length) return;
      if (currentId !== d.id) return;
      /* Как порция встанет на экран, решает выбранный режим. Раньше здесь
         стояло общее чтение файлов ответов ПЕРЕД показом, и оно выполнялось
         в обоих режимах: «сразу» ничем не отличалось от «целиком» — строки
         всегда вставали уже прочитанными, и разницы между режимами читатель
         не видел вовсе. Теперь файлы ответов читает только режим «целиком»;
         в режиме «сразу» строки встают сразу после ответа службы, а файлы
         ответов и вложения доезжают в них следом. */
      if (partialLoad) {
        /* «Сразу»: сперва строки на экране, потом их содержимое. Показ ни на
           мгновение не ждёт чтения: сообщения проявляются по мере готовности. */
        if (currentId !== d.id) return;
        await placeOlder(d, older, anchorId, true);
        if (histHasMore) scheduleOlder(d);
        api.mark('старые:порция на экране', performance.now() - tOlder, { реплик: older.length, страница: page, показ: 'сразу' });
        fillListWhole(older).then(() => {
          if (currentId === d.id) { storeMsgs(d, messages); warmNext(); }
        }).catch(() => {});
      } else {
        /* «Целиком»: сперва дочитываем файлы всех ответов и вложения, и только
           потом ставим строки одним куском. */
        await fillListWhole(older);
        if (currentId !== d.id) return;
        await placeOlder(d, older, anchorId, true);
        if (histHasMore) scheduleOlder(d);
        api.mark('старые:порция на экране', performance.now() - tOlder, { реплик: older.length, страница: page, показ: 'целиком' });
        warmNext();
      }
    } catch (e) {
      /* Связь подвела — кнопку не убираем: пусть читатель попробует снова.
         Спрятав её здесь, мы лишали бы его старых сообщений до перезагрузки. */
      histPrefetch = null;
    } finally {
      histBusy = false;
    }
  }

  /* Сливаем список без двойников: у каждой строки свой ключ, и две строки
     с одним ключом — это всегда одна и та же реплика, пришедшая дважды.
     Место оставляем первое (порядок беседы не меняем), а из пары берём ту
     запись, где больше содержимого: так готовая реплика не подменяется
     пустой. */
  function uniqRows(list) {
    const rich = (m) => {
      let n = 0;
      if (m) {
        n += String(m.text || '').length;
        if (m.blocks && m.blocks.length) n += 200 * m.blocks.length;
        if (m.attachments && m.attachments.length) n += 200 * m.attachments.length;
        if (m.enriched) n += 100;
        if (m.messageId) n += 10;
      }
      return n;
    };
    const pos = Object.create(null);
    const out = [];
    (list || []).forEach((m) => {
      if (!m) return;
      const k = m.id || '';
      if (!k) { out.push(m); return; }
      const i = pos[k];
      if (i === undefined) { pos[k] = out.length; out.push(m); return; }
      if (rich(m) > rich(out[i])) out[i] = m;
    });
    return out;
  }
  /* Оставляем только то, чего в беседе ещё нет. Сверяем и по номеру
     сообщения, и по самому тексту: служба может хранить несколько копий
     одного обмена, а показывать одну и ту же строку дважды незачем. */
  function dropKnown(list) {
    const ids = new Set();
    const keys = new Set();
    const stamps = new Set();
    messages.forEach((m) => {
      const c = Number(m.created || 0);
      if (c > 0) stamps.add(sameKey(m) + '@' + c);
    });
    messages.forEach((m) => {
      if (m.messageId) ids.add(m.messageId);
      /* Узнавать по тексту — только запасной путь, для сообщений без номера.
         Иначе второй такой же вопрос («продолжай») пропадал из старых порций
         вместе со своим ответом: его принимали за уже показанное. */
      else {
        const t = String(m.text || '').trim();
        if (t.length >= 8) keys.add(sameKey(m));
      }
    });
    return (list || []).filter((m) => {
      if (m.messageId) return !ids.has(m.messageId);
      const t = String(m.text || '').trim();
      if (t.length >= 8 && keys.has(sameKey(m))) return false;
      /* Запасной путь по отметке времени: у записи без номера хватает
         совпадения и текста, и времени. Так повторно пришедшая та же реплика
         (например, при переходе по «Моим сообщениям») не встаёт второй раз,
         а два разных вопроса с одинаковым текстом остаются оба: время у них
         разное. */
      const c = Number(m.created || 0);
      if (c > 0 && stamps.has(sameKey(m) + '@' + c)) return false;
      return true;
    });
  }

  /* Трогал ли читатель беседу сам. Нужно, чтобы подгрузка старых сообщений
     шла только по его прокрутке, а не сама собой: при обновлении страницы
     вид на миг оказывается у начала беседы, и автоподгрузка вытаскивала бы
     наверх старые записи, которых человек заново не просил. */
  let logUserAt = 0;
  function markLogUser() { logUserAt = Date.now(); }

  /* Колесо вверх — читатель уходит от низа: удержание низа отпускаем тут же,
     не дожидаясь, пока он отойдёт «достаточно далеко». */
  function onWheel(e) {
    markLogUser();
    if (mineHold) { clearInterval(mineHold); mineHold = 0; }
    if (e && e.deltaY < 0) stickBottom = false;
    else if (e && e.deltaY > 0 && logEl && (logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight) < 80) stickBottom = true;
  }

  function onLogScroll() {
    if (!logEl || demo) return;
    const top = logEl.scrollTop, h = logEl.scrollHeight, ch = logEl.clientHeight;
    /* Пока лента только собирается после входа в беседу, её собственные сдвиги
       (подстановка сохранённого места чтения, подгрузка переписки) за уход
       читателя не считаем — иначе удержание низа гасло, и вид застревал на
       старом сообщении. */
    if (Date.now() - logOpenAt < 2500 && (Date.now() - logUserAt) > 1500 && !answerGoing()) {
      stickBottom = true; holdBottomNow(); logLastTop = top; logLastH = h; logUpAcc = 0; keepReading(); return;
    }
    const up = logLastTop - top;          /* движение вверх с прошлого раза */
    const grew = h - logLastH;            /* лента подросла */
    const fromBottom = h - ch - top;      /* сколько до низа */
    const byHand = (Date.now() - logUserAt) < 3000;   /* это рука читателя */
    if (byHand && up > 0) logUpAcc += up; else if (!byHand || up < 0) logUpAcc = 0;
    /* Как в оригинале: у низа — держимся за низ; рукой вверх — сразу отпускаем.
       Раньше отпускание требовало «накопленного» движения без роста ленты, но
       живая лента растёт постоянно — и вид отбрасывало к низу, пока читатель
       не уходил достаточно далеко. */
    if (byHand && up > 2) stickBottom = false;        /* рукой вверх — отпускаем низ */
    else if (fromBottom < 60) stickBottom = true;     /* вернулись к низу — держимся */

    /* Старые сообщения здесь больше не заказываем: у начала ленты стоит
       кнопка «Загрузить ещё», и порцию подаёт она. Прокрутка только ведёт
       учёт движения — удержание низа работает как раньше. */
    logLastTop = top; logLastH = h;
    keepReading();
  }

  async function removeDialog(id, ev) {
    if (ev && ev.stopPropagation) ev.stopPropagation();
    const d = dialogs.filter((x) => x.id === id)[0];
    dialogs = dialogs.filter((x) => x.id !== id);
    /* Беседа уходит из аккаунта, но её оглавление ещё лежит у нас на
       устройстве: без этой памятки панель возвращала удалённую беседу
       при каждом обновлении страницы. */
    if (d && d.chatId && !demo) {
      /* Убранную беседу кладём в корзину: её номер и название остаются у нас,
         и её можно вернуть в любой срок. Памятка об удалении нужна, чтобы
         панель не возвращала её сама. */
      api.addToTrash(d.chatId, d.title);
      api.forgetChat(d.chatId);
      api.dropSavedChat(d.chatId);
      await api.aiDelete(d.chatId);
      refreshTrash();
    }
    saveChatListCopy();
    if (currentId === id) {
      closeStream();
      if (dialogs.length) openDialog(dialogs[0].id);
      else if (demo) { messages = []; currentId = ''; }
      else { messages = []; currentId = ''; startChat(); }
    }
  }

  /* Оглавление на устройстве держим в согласии с показанным списком:
     удалённые беседы в него больше не попадают. */
  function saveChatListCopy() {
    try {
      api.writeChatList(api.withoutDeletedChats(dialogs).filter((d) => d.chatId).map((d) => ({ chatId: d.chatId, title: d.title, at: d.at })));
    } catch (e) { /* копия — дело необязательное */ }
  }

  /* ---------- ответ ---------- */
  function closeStream() {
    stopQuietResume();
    stopQuietPull();
    if (stream) { stream.cancel(); stream = null; }
  }

  /* К низу подтягиваемся только если читатель уже внизу: иначе место чтения
     не трогаем — так же ведёт себя и сам клиент. */
  function nearBottom() {
    if (!logEl) return true;
    return (logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight) < 140;
  }

  /* Идёт ли сейчас ответ. Пока он пишется, вид не двигаем сами: лента
     растёт, а место чтения остаётся там, где его оставил читатель. */
  function answerGoing() {
    return !!stream || !!recoverMid || !!busy;
  }

  /* Ответ закончился — отпускаем низ, чтобы вид не уехал вниз уже после
     последнего слова ответа (и не уехал тем более через паузу). */
  function dropBottom() {
    stickBottom = false;
  }

  function patch(id, fn, stick) {
    const toBottom = stick === undefined ? stickBottom : !!stick;
    messages = messages.map((m) => {
      if (m.id !== id) return m;
      const upd = Object.assign({}, m);
      const wasLive = isLiveMsg(m);
      fn(upd);
      /* Ответ только что перестал писаться, а своего времени окончания у
         него нет — запоминаем этот миг, чтобы счётчик встал на нём. */
      if (wasLive && !isLiveMsg(upd) && !Number(upd.answerTime || 0) && !upd.endedAt) upd.endedAt = Date.now();
      return upd;
    });
    /* Пока ответ пишется, к низу не тянемся: ход генерации не должен
       двигать ленту — читатель сам решает, где ему смотреть. */
    if (toBottom && !answerGoing()) scrollDown();
  }

  function patchLast(fn, stick) {
    if (!messages.length) return;
    patch(messages[messages.length - 1].id, fn, stick);
  }

  /* ---------- показ живого ответа ---------- */
  /* Пока ответ пишется, служба присылает кусочки десятками в секунду, и
     каждая перерисовка ленты — это новая сборка всего текста ответа. На
     длинном ответе со множеством шагов это отнимало главный поток: окно
     подвисало, а браузер писал «страница не отвечает». Показ обновляем
     мелкими порциями, а все накопленные изменения применяем вместе —
     ничего не теряется, теряется лишь промежуточный кадр. */
  let livePaintId = '';
  let livePaintFns = [];
  let livePaintTimer = 0;
  let livePaintText = null;   /* накопленный текст живого ответа */

  function paintLive(id, fn) {
    if (!id) return;
    if (livePaintId && livePaintId !== id) { flushLivePaint(); livePaintText = null; }
    livePaintId = id;
    livePaintFns.push(fn);
    if (livePaintTimer) return;
    livePaintTimer = setTimeout(flushLivePaint, 90);
  }

  function flushLivePaint() {
    if (livePaintTimer) { clearTimeout(livePaintTimer); livePaintTimer = 0; }
    const id = livePaintId, fns = livePaintFns;
    livePaintId = '';
    livePaintFns = [];
    if (!id || !fns.length) return;
    patch(id, (m) => { fns.forEach((f) => { try { f(m); } catch (e) { /* пропускаем шаг */ } }); }, undefined);
  }

  /* Текст живого ответа: пока какая-то его часть ещё ждёт показа, берём
     накопленное, чтобы склейка кусочков считалась от правды, а не от
     устаревшего кадра. */
  function liveShownText(id, fallback) {
    return (livePaintText !== null && livePaintId === id) ? livePaintText : String(fallback || '');
  }

  /* Каждый блок размышлений раскрывается отдельно: в одном ответе их
     бывает несколько, и раскрывать их все сразу не нужно. */
  function isThinkOpen(m, si) {
    if (!m) return false;
    const key = (si === undefined || si === null) ? '0' : String(si);
    if (m.thinkParts && typeof m.thinkParts[key] === 'boolean') return m.thinkParts[key];
    if (m.thinkOpen === true && (si === undefined || si === null)) return true;
    return false;
  }

  function toggleThink(id, si) {
    const key = (si === undefined || si === null) ? '0' : String(si);
    patch(id, (x) => {
      const cur = (x.thinkParts && x.thinkParts[key]) === true;
      x.thinkParts = Object.assign({}, x.thinkParts || {}, { [key]: !cur });
      x.thinkOpen = undefined;
    }, false);
  }

  /* ---------- лента шагов: куски ответа и блоки размышления ---------- */
  /* Кладём события ответа в один список и заново выводим из него ленту шагов.
     Правило вывода одно и то же для живого ответа и для переписки, поэтому
     живой показ и архив совпадают, а повтор потока ничего не добавляет.
     force — перечитать ленту, даже если новых событий не было (так делаем,
     когда открылся файл ответа: в нём те же события, но с точными временами). */
  /* Файл ответа — самая полная запись событий и уже без повторов: берём его за
     основу, а то, что мы видели в потоке и чего в файле ещё нет, оставляем.
     Так список не растёт от повторов и место блоков считается по чистому тексту. */
  function adoptFileEvents(x, fileList) {
    const cur = Array.isArray(x.events) ? x.events : [];
    if (!cur.length) return;
    const have = new Set();
    const seen = new Set();
    let top = 0;
    fileList.forEach((p) => {
      const k = eventKey(p);
      if (k) have.add(k);
      const f = contentKey(p);
      if (f) seen.add(f);
      const n = Number(p && p.sequence_number);
      if (isFinite(n) && n > top) top = n;
    });
    const extra = cur.filter((p) => {
      const f = contentKey(p);
      if (f && seen.has(f)) return false;      /* тот же поворот событий, лишь перенумерованный */
      const k = eventKey(p);
      if (have.has(k)) return false;           /* это событие в файле уже есть */
      const n = Number(p && p.sequence_number);
      if (isFinite(n) && top && n <= top) return false;  /* старее файла — это повтор */
      return true;
    });
    x.events = fileList.concat(extra);
  }

  function applyEvents(x, list, live, force) {
    if (!x || !list || !list.length) return false;
    if (!Array.isArray(x.events)) x.events = [];
    if (!live && force) adoptFileEvents(x, list);
    const added = addAnswerEvents(x.events, list);
    if (!added && !force) return false;
    const d = deriveAnswer(x.events, { live: !!live });
    x.steps = d.steps;
    /* Живой ответ: текст берём из того же разбора, что и блоки, — тогда
       места блоков и текст не разъезжаются (из-за этого текст и рвался). */
    if (live && d.text) x.text = d.text;
    /* У готового ответа счёта токенов может не оказаться в его файле
       (прерванный или очень старый ответ) — спросим у службы потоком. */
    if (!live && !(d.steps && d.steps.tok)) queueTokens(x);
    return true;
  }

  /* ---------- счёт токенов у готового ответа ----------
     Служба отдаёт счёт в общем снимке ответа; снимок приходит и в файле
     ответа, и в потоке по возврату к этому ответу. Если в файле его нет —
     просим поток один раз и кладём счёт в те же события, откуда строится
     лента шагов. */
  const tokTried = new Set();
  const tokWait = [];
  let tokTimer = 0;
  function queueTokens(x) {
    if (!x || !x.queryId || !x.messageId) return;
    const key = String(x.queryId) + '|' + String(x.messageId);
    if (tokTried.has(key)) return;
    tokTried.add(key);
    tokWait.push({ key: key, id: x.id, chatId: chatId, queryId: x.queryId, messageId: x.messageId });
    if (tokTimer) return;
    tokTimer = setTimeout(runTokens, 400);
  }
  async function runTokens() {
    if (tokTimer) { clearTimeout(tokTimer); tokTimer = 0; }
    const batch = tokWait.splice(0, tokWait.length);
    for (let i = 0; i < batch.length; i++) {
      const q = batch[i];
      if (!q.chatId) continue;
      /* Смотрим, что с сообщением сейчас: пока ответ пишется или счёт уже
         пришёл из файла, спрашивать службу незачем. */
      const cur = messages.filter((z) => z.id === q.id)[0];
      if (!cur || isLiveMsg(cur) || (cur.steps && cur.steps.tok)) continue;
      let got = null;
      try { got = await api.aiUsage({ chatId: q.chatId, queryId: q.queryId, messageId: q.messageId }); } catch (e) { got = null; }
      if (!got || !got.usage) continue;
      patch(q.id, (y) => {
        if (!Array.isArray(y.events)) y.events = [];
        /* Счёт кладём отдельным событием с особым номером — тем же путём,
           каким он приходит от службы. */
        const ev = { type: 'token_stat', object: 'message', status: 'completed',
          sequence_number: 900000001, metadata: { usage: got.usage, model: got.model || '' } };
        addAnswerEvents(y.events, [ev]);
        const d2 = deriveAnswer(y.events, { live: false });
        y.steps = d2.steps;
      }, false);
    }
  }

  function putEvents(mid, list, live, force) {
    if (!mid || !list || !list.length) return;
    if (live) { paintLive(mid, (x) => { applyEvents(x, list, true, force); }); return; }
    patch(mid, (x) => { applyEvents(x, list, false, force); }, false);
  }

  function hasParts(st) { return !!(st && Array.isArray(st.parts) && st.parts.length); }

  /* Пометка под ответом сети. Если ответа для человека в нём нет — ни слова,
     ни файла, только лента работы, — говорим прямо: мысль не сохранилась,
     работа — сохранилась. Всё, что значит другое (идёт, отменён, не пришёл),
     остаётся своим словом. */
  const NOTE_NO_ANSWER = 'мысль не сохранилась, работа — сохранилась';
  /* Ответ без ответа для человека — тот, где сети нечего было сказать:
     слов в нём нет. Работа при этом видна (лента шагов, приложенные файлы,
     служебные выгрузки) — поэтому и говорим: мысль не сохранилась, работа —
     сохранилась. Пока ответ пишется, пометку не ставим: слова ещё могут
     прийти. */
  function noAnswer(m) {
    const x = m || {};
    if (String(x.text || '').trim()) return false;
    if (x.blocks && x.blocks.length) return false;
    if (x.attachments && x.attachments.length) return false;
    return true;
  }

  function noteFor(m) {
    const x = m || {};
    if (x.status === 'waiting' || x.status === 'loading') return x.note || '';
    /* Ответ ещё пишется: пометка «мысль не сохранилась» положена только
       законченному ответу без вывода для человека, а не тому, что прямо
       сейчас дописывается. */
    if (liveSteps(x)) return '';
    if (noAnswer(x) && x.status !== 'stopped') {
      /* Подсказка о том, что делать, полезна: оставляем её рядом с пометкой,
         а пустые слова о том же самом не повторяем. */
      const hint = String(x.note || '').trim();
      const empty = hint === 'Ответ не сохранился в беседе' || hint === 'Сохранённый ответ не открылся';
      return hint && !empty ? NOTE_NO_ANSWER + ' · ' + hint : NOTE_NO_ANSWER;
    }
    return x.note || '';
  }

  /* Список шагов одной группы. Лента приходит из разных уголков (живой поток,
     файл ответа, слепок из памяти), и однажды группа без списка валила показ
     целиком: окно замирало, ни одна кнопка не срабатывала, а после
     перезагрузки нажатия «догоняли». Поэтому список шагов всегда берём
     безопасно. */
  let badPartSeen = false;
  function partItems(g) {
    const it = g && g.items;
    if (Array.isArray(it)) return it;
    if (g && typeof g === 'object' && !badPartSeen) {
      badPartSeen = true;
      try {
        const rec = JSON.parse(localStorage.getItem('tb.badpart') || '[]');
        rec.push({ t: Date.now() % 1000000, поля: Object.keys(g), место: Number(g.at) || 0 });
        localStorage.setItem('tb.badpart', JSON.stringify(rec.slice(-20)));
      } catch (e) { /* необязательно */ }
    }
    return [];
  }

  /* Группы ленты в безопасном виде: без пустышек и без чужих полей. */
  function okParts(st) {
    const raw = (st && Array.isArray(st.parts)) ? st.parts : [];
    /* Каждому блоку даём устойчивое имя по порядку его появления. Блоки
       добавляются только в конец, поэтому это имя не меняется, когда лента
       строится заново, и раскрытость блока не съезжает на соседний блок.
       Прежняя примета — номер места в собранной ленте — как раз съезжала:
       при новом событии хвостовой блок то появлялся, то пропадал, и места
       всех блоков сдвигались. */
    return raw
      .map((g, i) => (g && typeof g === 'object')
        ? Object.assign({}, g, { bid: 'g' + i, items: partItems(g) })
        : null)
      .filter(Boolean)
      .sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
  }

  /* Живой вид ленты шагов («Обдумываю…» и вертушка) показываем только у того
     ответа, который пишется прямо сейчас, — по одному признаку «получаем
     события». Без этой проверки закрытая лента от службы могла бы остаться
     с вертушкой над готовым ответом. */
  function liveSteps(m) {
    if (!m || m.role !== 'ai') return false;
    if (m.canceled || m.over || Number(m.answerTime || 0) > 0) return false;
    const last = messages.length ? messages[messages.length - 1] : null;
    if (last !== m) return false;
    /* Пишем ответ сами — вертушка жива. */
    if (busy) return true;
    /* Слово службы про незакрытую реплику слушаем только после свежей сверки:
       до неё показан лишь наш слепок из памяти, и «идёт» над старым сообщением
       было бы выдумкой. */
    return tailFresh && m.status === 'loading';
  }

  /* Последняя группа размышлений — только к ней добавлем итог по инструментам. */
  function lastPart(st) {
    const p = (st && st.parts) || [];
    return p.length ? p[p.length - 1] : null;
  }

  /* Разрезаем текст ответа на куски, а между ними ставим блоки размышления —
     ровно там, где они были: как в самом клиенте. */
  /* Служба нередко присылает один и тот же кусок ещё раз — целиком или
     начиная с уже показанного места. Приклеиваем только то, чего в показе
     ещё нет: тогда ответ не задваивается и не рвётся на стыке. */
  function glueChunk(shown, chunk) {
    const a = String(shown || '');
    const b = String(chunk || '');
    if (!b) return a;
    if (!a) return b;
    /* Кусок уже показан целиком — второй раз не выводим. Правило работает и
       для коротких фраз: служба повторяет и их. */
    if (b.length >= 8 && a.indexOf(b) >= 0) return a;
    const max = Math.min(a.length, b.length, 4000);
    for (let i = max; i >= 8; i--) {
      if (a.slice(a.length - i) === b.slice(0, i)) return a + b.slice(i);
    }
    return a + b;
  }

  /* Сколько инструментов видно в самом блоке. Раньше во всех заголовках
     стояло общее число по всей реплике — теперь у каждого блока своё,
     а общее оставляем последнему: только по нему виден итог реплики. */
  function groupTools(g, m) {
    try {
      const own = ((g && g.items) || []).filter((s) => s && s.kind !== 'reasoning' && s.kind !== 'note').length;
      if (own) return own;
      return (g === lastGroupOf(m)) ? toolsCount(m) : 0;
    } catch (e) { return 0; }
  }

  /* Разбор ответа — самое хрупкое место: он крутится на каждой перерисовке.
     Если он споткнётся, показ замирает целиком (перестают работать и нажатия
     на блоки, и переключение бесед). Поэтому основной разбор пробуем, а при
     любой ошибке показываем простой запасной вид — без разрезания на блоки. */
  function answerSegments(m) {
    /* Разбор ответа крутится на каждой перерисовке: если он споткнётся,
       показ замирает целиком (перестают работать и нажатия, и переключение
       бесед). Поэтому запасной вид — и последняя страховка: пустая лента
       вместо сбоя. */
    try { return buildSegments(m); } catch (e) { /* ниже — простой вид */ }
    try { return plainSegments(m); } catch (e) { return []; }
  }

  /* Запасной вид: текст и блоки размышлений по местам, без тонкостей. */
  function plainSegments(m) {
    const st = (m && m.steps) || {};
    const text = String((m && m.text) || '');
    const parts = okParts(st);
    const out = [];
    let pos = 0;
    for (let i = 0; i < parts.length; i++) {
      const g = parts[i];
      /* Пустой блок размышления (в нём ни одного шага) прежде не рисовался
         вовсе — и слова вставали самым верхом, без пометки о том, что
         размышление закончилось. В самом клиенте пометка есть. Оставляем такой
         блок, если после него идут слова, и рисуем у него одну пометку. */
      const its = partItems(g);
      const bare = !its.length && !!g.closed && (Number(g.at) || 0) < text.length;
      if (!its.length && !bare) continue;
      let at = Math.max(0, Math.min(g.at | 0, text.length));
      if (at < pos) at = pos;
      if (at > pos) out.push({ kind: 'text', text: text.slice(pos, at) });
      /* Пометим последний блок ещё не закрытого обмена: его время и
         счётчик инструментов — пока не итог, и мы показываем это знаком
         «…», чтобы вид не читался как завершённый. */
      out.push({ kind: 'think', group: g, bid: g.bid || ('g' + i), bare: bare,
        active: !!st.active && i === parts.length - 1,
        open: i === parts.length - 1 && !m.canceled && !m.over && !(Number(m.answerTime || 0) > 0) });
      pos = at;
    }
    if (pos < text.length) out.push({ kind: 'text', text: text.slice(pos) });
    return out;
  }

  function buildSegments(m) {
    const st = (m && m.steps) || {};
    const all = okParts(st);
    const text = String((m && m.text) || '');
    const notes = noteRanges(m);
    const tail = all.length ? all[all.length - 1] : null;
    const live = liveSteps(m);
    /* Пустой блок размышления (в нём ни одного шага) прежде не рисовался вовсе:
       слова вставали самым верхом, без пометки о том, что размышление
       закончилось, — а в самом клиенте такая пометка есть. Оставляем такой блок
       в ленте, если после него идут слова, и рисуем у него одну пометку. */
    const parts = all.filter((g) => partItems(g).length || (g === tail && st.active && live)
      || (!partItems(g).length && !!g.closed && (Number(g.at) || 0) < text.length));
    const out = [];
    let pos = 0;
    for (let i = 0; i < parts.length; i++) {
      const g = parts[i];
      let at = Math.max(0, Math.min(g.at | 0, text.length));
      if (at < pos) at = pos;
      if (at > pos) {
        const piece = notes.length ? cutNotes(text, pos, at, notes) : text.slice(pos, at);
        if (String(piece).trim()) out.push({ kind: 'text', text: piece });
      }
      const bare = !partItems(g).length;
      out.push({ kind: 'think', group: g, bid: g.bid || ('g' + i), bare: bare && !(g === tail && st.active && live),
        active: !!st.active && g === parts[parts.length - 1],
        open: g === parts[parts.length - 1] && !m.canceled && !m.over && !(Number(m.answerTime || 0) > 0) });
      pos = at;
    }
    if (pos < text.length) {
      const piece = notes.length ? cutNotes(text, pos, text.length, notes) : text.slice(pos);
      if (String(piece).trim()) out.push({ kind: 'text', text: piece });
    }
    return out;
  }

  function partSecs(g) {
    let s = 0;
    partItems(g).forEach((it) => { s += Number(it.secs) || 0; });
    return s;
  }

  /* ---------- время сообщений ---------- */
  /* У каждого сообщения — время отправки, а у ответа ещё и сколько прошло
     с отправки вопроса. Пока ответ пишется, счётчик тикает; как только
     служба закрыла обмен — замирает на времени генерации. Служба отдаёт
     именно миг окончания (answer_time), поэтому время генерации считаем
     как «окончание минус отправка», а у идущего — до нынешней секунды. */
  let clockNow = $state(Date.now());
  function isLiveMsg(m) {
    return !!(m && m.role === 'ai' && (m.status === 'loading' || m.status === 'waiting')
      && !m.canceled && !m.over && !(Number(m.answerTime || 0) > 0));
  }
  $effect(() => {
    let live = false;
    for (const m of messages) { if (isLiveMsg(m)) { live = true; break; } }
    if (!live) return;
    clockNow = Date.now();
    const t = setInterval(() => { clockNow = Date.now(); }, 1000);
    return () => clearInterval(t);
  });
  function fmtClock(ms) {
    const t = Number(ms || 0);
    if (!t) return '';
    const d = new Date(t);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
  function fmtClockFull(ms) {
    const t = Number(ms || 0);
    if (!t) return '';
    const d = new Date(t);
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getDate()) + '.' + p(d.getMonth() + 1) + '.' + d.getFullYear() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function fmtSpan(secs) {
    const n = Math.max(0, Math.round(Number(secs) || 0));
    if (n < 60) return n + ' с';
    const mm = Math.floor(n / 60), ss = n % 60;
    if (mm < 60) return mm + ' мин' + (ss ? ' ' + ss + ' с' : '');
    const hh = Math.floor(mm / 60);
    return hh + ' ч ' + (mm % 60) + ' мин';
  }
  /* Сколько прошло с отправки (в секундах): у закрытого ответа — по отметке
     окончания службы, у идущего — до нынешней секунды. Нет отметок — null. */
  function msgSpan(m) {
    const st = Number((m && m.created) || 0);
    if (!st) return null;
    const end = Number((m && m.answerTime) || 0) * 1000;
    if (end > st) return (end - st) / 1000;
    if (isLiveMsg(m)) return Math.max(0, (clockNow - st) / 1000);
    const ea = Number((m && m.endedAt) || 0);
    if (ea > st) return (ea - st) / 1000;
    return null;
  }
  function fmtSecs(v) {
    const n = Number(v) || 0;
    if (n >= 60) { const mm = Math.floor(n / 60); return mm + ' мин ' + Math.round(n - mm * 60) + ' с'; }
    if (n >= 10) return Math.round(n) + ' с';
    if (n >= 0.1) return n.toFixed(1) + ' с';
    return 'меньше 0,1 с';
  }

  /* Счёт токенов за ответ — по нему видно и объём ответа, и сколько
     модель размышляла. Служба присылает его вместе с итогом по реплике. */
  function fmtTok(v) {
    return String(Math.round(Number(v) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  }
  function tokLine(t) {
    const all = Number(t && t.t) || 0;
    if (!all) return '';
    const r = Number(t && t.r) || 0;
    return fmtTok(all) + ' ' + wordTokens(all) + (r > 0 ? ' · размышление ' + fmtTok(r) : '');
  }
  function wordTokens(n) {
    const a = Math.abs(Number(n) || 0) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return 'токенов';
    if (b === 1) return 'токен';
    if (b >= 2 && b <= 4) return 'токена';
    return 'токенов';
  }
  function tokTitle(t, atMs, rate) {
    const p = Number(t.p) || 0;
    const k = Number(t.k) || 0;
    const parts = ['вопрос ' + fmtTok(p)];
    if (k > 0) parts.push('из них в кэше ' + fmtTok(k) + ' (' + Math.round(k / Math.max(1, p) * 100) + '%)');
    parts.push('ответ ' + fmtTok(t.c));
    if (Number(t.r) > 0) parts.push('размышление ' + fmtTok(t.r));
    if (Number(t.n) > 1) parts.push('кругов ' + t.n);
    parts.push('по прайсу ' + tokCost(t, atMs, rate));
    if (t.m) parts.push('модель ' + t.m);
    return parts.join(' · ');
  }
  /* Оценка стоимости по прайсу провайдера (元 за миллион токенов): обычный
     вход, попадание в кэш и выход — от самого дешёвого тарифа к самому дорогому. */
  /* Когда ответ закончился — по этому времени и видно, попал ли он в пик
     (у службы answer_time в секундах). */
  function answerAtOf(m) {
    const a = Number((m && m.answerTime) || 0);
    if (a > 0) return a * 1000;
    if (m && Number(m.endedAt || 0) > 0) return Number(m.endedAt);
    return Number((m && m.created) || 0);
  }
  /* Пик у провайдера — рабочие дни, 09:00–12:00 и 14:00–18:00 по Пекину
     (UTC+8), в остальное время и в выходные — вне пика. Учитывается время
     завершения ответа. Китайские праздники не учитываем — их календаря нет. */
  function isPeak(atMs) {
    const at = Number(atMs) || 0;
    if (!at) return null;
    const d = new Date(at + 8 * 3600 * 1000);
    const wd = d.getUTCDay();              /* 0 — воскресенье */
    if (wd === 0 || wd === 6) return false;
    const h = d.getUTCHours();
    return (h >= 9 && h < 12) || (h >= 14 && h < 18);
  }
  function tokCost(t, atMs, rate) {
    const p = Number(t.p) || 0, k = Math.min(p, Number(t.k) || 0), c = Number(t.c) || 0;
    const unc = Math.max(0, p - k);
    const idle = (unc * 1.00 + k * 0.02 + c * 4.00) / 1e6;
    const peak = (unc * 2.00 + k * 0.04 + c * 8.00) / 1e6;
    const money = (v) => (v >= 0.1 ? v.toFixed(2) : v.toFixed(3)).replace('.', ',') + ' 元';
    /* Пересчёт в рубли — только для подсказки; курс узнаём у сервера. */
    const r = Number(rate) || 0;
    /* Рубли считаем от той же суммы, что и показана в юанях, — иначе
       округление в выводе даёт расхождение вроде «0,008 元 ≈ 0,09 ₽». */
    const shown = (v) => (v >= 0.1 ? Math.round(v * 100) / 100 : Math.round(v * 1000) / 1000);
    const rubOf = (v) => (shown(v) * r).toFixed(shown(v) * r >= 10 ? 1 : 2).replace('.', ',') + ' ₽';
    const pk = isPeak(atMs);
    if (pk === null) return money(idle) + '–' + money(peak) + (r > 0 ? ' ≈ ' + rubOf(idle) + '–' + rubOf(peak) : '');
    return (pk ? money(peak) + ' (пик)' : money(idle) + ' (вне пика)') + (r > 0 ? ' ≈ ' + rubOf(pk ? peak : idle) : '');
  }

  /* Последний блок ленты — тот, что доходит до конца ответа. Только по нему
     и видно итог всей реплики, который считает сама служба. */
  function lastGroupOf(m) {
    const p = (m && m.steps && Array.isArray(m.steps.parts)) ? m.steps.parts : [];
    return p.length ? p[p.length - 1] : null;
  }

  /* Число шагов и время блока. Считаем ровно то, что видно в ленте: каждое
     обращение к инструменту и каждый отдельный шаг рассуждения. Раньше брали
     число из отчёта службы (только обращения) — из-за этого в заголовке
     стояло «38 шагов», хотя в ленте их было в разы больше. Числа службы
     оставляем для подсказки при наведении. */
  function stepsCount(g, m) {
    const own = partItems(g).length;
    if (own) return own;
    const st = (m && m.steps) || {};
    const nParts = Array.isArray(st.parts) ? st.parts.length : 0;
    const only = nParts === 1;
    if (only && g === lastGroupOf(m) && Number(st.tools) > 0) return Number(st.tools);
    return own;
  }

  /* Сколько обращений к инструментам насчитала служба (а если отчёта ещё нет —
     считаем по самой ленте). Это и есть число в заголовке, как в клиенте. */
  function toolsCount(m) {
    try { return toolsCountRaw(m); } catch (e) { return 0; }
  }

  function toolsCountRaw(m) {
    const st = (m && m.steps) || {};
    if (Number(st.tools) > 0) return Number(st.tools);
    let n = 0;
    okParts(st).forEach((g) => partItems(g).forEach((s) => {
      if (s && s.kind !== 'reasoning' && s.kind !== 'note') n++;
    }));
    return n;
  }

  function wordTools(n) {
    const k = n % 10;
    const k2 = n % 100;
    if (k === 1 && k2 !== 11) return 'инструмент';
    if (k >= 2 && k <= 4 && (k2 < 10 || k2 >= 20)) return 'инструмента';
    return 'инструментов';
  }

  /* Куски ответа, которые модель писала по ходу размышления: они видны внутри
     ленты, поэтому из самого ответа их убираем, чтобы не повторялись. */
  function noteRanges(m) {
    const st = (m && m.steps) || {};
    const out = [];
    okParts(st).forEach((g) => partItems(g).forEach((s) => {
      if (s && s.kind === 'note' && Number(s.len) > 0) out.push([Number(s.at) | 0, (Number(s.at) | 0) + (Number(s.len) | 0)]);
    }));
    return out.sort((a, b) => a[0] - b[0]);
  }

  function cutNotes(text, from, to, ranges) {
    let out = '';
    let p = from;
    ranges.forEach((r) => {
      if (r[1] <= from || r[0] >= to) return;
      const a = Math.max(from, r[0]);
      const b = Math.min(to, r[1]);
      if (a > p) out += text.slice(p, a);
      p = Math.max(p, b);
    });
    if (p < to) out += text.slice(p, to);
    return out;
  }

  /* Подсказка при наведении: что насчитала сама служба. */
  function stepsHint(m) {
    const st = (m && m.steps) || {};
    const parts = [];
    if (Number(st.tools) > 0) parts.push('служба: ' + st.tools + ' ' + wordSteps(st.tools) + ' обращений');
    if (Number(st.secs) > 0) parts.push(fmtSecs(Number(st.secs)));
    return parts.join(' · ');
  }

  function stepsSecs(g, m) {
    const st = (m && m.steps) || {};
    const sum = partSecs(g);
    const only = (st.parts || []).length === 1;
    if (only && g === lastGroupOf(m) && Number(st.secs) > 0) return Number(st.secs);
    return sum;
  }

  /* Итог по всей ленте (он пишется только в самом конце ответа): сколько
     шагов видно всего и сколько они заняли в сумме — то время, что набегает
     по ходу генерации. Если по шагам времени нет, берём отчёт службы. */
  function allStepsCount(m) {
    const st = (m && m.steps) || {};
    const parts = Array.isArray(st.parts) ? st.parts : [];
    let n = 0;
    parts.forEach((g) => { n += partItems(g).length; });
    if (n) return n;
    return (Array.isArray(st.items) ? st.items.length : 0) || Number(st.tools) || 0;
  }

  function allStepsSecs(m) {
    const st = (m && m.steps) || {};
    let s = 0;
    (Array.isArray(st.parts) ? st.parts : []).forEach((g) => { s += partSecs(g); });
    return s > 0 ? s : (Number(st.secs) || 0);
  }

  /* Подробности шага прячем: снаружи видно только название действия,
     строку службы и время — как в самом клиенте. Код, вывод и текст
     рассуждений открываются нажатием на сам шаг. */
  function stepKey(si, sj) {
    return String(si === undefined || si === null ? '0' : si) + ':' + String(sj === undefined ? 'x' : sj);
  }
  function isStepOpen(m, si, sj) {
    return !!(m && m.stepParts && m.stepParts[stepKey(si, sj)]);
  }
  function toggleStep(id, si, sj) {
    const k = stepKey(si, sj);
    patch(id, (x) => {
      const cur = (x.stepParts && x.stepParts[k]) === true;
      x.stepParts = Object.assign({}, x.stepParts || {}, { [k]: !cur });
    }, false);
  }
  /* Есть ли у шага что раскрывать. */
  /* Содержимое шагов разбирается сразу при чтении ответа, поэтому при
     раскрытии блока или отдельного шага догружать ничего не нужно. */

  function stepMore(s) {
    if (!s) return false;
    if (s.kind === 'reasoning') return !!String(s.text || '').trim();
    return stepBody(s);
  }

  function wordSteps(n) {
    const k = n % 10;
    const k2 = n % 100;
    if (k === 1 && k2 !== 11) return 'шаг';
    if (k >= 2 && k <= 4 && (k2 < 10 || k2 >= 20)) return 'шага';
    return 'шагов';
  }

  /* Вид обращения — от него зависит, что показываем в раскрытой строке. */
  function kOf(s) {
    const n = String((s && s.name) || '');
    if (/write_text_file/.test(n)) return 'write';
    if (/edit_text_file/.test(n)) return 'edit';
    if (/view_text_file/.test(n)) return 'read';
    if (/list_local_dir/.test(n)) return 'dir';
    if (/execute_shell|shell|run_command/.test(n)) return 'shell';
    if (/web_fetch|fetch/.test(n)) return 'fetch';
    if (/search/.test(n)) return 'search';
    if (/image_understanding/.test(n)) return 'image';
    if (/present_file/.test(n)) return 'present';
    return 'other';
  }

  function targetOf(s) {
    const d = (s && s.d) || {};
    return d.name || d.path || '';
  }

  function stepBody(s) {
    const d = (s && s.d) || {};
    return !!(d.command || d.content || d.url || d.query || d.question || d.path || d.out || (d.repl && d.repl.length));
  }

  /* «<returncode>0</returncode><stdout>…</stdout><stderr>…</stderr>>» → три части. */
  function shellOut(t) {
    const s = String(t || '');
    const rc = /<returncode>\s*([^<]*)\/<\/returncode>/.exec(s);
    const so = /<stdout>([\s\S]*?)<\/stdout>/i.exec(s);
    const se = /<stderr>([\s\S]*?)<\/stderr>/i.exec(s);
    if (!rc && !so && !se) return { rc: '', out: s, err: '' };
    return { rc: rc ? rc[1].trim() : '', out: so ? so[1] : '', err: se ? se[1] : '' };
  }

  const TOOL_RU = {
    execute_shell_command_streaming: 'выполнение команды в оболочке',
    execute_shell_command: 'выполнение команды в оболочке',
    run_command: 'выполнение команды',
    write_text_file: 'запись файла',
    edit_text_file: 'правка файла',
    view_text_file: 'чтение файла',
    list_local_dir: 'просмотр папки',
    web_search_tool: 'поиск в интернете',
    terabox_search_tool: 'поиск по облаку',
    web_fetch_tool: 'открытие страницы',
    present_files_tool: 'отправка файла',
    image_understanding_tool: 'разбор изображения',
    clarify_intent: 'уточняющий вопрос'
  };
  function toolNameRu(n) { return TOOL_RU[String(n)] || String(n); }
  function breakText(map) {
    return Object.keys(map || {}).map((k) => (map[k] || 0) + ' × ' + toolNameRu(k)).join(', ');
  }
  /* Считаем обращения сами — так точнее, чем служебная сводка службы. */
  function msgToolBreak(m) {
    const c = {};
    (((m && m.steps && m.steps.parts) || [])).forEach((g) => {
      (g.items || []).forEach((s) => {
        if (!s || s.kind !== 'tool') return;
        const n = String(s.name || kOf(s));
        c[n] = (c[n] || 0) + 1;
      });
    });
    return c;
  }

  /* Язык названий шагов: наш русский или как прислал сервис (обычно английский). */
  let stepLang = $state('ru');
  try { if (localStorage.getItem('tb.ai.stepLang') === 'orig') stepLang = 'orig'; } catch (e) { /* необязательно */ }
  function toggleStepLang() {
    stepLang = stepLang === 'ru' ? 'orig' : 'ru';
    try { localStorage.setItem('tb.ai.stepLang', stepLang); } catch (e) { /* необязательно */ }
  }

  /* Заголовок блока размышлений: в русском виде переводим частый английский
     оборот службы, а саму фразу показываем тонкой строкой ниже. */
  function groupTitle(g, m) {
    const t = String((g && g.title) || (m && m.steps && m.steps.title) || '');
    if (stepLang === 'ru') { const tr = ruPhrase(t); if (tr) return tr; }
    return t || 'Ход рассуждений';
  }
  function groupAlt(g, m) {
    if (stepLang !== 'ru') return '';
    const t = String((g && g.title) || (m && m.steps && m.steps.title) || '');
    const tr = ruPhrase(t);
    return tr && tr !== t ? t : '';
  }

  /* "Развернуть всё" / "Свернуть всё" — раскрыть или сжать сразу все блоки. */
  function anyThinkClosed() {
    return messages.some((m) => m.steps && hasParts(m.steps) && answerSegments(m).some((seg) => seg.kind === 'think' && !isThinkOpen(m, seg.bid)));
  }
  function toggleThinkAll() {
    const open = anyThinkClosed();
    messages.forEach((m) => { if (m.steps && (hasParts(m.steps) || (m.steps.active || (m.steps.items && m.steps.items.length)))) patch(m.id, (x) => {
      const map = {};
      answerSegments(x).forEach((seg) => { if (seg.kind === 'think') map[seg.bid] = open; });
      if (!Object.keys(map).length) map['0'] = open;
      x.thinkParts = Object.assign({}, x.thinkParts || {}, map);
      x.thinkOpen = undefined;
    }, false); });
  }

  function snippet(t) {
    const s = String(t || '');
    const lines = s.split('\n');
    let head = lines.slice(0, 12).join('\n');
    if (head.length > 900) head = head.slice(0, 900);
    return head + ((lines.length > 12 || s.length > 900) ? '\n…' : '');
  }

  function oneline(t) {
    const s = String(t || '').replace(/\s+/g, ' ').trim();
    return s.length > 220 ? s.slice(0, 220) + '…' : s;
  }

  function canOpen(s) {
    const d = (s && s.d) || {};
    return !!(d.command || d.out || d.content || d.url || d.query || d.question || (d.repl && d.repl.length));
  }

  function stepFullText(s) {
    const k = kOf(s);
    const d = (s && s.d) || {};
    const parts = [];
    const head = targetOf(s);
    if (head) parts.push('Объект: ' + head);
    if (d.command) parts.push('Команда:\n' + d.command);
    if (k === 'shell' && d.out) {
      const so = shellOut(d.out);
      const body = [];
      if (so.rc) body.push('Код выхода: ' + so.rc);
      if (so.out) body.push('Стандартный вывод:\n' + so.out);
      if (so.err) body.push('Ошибки:\n' + so.err);
      parts.push(body.join('\n\n'));
    } else if (d.out) {
      parts.push('Результат:\n' + d.out);
    }
    if (k === 'write' && d.content) parts.push('Содержимое:\n' + d.content);
    if (k === 'edit') {
      if (d.content) parts.push('Правки:\n' + d.content);
      else if (d.repl && d.repl.length) {
        parts.push(d.repl
          .map((r, i) => '#' + (i + 1) + ' было:\n' + String(r.old || '') + '\n#' + (i + 1) + ' стало:\n' + String(r.neu || ''))
          .join('\n\n'));
      }
    }
    if (d.url) parts.push('Адрес: ' + d.url);
    if (d.query) parts.push('Запрос: ' + d.query);
    if (d.question) parts.push('Вопрос: ' + d.question);
    if (d.ask && d.ask.length) parts.push('Уточнения:\n- ' + d.ask.join('\n- '));
    return parts.filter(Boolean).join('\n\n');
  }

  let svOpen = $state(false);
  let svTitle = $state('');
  let svText = $state('');
  function openStep(s) {
    svTitle = stepTitle(s, stepLang);
    svText = stepFullText(s);
    svOpen = true;
  }

  function scrollDown() {
    requestAnimationFrame(holdBottomNow);
  }

  /* Поле ввода растёт под текст, но не выше разумного. */
  const TA_MIN = 96;
  const TA_MAX = 240;
  let taEl = null;
  function grow() {
    if (!taEl) return;
    taEl.style.height = 'auto';
    taEl.style.height = Math.max(TA_MIN, Math.min(taEl.scrollHeight, TA_MAX)) + 'px';
  }
  function growAction(node) {
    taEl = node;
    requestAnimationFrame(grow);
    return { destroy() { if (taEl === node) taEl = null; } };
  }

  /* ---------- незаконченный ответ: вернуться к нему после перезагрузки ---------- */
  /* Открытая беседа из списка — по ней храним запись о незаконченном ответе. */
  function liveDlg() {
    return dialogs.filter((x) => x.id === currentId)[0] || null;
  }

  /* Запоминаем вопрос, приложенные файлы и черновик ответа, пока он идёт:
     перезагрузив страницу, возвращаемся к тому же ответу и показываем его
     продолжение, а не пустые точки. */
  function setInflight(d) {
    if (!d || demo) return;
    const draft = String(liveDraftText || '').trim()
      ? { text: String(liveDraftText).slice(0, 60000), steps: liveDraftSteps } : null;
    d.inflight = {
      text: String(inflightText || '').slice(0, 4000),
      at: Date.now(),
      ids: { chatId: chatId, queryId: queryId, messageId: messageId },
      atts: (inflightAtts || []).slice(0, 10),
      draft: draft
    };
  }

  /* Черновик пишем не на каждый кусочек, а раз в мгновение — чтобы не
     тормозить показ ответа. Сам черновик собираем уже в этот момент: пока
     ответ идёт, его текст переписывается десятки раз в секунду, и снимать
     с него копию на каждый кусочек — лишняя работа на главном потоке. */
  function noteDraft() {
    if (draftFlush) return;
    draftFlush = setTimeout(() => {
      draftFlush = 0;
      const last = messages.length ? messages[messages.length - 1] : null;
      if (last && last.role === 'ai') {
        liveDraftText = String(last.text || '');
        try { liveDraftSteps = slimSteps(last.steps); } catch (e) { liveDraftSteps = null; }
      }
      const d = liveDlg();
      if (d) setInflight(d);
    }, 900);
  }

  function clearInflight(d) {
    liveDraftText = '';
    liveDraftSteps = null;
    inflightAtts = [];
    if (draftFlush) { clearTimeout(draftFlush); draftFlush = 0; }
    if (d && d.inflight) delete d.inflight;
  }

  let restoreStash = null;

  /* Страховка на случай, когда привязка к ответу «молчит»: ответ уже
     выложен, живого потока нет. Тогда через короткое время отпускаем
     ожидание и продолжаем обычным путём — из беседы. */
  function armRestoreGuard(token, delay, mid) {
    /* ПРИСМОТР УБРАН: сторожей тишины потока больше не заводим. */
    return;
    disarmRestoreGuard();
    restoreTimer = setTimeout(async () => {
      restoreTimer = 0;
      if (currentId !== token || gotText) { dbg('страховка:мимо'); unStash(currentId); return; }
      /* Ответ может ещё идти и просто долго думать: спросим службу, прежде чем
         считать привязку молчащей. Если идёт — ждём дальше. */
      const dq = liveDlg();
      if (dq && dq.chatId) {
        try {
          const sq = await api.agentAnswerState(dq.chatId);
          if (currentId !== token || gotText) return;
          if (sq && sq.ok && sq.created && !sq.done) {
            dbg('страховка:ответ ещё идёт, ждём дальше');
            armRestoreGuard(token, delay || 25000, mid);
            return;
          }
        } catch (e) { /* спросить не вышло — действуем как раньше */ }
      }
      dbg('страховка:сработала');
      closeStream();
      busy = false;
      dropBottom();
      endRecover();
      const d = liveDlg();
      unStash(currentId);
      syncCurrent();
      if (d && d.chatId) refreshNewest(d).then(() => { if (!busy) watchTail(d, true); });
      /* Привязка промолчала, но ответ мог ещё дописываться. Тогда живой вид
         не гасим, а продолжаем присмотр: он и доведёт ответ до конца, и
         отпустит ожидание, как только файл ответа будет дописан. */
      if (mid) finishAfterReload(liveDlg(), mid);
    }, delay || 25000);
  }

  function disarmRestoreGuard() {
    if (restoreTimer) { clearTimeout(restoreTimer); restoreTimer = 0; }
  }

  /* Привязка бывает тихой: служба отдала всё, что помнила, и замолчала,
     не закрывая соединение. Тогда через полминуты тишины отпускаем поток
     сами — ответ доберётся обычным путём, из беседы. */
  function watchQuietResume(token) {
    /* ПРИСМОТР УБРАН: тишину потока больше не сторожим. */
    return;
    stopQuietResume();
    lastChunkAt = Date.now();
    /* Отдельная отметка для этого сторожа: lastChunkAt — это когда поток
       в последний раз что-то принёс, и подменять его нельзя, иначе догон
       тихого потока (см. startQuietPull) посчитает поток живым. */
    let mark = Date.now();
    const step = async () => {
      resumeQuiet = 0;
      if (currentId !== token || !busy) return;
      if (Date.now() - Math.max(lastChunkAt, mark) > QUIET_MS) {
        /* Молчание — это чаще всего раздумье, а не обрыв. Спросим службу:
           если ответ ещё идёт, ждём дальше и поток не трогаем. */
        const d0 = liveDlg();
        let going = false;
        if (d0 && d0.chatId) {
          try {
            const s = await api.agentAnswerState(d0.chatId);
            going = !!(s && s.ok && s.created && !s.done && !s.canceled);
          } catch (e) { going = false; }
        }
        if (currentId !== token || !busy) return;
        if (going) {
          dbg('тишина:ответ ещё идёт, ждём дальше');
          mark = Date.now();
          resumeQuiet = setTimeout(step, 8000);
          return;
        }
        dbg('тишина:привязка замолчала');
        closeStream();
        busy = false;
        dropBottom();
        resumeRebuild = false;
        resumeBehind = false;
        resumeLen = 0;
        /* Привязка замолчала — ждать больше нечего: гасим показ вместе с
           «Обдумываю…», ответ доберётся обычным путём, из беседы. */
        endRecover();
        const d = liveDlg();
        unStash(currentId);
        syncCurrent();
        if (d && d.chatId) refreshNewest(d).then(() => { if (!busy) watchTail(d, true); });
        /* Но если файл ответа ещё пишется, живой вид не гасим: продолжаем
           присмотр, пока служба не выложит ответ целиком. */
        const openId = recoverMid || liveAnswerId();
        if (openId) finishAfterReload(liveDlg(), openId);
        return;
      }
      resumeQuiet = setTimeout(step, 8000);
    };
    resumeQuiet = setTimeout(step, 15000);
  }

  function stopQuietResume() {
    if (resumeQuiet) { clearTimeout(resumeQuiet); resumeQuiet = 0; }
  }

  /* Догон тихого потока: пока ответ идёт, а поток молчит, читаем беседу и
     свежий файл ответа сами. Пока поток говорит — не мешаем ему: тогда и
     тексты, и лента шагов идут от него. */
  function stopQuietPull() {
    if (quietPull) { clearTimeout(quietPull); quietPull = 0; }
  }
  function startQuietPull(token) {
    /* ПРИСМОТР УБРАН: тихий догон беседы и файла ответа не запускаем. */
    return;
    stopQuietPull();
    const step = () => {
      quietPull = 0;
      if (currentId !== token || !busy) return;
      if (Date.now() - lastChunkAt >= STREAM_QUIET_MS) {
        const d = liveDlg();
        if (d && d.chatId) refreshNewest(d).then(() => pullNewestAnswerFile()).catch(() => {});
      }
      quietPull = setTimeout(step, QUIET_PULL_MS);
    };
    quietPull = setTimeout(step, QUIET_PULL_MS);
  }

  /* Свежий файл последнего ответа: служба дописывает его на глазах, а поток к
     этому времени может уже молчать. Читаем файл и подтягиваем показ — текст
     и лента шагов не отстают от службы. Показанное назад не откатываем. */
  async function pullNewestAnswerFile() {
    const m = tailAi();
    if (!m || m.role !== 'ai' || !m.asset || m.canceled) return;
    if (m.over || Number(m.answerTime || 0) > 0) return;
    try {
      const r = await readAnswer(m.asset, true);
      if (r.empty) return;
      patch(m.id, (x) => {
        if (String(r.text || '').length >= String(x.text || '').length) x.text = r.text;
        if (r.blocks && r.blocks.length) x.blocks = r.blocks;
        if (r.src) { x.src = r.src; x.stat = r.stat; }
        applyEvents(x, r.payloads, false, true);
        x.note = '';
        x.enriched = !!(x.blocks && x.blocks.length);
        if (r.done) x.done = true;
      }, false);
    } catch (e) { /* файл ещё не открывается — заглянем позже */ }
  }

  /* ---------- показ ответа, оборванного перезагрузкой ---------- */
  /* Пока служба не выложила ответ, показываем ровно то же, что и при живом
     ответе: «печатает ответ…», «Обдумываю…» с идущими секундами и кнопку
     «Остановить» — вместо безликого «Ответ ещё готовится…» с кнопкой отправки.
     Так же ведёт себя и сам клиент, когда возвращаешься в беседу. */
  function beginRecoverLook(mid) {
    recoverMid = mid;
    recoverAt = Date.now();
    patch(mid, (m) => {
      const st = m.steps;
      if (st && ((st.parts && st.parts.length) || (st.items && st.items.length) || st.tools)) {
        /* Настоящий ход рассуждений уже подтянулся — только оживляем его. */
        m.steps = Object.assign({}, st, { active: true });
      }
      /* Своего хода рассуждений пока нет — своих шагов не выдумываем: покажем
         «Обдумываю…» и посчитаем секунды сами, а лента подставится, как только
         придёт от службы (из событий ответа или из файла). */
      m.thinkSecs = 0;
      m.status = 'loading';
      m.note = '';
    }, false);
    startRecoverTick(mid);
  }

  /* Секунды идут, пока ответ не выложен, — как в живом режиме. */
  function startRecoverTick(mid) {
    stopRecoverTick();
    const step = () => {
      recoverTick = 0;
      if (recoverMid !== mid) return;
      const m = messages.filter((x) => x.id === mid)[0];
      if (!m) { stopRecoverTick(); return; }
      const secs = (Date.now() - recoverAt) / 1000;
      patch(mid, (x) => {
        x.thinkSecs = secs;
        const st = x.steps;
        /* Ответ ещё пишется — держим ленту шагов «живой», даже если из файла
           ответа она пришла уже закрытой. Иначе плашка «Обдумываю…»
           пропадала и было непонятно, что ответ всё ещё идёт. */
        if (st && !st.active) x.steps = Object.assign({}, st, { active: true });
      }, false);
      recoverTick = setTimeout(step, 1000);
    };
    recoverTick = setTimeout(step, 1000);
  }

  function stopRecoverTick() { if (recoverTick) { clearTimeout(recoverTick); recoverTick = 0; } }
  /* Свернуть ленту шагов: «Обдумываю…» гаснет и больше не загорается.
     Свой показ (в нём нет ни одного шага) просто убираем. */
  function closeSteps(st) {
    if (!st) return st;
    const empty = !(st.parts && st.parts.length) && !(st.items && st.items.length) && !st.tools;
    if (empty) return null;
    let next = st;
    try { next = stepTick(st, { now: Date.now() }); } catch (e) { next = st; }
    /* Ответ закончился — значит, ни один шаг не может оставаться «идёт».
       Иначе в раскрытой ленте оставался незакрытый шаг, а анимация рядом со
       словом «Размышление» уже погасла: вид выглядел зависшим. */
    const out = Object.assign({}, next || st, { active: false, open: null });
    const less = (x) => (x && x.done ? x : Object.assign({}, x, { done: true }));
    if (out.parts && out.parts.length) {
      out.parts = out.parts.map((g) => Object.assign({}, g, { items: (g.items || []).map(less) }));
    }
    if (out.items && out.items.length) out.items = out.items.map(less);
    return out;
  }
  /* Присмотр за оборванным ответом закончился — вместе с ним гаснет
     «Обдумываю…»: иначе плашка осталась бы висеть над готовым ответом. */
  function endRecover() {
    if (recoverMid) patch(recoverMid, (m) => { if (m.steps) m.steps = closeSteps(m.steps); }, false);
    recoverMid = ''; stopRecoverTick();
    /* Ответ закончен — самое время добрать то, что не читали, пока он шёл. */
    if (laterFill) fillMissing();
  }

  /* Перезагрузка могла оборвать ответ на полуслове. Пока служба не выложит
     его целиком, держим тот же вид, что и при живом ответе: «печатает
     ответ…», «Обдумываю…» с идущими секундами и кнопку «Остановить».
     Как только у ответа появятся его номера, заново привязываемся к потоку:
     он и доведёт ответ до конца — как это делает сам клиент. */
  function finishAfterReload(d, mid) {
    /* Номера беседы может и не быть: тогда шаги присмотра сами найдут её по
       вопросу в списке бесед аккаунта, а по ней и правду об ответе. */
    if (!d || !mid) return;
    if (finishTimer) { clearTimeout(finishTimer); finishTimer = 0; }
    const token = d.id;
    let tries = 0;
    let lastLen = -1;
    let steady = 0;
    let own = false;
    let attached = false;

    /* Готов ли ответ — решает служба, а не наши догадки: у последней реплики
       появилось время окончания, либо её закрыли отменой. Конец потока,
       замерший текст и прочитанный файл ответа концом ответа НЕ считаются —
       именно из-за этого после перезагрузки недописанный ответ выглядел
       готовым: лента размышлений замирала, а кнопка «Остановить» гасла. */
    const isFull = (m) => {
      if (!m) return false;
      if (m.over || Number(m.answerTime || 0) > 0) return true;
      if (m.canceled || stoppedLocally(m.messageId)) return true;
      if (svc.state === 'done') return true;
      return false;
    };

    /* Официальное слово службы: у этой реплики уже есть время окончания или
       обмен отменён. Такой ответ закончен — над ним больше никто не работает
       (в том числе и мы): ни живого вида, ни присмотра. */
    const svcClosed = (m) => !!m && (m.canceled || m.over || Number(m.answerTime || 0) > 0);

    /* Насколько далеко продвинулась «вершина» ответа: по её росту видно,
       принесло ли очередное подключение свежий ход, или ответ стоит на месте. */
    const tipLen = () => {
      const c = messages.filter((x) => x.id === mid)[0];
      if (!c) return 0;
      return String(c.text || '').length + ((c.blocks && c.blocks.length) ? c.blocks.length * 40 : 0);
    };

    const take = () => { if (!own) { dbg('присмотр:беру на себя', mid); own = true; busy = true; beginRecoverLook(mid); syncCurrent(); } };
    const release = () => {
      dbg('присмотр:отпускаю', { был: own });
      endRecover();
      if (own) own = false;
      /* Живой вид и «Остановить» гасим только тогда, когда свой поток уже
         не пишет: иначе кнопка оставалась бы гореть над готовым ответом. */
      if (!stream) { busy = false; dropBottom(); syncCurrent(); }
    };

    /* Наша реплика могла быть заменена версией из беседы (у неё есть номер
       от службы) — тогда следим уже за ней. */
    const pick = () => {
      let lastUser = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i] && messages[i].role === 'user') { lastUser = i; break; }
      }
      for (let i = messages.length - 1; i > lastUser; i--) {
        const m = messages[i];
        if (!m || m.role !== 'ai') continue;
        /* Остановленный ответ в работу не берём. Сбойный — берём: сбой бывает
           ложным (служба ответ всё же пишет), и это проверяется по беседе. */
        if (m.status === 'stopped') return null;
        return m;
      }
      return null;
    };

    /* Свежее чтение самого файла ответа: у службы он дописывается на глазах,
       а из своей копии текст приходил бы уже застывшим. */
    const pull = async (force) => {
      const cur = messages.filter((x) => x.id === mid)[0];
      if (!cur || !cur.asset || cur.canceled) return;
      /* Файл ответа читаем до тех пор, пока он не прочитан целиком. Отметка
         службы «ответ готов» — это как раз тот момент, когда порции уже все:
         пропускать чтение из-за неё нельзя, иначе недописанный черновик так и
         остался бы на экране под видом готового ответа. */
      if (!force && cur.done && isFull(cur)) return;
      try {
        const r = await readAnswer(cur.asset, true);
        dbg('файл ответа', { пусто: r.empty, готов: !!r.done, знаков: String(r.text || '').length });
        /* Отметку службы «ответ дописан» запоминаем сразу: по ней видно,
           выложен файл целиком или его ещё пишут. */
        if (r.done) patch(mid, (x) => { x.done = true; }, false);
        if (r.empty) return;
        patch(mid, (x) => {
          x.text = r.text;
          x.blocks = r.blocks;
          if (r.src) { x.src = r.src; x.stat = r.stat; }
          applyEvents(x, r.payloads, false, true);
          x.note = '';
          x.enriched = !!(x.blocks && x.blocks.length);
        }, false);
      } catch (e) { /* файл ещё не открывается — заглянем позже */ }
    };

    /* Появились номера ответа — привязываемся к потоку: он отдаёт ответ
       с самого начала и до конца, вживую показывая ход рассуждений. */
    const attach = () => {
      if (attached || !d.chatId) return false;
      /* Возвращаемся к уже начатому ответу по его номерам — так же делает и
         сам клиент: служба отдаёт тот же ответ с начала и продолжает его.
         Новый вопрос при этом не заводится: подключаемся только тогда, когда
         номера настоящие, из беседы. */
      const cur = messages.filter((x) => x.id === mid)[0];
      if (!cur || !cur.queryId || !cur.messageId) { dbg('привязка:без номеров'); return false; }
      /* Привязка могла не удаться в этот раз — но это не повод бросать ответ:
         обрыв связи и неудача привязки — не одно и то же, а новый поток снова
         отдаёт ход рассуждений. Пробуем заново, но не чаще раза в 8 с и не
         больше 40 раз подряд; и совсем не подключаемся к закрытому обмену —
         это проверяет признак у самого вызова. */
      if (Date.now() - lastStreamAttachAt < STREAM_ATTACH_MS) return false;
      if (streamAttachTries >= 200) { dbg('привязка:попытки исчерпаны'); return false; }
      attached = true;
      lastStreamAttachAt = Date.now();
      streamAttachTries++;
      dbg('привязка:пошла', { qid: cur.queryId.slice(-6), mid: cur.messageId.slice(-6) });
      lastByteAt = Date.now();
      streamOpenedAt = Date.now();
      tipAtRenew = tipLen();
      busy = true;
      gotText = false;
      chatId = d.chatId;
      queryId = cur.queryId;
      messageId = cur.messageId;
      let question = '';
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') { question = String(messages[i].text || '').trim(); break; }
      }
      inflightText = question;
      resumeRebuild = true;
      resumeBehind = true;
      resumeLen = 0;
      livePaintText = null;
      setInflight(d);
      syncCurrent();
      stream = api.agentStream(Object.assign({
        resume: true,
        chatId: chatId,
        queryId: queryId,
        messageId: messageId,
        isFirst: false,
        text: question
      }, makeHandlers(false, true)));
      watchQuietResume(currentId);
      return true;
    };

    const finish = () => {
      dbg('присмотр:готово', mid);
      patch(mid, (x) => {
        if (x.canceled) { x.status = 'stopped'; x.note = 'Ответ отменён'; }
        else if (x.status === 'gone') { /* пустое место под закрытым обменом оставляем честным */ }
        else { x.status = 'done'; x.note = ''; }
        /* Наш показ «Обдумываю…» убираем, настоящий — закрываем. */
        x.steps = closeSteps(x.steps);
      }, false);
      /* Ответ доведён до конца — запись о начатом ответе больше не нужна:
         иначе при каждом обновлении страницы этот же ответ снова
         поднимался и снова «загружался заново». */
      /* Поток больше не нужен, живой вид и «Обдумываю…» убираем: ответ
         закрывает именно этот присмотр. */
      stopQuietResume();
      if (stream) closeStream();
      try { clearInflight(d); } catch (e) { /* без памяти */ }
      release();
    };

    /* Правда о состоянии ответа — из самой беседы на службе: идёт ли ответ
       ещё, закончен ли он или вопроса служба вовсе не приняла. */
    let svc = { state: '', none: 0 };
    const askSvc = () => (d.chatId
      ? api.agentAnswerState(d.chatId).catch((e) => ({ ok: false, error: (e && e.message) || 'сбой' }))
      : Promise.resolve({ ok: false, error: 'нет беседы' }));
    /* Вопрос, к которому относится этот ответ, — для повторной отправки.
       Берём именно тот вопрос, что стоит перед наблюдаемой репликой: при
       нескольких подряд вопросах прежний поиск брал последний вопрос в
       беседе, сверка со службой шла не с тем вопросом — служба «не находила»
       его, и вопрос уходил заново, плодя дубликаты. */
    const questionOf = () => {
      let bi = -1;
      for (let i = messages.length - 1; i >= 0; i--) { if (messages[i] && messages[i].id === mid) { bi = i; break; } }
      const from = bi >= 0 ? bi - 1 : messages.length - 1;
      for (let i = from; i >= 0; i--) {
        const x = messages[i];
        if (x && x.role === 'user' && String(x.text || '').trim()) return String(x.text).trim();
      }
      for (let i = messages.length - 1; i >= 0; i--) {
        const x = messages[i];
        if (x && x.role === 'user' && String(x.text || '').trim()) return String(x.text).trim();
      }
      return '';
    };
    /* Беседа, к которой относится ответ: если поток оборвался до того, как
       служба назвала её номер, ищем её по списку бесед аккаунта — по вопросу.
       Вместе с ней забираем номера ответа: по ним можно к нему привязаться. */
    const findChat = async () => {
      if (d.chatId) return true;
      const q = questionOf();
      if (!q) return false;
      const found = await api.findChatByQuestion(q, 5).catch(() => null);
      if (!found) { dbg('беседа не найдена', { вопрос: q.slice(0, 24) }); return false; }
      d.chatId = found.chatId;
      dialogs = dialogs.slice();
      const m = messages.filter((x) => x.id === mid)[0];
      if (m && found.state) {
        if (!m.queryId && found.state.queryId) m.queryId = found.state.queryId;
        if (!m.messageId && found.state.messageId) m.messageId = found.state.messageId;
      }
      syncCurrent();
      dbg('беседа найдена', { чат: String(found.chatId).slice(-6), qid: !!(found.state && found.state.queryId) });
      return true;
    };
    /* Итог — по правде службы, а не по нашим догадкам. */
    const settle = () => {
      const m = messages.filter((x) => x.id === mid)[0];
      dbg('присмотр:итог', { есть: !!m, знаков: String((m && m.text) || '').length, служба: svc.state });
      if (!m) { release(); return; }
      if (String(m.text || '').trim() || (m.blocks && m.blocks.length)) {
        patch(mid, (x) => { x.status = 'done'; x.note = ''; x.steps = closeSteps(x.steps); }, false);
        /* Ответ показан целиком — запись о начатом ответе убираем. */
        try { clearInflight(d); } catch (e) { /* без памяти */ }
      } else if (Number(m.answerTime || 0) > 0) {
        /* Служба закрыла обмен (окончила или отменила), а текста в беседе
           нет: ждать больше нечего — показываем это честно, без живого
           вида и без «готовится». */
        patch(mid, (x) => {
          x.status = x.canceled ? 'stopped' : 'gone';
          x.note = x.canceled ? 'Ответ отменён' : 'Ответ не сохранился в беседе';
          x.steps = closeSteps(x.steps);
        }, false);
        try { clearInflight(d); } catch (e) { /* без памяти */ }
      } else if (svc.state === 'running') {
        /* Ответ действительно ещё пишется — не пугаем ошибкой, а честно
           говорим, что ждём службу (она работает с ответом прямо сейчас). */
        patch(mid, (x) => {
          x.status = 'waiting';
          x.note = 'Служба всё ещё готовит ответ — ждём её' + (lastFailText ? '. Служба сообщила: «' + lastFailText + '»' : '');
          x.steps = closeSteps(x.steps);
        }, false);
      } else if (!isGone(m)) {
        /* Ответа пока нет, но он и не потерялся: служба долго пишет.
           Держим спокойное ожидание вместо красной отметки сбоя. */
        patch(mid, (x) => {
          x.status = 'waiting';
          x.note = 'Ответ всё ещё готовится — служба пишет его прямо сейчас';
          x.steps = closeSteps(x.steps);
        }, false);
      } else {
        patch(mid, (x) => {
          x.status = 'failed';
          x.note = (lastFailText ? 'Служба сообщила: «' + lastFailText + '». ' : '') + 'Ответ не пришёл — нажмите «Повторить отправку» под ответом';
          x.steps = closeSteps(x.steps);
        }, false);
        /* Ответа нет и служба его не пишет — запись о начатом ответе убираем,
           чтобы она не поднималась при каждом обновлении. */
        try { clearInflight(d); } catch (e) { /* без памяти */ }
      }
      release();
    };

    /* Перед тем как объявить ответ готовым, дочитываем файл ответа: служба
       выкладывает его порциями, и последняя порция приходит к самому концу,
       уже после того, как обмен закрыт. Без этого дочитывания на экране
       оставалась та часть, что успела прийти до перезагрузки. */
    let finalized = false;
    const finalize = async () => {
      if (finalized) { finish(); return; }
      finalized = true;
      try { await pull(true); } catch (e) { /* файл недоступен — покажем, что есть */ }
      if (currentId !== token) { release(); return; }
      finish();
    };

    const step = () => {
      finishTimer = 0;
      if (currentId !== token) { release(); return; }
      let m = messages.filter((x) => x.id === mid)[0];
      if (m && m.status === 'stopped') { release(); return; }
      /* Служба уже сказала, что у этой реплики есть время окончания (или
         обмен отменён): присмотр за ней закрываем — иначе после перезагрузки
         за уже закрытым ответом тянулся бы живой вид и он «шёл» без конца. */
      if (m && svcClosed(m)) { finalize(); return; }
      if (!m) {
        m = pick();
        if (m) { mid = m.id; if (own) beginRecoverLook(mid); }
      }
      if (m && isFull(m)) { finalize(); return; }
      const len = String((m && m.text) || '').length;
      if (len && len === lastLen) steady++; else steady = 0;
      lastLen = len;
      tries++;
      const job = (d.chatId ? Promise.resolve(true) : findChat())
        .then(() => {
          /* Пока поток говорит — он сам несёт и текст, и файлы, и ленту
             шагов, и дёргать службу чтением беседы незачем. Но поток бывает
             и тихим: отдал накопленное и замолчал, не закрыв обмен. В тишине
             читаем беседу и файл ответа сами — иначе показ замирает на том,
             что успело прийти, хотя ответ идёт. */
          if (stream && (Date.now() - lastChunkAt) < STREAM_QUIET_MS) return true;
          return pull().then(() => refreshNewest(d));
        });
      job.then(() => {
        if (currentId !== token) { release(); return; }
        let m2 = messages.filter((x) => x.id === mid)[0];
        if (!m2) { const alt = pick(); if (alt) { mid = alt.id; m2 = alt; } }
        /* Свежая ли реплика: у такой мы не спешим объявлять конец. */
        let young = !!(m2 && Number(m2.created || 0) && (Date.now() - Number(m2.created)) < 3 * 60 * 1000);
        if (m2 && m2.status === 'stopped') { release(); return; }
        if (m2 && isFull(m2)) { finalize(); return; }
        /* Спросим саму службу, что с ответом: идёт, закончен или вопроса она
           не приняла. Так видно правду, даже когда наш поток молчит. */
        return askSvc().then((s) => {
          if (currentId !== token) { release(); return; }
          /* В беседе ли наш вопрос: если его там нет, служба его не приняла. */
          const q = questionOf();
          const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 120);
          const accepted = !!(s && s.ok && clean(s.question) && clean(s.question) === clean(q));
          if (!(s && s.ok)) dbg('служба:молчит', (s && s.error) || 'нет данных');
            /* Ответ отменён (в том числе со стороны другого клиента): над ним
               никто не работает. Сразу заканчиваем присмотр и убираем запись
               о начатом ответе — ждать и повторять нечего. */
            if (s && s.ok && s.canceled) {
              dbg('служба:ответ отменён');
              patch(mid, (x) => {
                if (!String(x.text || '').trim()) { x.status = 'stopped'; x.note = 'Ответ отменён'; }
                x.steps = closeSteps(x.steps);
              }, false);
              try { clearInflight(d); } catch (e) { /* без памяти */ }
              release();
              return;
            }
          if (s && s.ok) {
            /* Четыре правдивых состояния: ответ закончен / служба ещё пишет /
               вопрос принят, а ответ ещё не заведён / вопроса вовсе нет. */
            const state = !accepted ? 'none' : (s.done ? 'done' : (s.created ? 'running' : 'queued'));
            /* Свежая реплика (young) уже посчитана выше — не закрываем её
               раньше времени. */
            const lost = (state === 'none' && svc.none >= 4) || (state === 'queued' && svc.none >= 8);
            svc = { state: state, none: (state === 'none' || state === 'queued') ? svc.none + 1 : 0 };
            dbg('служба:ответ', { состояние: state, ждал: svc.none, ровно: steady, попытки: tries, вопрос_службы: clean(s.question).slice(0, 24) });
            /* Обмен закрыт, а текста нет: даём службе пару мгновений (текст
               приходит с задержкой) и заканчиваем честно — иначе страница
               висела бы с «Обдумываю…» над уже закрытым ответом. */
            if (state === 'done' && !String((m2 && m2.text) || '').trim() && tries >= 6) { settle(); return; }
            /* Служба говорит «ответ закончен» — запись о начатом ответе больше
               не нужна: иначе она переживёт ответ и при каждой перезагрузке
               станет снова поднимать этот же ответ («грузится заново»). */
            if (state === 'done') { try { clearInflight(d); } catch (e) { /* без памяти */ } }
            if (state === 'running' && m2 && !String(m2.text || '').trim()) {
              patch(mid, (x) => { if (!String(x.text || '').trim()) x.note = 'Служба ещё готовит ответ…'; }, false);
            }
            /* Служба не знает такого вопроса, а ответа нет — ждать нечего:
               закрываем честно, и под ответом остаётся кнопка повторной
               отправки. Сами вопрос заново не шлём: иначе в беседе появлялся
               бы второй такой же вопрос и второй ответ.
               Но у СВЕЖЕЙ реплики «вопроса нет» — это чаще всего ещё не
               поднятая связь после перезагрузки, а не потерянный вопрос:
               такую реплику не бросаем, а продолжаем ждать и дочитывать. */
            if (lost && !young) {
              dbg('служба:вопроса нет — закрываю', { состояние: state, ждал: svc.none });
              settle();
              return;
            }
          }
          if (stream && (Date.now() - Math.max(lastByteAt, lastChunkAt) > streamSilentTarget
                         || Date.now() - lastChunkAt > STREAM_REFRESH_MS)
              && (svc.state === 'running' || svc.state === 'queued')) {
            /* Выбираем шаг до следующего подключения: продвинулась ли вершина
               за это подключение. Продвинулась — скоро вернёмся; стоит — ждём
               дольше, чтобы не гонять один и тот же ответ по кругу. */
            const tipNow = tipLen();
            const grew = tipNow > tipAtRenew;
            tipAtRenew = tipNow;
            streamSilentTarget = grew ? STREAM_QUICK_MS
              : Math.min(STREAM_SLOW_MS, Math.max(STREAM_QUICK_MS, streamSilentTarget + 6000));
            /* Связь висит и совсем ничего не шлёт, а служба ведёт ответ:
               считаем её мёртвой (такое бывает при полуоборванном канале —
               ошибки нет, а данных нет) и снимаем — на следующем круге заведём
               заново. Пока из потока идут хоть какие-то байты, связь жива:
               лента шагов может стоять и без новых шагов, это не зависание. */
            dbg('поток:молчит — снимаю', { молчит_с: Math.round((Date.now() - Math.max(lastByteAt, lastChunkAt)) / 1000), новый_ход: grew ? 'есть' : 'нет', дальше_с: Math.round(streamSilentTarget / 1000) });
            try { stream.cancel(); } catch (e) { /* без последствий */ }
            stream = null;
            /* Снятую связь считаем несосавшейся: без этой отметки запрет
               «уже привязывались» остался бы в силе и на следующем круге
               привязка не завелась бы заново — лента так и стояла бы. */
            attached = false;
          }
          if (!stream) {
            /* Живого потока нет — показываем ход рассуждений сами, а если у
               ответа уже есть номера, привязываемся к потоку. */
            if (!own) take(); else if (m2) beginRecoverLook(mid);
            /* Но подключаемся к потоку ТОЛЬКО ради идущего ответа. Если служба
               уже назвала ответ готовым, а равно если сама беседа помечена
               закрытой или отменённой, подключение к потоку — это обращение к
               закрытому обмену: служба заводит по нему в беседе лишнюю пару
               (вопрос и ответ), которой человек не задавал. Такой ответ молча
               добираем из беседы, без потока. */
            const closedNow = !m2 || m2.canceled || svcClosed(m2) || svc.state === 'done';
            if (m2 && !closedNow) attach();
            else if (m2) dbg('привязка:не подключаюсь — обмен закрыт', { состояние: svc.state });
            /* Пока служба говорит, что ответ идёт, ждём дольше: не бросаем
               работу, которую она ещё ведёт. */
            /* Пока служба ведёт ответ, присмотр не бросаем и живой вид не
               гасим, сколько бы это ни длилось: обмен закрывает только она. */
            if (svc.state === 'running' || svc.state === 'queued') {
              tries = 0;
              steady = 0;
              finishTimer = setTimeout(step, stream ? 4000 : 8000);
              return;
            }
            const patience = (svc.state === 'running' || svc.state === 'done') ? 240 : (young ? 120 : 60);
            if (tries >= patience || steady >= 40) { settle(); return; }
          }
          finishTimer = setTimeout(step, stream ? 4000 : 5000);
        }).catch(() => { finishTimer = setTimeout(step, 6000); });
      }).catch(() => { finishTimer = setTimeout(step, 6000); });
    };
    finishTimer = setTimeout(step, 1200);
  }

  /* Небольшой след событий для разбора редких случаев: пишется только
     когда в хранилище страницы стоит отметка dbg.on. */
  function dbg(what, info) {
    try {
      if (!localStorage.getItem('dbg.on')) return;
      let log = [];
      try { log = JSON.parse(localStorage.getItem('dbg.rec') || '[]'); } catch (e) { log = []; }
      log.push({ t: Date.now() % 1000000, what: String(what), info: info === undefined ? '' : info });
      if (log.length > 400) log = log.slice(-400);
      localStorage.setItem('dbg.rec', JSON.stringify(log));
    } catch (e) { /* разбор не должен мешать работе */ }
  }

  /* Номер последнего ответа — по нему продолжаем присмотр, когда показ
     приходится возобновить не с того же места. */
  function liveAnswerId() {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m && m.role === 'ai') return m.id;
    }
    return '';
  }

  /* Незакрытая реплика ответа: последнее сообщение, если это ответ без
     готового файла — даже когда он уже частично написан. */
  function openAnswer() {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m || m.role !== 'ai') continue;
      return m.asset ? null : m;
    }
    return null;
  }

  /* Убранный на время привязки показ: возвращаем его, если привязка промолчала. */
  function keepStash(m, st) {
    if (!st) return;
    if (!String(m.text || '').trim() && !(m.blocks && m.blocks.length)) {
      m.text = st.text || '';
      if (st.blocks && st.blocks.length && !(m.blocks && m.blocks.length)) m.blocks = st.blocks;
      if (st.steps && !m.steps) m.steps = st.steps;
      m.status = 'done';
      m.note = '';
    }
  }

  function unStash(id) {
    if (!restoreStash || restoreStash.id !== id) return;
    const st = restoreStash;
    restoreStash = null;
    patch(st.id, (m) => keepStash(m, st), false);
  }

  /* Единый набор обработчиков потока: и для нового вопроса, и для возврата
     к уже идущему ответу — картинка на экране ведёт себя одинаково. */
  function makeHandlers(first, resume) {
    const token = currentId;
    return {
      onBytes: () => {
        if (currentId !== token) return;
        if (!lockChat && chatId) holdLock(chatId);
        lastByteAt = Date.now();
      },
      onMeta: (meta) => {
        if (currentId !== token) return;
        lastChunkAt = Date.now();
        /* Связь поднялась и заговорила — счёт попыток начинаем заново: иначе
           длинный ответ (десятки минут) исчерпал бы их и лента снова замерла. */
        streamAttachTries = 0;
        if (meta.chatId) holdLock(meta.chatId);
        if (meta.chatId) chatId = meta.chatId;
        if (meta.queryId) queryId = meta.queryId;
        if (meta.messageId) messageId = meta.messageId;
        const d = liveDlg();
        if (d) {
          if (meta.chatId && d.chatId !== meta.chatId) { d.chatId = meta.chatId; setHash(d.chatId); }
          setInflight(d);
        }
        syncCurrent();
      },
      onStep: (payload) => {
        if (currentId !== token) return;
        lastChunkAt = Date.now();
        /* Связь жива — счёт попыток подъёма начинаем заново. */
        streamAttachTries = 0;
        const lastM = messages.length ? messages[messages.length - 1] : null;
        const mid = lastM ? lastM.id : '';
        if (!mid) return;
        /* Событие ответа идёт в тот же список, из которого выводится лента
           шагов: ровно тот же список, что потом придёт файлом ответа. Повтор
           того же события (служба перезапускает поток) ничего не добавляет. */
        putEvents(mid, [payload], true);
        noteDraft();
      },
      onText: (chunk) => {
        if (currentId !== token) return;
        lastChunkAt = Date.now();
        streamAttachTries = 0;
        disarmRestoreGuard();
        restoreStash = null;
        gotText = true;
        const _m = messages.length ? messages[messages.length - 1] : null;
        if (!_m) return;
        const _shown = liveShownText(_m.id, _m.text);
        const _chunk = String(chunk || '');
        let _merged;
        if (resumeBehind) {
          /* Возврат к своему ответу: служба проигрывает накопленное С НАЧАЛА.
             Показывать заново то, что человек уже читает, нельзя — показ от
             этого прыгал бы назад и перерисовывал уже прочитанное. Стоим на
             месте, пока поток не дойдёт до показанного места, а дальше
             показываем только новое. */
          resumeLen += _chunk.length;
          if (resumeLen <= _shown.length) return;
          resumeBehind = false;
          resumeRebuild = false;
          _merged = glueChunk(_shown, _chunk.slice(Math.max(0, _chunk.length - (resumeLen - _shown.length))));
        } else if (resumeRebuild) {
          _merged = _chunk;
          resumeRebuild = false;
        } else {
          /* Служба и перезапускает поток с самого начала, и повторяет уже
             присланные куски. Склеиваем по общему месту: то, что уже показано,
             второй раз не выводим. */
          _merged = glueChunk(_shown, _chunk);
        }
        if (_merged === _shown) return;
        livePaintText = _merged;
        paintLive(_m.id, (m) => {
          m.text = _merged;
          m.status = 'loading';
        });
        noteDraft();
      },
      onFiles: (groups) => {
        if (currentId !== token) return;
        lastChunkAt = Date.now();
        /* Готовые файлы ответа показываем сразу, не дожидаясь конца ответа. */
        const mid = messages.length ? messages[messages.length - 1].id : '';
        api.enrichFiles(groups).then((blocks) => {
          if (!blocks.length || !mid) return;
          patch(mid, (x) => { x.blocks = dedupeGroups((x.blocks || []).concat(blocks)); });
        }).catch(() => { /* покажем после обновления беседы */ });
      },
      onResult: (full) => {
        if (currentId !== token) return;
        if (gotText) return;
        disarmRestoreGuard();
        gotText = true;
        resumeRebuild = false;
        resumeBehind = false;
        resumeLen = 0;
        const _rl = messages.length ? messages[messages.length - 1] : null;
        if (!_rl) return;
        livePaintText = String(full == null ? '' : full);
        paintLive(_rl.id, (m) => { m.text = livePaintText; m.draft = false; });
        noteDraft();
      },
      onDone: () => {
        if (currentId !== token) return;
        flushLivePaint();
        livePaintText = null;
        dbg('поток:конец', { знаков: String(((messages.length ? messages[messages.length - 1].text : '') || '')).length });
        stopQuietResume();
        disarmRestoreGuard();
        restoreStash = null;
        resumeRebuild = false;
        resumeBehind = false;
        resumeLen = 0;
        failedResume = '';
        closeStream();
        const d = liveDlg();
        /* Обмен закрывает только служба. Пока она его не закрыла, ответ НЕ
           готов — и запись о нём сохраняем. Раньше запись стиралась вместе с
           концом потока, и обновление страницы посреди ответа (а поток к тому
           времени уже мог закрыться) оставляло на экране недописанный слепок,
           который выглядел как готовый ответ. */
        const open = tailOpen();
        if (open) {
          const _lastM = messages.length ? messages[messages.length - 1] : null;
          if (_lastM && _lastM.role === 'ai') {
            liveDraftText = String(_lastM.text || '');
            try { liveDraftSteps = slimSteps(_lastM.steps); } catch (e) { liveDraftSteps = null; }
          }
          releaseLock();
          try { setInflight(d); } catch (e) { /* без памяти */ }
        } else {
          clearInflight(d);
        }
        patchLast((m) => { m.draft = false; });
        syncCurrent();
        if (first) refreshHistory();
        /* Конец потока — это НЕ конец ответа: обмен закрывает служба, и видно
           это по времени окончания у последней реплики. Пока его нет, ответ
           ведёт присмотр: он и дописывает текст из беседы, и держит живой вид
           вместе с лентой шагов, пока служба не закроет обмен. */
        if (open) {
          /* Присмотр убран: за службой сами больше не следим и заново в беседу
             не заглядываем. Показываем то, что успело прийти, и отпускаем
             ожидание: полный ответ появится при следующем открытии беседы. */
          patchLast((m) => {
            if (String(m.text || '').trim() || (m.blocks && m.blocks.length)) { m.steps = closeSteps(m.steps); m.status = 'done'; m.note = ''; }
            else { m.status = 'waiting'; m.note = 'Ответ ещё готовится…'; }
          });
          busy = false;
          dropBottom();
          endRecover();
          syncCurrent();
          return;
        } else {
          /* Обмен служба уже закрыла — значит ответ и правда закончен. */
          patchLast((m) => {
            if (String(m.text || '').trim()) { m.steps = closeSteps(m.steps); m.status = 'done'; m.note = ''; return; }
            m.status = 'waiting';
            m.note = 'Ответ ещё готовится…';
          });
          busy = false;
          dropBottom();
          endRecover();
        }
        if (d && d.chatId) refreshNewest(d).then(() => { if (!busy) watchTail(d, true); });
      },
      onFail: (e) => {
        if (currentId !== token) return;
        lastFailText = (e && e.message) ? String(e.message) : '';
        dbg('поток:сбой', { привязка: !!resume, ошибка: (e && e.message) || '' });
        stopQuietResume();
        disarmRestoreGuard();
        if (!resume) {
          const em = (e && e.message) ? String(e.message) : '';
          /* Отказ по вложению: служба не смогла прочитать файл. Говорим прямо,
             что делать, — иначе тот же файл отправят снова и снова. */
          const badAtt = /convert file|file err|convert/i.test(em);
          fail(badAtt ? 'Вложение не принято: служба сообщила «' + em + '». Уберите файл из вопроса и отправьте снова'
                      : (em || 'Связь прервалась'), badAtt);
          return;
        }
        /* Привязка не удалась — не пугаем ошибкой: то, что успело прийти до
           перезагрузки, оставляем на экране, а остальное доберётся из беседы. */
        closeStream();
        resumeRebuild = false;
        resumeBehind = false;
        resumeLen = 0;
        unStash(currentId);
        patchLast((m) => {
          if (!String(m.text || '').trim()) { m.status = 'waiting'; m.note = 'Ответ ещё готовится…'; }
          else if (m.draft) { m.status = 'waiting'; m.note = 'Дописываю ответ…'; }
          else { m.status = 'loading'; m.note = ''; }
        });
        const d = liveDlg();
        syncCurrent();
        const openId = tailOpen() ? (recoverMid || liveAnswerId()) : '';
        if (queryId && messageId) failedResume = queryId + '/' + messageId;
        /* Присмотр убран: из беседы по кругу не добираем и за службой не следим —
           показываем то, что успело прийти, и отпускаем ожидание. */
        patchLast((m) => {
          if (String(m.text || '').trim() || (m.blocks && m.blocks.length)) { m.status = 'done'; m.note = ''; m.steps = closeSteps(m.steps); }
          else { m.status = 'waiting'; m.note = 'Ответ ещё готовится…'; }
        });
        busy = false;
        dropBottom();
        endRecover();
        /* Один раз сверяемся с беседой — это завершение своего же вопроса,
           а не присмотр: дальше ничего само не повторяется. */
        if (d && d.chatId) refreshNewest(d);
      }
    };
  }

  function fail(msg, quiet) {
    dbg('вопрос:сбой', msg || '');
    closeStream();
    disarmRestoreGuard();
    endRecover();
    patchLast((m) => { m.status = 'failed'; m.note = msg || 'Ответ не получился'; m.steps = closeSteps(m.steps); });
    busy = false;
    dropBottom();
    /* Записи о незаконченном ответе не убираем: если страницу перезагрузят
       посреди ответа (а соединение при этом рушится), по ней тот же ответ
       можно добрать из беседы — вместе с вопросом и вложениями. */
    syncCurrent();
    /* Отказ по вложению — случай ясный и окончательный: сверяться с беседой и
       повторять вопрос незачем. Лишние сверки только перекладывали строки беседы,
       и надпись об отказе прыгала вверх-вниз. */
    if (quiet) return;
    /* Поток оборвался, но в беседе ответ может быть: сверимся с ней. */
    const d = liveDlg();
    if (d && d.chatId) refreshNewest(d).then(() => { if (!busy) watchTail(d, true); });
    /* Сбою не верим на слово: вопрос мог дойти до службы, и она уже пишет
       ответ. Сверяемся с беседой и, если вопроса там нет, отправляем заново. */
    const openId = liveAnswerId();
    if (openId) finishAfterReload(d, openId);
  }

  /* ---------- файлы к вопросу: выбираем из своего облака ---------- */
  function toAtt(it) {
    const icon = (it && it.thumbs && (it.thumbs.url1 || it.thumbs.url3)) || '';
    return {
      doc_id: String(it.fs_id), raw_id: '', source: '',
      title: String(it.server_filename || 'Файл'),
      ext: extOf({ filename: it.server_filename }),
      size: it.size || 0, content_type: '',
      url: icon ? api.toLocal(icon) : '', preview: icon ? api.toLocal(icon) : '',
      mine: true
    };
  }
  function addAtt(list) {
    const seen = Object.create(null);
    attach.forEach((a) => { seen[a.doc_id || a.title] = 1; });
    (list || []).forEach((a) => {
      const k = a.doc_id || a.title;
      if (k && !seen[k]) { seen[k] = 1; attach = attach.concat([a]); }
    });
  }
  function delAtt(a) { attach = attach.filter((x) => x !== a && x.doc_id !== a.doc_id); }

  /* Забираем набор, отмеченный в разделе «Мои файлы». Сверяем его целиком:
     что сейчас отмечено — то и прикреплено, а снятая галочка так же
     открепляет файл, как поставленная закрепляет. Закреплённое не через
     отметки (например, своё сообщение с файлом) при этом остаётся. */
  async function takePickedForChat() {
    const pack = takePickForChat();
    const got = (pack && pack.items) || [];
    const want = String((pack && pack.chatId) || '');
    const fresh = !!(pack && pack.fresh);
    const before = pickBefore || [];
    pickBefore = null;
    if (!before.length && !got.length) return;
    /* В какую беседу закрепляем — решает сам человек: выбранную им беседу и
       открываем. Если выбрана новая беседа — заводим её. */
    if (fresh) { if (messages.length) startChat(); }
    else if (want && String(chatId || '') !== want) {
      const known = dialogs.filter((d) => d.chatId && String(d.chatId) === want)[0];
      if (known) openDialog(known.id);
      else { const ok = await adoptById(want, true); if (ok) openDialog('k' + want); }
    }
    const ids = before.filter((a) => a.doc_id).map((a) => String(a.doc_id));
    const kept = ids.length ? attach.filter((a) => !(a.doc_id && ids.indexOf(String(a.doc_id)) >= 0)) : attach;
    attach = kept.concat(got.map(toAtt));
    const big = got.filter((i) => (i.size || 0) > ATT_MAX);
    if (big.length) {
      const b0 = big[0];
      attNote = { kind: 'big', file: b0, name: b0.server_filename, busy: false,
        text: 'Файл «' + b0.server_filename + '» — ' + sizeText(b0.size) + ': к вопросу служба принимает файлы примерно до ' + sizeText(ATT_MAX) + '. Файл закреплён; если служба его не примет, попробуйте меньший.' };
    }
  }
  /* Прикрепляем файлы не своей панелью, а разделом «Мои файлы»: там виден
     весь список, файл можно открыть и посмотреть до отправки, а отметить —
     сразу несколько. Раздел передаёт отмеченное общей пометкой. */
  /* Уходим выбирать не с пустого места: то, что уже закреплено в беседе,
     раздел отметит заранее и скажет об этом. Запоминаем весь прежний
     набор: вернувшись, сверяем его с нынешними отметками целиком. */
  let pickBefore = null;
  async function openPick() {
    pickBefore = (attach || []).slice();
    /* Отдаём не только номера, но и сведения о файлах: разделу «Мои файлы»
       нужны имена, чтобы отметить уже закреплённое и в тех папках, куда
       человек сейчас не смотрит. */
    startPickForChat((attach || []).map((a) => ({
      fs_id: String(a.doc_id || a.fs_id || ''),
      server_filename: String(a.title || a.filename || ''),
      size: Number(a.size || 0),
      thumbs: a.thumbs || null
    })));
  }
  /* Список для прикрепления — как обычный раздел файлов: папки видны и
     открываются, файлы отмечаются. Раньше папки отсеивались, и в корне
     можно было приложить только файлы, а заглянуть внутрь — никак. */
  function pickJoin(dir, name) {
    const d = String(dir || '/');
    return (d.endsWith('/') ? d : d + '/') + name;
  }
  function pickUpDir() {
    const d = String(pickDir || '/');
    if (d === '/' || !d) return '/';
    const cut = d.replace(/\/+$/, '').split('/');
    cut.pop();
    return cut.join('/') || '/';
  }
  async function loadPick(dir) {
    pickBusy = true; pickErr = '';
    try { const items = await api.list(dir); pickDir = dir; pickItems = items || []; }
    catch (e) { pickErr = (e && e.message) || 'Не открылось'; pickItems = []; }
    pickBusy = false;
  }
  function pickTap(it) {
    if (it && it.isdir) return loadPick(pickJoin(pickDir, it.server_filename));
    return pickToggle(it);
  }
  function pickToggle(it) {
    const id = String(it.fs_id);
    pickSel = pickSel.indexOf(id) >= 0 ? pickSel.filter((x) => x !== id) : pickSel.concat(id);
  }
  function pickConfirm() {
    const chosen = pickItems.filter((i) => !i.isdir && pickSel.indexOf(String(i.fs_id)) >= 0);
    /* Слишком большое вложение служба не примет — предупреждаем сразу, ещё до
       того, как файл попадёт к вопросу. */
    const big = chosen.filter((i) => (i.size || 0) > ATT_MAX);
    const ok = chosen.filter((i) => (i.size || 0) <= ATT_MAX);
    if (ok.length) addAtt(ok.map(toAtt));
    if (big.length) {
      const b0 = big[0];
      attNote = { kind: 'big', file: b0, name: b0.server_filename, busy: false,
        text: 'Файл «' + b0.server_filename + '» — ' + sizeText(b0.size) + ': к вопросу служба принимает файлы примерно до ' + sizeText(ATT_MAX) + ', на большем отвечает отказом («convert file err»). ' + (big.length > 1 ? 'Ещё таких файлов: ' + (big.length - 1) + '. ' : '') + 'К вопросу он не приложен.' };
    }
    pickOpen = false; pickSel = [];
  }

  /* ---------- файлы со своего устройства ---------- */
  function pickLocal() {
    if (!fileEl) return;
    fileEl.value = '';
    api.tlog('запускаю скачивание:', (fileEl && (fileEl.href || fileEl.src)) || '(адрес неизвестен)',
      '| имя:', (fileEl && fileEl.download) || '(как отдаст служба)');
    fileEl.click();
  }
  function onLocalPick(e) {
    const files = Array.prototype.slice.call((e && e.target && e.target.files) || []);
    if (e && e.target) e.target.value = '';
    if (files.length) upLocal(files);
  }
  /* Приложенный в облако файл превращаем в такую же карточку, как файл из облака. */
  function upToAtt(r, name) {
    const fn = (r && r.server_filename) || name || 'Файл';
    return {
      doc_id: String((r && r.fs_id) || ''), raw_id: '', source: '',
      title: String(fn), ext: extOf({ filename: fn }),
      size: (r && r.size) || 0, content_type: '',
      url: '', preview: '', mine: true
    };
  }
  /* Сколько файлов служба принимает к одному вопросу. Если выбрано больше,
     собираем всё в один архив: он уходит как единственное вложение, и
     служба его принимает. */
  const UP_MANY = 10;

  /* Сколько служба принимает в один вопрос. Она читает вложение-файл и на
     слишком большом отвечает отказом («convert file err»). По видео видно:
     файл в 377 МБ отклонён и архив в 122 МБ тоже, а файлы до ~100 МБ проходят.
     Поэтому предупреждаем заранее — ещё до загрузки, чтобы не гонять сеть впустую. */
  const ATT_MAX = 100 * 1024 * 1024;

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

  /* Собрать несколько файлов в один архив. Одинаковые имена разводим, иначе
     часть повторов внутри архива затрёт друг друга. */
  async function zipFiles(list) {
    const raw = list.reduce((n, f) => n + ((f && f.size) || 0), 0);
    /* Уже сжатое (картинки, видео) сжимать бессмысленно, а большие наборы
       через сжатие прогоняются долго — таким ставим «как есть». */
    const compress = raw <= 50 * 1024 * 1024;
    const zip = new JSZip();
    const used = Object.create(null);
    list.forEach((f) => {
      let n = String((f && f.name) || 'файл');
      if (used[n]) {
        const d = n.lastIndexOf('.');
        const base = d > 0 ? n.slice(0, d) : n;
        const ext = d > 0 ? n.slice(d) : '';
        let i = 2;
        while (used[base + ' (' + i + ')' + ext]) i++;
        n = base + ' (' + i + ')' + ext;
      }
      used[n] = 1;
      zip.file(n, f);
    });
    upPct = 0;
    const blob = await zip.generateAsync(
      compress ? { type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } }
               : { type: 'blob', compression: 'STORE' },
      (m) => { upPct = Math.max(1, Math.min(95, Math.round((m && m.percent) || 0))); }
    );
    const dt = new Date();
    const p = (x) => String(x).padStart(2, '0');
    const stamp = p(dt.getDate()) + '.' + p(dt.getMonth() + 1) + '_' + p(dt.getHours()) + '-' + p(dt.getMinutes());
    return new File([blob], 'подборка ' + stamp + '.zip', { type: 'application/zip' });
  }

  /* Уведомление о файле, который агент не принимает: объясняем причину и
     предлагаем выход. Для архива tar выход один — перепаковать в zip. */
  function dropAttNote() { attNote = null; }

  /* ---------- передача файла в облако ----------
     Ведём её «пультом»: пока файл идёт, можно поставить передачу на паузу,
     продолжить или отменить — и здесь, в беседе, и на странице облака. */
  async function runUpload(f, restore) {
    upStage = restore ? 'upload' : 'hash'; upPaused = false; upParts = null; upPct = 0; speedReset();
    /* Полоса не должна идти назад: если часть придётся послать заново, покажем
       прежний рубеж, а не откат к нулю. */
    const job = api.uploadFileJob(f, (p) => { if (p > upPct) upPct = Math.round(p); speedBytes((f.size || 0) * Math.max(0, Math.min(1, (p - 8) / 90))); }, undefined, restore ? f : undefined);
    job.onStage((st, info) => { upStage = st; upParts = info || null; });
    upJob = job;
    try {
      return await job.promise;
    } finally {
      upJob = null; upPaused = false; upStage = ''; upParts = null;
    }
  }
  /* Сколько файлов — столько и слова: «2 файла», «5 файлов». */
  function fileWord(n) { const a = Math.abs(n) % 100, b = a % 10; if (a > 10 && a < 20) return 'файлов'; if (b > 1 && b < 5) return 'файла'; if (b === 1) return 'файл'; return 'файлов'; }
  function upPause() { if (upJob) { upJob.pause(); upPaused = true; } }
  function upResume() { if (upJob) { upJob.resume(); upPaused = false; } }
  function upCancel() { if (upJob) { upJob.cancel(); upPaused = false; upStage = ''; upParts = null; } }

  /* Перезагрузка страницы оборвала передачу — по записи из хранилища браузера
     её можно дослать с того же места. */
  async function resumePending() {
    const rec = pendUp;
    if (!rec || rec.size <= 0 || upBusy) return;
    upErr = ''; upBusy = true; upName = rec.name; upPct = 0; upVerify = false;
    try {
      const r = await runUpload(rec, true);
      addAtt([upToAtt(r, rec.name)]);
      pendUp = null;
    } catch (e) {
      if (e && (e.stopped || e.cancelled)) { pendUp = null; upErr = 'Загрузка отменена — файл не приложен.'; }
      else { pendUp = rec; upErr = (e && e.message) ? e.message : 'Файл не дошёл — попробуйте ещё раз'; }
    }
    upBusy = false; upPct = 0; upName = '';
  }
  function dropPending() {
    const rec = pendUp; pendUp = null;
    if (rec && rec.id) { try { api.dropPendingUpload(rec.id); } catch (e) { /* необязательно */ } }
  }

  async function attachRepacked() {
    const n = attNote;
    if (!n || n.busy || !n.file) return;
    const asGz = n.kind === 'gz';
    attNote = { ...n, busy: true, text: (asGz ? 'Распаковываю «' : 'Перепаковываю «') + n.name + '» в zip…' };
    try {
      const zip = asGz
        ? await gzToZip(n.file, (st) => { if (attNote) attNote.text = 'Распаковываю «' + n.name + '» (' + st + ')…'; })
        : await tarToZip(n.file, (st) => { if (attNote) attNote.text = 'Перепаковываю «' + n.name + '» в zip (' + st + ')…'; });
      attNote = null;
      upErr = ''; upBusy = true; upPct = 0; upName = zip.name;
      say((asGz ? 'Файл «' + n.name + '» распаковал и свернул в «' : 'Архив «' + n.name + '» перепаковал в «') + zip.name + '» (' + sizeText(zip.size) + ') — прикладываю его: zip агент принимает.', true);
      const r = await runUpload(zip);
      addAtt([upToAtt(r, zip.name)]);
    } catch (e) {
      if (e && (e.stopped || e.cancelled)) {
        attNote = null; upErr = 'Загрузка отменена — файл не приложен.';
      } else {
        attNote = { kind: asGz ? 'gz' : 'tar', file: n.file, name: n.name, busy: false,
          text: (asGz ? 'Этот сжатый файл распаковать не удалось (' : 'Этот архив перепаковать не удалось (') + ((e && e.message) || 'ошибка') + '). Сделайте, пожалуйста, zip из него вручную — такой формат агент принимает.' };
      }
    }
    upBusy = false; upPct = 0; upName = '';
  }

  async function upLocal(files) {
    if (upBusy) return;
    let list = (files || []).filter((f) => f && f.name);
    if (!list.length) return;
    upErr = ''; upBusy = true; upPct = 0; upVerify = false; upStage = 'hash'; upParts = null; upFiles = null; speedReset();
    try {
      if (list.length > UP_MANY) {
        upName = 'сборка архива';
        say('Файлов было ' + list.length + ' — служба принимает к вопросу до ' + UP_MANY + ' файлов, собираю всё в один архив…', true);
        const many0 = list.length;
        const zip = await zipFiles(list);
        say('Файлов было ' + list.length + ' — свернул в один архив (' + sizeText(zip.size) + '), отправляю как один файл.');
        if ((zip.size || 0) > ATT_MAX) {
          attNote = { kind: 'big', file: zip, name: zip.name, busy: false,
            text: 'Подборка из ' + many0 + ' файлов вышла на ' + sizeText(zip.size) + ' — к вопросу служба такой архив не примет (на большом вложении отвечает отказом). Приложите файлы по отдельности или меньшими частями.' };
          upErr = ''; upBusy = false; upPct = 0; upName = ''; upVerify = false;
          return;
        }
        list = [zip];
      } else {
        list = list.slice(0, UP_MANY);
      }
      /* Сперва оглядываем файлы: часть из них агент не принимает как есть —
         такой файл не тащим по сети впустую, а сразу объясняем, что делать. */
      const ready = [];
      for (let f of list) {
        /* Архивы tar агент не читает: служба отвечает отказом, и вопрос не
           уходит. Не тащим такой файл по сети впустую — спрашиваем заранее
           и предлагаем перепаковать в zip. */
        /* Слишком большой файл служба всё равно не примет — она читает вложение
           и на большом отвечает отказом. Не тащим его по сети впустую. */
        if ((f.size || 0) > ATT_MAX) {
          attNote = { kind: 'big', file: f, name: f.name, busy: false,
            text: 'Файл «' + f.name + '» — ' + sizeText(f.size) + '. К вопросу служба принимает файлы примерно до ' + sizeText(ATT_MAX) + ': на большем отвечает отказом («convert file err»). Разделите файл на части — или положите его в облако и дайте ссылку в вопросе.' };
          upErr = ''; upBusy = false; upPct = 0; upName = ''; upVerify = false;
          return;
        }
        const packed = await looksPacked(f);
        if (packed) {
          attNote = packed === 'tar'
            ? { kind: 'tar', file: f, name: f.name, busy: false,
                text: 'Файл «' + f.name + '» агенту не отправить: архивы tar (и .tgz) служба не принимает — отвечает отказом. Могу перепаковать его в .zip: такой формат проходит.' }
            : (packed === 'gz'
              ? { kind: 'gz', file: f, name: f.name, busy: false,
                  text: 'Файл «' + f.name + '» агенту не отправить: сжатые файлы служба не принимает (проверено и на обычном .gz, не только на архиве). Могу распаковать его и приложить в .zip.' }
              : (packed === 'rar'
                ? { kind: 'rar', file: f, name: f.name, busy: false,
                    text: 'Файл «' + f.name + '» — архив rar: служба такие не принимает (отвечает отказом). Распаковать rar прямо в браузере нечем, поэтому распакуйте его и приложите содержимое одним архивом .zip — zip служба принимает.' }
                : { kind: 'other', file: f, name: f.name, busy: false,
                  text: 'Файл «' + f.name + '» агенту не отправить: сжатые файлы этого вида (.bz2, .xz, .zst) служба не принимает. Распакуйте его в .zip и приложите снова.' }));
          upErr = ''; upBusy = false; upPct = 0; upName = ''; upVerify = false;
          return;
        }
        if (/\.(mhtml|mht)$/i.test(String(f.name || ''))) {
          /* Снимок страницы mhtml агент тоже не принимает, но его можно
             превратить в обычный html, вшив ресурсы внутрь. Об этом и говорим. */
          attNote = { kind: 'mhtml', file: f, name: f.name, busy: false,
            text: 'Файл «' + f.name + '» как есть агенту не отправить: снимок страницы mhtml служба не принимает. Преобразую его в обычный html, вшив внутрь картинки и стили.' };
          try {
            const asHtml = await mhtmlToHtmlFile(f);
            if (asHtml) {
              attNote = { kind: 'mhtml', file: asHtml, name: asHtml.name, busy: false,
                text: 'Снимок «' + f.name + '» превратил в «' + asHtml.name + '»' + (mhtmlLastInline ? ' и вшил внутрь ' + mhtmlLastInline + ' файлов' : '') + ' — прикладываю html: его агент принимает.' };
              f = asHtml;
            } else {
              attNote = { kind: 'mhtml', file: f, name: f.name, busy: false,
                text: 'В снимке «' + f.name + '» не нашлось самой страницы — прикладываю файл как есть, но агент может его не принять.' };
            }
          } catch (e) {
            attNote = { kind: 'mhtml', file: f, name: f.name, busy: false,
              text: 'Снимок «' + f.name + '» не разобрался — прикладываю файл как есть, но агент может его не принять.' };
          }
        }
        ready.push(f);
      }

      /* Когда файлов много, отправляем по одному-два: облако просит
         подтвердить вход, если с одной учётной записи уходит слишком много
         передач сразу. Держим не больше нескольких сразу, чтобы связь не
         захлебнулась. */
      const res = [];
      const pct = ready.map(() => 0);
      let doneN = 0;
      const calc = () => { upPct = ready.length ? Math.round(pct.reduce((a, b) => a + b, 0) / ready.length) : 0; };
      const updBytes = () => { let s = 0; for (let q = 0; q < ready.length; q++) s += (ready[q].size || 0) * Math.max(0, Math.min(1, (pct[q] - 8) / 90)); return s; };
      if (ready.length > 1) { upName = ready.length + ' ' + fileWord(ready.length); upFiles = { done: 0, total: ready.length }; }
      const jobs = [];
      const group = {
        pause() { jobs.forEach((j) => j.pause()); },
        resume() { jobs.forEach((j) => j.resume()); },
        cancel() { jobs.forEach((j) => j.cancel()); },
        isPaused() { return jobs.some((j) => j.isPaused()); },
        isStopped() { return jobs.some((j) => j.isStopped()); },
        promise: null
      };
      upJob = group;
      const AT_ONCE_FILES = ready.length > 6 ? 1 : (ready.length > 3 ? 2 : 3);
      let next = 0;
      let jobsStop = false;
      const pump = async () => {
        for (;;) {
          if (jobsStop) return;
          const k = next; next += 1; if (k >= ready.length) return;
          const f = ready[k];
          if (ready.length === 1) upName = f.name;
          const job = api.uploadFileJob(f, (p) => { if (p > pct[k]) pct[k] = Math.round(p); calc(); speedBytes(updBytes()); });
          job.onStage((st, info) => { upStage = st; upParts = info || null; });
          jobs.push(job);
          try { res[k] = { ok: await job.promise }; doneN += 1; if (upFiles) upFiles = { done: doneN, total: ready.length }; pct[k] = 100; calc(); }
          catch (e) {
            /* Проверка безопасности не пропустила передачу. Обычно это значит,
               что разом ушло слишком много: ждём немного и пробуем ещё раз. */
            if (e && e.needVerify && !e.stopped && !e.cancelled && !jobsStop) {
              upStage = 'hash';
              await new Promise((r) => setTimeout(r, 2500));
              try {
                const j2 = api.uploadFileJob(f, (p) => { if (p > pct[k]) pct[k] = Math.round(p); calc(); speedBytes(updBytes()); });
                j2.onStage((st, info) => { upStage = st; upParts = info || null; });
                jobs.push(j2);
                res[k] = { ok: await j2.promise };
                doneN += 1; if (upFiles) upFiles = { done: doneN, total: ready.length };
                pct[k] = 100; calc();
              } catch (e2) { res[k] = { err: e2 }; }
            } else {
              res[k] = { err: e };
              if (e && (e.stopped || e.cancelled)) jobsStop = true;
            }
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(AT_ONCE_FILES, ready.length) }, () => pump()));
      let stopped = false;
      let needV = false;
      const failed = [];
      for (let k = 0; k < ready.length; k++) {
        const r = res[k];
        if (!r || r.err) {
          if (r && r.err && (r.err.stopped || r.err.cancelled)) stopped = true;
          else {
            if (r && r.err && r.err.needVerify) needV = true;
            failed.push((ready[k].name || 'файл') + ': ' + ((r && r.err && r.err.message) || 'не принят'));
          }
        } else {
          addAtt([upToAtt(r.ok, ready[k].name)]);
        }
      }
      if (stopped) upErr = 'Загрузка отменена — файл не приложен.';
      else if (failed.length) {
        /* Когда причина — проверка безопасности, объясняем это прямо и просим
           повторить: со второй попытки файлы уходят по одному и проходят. */
        upErr = needV
          ? 'Облако попросило подтвердить вход — часть файлов не прошла. Отправьте их ещё раз: теперь передаём по одному.'
          : 'Не всё принялось. ' + failed.slice(0, 3).join('; ');
        upVerify = needV;
      }
    } catch (err) {
      if (err && (err.stopped || err.cancelled)) {
        upErr = 'Загрузка отменена — файл не приложен.';
      } else {
        upErr = (err && err.message) ? err.message : 'Файл не приложился — попробуйте ещё раз';
        upVerify = !!(err && err.needVerify);
      }
    }
    upBusy = false; upPct = 0; upName = ''; upParts = null; upFiles = null; upJob = null; upPaused = false;
  }

  /* ---------- файл перетащили в окно беседы ---------- */
  function hasFiles(e) {
    const t = e && e.dataTransfer && e.dataTransfer.types;
    return !!t && Array.prototype.indexOf.call(t, 'Files') >= 0;
  }
  function dragIn(e) {
    if (!hasFiles(e)) return;
    dragDepth++;
    dragging = true;
  }
  function dragOver(e) {
    if (!hasFiles(e)) return;
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    dragging = true;
  }
  function dragOut() {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) dragging = false;
  }
  function dragDrop(e) {
    dragDepth = 0; dragging = false;
    const d = e && e.dataTransfer;
    const files = d ? Array.prototype.slice.call(d.files || []) : [];
    if (files.length) upLocal(files);
  }
  /* Файл вставили из буфера обмена — прикладываем к вопросу так же, как
     перетащенный. Обычный текст не трогаем: он должен попасть в поле ввода. */
  function clipName(f, i) {
    const nm = String((f && f.name) || '');
    if (nm && nm !== 'image.png' && nm !== 'blob') return f;
    const d = new Date();
    const p = (x) => String(x).padStart(2, '0');
    const ext = /png/i.test(f.type) ? 'png' : (/jpe?g/i.test(f.type) ? 'jpg' : (/gif/i.test(f.type) ? 'gif' : (/webp/i.test(f.type) ? 'webp' : 'bin')));
    const name = 'снимок ' + p(d.getDate()) + '.' + p(d.getMonth() + 1) + '_' + p(d.getHours()) + '-' + p(d.getMinutes()) + ' ' + (i + 1) + '.' + ext;
    try { return new File([f], name, { type: f.type || 'application/octet-stream' }); } catch (e) { return f; }
  }
  function onPaste(e) {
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
    upLocal(list.map((f, i) => clipName(f, i)));
  }
  function closeMenus() { attOpen = false; }

  async function send(textArg, attsArg, opts) {
    const text = String(textArg === undefined ? input : textArg).trim();
    if (!text || busy || gate || sendLock) return false;
    /* Отметку ставим до первой поездки к службе: второй Enter, нажатый в это
       же время, видит её и не уходит вторым вопросом. */
    sendLock = true;
    const first = !messages.some((m) => m.role === 'user');
    /* К вопросу идут приложенные файлы; после отправки список очищаем. */
    const sent = attsArg ? attsArg.slice() : attach.slice();
    /* Вопрос и «обдумываю…» показываем сразу, а проверку занятости беседы
       ведём следом: раньше строки ждали её, и между нажатием и появлением
       вопроса была заметная пауза. */
    const um = userMsg(text, sent);
    const am = aiMsg('', 'loading');
    input = '';
    draftKeep();
    if (!attsArg) attach = [];
    tick().then(grow);
    livePaintText = null;
    livePaintId = '';
    messages = messages.concat(um, am);
    /* Свой вопрос — единственный случай, когда вид едет к низу сам: человек
       только что его отправил и ждёт ответа перед глазами. Дальше, пока ответ
       пишется, ленту не двигаем. */
    stickBottom = true;
    scrollDown();
    startBottomPin();
    if (!(await lockBeforeSend())) {
      /* Беседа занята: показанное убираем, написанное возвращаем на место. */
      messages = messages.filter((m) => m.id !== um.id && m.id !== am.id);
      if (!input) input = text;
      if (!attsArg) attach = sent;
      sendLock = false;
      return false;
    }
    busy = true;
    gotText = false;
    queryId = '';
    messageId = '';
    failedResume = '';
    inflightText = text;
    inflightAtts = sent;
    liveDraftText = '';
    liveDraftSteps = null;
    syncCurrent();
    /* Запись кладём сразу: даже если страницу перезагрузят до первого
       кадра, вопрос уже сохранён и не потеряется. */
    const d0 = liveDlg();
    if (d0) setInflight(d0);
    /* Своё новое сообщение сразу попадает в список своих сообщений: оно уже
       стоит в ленте, поэтому пересматривать из-за него всю беседу не нужно. */
    if (countDone && !demo) {
      mineAll = [{ key: 'l:' + um.id, mid: '', uiId: um.id,
                   text: text, ctime: Math.floor(Date.now() / 1000), page: 0, idx: 0 }].concat(mineAll);
      myTotal = mineAll.length;
    }
    if (demo) { demoAnswer(text); sendLock = false; return true; }

    lastByteAt = Date.now();
    streamOpenedAt = Date.now();
    tipAtRenew = 0;
    stream = api.agentStream(Object.assign({
      chatId: chatId,
      isFirst: first || !chatId,
      text: text,
      attachments: sent
    }, makeHandlers(first, false)));
    /* Ответ пишем сами — держим подстраховку на случай, если поток замолчит:
       пока он молчит, показ подтягивается из беседы и файла ответа. */
    startQuietPull(currentId);
    sendLock = false;
    return true;
  }

  /* Последний ли это ответ в беседе: по нему показываем повтор отправки. */
  function isLastAi(m) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const x = messages[i];
      if (x && x.role === 'ai') return x.id === m.id;
    }
    return false;
  }

  /* Ручной повтор: отправляем последний вопрос ещё раз — ровно то, что
     случается при открытии беседы в другой сессии, только по кнопке. */
  function retryFailed() {
    if (busy) return;
    let q = '';
    let atts = [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const x = messages[i];
      if (x && x.role === 'user') { q = String(x.text || '').trim(); atts = (x.attachments || []).slice(); break; }
    }
    if (!q) { say('Не нашёл вопрос для повторной отправки'); return; }
    send(q, atts);
  }

  /* Незаконченный ответ показываем сразу при открытии беседы, не дожидаясь
     службы: иначе на первом обновлении страницы несколько секунд было видно
     прежнее содержимое, и казалось, что вернулся прошлый ответ. */
  function showPendingNow(d) {
    if (demo || !d) return false;
    const rec = (d.inflight && d.inflight.ids) ? d.inflight : null;
    if (!rec || !rec.at || (Date.now() - rec.at >= RESTORE_WINDOW)) return false;
    const q = String(rec.text || '').trim();
    if (!q) return false;
    const draft = (rec.draft && String(rec.draft.text || '').trim()) ? rec.draft : null;
    /* Где в списке стоит наш вопрос. */
    let qi = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role === 'user' && String(m.text || '').trim() === q) { qi = i; break; }
    }
    let bubble = null;
    if (qi < 0) {
      messages = messages.concat(userMsg(q, (rec.atts) || []), aiMsg('', 'loading'));
      bubble = messages[messages.length - 1];
    } else {
      const tail = messages.slice(qi + 1);
      const live = tail.filter((m) => m.role === 'ai' && (m.draft || m.status === 'loading' || m.status === 'waiting'))[0];
      /* В памяти браузера незаконченный ответ лежит спокойным («остановлен»),
         чтобы страница не крутила вечное «Обдумываю…». Но пока запись о
         начатом ответе свежа, служба над ним работает — и это место надо
         снова объявить живым: иначе после обновления страницы под вопросом
         оставалась пустая отметка, а кнопка остановки превращалась в
         отправку. */
      const blanks = tail.filter((m) => m.role === 'ai' && !String(m.text || '').trim() && !(m.blocks && m.blocks.length));
      const blank = blanks.length ? blanks[blanks.length - 1] : null;
      if (live) bubble = live;
      else if (!tail.length) {
        /* Вопрос показан, а живого ответа под ним нет — заводим заново. */
        messages = messages.concat([aiMsg('', 'loading')]);
        bubble = messages[messages.length - 1];
      } else if (blank) {
        /* Под вопросом только пустое место ответа — продолжаем в нём. */
        bubble = blank;
        patch(blank.id, (m) => { m.status = 'loading'; m.note = ''; }, false);
      } else {
        /* Под вопросом уже есть показанный ответ — не мешаем. */
        return false;
      }
    }
    if (!bubble) return false;
    /* Уже показанный ответ не ухудшаем: если на экране есть готовый ответ или
       своя лента шагов, короткий черновик поверх не кладём и в «идёт» не
       переводим. Иначе после перезагрузки готовый ответ откатывался назад
       к более раннему куску и снова выглядел как загружающийся заново. */
    const shownText = String(bubble.text || '');
    const stepIn = !!(bubble.steps && ((bubble.steps.items && bubble.steps.items.length) || (bubble.steps.parts && bubble.steps.parts.length) || bubble.steps.tools));
    const blocksIn = !!(bubble.blocks && bubble.blocks.length);
    const dtxt = draft ? String(draft.text || '') : '';
    if (bubble.status === 'done' && shownText.trim() && dtxt.length <= shownText.length) return false;
    if (blocksIn && dtxt.length <= shownText.length) return false;
    if (draft) {
      /* Черновик кладём, только если он действительно длиннее показанного:
         иначе это шаг назад, а не вперёд. */
      if (shownText.trim() && dtxt.length <= shownText.length) return false;
      liveDraftText = dtxt;
      liveDraftSteps = draft.steps || null;
      patch(bubble.id, (m) => { m.text = dtxt; m.steps = draft.steps || null; m.draft = true; m.note = ''; m.status = 'loading'; }, false);
    } else if (shownText.trim() || stepIn) {
      /* Ни черновика, ни нужды оживлять: ответ уже показан — не трогаем. */
      return false;
    }
    busy = true;
    stickBottom = true;
    dialogs = dialogs.slice();
    scrollDown();
    return true;
  }

  /* Возвращаемся к незаконченному ответу: показываем вопрос и «печатает»,
     затем привязываемся к тому же ответу и дописываем его. */
  async function maybeRestore(d) {
    /* ПРИСМОТР УБРАН: место чтения к хвосту беседы не подтягиваем. */
    return;
    if (demo || !d) { dbg('сторож:нет беседы'); return; }
    if (restoreDone === d.id) { dbg('сторож:уже смотрели'); return; }
    /* На этой странице ответ уже пишется живьём — восстанавливать нечего. */
    if (busy && stream) { dbg('сторож:ответ идёт живьём'); return; }
    /* Список сообщений ещё не поднялся: подождём мгновение — иначе заведём
       вторую реплику ответа и будем следить не за той, что на экране. */
    if (!messages.length && emptyWait < 8) {
      emptyWait++;
      dbg('сторож:пусто, подожду', emptyWait);
      setTimeout(() => { maybeRestore(liveDlg()); }, 400);
      return;
    }
    /* Ответ уже целиком лежит в памяти этого браузера — показываем его
       готовым и привязку заново не запускаем: иначе готовый ответ выглядел
       бы как загружающийся заново и за ним тянулся бы бесконечный присмотр. */
    /* Сперва вернём на экран сам начатый ответ: иначе готовый прежний ответ
       в конце списка обманет сторожа, и он решит, что догонять нечего. */
    /* Но если последний ответ был отменён (в том числе со стороны другого
       клиента) — оживлять нечего: убираем запись о начатом ответе и снимаем
       ожидание, иначе «Обдумываю…» висело бы без конца. */
    {
      const lastC = messages.length ? messages[messages.length - 1] : null;
      if (lastC && lastC.role === 'ai' && lastC.status === 'stopped') {
        dbg('сторож:выход', 'ответ отменён');
        clearInflight(d);
        endRecover();
        busy = false;
        syncCurrent();
        return;
      }
    }
    showPendingNow(d);
    const rec = (d.inflight && d.inflight.ids) ? d.inflight : null;
    const recent = !!(rec && rec.at && (Date.now() - rec.at < RESTORE_WINDOW));
    const last = messages[messages.length - 1];
    const lastAi = (last && last.role === 'ai') ? last : null;
    const lastWait = !!(lastAi && (lastAi.status === 'waiting' || lastAi.status === 'loading'));
    /* Ответ уже готов (он не ждёт и у него есть свой файл) — продолжать нечего.
       Готовый файл ответа появляется ещё до конца записи, поэтому одного
       его присутствия мало: смотрим также на состояние самого ответа. */
    dbg('сторож:вход', { последних: messages.length, запись: !!rec, свежая: recent, ждёт: lastWait, файл: !!(lastAi && lastAi.asset) });
    if (lastAi && lastAi.asset) {
      /* Файл ответа выкладывается ещё до конца записи, поэтому по одному его
         наличию судить о готовности нельзя. Спрашиваем саму службу: пока она
         говорит, что ответ ещё пишется, ответ готовым НЕ объявляем, а несём
         прежний показ дальше и продолжаем присмотр за беседой — он и дочитает
         файл, и допишет текст. Вопрос при этом заново не отправляется. */
      const q0 = (recent && !lastWait) ? await askTailSvc(d).catch(() => null) : null;
      if (lastWait || !(q0 && q0.ok && q0.running)) {
        if (!lastWait) { dbg('сторож:выход', 'ответ готов, файл есть'); clearInflight(d); return; }
      } else {
        dbg('сторож:ответ ещё идёт, досматриваю');
        restoreDone = d.id;
        emptyWait = 0;
        busy = true;
        stickBottom = true;
        patch(lastAi.id, (m) => {
          if (!String(m.text || '').trim() && !(m.blocks && m.blocks.length)) { m.status = 'waiting'; m.note = 'Ответ ещё готовится…'; }
          else { m.status = 'loading'; m.note = ''; }
        }, false);
        beginRecoverLook(lastAi.id);
        syncCurrent();
        if (d.chatId) refreshNewest(d).then(() => { if (!busy) watchTail(d, true); });
        finishAfterReload(d, lastAi.id);
        return;
      }
    }
    const open = openAnswer();
    const openWait = !!(open && (open.status === 'waiting' || open.status === 'loading'));
    if (!recent && !openWait && !lastWait) { dbg('сторож:выход', 'нечего догонять'); clearInflight(d); return; }
    restoreDone = d.id;
    emptyWait = 0;

    let question = recent ? String(rec.text || '').trim() : '';
    if (!question) {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') { question = String(messages[i].text || '').trim(); break; }
      }
    }
    if (!question) { dbg('сторож:выход', 'вопроса нет'); clearInflight(d); return; }

    /* Перезагрузка ничего не перезапускает: вопрос в беседу заново не
       отправляем и к живому потоку не подключаемся — именно это приводило к
       тому, что после обновления страницы ответ начинал грузиться снова.
       Ответ появится сам, когда служба его выложит: за этим присматривает
       отдельный наблюдатель. */
    restoreDone = d.id;
    /* После перезагрузки подключаемся к НЕЗАКОНЧЕННОМУ ответу по его номерам —
       ровно так делает официальный клиент, входя в беседу: служба отдаёт ленту
       размышлений заново с начала, и клиент собирает её наново. Именно поэтому
       у родного клиента лента идёт живьём, а не стоит на старых числах.
       Вопрос при этом НЕ переотправляется. Если служба говорит, что ответ
       закончен или отменён — ничего не перезапускаем, а тихо доводим ответ
       до конца присмотром за беседой. */
    const svcTail = await askTailSvc(d).catch(() => null);
    const stillOpen = !!(svcTail && svcTail.ok && svcTail.running);
    if (!stillOpen) {
      dbg('сторож:после перезагрузки ничего не перезапускаю', svcTail && svcTail.state);
      const tail0 = lastAi || openAnswer();
      if (tail0 && tail0.id) finishAfterReload(d, tail0.id);
      else watchTail(d, true);
      return;
    }
    dbg('сторож:подключаюсь к незаконченному ответу по номерам');
    /* Дальше — прежний, проверенный ход: показать вопрос, привязаться к тому
       же ответу и дописать его вместе с живой лентой. */

    /* Черновик, собранный до перезагрузки: если он есть, показываем его
       сразу, вместо пустых точек, и не стираем — он останется, даже если
       привязаться к живому ответу не удастся. */
    const draft = (rec && rec.draft && String(rec.draft.text || '').trim()) ? rec.draft : null;
    /* Пишем живой ответ в уже показанную реплику. Новую заводим только
       когда незакрытого ответа на экране вовсе нет: иначе он задвоится. */
    let hadShown = false;
    let bubble = open;
    if (!bubble) {
      const haveUser = !!(last && last.role === 'user' && String(last.text || '').trim() === question);
      messages = messages.concat(haveUser ? [] : [userMsg(question, (rec && rec.atts) || [])], [aiMsg('', 'loading')]);
      bubble = messages[messages.length - 1];
      dialogs = dialogs.slice();
      scrollDown();
    }
    if (draft) {
      liveDraftText = draft.text;
      liveDraftSteps = draft.steps || null;
      patch(bubble.id, (m) => { m.text = draft.text; m.steps = draft.steps || null; m.draft = true; m.note = ''; m.status = 'loading'; }, false);
    } else if (bubble && (String(bubble.text || '').trim() || (bubble.blocks && bubble.blocks.length) || bubble.steps)) {
      /* Ответ служба отдаёт заново с самого начала — новый текст сам собой
         продолжится (одинаковое начало не задваивается). Прежний показ НЕ
         убираем: во время обновления страницы он и есть самое ценное — без
         него пузырь оставался пустым, а вернуться к нему было нечем. */
      hadShown = true;
      patch(bubble.id, (m) => { m.note = ''; m.status = 'loading'; }, false);
      scrollDown();
    }

    const qid = (rec && rec.ids.queryId) || bubble.queryId || '';
    const mid = (rec && rec.ids.messageId) || bubble.messageId || '';
    /* Без номера вопроса привязаться нельзя — возвращаем прежний показ
       и пусть ответ доберётся обычным путём. */
    if (!qid) {
      unStash(bubble.id);
      dbg('сторож:без номеров', bubble.id);
      /* Спросим у службы, идёт ли ответ. Если он уже закончился — не показываем
         «Обдумываю…» и не крутим присмотр: просто добираем готовый ответ из
         беседы. Иначе после перезагрузки готовый ответ проигрывался заново и
         выглядел как загружающийся. */
      const svc0 = await askTailSvc(d);
      const stillRun = !!(svc0 && svc0.ok && svc0.running);
      if (!stillRun) {
        busy = false;
        const d0 = liveDlg();
        if (d0 && d0.chatId) await refreshNewest(d0);
        const lm = messages.length ? messages[messages.length - 1] : null;
        if (lm && lm.role === 'ai') {
          patch(lm.id, (m) => {
            if (String(m.text || '').trim() || (m.blocks && m.blocks.length)) {
              m.status = 'done'; m.note = ''; m.steps = closeSteps(m.steps);
            }
          }, false);
        }
        if (!pendingTail()) { clearInflight(d); endRecover(); syncCurrent(); return; }
      }
      /* Ответ ещё идёт — держим тот же вид, что и при живом ответе. */
      busy = true;
      stickBottom = true;
      beginRecoverLook(bubble.id);
      syncCurrent();
      const d1 = liveDlg();
      if (d1 && d1.chatId) refreshNewest(d1).then(() => { if (!busy) watchTail(d1, true); });
      finishAfterReload(liveDlg(), bubble.id);
      return;
    }

    busy = true;
    gotText = false;
    chatId = d.chatId;
    queryId = qid;
    messageId = mid;
    inflightText = question;
    resumeRebuild = !!draft;
    resumeBehind = !!draft;
    resumeLen = 0;
    livePaintText = null;
    stickBottom = true;
    dbg('сторож:с номерами', { qid: qid.slice(-6), mid: mid.slice(-6), черновик: !!draft });
    setInflight(d);
    syncCurrent();
    scrollDown();
    /* Пока служба молчит, показываем ход рассуждений сами — как при живом
       ответе. Черновик уже даёт настоящую ленту, тогда только оживляем её. */
    beginRecoverLook(bubble.id);

    lastByteAt = Date.now();
    streamOpenedAt = Date.now();
    stream = api.agentStream(Object.assign({
      resume: true,
      chatId: chatId,
      queryId: queryId,
      messageId: messageId,
      isFirst: false,
      text: question
    }, makeHandlers(false, true)));
    /* Если прежний показ убран — ждём недолго: скорее всего, ответ уже готов
       и привязка промолчит. Когда показывать нечего — ждём спокойно. */
    armRestoreGuard(currentId, hadShown ? 5000 : 25000, bubble.id);
    /* И следим за тишиной в привязке: замолчала — добираем ответ из беседы. */
    watchQuietResume(currentId);
    /* Ответ мог остаться недописанным — доводим его до конца. */
    finishAfterReload(liveDlg(), bubble.id);
  }

  async function stop() {
    if (!busy) return;
    /* Оборванный перезагрузкой ответ тоже останавливаем: прекращаем присмотр
       и снимаем показ «Обдумываю…», чтобы не осталось ни точек, ни ложного
       ожидания. */
    if (finishTimer) { clearTimeout(finishTimer); finishTimer = 0; }
    if (recoverMid) patch(recoverMid, (m) => { if (!String(m.text || '').trim()) m.status = 'stopped'; }, false);
    endRecover();
    closeStream();
    releaseLock();
    const ids = { chatId: chatId, queryId: queryId, messageId: messageId };
    patchLast((m) => { m.status = 'stopped'; m.steps = closeSteps(m.steps); });
    busy = false;
    dropBottom();
    clearInflight(liveDlg());
    /* Помним в этой сессии, что ответ остановили именно мы: служба закроет
       обмен чуть позже, а страница уже не должна считать его идущим. */
    if (messageId) {
      if (stopCache.chat !== chatId) stopCache = { chat: chatId, at: Date.now(), ids: new Set() };
      stopCache.ids.add(String(messageId));
    }
    syncCurrent();
    say('Остановлено');
    if (queryId && messageId) api.aiStop(ids);
  }

  async function copyText(t) {
    const text = plainText(t);
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', 'readonly');
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      say('Ответ скопирован');
    } catch (e) {
      say('Скопировать не получилось — выделите текст вручную');
    }
  }


  /* Скачиваем файл: ссылку берём у службы, а байты — у своего помощника,
     вместе с вашими куки. Файл приходит целиком, с расширением и сразу
     в загрузки — без новой вкладки. */
  async function grab(f, m) {
    const name = saveName(f);
    say('Готовим ссылку: ' + name + '…', true);
    /* Ссылку берём тем же путём, что и показ справа: у файлов из беседы она
       часто выдаётся, только если спросить её вместе с беседой и её вопросом.
       Поэтому не ждём перезагрузки страницы — просим ссылку сразу и с теми же
       номерами. */
    const ctx = { chatId: chatId, queryId: (m && m.queryId) || '', toType: toTypeOf(f), filename: f.filename || f.title || '' };
    const wrap = (d) => api.blobUrl(d, f.filename || f.title || '', '', true);
    try {
      const dlink = await api.rawUrlOf(f, ctx);
      if (!dlink) { say('У этого файла нет ссылки для скачивания'); return; }
      /* Ссылка у службы живёт недолго. Если с этой не выйдет — попросим
         свежую (fresh) и повторим попытку. */
      const getUrl = async (fresh) => {
        const d = await api.rawUrlOf(f, fresh ? Object.assign({}, ctx, { fresh: true }) : ctx);
        return d ? wrap(d) : '';
      };
      startDownload(wrap(dlink), name, f.size, dlHook, { getUrl: getUrl, linkAt: f.linkAt || 0 });
    } catch (e) {
      say((e && e.message) || 'Скачать не получилось');
    }
  }

  /* ---------- просмотр вложений: панель справа ---------- */
  let pv = $state(null);        // { kind: 'image'|'video'|'audio'|'file', items: [], index: 0 }
  let pvTok = null;     // current viewer object while a file is being loaded
  let pvGen = 0;        // счёт показов: по нему прежний показ видит, что его сменили
  let pvPage = $state(0);       // выбранная страница документа — из ряда картинок страниц
  let badImg = $state({});      // снимки, которые наша сторона не смогла отдать, — показываем значок
  let pvOpen = $state(false);   // панель показана
  let pvText = $state('');      // текст файла или выбранной записи архива
  let pvHtml = $state('');      // тот же текст, но уже размеченный для показа
  let pvMode = $state('');      // как его показываем: разметка, страница, код, Word
  let pvFull = $state(false);   // «как есть» вместо разметки
  let pvSnap = $state(false);   // снимок веб-страницы, у которого не хватает частей
  let pvMhtml = false;  // снимок одним файлом (mhtml), развёрнутый в страницу
  let pvNote = $state('');      // пояснение, если посмотреть нельзя
  let pvEntry = $state('');     // имя записи, которую сейчас читаем (как в облаке)
  let pvArc = null;     // разбор архива: из него дочитываем запись по требованию
  let pvStack = [];     // раскрытые упаковки: верхняя — открытая сейчас
  let pvDepth = $state(0);   // сколько упаковок раскрыто — для кнопки «назад»
  let pvPath = $state('');   // что открыто сейчас: имя файла и путь по упаковкам
  /* Код файла или записи можно выполнить не выходя из панели — с правкой и выводом. */
  let pvRun = $state(false);
  const pvRunName = $derived(pvEntry && pvText ? pvEntry : docNameFor(pvCur() || {}));
  /* Имя в беседе может прийти без расширения — вид берём у службы, как и везде
     в этой панели: иначе кнопка не появилась бы у настоящего сценария. */
  const pvCanRun = $derived(!!pvText && isJsName(pvRunName));

  /* Ссылки внутри документа не должны уводить со страницы: адрес в этом
     окне — часть самого приложения, и переход по сноске или оглавлению
     раньше разрушал беседу. Теперь прокручиваем к нужному месту внутри
     документа, а внешнюю ссылку открываем отдельной вкладкой. */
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
  let pvRaw = '';       // адрес, по которому файл удалось посмотреть (пригодится для скачивания)
  let pvDocEl = $state(null);   // место, куда встал размеченный документ Word
  let pvBytes = $state(null);   // сам файл Word: вид переключаем без новой загрузки
  let pvPageOn = $state(false); // показываем документ страницами — как он свёрстан в файле
  let pvRevOn = $state(true);   // документ Word: показывать ли правки рецензента
  let pvRev = $state(false);    // есть ли в документе правки рецензента
  let pvPageEl = $state(null);  // место, куда встали страницы документа
  let pvPageBox = null; // та сборка документа, что сейчас показана страницами
  let pvFitObs = null;  // следит за шириной окна: постраничный вид не должен уезжать вбок
  let pvPrep = null;     // документ, разбитый на страницы, — готовится в фоне
  let pvPageReady = $state(false); // разбивка готова: «как в Word» открывается сразу
  let pvPrepBusy = false;
  const DOCX_PREP_MAX = 6000000;   // крупнее этого — страницы готовим по требованию
  /* Крупный архив в страницу сами не тянем: перечень записей спрашиваем у
     службы — она разбирает архив на своей стороне. Своими руками читаем
     только небольшой файл, иначе страница «вечно читает», ничего не показывая. */
  const ARCH_SELF_MAX = 24 * 1024 * 1024;
  const DOCX_PREP_NODES = 8000;    // и если в документе очень много элементов
  let pvPageNote = $state('');  // сколько страниц собрано
  let pvPageCount = $state(0);  // страниц в документе Word — по нашей сборке
  let docImgs = [];     // картинки документа, ещё не подставленные в текст
  let docUrls = [];     // готовые ссылки на показанные картинки (освобождаем при закрытии)
  /* С какого размера документ собираем в фоне: небольшой файл быстрее показать
     сразу, чем заводить для него отдельный поток. */
  const DOCX_BIG = 400000;
  let pvEntries = $state([]);   // содержимое архива
  let pvUnpack = $state(0);
  let pvTab = $state('');       // выбранная запись архива
  let pvMore = $state(null);    // место, с которого продолжить большой текст
  let pvPart = $state(false);
  let pvSize = $state(0);      /* сколько всего в файле — чтобы показать, что уже прогружено */
  let pvPlain = $state(false); /* код без подсветки — переключатель тот же, что и в облаке */
  /* Упаковка, которую по кускам не разобрать: показать её содержимое можно,
     только скачав архив целиком. Тогда спрашиваем человека и показываем
     ход — сколько уже получено. */
  let pvDl = $state(null);   // {raw, name, size, busy, got, total, err} или null
  /* Архив, скачанный в браузер по явной просьбе человека: пока его нет,
     записи, которые нельзя выдать по частям, открыть нечем. */
  let pvArcLocal = $state(false);
  let pvArcPct = $state(0);
  let pvArcGot = $state(0);
  let pvArcTotal = $state(0);
  let pvArcSpeed = $state('');
  let pvArcLeft = $state('');
  let pvArcBusy = $state(false);
  let pvBody = $state(null);   /* окно просмотра: помним его прокрутку при догрузке */
  /* Ширина боковой панели просмотра. Ноль — ширина по оформлению; свою ширину
     человек задаёт, потянув за левый край панели, и она запоминается. */
  let pvWidth = $state(0);
  let pvPanelEl = $state(null);
  let pvGrip = $state(null);
  /* «Заполнение по ширине»: снимок растёт вместе с панелью — во всю её ширину,
     а по высоте прокручивается. Стрелки переключения лежат прямо на снимке и
     видны по умолчанию: щёлкнули по снимку — они ушли, щёлкнули ещё раз — вернулись. */
  let pvFit = $state(true);
  let pvNav = $state(true);
  /* Заполнение по ширине включаем для самих снимков: у прочих видов размер
     задан их собственными правилами. */
  let pvFillNow = $derived(!!pv && pv.kind === 'image' && !pvBytes && pvFit);
  /* Ширина панели: правила общие с облаком (см. src/lib/pvpanel.js). */
  const PV_W_MIN = 300;
  pvWidth = pvSavedWidth();
  /* Потянули за левый край панели: новую ширину считаем по месту указателя. */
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
  let pvTop = 0;       /* место чтения, которое держим сами */
  let pvKeep = 0;      /* присмотр за местом: пока вид перестраивается */
  let pvUser = 0;      /* человек сам крутит — тогда не вмешиваемся */
  let pvWatch = 0;     /* присмотр за местом, пока открыт просмотр */
  let pvLast = 0;      /* где прокрутка была на прошлой проверке */   // перечень архива показан не весь
  /* Номера беседы и вопроса того файла, который открыт: по ним служба отдаёт
     адрес и для вложений из переписки — иначе для них просмотра не было. */
  let pvCtx = { chatId: '', queryId: '' };

  function canPreview(f) {
    return !!(f && (f.preview || f.url || api.docIdOf(f)));
  }

  /* Вид показа для файла. У ваших вложений он раньше всегда был «просто файл»,
     поэтому картинка уходила в просмотр текста и архивов и честно отвечала
     «онлайн-просмотр недоступен». Теперь вид берём из самого файла: картинка,
     звук, видео, документ — а «файл» только для того, что и правда файл. */
  const PDF_EXT = ['pdf'];
  function previewKind(f, base) {
    if (base === 'image' || base === 'video' || base === 'audio') return base;
    const k = kindOf(f);
    if (k !== 'file') return k;
    return PDF_EXT.indexOf(kindOfFile(f)) >= 0 ? 'pdf' : 'file';
  }

  /* Смотрим, что за файл: архив, текст или что-то ещё. */
  function kindOfFile(f) {
    const name = String((f && (f.filename || f.title)) || '');
    const dot = name.lastIndexOf('.');
    return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
  }

  function nameOfFile(f) {
    const x = f || {};
    return x.filename || x.title || x.name || 'Вложение';
  }

  /* Имя файла вместе с расширением: у вложений из ответа расширение лежит не
     в самом имени, а в поле вида файла. Без него разметку, подсветку и файлы
     Word показать нельзя — они не узнаются по имени. */
  /* Служба сама называет вид файла. Для снимков веб-страницы имя приходит
     обрезанным: у файла «….docx.mhtml» в имени остаётся «….docx», а вид
     служба пишет html. Такой файл показываем страницей, а не документом Word. */
  const PAGE_EXTS = ['html', 'htm', 'mhtml', 'mht'];
  const DOC_EXTS = ['docx', 'doc', 'xls', 'xlsx', 'ppt', 'pptx'];
  function servedKind(f) {
    return String((f && (f.content_type || f.file_type || f.ext)) || '')
      .toLowerCase().replace(/^\./, '').replace(/[^a-z0-9]/g, '');
  }
  /* Имя говорит «документ», а служба — «страница»: настоящее расширение в имени
     обрезано, и показывать файл надо страницей. */
  function pageByName(f) {
    return PAGE_EXTS.indexOf(servedKind(f)) >= 0 && DOC_EXTS.indexOf(extOf(f)) >= 0;
  }
  function shownExtOf(f) { return pageByName(f) ? 'html' : extOf(f); }

  function docNameFor(f) {
    const base = String(nameOfFile(f) || '');
    const cut = base.replace(/\.[A-Za-z0-9]{1,8}$/, '');
    if (pageByName(f)) return cut + '.html';
    const tail = (/\.([A-Za-z0-9]{1,8})$/.exec(base) || [])[1] || '';
    /* Служба называет вид файла точнее имени: у сценария в имени остаётся
       «….user», а вид — js. Верим службе, иначе код показывался бы простым
       текстом — без подсветки, без надписи языка и без переключателя. */
    const served = servedKind(f);
    if (served && served !== tail && previewMode('имя.' + served) !== 'other') return cut + '.' + served;
    if (tail) return base;
    const e = String(extOf(f) || '').replace(/[^A-Za-z0-9]/g, '');
    return e ? base + '.' + e : base;
  }

  /* Открываем панель. Место в списке запоминаем в исходном списке,
     поэтому в заголовке всегда тот файл, который открыт сейчас. */
  /* Присмотр за местом чтения, пока открыт просмотр. Если вид перестроился и
     прокрутку отбросило к началу — возвращаем прежнее место. Обычное чтение не
     трогаем: пока человек крутит или прокрутка просто едет, запоминаем новое. */
  function pvWatchOn() {
    if (pvWatch) return;
    pvLast = pvBody ? pvBody.scrollTop : 0;
    pvWatch = setInterval(() => {
      const el = pvBody;
      if (!el) return;
      const now = el.scrollTop;
      const moved = Math.abs(now - pvLast);
      pvLast = now;
      const recent = Date.now() - pvUser < 1200;
      const thrownUp = now < 400 && pvTop > 800 && !recent;
      if (thrownUp) {
        try { el.scrollTop = pvTop; } catch (e) { /* окно уже закрыто */ }
        pvLast = pvTop;
        return;
      }
      if (recent || (moved > 0 && moved <= 400)) pvTop = now;
    }, 140);
  }
  function pvWatchOff() { if (pvWatch) { clearInterval(pvWatch); pvWatch = 0; } }

  const shownImg = new Map();
  function shownKeyOf(f) {
    const s = f || {};
    return String(api.docIdOf(s) || s.doc_id || s.filename || s.url || s.preview || '');
  }
  /* Адрес снимка, уже показанного в самой беседе: помним его и берём тот же
     самый для бокового просмотра. Так картинка не скачивается второй раз —
     она уже загружена и лежит у браузера. */
  function shownLink(f, url) {
    const k = shownKeyOf(f);
    if (k && url) shownImg.set(k, url);
    return url;
  }

  $effect(() => {
    if (!pv || pv.busy) return;
    if (!(pvText || pvHtml || pv.link || pvEntries.length)) return;
    histRemember();
  });

  function extLow(nm) {
    const s = String(nm || '');
    const i = s.lastIndexOf('.');
    return i >= 0 ? s.slice(i + 1).toLowerCase() : '';
  }

  /* ---------- история просмотра в беседе ----------

     Лента недавних файлов есть и здесь: та же самая, что в облаке — у каждого
     файла миниатюра, а щелчок по карточке открывает его. Своё содержимое файл
     беседы узнаёт по имени, а файл облака — по номеру. */
  let histOn = $state(false);
  let histMorph = $state(false);
  let histImg = $state(null);
  let histDone = '';
  let histDonePic = false;
  let histDoneList = false;
  /* Документ PDF: первая страница, нарисованная при показе, становится
     снимком в истории. pdfFail — разбор не поддался, тогда показываем
     документ прежней рамкой браузера (но без полосы инструментов).
     pdfAlt — запасной адрес файла через нашу службу. */
  let pvPdfThumb = $state('');
  let pvPdfFail = $state(false);
  let pvAlt = $state('');
  /* История в боковой панели: тот же список недавних, только без окна показа
     файла. Так она доступна всегда — даже когда ни один файл не открыт. */
  let histSide = $state(false);
  let histPanelEl = $state(null);

  function histRemember() {
    const f = pvCur();
    if (!f || !pv) return;
    const nm = pvName();
    const k = histKey(f, nm);
    if (!k) return;
    const pic = pv.kind === 'image' && !!histImg && histImg.complete && histImg.naturalWidth > 0;
    let thumb = pic ? histImageThumb(histImg) : '';
    /* Снимок из списка беседы: его копию держит служба, поэтому у записи
       остаётся картинка и тогда, когда снимок с самого файла не выходит. */
    if (!thumb && (pv.kind === 'image' || pv.kind === 'video') && f.thumbs) {
      const th = f.thumbs.url1 || f.thumbs.url2 || '';
      if (th) thumb = api.toLocalMedia(th);
    }
    /* Начало документа PDF: страницу нарисовали при показе — её и кладём
       в историю, чтобы документ узнавался по первой странице. */
    if (!thumb && pv.kind === 'pdf' && pvPdfThumb) thumb = pvPdfThumb;
    /* Упаковка: перечень её записей — он нужен и для снимка записи. */
    const list = pvEntries.length ? histListLines(pvEntries, sizeText, 60) : null;
    const hasList = !!(list && list.length);
    const t = pvText || (pvHtml ? histTextFromHtml(pvHtml) : '');
    const lines = histSnip(t);
    /* Снимок файла: одна картинка на любой файл — у картинок сама картинка,
       у остальных как выглядит их показ. Показ записи от этого проще: в
       ленте недавних всегда картинка либо слово вида. */
    const kind = pv.kind === 'image' ? 'pic' : pv.kind;
    const snap = thumb ? '' : fileSnap({ mode: kind, name: nm, ext: extLow(nm), text: t, lines, list, html: pvHtml });
    const picShot = !!(thumb || snap);
    if (histDone === k && (histDonePic || !picShot) && (histDoneList || !hasList)) return;
    histDone = k; histDonePic = picShot; histDoneList = hasList;
    /* Живой снимок картинки: адрес той самой картинки, что показана в панели.
       Его и держит карточка истории — тогда она выглядит в точности как панель;
       не откроется — подставим снимок панели. */
    const shownSrc = !thumb && pv.kind === 'image'
      ? (((histImg && (histImg.currentSrc || histImg.src)) || '') || (pv.link || ''))
      : '';
    histAdd({
      key: k, name: nm, ext: extLow(nm), at: Date.now(),
      thumb: thumb || snap, list, word: histWord(pv.kind === 'image' ? 'pic' : pv.kind),
      src: shownSrc,
      chatKind: pv.kind, item: histItemOf(f, nm)
    });
  }
  function histPicLoaded() { histDone = ''; histDonePic = false; histRemember(); }
  /* Первая страница PDF нарисована — она становится снимком в истории. */
  function pvPdfFirst(url) {
    if (!url) return;
    pvPdfThumb = url;
    histDone = ''; histDonePic = false;
    histRemember();
  }

  /* Открыть или закрыть историю: панель уменьшается и встаёт в ленту недавних,
     при выборе файла — разворачивается обратно. Где переходы вида не
     поддерживаются, просто переключаем. */
  function histToggle() {
    const open = !histOn;
    const plain = () => { histOn = open; histMorph = open; };
    if (typeof document === 'undefined' || !document.startViewTransition) { plain(); return; }
    /* Имя перехода вешаем на само содержимое окна, а не на всё окно:
       лента недавних лежит внутри окна, и две одинаковые метки на одном
       пути браузер не принимает. */
    const el = pvBody;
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
    if (tr) {
      if (tr.ready && tr.ready.catch) tr.ready.catch(() => {});
      if (tr.updateCallbackDone && tr.updateCallbackDone.catch) tr.updateCallbackDone.catch(() => {});
      if (tr.finished && tr.finished.then) tr.finished.then(done, done); else done();
    } else done();
  }

  /* ---------- история как боковая панель ----------

     Список недавних можно открыть и без файла: он встаёт в ту же боковую
     панель, что и окно показа, и остаётся доступным кнопкой в шапке. */
  function toggleHistSide() {
    histSide = !histSide;
    if (histSide) histOn = false;
  }
  function closeHistSide() { histSide = false; }

  function sideGripDown(e) {
    if (e.button !== undefined && e.button !== 0) return;
    const box = histPanelEl ? histPanelEl.getBoundingClientRect() : null;
    pvGrip = { x: e.clientX, startW: box ? box.width : (pvWidth || 600) };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* необязательно */ }
    e.preventDefault();
  }
  function sideGripMove(e) {
    if (!pvGrip) return;
    pvWidth = pvClampWidth(pvGrip.startW + (pvGrip.x - e.clientX));
  }

  /* Выбрали запись в списке: файл беседы показываем здесь же, файл облака —
     тем же путём, что и из списка файлов. */
  function histPickSide(e) {
    const h = (e && e.detail) || {};
    if (!h.item) return;
    histSide = false;
    if (h.chatKind) { openPreview(h.chatKind, [h.item], 0, {}); return; }
    if (h.item.fs_id) { openItem(h.item, h.dir || ''); return; }
    histSide = true;
  }

  /* Выбрали карточку: знакомый файл беседы показываем здесь же, а файл облака
     открываем тем же путём, что и из списка файлов. */
  function histPick(e) {
    const h = (e && e.detail) || {};
    if (!h.item) return;
    if (h.chatKind) { histOn = false; histMorph = false; openPreview(h.chatKind, [h.item], 0, {}); return; }
    if (h.item.fs_id) { histOn = false; histMorph = false; openItem(h.item, h.dir || ''); return; }
    histToggle();
  }

  function openPreview(kind, items, index, ctx) {
    if (histSide) histSide = false;
    pvWatchOn();
    const src = items || [];
    const c = ctx || {};
    pvCtx = { chatId: c.chatId || chatId || '', queryId: c.queryId || queryId || '' };
    const list = src.map((f) => ((f && (api.docIdOf(f) || f.raw || f.preview || f.url)) ? f : null));
    if (!list.some(Boolean)) { say('У этих файлов нет предпросмотра'); return; }
    let i = index || 0;
    if (!list[i]) i = list.findIndex(Boolean);
    if (i < 0) i = 0;
    const cur = list[i] || {};
    const show = previewKind(cur, kind);
    pvText = ''; pvNote = ''; pvEntries = []; pvUnpack = 0; pvTab = ''; pvMore = null; pvSize = 0; pvPart = false;
    pvRun = false;
    /* Имя записи архива — тоже память о прошлом файле: без этой очистки имя
       прежней записи оставалось и решало за новый файл, поэтому у сценария
       после открытия архива пропадала кнопка «Выполнить код». */
    pvEntry = '';
    pvArc = null;
    pvStack = []; pvDepth = 0; pvPath = '';
    pvPage = 0;
    /* Стрелки поверх снимка показываем сразу: спрятать их можно щелчком по
       самому снимку. */
    pvNav = true;
    pv = null;
    pvPdfThumb = ''; pvPdfFail = false; pvAlt = '';
    pv = { kind: show, base: kind, items: list, index: i, cur: cur, link: '', busy: true, failed: false, viaHelper: false, stage: 0 };
    pvOpen = true;
    const gen = ++pvGen;
    if (show === 'file') loadFileView(gen); else loadPreview();
  }

  /* Адрес файла для показа. Порядок такой: адрес с подписью из сведений о
     файле, затем ссылка на скачивание (с номерами беседы, если они есть),
     затем — снимок, который служба дала вместе с вложением. */
  async function pvUrl(f) {
    const src = f || {};
    let raw = src.raw || '';
    if (!raw) {
      try {
        raw = await api.rawUrlOf(src, { chatId: pvCtx.chatId, queryId: pvCtx.queryId, toType: toTypeOf(src), filename: nameOfFile(src) });
      } catch (e) { raw = ''; }
    }
    if (!raw) { raw = src.preview || src.url || ''; if (raw) api.markLinkSrc(src, 'snap'); }
    return raw || '';
  }

  /* Своя ссылка на тот же файл из облака.

     У вложения беседы служба часто не может взять файл по его адресу — её
     ответ так и звучит: «файл не скачался». Из-за этого архив в беседе не
     открывался вовсе, хотя в облаке тот же самый файл открывается: там ссылку
     берут из своего облака, а не из вложения. Берём её так же — и тогда в
     беседе архив открывается ровно так же, как в облаке. */
  async function ownRawOf(fn, size) {
    try {
      const own = await api.findOwnFile(fn, size || 0);
      if (own && own.fs_id) {
        const link = await api.downloadLink(own.fs_id);
        if (link && link !== '#') return link;
      }
    } catch (e) { api.tlog('своё облако для архива не ответило:', String((e && e.message) || e)); }
    return '';
  }

  /* Читаем текст сами — тем же путём, что и сайт. Так открываются файлы,
     которые помощник разобрать не смог, а служба адрес всё-таки дала. */
  /* Читаем текст сами — тем же путём, что и сайт. Так открываются файлы,
     которые помощник разобрать не смог, а служба адрес всё-таки дала. */
  async function localText(raw, name) {
    if (!raw) return null;
    const tries = [api.toLocal(raw)];
    for (let i = 0; i < tries.length; i++) {
      const u = tries[i];
      if (!u || (i > 0 && u === tries[0])) continue;
      try {
        const res = await fetch(u, { credentials: 'same-origin' });
        if (!res.ok) continue;
        const text = await res.text();
        if (!text || text.length > 3000000) continue;
        const head = text.slice(0, 4000);
        if (head.indexOf('\u0000') >= 0) continue;
        return text;
      } catch (e) { /* пробуем следующий адрес */ }
    }
    return null;
  }

  /* ---------- показ документов ----------
     Разметку, страницу и файл Word собираем здесь же, в окне: файл берём у
     службы как есть. Так видно сам документ, а не только его текст. */
  /* Веб-страницу (html/htm/xhtml) показываем отдельно от простого текста: её
     открываем как страницу, а исходный код оставляем по кнопке. */
  /* Правило о том, что считать страницей, лежит в общем разборе — то же самое,
     по которому решает и предпросмотр в облаке. */
  function isHtmlName(name) { return isPageName(name); }
  /* Пояснение к странице, сохранённой одним файлом (mhtml). Слова те же,
     что и в облаке: пояснение живёт в общем разборе. */
  function htmlNote() {
    if (pvSnap) return mhtmlNote(false);
    if (pvMhtml) return mhtmlNote(true);
    return '';
  }
  function formText(fname, text) {
    const mode = docKind(fname);
    pvMode = mode;
    pvFull = false;
    pvPlain = false;
    pvSnap = false;
    pvMhtml = false;
    /* Своя разметка — у разметки (md), страница — у веб-страницы (html);
       Word собирается отдельно. Всё остальное показываем простым текстом. */
    if (mode === 'md') pvHtml = renderMarkdown(text);
    else if (isCodeName(fname)) { pvMode = 'code'; pvHtml = renderCodeFile(text, fname); }
    else if (isHtmlName(fname)) {
      pvMode = 'html'; pvHtml = String(text == null ? '' : text);
      /* Снимок веб-страницы, сохранённый одним файлом (mhtml): разворачиваем
         его в одну самостоятельную страницу, вшивая картинки и стили внутрь.
         Если составные части не дошли, страница не рисуется — показываем
         исходный текст и говорим об этом прямо. Скрипты самой страницы при
         показе выполняются — рамка изолированная. */
      if (isMhtmlText(pvHtml, fname)) {
        const got = mhtmlToHtml(pvHtml, '');
        if (got.html && !/cid:/i.test(got.html)) { pvHtml = got.html; pvMhtml = true; return; }
        pvFull = true; pvSnap = true; pvNote = htmlNote(); return;
      }
      if (/cid:|multipart\/related/i.test(pvHtml)) { pvFull = true; pvSnap = true; }
    } else pvHtml = '';
  }


  /* Небольшая пауза: нужна, чтобы не ждать разбор вечно. */
  function waitMs(ms) { return new Promise((r) => setTimeout(r, ms)); }

  /* Показываем документ Word страницами — так, как он свёрстан в файле.
     Собираем в стороне, чтобы уже видимое не мигало: готовые страницы
     занимают место того, что показано сейчас. Не вышло — говорим «нет»,
     и файл покажет обычный путь. */
  /* Миниатюры страниц: в ленте внизу показываем уменьшенные копии самих
     страниц файла. Копию берём у уже собранных страниц, оформление держим
     одним общим набором, чтобы не повторять его сотни раз. */
  let miniSheet = null, miniExtra = null, miniObs = null;
  const miniLive = new Map();
  function miniSource() { return pvPrep || pvPageBox; }
  function miniSheets() {
    if (miniSheet) return [miniSheet, miniExtra];
    const h = miniSource() && miniSource().__docxBox;
    if (!h || typeof CSSStyleSheet !== 'function' || !CSSStyleSheet.prototype.replaceSync) return null;
    let css = '';
    Array.prototype.slice.call(h.sh.querySelectorAll('style')).forEach((st) => { css += st.textContent || ''; });
    if (!css) return null;
    try {
      miniSheet = new CSSStyleSheet();
      miniSheet.replaceSync(css);
      miniExtra = new CSSStyleSheet();
      miniExtra.replaceSync('.mini-copy{transform:scale(.0539);transform-origin:top left;margin:0 !important;' +
        'box-shadow:none !important;border:0 !important}');
    } catch (e) { miniSheet = null; miniExtra = null; return null; }
    return [miniSheet, miniExtra];
  }
  function miniFill(span) {
    if (!span || miniLive.has(span)) return;
    const h = miniSource() && miniSource().__docxBox;
    const sheets = miniSheets();
    if (!h || !sheets) return;
    const src = h.box.querySelectorAll('section.docx')[+span.getAttribute('data-pg')];
    if (!src) return;
    const wrap = document.createElement('div');
    wrap.className = 'mini-page';
    try {
      const sh = wrap.attachShadow({ mode: 'open' });
      sh.adoptedStyleSheets = sheets;
      const copy = src.cloneNode(true);
      copy.classList.add('mini-copy');
      sh.appendChild(copy);
    } catch (e) { return; }
    span.appendChild(wrap);
    miniLive.set(span, wrap);
  }
  function miniClear(span) {
    const el = miniLive.get(span);
    if (!el) return;
    try { if (el.parentNode) el.parentNode.removeChild(el); } catch (e) {}
    miniLive.delete(span);
  }
  function miniStop() {
    if (miniObs) { try { miniObs.disconnect(); } catch (e) {} miniObs = null; }
    miniLive.forEach((el, span) => { try { if (el.parentNode) el.parentNode.removeChild(el); } catch (e) {} });
    miniLive.clear();
  }
  function miniStart() {
    miniStop();
    if (!('IntersectionObserver' in window)) return;
    const list = Array.prototype.slice.call(document.querySelectorAll('.pv-thumb-mini'));
    if (!list.length) return;
    miniObs = new IntersectionObserver((rows) => {
      rows.forEach((r) => { if (r.isIntersecting) miniFill(r.target); else miniClear(r.target); });
    }, { rootMargin: '400px' });
    list.forEach((sp) => miniObs.observe(sp));
  }

  /* Готовый постраничный документ должен оставаться на своём месте, даже
     если окно перерисуется во время сборки.
     ВРЕМЕННО: это подстраховка на время перерисовок; при следующем заходе в
     показ документа заменить на штатное место страниц без повторных попыток. */
  function keepDocxHost(n) {
    const h = pvPageBox;
    if (!h || !pvMode || pvMode !== 'docx') return;
    if (pvPageEl && !pvPageEl.contains(h)) {
      try { pvPageEl.replaceChildren(h); fitDocxPages(); miniStart(); } catch (e) {}
    }
    const left = typeof n === 'number' ? n : 10;
    if (left > 0) setTimeout(() => keepDocxHost(left - 1), 300);
  }

  /* Уводим готовый документ в сторону: он остаётся живым, поэтому обратное
     переключение вида мгновенное. */
  function parkHost(h) {
    if (!h) return;
    try { h.style.position = 'absolute'; h.style.left = '-10000px'; h.style.top = '0'; document.body.appendChild(h); } catch (e) {}
  }

  /* Полный сброс всего, что связано с показом файла Word. */
  function dropWord() {
    miniStop();
    miniSheet = null; miniExtra = null;
    const seen = [];
    [pvPageBox, pvPrep].forEach((h) => {
      if (h && seen.indexOf(h) < 0) { seen.push(h); try { clearDocxPage(h); h.remove(); } catch (e) {} }
    });
    pvPageBox = null; pvPrep = null;
    pvPageOn = false; pvPageNote = ''; pvPageCount = 0; pvPageReady = false; pvPrepBusy = false;
  }

  /* Открываем разбивку на страницы — вид «как в Word». Документ собираем так,
     как он свёрстан в файле, и режем по высоте листа. Сборка идёт в стороне от
     окна: только у видимых элементов считаются высоты. Готовое держим до
     закрытия окна, поэтому переключение вида мгновенное. */
  async function prepWordPages(token) {
    if (pvPrep || pvPrepBusy || !pvBytes) return pvPrep;
    pvPrepBusy = true;
    let sheet = null;
    try {
      await waitMs(30);
      if (pv !== token || !pvBytes) return null;
      sheet = document.createElement('div');
      sheet.className = 'docx-page';
      sheet.style.position = 'absolute'; sheet.style.left = '-10000px'; sheet.style.top = '0';
      document.body.appendChild(sheet);
      const r = await renderDocxBody(pvBytes.slice(0), sheet);
      if (pv !== token) { clearDocxPage(sheet); sheet.remove(); return null; }
      if (!r || !r.ok) { clearDocxPage(sheet); sheet.remove(); return null; }
      const pages = paginateDocxHost(sheet);
      if (pv !== token) { clearDocxPage(sheet); sheet.remove(); return null; }
      if (!pages) { clearDocxPage(sheet); sheet.remove(); return null; }
      pvPrep = sheet;
      pvPageCount = pages;
      pvPageNote = pages === 1 ? 'страница' : (pages + ' стр.');
      pvPageReady = true;
      const cur = pv.cur || (pv.items && pv.items[pv.index]);
      if (cur) cur.ourPages = pages;
      await tick();
      return sheet;
    }
    catch (e) {
      try { if (sheet) { clearDocxPage(sheet); sheet.remove(); } } catch (e2) {}
      return null;
    }
    finally { pvPrepBusy = false; }
  }

  /* Подгоняем ширину страницы под окно: чтобы не крутить вбок. */
  function fitDocxPages() {
    if (!pvPageBox) return;
    const box = pvPageBox.__docxBox;
    const page = box && box.box.querySelector('section.docx');
    /* Подгонка уже могла уменьшить страницу, поэтому меряем её ширину как в
       файле: показанную делим на действующий масштаб. Иначе повторный расчёт
       берёт уменьшенную ширину, «возвращает» страницу к исходной и появляется
       прокрутка вбок. */
    const cur = parseFloat(pvPageBox.style.zoom) || 1;
    const shown = page ? (page.getBoundingClientRect().width || page.offsetWidth) : 0;
    const w = shown ? shown / cur : 0;
    const avail = (pvBody ? pvBody.clientWidth : 0) - 26;
    if (!w || avail <= 0) { pvPageBox.style.zoom = ''; return; }
    /* Страница ложится по ширине окна, но никогда не крупнее самой себя:
       узкая панель её ужимает, широкая показывает в настоящем размере. */
    const k = Math.min(1, Math.max(0.3, avail / w));
    pvPageBox.style.zoom = String(Math.round(k * 1000) / 1000);
  }

  /* Ширина окна показа меняется и без изменения самого окна браузера (открыли
     или закрыли боковой список) — тогда страницы заново подгоняем по ширине. */
  function watchDocxFit() {
    if (!('ResizeObserver' in window) || !pvBody) return;
    if (!pvFitObs) pvFitObs = new ResizeObserver(() => { if (pvPageOn) fitDocxPages(); });
    try { pvFitObs.disconnect(); pvFitObs.observe(pvBody); } catch (e) {}
  }

  /* Обычная разметка документа: запасной вид и простой список. */
  async function buildDocxMarkup(buf, token) {
    let html = '';
    let imgs = [];
    let warn = '';
    let msgs = null;
    if (buf.byteLength > DOCX_BIG) {
      let res = null;
      try { res = await parseDocxOffThread(buf.slice(0)); } catch (e) { res = null; }
      if (pv !== token) return { ok: false, token: pv };
      if (res && res.html) { html = tidy(res.html); imgs = res.images || []; msgs = res.messages || []; }
    }
    if (!html) {
      try {
        const r = await mammoth.convertToHtml({ arrayBuffer: buf }, { styleMap: DOCX_STYLE_MAP });
        html = tidy(r.value || '');
        msgs = r.messages || [];
      }
      catch (e) { html = ''; }
      if (!html) { try { html = await renderDocx(buf); } catch (e) { html = ''; } }
    }
    if (!html) {
      /* Собрать разметку не удалось — покажем хотя бы текст документа,
         чтобы окно не осталось пустым из-за внутренней ошибки. */
      try {
        const q = await quickDocText(buf);
        if (q && q.text) html = renderPlain(q.text);
      } catch (e) { html = ''; }
    }
    if (pv !== token) return { ok: false, token: pv };
    if (!html) return { ok: false, token: pv };
    /* Таблицы и вид абзацев берём из самого файла: границы, шапку и ширины
       столбцов, выравнивание, отступы, цвет, размер и шрифт текста,
       разрывы страниц. */
    let plan = null;
    try { plan = await docxTablePlan(buf); } catch (e) { plan = null; }
    let layout = null;
    try { layout = await docxLayoutPlan(buf); } catch (e) { layout = null; }
    if (pv !== token) return { ok: false, token: pv };
    html = decorateDocx(html, { tables: plan, layout: layout });
    warn = docxWarn(msgs, layout);
    const rev = docHasRevisions(layout);
    if (pv.busy) { pv = Object.assign({}, pv, { busy: false }); token = pv; }
    return { ok: true, html, imgs, warn, token: pv, rev: rev };
  }

  /* Правки рецензента: зачёркнутое и зелёное либо сам итоговый текст —
     и в упрощённом виде, и на страницах «как в Word». */
  function toggleRev() {
    pvRevOn = !pvRevOn;
    if (pvPageOn && pvPageBox) setDocxPageRevisions(pvPageBox, pvRevOn);
  }

  /* Переключаем вид документа Word: разметка из самого документа (так он и
     открывается сразу) или страницы — «как в Word». */
  async function switchDocxView() {
    if (!pvBytes || pvMode !== 'docx' || pvPrepBusy) return;
    const token = pv;
    if (pvPageOn) {
      /* Обратно к разметке. */
      pvPageOn = false;
      miniStop();
      if (pvFitObs) { try { pvFitObs.disconnect(); } catch (e) {} }
      pvPageBox = null;
      await tick();
      if (pv !== token || !pvDocEl) return;
      if (pvPrep) parkHost(pvPrep);
      mountDocImages(pvDocEl, docImgs, docUrls);
      return;
    }
    /* «Как в Word»: если разбивка ещё готовится — дожидаемся её. */
    if (!pvPrep) {
      pvNote = 'Разбиваем на страницы…';
      await tick();
      await prepWordPages(token);
      if (pv !== token) return;
    }
    if (!pvPrep) { pvNote = 'Разбить на страницы не получилось — документ показан разметкой.'; return; }
    const prep = pvPrep;
    pvNote = '';
    pvPageBox = prep;
    pvPageOn = true;
    pvPage = 0;
    await tick();
    if (pv !== token || !pvPageEl) return;
    prep.style.position = ''; prep.style.left = ''; prep.style.top = '';
    pvPageEl.replaceChildren(prep);
    setDocxPageRevisions(pvPageBox, pvRevOn);
    fitDocxPages();
    watchDocxFit();
    miniStart();
    keepDocxHost();
  }

  /* Пробуем показать файл как документ. Возвращаем «да», если получилось;
     иначе его покажет обычный путь (архив, разбор помощника, простой текст).
     Готовые байты (pre) передаём, когда сам файл пришёл в сведениях о нём, —
     тогда ни ссылка, ни скачивание не нужны. */
  async function readDocForm(fname, raw, token, entry, pre) {
    let mode = docKind(entry || fname);
    let buf = pre || null;
    /* Веб-страница — тоже простой текст, но показываем её страницей: забираем
       её здесь же, не дожидаясь разбора на помощнике. */
    const showHtml = mode === 'text' && isHtmlName(entry || fname);
    if (!buf) {
      if ((mode === 'text' && !showHtml) || !raw) return false;
      const url = api.blobUrl(raw, fname, entry || '', false);
      try {
        const res = await fetch(url, { credentials: 'same-origin' });
        if (!res.ok) return false;
        buf = await res.arrayBuffer();
      } catch (e) { return false; }
    }
    if (pv !== token) return true;
    /* Имя могло и не сказать, что это документ Word, — смотрим на сам файл. */
    if (mode !== 'docx' && looksLikePackage(buf)) mode = 'docx';
    /* За документ Word служба иногда отдаёт совсем не то (свой пересказ или
       снимок) — тогда его покажет обычный путь. */
    if (mode === 'docx' && !looksLikePackage(buf)) return !raw;
    api.tlog('показ документа:', fname, '| байт:', buf.byteLength, '| вид:', mode,
      '| откуда:', pre ? 'сведения о файле' : 'адрес файла');
    if (mode === 'docx') {
      pvBytes = buf;                       /* сам файл: вид переключаем без новой загрузки */
      /* Показываем документ так, как он свёрстан в файле, — сразу, как только
         файл получен; разбивка на страницы готовится следом, в фоне. */
      const simple = await buildDocxMarkup(buf, token);
      /* Сборка обновляет ссылку на окно — сверяемся с тем видом, который она дала. */
      if (pv !== simple.token) return true;
      /* Разметка не собралась — документ показанным не считаем: его заберут
         другим путём (сам файл из облака), а не оставят пустое окно. */
      if (!simple.ok) return false;
      pvText = ''; pvHtml = simple.html; pvMode = 'docx'; pvFull = false;
      pvNote = simple.warn || ''; pvMore = null; pvSize = buf.byteLength; pvPage = 0;
      pvPageOn = false;
      pvRev = !!simple.rev; pvRevOn = true;
      docImgs = simple.imgs || [];
      await tick();
      if (pv !== simple.token || !pvDocEl) return true;
      mountDocImages(pvDocEl, docImgs, docUrls);
      const t = pv;
      const nodes = pvDocEl.querySelectorAll('*').length;
      if (buf.byteLength <= DOCX_PREP_MAX && nodes <= DOCX_PREP_NODES) {
        setTimeout(() => { if (pv === t && pvMode === 'docx' && !pvPrep) prepWordPages(t); }, 250);
      }
      return true;
    }
    /* Слишком большой файл разбирать целиком не станем: и окно, и подсветка
       занимали бы больше времени, чем чтение. */
    if (buf.byteLength > 4000000) return false;
    const text = new TextDecoder('utf-8').decode(buf);
    if (text.indexOf('\x00') >= 0) return false;
    pvText = text; pvMore = null; pvSize = buf.byteLength;
    formText(entry || fname, text);
    pvNote = htmlNote();
    return true;
  }

  /* Ход чтения записи по частям: видно, сколько уже взято. */
  function pvPartProgress(got, total) {
    const p = total ? Math.round((got / total) * 100) : 0;
    pvNote = 'Читаем запись по частям: ' + p + '%';
  }

  /* Запомнить упаковку: её адрес и перечень записей. При возврате список
     появится сразу, а службу спросим только за неоткрытую запись. */
  function rememberArcMem(k, raw, entries, unpacked, part, size) {
    if (!k || !raw || !entries || !entries.length) return;
    pvPut(k, {
      mode: 'archive', at: Date.now(), note: '', small: false,
      text: '', html: '', entryText: '', link: raw, lines: [],
      list: entries.map((e) => ({ name: e.name, size: e.size || 0, dir: !!e.dir })),
      unpacked: unpacked || 0, part: !!part, arcSize: Number(size) || 0
    });
  }

  /* Перечень записей пришёл от помощника, а самого архива у нас нет: тогда и
     запись берём у него же — по одной, а не весь архив целиком. */
  function serverArcHandle(raw, fname, entries, size) {
    /* Запись берём тем же общим устройством, что и в облаке: спросить у
       помощника про одну запись, а если он не ответил — достать её из самого
       архива, взятого в браузер. Раньше ожидание ответа не имело предела, и
       панель навсегда оставалась на «Читаем запись…». */
    return serverArc({
      entries: entries || [],
      size: Number(size) || 0,
      pieceUrl: (nm) => api.pieceUrl(raw, fname, nm),
      entryUrl: (nm) => api.blobUrl(raw, fname, nm, true),
      selfUrl: api.blobUrl(raw, fname, '', false),
      onPart: pvPartProgress,
      maxSelf: ARCH_SELF_MAX
    });
  }
  /* Скачать архив в браузер — по явной просьбе человека и с показом хода,
     как при загрузке файла в облако. Пока архив не скачан, записи, которые
     нельзя выдать по частям, открыть нечем. */
  async function grabArchive() {
    if (pvArcBusy) return;
    if (pvArcLocal) { pvNote = 'Архив уже скачан в браузер.'; return; }
    const cur = pv && (pv.cur || pv.items[pv.index]);
    if (!cur) return;
    const fname = nameOfFile(cur);
    pvArcPct = 0; pvArcGot = 0; pvArcSpeed = ''; pvArcLeft = '';
    pvArcTotal = Number(pvFileSize()) || 0;
    pvArcBusy = true;
    try {
      const raw = pvRaw || (await pvUrl(cur));
      if (!raw) { pvNote = 'Служба не дала адрес архива — скачать в браузер не выйдет.'; return; }
      pvNote = 'Скачиваем архив в браузер…';
      const r = await fetch(api.blobUrl(raw, fname, '', false), { credentials: 'same-origin' });
      if (!r.ok || !r.body) { pvNote = 'Архив не отдался — попробуйте ещё раз.'; return; }
      const total = pvArcTotal || Number(r.headers.get('Content-Length')) || Number(pvFileSize()) || 0;
      pvArcTotal = total;
      const rd = r.body.getReader();
      const parts = [];
      let got = 0, lastT = Date.now(), lastGot = 0;
      while (true) {
        const chunk = await rd.read();
        if (chunk.done) break;
        parts.push(chunk.value);
        got += chunk.value.byteLength;
        pvArcGot = got;
        pvArcPct = total ? Math.min(99, Math.round((got / total) * 100)) : 0;
        const now = Date.now();
        if (now - lastT > 900) {
          const rate = (got - lastGot) / ((now - lastT) / 1000);
          pvArcSpeed = rate > 0 ? sizeText(Math.round(rate)) : '';
          if (total > got && rate > 0) {
            const secs = Math.round((total - got) / rate);
            pvArcLeft = secs > 90 ? Math.round(secs / 60) + ' мин' : Math.max(1, secs) + ' с';
          } else pvArcLeft = '';
          lastT = now; lastGot = got;
        }
      }
      const all = new Uint8Array(got);
      let at = 0;
      for (const p of parts) { all.set(p, at); at += p.byteLength; }
      const z = await readArchive(all);
      if (z && z.entries.length) {
        pvArc = withRememberArc(z, histKey(pvCur(), pvName())); pvEntries = z.entries; pvUnpack = z.unpacked; pvPart = z.partial;
        rememberArcMem(histKey(pvCur(), pvName()), raw, pvEntries, pvUnpack, pvPart, 0);
        pvStack = []; pvDepth = 0; pvPath = ''; pvText = ''; pvHtml = ''; pvMode = '';
        pvDl = null;
        pvArcLocal = true; pvArcPct = 100; pvArcSpeed = ''; pvArcLeft = ''; pvNote = '';
        pv = Object.assign({}, pv);
      } else {
        pvNote = 'Архив скачался (' + sizeText(got) + '), но разобрать его не удалось — скачать можно кнопкой вверху.';
      }
    } catch (e) {
      pvNote = 'Архив скачать не удалось: ' + String((e && e.message) || e);
    }
    pvArcBusy = false;
  }

  async function loadPreview() {
    if (!pv) return;
    const cur = pv.cur || pv.items[pv.index];
    if (!cur) return;
    const token = pv;
    /* Выбрали другой снимок или запись — имя записи архива отпускаем: иначе
       оно осталось бы от прежнего файла и решало бы за новый. */
    pvEntry = '';
    const shown = pv.kind === 'image' ? shownImg.get(shownKeyOf(cur)) : '';
    /* Берём тот же адрес, по которому снимок уже показан в беседе, — тот же
       порядок полей: сперва сам файл, потом его уменьшенная копия. Лишний раз
       картинка не скачивается: она уже загружена и лежит у браузера. */
    const direct = shown || api.directUrl(cur.url || cur.preview || '');
    const name = nameOfFile(cur);
    if (pv.kind === 'image' && direct) { pv = Object.assign({}, pv, { link: direct, busy: false, failed: false, viaHelper: false, reused: !!shown }); return; }
    /* Картинки, звук и документы показываем через местного помощника: он
       забирает файл на нашей стороне и отдаёт его с нужным видом — так
       открываются и ваши файлы, и файлы ответа. */
    let raw = await pvUrl(cur);
    if (pv !== token || !pv) return;
    if (raw) {
      /* Запасной адрес — через нашу службу: прямой адрес хранилища иногда
         закрыт чужим правилом, и разбор документа по нему не идёт. */
      pvAlt = pv.kind === 'pdf' ? api.blobUrl(raw, name, '', false) : '';
      pv = Object.assign({}, pv, { link: api.directBlobKind(raw, name, '', false, pv.kind), busy: false, failed: false, viaHelper: true });
      return;
    }
    pv = Object.assign({}, pv, { link: direct, busy: false, failed: !direct, viaHelper: false });
  }

  /* Если первый адрес не открылся — пробуем следующий, а потом пишем об этом.
     Порядок: снимок службы, полный файл через помощника, ссылка на скачивание. */
  async function pvMediaError() {
    if (!pv) return;
    const stage = pv.stage || 0;
    if (stage >= 3) return;                      /* дальше пробовать нечего */
    const cur = pv.cur || pv.items[pv.index] || {};
    const direct = api.directUrl(cur.preview || cur.url || '');
    const name = nameOfFile(cur);
    const token = pv;
    if (stage === 0) {
      const raw = await pvUrl(cur);
      if (pv !== token) return;
      pvRaw = raw || pvRaw;
      api.tlog('предпросмотр:', name, '| адрес:', String(raw || '').slice(0, 90) || '(нет)');
      if (raw) {
        pvAlt = pv.kind === 'pdf' ? api.blobUrl(raw, name, '', false) : '';
        pv = Object.assign({}, pv, { link: api.directBlobKind(raw, name, '', false, pv.kind), viaHelper: true, stage: 1 });
        return;
      }
    } else if (stage === 1 && direct) {
      pv = Object.assign({}, pv, { link: direct, viaHelper: false, stage: 2 });
      return;
    }
    pv = Object.assign({}, pv, { stage: 3, failed: true });
  }

  /* Архив и текстовые файлы показываем через местного помощника:
     он сам скачивает файл и разбирает его. */
  /* Показ файла. Служба и связь иногда срываются или заминаются на один раз:
     тот же файл со второго раза открывается. Поэтому сбой и заминку переживаем
     сами — пробуем ещё раз (и ещё раз) и только потом пишем, что не вышло.
     Окно при этом не остаётся «открывающимся»: на каждую попытку свой срок. */
  const PV_TRIES = 3;         /* сколько всего попыток, прежде чем сказать «не вышло» */
  const PV_TRY_MS = 18000;    /* сколько ждём одну попытку */
  async function loadFileView(gen) {
    if (!pv) return;
    for (let attempt = 1; attempt <= PV_TRIES; attempt++) {
      if (!pv || gen !== pvGen) return;
      let timer = 0;
      let late = false;
      let why = '';
      const guardTry = new Promise((res) => {
        timer = setTimeout(() => { late = true; res('поздно'); }, PV_TRY_MS);
      });
      const res = await Promise.race([
        loadFileViewBody().then(() => 'ок').catch((e) => {
          why = String((e && e.message) || e);
          return 'сбой';
        }),
        guardTry
      ]);
      if (timer) clearTimeout(timer);
      if (!pv || gen !== pvGen) return;          /* панель закрыли или показали другой файл */
      if (res === 'ок') return;
      api.tlog('показ файла: попытка', attempt, 'не сложилась —', late ? 'служба молчит' : why);
      if (attempt >= PV_TRIES) break;
      pvNote = 'Открываем ещё раз…';
      pv = Object.assign({}, pv, { busy: true });
      await new Promise((r) => setTimeout(r, 700));
      if (!pv || gen !== pvGen) return;
    }
    if (pv && gen === pvGen) {
      pvNote = 'Открыть этот файл не удалось — скачать его можно кнопкой вверху.';
      pv = Object.assign({}, pv, { busy: false });
    }
  }

  async function loadFileViewBody() {
    if (!pv) return;
    const f = pv.cur || pv.items[pv.index];
    if (!f) return;
    pvText = ''; pvHtml = ''; pvMode = ''; pvFull = false; pvSnap = false; pvMhtml = false;
    pvRun = false;
    /* Показываем новый файл — имя прежней записи архива больше ни при чём. */
    pvEntry = '';
    releaseDocImages(docUrls); docImgs = []; pvDocEl = null;
    dropWord();
    pvBytes = null; pvPageEl = null;
    pvPage = 0;
    pvEntries = []; pvUnpack = 0; pvTab = ''; pvMore = null; pvSize = 0; pvPart = false; pvDl = null;
    pvArcLocal = false; pvArcPct = 0; pvArcGot = 0; pvArcTotal = 0; pvArcSpeed = ''; pvArcLeft = ''; pvArcBusy = false;
    pvArc = null; pvStack = []; pvDepth = 0; pvPath = '';
    pvNote = 'Смотрим, что внутри…';
    pv = Object.assign({}, pv, { busy: true, cur: f });
    const token = pv;
    pvTok = token;
    const fname = docNameFor(f);
    /* Уже смотрели этот файл в беседе? Текст помним целиком — показываем
       сразу, не спрашивая службу заново. */
    const memKey = histKey(f, fname);
    const mem = await pvGet(memKey);
    if (pv !== token) return;
    if (mem && mem.mode === 'text' && mem.text && !mem.html && !mem.entryText) {
      pvText = mem.text;
      pvHtml = ''; pvMode = ''; pvSnap = false; pvMhtml = false;
      pvMore = null; pvSize = mem.text.length; pvNote = '';
      pv = Object.assign({}, pv, { busy: false });
      return;
    }
    /* Уже смотрели эту упаковку в беседе? Перечень и прежде открытые записи
       у нас есть — показываем список сразу, а службу спросим только за ту
       запись, которую ещё не открывали. */
    if (mem && mem.mode === 'archive' && mem.list && mem.list.length) {
      pvEntries = mem.list.map((e) => ({ name: e.name, size: e.size || 0, dir: !!e.dir }));
      pvUnpack = mem.unpacked || 0; pvPart = !!mem.part;
      pvArc = rememberedArc(mem, memKey, () => {
        const raw0 = mem.link || '';
        if (!raw0) return null;
        return withRememberArc(serverArcHandle(raw0, fname, pvEntries, Number(mem.arcSize) || 0), memKey);
      });
      pvNote = pvPart ? partialArchiveNote(fname) : '';
      pv = Object.assign({}, pv, { busy: false });
      return;
    }
    /* Адрес, который уже лежит во вложении, ничего не стоит. Если его нет,
       смотрим, не отдала ли служба сам файл вместе со сведениями о нём:
       у ваших вложений это единственный путь — ссылок на них она не даёт. */
    let raw = f.raw || f.url || f.preview || '';
    let pre = null;
    if (!raw) {
      try { pre = await api.bytesOfDetail(f); } catch (e) { pre = null; }
      if (pv !== token) return;
    }
    if (!raw && !pre) raw = await pvUrl(f);
    if (pv !== token) return;
    /* Документ с разметкой, страница или файл Word — показываем сами, не
       дожидаясь разбора на помощнике. */
    let shown = await readDocForm(fname, raw, token, '', pre);
    if (pv !== token) return;
    /* Первый путь не сложился — пробуем сам файл из сведений о нём. */
    if (!shown && !pre) {
      try { pre = await api.bytesOfDetail(f); } catch (e) { pre = null; }
      if (pv !== token) return;
      if (pre) shown = await readDocForm(fname, '', token, '', pre);
      if (pv !== token) return;
    }
    /* Ни сведения, ни ссылка файла не дали — ищем документ в своём облаке по
       имени: он там и лежит. Дальше он открывается как любой ваш файл — с
       упрощённым видом из стилей документа и страницами «как в Word». */
    if (!shown) {
      /* Заминка на этих двух запросах не должна рушить весь показ: файл тогда
         просто покажут следующие пути, а не «открыть не удалось». */
      let own = null;
      let link = '';
      try {
        own = await api.findOwnFile(fname, (f && f.size) || 0);
        if (own && own.fs_id) link = await api.downloadLink(own.fs_id);
      } catch (e) { api.tlog('своё облако не ответило:', String((e && e.message) || e)); }
      if (pv !== token) return;
      if (own && own.fs_id && link && link !== '#') {
        const via = api.blobUrl(link, fname, '', false);
        if (via) {
          shown = await readDocForm(fname, via, token, '', null);
          if (pv !== token) return;
        }
      }
    }
    if (shown) {
      pv = Object.assign({}, pv, { busy: false });
      return;
    }
    if (pv !== token) return;
    /* Пока идёт разговор со службой, человек видит, на каком мы шаге. */
    pvNote = 'Спрашиваем у службы, что за файл…';
    await tick();
    let data = null;
    if (raw) {
      try {
        const res = await fetch(api.inspectUrl(raw, fname), { credentials: 'same-origin' });
        data = await res.json();
      } catch (e) { data = null; }
    }
    if (raw && !data) {
      try {
        const res = await fetch(api.inspectUrl(raw, fname), { credentials: 'same-origin' });
        data = await res.json();
      } catch (e) { data = null; }
    }
    if (pv !== token) return;
    /* Архив открываем по своей ссылке из облака, а не по адресу вложения:
       адрес вложения служба часто взять не может, и тогда архив в беседе не
       показывался, хотя в облаке тот же файл открывается. */
    if (isPackageName(fname)) {
      const own = await ownRawOf(fname, (f && f.size) || 0);
      if (pv !== token) return;
      if (own && own !== raw) {
        let d2 = null;
        try {
          const res2 = await fetch(api.inspectUrl(own, fname), { credentials: 'same-origin' });
          d2 = await res2.json();
        } catch (e) { d2 = null; }
        if (pv !== token) return;
        if (d2 && !d2.error) { data = d2; raw = own; }
      }
    }
    if (!raw) {
      /* Ни адреса, ни ссылки служба не дала — честно говорим об этом. */
      pvNote = 'Онлайн-просмотр такого файла недоступен — скачайте его и откройте на устройстве.';
    }
    else if (!data || data.error) {
      /* Пояснение не зависит от того, какой узел отдаёт файл: страница не
         должна знать хостов хранилища — это дело сервера (см. принципы в
         README). Без разбора адреса здесь одна и та же подсказка. */
      pvNote = 'Содержимое посмотреть не вышло — файл можно скачать или открыть в официальном клиенте.';
    }
    else if (data.kind === 'zip') {
      /* Перечень архива собираем тем же общим разбором, что и в облаке:
         тогда и список записей, и размеры, и открытие записи совпадают до
         мелочи. Ответ помощника остаётся запасным путём — им пользуемся,
         если файл не удалось взять целиком (так бывает у очень крупных
         выгрузок, которые служба браузеру не отдаёт). */
      /* Перечень берём у службы: она разбирает архив на своей стороне и отдаёт
         только список записей — сам архив в страницу не тянется, поэтому
         перечень появляется сразу. Так же это сделано и в облаке. */
      const srv = data.entries || [];
      let mine = null;
      /* Своими руками архив читаем лишь тогда, когда служба перечня не дала,
         и только если файл небольшой: иначе страница «вечно читает». */
      if (!srv.length && isPackageName(fname)) {
        pvNote = 'Читаем архив и собираем перечень записей…';
        await tick();
        try {
          const rr = await fetch(api.blobUrl(raw, fname, '', false), { credentials: 'same-origin' });
          if (rr.ok) {
            const got = await rr.arrayBuffer();
            if (pv !== token) return;
            if (got.byteLength <= ARCH_SELF_MAX && looksArchive(got)) mine = await readArchive(got);
          }
        } catch (e) { mine = null; }
      }
      if (pv !== token) return;
      if (mine && mine.entries.length) {
        pvEntries = mine.entries; pvUnpack = mine.unpacked; pvPart = mine.partial;
        pvArc = withRememberArc(mine, memKey);
        pvNote = mine.whole ? '' : partialArchiveNote(fname);
        rememberArcMem(memKey, raw, pvEntries, pvUnpack, pvPart, 0);
      } else if (srv.length) {
        pvEntries = srv;
        pvUnpack = data.unpacked || 0;
        pvPart = !!data.partial;
        /* Записи пришли от помощника — и открывать их надо тоже через него:
           иначе нажатие на запись в беседе отвечало «не прочиталась», хотя
           в облаке та же запись открывается. */
        pvArc = pvEntries.length ? withRememberArc(serverArcHandle(raw, fname, pvEntries, data.size), memKey) : null;
        pvNote = pvPart && browserPack(fname) ? partialListNote(fname) : (pvPart ? partialArchiveNote(fname) : '');
        rememberArcMem(memKey, raw, pvEntries, pvUnpack, pvPart, data.size);
      } else {
        pvEntries = []; pvUnpack = 0; pvPart = false; pvArc = null;
        pvNote = 'Перечень этого архива собрать не удалось — его можно скачать или открыть в официальном клиенте.';
      }
    } else if (data.kind === 'need-download') {
      /* По кускам перечень не собрался — архив целиком сами не качаем.
         Предлагаем человеку посмотреть его скачиванием, с ходом. */
      pvEntries = []; pvUnpack = 0; pvPart = false; pvArc = null;
      pvDl = { raw: raw, name: fname, size: Number(data.size) || 0,
               busy: false, got: 0, total: Number(data.size) || 0, err: '' };
      pvNote = 'Перечень этого архива можно собрать только по всему файлу целиком. Скачать его сейчас или открыть в официальном клиенте.';
    } else if (data.kind === 'image' || data.kind === 'video' || data.kind === 'audio' || data.kind === 'pdf') {
      /* Помощник узнал по содержимому, что это за файл: показываем его целиком —
         картинку, запись или документ, как и положено. */
      pv = Object.assign({}, pv, { kind: data.kind, busy: false });
      loadPreview();
      return;
    } else if (data.kind === 'text') {
      pvText = data.text || '';
      pvMore = data.next || null;
      pvSize = Number(data.size) || 0;
      /* Если текст пришёл от помощника, размечаем его тем же правилом:
         так разметка и код выглядят одинаково на любом пути. */
      if (pvText && (docKind(fname) !== 'text' || isHtmlName(fname) || isCodeName(fname))) formText(fname, pvText); else { pvHtml = ''; pvMode = ''; pvSnap = false; pvMhtml = false; }
      if (pvMore && pvHtml) { pvMore = null; }      /* разметить можно только целый текст */
      /* Текст помним целиком: в следующий раз он откроется сразу. */
      if (pvText && !pvHtml && !pvMore) {
        pvPut(memKey, { mode: 'text', at: Date.now(), note: '', small: false, text: pvText,
          html: '', entryText: '', link: '', lines: histSnip(pvText), list: null, unpacked: 0, part: false });
      }
      pvNote = pvText ? htmlNote() : 'Пустой файл.';
      /* Документ Word так показывать не годится: если он дошёл только текстом,
         оформление потеряно — говорим об этом прямо. */
      if (pvText && docKind(fname) === 'docx') pvNote = 'Сам документ открыть не удалось — показан только его текст, без оформления.';
    } else {
      /* Формат, который не разберёт никто: говорим сразу, без попыток. */
      if (noReaderPack(fname)) {
        pvText = ''; pvHtml = ''; pvMode = ''; pvEntries = []; pvArc = null; pvDl = null;
        pvNote = 'Формат ' + String(fname).split('.').pop().toUpperCase()
          + ' посмотреть нельзя — ни браузер, ни служба его не разбирают. Скачайте файл и откройте на устройстве.';
        pv = Object.assign({}, pv, { busy: false });
        return;
      }
      /* Обычный .gz — один сжатый файл, а не упаковка: разжимаем его здесь. */
      if (singleGzName(fname)) {
        let un = null;
        try {
          const r = await fetch(api.blobUrl(raw, fname, '', false), { credentials: 'same-origin' });
          if (r.ok) un = await gunzipBytes(new Uint8Array(await r.arrayBuffer()));
        } catch (e) { un = null; }
        if (pv !== token) return;
        if (un && !looksBinary(un)) {
          pvText = textFromBytes(un); pvHtml = ''; pvMode = ''; pvNote = '';
          pvEntries = []; pvArc = null; pvDl = null;
          pv = Object.assign({}, pv, { busy: false });
          return;
        }
        pvNote = un
          ? 'Внутри сжатого файла не текст — скачайте его и откройте на устройстве.'
          : 'Разжать этот файл здесь не получилось — скачайте его и откройте на устройстве.';
        pv = Object.assign({}, pv, { busy: false });
        return;
      }
      /* Архив разбираем тем же общим разбором, что и в облаке: и перечень
         записей, и показ записи выглядят и работают одинаково. */
      if (isPackageName(fname)) {
        try {
          const r = await fetch(api.blobUrl(raw, fname, '', false), { credentials: 'same-origin' });
          if (r.ok) {
            const got = await r.arrayBuffer();
            if (pv !== token) return;
            const z = (got.byteLength <= ARCH_SELF_MAX && looksArchive(got)) ? await readArchive(got) : null;
            if (pv !== token) return;
            if (z && z.entries.length) {
              pvEntries = z.entries; pvUnpack = z.unpacked; pvPart = z.partial; pvArc = z;
              pvNote = z.whole ? '' : partialArchiveNote(fname);
              pv = Object.assign({}, pv, { busy: false });
              return;
            }
          }
        } catch (e) { /* ниже обычный путь */ }
      }
      /* Помощник не разобрал — читаем сами: так открываются тексты, код,
         таблицы и настройки, которые присылают в беседу. */
      const text = await localText(cands.length ? cands : [raw], fname);
      if (pv !== token) return;
      if (text !== null) {
        pvText = text;
        if (text && !pvEntry && docKind(fname) === 'text' && !isHtmlName(fname) && !isCodeName(fname)) {
          pvPut(memKey, { mode: 'text', at: Date.now(), note: '', small: false, text,
            html: '', entryText: '', link: '', lines: histSnip(text), list: null, unpacked: 0, part: false });
        }
        if (docKind(fname) !== 'text' || isHtmlName(fname) || isCodeName(fname)) formText(fname, text); else { pvSnap = false; pvMhtml = false; }
        pvNote = text ? htmlNote() : 'Пустой файл.';
        if (text && docKind(fname) === 'docx') pvNote = 'Сам документ открыть не удалось — показан только его текст, без оформления.';
      }
      else pvNote = 'Онлайн-просмотр такого файла недоступен — скачайте его и откройте на устройстве.';
    }
    pv = Object.assign({}, pv, { busy: false });
    if (pvEntries.length) {
      const first = (pvEntries.filter((x) => x.text)[0] || pvEntries[0]);
      openEntry(first.name);
    }
  }

  /* Большие тексты приходят по частям: эта кнопка добирает следующую порцию. */
  /* Место чтения держим сами. На телефоне браузер сбрасывает прокрутку к
     началу, как только содержимое перестраивается — и при самой догрузке, и
     когда порция доехала. Поэтому запоминаем место до изменения и возвращаем
     его несколько раз подряд, пока вид не успокоится. Как только человек сам
     крутит — присмотр сразу отпускаем, чтобы не бороться с его пальцем. */
  function pvCaptured() {
    const el = pvBody;
    if (!el) return;
    const now = el.scrollTop;
    const recent = Date.now() - pvUser < 1200;
    /* Вид иногда перестраивается, и прокрутка сама прыгает к началу. Такой
       прыжок местом чтения не считаем: иначе мы запомнили бы начало и вернули
       человека туда, откуда он только что ушёл. */
    if (now < 400 && pvTop > 800 && !recent) { pvPutBack(); return; }
    pvTop = now;
  }
  function pvPutBack() { const el = pvBody; if (!el) return; try { el.scrollTop = pvTop; } catch (e) { /* окно уже закрыто */ } }
  function pvHoldStop() { if (pvKeep) { clearInterval(pvKeep); pvKeep = 0; } }
  function pvHoldOn(frames) {
    pvHoldStop();
    let left = frames;
    pvPutBack();
    pvKeep = setInterval(() => {
      pvPutBack();
      if (--left <= 0) pvHoldStop();
    }, 50);
  }
  function pvTouched() { pvUser = Date.now(); pvHoldStop(); }
  function keepPvView(change) { pvCaptured(); change(); pvHoldOn(40); }
  /* Дошли до низа своей рукой — добираем следующую порцию сами, кнопка
     остаётся запасной. Свои собственные подпрыгивания прокрутки за жест
     человека не считаем, иначе порции побежали бы одна за другой. */
  function pvScroll() {
    if (pvPageOn) {
      const at = docxPageAt(pvPageBox, pvBody);
      if (at >= 0 && at !== pvPage) pvPage = at;
    }
    const el = pvBody;
    if (!el || !pvUser || Date.now() - pvUser > 1200) return;
    if (!pvMore || (pv && pv.moreBusy)) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 160) loadMoreText();
  }

  async function loadMoreText() {
    if (!pv || !pvMore || pv.moreBusy) return;
    const f = pv.cur || pv.items[pv.index];
    if (!f) return;
    const from = pvMore;
    /* На время догрузки крепко держим место чтения. */
    pvCaptured();
    pvHoldOn(80);
    keepPvView(() => { pv = Object.assign({}, pv, { moreBusy: true }); });
    const fname = docNameFor(f);
    const raw = await pvUrl(f);
    if (!pv || pv.cur !== f) return;
    if (raw) {
      try {
        const res = await fetch(api.moreUrl(raw, fname, from), { credentials: 'same-origin' });
        const data = await res.json();
        if (pv && pv.cur === f) {
          keepPvView(() => {
            if (data && typeof data.text === 'string') pvText = (pvText || '') + data.text;
            pvMore = (data && data.next) || null;
            if (data && data.size) pvSize = Number(data.size) || pvSize;
          });
        }
      } catch (e) { /* ничего страшного: остаток покажет следующая попытка */ }
    }
    if (pv && pv.cur === f) keepPvView(() => { pv = Object.assign({}, pv, { moreBusy: false }); });
  }

  /* «Посмотреть со скачиванием»: архив берётся целиком только сейчас и с ходом.
     Сначала перечень собирает служба (сам файл к нам не едет), а затем мы берём
     уже готовую копию у службы и разбираем её как обычную — тогда и записи
     открываются и скачиваются ровно так же, как у любого другого архива. */
  async function pvUnpackGo() {
    if (!pvDl || pvDl.busy) return;
    const raw = pvDl.raw, nm = pvDl.name;
    pvDl = Object.assign({}, pvDl, { busy: true, got: 0, err: '' });
    const st = await api.unpackStart(raw, nm);
    if (!st || !st.ok || !st.id) {
      pvDl = Object.assign({}, pvDl, { busy: false, err: (st && st.error) || 'не удалось завести скачивание' });
      return;
    }
    const id = st.id;
    for (let i = 0; i < 900; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const s = await api.unpackState(id);
      if (!s || !s.ok) { pvDl = Object.assign({}, pvDl, { busy: false, err: 'скачивание потерялось' }); return; }
      pvDl = Object.assign({}, pvDl, { got: Number(s.got) || 0, total: Number(s.total) || pvDl.total });
      if (s.state === 'ошибка') { pvDl = Object.assign({}, pvDl, { busy: false, err: s.error || 'скачать не удалось' }); return; }
      if (s.state === 'готов') {
        /* Копия у службы уже готова — берём её, разбираем у себя. */
        pvDl = Object.assign({}, pvDl, { got: pvDl.total || pvDl.got });
        try {
          const rr = await fetch(api.blobUrl(raw, nm, '', false), { credentials: 'same-origin' });
          if (rr.ok) {
            const got = await rr.arrayBuffer();
            if (looksArchive(got)) {
              const z = await readArchive(got);
              if (z && z.entries.length) {
                pvEntries = z.entries; pvUnpack = z.unpacked; pvPart = z.partial;
                pvArc = withRememberArc(z, histKey(pvCur(), pvName()));
                pvNote = z.whole ? '' : partialArchiveNote(fname);
                pvDl = null;
                return;
              }
            }
          }
        } catch (e) { /* ниже покажем перечень от службы */ }
        pvEntries = s.entries || [];
        pvUnpack = s.unpacked || 0;
        pvPart = false;
        pvArc = pvEntries.length ? withRememberArc(serverArcHandle(raw, fname, pvEntries, (s && s.total) || 0), histKey(pvCur(), pvName())) : null;
        pvNote = pvEntries.length ? '' : 'Архив пуст.';
        rememberArcMem(histKey(pvCur(), pvName()), raw, pvEntries, pvUnpack, pvPart, (s && s.total) || 0);
        pvDl = null;
        return;
      }
    }
    pvDl = Object.assign({}, pvDl, { busy: false, err: 'скачивание идёт дольше обычного' });
  }

  async function openEntry(name) {
    if (!pv) return;
    const entry = (pvEntries.filter((x) => x.name === name)[0]) || {};
    const token = pv;
    pvTab = name;
    pvEntry = name;
    pvRun = false;
    /* Запись показываем тем же общим правилом, что и в облаке: вид записи
       решают её собственные байты, а не имя. Мелкие записи прочитаны при
       разборе архива, остальные дочитываем из самого архива — но только
       если это и правда текст: крупный двоичный слепок в строку не берём,
       от этого страница замирает. */
    pvText = ''; pvHtml = ''; pvMode = '';
    pvNote = 'Читаем запись…';
    pv = Object.assign({}, pv);
    const r = await Promise.race([
      openArcEntry(pvArc, entry, name).catch(() => ({ kind: 'none' })),
      new Promise((done) => setTimeout(() => done({ kind: 'slow' }), 120000))
    ]);
    /* Итог принимаем по имени записи — как это делает показ в облаке. Раньше
       сверяли «отпечаток» панели: пока запись читалась, панель успевала
       обновиться, готовый текст выбрасывался, и на экране оставалось
       «Читаем запись…». */
    if (pvEntry !== name) return;
    if (r.kind === 'slow') {
      /* Ответа нет уже минуту — не держим человека в ожидании: говорим прямо
         и предлагаем то, что точно сработает. */
      pvText = ''; pvHtml = ''; pvMode = '';
      pvNote = browserPack(name)
        ? 'Запись не открылась — ждём ответа слишком долго. Скачайте архив в браузер: записи откроются здесь же.'
        : 'Запись не открылась — ждём ответа слишком долго. Скачать её можно кнопкой напротив.';
      pv = Object.assign({}, pv);
      return;
    }
    /* Упаковка внутри упаковки открывается своим перечнем записей — с кнопкой
       возврата к прежнему, — а не разбором её байтов в текст. */
    if (r.kind === 'archive') {
      pvStack.push({ arc: pvArc, entries: pvEntries, unpack: pvUnpack, part: pvPart, path: pvPath });
      pvArc = r.arc; pvEntries = r.arc.entries; pvUnpack = r.arc.unpacked; pvPart = r.arc.partial;
      pvDepth = pvStack.length;
      pvPath = (pvPath ? pvPath + ' \u203a ' : '') + name;
      pvTab = ''; pvText = ''; pvHtml = ''; pvMode = '';
      pvNote = r.arc.whole ? '' : 'Часть упаковки не дошла — часть записей может не читаться.';
      pv = Object.assign({}, pv);
      return;
    }
    if (r.kind === 'binary' || r.kind === 'packed' || r.kind === 'big' || r.kind === 'none') {
      pvNote = r.kind === 'big'
        ? 'Запись крупная — показывать её здесь не станем. Скачать её можно кнопкой напротив.'
        : (r.kind === 'none'
          ? (pvArcLocal
            ? 'Запись не прочиталась — её можно скачать кнопкой напротив.'
            : (browserPack(name)
              ? 'Сначала скачайте архив в браузер — тогда эта запись откроется.'
              : 'Эту запись здесь не открыть: скачайте архив и откройте на устройстве.'))
          : 'Внутри записи не текст — её можно скачать кнопкой напротив.');
      pv = Object.assign({}, pv);
      return;
    }
    const text = r.text || '';
    if (!text) {
      pvText = ''; pvHtml = ''; pvMode = ''; pvNote = '';
      pvNote = pvArcLocal
        ? 'Запись не прочиталась — её можно скачать кнопкой напротив.'
        : (browserPack(name)
          ? 'Сначала скачайте архив в браузер — тогда эту запись можно будет скачать.'
          : 'Эту запись здесь не открыть: скачайте архив и откройте на устройстве.');
      pv = Object.assign({}, pv);
      return;
    }
    /* Текст записи уже на руках — показываем его, даже если имя незнакомо
       (например .js.map): раньше такая запись отвечала «внутри не текст»,
       хотя содержимое было получено. */
    const m = entryMode(name);
    pvText = text;
    pvNote = '';
    if (m === 'page') {
      pvMode = 'html'; pvFull = false; pvSnap = false; pvMhtml = false;
      pvHtml = text;
      /* Снимок веб-страницы (mhtml) внутри архива разворачиваем так же, как
         отдельный файл: иначе на экране была бы служебная обёртка письма. */
      if (isMhtmlText(text, name)) {
        const got = mhtmlToHtml(text, '');
        if (got.html && !/cid:/i.test(got.html)) { pvHtml = got.html; pvMhtml = true; return; }
        pvFull = true; pvSnap = true; pvNote = htmlNote(); return;
      }
      return;
    }
    pvMode = m === 'md' ? 'md' : (m === 'code' ? 'code' : '');
    pvFull = false;
    pvSnap = false;
    pvHtml = renderEntryHtml(text, name);
  }
  /* Вернуться к прежней упаковке. */
  function pvBack() {
    const up = pvStack.pop();
    if (!up) return;
    pvArc = up.arc; pvEntries = up.entries; pvUnpack = up.unpack; pvPart = up.part;
    pvDepth = pvStack.length;
    const cut = pvPath.lastIndexOf(' \u203a ');
    pvPath = cut > 0 ? pvPath.slice(0, cut) : '';
    pvTab = ''; pvText = ''; pvHtml = ''; pvMode = ''; pvNote = ''; pvEntry = '';
    if (pv) pv = Object.assign({}, pv);
  }
  function pvStep(d) {
    if (!pv || pv.items.length < 2) return;
    /* На новом снимке стрелки снова видны: прятать их — дело человека. */
    pvNav = true;
    let i = pv.index;
    for (let k = 0; k < pv.items.length; k++) {
      i = (i + d + pv.items.length) % pv.items.length;
      if (pv.items[i]) break;
    }
    const cur = pv.items[i] || {};
    const show = previewKind(cur, pv.base || 'file');
    pvPdfThumb = ''; pvPdfFail = false; pvAlt = '';
    pv = Object.assign({}, pv, { index: i, cur: cur, kind: show, link: '', failed: false, viaHelper: false, stage: 0 });
    const gen = ++pvGen;
    if (show === 'file') loadFileView(gen); else loadPreview();
  }

  function hidePreview() { pvOpen = false; }
  function showPreview() {
    if (pv) pvOpen = true;
    else say('Сначала откройте файл — он появится в панели');
  }
  /* Закрываем панель, но последний файл помним: кнопка сверху вернёт его обратно. */
  function closePreview() { pvOpen = false; pvWatchOff(); releaseDocImages(docUrls); docImgs = [];
    dropWord();
    pvBytes = null; pvPageEl = null;
    pvPage = 0; }

  /* Имя в заголовке всегда берём от файла, который открыт сейчас:
     ничего не запоминаем между открытиями. */
  function pvName() {
    if (!pv) return '';
    return nameOfFile(pv.cur || pv.items[pv.index]);
  }

  /* Надписи в шапке панели — те же, что и в предпросмотре облака: язык файла
     с подсветкой и его размер. */
  function pvLang() {
    if (pvMode !== 'code') return '';
    const f = pv && (pv.cur || pv.items[pv.index]);
    /* Язык берём по имени с видом от службы: в самом имени расширения
       может и не остаться. */
    return codeLang(f ? docNameFor(f) : pvName());
  }
  function pvFileSize() { const f = pv && (pv.cur || pv.items[pv.index]); return (f && f.size) || pvSize || 0; }

  /* Скачиваем через помощника: он отдаёт файл с правильным именем,
     включая расширение. */
  let dlBusy = false;

  /* Скачивание ведём общим способом — тем же, что и в облаке: см.
     lib/savefile.js. Здесь к нему подсказки: строка внизу беседы и
     признак занятости, чтобы второе нажатие не начинало второе скачивание. */
  const dlHook = { busy: () => dlBusy, hold: (v) => { dlBusy = !!v; }, spin: (v) => { sayBusy = !!v; }, say: (m, b) => say(m, b) };


  let mhtmlLastInline = 0;

  async function mhtmlToHtmlFile(file) {
    const txt = await file.text();
    const got = mhtmlToHtml(txt, '');
    if (!got.html) return null;
    mhtmlLastInline = got.inlined;
    const name = String(file.name || 'page.mhtml').replace(/\.(mhtml|mht)$/i, '') + '.html';
    return new File([got.html], name, { type: 'text/html' });
  }

  function pvDownload() {
    if (!pv) return;
    const f = pv.cur || pv.items[pv.index] || {};
    const raw = f.raw || f.url || f.dlink || f.raw_url || f.download_url || f.link || f.src || pvRaw || '';
    const name = saveName(f);
    /* Если ссылка не сработает (подпись в ней могла устареть) — попросим
       свежую тем же путём, каким её берёт показ. */
    const getUrl = async () => {
      try {
        const d = await api.rawUrlOf(f, { chatId: pvCtx.chatId, queryId: pvCtx.queryId, toType: toTypeOf(f), filename: nameOfFile(f), fresh: true });
        return d ? api.blobUrl(d, nameOfFile(f), '', true) : '';
      } catch (e) { return ''; }
    };
    if (raw) {
      const url = api.blobUrl(raw, nameOfFile(f), '', true);
      startDownload(url, name, f.size, dlHook, { getUrl: getUrl, linkAt: f.linkAt || 0 });
      return;
    }
    if (pv.kind === 'file') { say('Адрес файла ещё не готов'); return; }
    grab(f, null);
  }

  function entryDownload(name) {
    if (!pv) return;
    const f = pv.cur || pv.items[pv.index];
    const raw = (f && (f.raw || f.url || f.dlink || f.raw_url || f.download_url || f.link || f.src)) || '';
    if (!raw) { say('Адрес файла ещё не готов'); return; }
    /* Имя берём без папки: у записей архива оно приходит с путём внутри
       архива, и без этого папка попадала в название скачанного файла. */
    const only = String(name || '').split('/').pop() || name;
    /* Запись уже показывали — её содержимое у нас в руках: отдаём эту же
       копию, за тем же файлом в службу не ходим. */
    const rec = (pvEntries || []).filter((x) => x.name === name)[0] || {};
    if (saveEntryCopy(name, only, Number(rec.size) || 0)) {
      say('Отдаю уже загруженную копию — заново её не скачиваем.');
      return;
    }
    const url = api.blobUrl(raw, nameOfFile(f), name, true);
    const getUrl = async () => {
      try {
        const d = await api.rawUrlOf(f, { chatId: pvCtx.chatId, queryId: pvCtx.queryId, toType: toTypeOf(f), filename: nameOfFile(f), fresh: true });
        return d ? api.blobUrl(d, nameOfFile(f), name, true) : '';
      } catch (e) { return ''; }
    };
    /* Размер записи известен по перечню: мелкую забираем готовым файлом,
       крупную отдаём браузеру потóком, не тянем целиком в память страницы. */
    startDownload(url, only, Number(rec.size) || 0, dlHook, { getUrl: getUrl, linkAt: f.linkAt || 0 });
  }

  /* ---------- список своих сообщений ---------- */
  let msgOpen = $state(false);
  let markMsg = $state('');
  let myTotal = $state(0);         // сколько всего ваших сообщений в беседе
  let counting = $state(false);
  let countDone = $state(false);   // беседа просмотрена до самого начала — числа верные
  let curDlg = null;       // открытая беседа (чтобы не искать её по списку)
  /* Все свои сообщения беседы: те, что уже прочитаны на экране, ничем не
     отличаются от остальных — они просто берутся тем же просмотром. */
  let mineAll = $state([]);
  let mineScan = $state({ chat: '', busy: false, done: false, pages: 0, note: '' });
  let mineFilter = $state('');     // поиск по своим сообщениям
  let mineJump = $state('');       // какое сообщение сейчас открываем
  let mineHold = 0;        // короткое удержание вида на выбранном сообщении
  let mineJumpNote = $state('');   // что говорим про открытие

  function firstLine(t) {
    const s = String(t || '').split('\n').filter((x) => x.trim())[0] || '';
    return s.length > 90 ? s.slice(0, 90) + '…' : s;
  }

  /* Просмотр беседы. Служба отдаёт переписку страницами по 50 записей.
     Читаем сразу несколько страниц в ряд (те, что нужны, лежат независимо
     друг от друга) — так даже очень длинная беседа просматривается за
     считанные секунды. Тяжёлые файлы ответов при просмотре не читаем: они
     нужны только для показа, а весят заметно. Заодно собираем список своих
     сообщений: текст, время и место в беседе — по ним потом можно дойти до
     нужного вопроса. */
  const SCAN_PAGE = 50;
  const SCAN_BATCH = 6;
  const SCAN_MAX = 240;      // потолок просмотра: 12000 записей

  async function scanMine(d, force) {
    if (demo || !d || !d.chatId) { countDone = true; return; }
    /* Одну и ту же беседу просматриваем один раз: повторный просмотр — только
       по явной просьбе. Иначе каждый пересбор показа запускал бы его снова. */
    if (!force && mineScan.chat === d.chatId) return;
    if (counting || !d.loaded) return;
    if (currentId !== d.id) return;
    const token = d.id;
    counting = true;
    mineScan = { chat: d.chatId, busy: true, done: false, pages: 0, note: '' };
    /* Отсчёт — тот же, что у свежей порции: страницы идут строго друг за
       другом, поэтому ничего не пропускается и не повторяется. */
    const from = histCreate || Date.now();
    const seen = Object.create(null);
    const found = [];          // от свежих к старым
    let page = 1;
    let pages = 0;
    let ended = false;
    let note = '';
    try {
      while (!ended && page <= SCAN_MAX && currentId === token) {
        const nums = [];
        for (let k = 0; k < SCAN_BATCH && page + k <= SCAN_MAX; k++) nums.push(page + k);
        const got = await Promise.all(nums.map((p) => readPage(d.chatId, p, SCAN_PAGE, from).catch(() => null)));
        if (currentId !== token) { counting = false; mineScan = Object.assign({}, mineScan, { busy: false }); return; }
        if (got.some((r) => !r)) { note = 'часть страниц не пришла — часть списка может быть не видна'; break; }
        got.forEach((r, gi) => {
          const list = r.list || [];
          /* Внутри страницы записи идут от старых к новым, а страницы — от
             свежих к старым. Поэтому свои сообщения берём с конца списка. */
          for (let i = list.length - 1; i >= 0; i--) {
            const m = list[i];
            if (!m || m.role !== 'user' || !String(m.text || '').trim()) continue;
            const key = m.messageId ? 'i' + m.messageId : 't' + String(m.text).slice(0, 60) + '@' + m.created;
            if (seen[key]) continue;
            seen[key] = 1;
            found.push({
              key: key, mid: m.messageId || '', uiId: '',
              text: String(m.text), ctime: Number(m.created || 0),
              page: nums[gi], idx: i
            });
          }
          if (!list.length || !r.hasMore) ended = true;
        });
        pages = nums[nums.length - 1];
        mineScan = Object.assign({}, mineScan, { pages: pages });
        page += SCAN_BATCH;
        /* Короткая пауза между пачками: не заваливаем службу и не отбираем
           время у самих ответов. */
        if (!ended) await new Promise((r) => setTimeout(r, 180));
      }
    } catch (e) { note = 'связь подвела — часть списка может быть не видна'; }
    counting = false;
    if (currentId !== token) { mineScan = Object.assign({}, mineScan, { busy: false }); return; }
    mineAll = found;
    myTotal = found.length;
    countDone = ended;
    mineScan = { chat: d.chatId, busy: false, done: ended, pages: pages, note: note };
  }

  function resetMine(keepFilter) {
    mineAll = [];
    mineScan = { chat: '', busy: false, done: false, pages: 0, note: '' };
    myTotal = 0;
    counting = false;
    countDone = false;
    mineJump = '';
    mineJumpNote = '';
    if (!keepFilter) mineFilter = '';
  }

  function refreshCount(force) {
    const d = curDlg || dialogs.filter((x) => x.id === currentId)[0];
    if (d) scanMine(d, force);
  }

  /* ---------- переход к своему сообщению ---------- */

  /* Уже стоит ли это сообщение в ленте (и где именно). У своих сообщений
     со службы есть свой номер, по нему и ищем. */
  function mineOnScreen(it) {
    if (!it || !logEl) return null;
    const a = it.mid ? '.msg[data-mid="' + String((messages.filter((m) => m.messageId === it.mid)[0] || {}).id || '~') + '"]' : '';
    if (a) {
      const el = logEl.querySelector(a);
      if (el) return el;
    }
    if (it.uiId) {
      const el = logEl.querySelector('.msg[data-mid="' + String(it.uiId).replace(/"/g, '') + '"]');
      if (el) return el;
    }
    return null;
  }

  /* Нажатие на своё сообщение в списке: если оно уже открыто — ведём к нему;
     если оно старше показанного — сперва догружаем беседу до него. */
  async function mineOpen(it) {
    if (!it || mineJump) return;
    const d = curDlg || dialogs.filter((x) => x.id === currentId)[0];
    if (!d) return;
    let el = mineOnScreen(it);
    if (!el) {
      mineJump = it.key;
      mineJumpNote = 'Открываю беседу до этого сообщения…';
      try { await mineLoadTo(d, it); } catch (e) { mineJumpNote = 'Не получилось открыть это место беседы.'; }
      el = mineOnScreen(it);
    }
    if (!el) {
      if (!mineJumpNote || mineJumpNote === 'Открываю беседу до этого сообщения…') mineJumpNote = 'Это сообщение не нашлось в беседе.';
      mineJump = '';
      return;
    }
    mineJumpNote = '';
    mineJump = '';
    stickBottom = false;
    markMsg = el.getAttribute('data-mid') || '';
    /* Ведём человека к выбранному сообщению и коротко придерживаем вид на нём:
       лента после большой вставки ещё дорисовывается, и её собственное
       удержание низа иначе утаскивало бы вид обратно вниз. Как только человек
       сам берётся за прокрутку — отпускаем. */
    const mineGo = (smooth) => {
      try { el.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' }); } catch (e) { /* уже открыто */ }
    };
    mineGo(true);
    if (mineHold) clearInterval(mineHold);
    const t0 = Date.now();
    mineHold = setInterval(() => {
      if (currentId !== d.id || Date.now() - t0 > 5000) { clearInterval(mineHold); mineHold = 0; return; }
      stickBottom = false;
      const box = el.getBoundingClientRect();
      if (box.bottom < 60 || box.top > (window.innerHeight - 60)) mineGo(false);
    }, 250);
  }

  /* Догрузка беседы до выбранного сообщения. Нужные страницы читаем все
     сразу, одновременно, и только когда пришли и разобраны все записи, —
     вместе с ответами на них, — вставляем их в ленту одной пачкой и ведём
     человека к выбранному сообщению. Пока идёт загрузка, в ленте не меняется
     ничего, поэтому никуда не «бросает»; после вставки догружать уже нечего. */
  async function mineLoadTo(d, it) {
    if (demo || !d || !d.chatId) return;
    let guard = 0;
    while (histBusy && guard++ < 200) await new Promise((r) => setTimeout(r, 120));
    if (currentId !== d.id) return;
    const need = Math.max(1, Number(it.page) || 1);
    histBusy = true;
    histPrefetch = null;
    stickBottom = false;
    const anchorId = topVisibleId() || (messages.length ? messages[0].id : '');
    try {
      /* Все нужные страницы — разом, одной волной. */
      const nums = [];
      for (let p = 1; p <= need; p++) nums.push(p);
      const got = new Array(nums.length).fill(null);
      let left = nums.length;
      mineJumpNote = 'Догружаю беседу: 0%';
      await Promise.all(nums.map(async (p, k) => {
        /* Страницу пробуем несколько раз: когда запросов много разом, служба
           иногда обрывает ответ, а неполная лента не годится. */
        for (let tryN = 0; tryN < 3 && currentId === d.id; tryN++) {
          try {
            const r = await readPage(d.chatId, p, SCAN_PAGE, histCreate);
            if (r) { got[k] = r; break; }
          } catch (e) { /* попробуем ещё раз */ }
          await new Promise((res) => setTimeout(res, 250));
        }
        left--;
        mineJumpNote = 'Догружаю беседу: ' + Math.round(((nums.length - left) / nums.length) * 100) + '%';
      }));
      if (currentId !== d.id) return;
      if (got.some((r) => !r)) { mineJumpNote = 'Служба не отдала часть старой переписки.'; return; }
      /* В одной пачке страницы кладём от старых к новым — как идёт лента. */
      const part = [];
      for (let i = got.length - 1; i >= 0; i--) {
        toUi(got[i].list || [], messages).forEach((x) => part.push(x));
      }
      const deepest = got[got.length - 1];
      histPage = Math.max(histPage, Math.ceil((nums[nums.length - 1] * SCAN_PAGE) / histStep));
      histHasMore = !!(deepest && deepest.hasMore);
      const older = dropKnown(part);
      if (older.length) {
        /* Ответы читаем целиком ДО вставки: строка появляется уже готовой —
           ни точек, ни подписей, ни догрузки после перехода. */
        const onStep = (k, all) => { mineJumpNote = 'Читаю ответы: ' + k + ' из ' + all; };
        await fillListWhole(older, onStep);
        if (currentId !== d.id) return;
        /* Что не открылось с первого раза — пробуем ещё раз, чтобы к моменту
           перехода ничего не оставалось недогруженным. */
        const rest = older.filter((x) => x.role === 'ai' && x.asset && !x.enriched);
        if (rest.length) await fillListWhole(rest, onStep);
        if (currentId !== d.id) return;
        await pasteOlder(d, older, anchorId);
      }
    } finally {
      histBusy = false;
      if (mineJumpNote && mineJumpNote.indexOf('Догружаю беседу') === 0) mineJumpNote = '';
    }
  }

  /* Строка, которая сейчас перед глазами: за неё держим место чтения, пока
     беседа догружается. */
  function topVisibleId() {
    if (!logEl) return '';
    const box = logEl.getBoundingClientRect();
    const list = logEl.querySelectorAll('.msg[data-mid]');
    for (let i = 0; i < list.length; i++) {
      const r = list[i].getBoundingClientRect();
      if (r.bottom > box.top + 2) return list[i].getAttribute('data-mid') || '';
    }
    return '';
  }

  /* Строки подставляем и держим место чтения — то же, что при обычной порции. */
  async function pasteOlder(d, older, anchorId) {
    const spot = readSpot();
    const fix = spot ? null : captureAnchor(anchorId || '');
    messages = uniqRows(older.concat(messages));
    await tick();
    if (spot) settleSpot(spot);
    if (fix) fix();
    requestAnimationFrame(() => { if (fix) fix(); });
    storeMsgs(d, messages);
    memNote('беседа до места');
  }

  /* Вернулись на страницу — сразу заглядываем за недополученным ответом. */
  function onPageFocus() {
    if (demo || busy) return;
    const d = curDlg || dialogs.filter((x) => x.id === currentId)[0];
    if (d) watchTail(d, true);
  }

  function jumpTo(id) {
    const el = document.querySelector('.msg[data-mid="' + String(id).replace(/"/g, '') + '"]');
    if (!el) { say('Сообщение не нашлось'); return; }
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    markMsg = id;
  }

  /* Дата файла в том же виде, что и на сайте: 16.11 15:29 */
  function stamp(t) {
    const s = Number(t || 0);
    if (!s) return '';
    const d = new Date(s * 1000);
    const p = (x) => (x < 10 ? '0' + x : '' + x);
    return p(d.getDate()) + '/' + p(d.getMonth() + 1) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function onKey(e) {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  }

  function onGlobalKey(e) {
    if (pv && pvOpen) {
      if (e.key === 'Escape') hidePreview();
      else if (e.key === 'ArrowRight') pvStep(1);
      else if (e.key === 'ArrowLeft') pvStep(-1);
      return;
    }
    if (e.key === 'Escape' && busy) stop();
  }

  /* ---------- предпросмотр на примерных данных ---------- */
  function demoAnswer(q) {
    const a = 'Предпросмотр: это примерный ответ, чтобы был виден вид.\n\n' +
      'Вы написали: «' + q + '»\n\n' +
      'Как я обычно отвечаю:\n' +
      '1. Выделяю главное.\n' +
      '2. Предлагаю два-три варианта решения.\n' +
      '3. Показываю шаги по порядку.\n' +
      '4. В конце даю короткий итог.\n\n' +
      'В рабочем режиме ответ приходит постепенно, слово за словом, и его всегда можно остановить кнопкой «Остановить».';
    let i = 0;
    demoTimer = setInterval(() => {
      i = Math.min(a.length, i + 3);
      patchLast((m) => { m.text = a.slice(0, i); m.status = i >= a.length ? 'done' : 'loading'; });
      if (i >= a.length) { clearInterval(demoTimer); demoTimer = null; busy = false; syncCurrent(); }
    }, 16);
  }



  function inChat(it) {
    if (!it) return false;
    if (it.mid) return !!onScreenMid[it.mid];
    return !!onScreenMid['u' + it.uiId];
  }

  /* Список бесед показываем в левой панели приложения. */
  function lineOf(d) {
    /* Первую реплику беседы знаем, лишь когда беседа открыта в этой сессии:
       строки браузер не держит, поэтому обычно показываем «из аккаунта». */
    const u = (d.msgs || []).filter((m) => m.role === 'user')[0];
    if (u && u.text) return firstLine(u.text);
    return d.remote ? 'из аккаунта' : 'новый диалог';
  }
  function publishNav() {
    chatNav.set({
      /* Порядок — по времени использования. */
      items: ordered.map((d) => ({ id: d.id, title: d.title, line: lineOf(d), restored: !!d.restored })),
      currentId: currentId,
      pick: openDialog,
      create: newChat,
      remove: removeDialog,
      /* Догрузка списка: «есть ещё» показывает панель, «идёт догрузка»
         гасит повторные нажатия. Когда служба уже уперлась в свой предел,
         вместо кнопки панель показывает одну спокойную строку. */
      more: listHasMore && !listDead,
      limit: listDead,
      total: ordered.length,
      busy: listBusy,
      loadMore: loadMoreChats,
      /* Корзина удалённых бесед: бессрочная, живёт в устройстве. Из неё
         беседу можно вернуть — она встанет в список помеченной. */
      trash: trashList,
      restoreTrash: restoreFromTrash,
      emptyTrash: emptyTrash
    });
    msgNav.set({
      open: msgOpen,
      total: countDone ? base : 0,
      /* Короткий снимок состояния на случай сбоя перерисовки: по нему потом
         видно, что именно происходило в тот момент. */
      diag: {
        chat: currentId,
        busy: busy,
        stream: !!stream,
        finish: !!finishTimer,
        msgs: messages.length
      },
      toggle: () => {
        msgOpen = !msgOpen;
        /* Панель открыли — вот теперь и собираем список. Если прошлый просмотр
           дошёл до начала беседы, второй раз не читаем; если не удался — даём
           ему ещё попытку. */
        if (msgOpen) queueCount(!mineScan.done);
      },
      hide: () => { msgOpen = false; }
    });
  }

  /* После открытия беседы просмотр не запускаем: он читает всю беседу
     страница за страницей, и раньше это была самая большая нагрузка на службу —
     десятки чтений на каждое открытие, даже когда список «мои сообщения» человек
     и не собирался открывать. Теперь просмотр начинаем по делу — когда список
     открыли (см. кнопку панели), — а здесь только закрываем его.

     Просмотр при этом всё равно стартует не мгновенно: даём странице сначала
     показать саму беседу, чтобы просмотр не отбирал время у сообщений. */
  let countTimer = 0;
  function queueCount(force) {
    if (countTimer || counting) return;
    countTimer = setTimeout(() => {
      countTimer = 0;
      if (!currentId) return;
      refreshCount(!!force);
    }, 250);
  }

  /* Вид списка файлов ответа: «без повторов» (обычный) или «как в
     оригинале» — ровно так, как перечисляет служба. Выбор запоминаем. */
  /* Раскрытые тексты документов и те, за которыми уже пошли в службу. */
  let openDoc = {};
  let docBusy = {};

  const FILE_VIEW_KEY = 'ai.files.orig';
  let origFiles = $state(false);
  try { origFiles = localStorage.getItem(FILE_VIEW_KEY) === '1'; } catch (e) { origFiles = false; }

  /* Как показывать загружаемые сообщения. «Сразу» — строки выходят на экран,
     как только служба отдала порцию, а файлы ответов и вложения дочитываются
     в фоне (сообщения проявляются по мере готовности). «Целиком» — порция
     дочитывается полностью и только потом показывается одним куском.
     Выбор читателя помним на устройстве. */
  /* Номер открытого выпуска: виден в шапке, чтобы можно было сразу понять,
     какая сборка работает у читателя. Берём прямо из имени набора страницы. */
  const buildTag = (() => {
    try {
      const src = Array.from(document.querySelectorAll('script[src]')).map((x) => x.src)
        .filter((x) => /assets\/index-[a-z0-9]+\.js/.test(x))[0] || '';
      const m = src.match(/index-([a-z0-9]+)\.js/);
      return m ? m[1].slice(0, 7) : '';
    } catch (e) { return ''; }
  })();

  /* Раз в минуту сверяем, не вышел ли новый выпуск: страница в браузере может
     жить открытой часами, и тогда читатель остаётся на прежней сборке, ничего
     об этом не зная. Нашли новый — показываем кнопку «Обновить». */
  let staleBuild = $state('');
  async function checkBuild() {
    try {
      const url = location.pathname.endsWith('/') ? location.pathname : location.pathname + '/';
      const r = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
      if (!r || !r.ok) return;
      const t = await r.text();
      const m = t.match(/assets\/index-([a-z0-9]+)\.js/);
      const tag = m ? m[1].slice(0, 7) : '';
      if (tag && buildTag && tag !== buildTag && tag !== staleBuild) staleBuild = tag;
    } catch (e) { /* не мешаем работе */ }
  }
  onMount(() => {
    const h = setInterval(checkBuild, 60000);
    const t = setTimeout(checkBuild, 2500);
    return () => { clearInterval(h); clearTimeout(t); };
  });
  /* Курс юаня к рублю для показа стоимости ответа в рублях. */
  let cnyRubRate = cnyRubKnown();
  onMount(() => {
    cnyRub().then((v) => { if (v > 0) cnyRubRate = v; }).catch(() => {});
  });

  const PARTIAL_KEY = 'tb.ai.showMessages';
  let partialLoad = $state(true);
  try { partialLoad = localStorage.getItem(PARTIAL_KEY) !== 'celikom'; } catch (e) { partialLoad = true; }
  function togglePartial() {
    partialLoad = !partialLoad;
    try { localStorage.setItem(PARTIAL_KEY, partialLoad ? 'srazu' : 'celikom'); } catch (e) { /* необязательно */ }
  }
  let fileViews = new WeakMap();

  function toggleFileView() {
    origFiles = !origFiles;
    try { localStorage.setItem(FILE_VIEW_KEY, origFiles ? '1' : '0'); } catch (e) { /* необязательно */ }
    fileViews = new WeakMap();
  }

  /* ---------- панель разработчика ----------
     По каждому ответу беседы видно, откуда взят его файл: с устройства (своя
     копия в браузере), из общей копии на нашем сервере, прямо из хранилища
     или в обход копий у идущего ответа, — а рядом сколько заняли чтение и
     разбор. Открывается кнопкой «Источники» в шапке беседы. */
  let devOpen = $state(false);
  let devTick = $state(0);                   /* отметка обновления панели, пока она открыта */
  let devTimer = 0;                  /* побудка панели; при закрытой панели её нет */
  let devCopyN = $state(-1);                 /* сколько файлов ответов лежит в копии на устройстве */
  let devChatN = $state(-1);                 /* сколько бесед лежит в копии на устройстве */
  let devListN = $state(-1);                 /* сколько бесед в оглавлении на устройстве */
  let devInfoN = $state(-1);                 /* сколько сведений о файлах лежит на устройстве */
  let devCopyRows = $state(-1);              /* сколько строк беседы лежит в копии на устройстве */
  let cleanBusy = $state('');                /* идёт очистка копий: 'server' или 'device' */
  let cleanMsg = $state('');                 /* что сказать о последней очистке */
  const SRC_TEXT = {
    device: 'с устройства — своя копия в браузере',
    host: 'из общей копии на нашем сервере',
    storage: 'из хранилища — на сервере копии ещё не было',
    live: 'идёт ответ — копии не трогаем',
    net: 'обычный запрос — пометок нет'
  };
  /* Откуда взято моё сообщение — теми же словами, что и у ответов:
     с устройства, из копии на нашем сервере или из удалённого аккаунта.
     Устройство своих строк беседы не хранит, а страница набранного здесь
     сообщения держит до обновления — отсюда две возможные пометки. */
  const QSRC_TEXT = {
    typed: 'с устройства — набрано здесь',
    device: 'с устройства — своя копия беседы в браузере',
    host: 'из общей копии на нашем сервере',
    remote: 'из удалённого сервера — прочитано в аккаунте'
  };
  /* Ответ, показанный из копии беседы на устройстве: его текст и вложения уже
     лежат в браузере, поэтому файл ответа заново не читался — источника
     чтения у него нет. Показываем это отдельно, чтобы не путать с новым. */
  function srcOf(m) {
    /* Моё сообщение: источник — тот же набор, что у ответов. */
    if (m && m.role === 'user') {
      const k = (m.src && QSRC_TEXT[m.src]) ? m.src : 'remote';
      return { dot: k, text: QSRC_TEXT[k] };
    }
    const s = (m && m.src) || '';
    if (s) return { dot: s, text: SRC_TEXT[s] || s };
    if (m && m.snapText) return { dot: 'snap', text: 'текст из копии беседы на устройстве — файл не читался' };
    return { dot: '', text: 'ещё не читался' };
  }
  function devRows(list, tick) {
    /* В панели показываем и ответы, и свои сообщения — и у тех и у других
       видно, откуда они взяты. Номера считаем отдельно: «Вопрос 1», «Ответ 1». */
    let na = 0, nu = 0;
    return (list || []).filter((m) => m && (m.role === 'ai' || m.role === 'user')).map((m) => {
      const isUser = m.role === 'user';
      const n = isUser ? ++nu : ++na;
      const st = m.stat || null;
      const qr = m.qread || null;
      const s = srcOf(m);
      return {
        id: m.id,
        n: n,
        kind: isUser ? 'Вопрос' : 'Ответ',
        dot: s.dot,
        srcText: s.text,
        meta: isUser
          ? (qr ? ('чтение ' + qr.мс + ' мс · ' + qr.кб + ' КБ') : '')
          : (!st ? '' : (st.кб + ' КБ · чтение ' + st.чтение + ' мс · разбор ' + st.разбор + ' мс' + (st.поток ? ' (в отдельном потоке №' + st.поток + ')' : ''))),
        cut: String(m.text || '').replace(/\s+/g, ' ').trim().slice(0, 70)
      };
    });
  }
  /* Последние отметки времени: по ним видно, где прошла порция. tick меняется,
     пока панель открыта, — вместе с ним строка и пересобирается. */
  function devSteps(tick) {
    const t = api.marks();
    const last = (name) => {
      for (let i = t.length - 1; i >= 0; i--) if (t[i].этап === name) return t[i]['мс'];
      return null;
    };
    const parts = [];
    const add = (label, v) => { if (v !== null && v !== undefined) parts.push(label + ' ' + v + ' мс'); };
    add('список беседы', last('служба: список беседы'));
    add('вложения', last('порция:вложения'));
    add('ответы', last('порция:ответы прочитаны'));
    add('порция на экране', last('беседа:порция на экране'));
    return parts.join(' · ');
  }
  async function devCount() {
    try {
      if (typeof caches === 'undefined' || !caches.keys) { devCopyN = -1; devChatN = -1; devListN = -1; devInfoN = -1; devCopyRows = -1; return; }
      devChatN = await api.chatCopyCount();
      devListN = await api.chatListCopyCount();
      devInfoN = await api.fileInfoCount();
      devCopyRows = 0;               /* копии строк беседы больше нет */
      const box = await caches.open('oblako-answers-v1');
      devCopyN = (await box.keys()).length;
    } catch (e) { devCopyN = -1; devChatN = -1; devListN = -1; devInfoN = -1; devCopyRows = -1; }
  }
  function devStop() { if (devTimer) { clearInterval(devTimer); devTimer = 0; } }
  function toggleDev() {
    devOpen = !devOpen;
    if (devOpen) {
      devCount();
      devStop();
      devTimer = setInterval(() => { devTick++; devCount(); }, 1000);
    } else {
      devStop();
    }
  }
  onDestroy(devStop);

  /* Две кнопки в панели: стереть копии на нашем сервере и стереть копии на
     самом устройстве. После этого беседа собирается заново — прямо из
     хранилища, и видна настоящая скорость загрузки. */
  async function purgeServerNow() {
    cleanBusy = 'server'; cleanMsg = '';
    try {
      const r = await api.purgeServer('all');
      const f = (r && r['файлы']) || {};
      const p = (r && r['просмотр']) || {};
      cleanMsg = 'На сервере очищено: файлов беседы ' + (f['копий'] || 0) +
        ' (' + (Math.round(((f['байт'] || 0) / 1048576) * 10) / 10) + ' МБ), временных копий просмотра ' + (p['копий'] || 0) + '. Обновите страницу.';
      devCount();
    } catch (e) {
      cleanMsg = 'Не удалось очистить на сервере: ' + ((e && e.message) || e);
    } finally { cleanBusy = ''; }
  }
  async function purgeDeviceNow() {
    cleanBusy = 'device'; cleanMsg = '';
    try {
      const n = await api.purgeDevice();
      cleanMsg = 'В браузере очищено хранилищ: ' + n + '. Обновите страницу — беседа соберётся заново.';
      devCount();
    } catch (e) {
      cleanMsg = 'Не удалось очистить в браузере: ' + ((e && e.message) || e);
    } finally { cleanBusy = ''; }
  }

  /* Один ответ показывает файлы одним набором: без повторов — служебные
     повторы убираем, как в оригинале — оставляем строки службы и берём
     вид файла из её описания. Пересчитываем только при смене беседы,
     нового ответа или самого выбора. */
  /* ---------- сведения о файлах, текст документов и поиск ---------- */

  /* Вид файла как у службы: DOCX у заметок, TGZ у архивов. Служба иногда
     пишет вид с разделителем — берём последнюю понятную часть. */
  function labelOf(f) {
    /* Сначала расширение из имени файла: его и видит человек в карточке.
       Служебная подпись вида нередко расходится с именем — у обычного .tar
       служба писала «gz», и карточка показывала «GZ» у файла с именем .tar. */
    const n = String(extOf(f) || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (n && n.length <= 5) return n.toUpperCase();
    /* Запасной путь — служебная подпись вида. Она иногда приходит
       с разделителем: берём последнюю понятную часть. */
    let s = String((f && (f.content_type || f.kind || f.file_type || f.ext)) || '').toLowerCase();
    if (s.indexOf('|') >= 0) {
      const parts = s.split('|').filter((x) => x.trim());
      s = parts.length ? parts[parts.length - 1] : '';
    }
    s = s.replace(/^\./, '').replace(/[^a-z0-9]/g, '');
    /* Вид из служебной подписи тоже не выдумываем: подпись — короткая. */
    if (s.length > 5) s = '';
    return s ? s.toUpperCase() : '';
  }

  /* Виды, у которых есть страницы и читаемый текст. */
  const DOC_KINDS = { docx: 1, doc: 1, pdf: 1, md: 1, txt: 1, rtf: 1, odt: 1, ppt: 1, pptx: 1, xls: 1, xlsx: 1, csv: 1, wps: 1, html: 1, json: 1 };
  function isDoc(f) { return !!DOC_KINDS[String(labelOf(f)).toLowerCase()]; }
  /* Число страниц документа Word служба отдаёт неверно (у многостраничных
     файлов пишет одну), поэтому для них показываем только то, что собрали
     сами при открытии. */
  const WORD_KINDS = { docx: 1, doc: 1, odt: 1, rtf: 1 };
  function pagesOf(f) {
    if (!isDoc(f)) return 0;
    const kind = String(labelOf(f)).toLowerCase();
    if (WORD_KINDS[kind]) return Number((f && f.ourPages) || 0);
    return Number((f && f.pages) || 0);
  }

  /* Строка подробностей под именем файла: вид · размер · число страниц, дальше
     дата службы (в виде «как в оригинале»), время правки и отметка публикации. */
  function fileSub(f, hold) {
    const out = [];
    /* hold — вид файла ещё не подтверждён (описание ответа не прочитано): в
       подписи его не печатаем, чтобы не показать неверный вид. */
    const lb = hold ? '' : labelOf(f);
    if (lb) out.push(lb);
    const sz = sizeText(f && f.size);
    if (sz) out.push(sz);
    const pg = pagesOf(f);
    if (pg) out.push(pg + ' стр.');
    if (origFiles && f && f.ctime) out.push(stamp(f.ctime));
    if (f && f.mtime && f.ctime && f.mtime > f.ctime + 60) out.push('изменён ' + stamp(f.mtime));
    if (f && f.shared) out.push('опубликован');
    return out.join(' · ');
  }

  /* Текст документа показываем только у тех файлов, где он есть. */
  function docTextOn(f) { return !!(f && f.doc_id && isDoc(f)); }
  function docWait(f) { return !!(f && docBusy[f.doc_id] && !f.docText); }

  async function toggleDocText(f) {
    const id = String((f && f.doc_id) || '');
    if (!id) return;
    if (openDoc[id]) { openDoc = Object.assign({}, openDoc, { [id]: 0 }); return; }
    openDoc = Object.assign({}, openDoc, { [id]: 1 });
    if (f.docText || docBusy[id]) return;
    docBusy = Object.assign({}, docBusy, { [id]: 1 });
    try {
      /* Спрашиваем сведения заново: текст документа нужен свежий, а в памяти
         могла остаться запись без него. */
      let map = await api.fileDetails([id], true);
      let info = map[id] || {};
      if (!info.text) { map = await api.fileDetails([id], true); info = map[id] || info; }
      if (info.text) f.docText = info.text;
      if (!f.docText) f.docText = '';
      if (info.pages && !f.pages) f.pages = info.pages;
      if (info.size != null && !f.size) f.size = info.size;
      if (info.pageImages && info.pageImages.length && !f.pageThumbs) f.pageThumbs = info.pageImages;
    } catch (e) { /* необязательно */ }
    docBusy = Object.assign({}, docBusy, { [id]: 0 });
    messages = messages;
  }

  /* Картинки страниц документа в карточке показа: по ним видно, сколько
     страниц и как они выглядят. */
  function pvCur() { return pv ? (pv.cur || pv.items[pv.index]) : null; }
  /* Откуда взят адрес открытого файла — короткая подпись для разработки. */
  function pvAddrLabel() {
    const f = pv ? (pv.cur || pv.items[pv.index]) : null;
    return api.linkSrcLabel(api.linkSrcOf(f));
  }
  function pvThumbs() { const f = pvCur(); return (f && f.pageThumbs) || []; }
  /* Постраничный вид «как в Word» есть только у .docx — по нему и листаем
     страницы. У .doc и остальных типов такого вида нет, поэтому миниатюр
     страниц у них нет ни при загрузке, ни в упрощённом виде. */
  function pvIsWordDoc() {
    return String(docNameFor(pvCur() || {})).toLowerCase().endsWith('.docx');
  }
  /* Список страниц нашей сборки: по ним и листаем документ. Много не
     показываем — длинную ленту листать бессмысленно. */
  function docxThumbs() {
    const n = Math.min(pvPageCount, 300);
    const out = [];
    for (let i = 0; i < n; i++) out.push(i);
    return out;
  }
  /* Переход к странице: она встаёт сверху окна. */
  async function gotoDocxPage(n) {
    if (!pvPageOn) {
      await switchDocxView();
      if (!pvPageOn) return;
    }
    pvPage = n;
    showDocxPage(pvPageBox, n, pvBody);
  }
  /* Что показываем крупно: выбранную страницу или снимок, который дала служба. */
  function pvPageSrc() {
    const t = pvThumbs();
    return (t.length && t[pvPage]) ? t[pvPage] : (pv ? pv.link : '');
  }

  /* Файлы ответа показываем двумя выдачами: сверху — то, что ответ правда
     приложил к беседе, ниже — служебные выгрузки агента (служба помечает их
     словом «intermediate»). В режиме «как в оригинале» повторяем ровно то,
     что перечислила служба. */
  const NO_FILES = { main: [], service: [] };
  function viewBlocks(m) {
    if (!m) return NO_FILES;
    const own = m.blocks || [];
    const atts = m.attachments || [];
    const hit = fileViews.get(m);
    if (hit && hit.own === own && hit.atts === atts && hit.orig === origFiles) return hit.res;
    let res;
    if (own.length) {
      const list = origFiles ? originalsOf(own, atts) : withoutCopies(own);
      res = splitAttachments(list, !origFiles);
    } else {
      /* Описание ответа ещё не прочитано: вложения из списка беседы показываем
         тем же видом, что и готовые, — служебные выгрузки сразу уходят
         отдельным свёрнутым списком, картинки идут сеткой, документы —
         списком. Так у раннего и готового показа один и тот же вид, и он не
         «перескакивает», когда ответ дочитан. */
      res = splitAttachments([{ files: atts }], false);
    }
    fileViews.set(m, { own: own, atts: atts, orig: origFiles, res: res });
    return res;
  }

  /* Вид файла для карточки. Показываем только тот вид, который известен
     точно: из имени файла или из описания самого ответа. Грубую подпись из
     списка беседы не берём — там текстовый .md назван «docx», и карточка
     показывала неверный вид. Пока вид не подтверждён, карточка остаётся
     нейтральной («ФАЙЛ») и уточняется сама, как только ответ дочитан. */
  function cardExt(f) {
    const name = String((f && (f.filename || f.title || f.doc_name)) || '');
    const d = name.lastIndexOf('.');
    if (d > 0) {
      const e = name.slice(d + 1).toLowerCase().replace(/[^a-z0-9]/g, '');
      if (e && e.length <= 5 && /[a-z]/.test(e)) return e;
    }
    const t = String((f && (f.file_type || f.file_type_ext || f.ext)) || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (t && t !== 'other' && t !== 'intermediate' && /[a-z]/.test(t) && t.length <= 5) return t;
    return '';
  }
  /* У готового ответа вид файла берём как и раньше — из его описания
     (режим «как в оригинале» показывает ровно то, что перечислила служба).
     Пока описание не прочитано, вид не выдумываем: в карточке стоит
     нейтральный знак «…», а сам вид подставляется, когда ответ дочитан. */
  function fileMark(m, f) {
    const ext = (m && m.blocks && m.blocks.length) ? shownExtOf(f) : cardExt(f);
    return ext ? ext.toUpperCase().slice(0, 4) : '…';
  }
  function fileMarkHint(m, f) { return fileMark(m, f) === '…' ? 'Вид файла ещё уточняется' : ''; }
  /* Описание ответа ещё не прочитано — вид файла в подписи пока не называем. */
  function subHold(m) { return !(m && m.blocks && m.blocks.length); }

  /* Список служебных выгрузок по умолчанию свёрнут — всегда, сколько бы
     строк в нём ни было. Состояние держим по опознавательному номеру ответа,
     а саму подпись читаем напрямую из него: только так перерисовка замечает
     нажатие. */
  let svcShow = $state({});
  function svcKey(m) {
    if (!m) return '';
    return String(m.messageId || m.id || '');
  }
  function svcOpenNow(m) {
    const k = svcKey(m);
    return !!(k && svcShow[k] === true);
  }
  function toggleSvc(m) {
    const k = svcKey(m);
    if (!k) return;
    svcShow = Object.assign({}, svcShow, { [k]: !svcOpenNow(m) });
  }

  /* Включаем и выключаем показ окном, не сдвигая место чтения: строка, что
     была перед глазами, остаётся на том же месте экрана. Якорь берём тот же,
     что удержвает идущая рядом подгрузка старых: в этот миг лента уже успела
     переставиться, и заново снятое место было бы уже сдвинутым. */
  async function switchVirt(want) {
    if (want === vOn) return;
    const sp = pendingSpot || keepSpot || readSpot();
    vOn = want;
    if (!sp) return;
    await tick();
    settleSpot(sp);
  }

  run_1(() => {
    switchVirt(messages.length > 40 && !mineJump);
  });
  run_1(() => {
    const head = messages.length ? messages[0].id : '';
    const tail = messages.length ? messages[messages.length - 1].id : '';
    /* Список заменили целиком (переход по «Моим сообщениям», другая беседа) —
       стали другими и начало, и конец. При подгрузке старше меняется только
       начало, при дозаписи свежего — только конец: там прежние мерки верны. */
    const swapped = !!head && !!tail && head !== vzHead && tail !== vzTail && vzCount !== -1;
    if (messages.length !== vzCount || aboveH !== vzMargin || vOn !== vzOn || swapped) {
      vzCount = messages.length; vzMargin = aboveH; vzOn = vOn; vzHead = head; vzTail = tail;
      $vz.setOptions({ count: vOn ? messages.length : 0, scrollMargin: aboveH });
      /* Прежние мерки строк к заменённому списку не подходят: строки вставали
         бы в чужие места, и часть беседы пропадала бы с глаз. Забываем их —
         новые строки смерятся заново, по своей настоящей высоте. */
      if (swapped) { try { $vz.measure(); } catch (e) { /* необязательно */ } }
    }
  });
  let vItems = $derived(vOn
    ? $vz.getVirtualItems().filter((it) => it.index >= 0 && it.index < messages.length)
    : messages.map((m, i) => ({ index: i, key: (m && m.id) || i, start: 0, size: 0 })));
  let vTotal = $derived(vOn ? $vz.getTotalSize() : 0);
  let vTop = $derived((vOn && vItems.length) ? Math.max(0, vItems[0].start - aboveH) : 0);
  let vBot = $derived((vOn && vItems.length) ? Math.max(0, vTotal - (vItems[vItems.length - 1].start + vItems[vItems.length - 1].size)) : 0);
  /* Адрес сменился извне (переход, перезагрузка) — открываем нужную беседу. */
  run_1(() => {
    if (!demo && chat !== lastChat) {
      lastChat = chat;
      const want = String(chat || '');
      if (want && want !== chatId) {
        /* Эта беседа уже открыта: адрес сменился лишь потому, что служба
           назвала её номер прямо во время ответа. Заново её не открываем —
           иначе вопрос и идущий ответ пропали бы с экрана. */
        const cur = dialogs.filter((x) => x.id === currentId)[0];
        const same = !!(cur && String(cur.chatId || '') === want);
        if (!same) {
          const d = byChat(want);
          if (d) openDialog(d.id);
          else { pendingChat = want; tryOpenPending(); }
        }
      }
    }
  });
  /* Лента только что появилась — включаем слежку за низом. */
  run_1(() => {
    if (logEl && logWatchEl !== logEl) watchLogBottom();
  });
  /* Вход в беседу (в том числе после перезагрузки): сразу тянем вид к низу. */
  run_1(() => {
    if (currentId && !demo && logEl) watchLogBottom();
  });
  let pvWidthStyleNow = $derived(pvWidthStyle(pvWidth));
  /* Живое состояние бесед для списка слева ---------- */
  let lastUserText = $derived((messages.filter((m) => m.role === 'user').slice(-1)[0] || {}).text || '');
  let ordered = $derived.by(() => {
    /* В панели одна и та же беседа должна стоять ровно один раз. Если одну и ту
       же беседу завели два пути сразу (список службы и наша запись о потерянной),
       в разметке оказывались две записи с одинаковым именем — из-за этого окно
       падало с «each_key_duplicate». Сводим по имени и по номеру беседы. */
    const seen = new Set();
    const out = [];
    for (const d of dialogs.slice().sort((a, b) => (b.at || 0) - (a.at || 0))) {
      const k1 = 'i' + d.id;
      const k2 = d.chatId ? 'c' + d.chatId : '';
      if (seen.has(k1) || (k2 && seen.has(k2))) continue;
      seen.add(k1);
      if (k2) seen.add(k2);
      out.push(d);
    }
    return out;
  });
  /* Свои сообщения нумеруем от начала беседы: самое давнее — первое.
     Номера показываем только тогда, когда беседа просмотрена до самого
     начала: иначе они оказались бы неверными. */
  let mine = $derived(messages.filter((m) => m.role === 'user' && String(m.text || '').trim()));
  let base = $derived(Math.max(myTotal, mine.length));
  let mineList = $derived(mineAll.map((it, k) => ({
    key: it.key,
    mid: it.mid,
    uiId: it.uiId || '',
    text: it.text,
    ctime: it.ctime,
    page: it.page,
    num: (countDone && mineAll.length) ? mineAll.length - k : 0
  })).reverse());          /* от давних к свежим: так номера идут по порядку */
  let mineShown = $derived(mineFilter.trim()
    ? mineList.filter((x) => x.text.toLowerCase().indexOf(mineFilter.trim().toLowerCase()) >= 0)
    : mineList);
  /* Что из списка уже стоит в ленте: по этому видно, куда ведёт нажатие. */
  let onScreenMid = $derived((() => {
    const s = Object.create(null);
    messages.forEach((m) => { if (m.messageId) s[m.messageId] = 1; });
    mine.filter((m) => !m.messageId).forEach((m) => { s['u' + m.id] = 1; });
    return s;
  })());
  run_1(() => {
    publishNav(ordered, currentId, msgOpen, base, countDone, busy, finishTimer);
  });
  /* Строки панели собираются сами. Пока она открыта, раз в секунду обновляем
     её и заодно пересчитываем копию на устройстве; при закрытой панели ничего
     в фоне не считаем. devTick — та отметка, вместе с ней пересобираются и
     строки, и нижняя строка с отметками времени. */
  let devRowsNow = $derived(devOpen ? devRows(messages, devTick) : []);
  let devFootNow = $derived(devOpen ? devSteps(devTick) : '');
  /* Откуда взяты адреса файлов: сколько раз какой путь сработал и последние. */
  let devLinkNow = $derived.by(() => { const t = devTick; return devOpen ? api.linkSrcStats(t) : []; });
  let devLinkRows = $derived.by(() => { const t = devTick; return devOpen ? api.linkSrcLogGet(t) : []; });
</script>

<svelte:window onkeydown={onGlobalKey} onfocus={onPageFocus} />

<div class="ai-wrap">
  <aside class="msg-side" class:open={msgOpen}>
    <div class="msg-side-head">
      <span>Мои сообщения{myTotal ? ' (' + base + ')' : (counting ? ' — смотрю…' : '')}</span>
      <button class="mini-btn" title="Скрыть" onclick={() => (msgOpen = false)}>✕</button>
    </div>
    {#if counting}
      <div class="mini msg-status">Просматриваю беседу…{#if mineScan.pages} просмотрено записей: {mineScan.pages * 50}{/if}</div>
    {:else if !countDone}
      <div class="mini msg-status">{mineScan.note || 'Список может быть неполным.'}
        <button class="link-btn" onclick={() => refreshCount(true)}>досмотреть</button>
      </div>
    {/if}
    {#if mineJumpNote}
      <div class="mini msg-status jump">{mineJumpNote}</div>
    {/if}
    {#if mineList.length}
      <div class="msg-find">
        <input placeholder="Найти свой вопрос…" bind:value={mineFilter} aria-label="Поиск по своим сообщениям" />
      </div>
    {/if}
    <div class="msg-list">
      {#each mineShown as it (it.key)}
        <div class="msg-item" class:on={it.mid && it.mid === markMsg} class:busy={mineJump === it.key}
             role="button" tabindex="0" title={inChat(it) ? 'Это сообщение уже открыто — перейти к нему' : 'Догрузить беседу до этого сообщения и перейти'}
             onclick={() => mineOpen(it)} onkeydown={(e) => (e.key === 'Enter' ? mineOpen(it) : null)}>
          <span class="msg-num">{it.num || ''}</span>
          <span class="msg-line">{firstLine(it.text)}</span>
          <span class="msg-where" class:here={inChat(it)}>{inChat(it) ? '•' : '↓'}</span>
        </div>
      {/each}
      {#if mineFilter.trim() && !mineShown.length}
        <div class="ai-empty">Ничего не нашлось.</div>
      {/if}
      {#if !mineList.length && !counting}
        <div class="ai-empty">Здесь появятся ваши вопросы.</div>
      {/if}
    </div>
  </aside>

  <div
    class="chat"
    ondragenter={preventDefault(dragIn)}
    ondragover={preventDefault(dragOver)}
    ondragleave={preventDefault(dragOut)}
    ondrop={preventDefault(dragDrop)}
    onpaste={onPaste}
  >
    <input class="hidden-file" type="file" multiple bind:this={fileEl} onchange={onLocalPick} aria-hidden="true" tabindex="-1" />
    {#if dragging}
      <div class="drop-mask"><div class="drop-box">Отпустите файл — приложим его к вопросу</div></div>
    {/if}
    <div class="chat-head">
      <div class="who">
        <div class="ai-mark">AI</div>
        <div>
          {#if busy || gate}
            <div class="ai-sub">{#if busy}печатает ответ…{:else}нужен вход в аккаунт{/if}</div>
          {/if}
        </div>
      </div>
      <div class="head-btns">
        {#if staleBuild}
          <button class="chip icon-only on" title="На сайте уже новый выпуск: нажмите, чтобы открыть его" aria-label="Обновить выпуск" onclick={() => location.reload()}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 12a8.5 8.5 0 1 1-2.4-5.9"/><path d="M20.5 3.8v4.7h-4.7"/></svg>
          </button>
        {:else if buildTag}
          <button class="chip icon-only" title="Какая сборка сейчас открыта в браузере. Если номер не меняется после обновления страницы — браузер показывает прежний выпуск" aria-label="Текущий выпуск" onclick={() => location.reload()}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5V5.6A1.6 1.6 0 0 1 5.6 4h6.9L20 11.5 12.5 19 4 12.5Z"/><circle cx="8.6" cy="8.6" r="1.3"/></svg><span class="num">{buildTag}</span>
          </button>
        {/if}
        <button class="chip icon-only" title="Сколько строк беседы показывать сразу после перезагрузки: 5 вопросов и 5 ответов (по умолчанию), больше или меньше. Больше — сразу видно больше, но и памяти под ответы занимает больше; остальное ждёт в запасе под кнопкой «Загрузить ещё»" aria-label="Показ строк беседы" onclick={toggleShowRows}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg><span class="num">{showRows}</span>
        </button>
        <button class="chip icon-only" class:on={!partialLoad} title="Как показывать загружаемые сообщения. Сразу: строки видны, как только служба отдала порцию, а ответы и файлы догружаются в фоне. Целиком: порция дочитывается полностью и только потом показывается одним куском" aria-label="Вид загрузки сообщений" onclick={togglePartial}>
          {#if partialLoad}<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13 2.5 4.5 14H11l-1 7.5L18.5 10H12l1-7.5Z"/></svg>{:else}<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 3.5 8 12 13l8.5-5L12 3Z"/><path d="M3.5 13.5 12 18.5l8.5-5"/></svg>{/if}
        </button>
        <button class="chip icon-only" class:on={devOpen} title="Панель разработчика: откуда взят каждый ответ беседы и сколько это заняло" aria-label="Источники ответов" onclick={toggleDev}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.6v.6"/></svg>
        </button>
        <button class="chip icon-only" title="Язык названий шагов: русский или как присылает служба" aria-label="Язык названий шагов" onclick={toggleStepLang}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c3 3.6 3 13.4 0 17-3-3.6-3-13.4 0-17Z"/></svg>
        </button>
        <button class="chip icon-only" title="Раскрыть или сжать все блоки размышлений сразу" aria-label="Развернуть или свернуть размышления" onclick={toggleThinkAll}>
          {#if anyThinkClosed()}<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 10.5 12 6.5l4 4M8 13.5l4 4 4-4"/></svg>{:else}<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 6.5 12 10.5l4-4M8 17.5l4-4 4 4"/></svg>{/if}
        </button>
        <button class="chip icon-only" title="Как показывать файлы ответа: без повторов или ровно как перечисляет служба" aria-label="Вид списка файлов" onclick={toggleFileView}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.8h7L18 8.6v11.6H6V3.8Z"/><path d="M13 3.8v4.8h5"/></svg>
        </button>
        <button class="chip icon-only" class:on={histSide}
                title="Недавние файлы: то, что уже смотрели, с миниатюрами — к любому можно вернуться"
                aria-label="История просмотра" onclick={toggleHistSide}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"></circle><path d="M12 7.2v5l3.4 2"></path></svg>
        </button>
        {#if pv && !pvOpen}
          <button class="icon-btn" title="Показать просмотр" onclick={showPreview}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M10 3.5 5.5 8l4.5 4.5" stroke="#fff" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"></path></svg>
          </button>
        {/if}
      </div>
    </div>

    {#if demo}<div class="demo-flag" style="margin:0 18px 10px">Это предпросмотр: ответы примерные, показан только вид беседы.</div>{/if}

    {#if devOpen}
      <div class="devp">
        <div class="devp-head">
          <span class="devp-t">Панель разработчика: откуда взято каждое сообщение</span>
          <span class="devp-copy">в копии на устройстве: {devCopyN < 0 ? 'нет доступа' : devCopyN} {devCopyN === 1 ? 'файл' : 'файлов'} ответов · бесед {devChatN < 0 ? '?' : devChatN} · оглавление {devListN < 0 ? '?' : devListN} · сведений о файлах {devInfoN < 0 ? '?' : devInfoN} · строк беседы в копии {devCopyRows < 0 ? '?' : devCopyRows}</span>
          <button class="chip small" onclick={toggleDev}>Скрыть</button>
        </div>
        <div class="devp-tools">
          <button class="chip small" disabled={!!cleanBusy} onclick={purgeServerNow}>{cleanBusy === 'server' ? 'Очищаю…' : 'Очистить кэш на сервере'}</button>
          <button class="chip small" disabled={!!cleanBusy} onclick={purgeDeviceNow}>{cleanBusy === 'device' ? 'Очищаю…' : 'Очистить кэш в браузере'}</button>
          {#if cleanMsg}<span class="devp-note">{cleanMsg}</span>{/if}
        </div>
        <div class="devp-body">
          {#each devRowsNow as r (r.id)}
            <div class="devp-row">
              <span class="devp-dot {r.dot}"></span>
              <span class="devp-n">{r.kind} {r.n}</span>
              <span class="devp-src">{r.srcText}</span>
              <span class="devp-meta">{r.meta}</span>
              <span class="devp-cut">{r.cut}</span>
            </div>
          {/each}
          {#if !devRowsNow.length}
            <div class="devp-row"><span class="devp-src">Сообщений в беседе пока нет.</span></div>
          {/if}
        </div>
        <div class="devp-tools">
          <span class="devp-src">Откуда взяты адреса файлов: {devLinkNow.length ? devLinkNow.map((x) => x.label + ' — ' + x.n).join(' · ') : 'пока не спрашивали'}</span>
        </div>
        {#each devLinkRows as r, li (r.at + '-' + li)}
          <div class="devp-row">
            <span class="devp-dot {r.dot}"></span>
            <span class="devp-n">{r.name}</span>
            <span class="devp-src">{r.label}</span>
            <span class="devp-meta">{r.time}</span>
          </div>
        {/each}
        <div class="devp-foot">{devFootNow || 'отметок времени пока нет'}</div>
      </div>
    {/if}

    {#if gate}
      <div class="chat-body">
        <div class="note" style="max-width:620px;margin:24px auto">
          <h3>Чат сейчас недоступен</h3>
          <p>{gate}</p>
          <p>ИИ-функции работают от вашего аккаунта, поэтому им нужен вход. После входа вернитесь на эту страницу — диалог начнётся сам.</p>
          <div style="display:flex;gap:10px;margin-top:8px;flex-wrap:wrap">
            <a class="btn primary" href="#/files" style="margin-top:6px">Войти в аккаунт</a>
            <a class="btn" href="#/ai" style="margin-top:6px">Открыть страницу агента как на сайте</a>
          </div>
        </div>
      </div>
    {:else}
      <div class="chat-log" bind:this={logEl} onscroll={onLogScroll} onclick={closeMenus} onwheel={onWheel} ontouchstart={markLogUser} onpointerdown={markLogUser}>
        <div class="virt-above" bind:clientHeight={aboveH}>
        {#if !messages.length}
          <div class="mini" style="margin:18px auto">Загружаем беседу…</div>
        {/if}
        {#if messages.length}
          <div class="hist-load" class:quiet={!(histHasMore || histBusy)} aria-live="polite">
            {#if histHasMore}
              <button class="hist-btn" onclick={loadOlderMore} disabled={histBusy}>
                {#if histBusy}
                  <span class="hd"></span><span class="hd"></span><span class="hd"></span>
                  <span class="hist-load-lb">Загружаем более старые…</span>
                {:else}
                  <span>Загрузить ещё</span>
                {/if}
              </button>
            {/if}
          </div>
        {/if}
        </div>
        {#if vOn && vTop > 0}<div class="virt-pad" style="height:{vTop}px"></div>{/if}
        {#each vItems as it (messages[it.index].id)}
          {@const m = messages[it.index]}
          {#if m}
          <div class="msg {m.role}" data-mid={m.id} data-index={it.index} use:vmeasure={vOn}>
            {#if m.role === 'ai'}<div class="av">AI</div>{/if}
            <div class="bubble-wrap">
              <div class="bubble">
                {#if m.role === 'ai' && hasParts(m.steps)}
                  {#each answerSegments(m) as seg, si (seg.kind === 'think' ? 't' + seg.bid : 'x' + si)}
                    {#if seg.kind === 'text'}
                      {@html niceText(seg.text)}
                    {:else}
                      {@const g = seg.group}
                      <div class="think" class:on={isThinkOpen(m, seg.bid)}>
                        <button class="think-head" class:plain={seg.bare} onclick={() => { if (!seg.bare) toggleThink(m.id, seg.bid); }}>
                          <span class="think-ic" class:busy={seg.active && liveSteps(m)}>
                            {#if seg.active && liveSteps(m)}<span class="think-spin"></span>{:else}
                              <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M8 2.2a5.8 5.8 0 1 1-4.1 1.7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"></path><path d="M8 5.4 9.3 8 8 10.6 6.7 8 8 5.4Z" fill="currentColor"></path></svg>
                            {/if}
                          </span>
                          <span class="think-title">
                            {#if seg.active && liveSteps(m)}Обдумываю…{:else if seg.bare}Размышление завершено{:else}Размышление{/if}
                          </span>
                          <span class="think-meta">
                            {#if stepsSecs(g, m)}{fmtSecs(stepsSecs(g, m))}{#if seg.open && !(seg.active && liveSteps(m))}…{/if}{/if}{#if stepsSecs(g, m) && groupTools(g, m)} · {/if}{#if groupTools(g, m)}Вызвано {groupTools(g, m)} {wordTools(groupTools(g, m))}{/if}
                          </span>
                          {#if !seg.bare}
                          <span class="think-caret" class:rot={isThinkOpen(m, seg.bid)}>
                            <svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="m4 6 4 4 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                          </span>
                          {/if}
                        </button>
                        {#if isThinkOpen(m, seg.bid) && !seg.bare}
                          <div class="think-body">
                            {#if groupAlt(g, m)}<div class="think-sub">{groupAlt(g, m)}</div>{/if}
                            {#each partItems(g) as s, sj (sj)}
                              {@const sd = s.d || {}}
                              <div class="think-step" class:done={s.done} class:note={s.kind === 'note'} class:open={stepMore(s) && isStepOpen(m, seg.bid, sj)}>
                                <span class="think-dot" class:busy={!s.done}></span>
                                <div class="think-step-main">
                                  <div class="think-step-head" class:tappable={stepMore(s)} title={stepMore(s) ? (isStepOpen(m, seg.bid, sj) ? 'Свернуть подробности' : 'Показать подробности') : ''} onclick={() => { if (stepMore(s)) toggleStep(m.id, seg.bid, sj); }} onkeydown={(e) => { if (stepMore(s) && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleStep(m.id, seg.bid, sj); } }} role={stepMore(s) ? 'button' : undefined} tabindex={stepMore(s) ? 0 : undefined}>
                                    <span class="think-step-title">{stepTitle(s, stepLang)}</span>
                                    {#if sd.model}<span class="think-step-sec">{sd.model}</span>{/if}
                                    {#if s.secs && s.secs > 0}<span class="think-step-sec">{fmtSecs(s.secs)}</span>{:else if !s.done}<span class="think-step-sec live">идёт</span>{/if}
                                    {#if stepMore(s)}
                                      <span class="think-more" class:rot={isStepOpen(m, seg.bid, sj)}>
                                        <svg width="11" height="11" viewBox="0 0 16 16" fill="none"><path d="m4 6 4 4 4-4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                                      </span>
                                    {/if}
                                  </div>
                                  {#if stepAlt(s, stepLang)}<div class="think-sub">{stepAlt(s, stepLang)}</div>{/if}
                                  {#if isStepOpen(m, seg.bid, sj)}
                                  {#if (s.kind === 'reasoning' || s.kind === 'note') && s.text}<div class="think-step-text" class:note={s.kind === 'note'}>{s.text}</div>{/if}
                                  {#if stepBody(s)}
                                    <div class="think-detail">
                                      {#if kOf(s) === 'shell'}
                                        <pre class="think-code">{snippet(sd.command)}</pre>
                                        {#if sd.out}
                                          {@const so = shellOut(sd.out)}
                                          <div class="think-out"><span class="think-out-lb">Результат{#if so.rc} · код {so.rc}{/if}</span><pre class="think-code">{snippet((so.out + (so.err ? '\n' + so.err : '')).trim() || '(пусто)')}</pre></div>
                                        {/if}
                                      {:else if kOf(s) === 'write'}
                                        <div class="think-file"><span class="think-file-lb">Файл</span><span class="think-file-nm" title={targetOf(s)}>{targetOf(s)}</span>{#if sd.lines}<span class="think-file-sec">{sd.lines} стр.</span>{/if}</div>
                                        <pre class="think-code">{snippet(sd.content)}</pre>
                                        {#if sd.out}<div class="think-note">{oneline(sd.out)}</div>{/if}
                                      {:else if kOf(s) === 'edit'}
                                        <div class="think-file"><span class="think-file-lb">Файл</span><span class="think-file-nm" title={targetOf(s)}>{targetOf(s)}</span></div>
                                        {#each (sd.repl || []).slice(0, 6) as rp}
                                          <div class="think-diff"><span class="dx minus">− {oneline(rp.old)}</span><span class="dx plus">+ {oneline(rp.neu)}</span></div>
                                        {/each}
                                        {#if sd.out}<div class="think-note">{oneline(sd.out)}</div>{/if}
                                      {:else if kOf(s) === 'read'}
                                        <div class="think-file"><span class="think-file-lb">Файл</span><span class="think-file-nm" title={targetOf(s)}>{targetOf(s)}</span>{#if sd.ranges}<span class="think-file-sec">{sd.ranges}</span>{/if}</div>
                                        {#if sd.out}<pre class="think-code">{snippet(sd.out)}</pre>{/if}
                                      {:else if kOf(s) === 'dir'}
                                        <div class="think-file"><span class="think-file-lb">Папка</span><span class="think-file-nm" title={targetOf(s)}>{targetOf(s)}</span></div>
                                        {#if sd.out}<pre class="think-code">{snippet(sd.out)}</pre>{/if}
                                      {:else if kOf(s) === 'present'}
                                        <div class="think-file"><span class="think-file-lb">Файл</span><span class="think-file-nm" title={targetOf(s)}>{targetOf(s)}</span></div>
                                        {#if sd.out}<div class="think-note">{oneline(sd.out)}</div>{/if}
                                      {:else if kOf(s) === 'fetch'}
                                        <div class="think-target">{sd.url}{#if sd.code} · код {sd.code}{/if}{#if sd.length} · {sd.length} знаков{/if}</div>
                                        {#if sd.out}<pre class="think-code">{snippet(sd.out)}</pre>{/if}
                                      {:else if kOf(s) === 'search'}
                                        <div class="think-target">Запрос: {sd.query}{#if sd.source} · {sd.source}{/if}{#if sd.count} · найдено: {sd.count}{/if}</div>
                                        {#if sd.out}<pre class="think-code">{snippet(sd.out)}</pre>{/if}
                                      {:else if kOf(s) === 'image'}
                                        {#if sd.question}<div class="think-target">{sd.question}</div>{/if}
                                        {#if sd.urls && sd.urls.length}<div class="think-target">Изображений: {sd.urls.length}</div>{/if}
                                        {#if sd.out}<pre class="think-code">{snippet(sd.out)}</pre>{/if}
                                      {:else}
                                        {#if sd.out}<pre class="think-code">{snippet(sd.out)}</pre>{/if}
                                      {/if}
                                      {#if sd.blocked || sd.guard || sd.truncated || sd.oversized || sd.await}
                                        <div class="think-flags">
                                          {#if sd.blocked}<span class="fx">страница закрыта защитой</span>{/if}
                                          {#if sd.guard}<span class="fx">сработала защита источника</span>{/if}
                                          {#if sd.truncated}<span class="fx">ответ обрезан</span>{/if}
                                          {#if sd.oversized}<span class="fx">слишком большой объём</span>{/if}
                                          {#if sd.await}<span class="fx">нужен ответ пользователя</span>{/if}
                                        </div>
                                      {/if}
                                      {#if canOpen(s)}<button class="think-open" onclick={() => openStep(s)}>Открыть целиком</button>{/if}
                                    </div>
                                  {/if}
                                  {/if}
                                </div>
                              </div>
                            {/each}
                            {#if seg.group === lastPart(m.steps) && (breakText(msgToolBreak(m)) || m.steps.chatTitle)}
                              <div class="think-foot">
                                {#if breakText(msgToolBreak(m))}Всего обращений: {breakText(msgToolBreak(m))}{/if}
                                {#if m.steps.tools}{#if breakText(msgToolBreak(m))}<br>{/if}В ленте: {allStepsCount(m) || m.steps.tools} {wordSteps(allStepsCount(m) || m.steps.tools)}{#if allStepsSecs(m)} · {fmtSecs(allStepsSecs(m))}{/if}{/if}
                                {#if m.steps.chatTitle}{#if breakText(msgToolBreak(m)) || m.steps.tools}<br>{/if}Тема беседы: {m.steps.chatTitle}{/if}
                              </div>
                            {/if}
                            {#if seg.active && liveSteps(m) && !partItems(g).length}
                              <div class="think-step"><span class="think-dot busy"></span><div class="think-step-main"><div class="think-step-head"><span class="think-step-title">Готовлю ответ…</span></div></div></div>
                            {/if}
                          </div>
                        {/if}
                      </div>
                    {/if}
                  {/each}
                {:else if m.role === 'ai' && m.steps && ((m.steps.active && liveSteps(m)) || (m.steps.items && m.steps.items.length))}
                  <div class="think" class:on={isThinkOpen(m)}>
                    <button class="think-head" onclick={() => toggleThink(m.id)}>
                      <span class="think-ic" class:busy={m.steps.active && liveSteps(m)}>
                        {#if m.steps.active && liveSteps(m)}<span class="think-spin"></span>{:else}
                          <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M8 2.2a5.8 5.8 0 1 1-4.1 1.7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"></path><path d="M8 5.4 9.3 8 8 10.6 6.7 8 8 5.4Z" fill="currentColor"></path></svg>
                        {/if}
                      </span>
                      <span class="think-title">
                        {#if m.steps.active && liveSteps(m)}Обдумываю…{:else}{m.steps.title || 'Ход рассуждений'}{/if}
                      </span>
                      <span class="think-meta">
                        {#if m.steps.tools}{m.steps.tools} {wordSteps(m.steps.tools)}{/if}{#if m.steps.tools && m.steps.secs} · {/if}{#if m.steps.secs}{fmtSecs(m.steps.secs)}{/if}
                      </span>
                      <span class="think-caret" class:rot={isThinkOpen(m)}>
                        <svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="m4 6 4 4 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                      </span>
                    </button>
                    {#if isThinkOpen(m)}
                      <div class="think-body">
                        {#each (m.steps.items || []) as s, si (si)}
                          <div class="think-step" class:done={s.done} class:open={stepMore(s) && isStepOpen(m, 'flat', si)}>
                            <span class="think-dot" class:busy={!s.done}></span>
                            <div class="think-step-main">
                              <div class="think-step-head" class:tappable={stepMore(s)} title={stepMore(s) ? (isStepOpen(m, 'flat', si) ? 'Свернуть подробности' : 'Показать подробности') : ''} onclick={() => stepMore(s) && toggleStep(m.id, 'flat', si)} onkeydown={(e) => { if (stepMore(s) && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleStep(m.id, 'flat', si); } }} role={stepMore(s) ? 'button' : undefined} tabindex={stepMore(s) ? 0 : undefined}>
                                <span class="think-step-title">{stepTitle(s)}</span>
                                {#if s.secs}<span class="think-step-sec">{fmtSecs(s.secs)}</span>{/if}
                                {#if stepMore(s)}
                                  <span class="think-more" class:rot={isStepOpen(m, 'flat', si)}>
                                    <svg width="11" height="11" viewBox="0 0 16 16" fill="none"><path d="m4 6 4 4 4-4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                                  </span>
                                {/if}
                              </div>
                              {#if stepMore(s) && isStepOpen(m, 'flat', si)}
                                {#if s.text}<div class="think-step-text">{s.text}</div>{/if}
                                {#if stepBody(s)}<div class="think-note">Подробности этого шага смотрите кнопкой «Открыть целиком».</div>{/if}
                              {/if}
                            </div>
                          </div>
                        {/each}
                        {#if m.steps.active && liveSteps(m) && !(m.steps.items && m.steps.items.length)}
                          <div class="think-step">
                            <span class="think-dot busy"></span>
                            <div class="think-step-main"><div class="think-step-head"><span class="think-step-title">Готовлю ответ…</span></div></div>
                          </div>
                        {/if}
                      </div>
                    {/if}
                  </div>
                {:else if m.role === 'ai' && liveSteps(m)}
                  <!-- Ответ пишется, а хода рассуждений ещё нет: показываем
                       «Обдумываю…» и считаем секунды — как сам клиент. -->
                  <div class="think">
                    <div class="think-head">
                      <span class="think-ic busy"><span class="think-spin"></span></span>
                      <span class="think-title">Обдумываю…</span>
                      <span class="think-meta">{#if m.thinkSecs}{fmtSecs(m.thinkSecs)}{/if}</span>
                    </div>
                  </div>
                {/if}
                {#if m.role === 'user' && m.attachments && m.attachments.length}
                  <div class="attach-list">
                    {#each m.attachments as a (a.doc_id + '|' + a.title)}
                      <div class="file-row">
                        <div class="file-info">
                          <span class="file-ext">{shownExtOf(a).toUpperCase().slice(0, 4)}</span>
                          <div class="file-main">
                            <div class="file-title">{a.title}</div>
                            <div class="file-sub">{fileSub(a)}</div>
                          </div>
                        </div>
                        <div class="file-acts">
                          {#if canPreview(a)}
                            <button class="icon-btn" title="Открыть" onclick={() => openPreview('file', [a], 0, { queryId: m.queryId })}>
                              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M1.4 8s2.5-4.2 6.6-4.2S14.6 8 14.6 8s-2.5 4.2-6.6 4.2S1.4 8 1.4 8Z" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"></path><circle cx="8" cy="8" r="1.8" stroke="#fff" stroke-width="1.2"></circle></svg>
                            </button>
                          {/if}
                          <button class="icon-btn" title="Скачать" onclick={() => grab(a, m)}>
                            <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                          </button>
                          <button class="icon-btn" title="Поделиться" onclick={() => share(a, { queryId: m.queryId })}>
                            <svg width="16" height="16" fill="none" viewBox="0 0 16 16"><path stroke="#fff" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.133" d="M6.265 8.46h3.817M8.63 10.086l1.452-1.626L8.63 6.837m-7.297 3.03c0 1.555 1.064 2.851 2.564 3.14q.102.019.206.018l7.897.028c1.446-.152 2.666-1.52 2.666-3.186 0-1.542-1.044-2.828-2.345-3.132a.07.07 0 0 1-.055-.068C12.266 4.37 10.356 2.4 8 2.4c-2.357 0-4.267 1.97-4.267 4.267v.048a.06.06 0 0 1-.045.059c-1.39.364-2.355 1.61-2.355 3.093"></path></svg>
                          </button>
                        </div>
                      </div>
                    {/each}
                  </div>
                {/if}
                {#if m.role === 'user'}{@html niceUserText(m.text)}{:else if !hasParts(m.steps)}{@html niceText(m.text)}{/if}
                {#if (m.status === 'loading' || m.status === 'waiting') && !String(m.text || '').trim() && !(m.steps && m.steps.active) && !liveSteps(m) && !(m.attachments && m.attachments.length)}<div class="dots"><span></span><span></span><span></span></div>{/if}
                {#if m.status === 'waiting' && m.note && !String(m.text || '').trim()}<div class="mini">{m.note}</div>{/if}
                {#if m.status === 'failed' && !String(m.text || '').trim()}<div class="mini bad">{m.note || 'Ответ не получился'}</div>{/if}
                {#if m.status === 'done' && noteFor(m)}<div class="mini">{noteFor(m)}</div>{/if}
                {#if m.status === 'gone' && !String(m.text || '').trim() && noteFor(m)}<div class="mini">{noteFor(m)}</div>{/if}
                {#if m.status === 'stopped'}<div class="mini">Остановлено вами</div>{/if}
                {#if m.role === 'ai' && ((m.blocks && m.blocks.length) || (m.attachments && m.attachments.length))}
                  {@const vw = viewBlocks(m)}
                  <div class="block-file">
                    {#if (m.status === 'loading' || m.status === 'waiting') && !(m.blocks && m.blocks.length)}<div class="mini">Ответ читается…</div>{/if}
                    {#each vw.main as b}
                      {#if b.media === 'video'}
                        <div class="video-list">
                          {#each (b.files || []) as f, vi}
                            <div class="video-item">
                              <video class="chat-video" src={api.directUrl(f.raw || f.url || '')} poster={api.directUrl(f.preview || f.url || '')} controls preload="metadata" playsinline></video>
                              <div class="video-foot">
                                <div class="file-info">
                                  <div class="file-main">
                                    <div class="file-title">{f.filename || 'Видео'}</div>
                                    <div class="file-sub">{fileSub(f, subHold(m))}</div>
                                  </div>
                                </div>
                                <div class="file-acts">
                                  <button class="icon-btn" title="Открыть" onclick={() => openPreview('video', b.files, vi, { queryId: m.queryId })}>
                                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M1.4 8s2.5-4.2 6.6-4.2S14.6 8 14.6 8s-2.5 4.2-6.6 4.2S1.4 8 1.4 8Z" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"></path><circle cx="8" cy="8" r="1.8" stroke="#fff" stroke-width="1.2"></circle></svg>
                                  </button>
                                  <button class="icon-btn" title="Скачать" onclick={() => grab(f, m)}>
                                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                                  </button>
                                  <button class="icon-btn" title="Поделиться" onclick={() => share(f, { queryId: m.queryId })}>
                                    <svg width="16" height="16" fill="none" viewBox="0 0 16 16"><path stroke="#fff" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.133" d="M6.265 8.46h3.817M8.63 10.086l1.452-1.626L8.63 6.837m-7.297 3.03c0 1.555 1.064 2.851 2.564 3.14q.102.019.206.018l7.897.028c1.446-.152 2.666-1.52 2.666-3.186 0-1.542-1.044-2.828-2.345-3.132a.07.07 0 0 1-.055-.068C12.266 4.37 10.356 2.4 8 2.4c-2.357 0-4.267 1.97-4.267 4.267v.048a.06.06 0 0 1-.045.059c-1.39.364-2.355 1.61-2.355 3.093"></path></svg>
                                  </button>
                                </div>
                              </div>
                            </div>
                          {/each}
                        </div>
                      {:else if b.media === 'image'}
                        <div class="image-grid {((b.files || []).length >= 1 && (b.files || []).length <= 3) ? 'grid-col-3' : 'grid-col-4'}">
                          {#each (b.files || []) as f, fi}
                            <div class="image-thumbnail" role="button" tabindex="0" title={f.filename || 'Открыть'} onclick={() => openPreview(b.media, b.files, fi, { queryId: m.queryId })} onkeydown={(e) => e.key === 'Enter' && openPreview(b.media, b.files, fi, { queryId: m.queryId })}>
                              {#if badImg[f.doc_id || f.filename || fi]}
                                <div class="image-thumbnail__img img-fallback">{(shownExtOf(f) || 'файл').toUpperCase().slice(0, 4)}</div>
                              {:else if !(f.url || f.preview)}
                                <div class="image-thumbnail__img img-wait" title="Изображение загружается"></div>
                              {:else}
                                <img class="image-thumbnail__img" src={shownLink(f, api.directUrl(f.url || f.preview || ''))} alt={f.filename || 'Вложение'} loading="lazy" onerror={() => { badImg = Object.assign({}, badImg, { [f.doc_id || f.filename || fi]: 1 }); }} />
                              {/if}
                              <div class="tool-bar">
                              <span class="tool-bar-btn" role="button" tabindex="0" title="Поделиться" onclick={stopPropagation(() => share(f, { queryId: m.queryId }))} onkeydown={stopPropagation((e) => e.key === 'Enter' && share(f, { queryId: m.queryId }))}>
                                <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="none" viewBox="0 0 16 16"><path stroke="#fff" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.133" d="M6.265 8.46h3.817M8.63 10.086l1.452-1.626L8.63 6.837m-7.297 3.03c0 1.555 1.064 2.851 2.564 3.14q.102.019.206.018l7.897.028c1.446-.152 2.666-1.52 2.666-3.186 0-1.542-1.044-2.828-2.345-3.132a.07.07 0 0 1-.055-.068C12.266 4.37 10.356 2.4 8 2.4c-2.357 0-4.267 1.97-4.267 4.267v.048a.06.06 0 0 1-.045.059c-1.39.364-2.355 1.61-2.355 3.093"></path></svg>
                              </span>
                                <span class="tool-bar-btn" role="button" tabindex="0" title="Скачать" onclick={stopPropagation(() => grab(f, m))} onkeydown={stopPropagation((e) => e.key === 'Enter' && grab(f, m))}>
                                  <svg class="tool-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                                </span>
                              </div>
                              {#if b.media === 'video'}<span class="badge">видео</span>{/if}
                            </div>
                          {/each}
                        </div>
                      {:else if b.media === 'audio'}
                        <div class="audio-list">
                          {#each (b.files || []) as f, ai}
                            <div class="file-row audio-item">
                              <div class="file-top">
                                <div class="file-info">
                                  <span class="file-ext" title={fileMarkHint(m, f)}>{fileMark(m, f)}</span>
                                  <div class="file-main">
                                    <div class="file-title">{f.filename || 'Запись'}</div>
                                    <div class="file-sub">{fileSub(f, subHold(m))}</div>
                                  </div>
                                </div>
                                <div class="file-acts">
                                <button class="icon-btn" title="Открыть" onclick={() => openPreview('audio', b.files, ai, { queryId: m.queryId })}>
                                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M1.4 8s2.5-4.2 6.6-4.2S14.6 8 14.6 8s-2.5 4.2-6.6 4.2S1.4 8 1.4 8Z" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"></path><circle cx="8" cy="8" r="1.8" stroke="#fff" stroke-width="1.2"></circle></svg>
                                </button>
                                <button class="icon-btn" title="Скачать" onclick={() => grab(f, m)}>
                                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                                </button>
                                <button class="icon-btn" title="Поделиться" onclick={() => share(f, { queryId: m.queryId })}>
                                  <svg width="16" height="16" fill="none" viewBox="0 0 16 16"><path stroke="#fff" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.133" d="M6.265 8.46h3.817M8.63 10.086l1.452-1.626L8.63 6.837m-7.297 3.03c0 1.555 1.064 2.851 2.564 3.14q.102.019.206.018l7.897.028c1.446-.152 2.666-1.52 2.666-3.186 0-1.542-1.044-2.828-2.345-3.132a.07.07 0 0 1-.055-.068C12.266 4.37 10.356 2.4 8 2.4c-2.357 0-4.267 1.97-4.267 4.267v.048a.06.06 0 0 1-.045.059c-1.39.364-2.355 1.61-2.355 3.093"></path></svg>
                                </button>
                                </div>
                              </div>
                              <audio class="chat-audio" src={api.directUrl(f.raw || f.url || '')} controls preload="metadata"></audio>
                            </div>
                          {/each}
                        </div>
                      {:else}
                        <div class="file-list">
                          {#each (b.files || []) as f}
                            <div class="file-row">
                              <div class="file-info">
                                <span class="file-ext" title={fileMarkHint(m, f)}>{fileMark(m, f)}</span>
                                <div class="file-main">
                                  <div class="file-title">{f.filename || 'Файл'}</div>
                                  <div class="file-sub">{fileSub(f, subHold(m))}</div>
                                </div>
                              </div>
                              <div class="file-acts">
                                <button class="icon-btn" title="Открыть" onclick={() => openPreview('file', [f], 0, { queryId: m.queryId })}>
                                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M1.4 8s2.5-4.2 6.6-4.2S14.6 8 14.6 8s-2.5 4.2-6.6 4.2S1.4 8 1.4 8Z" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"></path><circle cx="8" cy="8" r="1.8" stroke="#fff" stroke-width="1.2"></circle></svg>
                                </button>
                                <button class="icon-btn" title="Скачать" onclick={() => grab(f, m)}>
                                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                                </button>
                                <button class="icon-btn" title="Поделиться" onclick={() => share(f, { queryId: m.queryId })}>
                                  <svg width="16" height="16" fill="none" viewBox="0 0 16 16"><path stroke="#fff" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.133" d="M6.265 8.46h3.817M8.63 10.086l1.452-1.626L8.63 6.837m-7.297 3.03c0 1.555 1.064 2.851 2.564 3.14q.102.019.206.018l7.897.028c1.446-.152 2.666-1.52 2.666-3.186 0-1.542-1.044-2.828-2.345-3.132a.07.07 0 0 1-.055-.068C12.266 4.37 10.356 2.4 8 2.4c-2.357 0-4.267 1.97-4.267 4.267v.048a.06.06 0 0 1-.045.059c-1.39.364-2.355 1.61-2.355 3.093"></path></svg>
                                </button>
                              </div>
                            </div>
                          {/each}
                        </div>
                      {/if}
                    {/each}
                  </div>
                  {#if vw.service.length}
                    {@const svcShown = svcShow[svcKey(m)] === true}
                    <div class="svc-file">
                      <button class="svc-cap" onclick={() => toggleSvc(m)} title="Служебные выгрузки агента: к этому ответу они не приложены, поэтому показаны отдельным списком ниже. Нажмите, чтобы свернуть или раскрыть.">
                        Служебные выгрузки ({vw.service.length})
                        <span class="svc-more" class:rot={svcShown}>▾</span>
                      </button>
                      {#if svcShown}
                      {#each vw.service as f, si (String(f.doc_id || f.url || f.filename || f.title || '') + '|' + si)}
                        <div class="file-row">
                          <div class="file-info">
                            <span class="file-ext" title={fileMarkHint(m, f)}>{fileMark(m, f)}</span>
                            <div class="file-main">
                              <div class="file-title">{f.filename || f.title || 'Файл'}</div>
                              <div class="file-sub">{fileSub(f, subHold(m))}</div>
                            </div>
                          </div>
                          <div class="file-acts">
                            <button class="icon-btn" title="Открыть" onclick={() => openPreview('file', [f], 0, { queryId: m.queryId })}>
                              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M1.4 8s2.5-4.2 6.6-4.2S14.6 8 14.6 8s-2.5 4.2-6.6 4.2S1.4 8 1.4 8Z" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"></path><circle cx="8" cy="8" r="1.8" stroke="#fff" stroke-width="1.2"></circle></svg>
                            </button>
                            <button class="icon-btn" title="Скачать" onclick={() => grab(f, m)}>
                              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                            </button>
                            <button class="icon-btn" title="Поделиться" onclick={() => share(f, { queryId: m.queryId })}>
                              <svg width="16" height="16" fill="none" viewBox="0 0 16 16"><path stroke="#fff" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.133" d="M6.265 8.46h3.817M8.63 10.086l1.452-1.626L8.63 6.837m-7.297 3.03c0 1.555 1.064 2.851 2.564 3.14q.102.019.206.018l7.897.028c1.446-.152 2.666-1.52 2.666-3.186 0-1.542-1.044-2.828-2.345-3.132a.07.07 0 0 1-.055-.068C12.266 4.37 10.356 2.4 8 2.4c-2.357 0-4.267 1.97-4.267 4.267v.048a.06.06 0 0 1-.045.059c-1.39.364-2.355 1.61-2.355 3.093"></path></svg>
                            </button>
                          </div>
                        </div>
                      {/each}
                      {/if}
                    </div>
                  {/if}
                {/if}
              </div>
              {#if m.created}
                <div class="msg-time" class:live={isLiveMsg(m)}>
                  <span class="mt-at" title={fmtClockFull(m.created)}>Отправлено в {fmtClock(m.created)}</span>
                  {#if m.role === 'ai' && msgSpan(m) !== null}
                    <span class="mt-span" class:live={isLiveMsg(m)}>
                      {#if isLiveMsg(m)}{'идёт '}{:else}{'за '}{/if}{fmtSpan(msgSpan(m))}
                    </span>
                  {/if}
                  {#if m.role === 'ai' && m.steps && m.steps.tok && tokLine(m.steps.tok)}
                    <span class="mt-tok" title={tokTitle(m.steps.tok, answerAtOf(m), cnyRubRate)}>{tokLine(m.steps.tok)}</span>
                  {/if}
                </div>
              {/if}
              <div class="acts">
                {#if m.role === 'ai' && m.text}
                  <button class="link-btn" onclick={() => copyText(m.text)}>Скопировать</button>
                {/if}
                {#if m.role === 'user' && !busy && m.text === lastUserText}
                  <button class="link-btn" onclick={() => send(m.text)}>Спросить снова</button>
                {/if}
                {#if m.role === 'ai' && !busy && m.status === 'failed' && isLastAi(m)}
                  <button class="link-btn" onclick={retryFailed}>Повторить отправку</button>
                {/if}
              </div>
            </div>
          </div>
          {/if}
        {/each}
        {#if vOn && vBot > 0}<div class="virt-pad" style="height:{vBot}px"></div>{/if}

      </div>

      <div class="composer">
        {#if attach.length}
          <div class="attach-chips">
            {#each attach as a (a.doc_id)}
              <span class="att-chip" title={a.title}>
                <span class="att-ext">{shownExtOf(a).toUpperCase().slice(0, 4) || 'ФАЙЛ'}</span>
                <span class="att-name">{a.title}</span>
                <button class="att-x" title="Убрать" aria-label="Убрать" onclick={() => delAtt(a)}>×</button>
              </span>
            {/each}
          </div>
        {/if}
        <div class="composer-row">
          <textarea
            bind:value={input}
            onkeydown={onKey}
            oninput={(e) => { draftTouch(e && e.target ? e.target.value : input); grow(); }}
            placeholder={busy ? 'Дождитесь ответа или нажмите «Остановить» (или Esc)…' : 'Напишите вопрос или задачу…'}
            rows="3"
            use:growAction
          ></textarea>
        </div>
        <div class="composer-foot">
          {#if attNote}
            <span class="mini up-line bad">{attNote.text}
              {#if attNote.kind === 'tar' || attNote.kind === 'gz'}
                <button class="up-act" onclick={attachRepacked} disabled={attNote.busy}>{attNote.busy ? 'Готовлю…' : (attNote.kind === 'gz' ? 'Распаковать и приложить в .zip' : 'Перепаковать в .zip и приложить')}</button>
                <button class="up-act" onclick={dropAttNote} disabled={attNote.busy}>Не прикладывать</button>
              {:else}
                <button class="up-act" onclick={dropAttNote}>Понятно</button>
              {/if}
            </span>
          {/if}
          {#if upBusy}
            <span class="mini up-line">
              {#if upStage === 'hash'}{#if upFiles}Готовим {upFiles.total} {fileWord(upFiles.total)} к отправке — {upPct}% · считаем отпечатки{:else}Готовим «{upName}» к отправке — {upPct}% · считаем отпечатки{/if}
              {:else if upStage === 'finish'}{#if upFiles}Закрепляем {upFiles.total} {fileWord(upFiles.total)} в облаке…{:else}Закрепляем «{upName}» в облаке…{/if}
              {:else}{#if upFiles}Отправляем в облако {upFiles.total} {fileWord(upFiles.total)} — {upPct}% · готово {upFiles.done} из {upFiles.total}{#if upSpeed} · {spdText(upSpeed)}{/if}{:else}Отправляем в облако «{upName}» — {upPct}%{#if upParts}{' · '}частей {upParts.done} из {upParts.total} готово{#if upParts.busy}, ещё {upParts.busy} идут{/if}{/if}{#if upSpeed} · {spdText(upSpeed)}{/if}{/if}{/if}
              {#if upPaused} · пауза{/if}
            </span>
            {#if upJob && upStage !== 'finish'}
              {#if upPaused}
                <button class="up-act" onclick={upResume} title="Дошлём только недостающие части">Продолжить</button>
              {:else}
                <button class="up-act" onclick={upPause} title="Передачу можно продолжить с того же места">Пауза</button>
              {/if}
              <button class="up-act" onclick={upCancel} title="Прервать передачу файла">Отменить</button>
            {/if}
            {#if upStage === 'upload'}<span class="mini">файл уходит в облако — в папку Upload</span>{/if}
          {:else if pendUp}
            <span class="mini up-line">Перезагрузка страницы оборвала передачу «{pendUp.name}».{#if upErr} {upErr}{/if}
              <button class="up-act" onclick={resumePending} title="Дошлём только недостающие части">Продолжить</button>
              <button class="up-act" onclick={dropPending} title="Забыть эту передачу">Не продолжать</button>
            </span>
          {:else if upErr}
            <span class="mini up-line bad">{upErr}</span>
          {:else if sayLine}
            <span class="mini up-line">{#if sayBusy}<span class="spin"></span>{/if}{sayLine}</span>
            {#if upVerify}<a class="up-link" href="#/files" target="_blank" rel="noopener">Открыть облако и загрузить там</a>{/if}
          {:else}
            <span class="mini kbd-hint">Enter — отправить · Shift+Enter — новая строка · Esc — остановить</span>
          {/if}
          <span class="att-wrap">
            <button
              class="attach-btn"
              class:on={attOpen}
              title="Приложить файл"
              aria-label="Приложить файл"
              onclick={() => (attOpen = !attOpen)}
              disabled={busy || upBusy}
            >
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="M12.2 5.4 6.6 11a1.8 1.8 0 0 0 2.5 2.5l5.6-5.6a3.4 3.4 0 0 0-4.8-4.8L4 9a5 5 0 0 0 7 7l4.4-4.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"></path></svg>
            </button>
            {#if attOpen}
              <div class="att-menu" role="menu" aria-label="Приложить файл">
                <button class="att-item" role="menuitem" onclick={() => { closeMenus(); openPick(); }}>
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.4 8.2a3.6 3.6 0 0 1 3.6-3.6h4.2a3.2 3.2 0 0 1 0 6.4H6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"></path><path d="M4.6 5.9h5.2a2.4 2.4 0 0 1 0 4.8H5.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"></path></svg>
                  <span>Файл из облака</span>
                </button>
                <button class="att-item" role="menuitem" onclick={() => { closeMenus(); pickLocal(); }}>
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"></path></svg>
                  <span>Файл с компьютера</span>
                </button>
                <div class="att-note">Файл сразу сохраняется в облако (папка Upload) — оттуда его берёт агент.</div>
              </div>
            {/if}
          </span>
          <button
            class="send-btn"
            class:stop={busy}
            title={busy ? 'Остановить' : 'Отправить'}
            aria-label={busy ? 'Остановить' : 'Отправить'}
            onclick={() => (busy ? stop() : send())}
            disabled={(!busy && !input.trim()) || upBusy}
          >
            {#if busy}
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"></rect></svg>
            {:else}
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="M2.5 9 15.2 3.4 9.6 16.1l-1.3-5.4-5.8-1.7Z" fill="currentColor"></path></svg>
            {/if}
          </button>
        </div>
      </div>
    {/if}
  </div>

  {#if pickOpen}
    <div class="pick-mask" role="presentation" onclick={() => (pickOpen = false)}>
      <div class="pick" role="dialog" aria-label="Выбор файла из облака" onclick={stopPropagation(() => {})}>
        <div class="pick-head">
          <span class="pick-title">Файлы в облаке</span>
          <button class="icon-btn" title="Закрыть" aria-label="Закрыть" onclick={() => (pickOpen = false)}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="#fff" stroke-width="1.3" stroke-linecap="round"></path></svg>
          </button>
        </div>
        <div class="pick-dir" title={pickDir}>
          {#if pickDir !== '/'}
            <button class="pick-up" title="На уровень выше" onclick={() => loadPick(pickUpDir())}>↑</button>
          {/if}
          <span class="pick-path">{pickDir}</span>
        </div>
        <div class="pick-list">
          {#if pickBusy}<div class="pick-note"><Busy text="Открываем…" /></div>
          {:else if pickErr}<div class="pick-note bad">{pickErr}</div>
          {:else if !pickItems.length}<div class="pick-note">Здесь пусто</div>
          {:else}
            {#each pickItems as it (it.fs_id)}
              <button class="pick-row" class:on={!it.isdir && pickSel.indexOf(String(it.fs_id)) >= 0} onclick={() => pickTap(it)}>
                {#if it.isdir}
                  <span class="pick-ext dir">ПАПКА</span>
                {:else}
                  <span class="pick-ext">{extOf({ filename: it.server_filename }).toUpperCase().slice(0, 4) || 'ФАЙЛ'}</span>
                {/if}
                <span class="pick-name" title={it.server_filename}>{it.server_filename}</span>
                <span class="pick-size">{it.isdir ? 'открыть' : sizeText(it.size)}</span>
              </button>
            {/each}
          {/if}
        </div>
        <div class="pick-foot">
          <span class="mini">Выбрано: {pickSel.length}</span>
          <button class="chip" onclick={pickConfirm} disabled={!pickSel.length}>Приложить</button>
        </div>
      </div>
    </div>
  {/if}

  {#if pv}
    {#key pv.cur || pv.items[pv.index]}
    <PvPanel open={pvOpen} label="Просмотр вложения" name={pvName()} title={pvName()}>
  {#snippet head()}
        {#if pvMode === 'docx'}
          {#if pvPageCount}<span class="pv-pages">{pvPageCount} {pvPageCount === 1 ? 'страница' : 'стр.'}</span>{/if}
        {:else if pvCur() && pvCur().pages}<span class="pv-pages">{pvCur().pages} {pvCur().pages === 1 ? 'страница' : 'стр.'}</span>{/if}
        {#if pv.items.length > 1}<span class="pv-count">{pv.index + 1} / {pv.items.length}</span>{/if}
        {#if pvMode === 'code' && pvLang()}<span class="pv-pages" title="Язык файла">{pvLang()}</span>{/if}
        {#if pvFileSize()}<span class="pv-pages">{sizeText(pvFileSize())}</span>{/if}
        <ArcChip name={pvName()} hasArchive={!!pvArc} hasEntries={pvEntries.length > 0}
                 local={pvArcLocal} busy={pvArcBusy} got={pvArcGot} pct={pvArcPct}
                 on={grabArchive} />
        
  {#if pvAddrLabel()}<span class="pv-pages pv-addrss" title="Откуда взят адрес файла (показывается для разработки)">адрес: {pvAddrLabel()}</span>{/if}
        {/snippet}
  {#snippet tools()}
          {#if pvCanRun}
            <button class="chip small" title="Выполнить код этого файла прямо в панели: перед запуском его можно править, а вывод появится рядом"
                    onclick={() => (pvRun = !pvRun)}>{pvRun ? 'Показать код' : 'Выполнить код'}</button>
          {/if}
          {#if pvHtml && pvMode === 'md'}
            <button class="chip small" title="Показать документ с разметкой или его исходный текст"
                    onclick={() => (pvFull = !pvFull)}>{pvFull ? 'С разметкой' : 'Исходник'}</button>
          {/if}
          {#if pvHtml && pvMode === 'html'}
            <button class="chip small" title="Показать страницу или её исходный код"
                    onclick={() => (pvFull = !pvFull)}>{pvFull ? 'Страница' : 'Исходник'}</button>
          {/if}
          {#if pvMode === 'code' && pvHtml}
            <button class="chip small" title="Показать код с подсветкой или как обычный текст"
                    onclick={() => (pvPlain = !pvPlain)}>{pvPlain ? 'С подсветкой' : 'Без подсветки'}</button>
          {/if}
          {#if pvBytes && pvMode === 'docx'}
            <button class="chip small" title="Показать документ разметкой или страницами — как он свёрстан в файле"
                    onclick={switchDocxView}>{pvPageOn ? 'Упрощённый вид' : 'Как в Word'}</button>
          {/if}
          {#if pvBytes && pvMode === 'docx' && pvRev}
            <button class="chip small" title="Показать документ с правками рецензента или уже без них"
                    onclick={toggleRev}>{pvRevOn ? 'Без правок' : 'С правками'}</button>
          {/if}
          {#if pv && pv.kind === 'image' && pv.link}
            <button class="chip small" title="Заполнение по ширине: снимок занимает всю ширину панели и прокручивается по высоте"
                    onclick={() => (pvFit = !pvFit)}>{pvFit ? 'Уместить' : 'По ширине'}</button>
          {/if}
          <button class="chip small hist-open" class:on={histOn} title="Недавние файлы: то, что уже смотрели, с миниатюрами — можно вернуться к любому"
                  onclick={histToggle}>История</button>
          <button class="icon-btn" title="Скачать" onclick={pvDownload}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
          </button>
          <button class="icon-btn" title="Поделиться" onclick={pvShare}>
            <svg width="16" height="16" fill="none" viewBox="0 0 16 16"><path stroke="#fff" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.133" d="M6.265 8.46h3.817M8.63 10.086l1.452-1.626L8.63 6.837m-7.297 3.03c0 1.555 1.064 2.851 2.564 3.14q.102.019.206.018l7.897.028c1.446-.152 2.666-1.52 2.666-3.186 0-1.542-1.044-2.828-2.345-3.132a.07.07 0 0 1-.055-.068C12.266 4.37 10.356 2.4 8 2.4c-2.357 0-4.267 1.97-4.267 4.267v.048a.06.06 0 0 1-.045.059c-1.39.364-2.355 1.61-2.355 3.093"></path></svg>
          </button>
          <button class="icon-btn" title="Закрыть" onclick={closePreview}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="#fff" stroke-width="1.3" stroke-linecap="round"></path></svg>
          </button>
  {/snippet}
      <div class="pv-body" class:jr-fill={pvRun && pvCanRun} class:center={centerBody({ busy: pv.busy, note: pvNote, single: pv.kind !== 'file', list: pvEntries.length }) && !pvFillNow && pv.kind !== 'pdf'} class:fill={pvFillNow} bind:this={pvBody}
           onscroll={pvScroll} onwheel={pvTouched} ontouchstart={pvTouched} onpointerdown={pvTouched}>
        {#if pv.kind === 'file'}
          {#if pv.busy}
            <div class="pv-note"><span class="pv-spin"></span>{pvNote || 'Открываем…'}</div>
          {:else if pvRun && pvCanRun}
            <JsRun code={pvText} name={pvRunName} />
          {:else if pvEntries.length}
            {#if pvDepth}
              <div class="zip-up">
                <button class="chip small" onclick={pvBack} title="Вернуться к прежней упаковке">← назад</button>
                <span class="mini zip-up-name" title={pvPath}>{pvPath}</span>
              </div>
            {/if}
            {#if pvArcGot && !pvArcLocal}
              <div class="arc-dl">
                <div class="arc-dl-line">
                  <span>Скачиваем архив в браузер: {pvArcPct ? pvArcPct + '%' : 'начали'}</span>
                  <span>{sizeText(pvArcGot)}{pvArcTotal ? ' из ' + sizeText(pvArcTotal) : ''}</span>
                </div>
                <div class="arc-dl-bar"><span style="width:{pvArcPct > 1 ? pvArcPct : 2}%"></span></div>
                {#if pvArcSpeed}
                  <div class="mini" style="margin:6px 2px 0">Скорость: {pvArcSpeed}/с{#if pvArcLeft} · осталось примерно {pvArcLeft}{/if}</div>
                {/if}
              </div>
            {/if}
            <ZipList entries={pvEntries} unpacked={pvUnpack} partial={pvPart} active={pvTab}
                     onOpen={openEntry} onDownload={entryDownload} />
            {#if pvPart && pvNote}
              <div class="mini" style="margin:10px 10px 0"><Busy text={pvNote} /></div>
              <div style="margin:8px 10px 0">
                <ArcChip name={pvName()} hasArchive={!!pvArc} hasEntries={pvEntries.length > 0}
                         local={pvArcLocal} busy={pvArcBusy} got={pvArcGot} pct={pvArcPct}
                         on={grabArchive} />
              </div>
            {/if}
            {#if pvMode === 'docx' && pvBytes}
              {#if pvPageOn}
                <div class="docx-page" bind:this={pvPageEl}></div>
              {:else if pvHtml}
                <div class="doc-view" class:docx class:norev={!pvRevOn} bind:this={pvDocEl} onclick={docLink}>{@html pvHtml}</div>
              {/if}
            {:else if pvText || pvHtml}
              {#if pvMode === 'code' && pvPlain && pvText}
                <pre class="code-view">{pvText}</pre>
              {:else if pvMode === 'html' && !pvFull}
                <iframe class="doc-frame" sandbox="allow-scripts" srcdoc={pvHtml} title={pvName()}></iframe>
              {:else if pvHtml && !pvFull}
                <div class="doc-view" bind:this={pvDocEl} onclick={docLink}>{@html pvHtml}</div>
              {:else}
                {#if pvSnap}<div class="mini" style="margin:8px 10px">{pvNote}</div>{/if}
                <pre class="code-view">{pvText}</pre>
              {/if}
            {/if}
            {#if !pvText && !pvHtml && pvNote && !pvPart}
              <div class="mini" style="margin:12px 10px"><Busy text={pvNote} /></div>
            {/if}
          {:else if pvMode === 'docx' && pvBytes}
            {#if pvPageOn}
              <div class="docx-page" bind:this={pvPageEl}></div>
            {:else}
              <div class="doc-view" class:docx={pvMode === 'docx'} class:norev={!pvRevOn} bind:this={pvDocEl} onclick={docLink}>{@html pvHtml}</div>
              {#if pvNote}<div class="mini" style="margin:8px 10px"><Busy text={pvNote} /></div>{/if}
              {#if pvPageReady && pvPageCount}
                <div class="mini" style="margin:0 10px 10px">Страницы готовы: открыть их можно кнопкой «Как в Word» вверху.</div>
              {/if}
            {/if}
          {:else if pvHtml || pvText}
            {#if pvMode === 'code' && pvPlain && pvText}
              <pre class="code-view">{pvText}</pre>
            {:else if pvMode === 'html' && !pvFull}
              <iframe class="doc-frame" sandbox="allow-scripts" srcdoc={pvHtml} title={pvName()}></iframe>
              <div class="mini" style="margin:8px 10px 10px">Страница показана как есть. Она открыта в отдельной изолированной рамке: до самой программы и ваших данных ей не добраться.</div>
            {:else if pvHtml && !pvFull}
              <div class="doc-view" class:docx={pvMode === 'docx'} class:norev={!pvRevOn} bind:this={pvDocEl} onclick={docLink}>{@html pvHtml}</div>
            {:else}
              {#if pvSnap}<div class="mini" style="margin:8px 10px">{pvNote}</div>{/if}
              <pre class="code-view">{pvText || pvHtml}</pre>
            {/if}
            {#if pvNote && !pvSnap}<div class="mini" style="margin:8px 10px"><Busy text={pvNote} /></div>{/if}
            {#if pvMore}
              <div class="mini" style="margin:8px 10px 4px">
                Прогружено {sizeText(pvMore)}{#if pvSize} из {sizeText(pvSize)}{/if}{#if pv.moreBusy} · догружаем…{:else} · дальше подгрузится само при прокрутке вниз{/if}
              </div>
              <button class="chip" style="margin:6px 8px 10px" onclick={loadMoreText} disabled={pv.moreBusy}>
                {pv.moreBusy ? 'Догружаем…' : 'Показать продолжение'}
              </button>
            {:else if pvSize}
              <div class="mini" style="margin:8px 10px 10px">Показан весь файл: {sizeText(pvSize)}{#if pvPageNote}{' · '}{pvPageNote}{/if}{' · '}конец файла</div>
            {/if}
          {:else if pvDl}
            <div class="pv-note"><Busy text={pvNote} /></div>
            {#if pvDl.busy}
              <div class="mini" style="margin:10px"><Busy text="Скачиваем архив…" /> {api.bytesText(pvDl.got)}{pvDl.total ? ' из ' + api.bytesText(pvDl.total) : ''}</div>
              <div style="margin:0 10px 12px;height:8px;border-radius:4px;background:rgba(255,255,255,.12);overflow:hidden">
                <div style="height:100%;background:#4c9aff;transition:width .3s;width:{pvDl.total ? Math.min(100, Math.round(pvDl.got / pvDl.total * 100)) : 0}%"></div>
              </div>
            {:else}
              <button class="chip" style="margin:8px 10px" onclick={pvUnpackGo}>Скачать архив в браузер</button>
              {#if pvDl.err}<div class="mini" style="margin:0 10px 12px">{pvDl.err}</div>{/if}
            {/if}
          {:else if pvNote}
            <div class="pv-note"><Busy text={pvNote} /></div>
          {/if}
        {:else if pv.busy}
          <div class="pv-note"><Busy text="Открываем…" /></div>
        {:else if !pv.link}
          <div class="pv-note">{pvNote || 'Служба не дала предпросмотр для этого файла. Скачать его можно кнопкой вверху.'}</div>
        {:else if pv.kind === 'pdf'}
          {#if pvPdfFail}
            <!-- Разбор не поддался: показываем прежней рамкой браузера, но
                 без полосы инструментов и правки. -->
            <iframe class="pv-doc" src={pv.link + '#toolbar=0&navpanes=0&view=FitH'} title={pvName()}></iframe>
          {:else}
            <PdfPages src={pv.link} alt={pvAlt} onfirst={pvPdfFirst} onfail={() => (pvPdfFail = true)} />
          {/if}
        {:else if pv.kind === 'video'}
          <video class="pv-media" src={pv.link} controls autoplay playsinline></video>
        {:else if pv.kind === 'audio'}
          <audio class="pv-audio" src={pv.link} controls autoplay></audio>
        {:else}
          <img class="pv-media" class:pv-fill={pvFillNow} src={pvPageSrc()} alt={pvName()} bind:this={histImg} onload={histPicLoaded} onerror={pvMediaError}
               onclick={() => (pvNav = !pvNav)} title="Щелчок по снимку убирает и возвращает стрелки" />
        {/if}
      </div>
      {#if pvIsWordDoc() && pvMode === 'docx' && pvPageOn && pvPageReady && pvPageCount > 1}
        <div class="pv-thumbs">
          {#each docxThumbs() as ti}
            <button class="pv-thumb page" class:on={ti === pvPage} title={'Страница ' + (ti + 1)} onclick={() => gotoDocxPage(ti)}>
              <span class="pv-thumb-mini" data-pg={ti}></span>
              <span class="pv-pg-num">{ti + 1}</span>
            </button>
          {/each}
        </div>
      {/if}
      {#if pv.items.length > 1}
        <button class="pv-nav left" class:off={!pvNav} onclick={() => pvStep(-1)} title="Предыдущий (←)">‹</button>
        <button class="pv-nav right" class:off={!pvNav} onclick={() => pvStep(1)} title="Следующий (→)">›</button>
      {/if}
      {#if histOn}
        <div class="hist-over">
          <PvHistory current={pv && pv.cur ? histKey(pvCur(), pvName()) : ''} morph={histMorph}
                     on:pick={histPick} on:close={histToggle} />
        </div>
      {/if}
    </PvPanel>
    {/key}
  {/if}

  {#if histSide}
    <PvPanel open={true} label="История просмотра" name={'История просмотра'} title={'История просмотра'}>
  {#snippet head()}
        
  {/snippet}
  {#snippet tools()}
          <button class="icon-btn" title="Закрыть" onclick={closeHistSide} aria-label="Закрыть историю">
            <svg width="16" height="16" fill="none" viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="#fff" stroke-width="1.3" stroke-linecap="round"></path></svg>
          </button>
  {/snippet}
      <div class="pv-body hist-body">
        <PvHistory compact head={false} on:pick={histPickSide} on:close={closeHistSide} />
      </div>
    </PvPanel>
  {/if}

  {#if svOpen}
    <div class="step-view" role="presentation" onclick={() => (svOpen = false)}>
      <div class="sv-box" role="dialog" aria-modal="true" aria-label={svTitle} onclick={stopPropagation(bubble_1('click'))}>
        <div class="sv-bar">
          <span class="sv-title" title={svTitle}>{svTitle}</span>
          <button class="icon-btn" title="Закрыть" onclick={() => (svOpen = false)}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="#fff" stroke-width="1.3" stroke-linecap="round"></path></svg>
          </button>
        </div>
        <pre class="sv-code">{svText}</pre>
      </div>
    </div>
  {/if}
</div>
