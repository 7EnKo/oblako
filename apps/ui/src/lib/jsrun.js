/* ============================================================
   Выполнение кода файла прямо в панели предпросмотра.

   Код запускается в отдельном кадре, у которого нет доступа к нашей
   странице: он не видит ни беседы, ни сохранённые данные, ни ключи. Сети
   при этом не лишаем — человек просил возможность обращаться из сниппета к
   чужому API и смотреть ответы. Чтобы «вечный цикл» убивался кнопкой, а не
   перезагрузкой вкладки, код уходит в отдельного фонового исполнителя; если
   браузер его не разрешит — запускаем прямо в кадре и честно об этом
   сообщаем в выводе.

   Почему кадр, а не страница: код из чужого набора по публичной ссылке не
   должен дотянуться до куки и ключей нашего облака. Кадр без права на своё
   происхождение их не видит.
   ============================================================ */

export const RUN_MS = 20 * 1000;   /* предел на один запуск */
export const RUN_LINES = 500;      /* больше этого вывода не показываем */

const JS_EXT = /\.(?:js|mjs|cjs)$/i;

/** Можно ли выполнить этот файл как код. */
export function isJsName(name) {
  return JS_EXT.test(String(name || '').trim());
}

/* Кадр-песочница. Наружу отдаёт только строки вывода; внутрь принимает
   «выполнить» и «остановить». Всё остальное — обвязка вокруг кода файла. */
export const RUNNER_HTML = `<!doctype html><html lang="ru"><head><meta charset="utf-8"></head><body>
<script>
var W = null, CUR = 0;
function toP(m) { try { parent.postMessage(m, '*'); } catch (e) {} }
function stopW(why) { if (W) { try { W.terminate(); } catch (e) {} W = null; } toP({ jr: 1, k: 'done', id: CUR, why: why || '' }); }

/* Обвязка: собираем вывод консоли, запросы в сеть и ошибки. */
function head() {
  return [
    'var OUT = function (k, t) { postMessage({ k: k, text: String(t) }); };',
    'function j(v) {',
    '  try {',
    '    if (typeof v === "string") return v;',
    '    if (v instanceof Error) return v.stack || String(v);',
    '    if (typeof v === "function") return String(v);',
    '    var s = JSON.stringify(v, function (key, val) {',
    '      if (val && typeof val === "object" && typeof val.then === "function") return "[обещание]";',
    '      return val;',
    '    }, 2);',
    '    return s === undefined ? String(v) : s;',
    '  } catch (e) { return String(v); }',
    '}',
    'function fmt(a) { var r = []; for (var i = 0; i < a.length; i++) r.push(j(a[i])); return r.join(" "); }',
    'try {',
    '  self.console.log = function () { OUT("log", fmt(arguments)); };',
    '  self.console.info = self.console.log;',
    '  self.console.debug = self.console.log;',
    '  self.console.warn = function () { OUT("warn", fmt(arguments)); };',
    '  self.console.error = function () { OUT("error", fmt(arguments)); };',
    '} catch (e) {}',
    'try {',
    '  var OF = self.fetch;',
    '  self.fetch = function () {',
    '    var a = arguments, u = "";',
    '    try { u = (typeof a[0] === "string") ? a[0] : (a[0] && a[0].url) || ""; } catch (e) {}',
    '    OUT("net", "\u2192 " + u);',
    '    var t0 = Date.now();',
    '    return OF.apply(self, a).then(function (r) {',
    '      OUT("net", "\u2190 " + r.status + " " + (r.statusText || "") + " (" + (Date.now() - t0) + " мс) " + u);',
    '      return r;',
    '    }, function (e) {',
    '      OUT("net", "\u2717 " + u + " \u2014 " + ((e && e.message) || e));',
    '      throw e;',
    '    });',
    '  };',
    '} catch (e) {}',
    'self.onerror = function (m) { OUT("error", String(m)); };',
    'self.addEventListener("unhandledrejection", function (e) {',
    '  OUT("error", "необработанная ошибка: " + ((e.reason && (e.reason.stack || e.reason.message)) || e.reason));',
    '});'
  ].join('\\n');
}

/* Код файла кладём внутрь обёртки как есть — без пересборки строк, чтобы
   номера строк в ошибках указывали на настоящие места в файле. Верхний
   await работает: обёртка асинхронная. */
function wrap(code) {
  return head() + '\\n' +
    '(async function () {\\n' +
    'try {\\n' +
    'var R = await (async function () {\\n' + code + '\\n})();\\n' +
    'if (R !== undefined) OUT("result", j(R));\\n' +
    '} catch (e) { OUT("error", (e && (e.stack || e.message)) || String(e)); }\\n' +
    'postMessage({ k: "done" });\\n' +
    '})();\\n';
}

function runHere(src) {
  var s = document.createElement('script');
  s.textContent = src;
  document.body.appendChild(s);
}

function run(d) {
  stopW();
  CUR = d.id;
  var src = wrap(String(d.code || ''));
  var w = null;
  try {
    var url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    w = new Worker(url);
  } catch (e) { w = null; }
  if (!w) {
    toP({ jr: 1, k: 'note', id: CUR, text: 'отдельный исполнитель недоступен — запускаю прямо в песочнице: при вечном цикле кнопка «Остановить» не поможет' });
    runHere(src);
    return;
  }
  W = w;
  w.onmessage = function (ev) {
    var m = ev.data || {};
    m.jr = 1; m.id = CUR;
    toP(m);
    if (m.k === 'done') { try { w.terminate(); } catch (e) {} if (W === w) W = null; }
  };
  w.onerror = function (err) {
    var t = (err && (err.message || err.filename)) || 'код не запустился';
    toP({ jr: 1, k: 'error', id: CUR, text: String(t) });
    toP({ jr: 1, k: 'done', id: CUR });
    try { w.terminate(); } catch (e) {}
    if (W === w) W = null;
  };
}

addEventListener('message', function (e) {
  var d = e.data || {};
  if (d.jr === 'run') { run(d); return; }
  if (d.jr === 'stop') { stopW('остановлено'); return; }
  if (d.jr === 1) return;
  if (d.k) toP({ jr: 1, k: d.k, id: CUR, text: d.text, why: d.why });
});

toP({ jr: 1, k: 'ready' });
</script>
</body></html>`;
