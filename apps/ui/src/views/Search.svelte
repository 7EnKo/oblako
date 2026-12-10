<script>
  import { run as run_1 } from 'svelte/legacy';

  import { createEventDispatcher } from 'svelte';
  import * as api from '../lib/api.js';
  import { humanSize, humanDate, kindOf } from '../lib/format.js';

  /**
   * @typedef {Object} Props
   * @property {string} [key]
   */

  /** @type {Props} */
  let { key = '' } = $props();
  const dispatch = createEventDispatcher();

  let items = $state([]);
  let loading = $state(true);
  let error = $state('');

  async function run() {
    loading = true;
    error = '';
    try {
      items = key ? await api.search(key) : [];
    } catch (e) {
      error = e && e.message ? e.message : 'Поиск не удался';
      items = [];
    }
    loading = false;
  }

  run_1(() => {
    if (key !== undefined) run();
  });

  function open(item) { dispatch('open', { item, dir: '/', }); }
  function dirOf(item) { return String(item.path || '').replace(/\/[^/]*$/, '') || '/'; }
</script>

<div class="bar">
  <h1>Поиск: {key}</h1>
  <span class="chip">Найдено: {items.length}</span>
</div>

{#if error}
  <div class="err">{error}</div>
{/if}

{#if loading}
  <div class="rows"><div class="skeleton" style="height:120px"></div></div>
{:else if items.length === 0 && !error}
  <div class="note">
    <h3>Ничего не нашлось</h3>
    <p>Попробуйте другое слово или его часть — поиск идёт по названиям файлов и папок.</p>
  </div>
{:else}
  <div class="rows">
    <div class="rows-head">
      <span></span><span>Имя</span><span>Размер</span><span class="h-date">Изменён</span><span></span>
    </div>
    {#each items as item (item.fs_id)}
      {@const k = kindOf(item)}
      <div class="row">
        <span class="ico-box {k.cls}">{item.isdir ? '📁' : (k.ext ? k.ext.slice(0, 3).toUpperCase() : 'Ф')}</span>
        <button class="r-name" onclick={() => open(item)} title={item.server_filename}>
          <span>{item.server_filename}</span>
        </button>
        <span class="r-size">{item.isdir ? 'папка' : humanSize(item.size)}</span>
        <span class="r-date">{humanDate(item.server_ctime).slice(0, 16)}</span>
        <span class="r-date" title={dirOf(item)}>папка…</span>
      </div>
    {/each}
  </div>
{/if}
