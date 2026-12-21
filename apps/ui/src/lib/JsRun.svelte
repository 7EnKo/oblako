<script>
  /* Запуск кода файла прямо в панели предпросмотра.

     Человек открывает сценарий, при необходимости правит его здесь же, жмёт
     «Запустить» и рядом видит вывод: строки консоли, запросы в сеть, ответы и
     ошибки. Это нужно, чтобы разбирать чужие API: сниппет можно получить,
     поправить и выполнить, не выходя из предпросмотра.

     Код живёт в отдельной песочнице (см. jsrun.js): сети не лишён, но до
     нашего облака, бесед и ключей не дотянется. Про интернет говорим прямо —
     один раз перед первым запуском и значком рядом с кнопками. */
  import { onMount, onDestroy } from 'svelte';
  import { RUNNER_HTML, RUN_MS, RUN_LINES } from './jsrun.js';

  let { code = '', name = '' } = $props();

  let src = $state(code);      /* то, что человек видит в редакторе */
  let lines = $state([]);      /* вывод: { k, text } */
  let running = $state(false);
  let ms = $state(0);
  let ask = $state(false);     /* спрашиваем про интернет перед первым запуском */
  let seen = $state(false);    /* уже спросили */
  let frame = $state(null);    /* кадр-песочница */
  let ready = $state(false);   /* песочница готова принимать код */
  let nonce = $state('1');     /* меняем — кадр перезагружается вместе с исполнителем */
  let outEl = $state(null);
  let rid = 0;
  let timer = 0;
  let stopTimer = 0;
  let t0 = 0;

  /* В панели открыли другой файл — показываем его код, а прежний вывод убираем. */
  $effect(() => {
    const c = code;
    src = c;
    lines = [];
    ms = 0;
    running = false;
    ask = false;
    clearTimeout(timer);
  });

  /* Как вывод будет выглядеть при копировании — чтобы результат можно было
     просто отправить дальше. */
  const PREF = { log: '', warn: 'предупреждение: ', error: 'ошибка: ', net: 'сеть: ',
    result: 'результат: ', note: 'заметка: ', done: '' };

  function push(k, text) {
    if (lines.length >= RUN_LINES) return;
    lines = lines.concat([{ k, text: text == null ? '' : String(text) }]);
    if (outEl) outEl.scrollTop = outEl.scrollHeight;
  }

  function start() {
    if (!seen) { ask = true; return; }
    run();
  }

  function run() {
    ask = false;
    seen = true;
    lines = [];
    ms = 0;
    rid += 1;
    t0 = Date.now();
    running = true;
    send();
    clearTimeout(timer);
    timer = setTimeout(() => {
      push('warn', 'выполнение идёт дольше ' + RUN_MS / 1000 + ' с — остановил');
      kill();
    }, RUN_MS);
  }

  function send() {
    if (frame && ready && frame.contentWindow) {
      frame.contentWindow.postMessage({ jr: 'run', id: rid, code: src }, '*');
    }
  }

  function stop() {
    if (frame && ready && frame.contentWindow) {
      frame.contentWindow.postMessage({ jr: 'stop', id: rid }, '*');
    }
    /* Если исполнитель не отозвался сам — гасим кадр целиком. */
    clearTimeout(stopTimer);
    stopTimer = setTimeout(() => { if (running) kill(); }, 1500);
  }

  function kill() {
    running = false;
    clearTimeout(timer);
    ready = false;
    nonce = String(Date.now());
  }

  function onLoad() {
    ready = true;
    if (running) send();   /* запуск попросили раньше, чем песочница проснулась */
  }

  function onMsg(e) {
    if (!frame || e.source !== frame.contentWindow) return;
    const d = e.data || {};
    if (d.jr !== 1 || d.k === 'ready') return;
    if (d.id !== rid) return;
    if (d.k === 'done') {
      running = false;
      clearTimeout(timer);
      ms = Date.now() - t0;
      if (d.why) push('warn', d.why);
      return;
    }
    push(d.k, d.text);
  }

  async function copyOut() {
    const t = lines.map((l) => (PREF[l.k] || '') + l.text).join('\n');
    try {
      await navigator.clipboard.writeText(t);
      push('note', 'вывод скопирован');
    } catch (err) {
      /* Запасной путь: без него на части браузеров копирование не сработает. */
      const ta = document.createElement('textarea');
      ta.value = t;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        push('note', 'вывод скопирован');
      } catch (err2) {
        push('warn', 'скопировать не вышло — выделите вывод мышью');
      }
      document.body.removeChild(ta);
    }
  }

  /* Tab в редакторе ставит отступ, а не уводит фокус на другое поле. */
  function onTab(e) {
    if (e.key !== 'Tab') return;
    e.preventDefault();
    const el = e.currentTarget;
    const s = el.selectionStart;
    const t = el.selectionEnd;
    src = src.slice(0, s) + '  ' + src.slice(t);
    requestAnimationFrame(() => {
      try { el.selectionStart = el.selectionEnd = s + 2; } catch (err) {}
    });
  }

  onMount(() => {
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  });
  onDestroy(() => { clearTimeout(timer); clearTimeout(stopTimer); });
</script>

<div class="jr">
  <div class="jr-bar">
    <button class="chip small" onclick={start} disabled={running}
            title="Выполнить код в отдельной песочнице — вывод появится ниже">
      {running ? 'Идёт выполнение…' : 'Выполнить'}
    </button>
    <button class="chip small" onclick={stop} disabled={!running}
            title="Прервать выполнение">Остановить</button>
    <button class="chip small" onclick={copyOut} disabled={!lines.length}
            title="Скопировать весь вывод — удобно отправить его дальше">Скопировать вывод</button>
    <button class="chip small" onclick={() => (lines = [])} disabled={!lines.length}
            title="Убрать строки вывода">Очистить</button>
    {#if ms}<span class="jr-ms">{ms} мс</span>{/if}
    <span class="jr-badge" title="Код в песочнице может обращаться в интернет, но не видит наше облако, беседы и ключи">интернет: включён</span>
  </div>

  {#if ask}
    <div class="jr-ask">
      <span>Код выполнится в отдельной песочнице: нашего облака и бесед он не видит, зато <b>имеет доступ в интернет</b>.</span>
      <span class="jr-ask-b">
        <button class="chip small" onclick={run}>Выполнить</button>
        <button class="chip small" onclick={() => (ask = false)}>Отмена</button>
      </span>
    </div>
  {/if}

  <textarea class="jr-edit" bind:value={src} spellcheck="false" onkeydown={onTab}
            aria-label="Код файла {name}"></textarea>

  <div class="jr-out" bind:this={outEl} aria-live="polite">
    {#if !lines.length}
      <div class="jr-empty">Вывод появится здесь: строки консоли, запросы в сеть и ошибки.</div>
    {/if}
    {#each lines as l, i (i)}
      <div class="jr-line jr-{l.k}">{l.text}</div>
    {/each}
  </div>

  <iframe class="jr-frame" bind:this={frame} srcdoc={RUNNER_HTML + '<!--' + nonce + '-->'}
          sandbox="allow-scripts" onload={onLoad}
          title="Песочница выполнения кода"></iframe>
</div>
