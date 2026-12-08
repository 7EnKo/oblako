<script>
  import { createEventDispatcher } from 'svelte';
  import * as api from '../lib/api.js';
  import { downloadOwn } from '../lib/savefile.js';
  import { humanSize, humanDate, kindOf, chain, plural } from '../lib/format.js';

  export let dir = '/';
  export let demo = false;
  export let favorites = false;

  const dispatch = createEventDispatcher();

  let items = [];
  let loading = true;
  let error = '';
  let notice = '';
  let view = 'tiles';
  let sort = 'time';
  let asc = false;
  let picked = [];
  /* Размер плиток: чем меньше карточек в ряду, тем крупнее каждая. Ширина
     ряда и высота превью задаются двумя числами — [ширина, высота]. */
  const TILE = { s: [132, 88], m: [178, 112], l: [244, 152] };
  let tileSize = 'm';
  try { const v = localStorage.getItem('tb.tiles'); if (v && TILE[v]) tileSize = v; } catch (e) { /* обычный размер */ }
  function setTile(s) {
    tileSize = s;
    try { localStorage.setItem('tb.tiles', s); } catch (e) { /* необязательно */ }
  }
  $: tileVars = '--tile-min:' + TILE[tileSize][0] + 'px;--tile-thumb:' + TILE[tileSize][1] + 'px';
  /* У некоторых файлов уменьшенной копии на стороне службы нет вовсе (мелкие
     тексты, часть картинок). Такую плитку показываем значком, а не пустым
     серым прямоугольником. */
  let noThumb = {};

  async function load() {
    loading = true;
    error = '';
    notice = '';
    picked = [];
    try {
      items = favorites ? await api.favorites() : await api.list(dir);
    } catch (e) {
      error = e && e.message ? e.message : 'Не удалось получить список';
      items = [];
    }
    loading = false;
  }

  $: if (dir || favorites) load();

  $: shown = sortItems(items, sort, asc);
  $: crumbs = chain(dir);
  $: title = favorites ? 'Избранное' : (crumbs[crumbs.length - 1].name === 'Мои файлы' ? 'Мои файлы' : crumbs[crumbs.length - 1].name);
  $: folders = items.filter((i) => i.isdir).length;
  $: filesN = items.length - folders;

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

  function toggle(item) {
    const i = picked.indexOf(item.fs_id);
    if (i === -1) picked = picked.concat(item.fs_id);
    else picked = picked.filter((x) => x !== item.fs_id);
  }
  const isPicked = (item) => picked.indexOf(item.fs_id) !== -1;

  function act(item) {
    if (item.isdir) dispatch('navigate', dir + (dir.endsWith('/') ? '' : '/') + item.server_filename);
    else dispatch('open', { item, dir });
  }

  /* Скачивание ведём своей стороной: адрес службы наружу не отдаём. Общий
     способ — тот же, что в беседе (lib/savefile.js): файл уходит в загрузки
     одним готовым файлом, с именем и расширением, без новой вкладки. */
  async function download(item) {
    notice = '';
    if (demo) { notice = 'В предпросмотре скачивание отключено — здесь только вид интерфейса.'; return; }
    await downloadOwn(item, { say: (m) => { notice = m; } });
  }

  async function downloadPicked() {
    if (demo) { notice = 'В предпросмотре скачивание отключено — здесь только вид интерфейса.'; return; }
    const first = items.find((i) => i.fs_id === picked[0]);
    if (first) await download(first);
    picked = [];
  }

  /* «Поделиться»: наш сервер выдаёт публичную ссылку, а открывается она уже
     без пароля сайта. На самой странице есть предпросмотр и кнопка «Скачать»,
     с которой тоже можно скопировать прямой адрес файла. */
  async function share(item) {
    notice = '';
    if (demo) { notice = 'В предпросмотре «Поделиться» отключено — здесь только вид интерфейса.'; return; }
    if (!item || !item.fs_id) { notice = 'У этого файла нет ссылки, которой можно поделиться.'; return; }
    notice = 'Готовим ссылку…';
    try {
      const s = await api.shareLink({ doc_id: item.fs_id, filename: item.server_filename, size: item.size });
      if (!s || !s.url) { notice = 'Ссылку собрать не вышло.'; return; }
      let on = false;
      try { await navigator.clipboard.writeText(s.url); on = true; } catch (e) { on = false; }
      notice = (on ? 'Ссылка скопирована: ' : 'Ссылка: ') + s.url;
      try { window.open(s.url, '_blank', 'noopener'); } catch (e) { /* вкладку мог заслонить запрет всплывающих окон — ссылка уже скопирована */ }
    } catch (e) {
      notice = (e && e.message) ? e.message : 'Поделиться не получилось.';
    }
  }

  function setSort(by) { if (sort === by) asc = !asc; else { sort = by; asc = false; } }

  function sizeOf(item) { return item.isdir ? '' : humanSize(item.size); }
</script>

