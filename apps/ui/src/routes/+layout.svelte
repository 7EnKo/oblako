<script>
  import { run, stopPropagation, preventDefault } from 'svelte/legacy';

  /* Оболочка приложения: боковая панель, шапка и общее окно показа файла.
     Раньше всё это лежало в App.svelte вместе с разбором адреса «#/…».
     Теперь разделы — отдельные страницы SvelteKit, а оболочка остаётся
     общим слоем: она не пересобирается при переходах. */
  import { onMount } from 'svelte';
  import { page } from '$app/stores';
  import { goto, afterNavigate } from '$app/navigation';
  import { base } from '$app/paths';
  import * as api from '../lib/api.js';
  import { humanSize } from '../lib/format.js';
  import { chatNav, msgNav, wipeSnapshots } from '../lib/store.js';
  import { viewer, demoFrom, openDir, openSearch, openItem, hideViewer, showViewer, closeViewer } from '../lib/nav.js';
  import * as accounts from '../lib/accounts.js';
  import '../app.css';
  /**
   * @typedef {Object} Props
   * @property {import('svelte').Snippet} [children]
   */

  /** @type {Props} */
  let { children } = $props();

  /* Чистим снимки бесед от прошлых сборок до первой отрисовки. */
  try { wipeSnapshots(); } catch (e) { /* необязательно */ }

  let me = $state(null);
  let navOpen = $state(false);
  /* Панель слева — это ещё и прокручиваемый список бесед. Когда прокрутка
     доходит до низа, сразу просим следующую страницу: на телефоне палец
     упирается в низ раньше, чем человек успевает найти кнопку. */
  let sideEl = $state(null);
  function onSideScroll() {
    const el = sideEl;
    const nav = $chatNav;
    if (!el || !nav || !nav.more || nav.busy) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 160) {
      try { nav.loadMore(); } catch (e) { /* сторона панели сама повторит попытку */ }
    }
  }
  /* Беседа ИИ-агента, которую держим открытой при переходах по разделам. */
  let aiChat = $state('');
  /* Заходили ли уже на ИИ-агента: собираем его только после первого захода,
     чтобы на других разделах он не заводил пустую беседу. Сборка приходит
     отдельным куском — на остальных разделах её не загружаем. */
  let aiSeen = $state(false);
  let AiComp = $state(null);
  /* Окно показа файла весит больше всего остального: разбор документов, показ
     PDF и подсветка кода. Собираем его отдельным куском при первом открытии
     файла, чтобы на остальных разделах он не загружался. */
  let FvComp = $state(null);
  let fvSeen = $state(false);
  /* Панель истории просмотра — для случая, когда ни один файл ещё не открыт. */
  let HComp = $state(null);
  let query = $state('');



  function loadViewer() {
    fvSeen = true;
    import('../views/FileView.svelte')
      .then((m) => { FvComp = m.default; })
      .catch(() => { FvComp = null; });
    import('../views/HistoryPanel.svelte')
      .then((m) => { HComp = m.default; })
      .catch(() => { HComp = null; });
  }

  function loadAi() {
    aiSeen = true;
    import('../views/Ai.svelte')
      .then((m) => { AiComp = m.default; })
      .catch(() => { AiComp = null; });
  }

  /* Крестики удаления у бесед: их показ включается отдельной кнопкой рядом
     с «+». Сама кнопка ничего не удаляет — только показывает и снова прячет
     крестики. Выбор помним, чтобы он не сбрасывался при обновлении. */
  let delShow = $state(false);
  try { delShow = localStorage.getItem('ai.chats.crosses') === '1'; } catch (e) { delShow = false; }
  function toggleDel() {
    delShow = !delShow;
    try { localStorage.setItem('ai.chats.crosses', delShow ? '1' : '0'); } catch (e) { /* необязательно */ }
  }

  /* Аккаунты: список, выбор и добавление нового. Наборы печенек лежат на
     сервере, страница держит только пометку выбранного — поэтому смена
     происходит сразу и без повторного входа. */
  let acctOpen = $state(false);
  let acctList = $state([]);
  /* Счётчики занятого места по аккаунтам: берём по разу на открытие списка. */
  let acctQuota = $state({});
  let acctQBusy = $state(false);
  /* Куда поставить список аккаунтов: под иконкой в левой панели. */
  let acctAt = $state({ left: 0, top: 0 });
  let acctPick = $state(accounts.currentPick());
  let acctForm = $state(false);
  let acctLabel = $state('');
  let acctCookie = $state('');
  let acctErr = $state('');
  let acctBusy = $state(false);

  async function loadAccts() {
    try {
      const d = await accounts.list();
      acctList = d.accounts || [];
      if (!acctPick) acctPick = d.active || (acctList[0] ? acctList[0].id : '');
    } catch (e) { /* покажем, что список не пришёл */ }
  }

  function toggleAccts(e) {
    acctOpen = !acctOpen;
    if (!acctOpen) return;
    acctErr = '';
    /* Ставим список под самой иконкой: панель слева прокручивается, и место
       на экране — единственный способ не дать списку обрезаться. */
    try {
      const r = e.currentTarget.getBoundingClientRect();
      acctAt = { left: Math.round(r.left), top: Math.round(r.bottom + 8) };
    } catch (err) { /* оставим место прежним */ }
    loadAccts();
    loadQuotas();
  }

  /* Сколько занято у каждого аккаунта. Обновляем один раз — при открытии.
     Итог кладём в память прямо в обработчике: так показ точно обновится. */
  function loadQuotas() {
    acctQBusy = true;
    accounts.quotas()
      .then((q) => { acctQuota = q || {}; acctQBusy = false; })
      .catch(() => { acctQuota = {}; acctQBusy = false; });
  }

  function acctUsed(id) {
    const q = acctQuota[String(id)];
    return q && q.total ? humanSize(q.used) + ' из ' + humanSize(q.total) : '';
  }

  function acctPct(id) {
    const q = acctQuota[String(id)];
    return q && q.total ? Math.min(100, Math.round((q.used / q.total) * 100)) : 0;
  }

  function pickAcct(id) {
    if (String(id) === String(acctPick)) { acctOpen = false; return; }
    acctPick = String(id);
    accounts.switchTo(id);
  }

  async function saveAcct() {
    acctErr = '';
    const cookie = acctCookie.trim();
    if (!cookie) { acctErr = 'Вставьте строку печенек аккаунта.'; return; }
    acctBusy = true;
    try {
      await accounts.add(acctLabel.trim() || 'Аккаунт', cookie);
      acctLabel = '';
      acctCookie = '';
      acctForm = false;
      await loadAccts();
    } catch (e) { acctErr = (e && e.message) || 'Не получилось добавить аккаунт.'; }
    acctBusy = false;
  }

  async function delAcct() {
    if (!acctPick) return;
    acctBusy = true;
    acctErr = '';
    try { await accounts.remove(acctPick); await loadAccts(); }
    catch (e) { acctErr = (e && e.message) || 'Не получилось убрать аккаунт.'; }
    acctBusy = false;
  }

  function openLogin() {
    acctOpen = false;
    /* Вход открываем своей страницей: наружу браузер не уводим. */
    window.open('/main', '_blank', 'noopener');
  }

  const demoFolders = ['Видео', 'Фото', 'Документы', 'Музыка', 'Архивы'];

  function submitSearch() {
    const q = query.trim();
    if (q) { navOpen = false; openSearch(q); }
  }

  /* Страховка от замирания окна. Если во время перерисовки что-то сломалось,
     показ перестаёт обновляться: нажатия срабатывают, а на экране ничего не
     меняется — после перезагрузки их «догоняет». Сбой записываем для разбора,
     отправляем в журнал сайта и показываем простую полоску с кнопкой
     «Обновить», нарисованную мимо общего показа (он в этот момент мёртв). */
  function crashStore(rec) {
    try {
      const rec2 = JSON.parse(localStorage.getItem('tb.crash') || '[]');
      rec2.push(rec);
      localStorage.setItem('tb.crash', JSON.stringify(rec2.slice(-20)));
    } catch (e) { /* необязательно */ }
  }

  function lastCrash() {
    try {
      const rec = JSON.parse(localStorage.getItem('tb.crash') || '[]');
      return rec.length ? rec[rec.length - 1] : null;
    } catch (e) { return null; }
  }

  /* Запись уходит в журнал сайта: по ней видно причину без захода в консоль.
     Отправляем каждую ровно один раз. */
  function crashSend(rec) {
    if (!rec || !rec.at) return;
    try {
      if (Number(localStorage.getItem('tb.crash.sent') || 0) >= rec.at) return;
      localStorage.setItem('tb.crash.sent', String(rec.at));
    } catch (e) { /* необязательно */ }
    try {
      const q = '/cloud/__crash?v=' + encodeURIComponent(rec.ver || '') +
        '&text=' + encodeURIComponent(String(rec.text || '').slice(0, 1600)) +
        '&ctx=' + encodeURIComponent(String(rec.ctx || '').slice(0, 400));
      fetch(q, { method: 'GET', credentials: 'same-origin' }).catch(() => {});
    } catch (e) { /* необязательно */ }
  }

  /* Показывали ли уже эту запись: одну и ту же беду не выводим при каждом
     обновлении страницы. */
  function crashShown(at) {
    try {
      const rec2 = JSON.parse(localStorage.getItem('tb.crash') || '[]');
      let hit = false;
      rec2.forEach((r) => { if (r && Number(r.at) === Number(at) && !r.shown) { r.shown = true; hit = true; } });
      if (hit) localStorage.setItem('tb.crash', JSON.stringify(rec2));
    } catch (e) { /* необязательно */ }
  }

  /* Чужая беда, а не сбой окна: прерванный запрос (перезагрузка, уход со
     страницы, смена беседы) или обрыв сети. Такое бывает при обычной работе —
     если считать это сбоем, памятка висела бы при каждом обновлении. */
  function softCrash(text, name) {
    const t = String(text || '');
    const n = String(name || '');
    if (n === 'AbortError' || n === 'NetworkError') return true;
    return /aborted|abort|Failed to fetch|Load failed|NetworkError|ERR_NETWORK|ERR_ABORTED/i.test(t);
  }

  /* Короткая строка о сбое — её же показываем на полоске. */
  function crashLine(rec) {
    const t = String((rec && rec.text) || 'сбой').split('\n')[0];
    return t.length > 200 ? t.slice(0, 200) + '…' : t;
  }

  function crashStrip(rec) {
    if (document.getElementById('tb-crash')) return;
    try {
      const box = document.createElement('div');
      box.id = 'tb-crash';
      box.setAttribute('style', 'position:fixed;left:12px;bottom:12px;z-index:9999;background:#1b2030;color:#dfe6f2;border:1px solid #3a445c;border-radius:10px;padding:10px 12px;font:13px/1.4 system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.45);max-width:420px');
      const t = document.createElement('div');
      t.textContent = 'Кажется, окно перестало обновляться. Обновите страницу — беседа не потеряется.';
      const why = document.createElement('div');
      why.setAttribute('style', 'margin-top:6px;color:#9aa7bd;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11.5px;word-break:break-word');
      why.textContent = (rec && rec.at ? 'Прошлый сбой: ' : 'Сбой: ') + crashLine(rec) + (rec && rec.ctx ? '  [' + rec.ctx + ']' : '');
      const row = document.createElement('div');
      row.setAttribute('style', 'display:flex;gap:8px;align-items:center;margin-top:8px');
      const btn = document.createElement('button');
      btn.textContent = 'Обновить';
      btn.setAttribute('style', 'background:#2b6cff;color:#fff;border:0;border-radius:8px;padding:6px 12px;font:inherit;cursor:pointer');
      btn.addEventListener('click', () => location.reload());
      const x = document.createElement('button');
      x.textContent = 'Скрыть';
      x.setAttribute('style', 'background:none;color:#9aa7bd;border:0;font:inherit;cursor:pointer;padding:6px 4px');
      x.addEventListener('click', () => { try { box.remove(); } catch (e) { /* уже убрана */ } });
      row.appendChild(btn);
      row.appendChild(x);
      box.appendChild(t);
      box.appendChild(why);
      box.appendChild(row);
      document.body.appendChild(box);
    } catch (e) { /* необязательно */ }
  }

  /* Коротко: где мы были и что делали в момент сбоя. */
  function crashCtx() {
    try {
      const n = $msgNav || {};
      const d = n.diag || {};
      return 'беседа=' + String(d.chat || '') + ' окно=' + document.title.replace(/[^0-9]/g, '') +
        ' ответ=' + (d.busy ? 'пишется' : 'нет') +
        (d.stream ? ' поток' : '') + (d.finish ? ' доделка' : '') +
        ' сообщений=' + String(d.msgs === undefined ? '?' : d.msgs) + ' путь=' + String(location.pathname || '').slice(0, 60);
    } catch (e) { return ''; }
  }

  function onCrash(ev) {
    const err = ev && (ev.error || ev.reason);
    /* Чужие беды (картинка не загрузилась, сеть отвалилась) не считаем. */
    if (!err || !(err instanceof Error)) return;
    const text = String(err.stack || err.message || 'сбой');
    /* Прерванный запрос и обрыв сети сбоем окна не считаем. */
    if (softCrash(text, err.name)) return;
    const rec = { at: Date.now(), ver: document.title.replace(/[^0-9]/g, ''), text: text.slice(0, 1600), ctx: crashCtx() };
    crashStore(rec);
    crashSend(rec);
    crashStrip(rec);
  }

  /* Беседа ИИ-агента пишет свой номер в хвост адреса («#/ai/…»): так её
     открывает сам агент. При перезагрузке берём номер оттуда — иначе вместо
     прежней беседы открылась бы пустая. Дальше адресом владеет агент, и
     подсказывать ему его же выбор не нужно. */
  function chatFromHash() {
    try {
      const h = String(location.hash || '');
      if (h.indexOf('#/ai/') !== 0) return '';
      return decodeURIComponent(h.slice(5)) || '';
    } catch (e) { return ''; }
  }

  onMount(() => {
    const fromHash = chatFromHash();
    if (fromHash && !aiChat) aiChat = fromHash;
    window.addEventListener('error', onCrash);
    window.addEventListener('unhandledrejection', onCrash);
    api.user().then((u) => (me = u)).catch(() => (me = null));
    loadAccts();
    /* Записи о сбоях прошлых сборок больше не показываем: после новой сборки
       они к делу не относятся (в журнал сайта они уже ушли). */
    const ver0 = document.title.replace(/[^0-9]/g, '');
    try {
      const all = JSON.parse(localStorage.getItem('tb.crash') || '[]');
      const keep = all.filter((r) => r && String(r.ver || '') === ver0);
      if (keep.length !== all.length) localStorage.setItem('tb.crash', JSON.stringify(keep));
    } catch (e) { /* необязательно */ }
    /* Сбой этой сборки показываем один раз: одну и ту же памятку при каждом
       обновлении страницы не выводим. */
    const prev = lastCrash();
    if (prev && !prev.shown && String(prev.ver || '') === ver0 && !softCrash(prev.text, '') && (Date.now() - Number(prev.at || 0)) < 60 * 60 * 1000) {
      crashSend(prev);
      crashShown(prev.at);
      crashStrip(prev);
    }
    const onDoc = () => { acctOpen = false; };
    window.addEventListener('click', onDoc);
    /* Нижняя граница окна на телефоне: адресная строка и панель браузера
       отнимают часть экрана, из-за чего поле ввода уезжало под них. Берём
       размеры у видимой части окна и отдаём раскладке две величины:
       --vvh — высота видимой части, --kb — сколько снизу закрыто. */
    const vv = window.visualViewport;
    const putVv = () => {
      const h = (vv && vv.height) ? Math.round(vv.height) : window.innerHeight;
      const hidden = vv ? Math.max(0, Math.round(window.innerHeight - (vv.height + vv.offsetTop))) : 0;
      document.documentElement.style.setProperty('--vvh', h + 'px');
      document.documentElement.style.setProperty('--kb', hidden + 'px');
    };
    putVv();
    const vvTimer = setInterval(putVv, 500);
    window.addEventListener('resize', putVv);
    window.addEventListener('orientationchange', putVv);
    if (vv) { vv.addEventListener('resize', putVv); vv.addEventListener('scroll', putVv); }
    return () => {
      window.removeEventListener('error', onCrash);
      window.removeEventListener('unhandledrejection', onCrash);
      window.removeEventListener('click', onDoc);
      clearInterval(vvTimer);
      window.removeEventListener('resize', putVv);
      window.removeEventListener('orientationchange', putVv);
      if (vv) { vv.removeEventListener('resize', putVv); vv.removeEventListener('scroll', putVv); }
    };
  });

  /* При переходе между разделами меню на узком экране закрываем — так же,
     как это делал прежний переход по «#/…». */
  afterNavigate(() => { navOpen = false; });
  /* Адрес без основы сайта: раздел узнаём по нему. */
  let path = $derived(($page.url.pathname || '/').replace(/\/+$/, '') || '/');
  let rel = $derived(base && path.indexOf(base) === 0 ? (path.slice(base.length) || '/') : path);
  let name =
    $derived(rel === '/favorites' ? 'favorites' :
    rel === '/trash' ? 'trash' :
    rel === '/convert' ? 'convert' :
    rel === '/gold' ? 'gold' :
    rel.indexOf('/search') === 0 ? 'search' :
    rel.indexOf('/share') === 0 ? 'share' :
    rel.indexOf('/ai') === 0 ? 'ai' : 'files');
  let route = $derived({ name });
  let demo = $derived(demoFrom($page.url));
  run(() => {
    api.setDemo(demo);
  });
  let initial = $derived((me && me.name ? me.name.trim().charAt(0) : '?').toUpperCase());
  /* Число бесед с верным словом: «последние 101 беседа», «последние 22 беседы», «последние 100 бесед». */
  function besedWord(n) {
    const a = Math.abs(Number(n) || 0) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return 'бесед';
    if (b === 1) return 'беседа';
    if (b >= 2 && b <= 4) return 'беседы';
    return 'бесед';
  }
  let isFiles = $derived(route.name === 'files');
  /* Разделы с файлами: только тут есть поиск и окно показа файла. */
  let fileCtx = $derived(route.name === 'files' || route.name === 'favorites' || route.name === 'search');
  /* Помним беседу, открытую у ИИ-агента, чтобы переходы по разделам её не сбрасывали. */
  run(() => {
    if (route.name === 'ai' && $page.params.chat) aiChat = $page.params.chat;
  });
  run(() => {
    if (route.name === 'ai' && !aiSeen) loadAi();
  });
  run(() => {
    if ($viewer && !fvSeen) loadViewer();
  });
