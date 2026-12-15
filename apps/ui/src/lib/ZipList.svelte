<script>
  import { stopPropagation } from 'svelte/legacy';

  /* Перечень записей архива — один общий вид для обоих предпросмотров:
     и в облаке, и в беседе с помощником он выглядит и работает одинаково. */
  import { extOfName } from './docview.js';
  import { humanSize } from './format.js';

  /**
   * @typedef {Object} Props
   * @property {any} [entries] - { name, size, text }
   * @property {number} [unpacked] - сколько всего в распакованном виде
   * @property {boolean} [partial] - перечень длинный — показаны первые записи
   * @property {string} [active] - выбранная запись
   * @property {any} [onOpen] - выбор записи
   * @property {any} [onDownload] - скачать запись
   */

  /** @type {Props} */
  let {
    entries = [],
    unpacked = 0,
    partial = false,
    active = '',
    onOpen = () => {},
    onDownload = () => {}
  } = $props();

  const sizeText = (n) => humanSize(Number(n) || 0);
  /* Ярлык вида: хвост имени из одних цифр — не расширение (так бывает у
     копий вроде config.json.bak.1794886517), поэтому показываем «ФАЙЛ»,
     а не четыре случайные цифры. */
  const shortExt = (name) => {
    const e = extOfName(name) || '';
    if (!/^[a-z]{1,8}$/i.test(e)) return 'ФАЙЛ';
    return e.toUpperCase().slice(0, 4);
  };
</script>

<div class="zip-head">
  В архиве записей: {entries.length}{#if unpacked} · в распакованном виде {sizeText(unpacked)}{/if}{#if partial} · перечень длинный, показаны первые{/if}
</div>
{#each entries as e (e.name)}
  <div class="zip-row" class:on={e.name === active} role="button" tabindex="0"
       onclick={() => onOpen(e.name)} onkeydown={(ev) => (ev.key === 'Enter' ? onOpen(e.name) : null)}>
    <span class="zip-ext">{shortExt(e.name)}</span>
    <span class="zip-name" title={e.name}>{e.name}</span>
    <span class="zip-size">{sizeText(e.size)}</span>
    <button class="icon-btn small" title="Скачать запись" onclick={stopPropagation(() => onDownload(e.name))}>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
    </button>
  </div>
{/each}
