<!-- ============================================================
  Боковая панель предпросмотра — одна общая рамка для облака и беседы.

  Здесь только то, что одинаково у всех панелей: сам боковой столбец,
  ручка ширины слева, полоса с именем файла и кнопками. Всё, что разное,
  передают вложением: значки в шапке (head), кнопки (tools) и содержимое
  (дети). Ширина и её запоминание — из общего устройства pvpanel.js.
  ============================================================ -->
<script>
  import { pvSavedWidth, pvSaveWidth, pvForgetWidth, pvWidthStyle, pvClampWidth } from './pvpanel.js';

  let {
    open = true,
    label = 'Просмотр файла',
    name = '',
    title = '',
    head,
    tools,
    children
  } = $props();

  let pvWidth = $state(pvSavedWidth());
  let pvPanelEl = $state(null);
  let pvGrip = $state(null);
  let pvWidthStyleNow = $derived(pvWidthStyle(pvWidth));

  /* Потянули за левый край панели: новую ширину считаем по месту указателя. */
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
</script>

<aside class="pv" class:open style={pvWidthStyleNow} bind:this={pvPanelEl} aria-label={label}>
  <div class="pv-grip" class:on={!!pvGrip} role="separator" aria-orientation="vertical"
       title="Потяните, чтобы изменить ширину. Двойной щелчок — вернуть прежнюю"
       onpointerdown={pvGripDown} onpointermove={pvGripMove} onpointerup={pvGripUp}
       onpointercancel={pvGripUp} ondblclick={pvGripReset}></div>
  <div class="pv-bar">
    <span class="pv-name" title={title || name}>{name}</span>
    {@render head?.()}
    <span class="pv-tools">
      {@render tools?.()}
    </span>
  </div>
  {@render children?.()}
</aside>
