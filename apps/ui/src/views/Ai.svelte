<script>
  import { onMount, onDestroy, tick } from 'svelte';
  import * as api from '../lib/api.js';
  import { niceText, plainText, niceUserText } from '../lib/aiText.js';
  import { extOf, sizeText, toTypeOf, kindOf, dedupeGroups } from '../lib/aiAttach.js';
  import { chatNav, msgNav, loadDialogs, saveDialogs, titleFrom, when, loadHist, saveHist, loadAnswer, saveAnswer, loadLast, saveLast, migrateOld, clearHist, loadPending, savePending, clearPending } from '../lib/store.js';
  import { armSound, playDing } from '../lib/ding.js';
  import { stepsEmpty, ingestSteps, ingestStepsPayloads, stepTick, stepTitle, stepAlt, slimSteps, ruPhrase, noteChunk, ensureItemD } from '../lib/aiSteps.js';

  export let demo = false;
  /* Номер открытой беседы в адресе страницы: по нему после перезагрузки
     возвращаемся в ту же беседу, а не к общему списку. */
  export let chat = '';

  /* Сколько сообщений показываем сразу при входе в беседу. Старые
     подгружаются порциями при прокрутке вверх. */
  const HIST_SIZE = 10;
  /* Сколько всего сообщений держим в слепке беседы на своём устройстве. */
  const MAX_SNAP = 60;

  const GREET = 'Здравствуйте! Я ваш помощник. Напишите вопрос или задачу — отвечу по делу.\n\nЕсли нужен план, список идей или разбор текста, просто скажите, что нужно.';
  const SUGGEST = [
    'Разбери мой текст по пунктам',
    'Придумай план на неделю',
    'Объясни простыми словами',
    'Помоги написать письмо',
    'Предложи идеи для проекта'
  ];

  let dialogs = [];
  let currentId = '';
  let messages = [];
  let input = '';
  let busy = false;
  let gate = '';
  let loadingHistory = false;
  let histPage = 1;
  let histHasMore = false;
  let histBusy = false;
  let histCreate = 0;
  let histPrefetch = null;
  let histFill = Promise.resolve();
  let answersLeft = 0;   // сколько ответов сейчас читаем — остальное подождёт
  let logEl;
  /* Файлы, приложенные к следующему вопросу (выбираются из вашего облака), и
     окно выбора с содержимым ваших папок. */
  let attach = [];
  let pickOpen = false;
  let pickDir = '/';
  let pickItems = [];
  let pickSel = [];
  let pickBusy = false;
  let pickErr = '';
  /* Приложить можно и файл со своего устройства: выбор, загрузка и
     подсказка, когда файл просто перетащили в окно беседы. */
  let attOpen = false;
  let fileEl = null;
  let upBusy = false;
  let upName = '';
  let upPct = 0;
  let upErr = '';
  /* Короткая строка-подсказка внизу беседы: что происходит сейчас. */
  let sayLine = '';
  let sayBusy = false;
  let sayTimer = 0;
  /* busy = true — показываем крутящийся значок, чтобы было видно: идёт подготовка файла. */
  function say(msg, busy) {
    sayLine = String(msg || '');
    sayBusy = !!busy;
    if (sayTimer) clearTimeout(sayTimer);
    sayTimer = setTimeout(() => { sayLine = ''; sayBusy = false; }, 9000);
  }
  let upVerify = false;
  let dragging = false;
  let dragDepth = 0;
  let demoTimer = null;
  let pendingChat = '';
  let hashLock = false;
  let lastChat = null;

  /* Адрес сменился извне (переход, перезагрузка) — открываем нужную беседу. */
  $: if (!demo && chat !== lastChat) {
    lastChat = chat;
    const want = String(chat || '');
    if (want && want !== chatId) {
      const d = byChat(want);
      if (d) openDialog(d.id);
      else { pendingChat = want; tryOpenPending(); }
    }
  }

  let stream = null;
  let chatId = '';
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
  /* Номера ответа, по которым привязка к потоку уже не удалась: второй раз
     к тому же ответу не ломимся — доводим присмотром за беседой. */
  let failedResume = '';
  /* Сколько раз к одному и тому же ответу мы уже привязывались заново, когда
     текст перестал расти: служба может откликнуться не с первого раза. */
  let reattach = { key: '', n: 0 };
  /* Сколько раз мы сами отправляли один и тот же вопрос заново, когда служба
     его не приняла: отправляем, но не бесконечно. */
  let autoSend = { key: '', n: 0 };
  /* Можно ли сейчас переотправлять вопрос при молчании службы. Показываем
     правду только для того вопроса, который мы сами только что отправили в
     этой самой сессии: после перезагрузки страницы вопрос заново не шлём,
     иначе в беседе появляется дубликат вопроса и второй ответ. */
  let autoOk = false;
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
  let resumeQuiet = 0;
  /* Присмотр за ответом, который остался недописанным после перезагрузки. */
  let finishTimer = 0;
  /* Пока оборванный перезагрузкой ответ не выложен, показываем его как живой:
     «печатает ответ…», «Обдумываю…» с идущими секундами и «Остановить». */
  let recovering = false;
  let recoverMid = '';
  let recoverAt = 0;
  let recoverTick = 0;
  /* Ответ ведёт живой поток: его конец и есть признак готовности. */
  let resumeDrove = false;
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

  const aiMsg = (text, status) => ({ id: uid(), role: 'ai', text: text || '', status: status || 'done' });
  const userMsg = (text, atts) => ({ id: uid(), role: 'user', text: text, status: 'done', attachments: (atts && atts.length) ? atts : [] });

  onMount(() => {
    /* Раз в четверть минуты тихо уточняем у службы, что с беседами из
       списка: где ответ идёт, где он готов, где вопроса служба не приняла. */
    liveTimer = setInterval(pollLive, 15000);
    /* Звук включается первым же вашим действием на странице — так требуют
       браузеры, — а звучит потом всегда и сам не замолкает. */
    window.addEventListener('pointerdown', armSound, true);
    window.addEventListener('keydown', armSound, true);
    if (demo) {
      dialogs = [{ id: 'demo', chatId: 'demo-chat', title: 'Пример беседы', at: Date.now(), msgs: [{ role: 'ai', text: GREET, status: 'done' }] }];
      openDialog('demo');
      return;
    }
    /* Записи прежних сборок приводим к нынешнему виду — один раз при входе. */
    migrateOld();
    const saved = loadDialogs();
    dialogs = saved.map((d) => Object.assign({}, d, { remote: !!d.remote }));
    /* Если в адресе есть беседа — откроем именно её, когда список
       подгрузится. Иначе — ту, в которой были в прошлый раз. */
    if (chat) pendingChat = String(chat);
    const back = pendingChat ? null : pickStart();
    if (back) openDialog(back.id);
    else if (!pendingChat) startChat();
    refreshHistory();
    if (pendingChat) tryOpenPending();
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

  function tryOpenPending() {
    if (!pendingChat) return;
    const d = byChat(pendingChat);
    if (d) { pendingChat = ''; openDialog(d.id); }
  }

  /* Держим адрес страницы в соответствии с открытой беседой. */
  function setHash(cid) {
    const want = cid ? '#/ai/' + encodeURIComponent(cid) : '#/ai';
    if (location.hash !== want) {
      hashLock = true;
      location.hash = want;
    }
  }

  function pickStart() {
    const last = loadLast();
    if (last && last.id) {
      const d = dialogs.filter((x) => x.id === last.id)[0];
      if (d) return d;
    }
    const used = dialogs.filter((d) => d.msgs && d.msgs.length).sort((a, b) => (b.at || 0) - (a.at || 0));
    return used.length ? used[0] : null;
  }

  onDestroy(() => {
    closeStream();
    window.removeEventListener('pointerdown', armSound, true);
    window.removeEventListener('keydown', armSound, true);
    if (liveTimer) { clearInterval(liveTimer); liveTimer = 0; }
    clearTimeout(recheckTimer);
    clearTimeout(ansTimer);
    if (finishTimer) { clearTimeout(finishTimer); finishTimer = 0; }
    endRecover();
    disarmRestoreGuard();
    ansTimer = 0;
    recheckTimer = 0;
    if (demoTimer) clearInterval(demoTimer);
  });

  /* ---------- список бесед ---------- */
  function persist() {
    if (demo) return;
    saveDialogs(dialogs.filter((d) => !d.remote).map((d) => Object.assign({}, d, { remote: false })));
  }

  /* Полный слепок сообщения: текст, вложения, готовые файлы ответа и
     ссылка на сохранённый ответ. Только из такого слепка собирается
     весь набор файлов при возврате в беседу. */
  function copyMsg(m) {
    return {
      role: m.role,
      text: m.text,
      status: m.status === 'loading' ? 'stopped' : m.status,
      asset: m.asset || '',
      messageId: m.messageId || '',
      queryId: m.queryId || '',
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
  function storeMsgs(d, list) {
    if (!d) return;
    const shown = (list || []).map(copyMsg);
    const old = d.msgs || [];
    /* Слепок не должен терять прежде полученное: даже когда на экране
       только свежие сообщения, старое остаётся в нём под ними. */
    if (old.length && shown.length < old.length) {
      const ids = {};
      shown.forEach((m) => { if (m.messageId) ids[m.messageId] = 1; });
      const seen = {};
      shown.forEach((m) => { seen[(m.messageId || '') + '|' + m.role + '|' + String(m.text || '').slice(0, 60)] = 1; });
      /* Прежние записи о том же сообщении не держим: иначе рядом с готовым
         ответом в памяти оставалась его устаревшая пустая версия. */
      const extra = old.filter((m) => !seen[(m.messageId || '') + '|' + m.role + '|' + String(m.text || '').slice(0, 60)]
        && !(m.messageId && ids[m.messageId]));
      d.msgs = extra.concat(shown).slice(-MAX_SNAP);
    } else {
      d.msgs = shown.slice(-MAX_SNAP);
    }
    /* Слепок этой сессии показываем сразу, без похода в сеть. */
    d.dirty = true;
    d.msgsSrc = d.msgs.some((m) => m.messageId) ? 'server' : 'local';
  }

  function syncCurrent() {
    const d = dialogs.filter((x) => x.id === currentId)[0];
    if (!d) return;
    /* Храним полный слепок для любой беседы: тогда при возврате в неё
       показывается всё, что было, вместе с файлами. */
    storeMsgs(d, messages);
    if (d.title === 'Новый диалог') {
      const u = messages.filter((m) => m.role === 'user')[0];
      if (u) d.title = titleFrom(u.text);
    }
    dialogs = dialogs.slice();
    persist();
  }

  /* прошлые беседы из аккаунта подмешиваем к списку */
  async function refreshHistory() {
    if (demo || loadingHistory) return;
    loadingHistory = true;
    try {
      const records = await api.recordList();
      gate = '';
      records.forEach((r) => {
        const same = dialogs.filter((d) => d.chatId && d.chatId === r.chatId)[0];
        if (same) {
          if (!same.msgs || !same.msgs.length) same.title = r.title || same.title;
          same.at = same.at || r.at;
          return;
        }
        dialogs = dialogs.concat([{
          id: 's' + r.chatId, chatId: r.chatId, title: r.title, at: r.at, remote: true, loaded: false, msgs: []
        }]);
      });
      dialogs = dialogs.slice();
    } catch (e) {
      if (!demo) gate = (e && e.message) ? e.message : 'Не получилось загрузить прошлые беседы';
    } finally {
      loadingHistory = false;
      /* Список пришёл — теперь можно открыть беседу из адреса. */
      tryOpenPending();
    }
  }

  function startChat() {
    if (demo) return;
    histPrefetch = null;
    histFill = Promise.resolve();
    stickBottom = true;
    myTotal = 0;
    counting = false;
    countDone = false;
    const d = { id: 'd' + Date.now() + '-' + (++n), chatId: '', title: 'Новый диалог', at: Date.now(), remote: false, msgs: [] };
    dialogs = [d].concat(dialogs);
    currentId = d.id;
    curDlg = d;
    chatId = '';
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
    closeStream();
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
    /* Незаконченный ответ из отдельной памяти: у бесед из списка аккаунта
       своего слепка нет, поэтому без этой подстановки на первом обновлении
       страницы показывалось бы прежнее содержимое вместо начатого ответа. */
    const pend = d.chatId ? loadPending(d.chatId) : null;
    if (pend && (!d.inflight || (pend.at || 0) > (d.inflight.at || 0))) d.inflight = pend;
    myTotal = d.myTotal || 0;
    if (d.myTotal) countDone = true;
    currentId = id;
    curDlg = d;
    counting = false;
    chatId = d.chatId || '';
    saveLast(id);
    setHash(chatId);

    /* Что уже знаем об этой беседе: свой слепок этой сессии или память
       браузера. Показываем сразу только самые свежие сообщения — старые
       подтянутся при прокрутке вверх. Ничего не стираем и не читаем
       заново: иначе весь чат перезагружается на глазах. */
    const known = (!(d.msgs && d.msgs.length) && d.remote && d.chatId) ? loadHist(d.chatId) : null;
    const snap = (d.msgs && d.msgs.length) ? d.msgs : ((known && known.list) || null);

    if (snap && snap.length) {
      histCreate = (known && known.createTime) || d.histCreate || Date.now();
      histPage = d.histPage || 1;
      histHasMore = (typeof d.histHasMore === 'boolean') ? d.histHasMore : snap.length >= HIST_SIZE;
      d.loaded = true;
      messages = toUi(snap.length > HIST_SIZE ? snap.slice(-HIST_SIZE) : snap);
      dialogs = dialogs.slice();
      scrollDown();
      /* Оборванный перезагрузкой ответ показываем живым сразу — иначе на его
         месте на пару секунд мелькали бы точки и кнопка отправки. */
      maybeRestore(d);
      liveTakeOver(d);
      /* Ответы добираем из памяти браузера — без похода в сеть. */
      histFill = fillAnswers(messages).then(() => {
        if (currentId !== d.id) return;
        storeMsgs(d, messages);
        rememberHist(d);
        /* Место чтения не трогаем: к низу тянемся только если читатель и так внизу. */
        if (nearBottom()) scrollDown();
        /* Ответ мог остаться недописанным: возвращаемся к нему и
           продолжаем показывать с того же места. */
        maybeRestore(d);
        liveTakeOver(d);
      }).catch(() => {});
      /* И только потом тихо сверяемся с беседой в аккаунте: если там
         появилось новое, оно допишется к уже показанному. */
      if (d.chatId) histFill.then(() => {
        if (currentId !== d.id || busy) return;
        refreshNewest(d).then(() => { if (!busy) watchTail(d, true); });
      });
      return;
    }

    /* Совсем ничего не знаем: если беседа есть в аккаунте — читаем её
       оттуда один раз, иначе начинаем новую. */
    if (d.chatId) {
      messages = [];
      dialogs = dialogs.slice();
      /* Начатый ответ поднимаем из своей памяти сразу: без этого первое
         обновление страницы показывало прежнее содержимое, пока служба
         не доложит о новом вопросе. */
      const seeded = showPendingNow(d);
      loadRemote(d, seeded);
      return;
    }
    messages = [aiMsg(GREET)];
    dialogs = dialogs.slice();
    scrollDown();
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
      const isCanceled = !!m.canceled;
      const over = isCanceled || !!m.over || Number(m.answerTime || 0) > 0;
      const gone = isGone(m) || (idx < lastAiIdx && !hasAny);
      if (isCanceled && !hasAny) status = 'stopped';
      else if (hasAny) status = 'done';
      else if (gone) status = 'gone';
      else if (m.asset) status = 'loading';
      else status = 'waiting';
      return {
        id: (old && old.id) || uid(),
        role: m.role || (old && old.role) || 'ai',
        text: text,
        status: status,
        asset: m.asset || (old && old.asset) || '',
        note: status === 'waiting' ? 'Ответ ещё готовится…' : (status === 'stopped' ? 'Ответ отменён' : (status === 'gone' ? 'Ответ не сохранился в беседе' : ((old && old.note) || ''))),
        messageId: m.messageId || (old && old.messageId) || '',
        queryId: m.queryId || (old && old.queryId) || '',
        docModify: !!(m.docModify || (old && old.docModify)),
        meituModify: !!(m.meituModify || (old && old.meituModify)),
        blocks: blocks,
        attachments: attachments,
        steps: m.steps || (old && old.steps) || null,
        thinkOpen: (old && typeof old.thinkOpen === 'boolean') ? old.thinkOpen : undefined,
        enriched: !!(old && old.enriched) || blocks.length > 0,
        /* Служба закрыла обмен (отмена или время окончания) — за таким
           ответом больше не присматриваем и живой вид не включаем. */
        over: over,
        canceled: isCanceled,
        saved: !!(m.asset || (old && old.asset))
      };
    });
    /* На всякий случай: ключи должны быть разными, иначе список теряет пузырь. */
    const seen = new Set();
    out.forEach((x) => {
      if (seen.has(x.id)) x.id = uid();
      seen.add(x.id);
    });
    return out;
  }

  /* Готовим ответ: текст и вложения в том виде, в каком их показывает сам клиент.
     Если файл служба отдаёт из своей копии (а там ещё старая пустота),
     читаем его ещё раз с меткой свежести — иначе так и будет казаться,
     что ответа нет, хотя он уже есть. */
  async function readAnswer(asset, fresh) {
    const kept = fresh ? null : loadAnswer(asset);
    if (kept) return { text: kept.text || '', blocks: kept.blocks || [], steps: kept.steps || null, done: !!kept.done, empty: false };
    /* Файл ответа читаем двумя способами: как есть и с меткой свежести.
       Если служба отдаёт старую пустую версию из своей копии — второй способ
       её обходит; если адрес со меткой не принимается — выручает первый. */
    let out = { text: '', blocks: [], steps: null, done: false, empty: true };
    const ways = fresh ? [true, false] : [false, true];
    for (let i = 0; i < ways.length; i++) {
      try {
        const r = await api.answerParts(asset, ways[i]);
        const blocks = await api.enrichFiles(r.groups);
        const text = r.text || '';
        /* Из событий ответа собираем ленту шагов — она нужна и в переписке. */
        const steps = ingestStepsPayloads(null, r.payloads);
        const good = !!String(text).trim() || !!(blocks && blocks.length);
        out = { text: text, blocks: blocks, steps: stepsEmpty(steps) ? null : steps, done: !!r.done, empty: !good };
        if (good) break;
      } catch (e) { /* другим способом */ }
    }
    /* Если сведения о части файлов не пришли или ответ вышел пустым, сборку
       не запоминаем: иначе она останется насовсем и файлы будут пропадать. */
    if (out.blocks && !out.blocks.incomplete && !out.empty) saveAnswer(asset, { text: out.text, blocks: out.blocks, steps: out.steps, done: out.done });
    return out;
  }

  /* Тексты ответов лежат отдельными файлами на их хранилище — забираем их
     сразу для всей страницы, как это делает сам сайт. */
  /* Все ответы страницы забираем сразу и параллельно: у каждого сообщения
     своя ниточка, ждать друг друга им не нужно. */
  /* Вложения, которые вы прикладывали сами: подтягиваем размер и превью. */
  async function fillAttachments(list) {
    /* Ваши файлы и готовые файлы ответа — в одном месте, для всех сообщений. */
    const withFiles = list.filter((m) => m.attachments && m.attachments.length);
    await Promise.all(withFiles.map(async (m) => {
      try { m.attachments = await api.enrichAttachments(m.attachments); } catch (e) { /* оставляем как есть */ }
    }));
  }

  async function fillAnswers(list) {
    answersLeft++;
    const order = list.filter((m) => m.role === 'ai' && m.asset);
    await Promise.all([
      fillAttachments(list),
      Promise.all(order.map(async (m) => {
      try {
        const r = await readAnswer(m.asset);
        /* Ответ отменён службой (в том числе со стороны другого клиента):
           показываем то, что успело прийти, но дальше его не ждём —
           ни повторов, ни «Обдумываю…» над пустым местом. */
        if (m.canceled) {
          patch(m.id, (x) => {
            if (!r.empty) { x.text = r.text; x.blocks = r.blocks; }
            x.steps = adoptSteps(x.steps, r.steps);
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
          patch(m.id, (x) => {
            if (!String(x.text || '').trim() && !(x.blocks && x.blocks.length)) {
              x.status = 'waiting';
              x.note = 'Ответ ещё готовится…';
            }
            x.enriched = true;
          }, false);
          retryAnswer(m.id, m.asset, 3);
          return;
        }
        patch(m.id, (x) => {
          x.text = r.text;
          x.blocks = r.blocks;
          x.steps = adoptSteps(x.steps, r.steps);
          x.status = 'done';
          x.note = '';
          x.enriched = true;
        }, false);
      } catch (e) {
        patch(m.id, (x) => {
          /* Файл ответа мог ещё не открыться — это не повод показывать
             ошибку: продолжаем за ним присматривать. */
          if (!String(x.text || '').trim() && !(x.blocks && x.blocks.length)) {
            x.status = 'waiting';
            x.note = 'Ответ ещё готовится…';
            return;
          }
          x.status = 'done'; x.note = 'Сохранённый ответ не открылся'; x.enriched = true;
        }, false);
      }
    }))]);
    answersLeft--;
  }

  /* Ответ бывает ещё не дописан в тот момент, когда мы его читаем:
     тогда через несколько секунд читаем тот же файл заново. */
  async function retryAnswer(mid, asset, left) {
    if (!mid || !asset || left <= 0) return;
    await new Promise((res) => setTimeout(res, 4000));
    if (!messages.some((m) => m.id === mid)) return;   /* сообщение уже сменилось */
    try {
      const r = await readAnswer(asset, true);
      if (!r.empty) {
        patch(mid, (x) => { x.text = r.text; x.blocks = r.blocks; x.steps = adoptSteps(x.steps, r.steps); x.status = 'done'; x.note = ''; x.enriched = true; });
        return;
      }
    } catch (e) { /* попробуем ещё раз */ }
    if (left <= 1) return;   /* не сдаёмся: за ответом присматривает и общий сторож */
    retryAnswer(mid, asset, left - 1);
  }

  /* Сколько ждём ответ, который служба ещё не выложила. Всё, что старше,
     считаем не «в пути», а пустым местом — иначе старые сообщения после
     перезагрузки снова выглядят как идущая генерация. */
  const FRESH_MS = 20 * 60 * 1000;
  function isGone(m) {
    if (!m || m.role !== 'ai') return false;
    if (m.canceled || Number(m.answerTime || 0) > 0) return false;
    if (String(m.text || '').trim() || (m.blocks && m.blocks.length) || (m.attachments && m.attachments.length)) return false;
    if (!m.created) return false;
    return (Date.now() - m.created) > FRESH_MS;
  }

  /* Ответы, которые служба ещё не выложила: сам текст лежит отдельным
     файлом и появляется не сразу — иногда заметно позже, чем показывает
     сам сайт. За такими сообщениями присматриваем, пока текст не придёт. */
  function pendingAnswers() {
    return messages.filter((m) => m.role === 'ai' && m.asset
      /* Отменённый ответ так и останется пустым: за ним не присматриваем. */
      && !m.canceled && !isGone(m)
      && !String(m.text || '').trim() && !(m.blocks && m.blocks.length));
  }

  let ansTimer = 0;
  let ansId = '';
  let ansTries = 0;
  let ansBusy = false;

  /* Свежий ответ, который служба ещё не выложила: ни текста, ни файла. За ним
     тоже присматриваем — иначе после перезагрузки он остался бы навсегда
     «Ответ ещё готовится…». Вопрос при этом никуда не отправляем. */
  function freshEmptyTail() {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m || m.role !== 'ai') continue;
      if (String(m.text || '').trim() || (m.blocks && m.blocks.length)) return null;
      return m.canceled ? null : m;
    }
    return null;
  }

  /* Возвращаемся к недополученному ответу снова и снова — пока он не
     появится. Никаких «пары попыток»: ответ может выкладываться и через
     минуту, и через пять, поэтому ждём столько, сколько нужно. */
  function watchAnswers(d, force) {
    if (!d || !d.chatId || demo) return;
    if (force) { clearTimeout(ansTimer); ansTimer = 0; ansId = ''; ansTries = 0; }
    if (ansTimer || ansBusy) return;
    const token = d.id;
    if (ansId !== token) { ansId = token; ansTries = 0; }
    const step = () => {
      ansTimer = 0;
      if (currentId !== token) return;
      if (!pendingAnswers().length && !freshEmptyTail()) { ansTries = 0; return; }
      /* Ответ ещё не выложен — показываем живой вид и держим «Остановить». */
      if (liveTakeOver(d)) return;
      ansTries++;
      if (ansTries > 150) {
        pendingAnswers().forEach((m) => patch(m.id, (x) => {
          x.note = 'Ответ всё ещё готовится — загляните чуть позже';
        }, false));
        return;
      }
      ansBusy = true;
      /* Заглядываем прямо в файл ответа — свежим чтением, без копии службы, —
         и параллельно сверяемся с беседой: текст может появиться и там. */
      Promise.all(pendingAnswers().map(async (m) => {
        try {
          const r = await readAnswer(m.asset, true);
          if (r.empty) return;
          patch(m.id, (x) => { x.text = r.text; x.blocks = r.blocks; x.steps = adoptSteps(x.steps, r.steps); x.status = 'done'; x.note = ''; x.enriched = true; });
        } catch (e) { /* файл ещё не открывается — ждём дальше */ }
      })).then(() => refreshNewest(d)).catch(() => {}).then(() => {
        ansBusy = false;
        if (currentId !== token) return;
        if (!pendingAnswers().length && !freshEmptyTail()) { ansTries = 0; return; }
        ansTimer = setTimeout(step, ansTries < 20 ? 2000 : (ansTries < 60 ? 5000 : 10000));
      });
    };
    ansTimer = setTimeout(step, 1500);
  }

  /* То же самое, но для порции, которая пока лежит «в запасе» и ещё не на экране. */
  async function prefill(list) {
    answersLeft++;
    const order = list.filter((m) => m.role === 'ai' && m.asset && m.status === 'loading');
    await Promise.all([
      fillAttachments(list),
      Promise.all(order.map(async (m) => {
      try {
        const r = await readAnswer(m.asset);
        m.text = r.text;
        m.blocks = r.blocks;
        m.steps = adoptSteps(m.steps, r.steps);
        m.enriched = true;
        if (r.empty) { m.status = 'waiting'; m.note = 'Ответ ещё готовится…'; return; }
      } catch (e) {
        m.note = 'Сохранённый ответ не открылся';
        m.enriched = true;
      }
      m.status = 'done';
    }))]);
    answersLeft--;
  }

  /* Заранее забираем следующую, более старую порцию — чтобы прокрутка вверх
     была мгновенной. Тексты её ответов догружаем уже после первой порции,
     чтобы не мешать первой отрисовке. */
  /* Следующую (более старую) порцию просим только когда ответы уже на экране
     и браузер свободен: иначе она отбирает время у того, что человек читает. */
  function scheduleOlder(d) {
    if (!d || !histHasMore) return;
    setTimeout(() => {
      if (currentId !== d.id || histBusy || histPrefetch) return;
      if (answersLeft) { scheduleOlder(d); return; }
      prefetchOlder(d);
    }, 1200);
  }

  async function prefetchOlder(d, gate) {
    if (demo || !d || !d.remote || !d.chatId || !histHasMore) return;
    const page = histPage + 1;
    if (histPrefetch && histPrefetch.chatId === d.chatId && histPrefetch.page === page) return;
    histPrefetch = { chatId: d.chatId, dialogId: d.id, page: page, createTime: histCreate, list: null, hasMore: false, busy: true };
    try {
      const r = await api.messageList(d.chatId, page, histCreate, HIST_SIZE);
      if (currentId !== d.id || !histPrefetch || histPrefetch.page !== page) return;
      const list = toUi(r.list);
      histPrefetch.list = list;
      histPrefetch.hasMore = !!r.hasMore;
      histPrefetch.busy = false;
      if (!list.length) { histHasMore = false; return; }
      if (gate) { try { await gate; } catch (e) { /* не мешаем */ } }
      if (currentId !== d.id) return;
      await prefill(list);
    } catch (e) {
      if (histPrefetch && histPrefetch.page === page) histPrefetch = null;
    }
  }

  /* открываем беседу, которую начали не здесь: берём переписку из аккаунта */
  async function loadRemote(d, keep) {
    /* keep — оставить на экране то, что уже показано, и заменить его
       только когда придёт полная переписка из аккаунта. */
    if (!keep) messages = [];
    busy = false;
    histPage = 1;
    histHasMore = false;
    histBusy = false;
    histCreate = Date.now();
    histPrefetch = null;
    const cached = d && d.chatId ? loadHist(d.chatId) : null;
    if (cached && cached.list && cached.list.length) {
      histCreate = cached.createTime || Date.now();
      const full = cached.list || [];
      histPage = 1;
      histHasMore = full.length > HIST_SIZE ? true : !!cached.hasMore;
      d.loaded = true;
      messages = toUi(full.length > HIST_SIZE ? full.slice(-HIST_SIZE) : full);
      dialogs = dialogs.slice();
      scrollDown();
      /* Живой вид оборванного ответа — сразу, до подтягивания файлов. */
      maybeRestore(d);
      histFill = fillAnswers(messages);
      await histFill;
      if (currentId !== d.id) return;
      storeMsgs(d, messages);
      rememberHist(d);
      scrollDown();
      refreshNewest(d);
      lookForAnswer(d, 6);
      maybeRestore(d);
      liveTakeOver(d);
      return;
    }
    try {
      const r = await api.messageList(d.chatId, 1, histCreate, HIST_SIZE);
      if (currentId !== d.id) return;
      const list = toUi(r.list, keep ? messages : []);
      if (r.name) d.title = r.name;
      d.loaded = true;
      histHasMore = !!r.hasMore;
      messages = list.length ? list : (keep && messages.length ? messages : [aiMsg('В этой беседе пока нет сообщений.')]);
      dialogs = dialogs.slice();
      scrollDown();
      if (histHasMore) scheduleOlder(d);
      histFill = fillAnswers(list);
      await histFill;
      if (currentId !== d.id) return;
      if (histHasMore && !histPrefetch) scheduleOlder(d);
      /* Полный слепок беседы: текст, вложения и готовые файлы ответов. */
      storeMsgs(d, messages);
      rememberHist(d);
      scrollDown();
      lookForAnswer(d, 6);
      maybeRestore(d);
      liveTakeOver(d);
    } catch (e) {
      /* Беседу уже сменили — в открытую ничего не пишем. */
      if (currentId !== d.id) return;
      if (e && e.errno === 2) gate = e.message;
      if (!keep || !messages.length) messages = [aiMsg('Прошлая беседа не открылась: ' + ((e && e.message) || 'неизвестная причина'))];
    }
  }

  /* Складываем переписку в память браузера, чтобы в следующий раз
     показать её сразу, не дожидаясь ответа службы. */
  function rememberHist(d) {
    if (!d || !d.chatId || demo) return;
    /* Заодно держим место листания прямо в беседе: так оно не теряется,
       даже когда запись в памяти браузера уже вытеснена другими. */
    d.histPage = histPage;
    d.histHasMore = histHasMore;
    d.histCreate = histCreate;
    /* В память браузера пишем только переписку из аккаунта: у бесед,
       начатых здесь, она и так целиком лежит в слепке. */
    if (!d.remote) return;
    saveHist(d.chatId, {
      /* Вместе с текстом кладём и слепок файлов ответа: тогда при возврате
         картинки и проигрыватели появляются сразу, без второго прохода. */
      list: messages.map((m) => ({ role: m.role, text: m.text, kind: m.kind, messageId: m.messageId, queryId: m.queryId, docModify: m.docModify, meituModify: m.meituModify, asset: m.asset, attachments: m.attachments, blocks: m.blocks, steps: m.steps || null, canceled: !!m.canceled, over: !!m.over })),
      page: histPage, hasMore: histHasMore, createTime: histCreate
    });
  }

  /* Ответ служба выкладывает отдельным файлом не сразу. Пока текста нет,
     заглядываем за ним несколько раз — иначе на месте ответа осталось бы
     пустое сообщение. */
  function lookForAnswer(d) {
    watchAnswers(d, true);
  }

  /* Тихо сверяем самую свежую часть беседы: если появилось новое —
     дописываем только его. Уже показанное не перерисовываем: так не
     перезагружаются проигрыватели и не сбивается место чтения. */
  async function refreshNewest(d) {
    try {
      const r = await api.messageList(d.chatId, 1, histCreate, HIST_SIZE);
      if (currentId !== d.id) return;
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
          if (!got) return;
          patch(cur.id, (x) => {
            if (fm.over && !x.over) x.over = true;
            if (fm.canceled && !x.canceled) x.canceled = true;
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
          }, false);
        });
        const tail = messages.filter((m) => m.role === 'ai' && m.asset
          && (!String(m.text || '').trim() || !m.enriched));
        if (tail.length) await fillAnswers(tail);
        if (currentId !== d.id) return;
        storeMsgs(d, messages);
        rememberHist(d);
        /* Ответ ещё не пришёл — значит служба выложит его позже.
           Продолжаем за ним присматривать, сколько бы это ни заняло. */
        if (pendingAnswers().length || freshEmptyTail()) watchAnswers(d);
        return;
      }
      const atBottom = stickBottom;
      const next = toUi(merged, messages);
      /* Ответы читаем только у новых сообщений: у показанных всё уже есть. */
      const missing = next.filter((m) => m.role === 'ai' && m.asset && !m.enriched);
      messages = next;
      if (missing.length) await fillAnswers(missing);
      await tick();
      storeMsgs(d, messages);
      rememberHist(d);
      if (atBottom) scrollDown();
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
    const at = local.map(() => -1);      /* -1 — своё и своего места в аккаунте нет */
    local.forEach((m, i) => {
      if (m.role !== 'user') return;
      const t = String(m.text || '').trim();
      if (!t) return;
      for (let k = 0; k < list.length; k++) {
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
        if (m.docModify) next.docModify = true;
        if (m.meituModify) next.meituModify = true;
        /* Считаем реплику найденной всегда: иначе она попадёт в список
           ещё раз рядом с версией из аккаунта и ответ задвоится. */
        at[i] = prev + 1;
        return;
      }
      if (!String(m.text || '').trim()) at[i] = -2;
    });
    /* Свои реплики, которым в беседе места не нашлось (приветствие и любой
       местный текст), возвращаем туда же, где они и стояли. Иначе после
       сверки с беседой приветствие уезжало в конец и оказывалось позже
       ответа — а ещё перекрывало собой «самый свежий ответ», из-за чего тот
       перестал дожидаться. */
    let firstAnchor = -1;
    local.forEach((m, i) => { if (at[i] >= 0 && firstAnchor < 0) firstAnchor = i; });
    const before = [];
    const after = [];
    local.forEach((m, i) => {
      if (at[i] >= 0) return;
      const kept = (at[i] === -2) ? Object.assign({}, m, { wait: true, text: '' }) : m;
      if (firstAnchor < 0 || i < firstAnchor) before.push(kept);
      else after.push(kept);
    });
    return older.concat(before, list, after);
  }

  let recheckTimer = 0;
  let recheckId = '';
  let recheckTries = 0;

  /* Ответ, который ещё не показан целиком: у него либо нет текста, либо не
     подтянулись его файлы. Именно за ним и следим. */
  function pendingTail() {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m || m.role !== 'ai') continue;
      if (m.blocks && m.blocks.length) return null;
      if (String(m.text || '').trim()) return (m.asset && !m.enriched) ? m : null;
      /* Отменённый обмен закрыт службой: ждать под ним нечего и оживлять
         нечего — иначе пустой пузырь так и простоял бы с «Обдумываю…». */
      if (m.canceled) return null;
      return (m.status === 'waiting' || m.status === 'loading') ? m : null;
    }
    return null;
  }

  /* Самый свежий ответ может быть ещё не выложен службой. Смотрим именно на
     него, а не на последнюю реплику списка: после сверки с беседой снизу
     может оказаться приветствие, и тогда ожидание обрывалось. */
  function waitingTail() {
    return !!pendingTail();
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
    if (!autoOk) { dbg('живой вид:после перезагрузки не беру'); return false; }
    if (busy || stream) return false;        /* ответ уже ведётся живьём */
    if (watchNow.on || finishTimer) return false;   /* присмотр уже идёт */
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
    return true;
  }

  function watchTail(d, force) {
    if (!d || !d.chatId || busy) return;
    /* Присмотр с живым видом — только для ответа этой же страницы. */
    if (!autoOk) { dbg('присмотр:после перезагрузки не поднимаю'); return; }
    if (!waitingTail()) return;
    if (force) { clearTimeout(recheckTimer); recheckTimer = 0; recheckId = ''; }
    /* Ответ ещё пишется, а у нас только надпись «готовится»? Показываем
       живой вид и даём кнопку «Остановить» — и следим дальше. */
    if (liveTakeOver(d)) return;
    recheck(d);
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
  function askTailSvc(d) {
    if (demo || !d || !d.chatId) return Promise.resolve(null);
    return api.agentAnswerState(d.chatId).catch(() => null);
  }

  /* Пока ответ готовится, заглядываем в беседу время от времени:
     он появится сам, без перезагрузки страницы. */
  function recheck(d) {
    if (!d || !d.chatId || recheckTimer) return;
    /* После перезагрузки ничего не досматриваем и не помечаем сбоем:
       ответ доберётся сам, когда служба его выложит. */
    if (!autoOk) { dbg('присмотр:после перезагрузки не поднимаю'); return; }
    const token = d.id;
    if (recheckId !== token) { recheckId = token; recheckTries = 0; }
    const step = () => {
      recheckTimer = 0;
      if (currentId !== token) return;
      if (recheckTries >= 45 || busy) {
        if (currentId === token && busy) { recheckTimer = setTimeout(step, 5000); return; }
        if (recheckTries >= 45) {
          /* Перед честным итогом сверимся со службой: если она ещё работает
             над ответом, ждём дальше, а не пишем «ответ не пришёл». */
          askTailSvc(d).then((s) => {
            if (currentId !== token) return;
            if (s && s.ok && (s.running || s.done) && !s.canceled) { recheckTries = 0; recheckTimer = setTimeout(step, 12000); return; }
            settleTail();
          });
        }
        return;
      }
      recheckTries++;
      dbg('хвост:шаг', { попытка: recheckTries, ждёт: waitingTail() });
      refreshNewest(d).then(() => {
        if (currentId !== token) return;
        if (!waitingTail()) return;
        if (recheckTries >= 45) return;
        /* Первые минуты заглядываем часто, потом реже — но не бросаем. */
        recheckTimer = setTimeout(step, recheckTries < 10 ? 6000 : 12000);
      });
    };
    recheckTimer = setTimeout(step, 5000);
  }

  /* «Поделиться»: открываем доступ к файлу и сразу открываем вкладку
     с нашей страницей файла — там есть предпросмотр и скачивание. */
  async function share(f) {
    if (!f || !f.doc_id) { say('У этого файла нет ссылки, которой можно поделиться'); return; }
    try {
      await api.fileShare(f.doc_id, true);
      const link = api.shareLink(f);
      if (link) window.open(link, '_blank', 'noopener');
    } catch (e) {
      say((e && e.message) || 'Поделиться не получилось');
    }
  }
  function pvShare() { if (pv) { const f = pv.cur || pv.items[pv.index]; if (f) share(f); } }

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
      const d = el.getBoundingClientRect().top - top;
      if (d) logEl.scrollTop += d;
    };
  }

  /* старые сообщения показываем при прокрутке вверх — как на самом сайте */
  async function loadOlder() {
    if (demo || histBusy || !histHasMore || !logEl) return;
    const d = dialogs.filter((x) => x.id === currentId)[0];
    if (!d) return;
    /* Беседа, начатая здесь: старые сообщения лежат в своём слепке,
       сеть для этого не нужна. */
    if (!d.remote) { loadOlderLocal(d); return; }
    if (!d.chatId) return;
    const page = histPage + 1;
    const mine = histPrefetch && histPrefetch.chatId === d.chatId && histPrefetch.dialogId === d.id && histPrefetch.page === page ? histPrefetch : null;
    if (mine && mine.busy) return; /* порция уже в пути — второй раз не просим */
    const anchorId = messages.length ? messages[0].id : '';
    histBusy = true;
    try {
      let list, hasMore;
      if (mine && mine.list) {
        list = mine.list;
        hasMore = !!mine.hasMore;
        histPrefetch = null;
      } else {
        const r = await api.messageList(d.chatId, page, histCreate, HIST_SIZE);
        if (currentId !== d.id) return;
        list = toUi(r.list);
        hasMore = !!r.hasMore;
      }
      /* За один заход поднимаем две порции: так старых сообщений приходит
         столько же, сколько и при обычном листании на самом сайте. */
      let pages = 1;
      if (list.length >= HIST_SIZE && hasMore) {
        const r2 = await api.messageList(d.chatId, page + 1, histCreate, HIST_SIZE);
        if (currentId !== d.id) return;
        const more = toUi(r2.list);
        if (more.length) { list = more.concat(list); hasMore = !!r2.hasMore; pages = 2; }
      }
      if (!list.length) { histHasMore = false; return; }
      histPage = page + pages - 1;
      histHasMore = hasMore;
      const older = dropKnown(list);
      if (!older.length) return;
      const fix = captureAnchor(anchorId);
      messages = older.concat(messages);
      await tick();
      if (fix) fix();
      if (older.some((m) => m.role === 'ai' && m.asset && !m.enriched)) {
        await fillAnswers(older);
        await tick();
        if (fix) fix();
      }
      if (histHasMore) scheduleOlder(d);
      storeMsgs(d, messages);
      rememberHist(d);
    } catch (e) {
      histHasMore = false;
      histPrefetch = null;
    } finally {
      histBusy = false;
    }
  }

  /* Показываем предыдущую порцию из своего слепка беседы. */
  /* Оставляем только то, чего в беседе ещё нет. Сверяем и по номеру
     сообщения, и по самому тексту: служба может хранить несколько копий
     одного обмена, а показывать одну и ту же строку дважды незачем. */
  function dropKnown(list) {
    const ids = new Set();
    const keys = new Set();
    messages.forEach((m) => { if (m.messageId) ids.add(m.messageId); const t = String(m.text || '').trim(); if (t.length >= 8) keys.add(sameKey(m)); });
    return (list || []).filter((m) => {
      if (m.messageId && ids.has(m.messageId)) return false;
      const t = String(m.text || '').trim();
      if (t.length >= 8 && keys.has(sameKey(m))) return false;
      return true;
    });
  }

  async function loadOlderLocal(d) {
    const full = d.msgs || [];
    const shown = messages.length;
    const start = Math.max(0, full.length - shown);
    const from = Math.max(0, start - HIST_SIZE * 2);
    if (from >= start) { histHasMore = false; return; }
    const older = dropKnown(toUi(full.slice(from, start)));
    if (!older.length) { histHasMore = false; return; }
    histHasMore = from > 0;
    const fix = captureAnchor(messages.length ? messages[0].id : '');
    messages = older.concat(messages);
    await tick();
    if (fix) fix();
    if (older.some((m) => m.role === 'ai' && m.asset && !m.enriched)) {
      await fillAnswers(older);
      await tick();
      if (fix) fix();
    }
    storeMsgs(d, messages);
  }

  /* Трогал ли читатель беседу сам. Нужно, чтобы подгрузка старых сообщений
     шла только по его прокрутке, а не сама собой: при обновлении страницы
     вид на миг оказывается у начала беседы, и автоподгрузка вытаскивала бы
     наверх старые записи, которых человек заново не просил. */
  let logUserAt = 0;
  function markLogUser() { logUserAt = Date.now(); }

  function onLogScroll() {
    if (!logEl || demo) return;
    /* Читатель внизу — держимся за низ; отмотал вверх — больше не дёргаем. */
    stickBottom = (logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight) < 140;
    if (logEl.scrollTop > 24 || !histHasMore || histBusy) return;
    /* Без недавнего движения руки считаем этот подскок перерисовкой, а не
       листанием: старые сообщения за ним не тянем. */
    if (Date.now() - logUserAt > 1500) return;
    loadOlder();
  }

  async function removeDialog(id, ev) {
    if (ev && ev.stopPropagation) ev.stopPropagation();
    const d = dialogs.filter((x) => x.id === id)[0];
    dialogs = dialogs.filter((x) => x.id !== id);
    persist();
    if (d && d.chatId && !demo) await api.aiDelete(d.chatId);
    if (currentId === id) {
      closeStream();
      if (dialogs.length) openDialog(dialogs[0].id);
      else if (demo) { messages = []; currentId = ''; }
      else { messages = []; currentId = ''; startChat(); }
    }
  }

  /* ---------- ответ ---------- */
  function closeStream() {
    stopQuietResume();
    if (stream) { stream.cancel(); stream = null; }
  }

  /* К низу подтягиваемся только если читатель уже внизу: иначе место чтения
     не трогаем — так же ведёт себя и сам клиент. */
  function nearBottom() {
    if (!logEl) return true;
    return (logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight) < 140;
  }

  function patch(id, fn, stick) {
    const toBottom = stick === undefined ? stickBottom : !!stick;
    messages = messages.map((m) => {
      if (m.id !== id) return m;
      const upd = Object.assign({}, m);
      fn(upd);
      return upd;
    });
    if (toBottom) scrollDown();
  }

  function patchLast(fn, stick) {
    if (!messages.length) return;
    patch(messages[messages.length - 1].id, fn, stick);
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
  /* Старый слепок шагов (плоский список) не затираем новым разбором,
     когда у сообщения уже есть готовые блоки с подробностями. */
  function adoptSteps(cur, next) {
    if (next && !(cur && cur.parts && cur.parts.length)) return ensureItemD(next);
    return ensureItemD(cur || next || null);
  }

  function hasParts(st) { return !!(st && st.parts && st.parts.length); }

  /* Живой вид ленты шагов («Обдумываю…» и вертушка) показываем только у того
     ответа, который пишется прямо сейчас: busy — идёт запись, recovering —
     догоняем оборванный перезагрузкой ответ. Без этой проверки закрытая
     лента от службы могла бы остаться с вертушкой над готовым ответом. */
  function liveSteps(m) {
    if (!m || m.role !== 'ai') return false;
    if (!(busy || recovering)) return false;
    return messages.length ? messages[messages.length - 1] === m : false;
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
    try { return buildSegments(m); } catch (e) { return plainSegments(m); }
  }

  /* Запасной вид: текст и блоки размышлений по местам, без тонкостей. */
  function plainSegments(m) {
    const st = (m && m.steps) || {};
    const text = String((m && m.text) || '');
    const parts = (st.parts || []).slice().sort((a, b) => (a.at | 0) - (b.at | 0));
    const out = [];
    let pos = 0;
    for (let i = 0; i < parts.length; i++) {
      const g = parts[i];
      if (!(g && g.items && g.items.length)) continue;
      let at = Math.max(0, Math.min(g.at | 0, text.length));
      if (at < pos) at = pos;
      if (at > pos) out.push({ kind: 'text', text: text.slice(pos, at) });
      out.push({ kind: 'think', group: g, active: !!st.active && i === parts.length - 1 });
      pos = at;
    }
    if (pos < text.length) out.push({ kind: 'text', text: text.slice(pos) });
    return out;
  }

  function buildSegments(m) {
    const st = (m && m.steps) || {};
    const all = (st.parts || []).slice().sort((a, b) => a.at - b.at);
    const text = String((m && m.text) || '');
    const notes = noteRanges(m);
    const tail = all.length ? all[all.length - 1] : null;
    const live = liveSteps(m);
    const parts = all.filter((g) => (g.items && g.items.length) || (g === tail && st.active && live));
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
      out.push({ kind: 'think', group: g, active: !!st.active && g === parts[parts.length - 1] });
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
    ((g && g.items) || []).forEach((it) => { s += Number(it.secs) || 0; });
    return s;
  }

  function fmtSecs(v) {
    const n = Number(v) || 0;
    if (n >= 60) { const mm = Math.floor(n / 60); return mm + ' мин ' + Math.round(n - mm * 60) + ' с'; }
    if (n >= 10) return Math.round(n) + ' с';
    if (n >= 0.1) return n.toFixed(1) + ' с';
    return 'меньше 0,1 с';
  }

  /* Последний блок ленты — тот, что доходит до конца ответа. Только по нему
     и видно итог всей реплики, который считает сама служба. */
  function lastGroupOf(m) {
    const p = ((m && m.steps && m.steps.parts) || []);
    return p.length ? p[p.length - 1] : null;
  }

  /* Число шагов и время блока. Считаем ровно то, что видно в ленте: каждое
     обращение к инструменту и каждый отдельный шаг рассуждения. Раньше брали
     число из отчёта службы (только обращения) — из-за этого в заголовке
     стояло «38 шагов», хотя в ленте их было в разы больше. Числа службы
     оставляем для подсказки при наведении. */
  function stepsCount(g, m) {
    const own = ((g && g.items) || []).length;
    if (own) return own;
    const st = (m && m.steps) || {};
    const only = (st.parts || []).length === 1;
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
    (st.parts || []).forEach((g) => (g.items || []).forEach((s) => {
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
    (st.parts || []).forEach((g) => (g.items || []).forEach((s) => {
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
  let stepLang = 'ru';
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
    return messages.some((m) => m.steps && hasParts(m.steps) && answerSegments(m).some((seg, si) => seg.kind === 'think' && !isThinkOpen(m, si)));
  }
  function toggleThinkAll() {
    const open = anyThinkClosed();
    messages.forEach((m) => { if (m.steps && (hasParts(m.steps) || (m.steps.active || (m.steps.items && m.steps.items.length)))) patch(m.id, (x) => {
      const map = {};
      answerSegments(x).forEach((seg, si) => { if (seg.kind === 'think') map[si] = open; });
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

  let svOpen = false;
  let svTitle = '';
  let svText = '';
  function openStep(s) {
    svTitle = stepTitle(s, stepLang);
    svText = stepFullText(s);
    svOpen = true;
  }

  function scrollDown() {
    requestAnimationFrame(() => { if (logEl) logEl.scrollTop = logEl.scrollHeight; });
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
    /* Эту запись кладём и в отдельную память: беседы из списка аккаунта
       в слепок не попадают, а вернуться к начатому ответу надо и в них. */
    if (d.chatId) { try { savePending(d.chatId, d.inflight); } catch (e) { /* без памяти */ } }
    persist();
  }

  /* Черновик пишем не на каждый кусочек, а раз в мгновение — чтобы не
     тормозить показ ответа. */
  function noteDraft() {
    const last = messages.length ? messages[messages.length - 1] : null;
    if (last && last.role === 'ai') {
      liveDraftText = String(last.text || '');
      try { liveDraftSteps = slimSteps(last.steps); } catch (e) { liveDraftSteps = null; }
    }
    if (draftFlush) return;
    draftFlush = setTimeout(() => {
      draftFlush = 0;
      const d = liveDlg();
      if (d) setInflight(d);
    }, 900);
  }

  function clearInflight(d) {
    liveDraftText = '';
    liveDraftSteps = null;
    inflightAtts = [];
    if (draftFlush) { clearTimeout(draftFlush); draftFlush = 0; }
    if (d && d.chatId) { try { clearPending(d.chatId); } catch (e) { /* без памяти */ } }
    if (d && d.inflight) { delete d.inflight; persist(); }
  }

  let restoreStash = null;

  /* Страховка на случай, когда привязка к ответу «молчит»: ответ уже
     выложен, живого потока нет. Тогда через короткое время отпускаем
     ожидание и продолжаем обычным путём — из беседы. */
  function armRestoreGuard(token, delay, mid) {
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
    stopQuietResume();
    lastChunkAt = Date.now();
    const step = async () => {
      resumeQuiet = 0;
      if (currentId !== token || !busy) return;
      if (Date.now() - lastChunkAt > QUIET_MS) {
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
          lastChunkAt = Date.now();
          resumeQuiet = setTimeout(step, 8000);
          return;
        }
        dbg('тишина:привязка замолчала');
        closeStream();
        busy = false;
        resumeRebuild = false;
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

  /* ---------- показ ответа, оборванного перезагрузкой ---------- */
  /* Пока служба не выложила ответ, показываем ровно то же, что и при живом
     ответе: «печатает ответ…», «Обдумываю…» с идущими секундами и кнопку
     «Остановить» — вместо безликого «Ответ ещё готовится…» с кнопкой отправки.
     Так же ведёт себя и сам клиент, когда возвращаешься в беседу. */
  function beginRecoverLook(mid) {
    recovering = true;
    recoverMid = mid;
    recoverAt = Date.now();
    patch(mid, (m) => {
      const st = m.steps;
      if (st && ((st.parts && st.parts.length) || (st.items && st.items.length) || st.tools)) {
        /* Настоящий ход рассуждений уже подтянулся — только оживляем его. */
        m.steps = Object.assign({}, st, { active: true });
      } else if (st && st.secs) {
        m.steps = Object.assign({}, st, { active: true });
      } else {
        /* Своего хода рассуждений пока нет — показываем «Обдумываю…» и считаем
           секунды сами; настоящая лента подставится, как только придёт. */
        m.steps = { parts: [], title: '', chatTitle: '', active: true, done: false, secs: 0, tools: 0, toolBreak: {}, open: { at: Date.now() } };
      }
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
      if (!recovering || recoverMid !== mid) return;
      const m = messages.filter((x) => x.id === mid)[0];
      if (!m) { stopRecoverTick(); return; }
      const secs = (Date.now() - recoverAt) / 1000;
      patch(mid, (x) => {
        const st = x.steps;
        if (!st) return;
        const synth = !(st.parts && st.parts.length) && !(st.items && st.items.length) && !st.tools;
        if (synth) { x.steps = Object.assign({}, st, { active: true, secs: secs }); return; }
        /* Ответ ещё пишется — держим ленту шагов «живой», даже если из файла
           ответа она пришла уже закрытой. Иначе плашка «Обдумываю…»
           пропадала и было непонятно, что ответ всё ещё идёт. */
        if (!st.active) x.steps = Object.assign({}, st, { active: true });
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
    recovering = false; recoverMid = ''; stopRecoverTick();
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
    /* Поток уже ведёт этот ответ (привязались в «возврате к ответу»). */
    resumeDrove = !!stream;

    /* Ответ дописан: либо это сделал живой поток, либо служба выложила его
       файл и текст перестал расти — иначе недописанное приняли бы за готовое. */
    const isFull = (m) => {
      if (!m || !String(m.text || '').trim()) return false;
      /* Служба сама отметила конец ответа — это точнее любых догадок по
         замершему тексту: файл выложен целиком. */
      if (m.done) return true;
      if (resumeDrove && !stream) return true;
      /* Что говорит сама служба: пока она ещё пишет ответ, ни ровный текст, ни
         его длина концом не считаются — после перезагрузки слежка обрывалась
         именно здесь, и ответ выглядел прекращённым. */
      if (!m.asset) return svc.state !== 'running' && steady >= 4;
      /* Готовые файлы ответа говорят, что он выложен целиком; если их нет,
         верим ровному, не растущему тексту на нескольких проверках. */
      return svc.state !== 'running' && (m.enriched ? steady >= 2 : steady >= 3);
    };

    const take = () => { if (!own) { dbg('присмотр:беру на себя', mid); own = true; busy = true; stickBottom = true; watchNow = { on: true, st: watchNow.on ? watchNow.st : '' }; beginRecoverLook(mid); syncCurrent(); } };
    const release = () => { dbg('присмотр:отпускаю', { был: own }); watchNow = { on: false, st: '' }; endRecover(); if (own) { own = false; busy = false; syncCurrent(); } };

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
    const pull = async () => {
      const cur = messages.filter((x) => x.id === mid)[0];
      if (!cur || !cur.asset || isFull(cur)) return;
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
          x.steps = adoptSteps(x.steps, r.steps);
          x.note = '';
          x.enriched = !!(x.blocks && x.blocks.length);
        }, false);
      } catch (e) { /* файл ещё не открывается — заглянем позже */ }
    };

    /* Появились номера ответа — привязываемся к потоку: он отдаёт ответ
       с самого начала и до конца, вживую показывая ход рассуждений. */
    const attach = () => {
      if (attached || !d.chatId) return false;
      /* После перезагрузки к живому потоку не подключаемся: служба в ответ на
         такую привязку заводит вопрос и ответ заново. Подключаемся только к
         тому потоку, который начали на этой же странице. */
      if (!autoOk && !busy && !stream) { dbg('привязка:после перезагрузки не поднимаем'); return false; }
      const cur = messages.filter((x) => x.id === mid)[0];
      if (!cur || !cur.queryId || !cur.messageId) { dbg('привязка:без номеров'); return false; }
      /* По этим номерам привязка уже не удалась — второй раз не ломимся,
         ответ доделаем присмотром за беседой. */
      if (failedResume && failedResume === cur.queryId + '/' + cur.messageId) return false;
      attached = true;
      dbg('привязка:пошла', { qid: cur.queryId.slice(-6), mid: cur.messageId.slice(-6) });
      resumeDrove = true;
      busy = true;
      stickBottom = true;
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
        x.status = 'done';
        x.note = '';
        /* Наш показ «Обдумываю…» убираем, настоящий — закрываем. */
        x.steps = closeSteps(x.steps);
      }, false);
      if (d.chatId) markLive(d.chatId, 'done');
      /* Ответ доведён до конца — запись о начатом ответе больше не нужна:
         иначе при каждом обновлении страницы этот же ответ снова
         поднимался и снова «загружался заново». */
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
    const attsOf = () => {
      for (let i = messages.length - 1; i >= 0; i--) {
        const x = messages[i];
        if (x && x.role === 'user') return (x.attachments || []).slice();
      }
      return [];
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
    /* Каждый вопрос сами отправляем заново не больше двух раз. */
    const autoSendLeft = (q) => {
      const key = d.id + '|' + q;
      if (autoSend.key !== key) autoSend = { key: key, n: 0 };
      return !!q && autoSend.n < 2;
    };
    /* К одному и тому же ответу привязываемся заново не больше двух раз. */
    const reattachLeft = () => {
      const key = d.id + '|' + mid;
      if (reattach.key !== key) reattach = { key: key, n: 0 };
      return reattach.n < 2;
    };
    /* Служба нередко продолжает ответ со второго обращения к нему — ровно так
       же ведёт себя и открытие беседы в другой сессии. */
    const attachAgain = () => {
      const cur = messages.filter((x) => x.id === mid)[0];
      if (!cur || !cur.queryId || !cur.messageId) return false;
      failedResume = '';
      attached = false;
      if (stream) { closeStream(); stream = null; }
      resumeDrove = true;
      return attach();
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

    const step = () => {
      finishTimer = 0;
      if (currentId !== token) { release(); return; }
      let m = messages.filter((x) => x.id === mid)[0];
      if (m && m.status === 'stopped') { release(); return; }
      if (!m) {
        m = pick();
        if (m) { mid = m.id; if (own) beginRecoverLook(mid); }
      }
      if (m && isFull(m)) { finish(); return; }
      const len = String((m && m.text) || '').length;
      if (len && len === lastLen) steady++; else steady = 0;
      lastLen = len;
      tries++;
      const job = (d.chatId ? Promise.resolve(true) : findChat())
        .then(() => (stream ? refreshNewest(d) : pull().then(() => refreshNewest(d))));
      job.then(() => {
        if (currentId !== token) { release(); return; }
        let m2 = messages.filter((x) => x.id === mid)[0];
        if (!m2) { const alt = pick(); if (alt) { mid = alt.id; m2 = alt; } }
        if (m2 && m2.status === 'stopped') { release(); return; }
        if (m2 && isFull(m2)) { finish(); return; }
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
            svc = { state: state, none: (state === 'none' || state === 'queued') ? svc.none + 1 : 0 };
            /* То же самое говорим и в списке бесед слева. */
            watchNow = { on: true, st: state === 'running' ? 'gen' : (state === 'done' ? 'done' : 'err') };
            markLive(d.chatId, watchNow.st);
            dbg('служба:ответ', { состояние: state, ждал: svc.none, ровно: steady, попытки: tries, вопрос_службы: clean(s.question).slice(0, 24) });
            /* Служба говорит «ответ закончен» — запись о начатом ответе больше
               не нужна: иначе она переживёт ответ и при каждой перезагрузке
               станет снова поднимать этот же ответ («грузится заново»). */
            if (state === 'done') { try { clearInflight(d); } catch (e) { /* без памяти */ } }
            if (state === 'running' && m2 && !String(m2.text || '').trim()) {
              patch(mid, (x) => { if (!String(x.text || '').trim()) x.note = 'Служба ещё готовит ответ…'; }, false);
            }
            /* По правде службы ждать нечего: вопроса нет либо ответ не заведён —
               отправляем вопрос заново, как это делает открытие беседы в другой
               сессии. Больше двух раз не повторяем. */
            const nowhere = (state === 'none' && svc.none >= 4) || (state === 'queued' && svc.none >= 8);
            if (nowhere) {
              /* Отправляем вопрос заново ТОЛЬКО когда мы сами послали его в
                 этой сессии. После перезагрузки вопроса не переотправляем:
                 иначе в беседе появлялся дубликат вопроса и второй ответ. */
              if (!autoOk) {
                dbg('повтор:запрещён', { состояние: state, ждал: svc.none });
                settle();
                return;
              }
              if (!autoSendLeft(q)) { settle(); return; }
              const at = attsOf();
              autoSend.n++;
              dbg('своя отправка', { раз: autoSend.n, ждал: svc.none, состояние: state });
              patch(mid, (x) => { x.note = 'Служба не приняла вопрос — отправляю его ещё раз…'; }, false);
              release();
              say('Служба не приняла вопрос — отправляю ещё раз');
              send(q, at, { auto: true });
              return;
            }
            /* Текст замер (или его всё нет), а служба говорит, что ответ идёт:
               обращаемся к нему заново — так же его продолжает и открытие
               беседы со стороны. Нового вопроса при этом не заводится. */
            const noText = !String((m2 && m2.text) || '').trim();
            if (state === 'running' && (steady >= 12 || (noText && tries >= 60)) && reattachLeft()) {
              reattach.n++;
              dbg('новая привязка', { раз: reattach.n, ровно: steady });
              if (!attachAgain()) { /* номеров нет — останется присмотр */ }
              finishTimer = setTimeout(step, stream ? 4000 : 5000);
              return;
            }
          }
          if (!stream) {
            /* Живого потока нет — показываем ход рассуждений сами, а если у
               ответа уже есть номера, привязываемся к потоку. */
            if (!own) take(); else if (m2) beginRecoverLook(mid);
            if (m2) attach();
            /* Пока служба говорит, что ответ идёт, ждём дольше: не бросаем
               работу, которую она ещё ведёт. */
            const patience = (svc.state === 'running' || svc.state === 'done') ? 240 : 60;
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
      onMeta: (meta) => {
        if (currentId !== token) return;
        lastChunkAt = Date.now();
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
        const mid = messages.length ? messages[messages.length - 1].id : '';
        if (!mid) return;
        /* Место блока размышления считаем по уже показанному тексту, а
           длительность шага — по часам браузера: служба присылает не всё. */
        patch(mid, (x) => {
          /* Наш собственный показ «Обдумываю…» уступает настоящей ленте. */
          const st = x.steps;
          if (recovering && st && !(st.parts && st.parts.length) && !(st.items && st.items.length) && !st.tools) x.steps = null;
          x.steps = ingestSteps(x.steps, payload, { textLen: String(x.text || '').length, now: Date.now(), merge: !!resume });
        });
        noteDraft();
      },
      onText: (chunk) => {
        if (currentId !== token) return;
        lastChunkAt = Date.now();
        disarmRestoreGuard();
        restoreStash = null;
        gotText = true;
        const _m = messages.length ? messages[messages.length - 1] : null;
        const _shown = String((_m && _m.text) || '');
        /* Служба и перезапускает поток с самого начала, и повторяет уже
           присланные куски. Склеиваем по общему месту: то, что уже показано,
           второй раз не выводим. */
        const _merged = resumeRebuild ? String(chunk || '') : glueChunk(_shown, chunk);
        resumeRebuild = false;
        if (_merged === _shown) return;
        patchLast((m) => {
          if (m.steps) m.steps = noteChunk(m.steps, { text: chunk, msgId: '', at: String(m.text || '').length });
          m.text = _merged;
          m.status = 'loading';
          /* Пошёл готовый текст — значит, текущий шаг размышления закрыт. */
          if (m.steps && m.steps.open) m.steps = stepTick(m.steps, { now: Date.now() });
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
        patchLast((m) => { m.text = full; m.draft = false; });
        noteDraft();
      },
      onDone: () => {
        if (currentId !== token) return;
        dbg('поток:конец', { знаков: String(((messages.length ? messages[messages.length - 1].text : '') || '')).length });
        stopQuietResume();
        disarmRestoreGuard();
        restoreStash = null;
        resumeRebuild = false;
        failedResume = '';
        closeStream();
        /* Текст ещё не пришёл — ответ доведёт присмотр: живой вид и кнопку
           «Остановить» не гасим, иначе она на миг станет кнопкой отправки. */
        const keepLive = !String(((messages.length ? messages[messages.length - 1] : {}) || {}).text || '').trim();
        patchLast((m) => {
          if (String(m.text || '').trim()) { m.steps = closeSteps(m.steps); m.status = 'done'; m.note = ''; m.draft = false; return; }
          /* Текст не пришёл потоком — ответь служба выложит позже.
             Забираем его из беседы, чтобы пузырь не остался пустым. */
          m.status = 'waiting';
          m.note = 'Ответ ещё готовится…';
        });
        const d = liveDlg();
        clearInflight(d);
        syncCurrent();
        if (first) refreshHistory();
        if (keepLive) {
          /* Поток кончился, а текста нет: служба выложит ответ позже. Не гасим
             живой вид — иначе на его месте встанет «Ответ ещё готовится…». */
          liveTakeOver(d);
        } else {
          /* Ответ кончился — присмотр за ним прекращаем вместе с показом
             «Обдумываю…»: иначе плашка осталась бы висеть над ответом. */
          busy = false;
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
        if (!resume) { fail(e && e.message ? e.message : 'Связь прервалась'); return; }
        /* Привязка не удалась — не пугаем ошибкой: то, что успело прийти до
           перезагрузки, оставляем на экране, а остальное доберётся из беседы. */
        closeStream();
        resumeRebuild = false;
        unStash(currentId);
        patchLast((m) => {
          if (!String(m.text || '').trim()) { m.status = 'waiting'; m.note = 'Ответ ещё готовится…'; }
          else if (m.draft) { m.status = 'waiting'; m.note = 'Дописываю ответ…'; }
          else { m.status = 'done'; m.note = ''; m.steps = closeSteps(m.steps); }
        });
        const d = liveDlg();
        syncCurrent();
        if (d && d.chatId) refreshNewest(d).then(() => { if (!busy) watchTail(d, true); });
        /* Ответ ещё не выложен — дальше его ведёт присмотр: живой вид и кнопку
           «Остановить» не гасим, иначе она на миг станет кнопкой отправки. */
        const openId = pendingTail() ? (recoverMid || liveAnswerId()) : '';
        if (queryId && messageId) failedResume = queryId + '/' + messageId;
        if (openId) { finishAfterReload(liveDlg(), openId); return; }
        busy = false;
        endRecover();
        if (d && d.chatId) refreshNewest(d).then(() => { if (!busy) watchTail(d, true); });
      }
    };
  }

  function fail(msg) {
    dbg('вопрос:сбой', msg || '');
    closeStream();
    disarmRestoreGuard();
    endRecover();
    patchLast((m) => { m.status = 'failed'; m.note = msg || 'Ответ не получился'; m.steps = closeSteps(m.steps); });
    busy = false;
    /* Записи о незаконченном ответе не убираем: если страницу перезагрузят
       посреди ответа (а соединение при этом рушится), по ней тот же ответ
       можно добрать из беседы — вместе с вопросом и вложениями. */
    syncCurrent();
    /* Поток оборвался, но в беседе ответ может быть: сверимся с ней. */
    const d = liveDlg();
    if (d && d.chatId) refreshNewest(d).then(() => { if (!busy) watchTail(d, true); });
    /* Сбою не верим на слово: вопрос мог дойти до службы, и она уже пишет
       ответ. Сверяемся с беседой и, если вопроса там нет, отправляем заново. */
    if (d && d.chatId) markLive(d.chatId, 'err');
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
  async function openPick() { pickOpen = true; pickSel = []; await loadPick('/'); }
  async function loadPick(dir) {
    pickBusy = true; pickErr = '';
    try { const items = await api.list(dir); pickDir = dir; pickItems = (items || []).filter((i) => !i.isdir); }
    catch (e) { pickErr = (e && e.message) || 'Не открылось'; pickItems = []; }
    pickBusy = false;
  }
  function pickToggle(it) {
    const id = String(it.fs_id);
    pickSel = pickSel.indexOf(id) >= 0 ? pickSel.filter((x) => x !== id) : pickSel.concat(id);
  }
  function pickConfirm() {
    addAtt(pickItems.filter((i) => pickSel.indexOf(String(i.fs_id)) >= 0).map(toAtt));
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
  async function upLocal(files) {
    if (upBusy) return;
    const list = (files || []).filter((f) => f && f.name).slice(0, 5);
    if (!list.length) return;
    upErr = ''; upBusy = true; upPct = 0; upVerify = false;
    try {
      for (let f of list) {
        if (/\.(mhtml|mht)$/i.test(String(f.name || ''))) {
          try {
            const asHtml = await mhtmlToHtmlFile(f);
            if (asHtml) {
              say('Страницу mhtml превратил в обычный html' + (mhtmlLastInline ? ' — вшил внутрь ' + mhtmlLastInline + ' файлов' : '') + ' — отправляю как ' + asHtml.name);
              f = asHtml;
            } else {
              say('В mhtml не нашёл саму страницу — отправляю файл как есть');
            }
          } catch (e) {
            say('Mhtml не разобрался — отправляю файл как есть');
          }
        }
        upName = f.name;
        const r = await api.uploadFile(f, (p) => { upPct = p; });
        addAtt([upToAtt(r, f.name)]);
      }
    } catch (err) {
      upErr = (err && err.message) ? err.message : 'Файл не приложился — попробуйте ещё раз';
      upVerify = !!(err && err.needVerify);
    }
    upBusy = false; upPct = 0; upName = '';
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
  function closeMenus() { attOpen = false; }

  async function send(textArg, attsArg, opts) {
    const text = String(textArg === undefined ? input : textArg).trim();
    if (!text || busy || gate) return false;
    /* Отправка по своей воле (не наш повтор) обнуляет счётчики повторов. */
    const auto = !!(opts && opts.auto);
    if (!auto) { autoSend = { key: '', n: 0 }; reattach = { key: '', n: 0 }; autoOk = true; }
    input = '';
    tick().then(grow);
    const first = !messages.some((m) => m.role === 'user');
    /* К вопросу идут приложенные файлы; после отправки список очищаем. */
    const sent = attsArg ? attsArg.slice() : attach.slice();
    if (!attsArg) attach = [];
    messages = messages.concat(userMsg(text, sent), aiMsg('', 'loading'));
    stickBottom = true;
    scrollDown();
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
    /* В списке бесед сразу видно, что здесь пошёл ответ. */
    if (d0 && d0.chatId) markLive(d0.chatId, 'gen');

    if (demo) { demoAnswer(text); return true; }

    stream = api.agentStream(Object.assign({
      chatId: chatId,
      isFirst: first || !chatId,
      text: text,
      attachments: sent
    }, makeHandlers(first, false)));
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
    autoSend = { key: '', n: 0 };
    reattach = { key: '', n: 0 };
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
      if (live) bubble = live;
      else if (!tail.length) {
        /* Вопрос показан, а живого ответа под ним нет — заводим заново. */
        messages = messages.concat([aiMsg('', 'loading')]);
        bubble = messages[messages.length - 1];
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
    if (demo || !d) { dbg('сторож:нет беседы'); return; }
    /* Возврат к прерванному ответу — это не наша только что сделанная
       отправка: вопрос заново не переотправляем, иначе будут дубликаты. */
    autoOk = false;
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
    {
      const last0 = messages.length ? messages[messages.length - 1] : null;
      const lastAi0 = (last0 && last0.role === 'ai') ? last0 : null;
      if (lastAi0 && lastAi0.asset && !String(lastAi0.text || '').trim()) {
        let kept = null;
        try { kept = loadAnswer(lastAi0.asset); } catch (e) { kept = null; }
        if (kept && (String(kept.text || '').trim() || (kept.blocks && kept.blocks.length))) {
          patch(lastAi0.id, (m) => {
            if (String(kept.text || '').trim()) m.text = kept.text;
            if (kept.blocks && kept.blocks.length) m.blocks = kept.blocks;
            if (kept.steps) m.steps = adoptSteps(m.steps, kept.steps);
            m.status = 'done'; m.note = ''; m.enriched = true;
          }, false);
          dbg('сторож:выход', 'ответ找回 из памяти');
          clearInflight(d);
          return;
        }
      }
    }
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
    if (lastAi && lastAi.asset && !lastWait) { dbg('сторож:выход', 'ответ готов, файл есть'); clearInflight(d); return; }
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
    dbg('сторож:после перезагрузки ничего не перезапускаю');
    restoreDone = d.id;
    return;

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
      /* Ответ будет отдан заново с самого начала — прежний показ убираем,
         но держим его под рукой: если привязка промолчит, вернём как был. */
      restoreStash = { id: bubble.id, text: bubble.text || '', blocks: bubble.blocks || null, steps: bubble.steps || null };
      hadShown = true;
      patch(bubble.id, (m) => { m.text = ''; m.note = ''; m.blocks = []; m.steps = null; m.thinkOpen = undefined; m.status = 'loading'; }, false);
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
    stickBottom = true;
    dbg('сторож:с номерами', { qid: qid.slice(-6), mid: mid.slice(-6), черновик: !!draft });
    setInflight(d);
    syncCurrent();
    scrollDown();
    /* Пока служба молчит, показываем ход рассуждений сами — как при живом
       ответе. Черновик уже даёт настоящую ленту, тогда только оживляем её. */
    beginRecoverLook(bubble.id);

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
    if (!busy && !recovering) return;
    /* Оборванный перезагрузкой ответ тоже останавливаем: прекращаем присмотр
       и снимаем показ «Обдумываю…», чтобы не осталось ни точек, ни ложного
       ожидания. */
    if (finishTimer) { clearTimeout(finishTimer); finishTimer = 0; }
    if (recoverMid) patch(recoverMid, (m) => { if (!String(m.text || '').trim()) m.status = 'stopped'; }, false);
    endRecover();
    closeStream();
    const ids = { chatId: chatId, queryId: queryId, messageId: messageId };
    patchLast((m) => { m.status = 'stopped'; m.steps = closeSteps(m.steps); });
    busy = false;
    clearInflight(liveDlg());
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

  /* Имя, под которым файл уйдёт в загрузки: всегда с расширением. */
  function saveName(f) {
    const src = f || {};
    let n = String(src.filename || src.title || src.name || 'file').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'file';
    if (!extTail(n)) {
      const ext = kindOfFile(src);
      if (ext && ext !== 'file') n += '.' + ext;
    }
    return n;
  }

  /* Скачиваем файл: ссылку берём у службы, а байты — у своего помощника,
     вместе с вашими куки. Файл приходит целиком, с расширением и сразу
     в загрузки — без новой вкладки. */
  async function grab(f, m) {
    if (!f || !f.doc_id) { say('У этого файла нет ссылки для скачивания'); return; }
    say('Готовим ссылку…');
    const name = saveName(f);
    try {
      const dlink = await api.fileDownload({ docId: f.doc_id, toType: toTypeOf(f), filename: f.filename || f.title || '' });
      if (!dlink) { say('У этого файла нет ссылки для скачивания'); return; }
      const helper = api.blobUrl(dlink, f.filename || f.title || '', '', true);
      startDownload(helper, name, f.size);
    } catch (e) {
      say((e && e.message) || 'Скачать не получилось');
    }
  }

  /* ---------- просмотр вложений: панель справа ---------- */
  let pv = null;        // { kind: 'image'|'video'|'audio'|'file', items: [], index: 0 }
  let badImg = {};      // снимки, которые наша сторона не смогла отдать, — показываем значок
  let pvOpen = false;   // панель показана
  let pvText = '';      // текст файла или выбранной записи архива
  let pvNote = '';      // пояснение, если посмотреть нельзя
  let pvRaw = '';       // адрес, по которому файл удалось посмотреть (пригодится для скачивания)
  let pvEntries = [];   // содержимое архива
  let pvUnpack = 0;
  let pvTab = '';       // выбранная запись архива
  let pvMore = null;    // место, с которого продолжить большой текст
  let pvPart = false;
  let pvSize = 0;      /* сколько всего в файле — чтобы показать, что уже прогружено */
  let pvBody = null;   /* окно просмотра: помним его прокрутку при догрузке */
  let pvTop = 0;       /* место чтения, которое держим сами */
  let pvKeep = 0;      /* присмотр за местом: пока вид перестраивается */
  let pvUser = 0;      /* человек сам крутит — тогда не вмешиваемся */
  let pvWatch = 0;     /* присмотр за местом, пока открыт просмотр */
  let pvLast = 0;      /* где прокрутка была на прошлой проверке */   // перечень архива показан не весь
  /* Номера беседы и вопроса того файла, который открыт: по ним служба отдаёт
     адрес и для вложений из переписки — иначе для них просмотра не было. */
  let pvCtx = { chatId: '', queryId: '' };

  const TEXT_EXT = ['txt', 'md', 'markdown', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'css', 'scss', 'less', 'html', 'htm', 'json', 'csv', 'xml', 'yml', 'yaml', 'ini', 'cfg', 'conf', 'log', 'sh', 'bash', 'bat', 'sql', 'svelte', 'vue', 'java', 'c', 'h', 'cpp', 'go', 'rs', 'php', 'rb', 'toml', 'patch', 'diff', 'srt', 'vtt'];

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

  function openPreview(kind, items, index, ctx) {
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
    pv = null;
    pv = { kind: show, base: kind, items: list, index: i, cur: cur, link: '', busy: true, failed: false, viaHelper: false, stage: 0 };
    pvOpen = true;
    if (show === 'file') loadFileView(); else loadPreview();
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
    if (!raw) raw = src.preview || src.url || '';
    return raw || '';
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

  async function loadPreview() {
    if (!pv) return;
    const cur = pv.cur || pv.items[pv.index];
    if (!cur) return;
    const token = pv;
    const direct = api.toLocal(cur.preview || cur.url || '');
    const name = nameOfFile(cur);
    /* Картинку показываем сразу тем небольшим снимком, который отдаёт служба, —
       так же, как это делает сам клиент. Полный файл тянем только если снимка нет. */
    if (pv.kind === 'image' && direct) { pv = Object.assign({}, pv, { link: direct, busy: false, failed: false, viaHelper: false }); return; }
    /* Картинки, звук и документы показываем через местного помощника: он
       забирает файл на нашей стороне и отдаёт его с нужным видом — так
       открываются и ваши файлы, и файлы ответа. */
    let raw = await pvUrl(cur);
    if (pv !== token || !pv) return;
    if (raw) { pv = Object.assign({}, pv, { link: api.blobUrl(raw, name, '', false), busy: false, failed: false, viaHelper: true }); return; }
    pv = Object.assign({}, pv, { link: direct, busy: false, failed: !direct, viaHelper: false });
  }

  /* Если первый адрес не открылся — пробуем следующий, а потом пишем об этом.
     Порядок: снимок службы, полный файл через помощника, ссылка на скачивание. */
  async function pvMediaError() {
    if (!pv) return;
    const stage = pv.stage || 0;
    if (stage >= 3) return;                      /* дальше пробовать нечего */
    const cur = pv.cur || pv.items[pv.index] || {};
    const direct = api.toLocal(cur.preview || cur.url || '');
    const name = nameOfFile(cur);
    const token = pv;
    if (stage === 0) {
      const raw = await pvUrl(cur);
      pvRaw = raw || pvRaw;
    api.tlog('предпросмотр:', fname, '| адрес:', String(raw || '').slice(0, 90) || '(нет)',
      '| служба:', data ? (data.error ? ('ошибка: ' + data.error) : String(data.kind || 'ок')) : 'нет ответа');
    if (pv !== token) return;
      if (raw) { pv = Object.assign({}, pv, { link: api.blobUrl(raw, name, '', false), viaHelper: true, stage: 1 }); return; }
    } else if (stage === 1 && direct) {
      pv = Object.assign({}, pv, { link: direct, viaHelper: false, stage: 2 });
      return;
    }
    pv = Object.assign({}, pv, { stage: 3, failed: true });
  }

  /* Архив и текстовые файлы показываем через местного помощника:
     он сам скачивает файл и разбирает его. */
  async function loadFileView() {
    if (!pv) return;
    const f = pv.cur || pv.items[pv.index];
    if (!f) return;
    pvText = ''; pvEntries = []; pvUnpack = 0; pvTab = ''; pvMore = null; pvSize = 0; pvPart = false;
    pvNote = 'Смотрим, что внутри…';
    pv = Object.assign({}, pv, { busy: true, cur: f });
    const token = pv;
    const fname = nameOfFile(f);
    const raw = await pvUrl(f);
    if (pv !== token) return;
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
    if (!raw) {
      /* Ни адреса, ни ссылки служба не дала — честно говорим об этом. */
      pvNote = 'Онлайн-просмотр такого файла недоступен — скачайте его и откройте на устройстве.';
    }
    else if (!data || data.error) {
      const host = String(raw || '').replace(/^https?:\/\//i, '').split('/')[0];
      pvNote = (/\.terabox\.com$/i.test(host))
        ? 'Служба отдаёт этот файл по адресу, до которого с сервера не дотянуться, — посмотреть его здесь не получится. Попробуйте скачать его или открыть в официальном клиенте.'
        : 'Содержимое посмотреть не вышло — файл можно скачать.';
    }
    else if (data.kind === 'zip') {
      pvEntries = data.entries || [];
      pvUnpack = data.unpacked || 0;
      pvPart = !!data.partial;
      pvNote = pvEntries.length ? '' : 'Архив пуст.';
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
      pvNote = pvText ? '' : 'Пустой файл.';
    } else {
      /* Помощник не разобрал — читаем сами: так открываются тексты, код,
         таблицы и настройки, которые присылают в беседу. */
      const text = await localText(cands.length ? cands : [raw], fname);
      if (pv !== token) return;
      if (text !== null) { pvText = text; pvNote = text ? '' : 'Пустой файл.'; }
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
    const fname = nameOfFile(f);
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

  async function openEntry(name) {
    if (!pv) return;
    const f = pv.cur || pv.items[pv.index];
    const entry = (pvEntries.filter((x) => x.name === name)[0]) || {};
    pvTab = name;
    if (!entry.text) { pvText = ''; return; }
    const token = pv;
    pvText = 'Открываем…';
    const raw = await pvUrl(f);
    if (!raw || pv !== token) return;
    try {
      const res = await fetch(api.pieceUrl(raw, nameOfFile(f), name), { credentials: 'same-origin' });
      const data = await res.json();
      if (pv !== token) return;
      pvText = (data && data.text) || 'Эту запись не покажем — её можно скачать.';
    } catch (e) {
      if (pv === token) pvText = 'Запись не открылась.';
    }
  }

  function pvStep(d) {
    if (!pv || pv.items.length < 2) return;
    let i = pv.index;
    for (let k = 0; k < pv.items.length; k++) {
      i = (i + d + pv.items.length) % pv.items.length;
      if (pv.items[i]) break;
    }
    const cur = pv.items[i] || {};
    const show = previewKind(cur, pv.base || 'file');
    pv = Object.assign({}, pv, { index: i, cur: cur, kind: show, link: '', failed: false, viaHelper: false, stage: 0 });
    if (show === 'file') loadFileView(); else loadPreview();
  }

  function hidePreview() { pvOpen = false; }
  function showPreview() {
    if (pv) pvOpen = true;
    else say('Сначала откройте файл — он появится в панели');
  }
  /* Закрываем панель, но последний файл помним: кнопка сверху вернёт его обратно. */
  function closePreview() { pvOpen = false; pvWatchOff(); }

  /* Имя в заголовке всегда берём от файла, который открыт сейчас:
     ничего не запоминаем между открытиями. */
  function pvName() {
    if (!pv) return '';
    return nameOfFile(pv.cur || pv.items[pv.index]);
  }

  /* Скачиваем через помощника: он отдаёт файл с правильным именем,
     включая расширение. */
  let dlBusy = false;

  /* Расширение — только в самом конце имени («.txt», «.png»); точка внутри имени не считается. */
  function extTail(s) { const m = /\.([A-Za-z0-9]{1,6})$/.exec(String(s || '')); return m ? m[1].toLowerCase() : ''; }

  /* Служба дописывает к имени файла дату вида «_20261124_015216».
     Для скачанного файла убираем её, а своё расширение оставляем. */
  function dropSrvDate(s) {
    const m = /^(.*?)_(19|20)\d{2}[01]\d[0-3]\d_[0-2]\d[0-5]\d[0-5]\d(\.[A-Za-z0-9]{1,6})?$/.exec(String(s || ''));
    return m && m[1] ? m[1] + (m[3] || '') : s;
  }

  /* Забираем файл у своего помощника и отдаём браузеру готовым файлом:
     без новой вкладки и всегда с расширением. Одно нажатие — один файл. */
  async function saveHidden(url, name) {
    if (dlBusy) return true;
    dlBusy = true;
    say('Готовлю файл: ' + name, true);
    try {
      const res = await fetch(url, { credentials: 'same-origin' });
      if (!res.ok) return false;
      const blob = await res.blob();
      if (!blob || !blob.size) return false;
      if (String(blob.type || '').indexOf('json') >= 0) return false;
      /* Имя берём у помощника, если у нашего нет расширения: служба иногда
         отдаёт файл с урезанным именем, и без расширения он не открывается. */
      let out = name;
      try {
        const cd = res.headers.get('content-disposition') || '';
        const mn = /filename\*=UTF-8''([^;]+)/i.exec(cd) || /filename="([^"]+)"/i.exec(cd);
        if (mn) {
          const srv = decodeURIComponent(mn[1]);
          if (srv && extTail(srv) && !extTail(out)) out = srv;
        }
      } catch (e) { /* оставим своё имя */ }
      out = dropSrvDate(out);
      const obj = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = obj; a.download = out; a.rel = 'noopener'; a.style.display = 'none';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(obj); } catch (e) {} }, 60000);
      say('Скачивание началось: ' + out);
      return true;
    } catch (e) {
      return false;
    } finally { dlBusy = false; }
  }

  /* Большой файл отдаём браузеру пото́ком через скрытую рамку: окно не мелькает,
     качается сразу, а имя с расширением берётся из ответа помощника. Маленький
     забираем целиком — так сразу видно, если файл не отдался. */
  function startDownload(url, name, size) {
    const n = Number(size || 0);
    if (n > 8 * 1024 * 1024 || !(n > 0)) {
      say('Начинаю скачивание: ' + name, true);
      const fr = document.createElement('iframe');
      fr.style.display = 'none';
      fr.setAttribute('aria-hidden', 'true');
      fr.src = url;
      fr.onload = () => {
        try {
          const t = (fr.contentDocument && fr.contentDocument.body) ? fr.contentDocument.body.innerText : '';
          if (t && t.indexOf('error') >= 0) say('Не получилось: служба не отдала этот файл.');
        } catch (e) { /* рамка закрыта для чтения — значит, идёт скачивание */ }
      };
      document.body.appendChild(fr);
      dlBusy = true;
      setTimeout(() => { dlBusy = false; sayBusy = false; }, 2500);
      return;
    }
    saveHidden(url, name).then((ok) => {
      if (!ok) say('Сохранить не получилось — файл не отдался. Попробуйте ещё раз.');
    });
  }

  /* --- mhtml: служебная обёртка письма, внутри — настоящая страница --- */
  function bytesToText(bytes, cs) {
    try { return new TextDecoder(cs || 'utf-8').decode(bytes); } catch (e) {}
    try { return new TextDecoder('utf-8').decode(bytes); } catch (e) { return ''; }
  }

  function binToBytes(bin) {
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
    return out;
  }

  function qpText(s, cs) {
    const src = String(s || '').replace(/=\r?\n/g, '');
    const bytes = [];
    for (let i = 0; i < src.length; i++) {
      const ch = src.charAt(i);
      if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(src.substr(i + 1, 2))) {
        bytes.push(parseInt(src.substr(i + 1, 2), 16));
        i += 2;
      } else if (ch.charCodeAt(0) > 0xff) {
        const u8 = unescape(encodeURIComponent(ch));
        for (let k = 0; k < u8.length; k++) bytes.push(u8.charCodeAt(k) & 0xff);
      } else {
        bytes.push(ch.charCodeAt(0) & 0xff);
      }
    }
    return bytesToText(new Uint8Array(bytes), cs);
  }

  let mhtmlLastInline = 0;

  /* Часть письма превращаем в ссылку «data:». */
  function mhtmlDataUri(p) {
    if (!p) return '';
    if (p.uri) return p.uri;
    try {
      const raw = p.b64 ? p.data : binToBytes(unescape(encodeURIComponent(p.text || '')));
      let bin = '';
      for (let i = 0; i < raw.length; i++) bin += String.fromCharCode(raw[i]);
      p.uri = 'data:' + (p.ct || 'application/octet-stream') + ';base64,' + btoa(bin);
    } catch (e) { p.uri = ''; }
    return p.uri;
  }

  function mhtmlText(p, cs) {
    if (!p) return '';
    if (p.text != null) return p.text;
    try { return bytesToText(p.data, cs || p.cs || 'utf-8'); } catch (e) { return ''; }
  }

  /* Приводим адрес к сравнимому виду: без домена, хвоста и лишних слэшей. */
  function mhtmlNorm(u) {
    let s = String(u == null ? '' : u).trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/');
    try { s = decodeURI(s); } catch (e) {}
    try { s = decodeURIComponent(s); } catch (e) {}
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
    s = s.replace(/[?#][\s\S]*$/, '');
    s = s.replace(/^\.\//, '').replace(/\/{2,}/g, '/').replace(/^\/+/, '');
    return s.toLowerCase();
  }

  /* Распаковываем mhtml в одну страницу и делаем её самостоятельной:
     картинки и стили вшиваем внутрь по адресам, записанным в письме. */
  function mhtmlToHtml(text, fallbackCs) {
    const bm = /boundary\s*=\s*"?([^";\r\n]+)"?/i.exec(String(text || '').slice(0, 8000));
    if (!bm) return '';
    const chunks = String(text).split('--' + bm[1]);
    let page = '';
    let pageLoc = '';
    const byFull = {};
    const byBase = {};
    const byCid = {};
    for (const part of chunks) {
      const he = part.search(/\r?\n\r?\n/);
      if (he < 0) continue;
      const head = part.slice(0, he);
      /* Хвост части — строка границы письма. Отрезаем только её в самом конце:
         внутри части такая строка может быть обычным содержимым — например,
         строка оформления, начинающаяся с двух минусов. Прежде отсечка шла по
         первому такому месту, и всё, что было дальше, пропадало: в готовой
         странице не хватало большей части оформления. */
      const body = part.slice(he).replace(/^\r?\n\r?\n/, '')
        .replace(new RegExp('\\r?\\n--' + String(bm[1]).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(--)?[ \\t]*\\r?\\n?[\\s\\S]*$'), '');
      const ct = ((/content-type\s*:\s*([^;\r\n]+)/i.exec(head) || [])[1] || '').trim().toLowerCase();
      const cte = ((/content-transfer-encoding\s*:\s*([^\r\n;]+)/i.exec(head) || [])[1] || '').trim().toLowerCase();
      const cs = ((/charset\s*=\s*"?([^";\r\n]+)"?/i.exec(head) || [])[1] || '').trim() || fallbackCs || 'utf-8';
      const cid = ((/content-id\s*:\s*<([^>]+)>/i.exec(head) || [])[1] || '').trim();
      const loc = ((/content-location\s*:\s*([^\r\n]+)/i.exec(head) || [])[1] || '').trim();
      let textPart = '';
      let item = null;
      if (/base64/.test(cte)) {
        let bin = '';
        try { bin = atob(body.replace(/[^A-Za-z0-9+/=]/g, '')); } catch (e) { bin = ''; }
        const bytes = binToBytes(bin);
        textPart = bytesToText(bytes, cs);
        item = { ct: ct || 'application/octet-stream', data: bytes, b64: true, cs: cs };
      } else if (/quoted-printable/.test(cte)) {
        textPart = qpText(body, cs);
        item = { ct: ct || 'text/plain', text: textPart, b64: false, cs: cs };
      } else {
        try { textPart = decodeURIComponent(escape(body)); } catch (e) { textPart = body; }
        item = { ct: ct || 'text/plain', text: textPart, b64: false, cs: cs };
      }
      if (/^text\/html/.test(ct)) {
        if (!page) { page = textPart; pageLoc = loc; }
        continue;
      }
      if (cid) byCid[cid] = item;
      if (loc) {
        const key = mhtmlNorm(loc);
        if (key && !byFull[key]) byFull[key] = item;
        const base = key.split('/').pop();
        if (base) {
          if (byBase[base] === undefined) byBase[base] = item;
          else if (byBase[base] !== item) byBase[base] = null;
        }
      }
    }
    if (!page) return '';
    const pageDir = mhtmlNorm(String(pageLoc).replace(/[^/]*$/, ''));

    const lookup = (ref, baseLoc) => {
      const r = String(ref == null ? '' : ref).trim();
      if (!r || /^data:/i.test(r) || /^cid:/i.test(r) || /^#/.test(r) || /^mailto:/i.test(r) || /^javascript:/i.test(r)) return null;
      const own = baseLoc === undefined ? String(pageLoc) : String(baseLoc || '');
      const cands = [];
      const push = (x) => { if (x && cands.indexOf(x) < 0) cands.push(x); };
      const n = mhtmlNorm(r);
      push(n);
      const dir = mhtmlNorm(own.replace(/[^/]*$/, ''));
      if (dir) push(mhtmlNorm(dir + '/' + n));
      if (pageDir) push(mhtmlNorm(pageDir + '/' + n));
      for (let i = 0; i < cands.length; i++) { if (byFull[cands[i]]) return byFull[cands[i]]; }
      const nb = n.split('/').pop();
      if (nb && byBase[nb]) return byBase[nb];
      return null;
    };

    let inlined = 0;

    const cssOf = (p) => {
      if (p.css != null) return p.css;
      let css = mhtmlText(p, 'utf-8');
      css = String(css || '').replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (all, q, ref) => {
        const got = lookup(ref, p.loc);
        if (!got) return all;
        const uri = mhtmlDataUri(got);
        return uri ? 'url("' + uri + '")' : all;
      });
      p.css = css;
      return css;
    };

    /* Стили из письма вставляем прямо в страницу. */
    page = page.replace(/<link\b[^>]*>/gi, (tag) => {
      if (!/stylesheet/i.test(tag)) return tag;
      const m = /href\s*=\s*(["'])([^"']+)\1/i.exec(tag);
      if (!m) return tag;
      const p = lookup(m[2]);
      if (!p || !/text\/css/i.test(p.ct || '')) return tag;
      inlined++;
      return '<style>' + cssOf(p) + '</style>';
    });

    /* Наборы картинок под разный экран. */
    page = page.replace(/(\bsrcset\s*=\s*)(["'])([^"']+)\2/gi, (all, pre, q, val) => {
      const segs = String(val).split(',').map((seg) => {
        const t = seg.trim();
        if (!t) return seg;
        const sp = t.split(/\s+/);
        const p = lookup(sp[0]);
        if (p) {
          const uri = mhtmlDataUri(p);
          if (uri) { sp[0] = uri; inlined++; }
        }
        return sp.join(' ');
      });
      return pre + q + segs.join(', ') + q;
    });

    /* Обычные ссылки на картинки и файлы. */
    page = page.replace(/(\b(?:src|href|poster|background)\s*=\s*)(["'])([^"']+)\2/gi, (all, pre, q, ref) => {
      const p = lookup(ref);
      if (!p) return all;
      const uri = mhtmlDataUri(p);
      if (!uri) return all;
      inlined++;
      return pre + q + uri + q;
    });

    /* Ссылки внутри стилей самой страницы. */
    page = page.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (all, q, ref) => {
      const p = lookup(ref);
      if (!p) return all;
      const uri = mhtmlDataUri(p);
      if (!uri) return all;
      inlined++;
      return 'url("' + uri + '")';
    });

    /* Внутренние «cid:» ссылки, если они есть. */
    for (const key in byCid) {
      const uri = mhtmlDataUri(byCid[key]);
      if (!uri) continue;
      const before = page;
      page = page.split('cid:' + key).join(uri);
      page = page.split(encodeURIComponent('cid:' + key)).join(uri);
      if (page !== before) inlined++;
    }

    if (!/charset=/i.test(page.slice(0, 3000))) {
      if (/<head[^>]*>/i.test(page)) page = page.replace(/<head([^>]*)>/i, '<head$1><meta charset="utf-8">');
      else page = '<meta charset="utf-8">' + page;
    }
    mhtmlLastInline = inlined;
    return page;
  }

  async function mhtmlToHtmlFile(file) {
    const txt = await file.text();
    const page = mhtmlToHtml(txt, '');
    if (!page) return null;
    const name = String(file.name || 'page.mhtml').replace(/\.(mhtml|mht)$/i, '') + '.html';
    return new File([page], name, { type: 'text/html' });
  }

  function pvDownload() {
    if (!pv) return;
    const f = pv.cur || pv.items[pv.index] || {};
    const raw = f.raw || f.url || f.dlink || f.raw_url || f.download_url || f.link || f.src || pvRaw || '';
    const name = saveName(f);
    if (raw) {
      const url = api.blobUrl(raw, nameOfFile(f), '', true);
      startDownload(url, name, f.size);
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
    const url = api.blobUrl(raw, nameOfFile(f), name, true);
    saveHidden(url, name).then((ok) => {
      if (!ok) say('Сохранить не получилось — файл не отдался. Попробуйте ещё раз.');
    });
  }

  /* ---------- список своих сообщений ---------- */
  let msgOpen = false;
  let markMsg = '';
  let myTotal = 0;         // сколько всего ваших сообщений в беседе
  let counting = false;
  let countDone = false;   // подсчёт закончен — номера можно показывать
  let curDlg = null;       // открытая беседа (чтобы не искать её по списку)

  function firstLine(t) {
    const s = String(t || '').split('\n').filter((x) => x.trim())[0] || '';
    return s.length > 90 ? s.slice(0, 90) + '…' : s;
  }

  /* Считаем все свои сообщения в беседе. Служба отдаёт по 50 сообщений
     на страницу, поэтому забираем страницы пачками по несколько сразу:
     даже очень длинная беседа считается за считанные секунды. */
  async function countMine(d) {
    if (demo || !d || !d.chatId) { countDone = true; return; }
    if (d.myTotal) { myTotal = d.myTotal; countDone = true; return; }
    if (counting || !d.loaded) return;
    if (currentId !== d.id) return;
    if ((d.countTries || 0) >= 3) return;    /* три попытки — и оставляем как есть */
    const COUNT_PAGE = 50;
    const COUNT_BATCH = 4;
    const COUNT_MAX = 24;
    const token = d.id;
    counting = true;
    d.countTries = (d.countTries || 0) + 1;
    const seen = {};
    const take = (list) => {
      let n = 0;
      (list || []).forEach((m, i) => {
        if (!m || m.role !== 'user' || !String(m.text || '').trim()) return;
        const k = m.messageId ? 'i' + m.messageId : 't' + String(m.text).slice(0, 40) + ':' + i;
        if (seen[k]) return;
        seen[k] = 1;
        n++;
      });
      return n;
    };
    let sum = take(messages);
    let page = 1;
    let pages = 0;
    let ended = false;
    let failed = false;
    try {
      while (!ended && !failed && pages < COUNT_MAX && currentId === token) {
        const nums = [];
        for (let k = 0; k < COUNT_BATCH && pages + k < COUNT_MAX; k++) nums.push(page + k);
        const got = await Promise.all(nums.map((p) => api.messageList(d.chatId, p, histCreate, COUNT_PAGE).catch(() => null)));
        if (currentId !== token) { counting = false; return; }
        if (got.some((r) => !r)) { failed = true; break; }
        got.forEach((r) => {
          const list = r.list || [];
          pages++;
          sum += take(list);
          if (!list.length || !r.hasMore) ended = true;
        });
        page += COUNT_BATCH;
      }
    } catch (e) {
      counting = false;
      return;
    }
    counting = false;
    if (currentId !== token) return;
    /* Либо не дошли до конца беседы, либо не отдалась какая-то страница:
       номера не показываем, чтобы они не оказались неверными. */
    if (!ended) {
      if (!failed && pages >= COUNT_MAX) d.countTries = 3;
      return;
    }
    d.myTotal = sum;
    myTotal = sum;
    countDone = true;
  }

  function refreshCount() {
    const d = curDlg || dialogs.filter((x) => x.id === currentId)[0];
    if (d) countMine(d);
  }

  /* Вернулись на страницу — сразу заглядываем за недополученным ответом. */
  function onPageFocus() {
    if (demo || busy) return;
    const d = curDlg || dialogs.filter((x) => x.id === currentId)[0];
    if (d) { watchTail(d, true); watchAnswers(d, true); }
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

  /* ---------- звук о готовом ответе ---------- */
  /* Звук играет всегда: и когда вы сидите в чате, и когда смотрите список
     бесед. Сам он не замолкает — выключается только вашей кнопкой. */
  const SKEY = 'cloud.ai.sound.v2';
  const loadSound = () => { try { return localStorage.getItem(SKEY) !== '0'; } catch (e) { return true; } };
  let soundOn = loadSound();
  let seenLive = {};          /* ответы, которые мы видели в работе */
  let rungIds = {};           /* по каким ответам уже прозвучало */

  function toggleSound() {
    soundOn = !soundOn;
    try { localStorage.setItem(SKEY, soundOn ? '1' : '0'); } catch (e) { /* тихо */ }
    if (soundOn) { armSound(); playDing(); }
    say(soundOn ? 'Звук о готовом ответе включён' : 'Звук о готовом ответе выключен');
  }
  function ringOnce(key) {
    if (!key || rungIds[key]) return;
    rungIds[key] = true;
    if (!soundOn) { dbg('звук:выключен', String(key).slice(-8)); return; }
    playDing();
    dbg('звук:готовый ответ', String(key).slice(-8));
  }
  /* Следим за переходами: ответ был в работе — стал готовым. Тогда и звучим. */
  function ringWatch(list) {
    (list || []).forEach((m) => {
      if (!m || m.role !== 'ai' || !m.id) return;
      if (m.status === 'loading' || m.status === 'waiting') { seenLive[m.id] = true; return; }
      const ok = m.status === 'done' && !!(String(m.text || '').trim() || (m.blocks && m.blocks.length));
      if (ok && seenLive[m.id]) ringOnce(m.id);
    });
  }
  /* Список бесед — та же правда, только кружком вместо слов. */

  $: ringWatch(messages);

  /* Живое состояние бесед для списка слева ---------- */
  /* У каждой беседы в списке видно, что с ней сейчас: идёт ответ, состояние
     уточняется, была ошибка генерации или ответ уже готов. Порядок списка не
     меняется — он и дальше идёт по времени использования. */
  let chatLive = {};                       /* номер беседы -> { st, at } */
  let watchNow = { on: false, st: '' };    /* что сейчас с присмотром за ответом */
  let liveTimer = 0;
  const LIVE_TTL = 45 * 1000;              /* сколько верим ответу службы */
  const DONE_SHOW = 3 * 60 * 1000;         /* «Ответ готов» держим недолго */

  const ST_TEXT = { gen: 'Идёт ответ', check: 'Уточняю состояние', err: 'Ошибка генерации', done: 'Ответ готов' };
  const ST_TITLE = {
    gen: 'Сейчас генерируется ответ',
    check: 'Уточняю состояние ответа у службы',
    err: 'Ошибка генерации — ответ не пришёл',
    done: 'Ответ готов'
  };
  const stText = (st) => ST_TEXT[st] || '';
  const stTitle = (st) => ST_TITLE[st] || '';

  function lastAiOf(msgs) {
    const list = msgs || [];
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m && m.role === 'ai') return m;
    }
    return null;
  }
  /* Живое состояние беседы. Свой опыт точнее: сбой и ход ответа видно сразу,
     а про беседы, которые сейчас закрыты, тихо спрашиваем саму службу. */
  function stateOf(d) {
    const last = lastAiOf(d.msgs);
    /* Пустое место, которое служба так и не заполнила, беседу не «зажигает». */
    if (last && isGone(last)) return '';
    if (last && last.status === 'failed') return 'err';
    if (last && (last.status === 'loading' || last.status === 'waiting')) return 'gen';
    const isCur = d.id === currentId;
    if (isCur && watchNow.on) return watchNow.st || 'check';
    if (isCur && busy) return 'gen';
    if (isCur && (recovering || finishTimer)) return 'gen';
    const live = d.chatId ? chatLive[d.chatId] : null;
    if (live && live.st === 'done') return (Date.now() - live.at < DONE_SHOW) ? 'done' : '';
    if (live && live.st && Date.now() - live.at < LIVE_TTL) return live.st;
    /* Служба отдала ответ, а у нас он ещё не показан — значит, он готов. */
    if (last && last.status === 'done' && !String(last.text || '').trim() && !(last.blocks || []).length) return 'done';
    return '';
  }
  /* Запомнить состояние беседы по её номеру — для списка слева. */
  function markLive(chatId, st) {
    if (!chatId) return;
    const prev = chatLive[chatId];
    if (prev && prev.st === st) { chatLive[chatId] = { st: st, at: Date.now() }; return; }
    const next = Object.assign({}, chatLive);
    next[chatId] = { st: st || '', at: st ? Date.now() : 0 };
    chatLive = next;
  }
  /* Спрашиваем службу о беседах из списка: идёт ли там ответ, закончился ли
     он, принят ли вопрос. По очереди и нечасто, чтобы не мешать работе. */
  function pollLive() {
    if (demo || document.hidden || !ordered.length) return;
    const list = ordered.filter((d) => d.chatId).slice(0, 10);
    let i = 0;
    const next = () => {
      if (i >= list.length) return;
      const d = list[i++];
      api.agentAnswerState(d.chatId).then((s) => {
        if (s && s.ok) {
          const prev = chatLive[d.chatId] || { st: '', at: 0 };
          const last = lastAiOf(d.msgs);
          const shown = !!(last && (String(last.text || '').trim() || (last.blocks || []).length));
          let st = '';
          if (s.created && !s.done) st = (last && isGone(last)) ? '' : 'gen';
          else if (s.created && s.done) {
            /* Служба ответ закончила. Если у нас он ещё не показан или только
               что был в работе — так и пишем: «Ответ готов». */
            if (last && !shown) st = 'done';
            else if (prev.st === 'gen' || prev.st === 'check') st = 'done';
            /* Ответ завершился, пока мы смотрели список, — звучим. */
            if (st === 'done' && (prev.st === 'gen' || prev.st === 'check')) ringOnce('chat:' + d.chatId);
          } else if (prev.st === 'gen' || prev.st === 'check' || (last && !shown)) {
            /* Ответа в беседе ещё нет: вопрос ждёт очереди или не принят —
               честно говорим, что состояние уточняется. */
            st = 'check';
          }
          if (st) markLive(d.chatId, st);
          else if (prev.st) markLive(d.chatId, '');
        }
        setTimeout(next, 350);
      }).catch(() => setTimeout(next, 350));
    };
    next();
  }

  $: lastUserText = (messages.filter((m) => m.role === 'user').slice(-1)[0] || {}).text || '';
  $: leftChars = 2000 - input.length;
  $: ordered = dialogs.slice().sort((a, b) => (b.at || 0) - (a.at || 0));

  /* Нумеруем свои сообщения с конца: самый свежий — последний номер.
     Когда подгружаются старые, номера уже показанных не меняются. */
  $: mine = messages.filter((m) => m.role === 'user' && String(m.text || '').trim());
  $: base = Math.max(myTotal, mine.length);
  /* Пока общее число не известно точно, номера не показываем:
     тогда они не «подпрыгнут», когда подсчёт закончится. */
  $: numbered = mine.map((m, i) => ({ m: m, num: countDone ? base - (mine.length - 1 - i) : 0 }));

  /* Список бесед показываем в левой панели приложения. */
  function lineOf(d) {
    const u = (d.msgs || []).filter((m) => m.role === 'user')[0];
    if (u && u.text) return firstLine(u.text);
    return d.remote ? 'из аккаунта' : 'новый диалог';
  }
  function publishNav() {
    chatNav.set({
      /* Порядок как и был — по времени использования; добавилась только
         живая пометка о состоянии ответа. */
      items: ordered.map((d) => {
        const st = stateOf(d);
        return { id: d.id, title: d.title, line: lineOf(d), st: st, stText: stText(st), stTitle: stTitle(st) };
      }),
      currentId: currentId,
      pick: openDialog,
      create: newChat,
      remove: removeDialog
    });
    msgNav.set({
      open: msgOpen,
      total: countDone ? base : 0,
      toggle: () => { msgOpen = !msgOpen; },
      hide: () => { msgOpen = false; }
    });
  }
  /* То же состояние — в шапке открытой беседы, по этим словам оно и читается. */
  $: headState = (() => {
    const d = dialogs.filter((x) => x.id === currentId)[0];
    return d ? stateOf(d) : '';
  })();

  $: publishNav(ordered, currentId, msgOpen, base, countDone, chatLive, watchNow, busy, recovering, finishTimer, headState);

  /* После открытия беседы считаем все свои сообщения — один раз, не мешая чтению. */
  /* Подсчёт начинаем, только когда ответы уже показаны: иначе он отбирает
     время у самих сообщений, и всё грузится заметно медленнее. */
  let countTimer = 0;
  function queueCount() {
    if (countTimer || countDone || counting) return;
    countTimer = setTimeout(() => {
      countTimer = 0;
      if (!currentId) return;
      refreshCount();
    }, 600);
  }
  $: if (currentId && !histBusy && !countDone && messages.length) queueCount();
</script>

<svelte:window on:keydown={onGlobalKey} on:focus={onPageFocus} />

<div class="ai-wrap">
  <aside class="msg-side" class:open={msgOpen}>
    <div class="msg-side-head">
      <span>Мои сообщения{myTotal ? ' (' + base + ')' : (counting ? ' — считаю…' : '')}</span>
      <button class="mini-btn" title="Скрыть" on:click={() => (msgOpen = false)}>✕</button>
    </div>
    <div class="msg-list">
      {#each numbered as { m, num } (m.id)}
        <div class="msg-item" class:on={m.id === markMsg} role="button" tabindex="0"
             on:click={() => jumpTo(m.id)} on:keydown={(e) => (e.key === 'Enter' ? jumpTo(m.id) : null)}>
          <span class="msg-num">{num || ''}</span>
          <span class="msg-line">{firstLine(m.text)}</span>
        </div>
      {/each}
      {#if !messages.filter((m) => m.role === 'user' && String(m.text || '').trim()).length}
        <div class="ai-empty">Здесь появятся ваши вопросы.</div>
      {/if}
    </div>
  </aside>

  <div
    class="chat"
    on:dragenter|preventDefault={dragIn}
    on:dragover|preventDefault={dragOver}
    on:dragleave|preventDefault={dragOut}
    on:drop|preventDefault={dragDrop}
  >
    <input class="hidden-file" type="file" multiple bind:this={fileEl} on:change={onLocalPick} aria-hidden="true" tabindex="-1" />
    {#if dragging}
      <div class="drop-mask"><div class="drop-box">Отпустите файл — приложим его к вопросу</div></div>
    {/if}
    <div class="chat-head">
      <div class="who">
        <div class="ai-mark">AI</div>
        <div>
          <div class="ai-name">ИИ-агент</div>
          <div class="ai-sub" class:s-gen={headState === 'gen'} class:s-check={headState === 'check'}
               class:s-err={headState === 'err'} class:s-done={headState === 'done'}>
            {#if headState}{stText(headState)}{:else if busy}печатает ответ…{:else if gate}нужен вход в аккаунт{:else}готов помочь{/if}
          </div>
        </div>
      </div>
      <div class="head-btns">
        <button class="chip" title="Язык названий шагов: русский или как присылает служба" on:click={toggleStepLang}>
          Шаги: {stepLang === 'ru' ? 'Рус' : 'Ориг'}
        </button>
        <button class="chip" title="Звук о готовом ответе: звучит и в чате, и в списке бесед; выключается только этой кнопкой"
                on:click={toggleSound}>
          {soundOn ? '🔔 Звук' : '🔕 Звук'}
        </button>
        <button class="chip" title="Раскрыть или сжать все блоки размышлений сразу" on:click={toggleThinkAll}>
          {anyThinkClosed() ? 'Развернуть всё' : 'Свернуть всё'}
        </button>
        {#if busy || recovering}<button class="chip" on:click={stop}>Остановить</button>{/if}
        {#if pv && !pvOpen}
          <button class="icon-btn" title="Показать просмотр" on:click={showPreview}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M10 3.5 5.5 8l4.5 4.5" stroke="#fff" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"></path></svg>
          </button>
        {/if}
        <button class="chip" on:click={newChat}>Новый диалог</button>
      </div>
    </div>

    {#if demo}<div class="demo-flag" style="margin:0 18px 10px">Это предпросмотр: ответы примерные, показан только вид беседы.</div>{/if}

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
      {#if histBusy && messages.length}
        <div class="hist-note">Подгружаем более старые сообщения…</div>
      {/if}
      <div class="chat-log" bind:this={logEl} on:scroll={onLogScroll} on:click={closeMenus} on:wheel={markLogUser} on:touchstart={markLogUser} on:pointerdown={markLogUser}>
        {#if !messages.length}
          <div class="mini" style="margin:18px auto">Загружаем беседу…</div>
        {/if}
        {#each messages as m (m.id)}
          <div class="msg {m.role}" data-mid={m.id}>
            {#if m.role === 'ai'}<div class="av">AI</div>{/if}
            <div class="bubble-wrap">
              <div class="bubble">
                {#if m.role === 'ai' && hasParts(m.steps)}
                  {#each answerSegments(m) as seg, si (si)}
                    {#if seg.kind === 'text'}
                      {@html niceText(seg.text)}
                    {:else}
                      {@const g = seg.group}
                      <div class="think" class:on={isThinkOpen(m, si)}>
                        <button class="think-head" on:click={() => toggleThink(m.id, si)}>
                          <span class="think-ic" class:busy={seg.active && liveSteps(m)}>
                            {#if seg.active && liveSteps(m)}<span class="think-spin"></span>{:else}
                              <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M8 2.2a5.8 5.8 0 1 1-4.1 1.7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"></path><path d="M8 5.4 9.3 8 8 10.6 6.7 8 8 5.4Z" fill="currentColor"></path></svg>
                            {/if}
                          </span>
                          <span class="think-title">
                            {#if seg.active && liveSteps(m)}Обдумываю…{:else}Размышление{/if}
                          </span>
                          <span class="think-meta">
                            {#if stepsSecs(g, m)}{fmtSecs(stepsSecs(g, m))}{/if}{#if stepsSecs(g, m) && groupTools(g, m)} · {/if}{#if groupTools(g, m)}Вызвано {groupTools(g, m)} {wordTools(groupTools(g, m))}{/if}
                          </span>
                          <span class="think-caret" class:rot={isThinkOpen(m, si)}>
                            <svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="m4 6 4 4 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                          </span>
                        </button>
                        {#if isThinkOpen(m, si)}
                          <div class="think-body">
                            {#if groupAlt(g, m)}<div class="think-sub">{groupAlt(g, m)}</div>{/if}
                            {#each g.items as s, sj (sj)}
                              {@const sd = s.d || {}}
                              <div class="think-step" class:done={s.done} class:note={s.kind === 'note'} class:open={stepMore(s) && isStepOpen(m, si, sj)}>
                                <span class="think-dot" class:busy={!s.done}></span>
                                <div class="think-step-main">
                                  <div class="think-step-head" class:tappable={stepMore(s)} title={stepMore(s) ? (isStepOpen(m, si, sj) ? 'Свернуть подробности' : 'Показать подробности') : ''} on:click={() => stepMore(s) && toggleStep(m.id, si, sj)} on:keydown={(e) => { if (stepMore(s) && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleStep(m.id, si, sj); } }} role={stepMore(s) ? 'button' : undefined} tabindex={stepMore(s) ? 0 : undefined}>
                                    <span class="think-step-title">{stepTitle(s, stepLang)}</span>
                                    {#if sd.model}<span class="think-step-sec">{sd.model}</span>{/if}
                                    {#if s.secs && s.secs > 0}<span class="think-step-sec">{fmtSecs(s.secs)}</span>{:else if !s.done}<span class="think-step-sec live">идёт</span>{/if}
                                    {#if stepMore(s)}
                                      <span class="think-more" class:rot={isStepOpen(m, si, sj)}>
                                        <svg width="11" height="11" viewBox="0 0 16 16" fill="none"><path d="m4 6 4 4 4-4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                                      </span>
                                    {/if}
                                  </div>
                                  {#if stepAlt(s, stepLang)}<div class="think-sub">{stepAlt(s, stepLang)}</div>{/if}
                                  {#if isStepOpen(m, si, sj)}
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
                                      {#if canOpen(s)}<button class="think-open" on:click={() => openStep(s)}>Открыть целиком</button>{/if}
                                    </div>
                                  {/if}
                                  {/if}
                                </div>
                              </div>
                            {/each}
                            {#if seg.group === lastPart(m.steps) && (breakText(msgToolBreak(m)) || m.steps.chatTitle)}
                              <div class="think-foot">
                                {#if breakText(msgToolBreak(m))}Всего обращений: {breakText(msgToolBreak(m))}{/if}
                                {#if m.steps.tools}{#if breakText(msgToolBreak(m))}<br>{/if}В ленте: {stepsCount(lastGroupOf(m), m) || m.steps.tools} {wordSteps(stepsCount(lastGroupOf(m), m) || m.steps.tools)}{#if m.steps.secs} · {fmtSecs(m.steps.secs)}{/if}{#if m.steps.secs} · {fmtSecs(m.steps.secs)}{/if}{/if}
                                {#if m.steps.chatTitle}{#if breakText(msgToolBreak(m)) || m.steps.tools}<br>{/if}Тема беседы: {m.steps.chatTitle}{/if}
                              </div>
                            {/if}
                            {#if seg.active && liveSteps(m) && !g.items.length}
                              <div class="think-step"><span class="think-dot busy"></span><div class="think-step-main"><div class="think-step-head"><span class="think-step-title">Готовлю ответ…</span></div></div></div>
                            {/if}
                          </div>
                        {/if}
                      </div>
                    {/if}
                  {/each}
                {:else if m.role === 'ai' && m.steps && ((m.steps.active && liveSteps(m)) || (m.steps.items && m.steps.items.length))}
                  <div class="think" class:on={isThinkOpen(m)}>
                    <button class="think-head" on:click={() => toggleThink(m.id)}>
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
                        {#each m.steps.items as s, si (si)}
                          <div class="think-step" class:done={s.done} class:open={stepMore(s) && isStepOpen(m, 'flat', si)}>
                            <span class="think-dot" class:busy={!s.done}></span>
                            <div class="think-step-main">
                              <div class="think-step-head" class:tappable={stepMore(s)} title={stepMore(s) ? (isStepOpen(m, 'flat', si) ? 'Свернуть подробности' : 'Показать подробности') : ''} on:click={() => stepMore(s) && toggleStep(m.id, 'flat', si)} on:keydown={(e) => { if (stepMore(s) && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleStep(m.id, 'flat', si); } }} role={stepMore(s) ? 'button' : undefined} tabindex={stepMore(s) ? 0 : undefined}>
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
                {/if}
                {#if m.role === 'user' && m.attachments && m.attachments.length}
                  <div class="attach-list">
                    {#each m.attachments as a (a.doc_id + '|' + a.title)}
                      <div class="file-row">
                        <div class="file-info">
                          <span class="file-ext">{extOf(a).toUpperCase().slice(0, 4)}</span>
                          <div class="file-main">
                            <div class="file-title">{a.title}</div>
                            <div class="file-sub">{extOf(a).toUpperCase()}{#if sizeText(a.size)} · {sizeText(a.size)}{/if}</div>
                          </div>
                        </div>
                        <div class="file-acts">
                          {#if canPreview(a)}
                            <button class="icon-btn" title="Открыть" on:click={() => openPreview('file', [a], 0, { queryId: m.queryId })}>
                              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M1.4 8s2.5-4.2 6.6-4.2S14.6 8 14.6 8s-2.5 4.2-6.6 4.2S1.4 8 1.4 8Z" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"></path><circle cx="8" cy="8" r="1.8" stroke="#fff" stroke-width="1.2"></circle></svg>
                            </button>
                          {/if}
                          <button class="icon-btn" title="Скачать" on:click={() => grab(a, m)}>
                            <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                          </button>
                          <button class="icon-btn" title="Поделиться" on:click={() => share(a)}>
                            <svg width="16" height="16" fill="none" viewBox="0 0 16 16"><path stroke="#fff" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.133" d="M6.265 8.46h3.817M8.63 10.086l1.452-1.626L8.63 6.837m-7.297 3.03c0 1.555 1.064 2.851 2.564 3.14q.102.019.206.018l7.897.028c1.446-.152 2.666-1.52 2.666-3.186 0-1.542-1.044-2.828-2.345-3.132a.07.07 0 0 1-.055-.068C12.266 4.37 10.356 2.4 8 2.4c-2.357 0-4.267 1.97-4.267 4.267v.048a.06.06 0 0 1-.045.059c-1.39.364-2.355 1.61-2.355 3.093"></path></svg>
                          </button>
                        </div>
                      </div>
                    {/each}
                  </div>
                {/if}
                {#if m.role === 'user'}{@html niceUserText(m.text)}{:else if !hasParts(m.steps)}{@html niceText(m.text)}{/if}
                {#if m.role === 'ai' && (!m.blocks || !m.blocks.length) && m.attachments && m.attachments.length}
                  <div class="file-list">
                    {#each m.attachments as f, ai (String(f.doc_id || f.url || f.title) + '|' + ai)}
                      <div class="file-row">
                        <div class="file-info">
                          <span class="file-ext">{extOf(f).toUpperCase().slice(0, 4)}</span>
                          <div class="file-main">
                            <div class="file-title">{f.title || 'Файл'}</div>
                            <div class="file-sub">{extOf(f).toUpperCase()}{#if sizeText(f.size)} · {sizeText(f.size)}{/if}</div>
                          </div>
                        </div>
                        <div class="file-acts">
                          <button class="icon-btn" title="Открыть" on:click={() => openPreview('file', [f], 0, { queryId: m.queryId })}>
                            <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M1.4 8s2.5-4.2 6.6-4.2S14.6 8 14.6 8s-2.5 4.2-6.6 4.2S1.4 8 1.4 8Z" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"></path><circle cx="8" cy="8" r="1.8" stroke="#fff" stroke-width="1.2"></circle></svg>
                          </button>
                          <button class="icon-btn" title="Скачать" on:click={() => grab(f, m)}>
                            <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                          </button>
                          <button class="icon-btn" title="Поделиться" on:click={() => share(f)}>
                            <svg width="16" height="16" fill="none" viewBox="0 0 16 16"><path stroke="#fff" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.133" d="M6.265 8.46h3.817M8.63 10.086l1.452-1.626L8.63 6.837m-7.297 3.03c0 1.555 1.064 2.851 2.564 3.14q.102.019.206.018l7.897.028c1.446-.152 2.666-1.52 2.666-3.186 0-1.542-1.044-2.828-2.345-3.132a.07.07 0 0 1-.055-.068C12.266 4.37 10.356 2.4 8 2.4c-2.357 0-4.267 1.97-4.267 4.267v.048a.06.06 0 0 1-.045.059c-1.39.364-2.355 1.61-2.355 3.093"></path></svg>
                          </button>
                        </div>
                      </div>
                    {/each}
                  </div>
                {/if}
                {#if (m.status === 'loading' || m.status === 'waiting') && !String(m.text || '').trim() && !(m.steps && m.steps.active)}<div class="dots"><span></span><span></span><span></span></div>{/if}
                {#if m.status === 'waiting' && m.note && !String(m.text || '').trim()}<div class="mini">{m.note}</div>{/if}
                {#if m.status === 'failed' && !String(m.text || '').trim()}<div class="mini bad">{m.note || 'Ответ не получился'}</div>{/if}
                {#if m.status === 'done' && m.note}<div class="mini">{m.note}</div>{/if}
                {#if m.status === 'gone' && !String(m.text || '').trim()}<div class="mini">{m.note || 'Ответ не сохранился в беседе'}</div>{/if}
                {#if m.status === 'stopped'}<div class="mini">Остановлено вами</div>{/if}
                {#if m.role === 'ai' && m.blocks && m.blocks.length}
                  <div class="block-file">
                    {#each m.blocks as b}
                      {#if b.media === 'video'}
                        <div class="video-list">
                          {#each b.files as f, vi}
                            <div class="video-item">
                              <video class="chat-video" src={api.toLocal(f.raw || f.url || '')} poster={api.toLocal(f.preview || f.url || '')} controls preload="metadata" playsinline></video>
                              <div class="video-foot">
                                <div class="file-info">
                                  <div class="file-main">
                                    <div class="file-title">{f.filename || 'Видео'}</div>
                                    <div class="file-sub">{extOf(f).toUpperCase()}{#if sizeText(f.size)} · {sizeText(f.size)}{/if}</div>
                                  </div>
                                </div>
                                <div class="file-acts">
                                  <button class="icon-btn" title="Открыть" on:click={() => openPreview('video', b.files, vi, { queryId: m.queryId })}>
                                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M1.4 8s2.5-4.2 6.6-4.2S14.6 8 14.6 8s-2.5 4.2-6.6 4.2S1.4 8 1.4 8Z" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"></path><circle cx="8" cy="8" r="1.8" stroke="#fff" stroke-width="1.2"></circle></svg>
                                  </button>
                                  <button class="icon-btn" title="Скачать" on:click={() => grab(f, m)}>
                                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                                  </button>
                                  <button class="icon-btn" title="Поделиться" on:click={() => share(f)}>
                                    <svg width="16" height="16" fill="none" viewBox="0 0 16 16"><path stroke="#fff" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.133" d="M6.265 8.46h3.817M8.63 10.086l1.452-1.626L8.63 6.837m-7.297 3.03c0 1.555 1.064 2.851 2.564 3.14q.102.019.206.018l7.897.028c1.446-.152 2.666-1.52 2.666-3.186 0-1.542-1.044-2.828-2.345-3.132a.07.07 0 0 1-.055-.068C12.266 4.37 10.356 2.4 8 2.4c-2.357 0-4.267 1.97-4.267 4.267v.048a.06.06 0 0 1-.045.059c-1.39.364-2.355 1.61-2.355 3.093"></path></svg>
                                  </button>
                                </div>
                              </div>
                            </div>
                          {/each}
                        </div>
                      {:else if b.media === 'image'}
                        <div class="image-grid {(b.files.length >= 1 && b.files.length <= 3) ? 'grid-col-3' : 'grid-col-4'}">
                          {#each b.files as f, fi}
                            <div class="image-thumbnail" role="button" tabindex="0" title={f.filename || 'Открыть'} on:click={() => openPreview(b.media, b.files, fi, { queryId: m.queryId })} on:keydown={(e) => e.key === 'Enter' && openPreview(b.media, b.files, fi, { queryId: m.queryId })}>
                              {#if badImg[f.doc_id || f.filename || fi]}
                                <div class="image-thumbnail__img img-fallback">{(extOf(f) || 'файл').toUpperCase().slice(0, 4)}</div>
                              {:else}
                                <img class="image-thumbnail__img" src={api.toLocal(f.url || f.preview || '')} alt={f.filename || 'Вложение'} loading="lazy" on:error={() => { badImg = Object.assign({}, badImg, { [f.doc_id || f.filename || fi]: 1 }); }} />
                              {/if}
                              <div class="tool-bar">
                              <span class="tool-bar-btn" role="button" tabindex="0" title="Поделиться" on:click|stopPropagation={() => share(f)} on:keydown|stopPropagation={(e) => e.key === 'Enter' && share(f)}>
                                <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="none" viewBox="0 0 16 16"><path stroke="#fff" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.133" d="M6.265 8.46h3.817M8.63 10.086l1.452-1.626L8.63 6.837m-7.297 3.03c0 1.555 1.064 2.851 2.564 3.14q.102.019.206.018l7.897.028c1.446-.152 2.666-1.52 2.666-3.186 0-1.542-1.044-2.828-2.345-3.132a.07.07 0 0 1-.055-.068C12.266 4.37 10.356 2.4 8 2.4c-2.357 0-4.267 1.97-4.267 4.267v.048a.06.06 0 0 1-.045.059c-1.39.364-2.355 1.61-2.355 3.093"></path></svg>
                              </span>
                                <span class="tool-bar-btn" role="button" tabindex="0" title="Скачать" on:click|stopPropagation={() => grab(f, m)} on:keydown|stopPropagation={(e) => e.key === 'Enter' && grab(f, m)}>
                                  <svg class="tool-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                                </span>
                              </div>
                              {#if b.media === 'video'}<span class="badge">видео</span>{/if}
                            </div>
                          {/each}
                        </div>
                      {:else if b.media === 'audio'}
                        <div class="audio-list">
                          {#each b.files as f, ai}
                            <div class="file-row audio-item">
                              <div class="file-top">
                                <div class="file-info">
                                  <span class="file-ext">{extOf(f).toUpperCase().slice(0, 4)}</span>
                                  <div class="file-main">
                                    <div class="file-title">{f.filename || 'Запись'}</div>
                                    <div class="file-sub">{extOf(f).toUpperCase()}{#if sizeText(f.size)} · {sizeText(f.size)}{/if}</div>
                                  </div>
                                </div>
                                <div class="file-acts">
                                <button class="icon-btn" title="Открыть" on:click={() => openPreview('audio', b.files, ai, { queryId: m.queryId })}>
                                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M1.4 8s2.5-4.2 6.6-4.2S14.6 8 14.6 8s-2.5 4.2-6.6 4.2S1.4 8 1.4 8Z" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"></path><circle cx="8" cy="8" r="1.8" stroke="#fff" stroke-width="1.2"></circle></svg>
                                </button>
                                <button class="icon-btn" title="Скачать" on:click={() => grab(f, m)}>
                                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                                </button>
                                <button class="icon-btn" title="Поделиться" on:click={() => share(f)}>
                                  <svg width="16" height="16" fill="none" viewBox="0 0 16 16"><path stroke="#fff" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.133" d="M6.265 8.46h3.817M8.63 10.086l1.452-1.626L8.63 6.837m-7.297 3.03c0 1.555 1.064 2.851 2.564 3.14q.102.019.206.018l7.897.028c1.446-.152 2.666-1.52 2.666-3.186 0-1.542-1.044-2.828-2.345-3.132a.07.07 0 0 1-.055-.068C12.266 4.37 10.356 2.4 8 2.4c-2.357 0-4.267 1.97-4.267 4.267v.048a.06.06 0 0 1-.045.059c-1.39.364-2.355 1.61-2.355 3.093"></path></svg>
                                </button>
                                </div>
                              </div>
                              <audio class="chat-audio" src={api.toLocal(f.raw || f.url || '')} controls preload="metadata"></audio>
                            </div>
                          {/each}
                        </div>
                      {:else}
                        <div class="file-list">
                          {#each b.files as f}
                            <div class="file-row">
                              <div class="file-info">
                                <span class="file-ext">{extOf(f).toUpperCase().slice(0, 4)}</span>
                                <div class="file-main">
                                  <div class="file-title">{f.filename || 'Файл'}</div>
                                  <div class="file-sub">{extOf(f).toUpperCase()}{#if f.ctime} | {stamp(f.ctime)}{/if}{#if sizeText(f.size)} · {sizeText(f.size)}{/if}</div>
                                </div>
                              </div>
                              <div class="file-acts">
                                <button class="icon-btn" title="Открыть" on:click={() => openPreview('file', [f], 0, { queryId: m.queryId })}>
                                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M1.4 8s2.5-4.2 6.6-4.2S14.6 8 14.6 8s-2.5 4.2-6.6 4.2S1.4 8 1.4 8Z" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"></path><circle cx="8" cy="8" r="1.8" stroke="#fff" stroke-width="1.2"></circle></svg>
                                </button>
                                <button class="icon-btn" title="Скачать" on:click={() => grab(f, m)}>
                                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                                </button>
                                <button class="icon-btn" title="Поделиться" on:click={() => share(f)}>
                                  <svg width="16" height="16" fill="none" viewBox="0 0 16 16"><path stroke="#fff" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.133" d="M6.265 8.46h3.817M8.63 10.086l1.452-1.626L8.63 6.837m-7.297 3.03c0 1.555 1.064 2.851 2.564 3.14q.102.019.206.018l7.897.028c1.446-.152 2.666-1.52 2.666-3.186 0-1.542-1.044-2.828-2.345-3.132a.07.07 0 0 1-.055-.068C12.266 4.37 10.356 2.4 8 2.4c-2.357 0-4.267 1.97-4.267 4.267v.048a.06.06 0 0 1-.045.059c-1.39.364-2.355 1.61-2.355 3.093"></path></svg>
                                </button>
                              </div>
                            </div>
                          {/each}
                        </div>
                      {/if}
                    {/each}
                  </div>
                {/if}
              </div>
              <div class="acts">
                {#if m.role === 'ai' && m.text}
                  <button class="link-btn" on:click={() => copyText(m.text)}>Скопировать</button>
                {/if}
                {#if m.role === 'user' && !busy && m.text === lastUserText}
                  <button class="link-btn" on:click={() => send(m.text)}>Спросить снова</button>
                {/if}
                {#if m.role === 'ai' && !busy && m.status === 'failed' && isLastAi(m)}
                  <button class="link-btn" on:click={retryFailed}>Повторить отправку</button>
                {/if}
              </div>
            </div>
          </div>
        {/each}

        {#if messages.length <= 1 && !demo}
          <div class="suggest">
            {#each SUGGEST as s}
              <button class="chip" on:click={() => send(s)}>{s}</button>
            {/each}
          </div>
        {/if}
      </div>

      <div class="composer">
        {#if attach.length}
          <div class="attach-chips">
            {#each attach as a (a.doc_id)}
              <span class="att-chip" title={a.title}>
                <span class="att-ext">{extOf(a).toUpperCase().slice(0, 4) || 'ФАЙЛ'}</span>
                <span class="att-name">{a.title}</span>
                <button class="att-x" title="Убрать" aria-label="Убрать" on:click={() => delAtt(a)}>×</button>
              </span>
            {/each}
          </div>
        {/if}
        <div class="composer-row">
          <textarea
            bind:value={input}
            on:keydown={onKey}
            on:input={grow}
            placeholder={busy ? 'Дождитесь ответа или нажмите «Остановить» (или Esc)…' : 'Напишите вопрос или задачу…'}
            rows="3"
            maxlength="2000"
            use:growAction
          ></textarea>
        </div>
        <div class="composer-foot">
          {#if upBusy}
            <span class="mini up-line">Загружаем «{upName}» — {upPct}%</span>
          {:else if upErr}
            <span class="mini up-line bad">{upErr}</span>
          {:else if sayLine}
            <span class="mini up-line">{#if sayBusy}<span class="spin"></span>{/if}{sayLine}</span>
            {#if upVerify}<a class="up-link" href="#/files" target="_blank" rel="noopener">Открыть облако и загрузить там</a>{/if}
          {:else}
            <span class="mini">Enter — отправить · Shift+Enter — новая строка · Esc — остановить</span>
          {/if}
          {#if leftChars < 200 && !upBusy && !upErr}<span class="mini">осталось {leftChars}</span>{/if}
          <span class="att-wrap">
            <button
              class="attach-btn"
              class:on={attOpen}
              title="Приложить файл"
              aria-label="Приложить файл"
              on:click={() => (attOpen = !attOpen)}
              disabled={busy || upBusy}
            >
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="M12.2 5.4 6.6 11a1.8 1.8 0 0 0 2.5 2.5l5.6-5.6a3.4 3.4 0 0 0-4.8-4.8L4 9a5 5 0 0 0 7 7l4.4-4.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"></path></svg>
            </button>
            {#if attOpen}
              <div class="att-menu" role="menu" aria-label="Приложить файл">
                <button class="att-item" role="menuitem" on:click={() => { closeMenus(); openPick(); }}>
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.4 8.2a3.6 3.6 0 0 1 3.6-3.6h4.2a3.2 3.2 0 0 1 0 6.4H6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"></path><path d="M4.6 5.9h5.2a2.4 2.4 0 0 1 0 4.8H5.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"></path></svg>
                  <span>Файл из облака</span>
                </button>
                <button class="att-item" role="menuitem" on:click={() => { closeMenus(); pickLocal(); }}>
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"></path></svg>
                  <span>Файл с компьютера</span>
                </button>
              </div>
            {/if}
          </span>
          <button
            class="send-btn"
            class:stop={busy}
            title={busy ? 'Остановить' : 'Отправить'}
            aria-label={busy ? 'Остановить' : 'Отправить'}
            on:click={() => (busy ? stop() : send())}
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
    <div class="pick-mask" role="presentation" on:click={() => (pickOpen = false)}>
      <div class="pick" role="dialog" aria-label="Выбор файла из облака" on:click|stopPropagation={() => {}}>
        <div class="pick-head">
          <span class="pick-title">Файлы в облаке</span>
          <button class="icon-btn" title="Закрыть" aria-label="Закрыть" on:click={() => (pickOpen = false)}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="#fff" stroke-width="1.3" stroke-linecap="round"></path></svg>
          </button>
        </div>
        <div class="pick-dir" title={pickDir}>{pickDir}</div>
        <div class="pick-list">
          {#if pickBusy}<div class="pick-note">Открываем…</div>
          {:else if pickErr}<div class="pick-note bad">{pickErr}</div>
          {:else if !pickItems.length}<div class="pick-note">Здесь нет файлов</div>
          {:else}
            {#each pickItems as it (it.fs_id)}
              <button class="pick-row" class:on={pickSel.indexOf(String(it.fs_id)) >= 0} on:click={() => pickToggle(it)}>
                <span class="pick-ext">{extOf({ filename: it.server_filename }).toUpperCase().slice(0, 4) || 'ФАЙЛ'}</span>
                <span class="pick-name" title={it.server_filename}>{it.server_filename}</span>
                <span class="pick-size">{sizeText(it.size)}</span>
              </button>
            {/each}
          {/if}
        </div>
        <div class="pick-foot">
          <span class="mini">Выбрано: {pickSel.length}</span>
          <button class="chip" on:click={pickConfirm} disabled={!pickSel.length}>Приложить</button>
        </div>
      </div>
    </div>
  {/if}

  {#if pv}
    {#key pv.cur || pv.items[pv.index]}
    <aside class="pv" class:open={pvOpen} aria-label="Просмотр вложения">
      <div class="pv-bar">
        <span class="pv-name" title={pvName()}>{pvName()}</span>
        {#if pv.items.length > 1}<span class="pv-count">{pv.index + 1} / {pv.items.length}</span>{/if}
        <span class="pv-tools">
          <button class="icon-btn" title="Скачать" on:click={pvDownload}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
          </button>
          <button class="icon-btn" title="Поделиться" on:click={pvShare}>
            <svg width="16" height="16" fill="none" viewBox="0 0 16 16"><path stroke="#fff" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.133" d="M6.265 8.46h3.817M8.63 10.086l1.452-1.626L8.63 6.837m-7.297 3.03c0 1.555 1.064 2.851 2.564 3.14q.102.019.206.018l7.897.028c1.446-.152 2.666-1.52 2.666-3.186 0-1.542-1.044-2.828-2.345-3.132a.07.07 0 0 1-.055-.068C12.266 4.37 10.356 2.4 8 2.4c-2.357 0-4.267 1.97-4.267 4.267v.048a.06.06 0 0 1-.045.059c-1.39.364-2.355 1.61-2.355 3.093"></path></svg>
          </button>
          <button class="icon-btn" title="Закрыть" on:click={closePreview}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="#fff" stroke-width="1.3" stroke-linecap="round"></path></svg>
          </button>
        </span>
      </div>
      <div class="pv-body" class:center={pv.kind !== 'file' || !!pvNote || pv.busy} bind:this={pvBody}
           on:scroll={pvScroll} on:wheel={pvTouched} on:touchstart={pvTouched} on:pointerdown={pvTouched}>
        {#if pv.kind === 'file'}
          {#if pv.busy}
            <div class="pv-note">Открываем…</div>
          {:else if pvEntries.length}
            <div class="zip-head">В архиве записей: {pvEntries.length}{#if pvUnpack} · в распакованном виде {sizeText(pvUnpack)}{/if}{#if pvPart} · перечень длинный, показаны первые{/if}</div>
            {#each pvEntries as e (e.name)}
              <div class="zip-row" class:on={e.name === pvTab} role="button" tabindex="0"
                   on:click={() => openEntry(e.name)} on:keydown={(ev) => (ev.key === 'Enter' ? openEntry(e.name) : null)}>
                <span class="zip-ext">{extOf({ filename: e.name }).toUpperCase().slice(0, 4) || 'ФАЙЛ'}</span>
                <span class="zip-name" title={e.name}>{e.name}</span>
                <span class="zip-size">{sizeText(e.size)}</span>
                <button class="icon-btn small" title="Скачать запись" on:click|stopPropagation={() => entryDownload(e.name)}>
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                </button>
              </div>
            {/each}
            {#if pvText}<pre class="code-view">{pvText}</pre>{/if}
          {:else if pvText}
            <pre class="code-view">{pvText}</pre>
            {#if pvMore}
              <div class="mini" style="margin:8px 10px 4px">
                Прогружено {sizeText(pvMore)}{#if pvSize} из {sizeText(pvSize)}{/if}{#if pv.moreBusy} · догружаем…{:else} · дальше подгрузится само при прокрутке вниз{/if}
              </div>
              <button class="chip" style="margin:6px 8px 10px" on:click={loadMoreText} disabled={pv.moreBusy}>
                {pv.moreBusy ? 'Догружаем…' : 'Показать продолжение'}
              </button>
            {:else if pvSize}
              <div class="mini" style="margin:8px 10px 10px">Показан весь файл: {sizeText(pvSize)} · конец файла</div>
            {/if}
          {:else if pvNote}
            <div class="pv-note">{pvNote}</div>
          {/if}
        {:else if pv.busy}
          <div class="pv-note">Открываем…</div>
        {:else if !pv.link}
          <div class="pv-note">{pvNote || 'Служба не дала предпросмотр для этого файла. Скачать его можно кнопкой вверху.'}</div>
        {:else if pv.kind === 'pdf'}
          <iframe class="pv-doc" src={pv.link} title={pvName()}></iframe>
        {:else if pv.kind === 'video'}
          <video class="pv-media" src={pv.link} controls autoplay playsinline></video>
        {:else if pv.kind === 'audio'}
          <audio class="pv-audio" src={pv.link} controls autoplay></audio>
        {:else}
          <img class="pv-media" src={pv.link} alt={pvName()} on:error={pvMediaError} />
        {/if}
      </div>
      {#if pv.items.length > 1}
        <button class="pv-nav left" on:click={() => pvStep(-1)} title="Предыдущий (←)">‹</button>
        <button class="pv-nav right" on:click={() => pvStep(1)} title="Следующий (→)">›</button>
      {/if}
    </aside>
    {/key}
  {/if}

  {#if svOpen}
    <div class="step-view" role="presentation" on:click={() => (svOpen = false)}>
      <div class="sv-box" role="dialog" aria-modal="true" aria-label={svTitle} on:click|stopPropagation>
        <div class="sv-bar">
          <span class="sv-title" title={svTitle}>{svTitle}</span>
          <button class="icon-btn" title="Закрыть" on:click={() => (svOpen = false)}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="#fff" stroke-width="1.3" stroke-linecap="round"></path></svg>
          </button>
        </div>
        <pre class="sv-code">{svText}</pre>
      </div>
    </div>
  {/if}
</div>
