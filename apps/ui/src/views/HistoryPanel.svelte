<script>
  /* Боковая панель с историей просмотра — когда ни один файл ещё не открыт
     (например, сразу после перезагрузки страницы). Рамка та же, что у окна
     показа файла: та же ширина, тот же захват за левый край, то же закрытие. */
  import { createEventDispatcher } from 'svelte';
  import PvHistory from '../lib/PvHistory.svelte';
  import { openItem } from '../lib/nav.js';
  import { pvSavedWidth, pvSaveWidth, pvForgetWidth, pvWidthStyle, pvClampWidth } from '../lib/pvpanel.js';

  let { hidden = false } = $props();
  const dispatch = createEventDispatcher();

  let pvWidth = $state(pvSavedWidth());
  let pvPanelEl = $state(null);
  let pvGrip = $state(null);
  let pvWidthStyleNow = $derived(pvWidthStyle(pvWidth));

  function pvGripDown(e) {
    if (e.button !== undefined && e.button !== 0) return;
    const box = pvPanelEl ? pvPanelEl.getBoundingClientRect() : null;
    pvGrip = { x: e.clientX, startW: box ? box.width : (pvWidth || 600) };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* необязательно */ }
    e.preventDefault();
  }
  function pvGripMove(e) {
    if (!pvGrip) return;
    pvWidth = pvClampWidth(pvGrip.startW + (pvGrip.x - e.clientX));
  }
  function pvGripUp() { if (pvGrip) { pvGrip = null; if (pvWidth) pvSaveWidth(pvWidth); } }
  function pvGripReset() { pvWidth = 0; pvForgetWidth(); }

  /* Выбрали файл — открываем его тем же путём, что и из списка файлов. */
  function pick(e) {
    const h = e.detail || {};
    if (h.item && (h.item.fs_id || h.item.path)) openItem(h.item, h.dir || '');
  }
</script>

{#if hidden}
  <button class="chip pv-again" title="Вернуть панель истории на место" onclick={() => dispatch('show')}>
    Показать историю
  </button>
{/if}

<aside class="pv" class:open={!hidden} style={pvWidthStyleNow} bind:this={pvPanelEl} aria-label="История просмотра">
  <div class="pv-grip" class:on={!!pvGrip} role="separator" aria-orientation="vertical"
       title="Потяните, чтобы изменить ширину. Двойной щелчок — обычная ширина"
       onpointerdown={pvGripDown} onpointermove={pvGripMove} onpointerup={pvGripUp}
       onpointercancel={pvGripUp} ondblclick={pvGripReset}></div>
  <div class="pv-bar">
    <span class="pv-name">История просмотра</span>
    <span class="pv-tools">
      <button class="icon-btn" title="Закрыть" onclick={() => dispatch('close')} aria-label="Закрыть">
        <svg width="16" height="16" fill="none" viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="#fff" stroke-width="1.3" stroke-linecap="round"></path></svg>
      </button>
    </span>
  </div>
  <div class="pv-body hist-body">
    <PvHistory compact head={false} on:pick={pick} on:close={() => dispatch('close')} />
  </div>
</aside>
