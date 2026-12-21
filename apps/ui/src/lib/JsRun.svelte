<script>
  /* Запуск кода файла прямо в панели предпросмотра.

     Человек открывает сценарий, при необходимости правит его здесь же, жмёт
     «Выполнить» и рядом видит вывод: строки консоли, запросы в сеть, ответы и
     ошибки. Это нужно, чтобы разбирать чужие API: сниппет можно получить,
     поправить и выполнить, не выходя из предпросмотра.

     Код живёт в отдельной песочнице (см. jsrun.js): сети не лишён, но до
     нашего облака, бесед и ключей не дотянется.

     Передатчик. Чужой сайт не отдаёт свой ответ браузеру (правило «чужой
     источник»), поэтому походы по адресам идут через probe(...) — просьба
     уходит сюда, в панель, а панель спрашивает нашу службу, которая читает
     ответ сама. Ключ передатчика в песочницу не попадает: он остаётся
     здесь. */
  import { onMount, onDestroy } from 'svelte';
  import { RUNNER_HTML, RUN_MS, RUN_LINES } from './jsrun.js';

  let { code = '', name = '' } = $props();

  let src = $state(code);      /* то, что человек видит в редакторе */
  let lines = $state([]);      /* вывод: { id, k, text } */
  let running = $state(false);
  let ms = $state(0);
  let ask = $state(false);     /* спрашиваем про интернет перед первым запуском */
  let seen = $state(false);    /* уже спросили */
  let frame = $state(null);    /* кадр-песочница */
  let ready = $state(false);   /* песочница готова принимать код */
  let nonce = $state('1');     /* меняем — кадр перезагружается вместе с исполнителем */
  let outEl = $state(null);
  let left = $state(0);        /* сколько минут осталось до конца запуска */
  let bridge = $state(0);      /* 0 — не знаем, 1 — передатчик готов, 2 — нет */
  let bridgeWhy = $state('');
  let lineId = 0;
  let rid = 0;
  let timer = 0;
  let stopTimer = 0;
  let t0 = 0;
  let keyWord = '';

  const LIMIT_MIN = Math.round(RUN_MS / 60000);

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

  function allOut() {
    return lines.map((l) => (PREF[l.k] || '') + l.text).join('\n');
  }

  function push(k, text) {
    if (lines.length >= RUN_LINES) return;
    lineId += 1;
    lines.push({ id: lineId, k, text: text == null ? '' : String(text) });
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
    left = LIMIT_MIN;
    rid += 1;
    t0 = Date.now();
    running = true;
    send();
    clearTimeout(timer);
    timer = setTimeout(() => {
      push('warn', 'выполнение идёт дольше ' + LIMIT_MIN + ' мин — остановил');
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

  /* ---------- передатчик: слово-ключ и один поход ---------- */

  async function loadKey() {
    if (keyWord) return keyWord;
    if (bridge === 2) return '';
    try {
      /* Адрес собираем полным, без короткой записи: короткая перенимает вход из
         строки браузера, и обращение тогда срывается ещё до отправки. */
      const r = await fetch(location.origin + '/tbview/perenos/klyuch', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!r.ok) throw new Error('служба ответила кодом ' + r.status);
      const d = await r.json();
      if (!d || !d.ok || !d.key) throw new Error('служба не отдала слово-ключ');
      keyWord = d.key;
      bridge = 1;
      return keyWord;
    } catch (e) {
      bridge = 2;
      bridgeWhy = (e && e.message) || String(e);
      return '';
    }
  }

  async function probeOnParent(pid, req) {
    const w = frame && frame.contentWindow;
    if (!w) return;
    let out = { jr: 'pb', pid: pid, ok: false, error: 'передатчик недоступен' };
    try {
      const key = await loadKey();
      if (!key) {
        throw new Error('передатчик недоступен (' + bridgeWhy + ')');
      }
      const r = await fetch(location.origin + '/tbview/perenos', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Tb-Perenos': key },
        body: JSON.stringify(req || {}),
      });
      let d = null;
      try { d = await r.json(); } catch (e) { d = null; }
      if (!d) throw new Error('служба ответила кодом ' + r.status);
      if (d.ok) out = Object.assign({ jr: 'pb', pid: pid }, d);
      else out = { jr: 'pb', pid: pid, ok: false, error: d.error || 'передатчик отказал' };
    } catch (e) {
      out = { jr: 'pb', pid: pid, ok: false, error: (e && e.message) || String(e) };
    }
    try { w.postMessage(out, '*'); } catch (e) { /* кадр мог уже уйти */ }
  }

  /* Сохранить что-нибудь файлом: и вывод целиком, и то, что попросил код. */
  function saveFile(fileName, text) {
    const clean = String(fileName || 'вывод.txt').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120) || 'вывод.txt';
    try {
      const b = new Blob([text == null ? '' : String(text)], { type: 'text/plain;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(b);
      a.download = clean;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      push('note', 'сохранено файлом: ' + clean);
    } catch (e) {
      push('warn', 'сохранить файлом не вышло');
    }
  }

  function onMsg(e) {
    if (!frame || e.source !== frame.contentWindow) return;
    const d = e.data || {};
    /* Просьбы приходят двумя путями: из песочницы через кадр (jr) и прямо
       (k) — когда песочница работает без отдельного исполнителя. */
    if (d.jr === 'probe' || d.k === 'probe') { probeOnParent(d.pid, d.req); return; }
    if (d.jr === 'save' || d.k === 'save') { saveFile(d.name, d.text); return; }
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
    const t = allOut();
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
    <button class="chip small" onclick={() => saveFile('вывод-' + (name || 'код').replace(/\.[^.]+$/, '') + '.txt', allOut())}
            disabled={!lines.length}
            title="Сохранить весь вывод файлом — удобно приложить к письму или отправить в беседу">Скачать вывод</button>
    <button class="chip small" onclick={() => (lines = [])} disabled={!lines.length}
            title="Убрать строки вывода">Очистить</button>
    {#if ms}<span class="jr-ms">{ms} мс</span>{/if}
    <span class="jr-badge" title="Код в песочнице может обращаться в интернет, но не видит наше облако, беседы и ключи">интернет: включён</span>
  </div>

  <div class="jr-hint">
    чужой сайт браузеру своего ответа не отдаёт — такие адреса читает <b>probe(адрес, &#123;method, headers, body&#125;)</b>
    через наш сервер; вывод можно отдать файлом через <b>save(имя, текст)</b>; предел одного запуска — {LIMIT_MIN} мин
    {#if bridge === 2}<span class="jr-down"> · передатчик недоступен: на сервере ещё прежняя сборка службы</span>{:else if bridge === 1}<span class="jr-up"> · передатчик готов</span>{/if}
  </div>

  {#if ask}
    <div class="jr-ask">
      <span>Код выполнится в отдельной песочнице: нашего облака и бесед он не видит, зато <b>имеет доступ в интернет</b> и может ходить по чужим адресам через наш сервер.</span>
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
    {#each lines as l (l.id)}
      <div class="jr-line jr-{l.k}">{l.text}</div>
    {/each}
  </div>

  <iframe class="jr-frame" bind:this={frame} srcdoc={RUNNER_HTML + '<!--' + nonce + '-->'}
          sandbox="allow-scripts" onload={onLoad}
          title="Песочница выполнения кода"></iframe>
</div>
