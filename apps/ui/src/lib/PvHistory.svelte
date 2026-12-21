<script>
  /* Лента недавних файлов: как список недавних приложений в телефоне.
     Карточки листаются влево-вправо стрелками, прокруткой и с клавиатуры;
     у каждой — миниатюра: у картинки сама картинка, у документа и текста —
     начало первой страницы. */
  import { onMount, createEventDispatcher } from 'svelte';
  import { histLoad, histDrop, histClear, histWhen, HIST_MAX } from './history.js';

  let { current = '', morph = false, compact = false } = $props();
  const dispatch = createEventDispatcher();

  let list = $state([]);
  let stripEl = $state(null);
  /* Какие снимки не открылись: у такой карточки покажем значок вида. */
  let bad = $state({});

  function picBad(key) { bad = Object.assign({}, bad, { [key]: 1 }); }

  function refresh() { list = histLoad(); }

  onMount(() => {
    refresh();
    /* Текущий файл ставим в середину ленты, чтобы он был на виду. */
    setTimeout(() => {
      const el = stripEl;
      if (!el) return;
      const cur = el.querySelector('.hist-card.cur');
      if (!cur) return;
      try { el.scrollLeft = Math.max(0, cur.offsetLeft - el.clientWidth / 2 + cur.offsetWidth / 2); } catch (e) { /* необязательно */ }
    }, 30);
  });

  /* Шаг по ленте: на полторы карточки за раз. */
  function step(dir) {
    const el = stripEl;
    if (!el) return;
    const card = el.querySelector('.hist-card');
    const w = card ? card.getBoundingClientRect().width + 12 : 180;
    try { el.scrollBy({ left: dir * w * 1.5, behavior: 'smooth' }); } catch (e) { el.scrollLeft += dir * w * 1.5; }
  }

  function onKey(e) {
    if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
    else if (e.key === 'Escape') { e.preventDefault(); dispatch('close'); }
  }

  function pick(h) { dispatch('pick', h); }

  function drop(e, h) {
    e.stopPropagation();
    list = histDrop(h.key);
    dispatch('changed');
  }

  function clearAll() {
    histClear();
    list = [];
    dispatch('changed');
  }
</script>

<div class="hist" class:hist-compact={compact} role="region" aria-label="История просмотра">
  <div class="hist-head">
    <span class="hist-title">История просмотра</span>
    <span class="hist-n">{list.length ? list.length + ' из ' + HIST_MAX : 'пока пусто'}</span>
    <span class="hist-nav">
      <button class="chip small" onclick={() => step(-1)} title="Листать влево" aria-label="Листать влево">‹</button>
      <button class="chip small" onclick={() => step(1)} title="Листать вправо" aria-label="Листать вправо">›</button>
    </span>
    {#if list.length}
      <button class="chip small" onclick={clearAll} title="Убрать всю историю">Очистить</button>
    {/if}
    <button class="icon-btn" onclick={() => dispatch('close')} title="Закрыть историю" aria-label="Закрыть историю">
      <svg width="16" height="16" fill="none" viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="#fff" stroke-width="1.3" stroke-linecap="round"></path></svg>
    </button>
  </div>

  {#if !list.length}
    <div class="hist-empty">Здесь появятся файлы, которые вы открывали: до {HIST_MAX} последних, с миниатюрами — к любому можно вернуться одним щелчком.</div>
  {:else}
    <div class="hist-strip" bind:this={stripEl} tabindex="0" role="listbox" aria-label="Недавние файлы" onkeydown={onKey}>
      {#each list as h (h.key)}
        <div class="hist-card" class:cur={h.key === current} role="option" tabindex="0"
             aria-selected={h.key === current}
             style={morph && h.key === current ? 'view-transition-name:pv-morph' : ''}
             title={h.name}
             onclick={() => pick(h)}
             onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(h); } }}>
          <span class="hist-pic">
            {#if (h.thumb || h.src) && !bad[h.key]}
              <img src={h.thumb || h.src} alt="" draggable="false" onerror={() => picBad(h.key)} />
            {:else if h.snip && h.snip.length}
              <span class="hist-snip">{#each h.snip as ln}<i>{ln || ' '}</i>{/each}</span>
            {:else}
              <span class="hist-ext">{(h.ext || 'файл').toUpperCase().slice(0, 6)}</span>
            {/if}
          </span>
          <span class="hist-name">{h.name}</span>
          <span class="hist-at">{histWhen(h.at)}</span>
          <button class="hist-x" title="Убрать из истории" aria-label="Убрать из истории"
                  onclick={(e) => drop(e, h)}>×</button>
        </div>
      {/each}
    </div>
    <div class="hist-hint">Стрелки ← → листают ленту. Щелчок по карточке откроет файл, крестик уберёт его из истории.</div>
  {/if}
</div>
