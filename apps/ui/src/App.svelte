<script>
  import { onMount } from 'svelte';
  import * as api from './lib/api.js';
  import { humanSize, join } from './lib/format.js';
  import { chatNav, msgNav } from './lib/store.js';
  import Files from './views/Files.svelte';
  import Search from './views/Search.svelte';
  import Ai from './views/Ai.svelte';
  import Share from './views/Share.svelte';
  import * as accounts from './lib/accounts.js';

  export let demo = false;
  api.setDemo(demo);

  let route = { name: 'files', arg: '/' };
  let me = null;
  let quo = null;
  let navOpen = false;
  let query = '';

  /* Аккаунты: список, выбор и добавление нового. Наборы печенек лежат на
     сервере, страница держит только пометку выбранного — поэтому смена
     происходит сразу и без повторного входа. */
  let acctOpen = false;
  let acctList = [];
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

  function toggleAccts() {
    acctOpen = !acctOpen;
    if (acctOpen) { acctErr = ''; loadAccts(); }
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
    } else if (h.indexOf('#/ai') === 0) {
      const rest = h.slice(4).replace(/^\//, '');
      route = { name: 'ai', arg: rest ? decodeURIComponent(rest) : '' };
    } else if (h.indexOf('#/share') === 0) {
      route = { name: 'share', arg: h.slice(7).replace(/^[?]/, '') };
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
  }

  function submitSearch() {
    const q = query.trim();
    if (q) go('#/search/' + encodeURIComponent(q));
  }

  onMount(() => {
    readHash();
    window.addEventListener('hashchange', readHash);
    api.user().then((u) => (me = u)).catch(() => (me = null));
    api.quota().then((q) => (quo = q)).catch(() => (quo = null));
    loadAccts();
    const onDoc = () => { acctOpen = false; };
    window.addEventListener('click', onDoc);
    return () => { window.removeEventListener('hashchange', readHash); window.removeEventListener('click', onDoc); };
  });

  $: usedPct = quo && quo.total ? Math.min(100, Math.round((quo.used / quo.total) * 100)) : 0;
  $: initial = (me && me.name ? me.name.trim().charAt(0) : '?').toUpperCase();
  $: isFiles = route.name === 'files';
</script>

<svelte:head>
  <title>Моё облако · сборка 95</title>
  <meta name="color-scheme" content="dark" />
</svelte:head>

<div class="shell">
  <aside class="side" class:open={navOpen}>
    <div class="brand">
      <div class="brand-mark">☁</div>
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
    <button class="nav-item" class:on={route.name === 'ai'} on:click={() => go('#/ai')}>
      <span class="ico">✨</span> ИИ-агент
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
        <button class="mini-btn tiny" title="Новый диалог" on:click={$chatNav.create}>+</button>
      </div>
      <div class="side-chats">
        {#each $chatNav.items as d (d.id)}
          <div class="side-chat" class:on={d.id === $chatNav.currentId} role="button" tabindex="0"
               on:click={() => $chatNav.pick(d.id)} on:keydown={(e) => (e.key === 'Enter' ? $chatNav.pick(d.id) : null)}>
            <span class="sc-text">
              <span class="sc-title">{d.title}</span>
              <span class="mini">{d.line}</span>
            </span>
            {#if d.st}
              <span class="sc-dot {d.st}" title={d.stTitle} aria-label={d.stTitle}></span>
            {/if}
            <button class="x" title="Удалить диалог" on:click={(e) => $chatNav.remove(d.id, e)}>✕</button>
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
    <header class="top">
      <button class="burger" on:click={() => (navOpen = !navOpen)} aria-label="Меню">☰</button>
      <form class="search" on:submit|preventDefault={submitSearch}>
        <span aria-hidden="true">🔍</span>
        <input bind:value={query} placeholder="Поиск по файлам и папкам…" aria-label="Поиск" />
      </form>
      <div class="user">
        {#if quo}
          <div class="quota">
            <div class="quota-cap">
              <span>{humanSize(quo.used)} занято</span>
              <span>из {humanSize(quo.total)}</span>
            </div>
            <div class="quota-bar"><div class="quota-fill" style="width:{usedPct}%"></div></div>
          </div>
        {/if}
        <div class="acct">
          <button class="avatar" title={me ? me.name : 'Гость'} aria-haspopup="true" aria-expanded={acctOpen}
                  on:click|stopPropagation={toggleAccts}>{initial}</button>
          {#if acctOpen}
            <div class="acct-menu" on:click|stopPropagation={() => {}}>
              <div class="acct-cap">Аккаунты</div>
              {#each acctList as a (a.id)}
                <button class="acct-row" class:on={String(acctPick) === String(a.id)} on:click={() => pickAcct(a.id)}>
                  <span class="acct-num">{a.id}</span>
                  <span class="acct-txt">
                    <span class="acct-name">{a.name || a.label || ('Аккаунт ' + a.id)}</span>
                    <span class="acct-sub">{a.name && a.label ? a.label : (String(acctPick) === String(a.id) ? 'выбран' : 'нажмите, чтобы переключиться')}</span>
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
        {#if !me && !demo}
          <a class="chip" href="#/files">Войти</a>
        {/if}
      </div>
    </header>

    <div class="body" class:ai-body={route.name === 'ai'}>
      {#if demo}
        <div class="demo-flag">Это предпросмотр вида на примерных данных. Размеры, имена и папки выдуманы — ваши файлы тут не показываются.</div>
      {/if}

      {#if route.name === 'files'}
        <Files {demo} dir={route.arg} on:navigate={(e) => openDir(e.detail)} on:open={(e) => openItem(e.detail.item, e.detail.dir)} />
      {:else if route.name === 'favorites'}
        <Files {demo} favorites dir="/избранное" on:navigate={(e) => openDir(e.detail)} on:open={(e) => openItem(e.detail.item, e.detail.dir)} />
      {:else if route.name === 'search'}
        <Search key={route.arg} on:open={(e) => openItem(e.detail.item, e.detail.dir)} />
      {:else if route.name === 'ai'}
        <Ai {demo} chat={route.arg} />
      {:else if route.name === 'share'}
        <Share arg={route.arg} />
      {:else}
        <Files {demo} dir="/" on:navigate={(e) => openDir(e.detail)} on:open={(e) => openItem(e.detail.item, e.detail.dir)} />
      {/if}
    </div>
  </div>
</div>
