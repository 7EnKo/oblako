<script>
  /* Раздел «Gold»: сколько накоплено на аккаунте, что ещё можно собрать,
     что за это можно взять и кнопки запуска/остановки сбора.
     Сбор идёт на сервере под печеньками выбранного аккаунта. */
  import { onMount, onDestroy } from 'svelte';
  import * as gold from '../lib/gold.js';

  /**
   * @typedef {Object} Props
   * @property {boolean} [demo]
   */

  /** @type {Props} */
  let { demo = false } = $props();

  let st = $state(null);
  let err = $state('');
  let busy = $state(false);
  let runBusy = $state(false);
  let autoBusy = $state(false);
  let dailyBusy = $state(false);
  let note = $state('');
  let timer = null;
  let ticks = 0;

  /* Gem Merge: автоматизация игры на эмуляторе. */
  let gem = $state(null);
  let gemBusy = $state(false);
  let gemNote = $state('');
  let gemTimer = null;

  /* Эмулятор Android целиком: перезапуск из панели — когда игра начинает
     тормозить после долгой работы. */
  let emu = $state(null);
  let emuBusy = $state(false);
  let emuNote = $state('');
  let emuTimer = null;

  /* Показ экрана эмулятора: по умолчанию скрыт, включается кнопкой. */
  let showScreen = $state(false);
  let live = $state(true);       /* живой поток кадров; при сбое — отдельные кадры */
  let shotN = $state(0);
  let shotErr = $state(false);
  let shotTimer = null;

  const STATE_LABEL = {
    ready: 'награда готова',
    available: 'доступно',
    locked: 'недоступно',
    done: 'получено',
    other: '—'
  };

  const canDo = (t) => (t.state === 'ready' || t.state === 'available') && !t.app_only;

  let todo = $derived(st ? st.tasks.filter(canDo) : []);
  let appOnly = $derived(st ? st.tasks.filter((t) => (t.state === 'ready' || t.state === 'available') && t.app_only) : []);
  let done = $derived(st ? st.tasks.filter((t) => t.state === 'done') : []);
  let locked = $derived(st ? st.tasks.filter((t) => t.state === 'locked' || t.state === 'other') : []);

  async function load(fresh) {
    busy = true;
    try {
      st = await gold.info({ fresh: !!fresh });
      err = '';
    } catch (e) {
      err = (e && e.message) || 'Не удалось получить сведения о Gold.';
    }
    busy = false;
    if (st && st.running) watch();
  }

  /* Пока сбор идёт, спрашиваем состояние раз в четыре секунды. Когда он
     закончился — один раз перечитываем баланс и задания заново. */
  function watch() {
    if (timer) return;
    ticks = 0;
    timer = setInterval(async () => {
      ticks += 1;
      if (ticks > 45) { stopWatch(); runBusy = false; return; }
      let d = null;
      try { d = await gold.info({}); } catch (e) { return; }
      if (d.running) { st = d; return; }
      stopWatch();
      runBusy = false;
      st = d;
      load(true);
    }, 4000);
  }

  function stopWatch() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  async function collect() {
    if (runBusy || demo) return;
    runBusy = true;
    note = '';
    try {
      const r = await gold.run();
      note = (r && r.note) || '';
      st = Object.assign({}, st, { running: true });
      watch();
    } catch (e) {
      runBusy = false;
      note = (e && e.message) || 'Не удалось запустить сбор.';
    }
  }

  async function toggleAuto() {
    if (!st || autoBusy || demo) return;
    autoBusy = true;
    note = '';
    try {
      const r = await gold.setAuto(!st.auto);
      st = Object.assign({}, st, { auto: !!r.auto });
    } catch (e) {
      note = (e && e.message) || 'Не удалось переключить автосбор.';
    }
    autoBusy = false;
  }

  /* Задания приложения (Vault, загрузка, TeraTV, просмотр видео) — отдельно:
     свой выключатель автосбора и свой запуск только этих заданий. */
  async function toggleDaily() {
    if (!st || dailyBusy || demo) return;
    dailyBusy = true;
    note = '';
    try {
      const r = await gold.setDaily(!st.daily_auto);
      st = Object.assign({}, st, { daily_auto: !!r.daily });
    } catch (e) {
      note = (e && e.message) || 'Не удалось переключить задания приложения.';
    }
    dailyBusy = false;
  }

  async function collectDaily() {
    if (runBusy || demo) return;
    runBusy = true;
    note = '';
    try {
      const r = await gold.runDaily();
      note = (r && r.note) || '';
      st = Object.assign({}, st, { running: true });
      watch();
    } catch (e) {
      runBusy = false;
      note = (e && e.message) || 'Не удалось запустить сбор заданий приложения.';
    }
  }

  function when(ts) {
    if (!ts) return '';
    try {
      const d = new Date(Number(ts) * 1000);
      return d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    } catch (e) { return ''; }
  }

  let last = $derived(st && st.last ? st.last : null);

  /* Дневной предел партий исчерпан: платформа платит по 1 Gold за уровень. */
  let gemDailyFull = $derived(!!(gem && gem.daily && (gem.daily.cut || (gem.daily.games || 0) >= (gem.limit || 11))));

  /* Итог ручного действия (перезапуск приложения, запуск игры): автоматика
     в этот момент стоит, поэтому её обычную строку состояния не показывают. */
  let gemManualNote = $derived(
    gem && !gem.running && gem.state && gem.state.status
      && (Date.now() / 1000 - Number(gem.state.ts || 0)) < 600
      && /вручную|перезапущ|не найден|не открылась/i.test(gem.state.status)
      ? gem.state.status : ''
  );

  /* Состояние Gem Merge спрашиваем раз в пять секунд: идёт ли прогон,
     счёт, уровень, сколько камней на поле и хвост журнала. */
  async function loadGem() {
    try { gem = await gold.gemStatus(); } catch (e) { /* попробуем ещё раз через пять секунд */ }
  }

  /* Состояние эмулятора: работает ли, загружается, идёт ли перезапуск. */
  async function loadEmu() {
    try { emu = await gold.emuStatus(); } catch (e) { /* попробуем через пять секунд */ }
  }

  async function emuRestartNow() {
    if (emuBusy || (emu && emu.restarting)) return;
    if (typeof window !== 'undefined' && typeof window.confirm === 'function'
        && !window.confirm('Перезапустить эмулятор? Приложение и игра на нём закроются, автоматизация остановится. Загрузка занимает около минуты.')) {
      return;
    }
    emuBusy = true;
    emuNote = '';
    try {
      await gold.emuRestart();
      await loadEmu();
    } catch (e) {
      emuNote = (e && e.message) || 'Не удалось перезапустить эмулятор.';
    }
    emuBusy = false;
  }

  let emuText = $derived(!emu ? ''
    : emu.restarting ? (emu.stage || 'перезапускаем…')
    : emu.booted ? 'работает'
    : (emu.adb === 'device' ? 'загружается…' : 'не запущен'));

  async function gemFlag(which) {
    if (gemBusy || !gem) return;
    gemBusy = true;
    gemNote = '';
    try {
      const f = gem.flags || { play: true, start: true };
      if (which === 'play') await gold.gemAuto(!f.play, f.start);
      else await gold.gemAuto(f.play, !f.start);
      await loadGem();
    } catch (e) {
      gemNote = (e && e.message) || 'Не удалось переключить автоматизацию.';
    }
    gemBusy = false;
  }

  async function gemMode(m) {
    if (gemBusy) return;
    gemBusy = true;
    gemNote = '';
    try {
      await gold.gemMode(m);
      await loadGem();
    } catch (e) {
      gemNote = (e && e.message) || 'Не удалось переключить режим.';
    }
    gemBusy = false;
  }

  /* Ручной перезапуск приложения и запуск игры: то же самое, что автоматика
     делает при рекламе и сбое. Заново открытая беседа с заданием снова даёт
     бесплатную попытку — без покупки за 9 Gold. */
  async function gemManual(kind) {
    if (gemBusy) return;
    gemBusy = true;
    gemNote = '';
    try {
      if (kind === 'restart') await gold.gemRestart();
      else await gold.gemOpen();
      await loadGem();
    } catch (e) {
      gemNote = (e && e.message) || 'Не удалось выполнить действие на эмуляторе.';
    }
    gemBusy = false;
  }

  async function gemLimit(n) {
    if (gemBusy) return;
    const v = Math.round(Number(n));
    if (!(v >= 1 && v <= 200)) { gemNote = 'Число партий — от 1 до 200.'; return; }
    gemBusy = true;
    gemNote = '';
    try {
      await gold.gemLimit(v);
      await loadGem();
    } catch (e) {
      gemNote = (e && e.message) || 'Не удалось сохранить число партий.';
    }
    gemBusy = false;
  }

  function toggleScreen() {
    showScreen = !showScreen;
    shotErr = false;
    if (showScreen) {
      live = true;
      shotN = Date.now();
    } else {
      if (shotTimer) { clearInterval(shotTimer); shotTimer = null; }
    }
  }

  /* Живой поток не поднялся — переходим на отдельные кадры. */
  function liveFailed() {
    live = false;
    shotErr = false;
    shotN = Date.now();
    if (!shotTimer) shotTimer = setInterval(() => { shotN = Date.now(); }, 1700);
  }

  /* Ручное управление эмулятором: нажатие — касание, протяжка — свайп. */
  let touchFrom = null;
  let ctlText = $state('');

  function screenPoint(e) {
    const r = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
      y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))
    };
  }

  function screenDown(e) {
    /* гасим штатное поведение браузера: иначе он начинает перетаскивать
       саму картинку и свайп не доходит до эмулятора */
    e.preventDefault();
    const p = screenPoint(e);
    touchFrom = { x: p.x, y: p.y, t: Date.now() };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* не обязательно */ }
  }

  function screenCancel() {
    touchFrom = null;
  }

  async function screenUp(e) {
    if (!touchFrom) return;
    const s = touchFrom;
    touchFrom = null;
    const p = screenPoint(e);
    const dist = Math.hypot(p.x - s.x, p.y - s.y);
    gemNote = '';
    try {
      if (dist < 0.012) {
        await gold.gemTap(p.x, p.y);
      } else {
        const ms = Math.max(150, Math.min(900, Date.now() - s.t));
        await gold.gemSwipe(s.x, s.y, p.x, p.y, ms);
      }
    } catch (err) {
      gemNote = (err && err.message) || 'Касание не дошло до эмулятора.';
    }
  }

  async function screenKey(k) {
    gemNote = '';
    try { await gold.gemKey(k); }
    catch (err) { gemNote = (err && err.message) || 'Клавиша не дошла до эмулятора.'; }
  }

  async function sendText() {
    const s = (ctlText || '').trim();
    if (!s) return;
    gemNote = '';
    try { await gold.gemText(s); ctlText = ''; }
    catch (err) { gemNote = (err && err.message) || 'Текст не дошёл до эмулятора.'; }
  }

  function atTime(ts) {
    if (!ts) return '';
    try {
      return new Date(Number(ts) * 1000).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch (e) { return ''; }
  }

  onMount(() => {
    load(false);
    loadGem();
    loadEmu();
    gemTimer = setInterval(loadGem, 5000);
    emuTimer = setInterval(loadEmu, 5000);
  });
  onDestroy(() => {
    stopWatch();
    if (gemTimer) clearInterval(gemTimer);
    if (emuTimer) clearInterval(emuTimer);
    if (shotTimer) clearInterval(shotTimer);
  });
</script>

<div class="bar">
  <h1>Gold</h1>
  {#if st && st.name}<span class="chip">аккаунт: {st.name}</span>{/if}
  <button class="chip" onclick={() => load(true)} disabled={busy}>{busy ? 'Обновляем…' : 'Обновить'}</button>
</div>

{#if demo}
  <div class="demo-flag">Это предпросмотр вида: настоящий баланс здесь не показывается.</div>
{/if}

{#if err}
  <div class="err">{err}</div>
{/if}

{#if !st && busy}
  <div class="skeleton"></div>
{/if}

{#if st}
  <div class="gold-hero">
    <div class="gold-bal">
      <span class="gold-ico" aria-hidden="true">🪙</span>
      <span class="gold-num">{st.balance === null || st.balance === undefined ? '—' : st.balance}</span>
      <span class="gold-cap">Gold на аккаунте</span>
    </div>

    <div class="gold-acts">
      <button class="btn primary" onclick={collect} disabled={runBusy || st.running || busy}>
        {st.running || runBusy ? 'Собираем…' : 'Собрать сейчас'}
      </button>
      <button class="chip" class:on={st.auto} onclick={toggleAuto} disabled={autoBusy}>
        Автосбор: {st.auto ? 'включён' : 'выключен'}
      </button>
      <button class="chip" class:on={st.daily_auto} onclick={toggleDaily} disabled={dailyBusy}>
        Задания приложения: {st.daily_auto ? 'вкл' : 'выкл'}
      </button>
      <button class="chip" onclick={collectDaily} disabled={runBusy || st.running || busy}>
        Собрать задания приложения
      </button>
    </div>

    <div class="gold-last">
      {#if st.running}
        <span class="gl-run">Идёт сбор заданий…</span>
      {:else if last}
        <span>
          Прошлый сбор: {when(last.at)} ·
          {#if last.gained === null || last.gained === undefined}
            <span class="gl-bad">{last.ok ? 'без изменений' : 'ошибка'}</span>
          {:else}
            <span class={last.gained > 0 ? 'gl-good' : ''}>{last.gained > 0 ? '+' + last.gained : '0'} Gold</span>
            {#if last.before !== null && last.before !== undefined} <span class="gl-dim">({last.before} → {last.after})</span>{/if}
          {/if}
        </span>
      {:else}
        <span class="gl-dim">Сбор ещё не запускался</span>
      {/if}
      {#if st.auto}<span class="gl-dim">· автосбор идёт каждые 6 часов</span>{/if}
      {#if st.daily_auto}<span class="gl-dim">· задания приложения тоже собираются каждые 6 часов</span>{/if}
    </div>

    {#if note}<div class="gold-note">{note}</div>{/if}
  </div>

  {#if gem && String(gem.acc) === String(st.id)}
  <h2 class="g-h2">Gem Merge — игра на эмуляторе</h2>
  <div class="gm-card">
    <div class="gm-top">
      <span class="gm-dot" class:live={gem && gem.running} aria-hidden="true"></span>
      <span class="gm-status">
        {#if !gem}Спрашиваем состояние…
        {:else if gem.running}{(gem.state && gem.state.status) || 'идёт'}
        {:else if gemManualNote}{gemManualNote}
        {:else if gemDailyFull}дневной предел — до завтра
        {:else}остановлено{/if}
      </span>
      {#if gem && gem.state && gem.state.ts}
        <span class="gm-ts">обновлено {atTime(gem.state.ts)}</span>
      {/if}
      <span class="gm-spacer"></span>
      <button class="chip" class:on={gem && gem.flags && gem.flags.play}
              onclick={() => gemFlag('play')} disabled={gemBusy || !gem}>
        Уровни: {gem && gem.flags && gem.flags.play ? 'вкл' : 'выкл'}
      </button>
      <button class="chip" class:on={gem && gem.flags && gem.flags.start}
              onclick={() => gemFlag('start')} disabled={gemBusy || !gem}>
        Новые игры: {gem && gem.flags && gem.flags.start ? 'вкл' : 'выкл'}
      </button>
    </div>

    {#if gem && gem.state}
      <div class="gm-stats">
        <div class="gm-stat"><span class="gm-v">{gem.state.score ?? '—'}</span><span class="gm-k">счёт</span></div>
        <div class="gm-stat"><span class="gm-v">{gem.state.level ?? '—'}</span><span class="gm-k">уровень</span></div>
        <div class="gm-stat"><span class="gm-v">{gem.state.cleared ?? 0}</span><span class="gm-k">уровней пройдено</span></div>
        <div class="gm-stat"><span class="gm-v">{gem.state.fruits ?? '—'}</span><span class="gm-k">камней на поле</span></div>
        <div class="gm-stat"><span class="gm-v">{gem.state.mode === 'fill' ? 'наполняем поле' : 'играем'}</span><span class="gm-k">сейчас</span></div>
      </div>
      <div class="gm-modes">
        <span class="gm-modes-cap">Режим{gem.want === 'auto' ? ' (авто: наполняем после 5 уровней)' : ' — выбран вручную, до конца партии'}:</span>
        <button class="chip" class:on={gem.want === 'auto'} onclick={() => gemMode('auto')} disabled={gemBusy}>Авто</button>
        <button class="chip" class:on={gem.want === 'play'} onclick={() => gemMode('play')} disabled={gemBusy}>Играем</button>
        <button class="chip" class:on={gem.want === 'fill'} onclick={() => gemMode('fill')} disabled={gemBusy}>Наполняем поле</button>
      </div>
    {/if}

    {#if gem && gem.daily}
      <div class="gm-daily" class:full={gemDailyFull}>
        Сегодня: <b>{gem.daily.games || 0}</b> из {gem.limit || 11} партий · <b>{gem.daily.gold || 0}</b> Gold
        {#if gemDailyFull}· предел на день — дальше платят по 1 Gold за уровень{/if}
      </div>
      <div class="gm-modes">
        <span class="gm-modes-cap">Партий в день:</span>
        {#each [8, 11, 15, 20] as n (n)}
          <button class="chip" class:on={(gem.limit || 11) === n} onclick={() => gemLimit(n)} disabled={gemBusy}>{n}</button>
        {/each}
      </div>
    {/if}

    <div class="gm-modes">
      <span class="gm-modes-cap">Вручную:</span>
      <button class="chip" onclick={() => gemManual('restart')} disabled={gemBusy}>Перезапустить приложение</button>
      <button class="chip" onclick={() => gemManual('game')} disabled={gemBusy}>Открыть игру</button>
    </div>
    <div class="gm-manual-note">
      Перезапуск приложения делает то же, что автоматика при рекламе: TeraBox открывается заново
      на списке заданий, и бесплатная попытка снова доступна — без покупки за 9 Gold.
      «Открыть игру» нажимает Play у Gem Merge; если список заданий не открыт, приложение
      перезапустится само. Действие занимает около полуминуты.
    </div>

    {#if gemNote}<div class="gold-note">{gemNote}</div>{/if}

    <div class="gm-modes">
      <span class="gm-modes-cap">Эмулятор:</span>
      <span class="gm-ts">{emuText}</span>
      <button class="chip" onclick={emuRestartNow} disabled={emuBusy || (emu && emu.restarting)}>
        {emu && emu.restarting ? 'Перезапускаем…' : 'Перезапустить эмулятор'}
      </button>
    </div>
    {#if emu && emu.error}<div class="gold-note">{emu.error}</div>{/if}
    {#if emuNote}<div class="gold-note">{emuNote}</div>{/if}
    <div class="gm-manual-note">
      Перезапуск эмулятора полностью перезапускает Android на сервере — помогает, когда игра
      начинает тормозить после долгой работы. Автоматизация игры при этом останавливается,
      приложение на эмуляторе закрывается; загрузка занимает около минуты.
    </div>

    <div class="gm-screentog">
      <button class="chip" onclick={toggleScreen}>{showScreen ? 'Скрыть экран' : 'Показать экран'}</button>
      {#if showScreen}
        <span class="gm-ts">{live ? 'живой экран' : 'живой поток недоступен — показываем отдельные кадры'} · нажмите на экран — касание, проведите — свайп</span>
      {/if}
    </div>
    {#if showScreen}
      <div class="gm-ctl">
        <button class="chip" onclick={() => screenKey('back')}>Назад</button>
        <button class="chip" onclick={() => screenKey('home')}>Домой</button>
        <button class="chip" onclick={() => screenKey('recent')}>Недавние</button>
        <input class="gm-ctlinput" type="text" placeholder="текст для ввода" bind:value={ctlText}
               onkeydown={(e) => { if (e.key === 'Enter') sendText(); }} />
        <button class="chip" onclick={sendText}>Ввести</button>
      </div>
      {#if gem && gem.running}
        <div class="gm-ctlnote">Автоматизация сейчас идёт — ручные касания могут ей помешать.</div>
      {/if}
      <div class="gm-screen">
        {#if live}
          <img src="/tbaccounts/gemmerge/stream?t={shotN}" alt="Экран эмулятора" onerror={liveFailed}
               draggable="false" ondragstart={(e) => e.preventDefault()}
               onpointerdown={screenDown} onpointerup={screenUp} onpointercancel={screenCancel} />
        {:else if shotErr}
          <div class="gm-screenerr">Кадр сейчас не приходит — эмулятор занят или приложение перезапускается.</div>
        {:else}
          <img src="/tbaccounts/gemmerge/shot?t={shotN}" alt="Экран эмулятора"
               onerror={() => { shotErr = true; }} onload={() => { shotErr = false; }}
               draggable="false" ondragstart={(e) => e.preventDefault()}
               onpointerdown={screenDown} onpointerup={screenUp} onpointercancel={screenCancel} />
        {/if}
      </div>
    {/if}

    {#if gem && gem.log && gem.log.length}
      <pre class="gm-log">{gem.log.join('\n')}</pre>
    {/if}

    <div class="gm-hint">
      Игра идёт в самом приложении TeraBox на эмуляторе. Два независимых выключателя:
      «Уровни» — скрипт сам бросает камни и жмёт «Next Level», «Новые игры» — сам запускает партию после Game Over.
      Вместе — полная автоматизация. Если поверх всплывает реклама — приложение перезапускается, прогресс игры сохраняется.
    </div>
  </div>
  {/if}

  <h2 class="g-h2">Что можно собрать</h2>
  {#if !todo.length}
    <div class="g-empty">Сейчас доступных заданий нет — всё, что можно было, уже собрано. Задания обновляются раз в сутки.</div>
  {:else}
    <div class="g-list">
      {#each todo as t (t.id)}
        <div class="g-row">
          <span class="g-txt">
            <span class="g-title">{t.title}</span>
            {#if t.sub}<span class="g-sub">{t.sub}</span>{/if}
          </span>
          {#if t.target > 1}<span class="g-prog">{t.cur}/{t.target}</span>{/if}
          <span class="g-state s-{t.state}">{STATE_LABEL[t.state] || t.state}</span>
          <span class="g-rew">+{t.reward}</span>
        </div>
      {/each}
    </div>
  {/if}

  {#if appOnly.length}
    <div class="g-note">
      Видны только в приложении и собираются отдельным шагом «Задания приложения»:
      {#each appOnly as t, i (t.id)}{i ? ', ' : ''}{t.title} (+{t.reward}){/each}.
    </div>
  {/if}

  {#if locked.length}
    <div class="g-note">
      Недоступны на этом аккаунте:
      {#each locked as t, i (t.id)}{i ? ', ' : ''}{t.title}{/each}.
    </div>
  {/if}

  {#if done.length}
    <h2 class="g-h2">Уже получено сегодня</h2>
    <div class="g-list done">
      {#each done as t (t.id)}
        <div class="g-row">
          <span class="g-txt">
            <span class="g-title">{t.title}</span>
            {#if t.sub}<span class="g-sub">{t.sub}</span>{/if}
          </span>
          <span class="g-state s-done">получено</span>
          <span class="g-rew">+{t.reward}</span>
        </div>
      {/each}
    </div>
  {/if}

  <h2 class="g-h2">Что можно взять за Gold</h2>
  {#if st.shop && st.shop.length}
    <div class="g-list">
      {#each st.shop as it (it.id)}
        <div class="g-row shop" class:enough={(st.balance || 0) >= it.price}>
          <span class="g-txt"><span class="g-title">{it.title}</span></span>
          <span class="g-price">{it.price} Gold</span>
          <span class="g-state">
            {#if (st.balance || 0) >= it.price}хватает{:else}ещё {it.price - (st.balance || 0)}{/if}
          </span>
        </div>
      {/each}
    </div>
  {:else}
    <div class="g-empty">Магазин сейчас не отвечает.</div>
  {/if}

  <div class="g-hint">
    Покупки в магазине страница не делает — их оформляют в самом TeraBox. Здесь видно, на что уже хватает.
  </div>
{/if}

<style>
  .gold-hero {
    display: flex; flex-wrap: wrap; align-items: center; gap: 14px 22px;
    padding: 18px 20px; margin-bottom: 20px;
    border: 1px solid var(--line); border-radius: var(--r-lg);
    background: linear-gradient(180deg, #141c27fa, #0f141bfa);
    box-shadow: 0 10px 28px #00000024;
  }
  .gold-bal { display: flex; align-items: baseline; gap: 10px; min-width: 220px; }
  .gold-ico { font-size: 26px; line-height: 1; }
  .gold-num { font-size: 38px; font-weight: 700; line-height: 1; color: #f2c14e; letter-spacing: .5px; }
  .gold-cap { font-size: 13px; color: var(--muted); }
  .gold-acts { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .gold-last { flex: 1 0 100%; font-size: 12.5px; color: var(--text-2); }
  .gl-run { color: var(--accent); }
  .gl-good { color: var(--ok); }
  .gl-bad { color: var(--danger); }
  .gl-dim { color: var(--muted); }
  .gold-note { flex: 1 0 100%; font-size: 12.5px; color: var(--warn); }

  .g-h2 { font-size: 14px; font-weight: 600; color: var(--text-2); margin: 22px 2px 10px; letter-spacing: .01em; }
  .g-list {
    border: 1px solid var(--line); border-radius: var(--r-md); overflow: hidden;
    background: var(--panel);
  }
  .g-row {
    display: grid; grid-template-columns: 1fr auto auto auto; align-items: center; gap: 12px;
    padding: 10px 14px; border-bottom: 1px solid var(--line); font-size: 14px;
  }
  .g-row:last-child { border-bottom: 0; }
  .g-row:hover { background: var(--panel-2); }
  .g-row.shop { grid-template-columns: 1fr auto auto; }
  .g-row.done { opacity: .72; }
  .g-list.done .g-row { padding: 8px 14px; }
  .g-txt { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .g-title { color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .g-sub { font-size: 12px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .g-prog { font-size: 12px; color: var(--muted); }
  .g-rew { text-align: right; font-weight: 600; color: #f2c14e; }
  .g-price { font-weight: 600; color: #f2c14e; }
  .g-state { font-size: 12px; color: var(--muted); text-align: right; }
  .g-state.s-available { color: var(--ok); }
  .g-state.s-ready { color: var(--warn); }
  .g-state.s-done { color: var(--muted); }
  .g-state.s-locked { color: var(--muted); opacity: .8; }
  .g-row.shop .g-state { color: var(--muted); }
  .g-row.shop.enough .g-state { color: var(--ok); }
  .g-empty {
    font-size: 13px; color: var(--muted); border: 1px dashed var(--line-2);
    border-radius: var(--r-md); padding: 14px 16px;
  }
  .g-note { font-size: 12.5px; color: var(--muted); margin: 10px 2px 0; line-height: 1.5; }
  .g-hint { font-size: 12px; color: var(--muted); margin: 18px 2px 0; }

  .gm-card {
    border: 1px solid var(--line); border-radius: var(--r-lg);
    background: var(--panel); padding: 14px 16px 16px;
  }
  .gm-top { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .gm-dot {
    width: 9px; height: 9px; border-radius: 50%; background: var(--muted); flex: 0 0 auto;
  }
  .gm-dot.live { background: var(--ok); box-shadow: 0 0 0 4px #22c55e2a; }
  .gm-status { font-size: 13.5px; color: var(--text-2); }
  .gm-ts { font-size: 12px; color: var(--muted); }
  .gm-spacer { flex: 1 1 auto; }
  .gm-stats { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
  .gm-stat {
    display: flex; flex-direction: column; gap: 2px; min-width: 96px;
    padding: 8px 12px; border: 1px solid var(--line); border-radius: var(--r-md);
    background: var(--panel-2);
  }
  .gm-v { font-size: 18px; font-weight: 600; color: var(--text); line-height: 1.15; }
  .gm-k { font-size: 11.5px; color: var(--muted); }
  .gm-log {
    margin: 12px 0 0; padding: 10px 12px; max-height: 168px; overflow: auto;
    border: 1px solid var(--line); border-radius: var(--r-md);
    background: #0b0f14; color: var(--text-2);
    font: 11.5px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    white-space: pre;
  }
  .gm-hint { font-size: 12px; color: var(--muted); margin-top: 12px; line-height: 1.5; }
  .gm-manual-note { font-size: 12px; color: var(--muted); margin-top: 8px; line-height: 1.5; }
  .gm-modes { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
  .gm-modes-cap { font-size: 12px; color: var(--muted); }
  .gm-daily { margin-top: 10px; font-size: 12.5px; color: var(--muted); }
  .gm-daily b { color: var(--text); }
  .gm-daily.full { color: #c9761a; }
  .gm-screentog { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 12px; }
  .gm-screen { margin-top: 10px; }
  .gm-screen img {
    display: block; width: 100%; max-width: 300px; height: auto;
    border: 1px solid var(--line); border-radius: var(--r-md); background: #000;
  }
  .gm-screenerr { font-size: 12.5px; color: var(--warn); }
  .gm-ctl { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
  .gm-ctlinput {
    width: 150px; padding: 6px 10px; font-size: 12.5px; color: var(--text);
    background: var(--panel-2); border: 1px solid var(--line); border-radius: 8px; outline: none;
  }
  .gm-ctlnote { font-size: 12px; color: #c9761a; margin-top: 8px; }
  .gm-screen img { touch-action: none; cursor: pointer; user-select: none; -webkit-user-select: none; -webkit-user-drag: none; -webkit-touch-callout: none; }

  @media (max-width: 700px) {
    .gm-modes-cap { flex: 1 0 100%; }
  }

  @media (max-width: 700px) {
    .g-row .g-prog { display: none; }
    .g-state { min-width: 76px; }
  }
</style>
