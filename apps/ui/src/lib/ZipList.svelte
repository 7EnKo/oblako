<script>
  /* Перечень записей архива — один общий вид для обоих предпросмотров:
     и в облаке, и в беседе с помощником он выглядит и работает одинаково. */
  import { extOfName } from './docview.js';
  import { humanSize } from './format.js';

  export let entries = [];        /* { name, size, text } */
  export let unpacked = 0;        /* сколько всего в распакованном виде */
  export let partial = false;     /* перечень длинный — показаны первые записи */
  export let active = '';         /* выбранная запись */
  export let onOpen = () => {};   /* выбор записи */
  export let onDownload = () => {};/* скачать запись */

  const sizeText = (n) => humanSize(Number(n) || 0);
  const shortExt = (name) => (extOfName(name) || '').toUpperCase().slice(0, 4) || 'ФАЙЛ';
</script>

<div class="zip-head">
  В архиве записей: {entries.length}{#if unpacked} · в распакованном виде {sizeText(unpacked)}{/if}{#if partial} · перечень длинный, показаны первые{/if}
</div>
{#each entries as e (e.name)}
  <div class="zip-row" class:on={e.name === active} role="button" tabindex="0"
       on:click={() => onOpen(e.name)} on:keydown={(ev) => (ev.key === 'Enter' ? onOpen(e.name) : null)}>
    <span class="zip-ext">{shortExt(e.name)}</span>
    <span class="zip-name" title={e.name}>{e.name}</span>
    <span class="zip-size">{sizeText(e.size)}</span>
    <button class="icon-btn small" title="Скачать запись" on:click|stopPropagation={() => onDownload(e.name)}>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
    </button>
  </div>
{/each}