{#if !favorites && crumbs.length > 1}
  <nav class="crumbs">
    {#each crumbs as c, i}
      {#if i > 0}<span class="sep">›</span>{/if}
      {#if i === crumbs.length - 1}
        <span class="now">{c.name}</span>
      {:else}
        <button on:click={() => dispatch('navigate', c.path)}>{c.name}</button>
      {/if}
    {/each}
  </nav>
{/if}

<div class="bar">
  <h1>{title}</h1>
  <span class="chip">{folders} {plural(folders, 'папка', 'папки', 'папок')} · {filesN} {plural(filesN, 'файл', 'файла', 'файлов')}</span>
  {#if !error}
  <button class="chip" class:on={sort === 'time'} on:click={() => setSort('time')}>по дате {sort === 'time' ? (asc ? '↑' : '↓') : ''}</button>
  <button class="chip" class:on={sort === 'name'} on:click={() => setSort('name')}>по имени {sort === 'name' ? (asc ? '↑' : '↓') : ''}</button>
  <button class="chip" class:on={sort === 'size'} on:click={() => setSort('size')}>по размеру {sort === 'size' ? (asc ? '↑' : '↓') : ''}</button>
  <button class="chip" class:on={view === 'tiles'} on:click={() => (view = 'tiles')}>плитки</button>
  <button class="chip" class:on={view === 'list'} on:click={() => (view = 'list')}>список</button>
  {#if view === 'tiles'}
    <button class="chip" class:on={tileSize === 's'} on:click={() => setTile('s')}
            title="Больше карточек в ряду — каждая мельче">мелкие</button>
    <button class="chip" class:on={tileSize === 'm'} on:click={() => setTile('m')}
            title="Обычный размер карточек">обычные</button>
    <button class="chip" class:on={tileSize === 'l'} on:click={() => setTile('l')}
            title="Меньше карточек в ряду — каждая крупнее">крупные</button>
  {/if}
  {/if}
</div>

{#if error}
  <div class="err">{error}</div>
{/if}
{#if notice}
  <div class="demo-flag">{notice}</div>
{/if}

{#if loading}
  <div class="grid" style="{tileVars}">
    {#each [1, 2, 3, 4, 5, 6, 7, 8] as s (s)}
      <div class="skeleton"></div>
    {/each}
  </div>
{:else if items.length === 0 && !error}
  <div class="note">
    <h3>Здесь пока пусто</h3>
    <p>В этой папке нет файлов. Пользуйтесь поиском сверху или загляните в другую папку.</p>
  </div>
{:else if view === 'tiles'}
  <div class="grid" style="{tileVars}">
    {#each shown as item (item.fs_id)}
      {@const k = kindOf(item)}
      <div class="tile" class:on={isPicked(item)}>
        <div class="t-top">
          <button class="thumb" on:click={() => act(item)} title={item.server_filename}>
          {#if item.thumbs && item.thumbs.url1 && !item.isdir && !noThumb[item.fs_id]}
            <img src={api.toLocal(item.thumbs.url1)} alt={item.server_filename} loading="lazy"
                 on:error={() => (noThumb = { ...noThumb, [item.fs_id]: true })} />
          {:else}
            <div class="ico-box {k.cls}" style="width:46px;height:46px;font-size:13px;border-radius:12px">
              {item.isdir ? '📁' : (k.ext ? k.ext.slice(0, 4).toUpperCase() : 'ФАЙЛ')}
            </div>
          {/if}
          {#if !item.isdir}<span class="badge">{k.label}</span>{/if}
          </button>

          <!-- Кнопки лежат на самом превью и появляются при наведении — как в
               беседе: только знак, без подписи, полупрозрачный фон. -->
          <div class="t-act">
            <button class="t-btn" title="Открыть" on:click={() => act(item)}>↗</button>
            {#if !item.isdir}
              <button class="t-btn" title="Скачать" on:click={() => download(item)}>↓</button>
              <button class="t-btn" title="Поделиться — получить ссылку, открывается без пароля сайта" on:click={() => share(item)}>⇪</button>
              <button class="t-btn" class:on={isPicked(item)} title={isPicked(item) ? 'Отметка выбрана — снять отметку' : 'Отметить файл для общего действия'}
                      on:click={() => toggle(item)}>{isPicked(item) ? '✓' : '＋'}</button>
            {/if}
          </div>
        </div>

        <div class="f-name">{item.server_filename}</div>

        <div class="f-meta">
          <span>{item.isdir ? 'папка' : sizeOf(item)}</span>
          <span>{humanDate(item.server_ctime).slice(0, 10)}</span>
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
      <span class="h-date">Изменён</span>
      <span></span>
    </div>
    {#each shown as item (item.fs_id)}
      {@const k = kindOf(item)}
      <div class="row" class:on={isPicked(item)}>
        <input type="checkbox" checked={isPicked(item)} on:change={() => toggle(item)} aria-label="Выбрать" />
        <button class="r-name" on:click={() => act(item)} title={item.server_filename}>
          <span class="ico-box {k.cls}">{item.isdir ? '📁' : (k.ext ? k.ext.slice(0, 3).toUpperCase() : 'Ф')}</span>
          <span>{item.server_filename}</span>
        </button>
        <span class="r-size">{item.isdir ? 'папка' : sizeOf(item)}</span>
        <span class="r-date">{humanDate(item.server_ctime).slice(0, 16)}</span>
        {#if !item.isdir}
          <div class="r-acts" style="display:flex;gap:6px;justify-content:flex-end">
            <button class="r-act chip" on:click={() => share(item)} title="Поделиться — получить ссылку, открывается без пароля сайта">⇪</button>
            <button class="r-act chip" on:click={() => download(item)} title="Скачать">↓</button>
          </div>
        {:else}
          <span></span>
        {/if}
      </div>
    {/each}
  </div>
{/if}

{#if picked.length > 0}
  <div class="dock">
    <span class="count">Выбрано: {picked.length}</span>
    <button class="btn primary" on:click={downloadPicked}>Скачать</button>
    <button class="btn" on:click={() => (picked = [])}>Снять выбор</button>
  </div>
{/if}