</script>

<svelte:head>
  <title>Моё облако · v{__VER__} · сборка {__BUILD__}</title>
  <meta name="color-scheme" content="dark" />
</svelte:head>

<div class="shell" class:ai-route={route.name === 'ai'} class:bare={route.name === 'share'}>
  {#if route.name !== 'share'}
  <aside class="side" class:open={navOpen} bind:this={sideEl} onscroll={onSideScroll}>
    <div class="brand">
      <!-- Иконка выбора аккаунта: переехала сюда из шапки, на место облачка —
           рядом со словами «Моё облако». Список раскрывается под ней. -->
      <div class="acct">
        <button class="avatar" title={me ? me.name : 'Гость'} aria-haspopup="true" aria-expanded={acctOpen}
                onclick={stopPropagation(toggleAccts)}>{initial}</button>
      {#if acctOpen}
        <div class="acct-menu" style="left:{acctAt.left}px;top:{acctAt.top}px" onclick={stopPropagation(() => {})}>
          <div class="acct-cap">Аккаунты</div>
          {#each acctList as a (a.id)}
            <button class="acct-row" class:on={String(acctPick) === String(a.id)} onclick={() => pickAcct(a.id)}>
              <span class="acct-num">{a.id}</span>
              <span class="acct-txt">
                <span class="acct-name">{a.name || a.label || ('Аккаунт ' + a.id)}</span>
                {#if a.email}
                  <!-- Почта аккаунта: служба хранилища отдаёт её частично
                       скрытой, но и так видно, где чей вход. -->
                  <span class="acct-mail">{a.email}</span>
                {/if}
                <span class="acct-sub">{a.name && a.label ? a.label : (String(acctPick) === String(a.id) ? 'выбран' : 'нажмите, чтобы переключиться')}</span>
                <span class="acct-use">
                  {#if acctQuota[String(a.id)]}
                    <span class="u-bar"><span class="u-fill" style="width:{acctPct(a.id)}%"></span></span>
                    <span class="u-line">занято {acctUsed(a.id)}</span>
                  {:else if acctQBusy}
                    <span class="u-line">считаем место…</span>
                  {:else}
                    <span class="u-line">счётчик сейчас недоступен</span>
                  {/if}
                </span>
              </span>
            </button>
          {/each}
          {#if !acctList.length}
            <div class="acct-empty">Список аккаунтов не загрузился</div>
          {/if}
          <div class="acct-sep"></div>
          {#if acctForm}
            <div class="acct-form">
              <input class="acct-in" bind:value={acctLabel} placeholder="Название, например «Рабочий»" />
              <textarea class="acct-in" rows="3" bind:value={acctCookie}
                        placeholder="Строка печенек этого аккаунта: ndus=…; browserid=…; csrfToken=…"></textarea>
              {#if acctErr}<div class="acct-err">{acctErr}</div>{/if}
              <div class="acct-acts">
                <button class="btn primary" onclick={saveAcct} disabled={acctBusy}>Добавить</button>
                <button class="btn" onclick={() => { acctForm = false; acctErr = ''; }}>Отмена</button>
              </div>
              <div class="acct-hint">Войдите в нужный аккаунт на самом сайте, скопируйте его строку печенек и вставьте сюда — аккаунт появится в списке и станет доступен для переключения.</div>
            </div>
          {:else}
            <button class="acct-row" onclick={() => { acctForm = true; acctErr = ''; }}>
              <span class="acct-num">+</span>
              <span class="acct-txt">
                <span class="acct-name">Войти в новый аккаунт</span>
                <span class="acct-sub">добавить по строке печенек</span>
              </span>
            </button>
          {/if}
          <button class="acct-row" onclick={openLogin}>
            <span class="acct-num">↗</span>
            <span class="acct-txt">
              <span class="acct-name">Открыть сайт для входа</span>
              <span class="acct-sub">в новой вкладке</span>
            </span>
          </button>
          {#if acctList.length > 1}
            <button class="acct-row del" onclick={delAcct} disabled={acctBusy}>
              <span class="acct-num">×</span>
              <span class="acct-txt"><span class="acct-name">Убрать выбранный из списка</span></span>
            </button>
          {/if}
        </div>
      {/if}
      </div>
      <div>
        <div class="brand-name">Моё облако</div>
        <div class="brand-sub">свой быстрый вид</div>
      </div>
    </div>

    <div class="nav-label">Обзор</div>
    <a class="nav-item" class:on={isFiles} href={base + '/files'}>
      <span class="ico">🗂</span> Мои файлы
    </a>
    <a class="nav-item" class:on={route.name === 'favorites'} href={base + '/favorites'}>
      <span class="ico">★</span> Избранное <span class="tag">{demo ? 3 : ''}</span>
    </a>
    <a class="nav-item" class:on={route.name === 'trash'} href={base + '/trash'}>
      <span class="ico">🗑</span> Корзина
    </a>
    <a class="nav-item" class:on={route.name === 'ai'} href={base + '/ai'}>
      <span class="ico">✨</span> ИИ-агент
    </a>
    <a class="nav-item" class:on={route.name === 'convert'} href={base + '/convert'}>
      <span class="ico">🔁</span> Преобразовать
    </a>
    <a class="nav-item" class:on={route.name === 'gold'} href={base + '/gold'}>
      <span class="ico">🪙</span> Gold
    </a>

    {#if route.name === 'ai' && $msgNav}
      <button class="nav-item sub" class:on={$msgNav.open} onclick={$msgNav.toggle}>
        <span class="ico">💬</span> Мои сообщения
        {#if $msgNav.total}<span class="tag">{$msgNav.total}</span>{/if}
      </button>
    {/if}

    {#if route.name === 'ai' && $chatNav}
      <div class="nav-label chat-label">
        <span>Беседы</span>
        <span class="chat-tools">
          <button class="mini-btn tiny" class:on={delShow} aria-pressed={delShow}
                  title={delShow ? 'Скрыть крестики удаления у бесед' : 'Показать крестики удаления у бесед'}
                  onclick={stopPropagation(toggleDel)}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M2.6 4.4h10.8M6.5 4.4V3.2c0-.5.4-.9.9-.9h1.2c.5 0 .9.4.9.9v1.2M4 4.4l.6 8.4c0 .6.5 1 1 1h4.8c.5 0 1-.4 1-1L12 4.4"
                    stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"></path>
              <path d="M6.8 7v4.4M9.2 7v4.4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"></path>
            </svg>
          </button>
          <button class="mini-btn tiny" title="Новый диалог" onclick={$chatNav.create}>+</button>
        </span>
      </div>
      <div class="side-chats">
        {#each $chatNav.items as d (d.id)}
          <div class="side-chat" class:on={d.id === $chatNav.currentId} class:restored={d.restored} role="button" tabindex="0"
               onclick={() => $chatNav.pick(d.id)} onkeydown={(e) => (e.key === 'Enter' ? $chatNav.pick(d.id) : null)}>
            <span class="sc-text">
              <span class="sc-title">{d.title}</span>
              <span class="mini">{d.line}</span>
            </span>
            {#if delShow}
              <button class="x" title="Удалить диалог" onclick={(e) => $chatNav.remove(d.id, e)}>✕</button>
            {/if}
          </div>
        {/each}
        {#if $chatNav.more}
          <button class="mini-btn wide" disabled={$chatNav.busy} onclick={$chatNav.loadMore}
                  title="Показать следующие беседы из аккаунта">
            {$chatNav.busy ? 'Показываю ещё…' : 'Показать ещё беседы'}
          </button>
        {/if}
        {#if $chatNav.limit}
          <div class="chats-limit">Показаны последние {$chatNav.total} {besedWord($chatNav.total)} — глубже служба историю не отдаёт</div>
        {/if}
        {#if !$chatNav.items.length}
          <div class="ai-empty">Пока пусто. Нажмите «+», чтобы начать беседу.</div>
        {/if}
        {#if $chatNav.trash && $chatNav.trash.length}
          <div class="trash-head">
            <span>Корзина · {$chatNav.trash.length}</span>
            <button class="mini-btn tiny" title="Убрать все беседы из корзины"
                    onclick={stopPropagation(() => $chatNav.emptyTrash())}>Очистить</button>
          </div>
          {#each $chatNav.trash as t (t.chatId)}
            <div class="side-chat trashed" title="Вернуть беседу в основной список">
              <span class="sc-text">
                <span class="sc-title">{t.title}</span>
                <span class="mini">удалённая беседа</span>
              </span>
              <button class="x restore" title="Восстановить беседу"
                      onclick={(e) => { if (e && e.stopPropagation) e.stopPropagation(); $chatNav.restoreTrash(t.chatId, t.title); }}>↺</button>
            </div>
          {/each}
        {/if}
      </div>
    {/if}

    {#if demo}
      <div class="nav-label">Папки</div>
      {#each demoFolders as name}
        <button class="nav-item" onclick={() => openDir('/' + name)}>
          <span class="ico">📁</span> {name}
        </button>
      {/each}
    {/if}

    <div class="side-foot">
      {#if me}
        Аккаунт: {me.name}
      {:else}
        Гостевой вид. Чтобы увидеть свои файлы, войдите в аккаунт на сайте.
      {/if}
    </div>
  </aside>
  {/if}

  <div class="main">
    {#if route.name === 'share'}
      <!-- Общую ссылку открывают посторонние: ни бокового меню, ни строки
           поиска, ни кнопки меню на ней быть не должно. -->
    {:else if fileCtx}
      <header class="top">
        <button class="burger" onclick={() => (navOpen = !navOpen)} aria-label="Меню">☰</button>
        <form class="search" onsubmit={preventDefault(submitSearch)}>
          <span aria-hidden="true">🔍</span>
          <input bind:value={query} placeholder="Поиск по файлам и папкам…" aria-label="Поиск" />
        </form>
      </header>
    {:else}
      <!-- На других разделах строки шапки нет: на узком экране тут остаётся
           только кнопка меню, а беседа занимает освободившееся место. -->
      <header class="top slim">
        <button class="burger" onclick={() => (navOpen = !navOpen)} aria-label="Меню">☰</button>
      </header>
    {/if}

    <div class="body" class:ai-body={route.name === 'ai'}>
      {#if demo}
        <div class="demo-flag">Это предпросмотр вида на примерных данных. Размеры, имена и папки выдуманы — ваши файлы тут не показываются.</div>
      {/if}

      <!-- Здесь рисуется раздел: файлы, поиск, избранное, корзина,
           преобразование или общая ссылка. -->
      {@render children?.()}

      <!-- ИИ-агент остаётся на странице, когда уходим в другой раздел: уезжает
           за край экрана, но не пересобирается. Поэтому беседа, открытые панели
           «Мои сообщения» и положение прокрутки сохраняются при возврате. -->
      {#if aiSeen && route.name !== 'share'}
        <div class="ai-pane" class:off={route.name !== 'ai'} aria-hidden={route.name !== 'ai'}>
          {#if AiComp}
            <AiComp {demo} chat={aiChat} />
          {/if}
        </div>
      {/if}

      {#if $viewer && fileCtx}
        {#if $viewer.history}
          <!-- История просмотра без открытого файла: панель с недавними. -->
          {#if HComp}
            <HComp hidden={$viewer.hidden}
                   on:hide={hideViewer}
                   on:show={showViewer}
                   on:close={closeViewer} />
          {/if}
        {:else if FvComp}
          <!-- Окно показа собирается заново на каждый файл: оно всё своё — и имя,
               и вид файла, и уже загруженное содержимое — читает один раз при
               открытии. Если оставить прежнее окно, следующий файл в нём уже не
               откроется. Свёрнутое окно не пересобираем: файл тот же. -->
          {#key $viewer.item}
            <FvComp item={$viewer.item} hidden={$viewer.hidden}
                    on:hide={hideViewer}
                    on:show={showViewer}
                    on:close={closeViewer}
                    on:open={(e) => openItem(e.detail.item, e.detail.dir)} />
          {/key}
        {/if}
      {/if}
    </div>
  </div>
</div>
