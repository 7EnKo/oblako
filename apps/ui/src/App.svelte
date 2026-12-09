<script>
  import { onMount } from 'svelte';
  import * as api from './lib/api.js';
  import { humanSize, join } from './lib/format.js';
  import { chatNav, msgNav } from './lib/store.js';
  import Files from './views/Files.svelte';
  import Search from './views/Search.svelte';
  import Ai from './views/Ai.svelte';
  import Share from './views/Share.svelte';
  import FileView from './views/FileView.svelte';
  import Convert from './views/Convert.svelte';
  import * as accounts from './lib/accounts.js';

  export let demo = false;
  api.setDemo(demo);

  let route = { name: 'files', arg: '/' };
  let me = null;
  let navOpen = false;
  /* Беседа ИИ-агента, которую держим открытой при переходах по разделам. */
  let aiChat = '';
  /* Заходили ли уже на ИИ-агента: собираем его только после первого захода,
     чтобы на других разделах он не заводил пустую беседу. */
  let aiSeen = false;
  /* Открытый для просмотра свой файл из облака. */
  let viewer = null;
  let query = '';

  /* Крестики удаления у бесед: их показ включается отдельной кнопкой рядом
     с «+». Сама кнопка ничего не удаляет — только показывает и снова прячет
     крестики. Выбор помним, чтобы он не сбрасывался при обновлении. */
  let delShow = false;
  try { delShow = localStorage.getItem('ai.chats.crosses') === '1'; } catch (e) { delShow = false; }
  function toggleDel() {
    delShow = !delShow;
    try { localStorage.setItem('ai.chats.crosses', delShow ? '1' : '0'); } catch (e) { /* необязательно */ }
  }

  /* Аккаунты: список, выбор и добавление нового. Наборы печенек лежат на
     сервере, страница держит только пометку выбранного — поэтому смена
     происходит сразу и без повторного входа. */
  let acctOpen = false;
  let acctList = [];
  /* Счётчики занятого места по аккаунтам: берём по разу на открытие списка. */
  let acctQuota = {};
  let acctQBusy = false;
  /* Куда поставить список аккаунтов: под иконкой в левой панели. */
  let acctAt = { left: 0, top: 0 };
  let acctPick = accounts.currentPick();
  let acctForm = false;
  let acctLabel = '';
  let acctCookie = '';
  let acctErr = '';
  let acctBusy = false;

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

  function readHash() {
    const h = location.hash || '#/';
    if (h.indexOf('#/search') === 0) {
      route = { name: 'search', arg: decodeURIComponent(h.slice(8)) };
    } else if (h.indexOf('#/favorites') === 0) {
      route = { name: 'favorites', arg: '' };
    } else if (h.indexOf('#/trash') === 0) {
      route = { name: 'trash', arg: '' };
    } else if (h.indexOf('#/ai') === 0) {
      const rest = h.slice(4).replace(/^\//, '');
      route = { name: 'ai', arg: rest ? decodeURIComponent(rest) : '' };
    } else if (h.indexOf('#/share') === 0) {
      route = { name: 'share', arg: h.slice(7).replace(/^[?]/, '') };
    } else if (h.indexOf('#/convert') === 0) {
      route = { name: 'convert', arg: '' };
    } else if (h.indexOf('#/files') === 0) {
      const rest = h.slice(7).replace(/^\//, '');
      route = { name: 'files', arg: rest ? decodeURIComponent(rest) : '/' };
    } else {
      route = { name: 'files', arg: '/' };
    }
  }

  function go(hash) {
    navOpen = false;
    if (location.hash === hash) readHash();
    else location.hash = hash;
  }

  function openDir(dir) { go('#/files/' + encodeURIComponent(dir)); }
  function openItem(item, dir) {
    if (item.isdir) openDir(join(dir, item.server_filename));
    else viewer = { item, dir, hidden: false };   /* файл открываем в окне показа */
  }

  function submitSearch() {
    const q = query.trim();
    if (q) go('#/search/' + encodeURIComponent(q));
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
        ' сообщений=' + String(d.msgs === undefined ? '?' : d.msgs) + ' путь=' + String(location.hash || '').slice(0, 60);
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

  onMount(() => {
    readHash();
    window.addEventListener('hashchange', readHash);
    window.addEventListener('error', onCrash);
    window.addEventListener('unhandledrejection', onCrash);
    api.user().then((u) => (me = u)).catch(() => (me = null));
    loadAccts();
    /* Если в прошлый раз окно уже сбоило — показываем, что именно, и отправляем
       запись в журнал сайта: тогда причину видно и без захода в консоль. */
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
    return () => {
      window.removeEventListener('hashchange', readHash);
      window.removeEventListener('error', onCrash);
      window.removeEventListener('unhandledrejection', onCrash);
      window.removeEventListener('click', onDoc);
    };
  });

  $: initial = (me && me.name ? me.name.trim().charAt(0) : '?').toUpperCase();
  $: isFiles = route.name === 'files';
  /* Разделы с файлами: только тут есть поиск и окно показа файла. */
  $: fileCtx = route.name === 'files' || route.name === 'favorites' || route.name === 'search';
  $: if (route.name === 'ai') aiSeen = true;
  /* Помним беседу, открытую у ИИ-агента, чтобы переходы по разделам её не сбрасывали. */
  $: if (route.name === 'ai' && route.arg) aiChat = route.arg;
</script>

<svelte:head>
  <title>Моё облако · v{__VER__} · сборка {__BUILD__}</title>
  <meta name="color-scheme" content="dark" />
</svelte:head>

<div class="shell">
  <aside class="side" class:open={navOpen}>
    <div class="brand">
      <!-- Иконка выбора аккаунта: переехала сюда из шапки, на место облачка —
           рядом со словами «Моё облако». Список раскрывается под ней. -->
      <div class="acct">
        <button class="avatar" title={me ? me.name : 'Гость'} aria-haspopup="true" aria-expanded={acctOpen}
                on:click|stopPropagation={toggleAccts}>{initial}</button>
      {#if acctOpen}
        <div class="acct-menu" style="left:{acctAt.left}px;top:{acctAt.top}px" on:click|stopPropagation={() => {}}>
          <div class="acct-cap">Аккаунты</div>
          {#each acctList as a (a.id)}
            <button class="acct-row" class:on={String(acctPick) === String(a.id)} on:click={() => pickAcct(a.id)}>
              <span class="acct-num">{a.id}</span>
              <span class="acct-txt">
                <span class="acct-name">{a.name || a.label || ('Аккаунт ' + a.id)}</span>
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
                <button class="btn primary" on:click={saveAcct} disabled={acctBusy}>Добавить</button>
                <button class="btn" on:click={() => { acctForm = false; acctErr = ''; }}>Отмена</button>
              </div>
              <div class="acct-hint">Войдите в нужный аккаунт на самом сайте, скопируйте его строку печенек и вставьте сюда — аккаунт появится в списке и станет доступен для переключения.</div>
            </div>
          {:else}
            <button class="acct-row" on:click={() => { acctForm = true; acctErr = ''; }}>
              <span class="acct-num">+</span>
              <span class="acct-txt">
                <span class="acct-name">Войти в новый аккаунт</span>
                <span class="acct-sub">добавить по строке печенек</span>
              </span>
            </button>
          {/if}
          <button class="acct-row" on:click={openLogin}>
            <span class="acct-num">↗</span>
            <span class="acct-txt">
              <span class="acct-name">Открыть сайт для входа</span>
              <span class="acct-sub">в новой вкладке</span>
            </span>
          </button>
          {#if acctList.length > 1}
            <button class="acct-row del" on:click={delAcct} disabled={acctBusy}>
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
    <button class="nav-item" class:on={isFiles} on:click={() => go('#/files/')}>
      <span class="ico">🗂</span> Мои файлы
    </button>
    <button class="nav-item" class:on={route.name === 'favorites'} on:click={() => go('#/favorites')}>
      <span class="ico">★</span> Избранное <span class="tag">{demo ? 3 : ''}</span>
    </button>
    <button class="nav-item" class:on={route.name === 'trash'} on:click={() => go('#/trash')}>
      <span class="ico">🗑</span> Корзина
    </button>
    <button class="nav-item" class:on={route.name === 'ai'} on:click={() => go('#/ai')}>
      <span class="ico">✨</span> ИИ-агент
    </button>
    <button class="nav-item" class:on={route.name === 'convert'} on:click={() => go('#/convert')}>
      <span class="ico">🔁</span> Преобразовать
    </button>

    {#if route.name === 'ai' && $msgNav}
      <button class="nav-item sub" class:on={$msgNav.open} on:click={$msgNav.toggle}>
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
                  on:click|stopPropagation={toggleDel}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M2.6 4.4h10.8M6.5 4.4V3.2c0-.5.4-.9.9-.9h1.2c.5 0 .9.4.9.9v1.2M4 4.4l.6 8.4c0 .6.5 1 1 1h4.8c.5 0 1-.4 1-1L12 4.4"
                    stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"></path>
              <path d="M6.8 7v4.4M9.2 7v4.4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"></path>
            </svg>
          </button>
          <button class="mini-btn tiny" title="Новый диалог" on:click={$chatNav.create}>+</button>
        </span>
      </div>
      <div class="side-chats">
        {#each $chatNav.items as d (d.id)}
          <div class="side-chat" class:on={d.id === $chatNav.currentId} role="button" tabindex="0"
               on:click={() => $chatNav.pick(d.id)} on:keydown={(e) => (e.key === 'Enter' ? $chatNav.pick(d.id) : null)}>
            <span class="sc-text">
              <span class="sc-title">{d.title}</span>
              <span class="mini">{d.line}</span>
            </span>
            {#if delShow}
              <button class="x" title="Удалить диалог" on:click={(e) => $chatNav.remove(d.id, e)}>✕</button>
            {/if}
          </div>
        {/each}
        {#if !$chatNav.items.length}
          <div class="ai-empty">Пока пусто. Нажмите «+», чтобы начать беседу.</div>
        {/if}
      </div>
    {/if}

    {#if demo}
      <div class="nav-label">Папки</div>
      {#each demoFolders as name}
        <button class="nav-item" on:click={() => openDir('/' + name)}>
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

  <div class="main">
    {#if fileCtx}
      <header class="top">
        <button class="burger" on:click={() => (navOpen = !navOpen)} aria-label="Меню">☰</button>
        <form class="search" on:submit|preventDefault={submitSearch}>
          <span aria-hidden="true">🔍</span>
          <input bind:value={query} placeholder="Поиск по файлам и папкам…" aria-label="Поиск" />
        </form>
      </header>
    {:else}
      <!-- На других разделах строки шапки нет: на узком экране тут остаётся
           только кнопка меню, а беседа занимает освободившееся место. -->
      <header class="top slim">
        <button class="burger" on:click={() => (navOpen = !navOpen)} aria-label="Меню">☰</button>
      </header>
    {/if}

    <div class="body" class:ai-body={route.name === 'ai'}>
      {#if demo}
        <div class="demo-flag">Это предпросмотр вида на примерных данных. Размеры, имена и папки выдуманы — ваши файлы тут не показываются.</div>
      {/if}

      {#if route.name === 'files'}
        <Files {demo} dir={route.arg} on:navigate={(e) => openDir(e.detail)} on:open={(e) => openItem(e.detail.item, e.detail.dir)} />
      {:else if route.name === 'favorites'}
        <Files {demo} favorites dir="/избранное" on:navigate={(e) => openDir(e.detail)} on:open={(e) => openItem(e.detail.item, e.detail.dir)} />
      {:else if route.name === 'trash'}
        <Files {demo} trash on:navigate={(e) => openDir(e.detail)} on:open={(e) => openItem(e.detail.item, e.detail.dir)} />
      {:else if route.name === 'search'}
        <Search key={route.arg} on:open={(e) => openItem(e.detail.item, e.detail.dir)} />
      {:else if route.name === 'convert'}
        <Convert {demo} />
      {:else if route.name === 'share'}
        <Share arg={route.arg} />
      {:else if route.name !== 'ai'}
        <Files {demo} dir="/" on:navigate={(e) => openDir(e.detail)} on:open={(e) => openItem(e.detail.item, e.detail.dir)} />
      {/if}

      <!-- ИИ-агент остаётся на странице, когда уходим в другой раздел: уезжает
           за край экрана, но не пересобирается. Поэтому беседа, открытые панели
           «Мои сообщения» и положение прокрутки сохраняются при возврате. -->
      {#if aiSeen}
        <div class="ai-pane" class:off={route.name !== 'ai'} aria-hidden={route.name !== 'ai'}>
          <Ai {demo} chat={aiChat} />
        </div>
      {/if}

      {#if viewer && fileCtx}
        <!-- Окно показа собирается заново на каждый файл: оно всё своё — и имя,
             и вид файла, и уже загруженное содержимое — читает один раз при
             открытии. Если оставить прежнее окно, следующий файл в нём уже не
             откроется. Свёрнутое окно не пересобираем: файл тот же. -->
        {#key viewer.item}
          <FileView item={viewer.item} hidden={viewer.hidden}
                    on:hide={() => (viewer = { item: viewer.item, dir: viewer.dir, hidden: true })}
                    on:show={() => (viewer = { item: viewer.item, dir: viewer.dir, hidden: false })}
                    on:close={() => (viewer = null)} />
        {/key}
      {/if}
    </div>
  </div>
</div>
