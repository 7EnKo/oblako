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
  let editEl = $state(null);   /* место, где живёт редактор */
  let plain = $state(false);   /* редактор не доехал — оставляем простое поле */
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
  let view = null;             /* сам редактор */

  const LIMIT_MIN = Math.round(RUN_MS / 60000);
  const lineCount = $derived(src ? src.split('\n').length : 0);

  /* Отступы в выводе показываем знаками: пробел — точка, табуляция — стрелка.
     Без этого два разных отступа выглядят одинаково. */
  function lead(t) {
    const m = /^[ \t]+/.exec(t || '');
    return m ? m[0].replace(/ /g, '·').replace(/\t/g, '→') : '';
  }
  function otst(t) {
    return String(t || '').replace(/^[ \t]+/, '');
  }

  /* В панели открыли другой файл — показываем его код, а прежний вывод убираем. */
  $effect(() => {
    const c = code;
    src = c;
    lines = [];
    ms = 0;
    running = false;
    clearTimeout(timer);
    /* В панели открыли другой файл — меняем и то, что в редакторе. */
    if (view && view.state.doc.toString() !== c) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: c } });
    }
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
    if (running) return;
    run();
  }

  function run() {
    if (running) return;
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

  /* Собираем редактор: нумерация строк слева, отметки пробелов и табуляций,
     подсветка разбора, история правок. Tab ставит отступ, а не уводит фокус.
     Редактор — готовый, CodeMirror, и приезжает только когда панель открыта:
     остальные разделы эти килобайты не тянут. */
  let gone = false;

  async function makeEditor(el) {
    let m;
    try {
      m = await Promise.all([
        import('@codemirror/view'), import('@codemirror/state'), import('@codemirror/commands'),
        import('@codemirror/language'), import('@codemirror/lang-javascript')
      ]);
    } catch (e) {
      plain = true;
      return null;
    }
    const [vw, st, cm, lg, js] = m;
    const ext = [
      vw.lineNumbers(), vw.highlightActiveLineGutter(), vw.highlightActiveLine(),
      cm.history(), vw.drawSelection(), vw.dropCursor(), vw.rectangularSelection(), vw.crosshairCursor(),
      vw.highlightWhitespace(), lg.bracketMatching(), lg.indentOnInput(),
      lg.syntaxHighlighting(lg.defaultHighlightStyle, { fallback: true }),
      js.javascript(),
      lg.indentUnit.of('  '),
      st.EditorState.tabSize.of(2),
      vw.keymap.of([cm.indentWithTab, ...cm.defaultKeymap, ...cm.historyKeymap]),
      vw.EditorView.updateListener.of((u) => { if (u.docChanged) src = u.state.doc.toString(); }),
      vw.EditorView.theme({
        '&': { height: '100%', fontSize: '12.5px', color: 'var(--text)' },
        '.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace', lineHeight: '1.6', overflow: 'auto' },
        '.cm-content': { padding: '8px 0', tabSize: '2', fontVariantLigatures: 'none', caretColor: 'var(--accent)' },
        '.cm-line': { padding: '0 10px' },
        '.cm-gutters': { backgroundColor: 'var(--panel-2)', color: 'var(--muted)', border: 'none', borderRight: '1px solid var(--line)' },
        '.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 6px', minWidth: '30px' },
        '.cm-activeLine': { backgroundColor: 'rgba(127,127,127,.08)' },
        '.cm-activeLineGutter': { backgroundColor: 'rgba(127,127,127,.12)' },
        '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)' },
        '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'rgba(96,165,250,.28)' },
        '.cm-highlightSpace': { backgroundImage: 'radial-gradient(circle at 50% 60%, rgba(148,163,184,.85) .7px, transparent 1px)' },
        '.cm-highlightTab': { borderBottom: '1px dashed rgba(148,163,184,.85)' }
      })
    ];
    if (gone) return null;
    return new vw.EditorView({ parent: el, state: st.EditorState.create({ doc: src, extensions: ext }) });
  }

  /* Ctrl+Enter (или ⌘+Enter) — выполнить, не уходя с клавиатуры. */
  function onKey(e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      if (!running) start();
    }
  }

  onMount(() => {
    window.addEventListener('message', onMsg);
    makeEditor(editEl).then((v) => {
      if (!gone) view = v;
      else if (v) v.destroy();
    });
    return () => {
      gone = true;
      window.removeEventListener('message', onMsg);
      if (view) { view.destroy(); view = null; }
    };
  });
  onDestroy(() => { clearTimeout(timer); clearTimeout(stopTimer); });
</script>

<svelte:window onkeydown={onKey} />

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
    код идёт в отдельную песочницу: нашего облака и бесед он не видит, зато <b>имеет доступ в интернет</b>
    и читает чужие адреса через <b>probe(адрес, &#123;method, headers, body&#125;)</b>; вывод можно отдать файлом
    через <b>save(имя, текст)</b>; предел одного запуска — {LIMIT_MIN} мин; запуск ещё и по <b>Ctrl+Enter</b>
    {#if bridge === 2}<span class="jr-down"> · передатчик недоступен: на сервере ещё прежняя сборка службы</span>{:else if bridge === 1}<span class="jr-up"> · передатчик готов</span>{/if}
  </div>

  <div class="jr-pane">
    <div class="jr-pane-head">
      <span class="jr-pane-t">Код файла</span>
      <span class="jr-pane-n">{name || 'без имени'} · строк: {lineCount}</span>
      <span class="jr-pane-h">пробелы — точки, табуляция — штрих</span>
    </div>
    <div class="jr-box">
      {#if plain}
        <textarea class="jr-plain" bind:value={src} spellcheck="false"
                  aria-label="Код файла {name}"></textarea>
      {:else}
        <div class="jr-edit" bind:this={editEl} aria-label="Код файла {name}"></div>
      {/if}
    </div>
  </div>

  <div class="jr-pane">
    <div class="jr-pane-head">
      <span class="jr-pane-t">Вывод</span>
      <span class="jr-pane-n">строк: {lines.length}{ms ? ' · ' + ms + ' мс' : ''}</span>
      <span class="jr-pane-h">отступы — точки и стрелки</span>
    </div>
    <div class="jr-box jr-box-out">
      <div class="jr-out" bind:this={outEl} aria-live="polite">
        {#if !lines.length}
          <div class="jr-empty">Вывод появится здесь: строки консоли, запросы в сеть и ошибки.</div>
        {/if}
        {#each lines as l (l.id)}
          <div class="jr-line jr-{l.k}"><span class="jr-ws">{lead(l.text)}</span>{otst(l.text)}</div>
        {/each}
      </div>
    </div>
  </div>

  <iframe class="jr-frame" bind:this={frame} srcdoc={RUNNER_HTML + '<!--' + nonce + '-->'}
          sandbox="allow-scripts" onload={onLoad}
          title="Песочница выполнения кода"></iframe>
</div>
