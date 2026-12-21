<script>
  /* История просмотра: список недавних файлов столбиком — как список писем.
     Каждый пункт во всю ширину панели, у каждого — снимок: у картинки сама
     картинка, у документа и текста начало первой страницы. Список прокручивается
     вверх и вниз колесом, пальцем и с клавиатуры. */
  import { onMount, createEventDispatcher } from 'svelte';
  import { histLoad, histDrop, histClear, histThumb, histWhen, HIST_MAX } from './history.js';
  import { pvGet } from './pvstore.js';
  import { fileSnap } from './snap.js';

  let { current = '', morph = false, compact = false, head = true } = $props();
  const dispatch = createEventDispatcher();

  let list = $state([]);
  let stripEl = $state(null);
  /* Какие снимки не открылись: у такого пункта покажем значок вида. */
  let bad = $state({});

  function picBad(key) { bad = Object.assign({}, bad, { [key]: 1 }); }
  /* Что показать в карточке: у записи может быть и живой снимок (сама
     картинка, взятая во время показа), и снимок панели. Сначала пробуем
     живой — он в точности как в панели; не открылся — берём снимок панели;
     не открылся и он — показываем слово вида. */
  function picSrc(h) {
    const mark = bad[h.key] || 0;
    if (mark === 1) return '';
    if (mark === 2) return h.thumb || '';
    return h.src || h.thumb || '';
  }
  function picFail(h) {
    const mark = bad[h.key] || 0;
    if (mark === 0 && h.src && h.thumb) { bad = Object.assign({}, bad, { [h.key]: 2 }); return; }
    picBad(h.key);
  }

  function refresh() { list = histLoad(); }

  /* Старые записи могли сохранить снимок ещё прежнего вида (светлый лист).
     Если содержимое файла мы помним, перерисовываем снимок так, как панель
     выглядит сейчас, — тогда и старые карточки становятся похожи на панель. */
  function szText(n) {
    const v = Number(n) || 0;
    if (v < 1024) return v + ' Б';
    if (v < 1048576) return (Math.round(v / 102.4) / 10).toFixed(1).replace('.', ',') + ' КБ';
    return (Math.round(v / 104857.6) / 10).toFixed(1).replace('.', ',') + ' МБ';
  }
  async function redrawSnaps() {
    const all = histLoad();
    let changed = false;
    for (const h of all.slice(0, 10)) {
      try {
        const rec = await pvGet(h.key);
        if (!rec || !rec.mode) continue;
        if (rec.mode === 'pic' || rec.mode === 'video' || rec.mode === 'audio') continue;
        const lines = Array.isArray(rec.lines) && rec.lines.length ? rec.lines : null;
        const listLines = Array.isArray(rec.list) && rec.list.length
          ? rec.list.map((e) => (e.dir ? '📁 ' : '') + String(e.name || '') + (e.size ? '  ' + szText(e.size) : ''))
          : null;
        const snap = fileSnap({ mode: rec.mode, name: h.name, ext: h.ext, text: rec.text || '', lines, list: listLines, html: rec.html || '' });
        if (snap && snap !== h.thumb) { histThumb(h.key, snap); changed = true; }
      } catch (e) { /* необязательно: останется как было */ }
    }
    if (changed) refresh();
  }

  function curEl() { return stripEl ? stripEl.querySelector('.hist-card.cur') : null; }

  onMount(() => {
    refresh();
    redrawSnaps();
    /* Текущий файл подводим к середине списка, чтобы он был на виду. */
    setTimeout(() => {
      const el = stripEl, cur = curEl();
      if (!el || !cur) return;
      try { el.scrollTop = Math.max(0, cur.offsetTop - el.clientHeight / 2 + cur.offsetHeight / 2); } catch (e) { /* необязательно */ }
    }, 30);
  });

  /* Шаг по списку: на две записи за раз. */
  function step(dir) {
    const el = stripEl;
    if (!el) return;
    const card = el.querySelector('.hist-card');
    const h = card ? card.getBoundingClientRect().height + 12 : 220;
    try { el.scrollBy({ top: dir * h * 2, behavior: 'smooth' }); } catch (e) { el.scrollTop += dir * h * 2; }
  }

  function onKey(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') { e.preventDefault(); step(1); }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
    else if (e.key === 'PageDown') { e.preventDefault(); step(1); }
    else if (e.key === 'PageUp') { e.preventDefault(); step(-1); }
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
    {#if head}
      <span class="hist-title">История просмотра</span>
      {/if}
    <span class="hist-n">{list.length ? list.length + ' из ' + HIST_MAX : 'пока пусто'}</span>
    <span class="hist-nav">
      <button class="chip small" onclick={() => step(-1)} title="Листать вверх" aria-label="Листать вверх">↑</button>
      <button class="chip small" onclick={() => step(1)} title="Листать вниз" aria-label="Листать вниз">↓</button>
    </span>
    {#if list.length}
      <button class="chip small" onclick={clearAll} title="Убрать всю историю">Очистить</button>
    {/if}
    {#if head}
      <button class="icon-btn" onclick={() => dispatch('close')} title="Закрыть историю" aria-label="Закрыть историю">
        <svg width="16" height="16" fill="none" viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="#fff" stroke-width="1.3" stroke-linecap="round"></path></svg>
      </button>
    {/if}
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
          <span class="hist-pic" class:snip-only={!picSrc(h)}>
            {#if picSrc(h)}
              <img src={picSrc(h)} alt="" draggable="false" onerror={() => picFail(h)} />
            {:else}
              <span class="hist-ext">{(h.ext || h.word || 'файл').toUpperCase().slice(0, 8)}</span>
            {/if}
          </span>
          <span class="hist-line">
            <span class="hist-name">{h.name}</span>
            <span class="hist-at">{histWhen(h.at)}</span>
          </span>
          <button class="hist-x" title="Убрать из истории" aria-label="Убрать из истории"
                  onclick={(e) => drop(e, h)}>×</button>
        </div>
      {/each}
    </div>
    <div class="hist-hint">Список листается колесом, пальцем и стрелками ↑ ↓. Щелчок по записи откроет файл, крестик уберёт его из истории.</div>
  {/if}
</div>
