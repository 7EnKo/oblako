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

   Передатчик. Браузеру читать ответ чужого сайта запрещено правилом «чужой
   источник»: запрос уходит, а тело показывать нельзя. Поэтому сниппет в
   песочнице может ходить по любому адресу через probe(...) — просьба уходит
   наверх, в панель, а панель спрашивает нашу службу, которая читает чужой
   ответ сама. Так работают и те сайты, которые обычному fetch не отдают
   ничего. Ключи и печеньки облака при этом остаются наверху: в песочнице их
   нет.
   ============================================================ */

export const RUN_MS = 10 * 60 * 1000;   /* предел на один запуск: 10 минут */
export const RUN_LINES = 20000;         /* столько строк вывода держим в памяти */

const JS_EXT = /\.(?:js|mjs|cjs|jsx)$/i;

/** Можно ли выполнить этот файл как код. */
export function isJsName(name) {
  return JS_EXT.test(String(name || '').trim());
}

/* Мост к передатчику. Живёт и в исполнителе, и в кадре: код в песочнице не
   может сам прочитать чужой ответ, поэтому просьба уходит наверх, а ответ
   возвращается сюда же и превращается в привычный Response.

   UP — «на ступень выше»: у исполнителя это кадр, у кадра — панель. */
const BRIDGE_BODY = [
  'var WAIT = {}, PN = 0;',
  'function askP(req) {',
  '  return new Promise(function (res, rej) {',
  '    var pid = ++PN;',
  '    var killer = setTimeout(function () {',
  '      if (WAIT[pid]) { delete WAIT[pid]; rej(new Error("\\u043f\\u0435\\u0440\\u0435\\u0434\\u0430\\u0442\\u0447\\u0438\\u043a \\u043d\\u0435 \\u043e\\u0442\\u0432\\u0435\\u0442\\u0438\\u043b \\u0437\\u0430 90 \\u0441")); }',
  '    }, 90000);',
  '    WAIT[pid] = { res: res, rej: rej, kill: killer };',
  '    UP({ k: "probe", pid: pid, req: req });',
  '  });',
  '}',
  'addEventListener("message", function (e) {',
  '  var d = e.data || {};',
  '  if (d.jr !== "pb") return;',
  '  var w = WAIT[d.pid];',
  '  if (!w) return;',
  '  delete WAIT[d.pid];',
  '  clearTimeout(w.kill);',
  '  if (d.ok) w.res(d); else w.rej(new Error(d.error || "\\u043f\\u0435\\u0440\\u0435\\u0434\\u0430\\u0442\\u0447\\u0438\\u043a \\u043e\\u0442\\u043a\\u0430\\u0437\\u0430\\u043b"));',
  '});',
  'function b64toBytes(s) {',
  '  try {',
  '    var bin = atob(s), out = new Uint8Array(bin.length);',
  '    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);',
  '    return out;',
  '  } catch (e) { return ""; }',
  '}',
  'function mkResp(d) {',
  '  var body = d.body_b64 ? b64toBytes(d.body_b64) : (d.body == null ? "" : String(d.body));',
  '  var pod = (d.status === 204 || d.status === 304) ? null : body;',
  '  /* Заголовки чужого ответа переносим как есть: по ним код решает, что ему\n     вернули — JSON, страницу или файл. Служебные (длина, сжатие, связь) не\n     переносим: тело мы отдаём уже разобранным. */',
  '  var hh = new Headers(), skip = { "content-length": 1, "content-encoding": 1, "transfer-encoding": 1, "connection": 1 };',
  '  for (var hk in (d.headers || {})) {',
  '    if (skip[String(hk).toLowerCase()]) continue;',
  '    try { hh.set(String(hk), String(d.headers[hk])); } catch (e) {}',
  '  }',
  '  try { return new Response(pod, { status: d.status, statusText: d.status_text || "", headers: hh }); } catch (e) {}',
  '  var text = typeof body === "string" ? body : "";',
  '  var get = function (n) {',
  '    var want = String(n).toLowerCase();',
  '    for (var k in (d.headers || {})) { if (String(k).toLowerCase() === want) return String(d.headers[k]); }',
  '    return null;',
  '  };',
  '  return {',
  '    ok: d.status >= 200 && d.status < 300,',
  '    status: d.status,',
  '    statusText: d.status_text || "",',
  '    url: d.final_url || "",',
  '    headers: { get: get },',
  '    text: function () { return Promise.resolve(text); },',
  '    json: function () { return Promise.resolve(JSON.parse(text)); }',
  '  };',
  '}',
  'function probe(url, opts) {',
  '  opts = opts || {};',
  '  var req = { url: String(url), method: String(opts.method || "GET").toUpperCase() };',
  '  var h = {}, k0;',
  '  for (k0 in (opts.headers || {})) { if (opts.headers[k0] != null) h[k0] = String(opts.headers[k0]); }',
  '  var b = opts.body;',
  '  if (typeof b === "string") { req.body = b; }',
  '  else if (b != null) {',
  '    req.body = j(b);',
  '    if (!h["Content-Type"] && !h["content-type"]) h["Content-Type"] = "application/json";',
  '  }',
  '  if (Object.keys(h).length) req.headers = h;',
  '  if (opts.timeout) req.timeout = opts.timeout;',
  '  OUT("net", "\\u2192 " + req.method + " " + req.url + "  (\\u0447\\u0435\\u0440\\u0435\\u0437 \\u043d\\u0430\\u0448 \\u0441\\u0435\\u0440\\u0432\\u0435\\u0440" + (opts.note ? ": " + opts.note : "") + ")");',
  '  var t0 = Date.now();',
  '  return askP(req).then(function (d) {',
  '    OUT("net", "\\u2190 " + d.status + " " + (d.status_text || "") + " (" + (Date.now() - t0) + " \\u043c\\u0441, " + d.size + " \\u0431\\u0430\\u0439\\u0442) " + (d.final_url || req.url) + (d.cut ? "  [\\u043e\\u0442\\u0432\\u0435\\u0442 \\u0443\\u043a\\u043e\\u0440\\u043e\\u0447\\u0435\\u043d]" : ""));',
  '    return mkResp(d);',
  '  });',
  '}',
  'function probeJson(url, opts) { return probe(url, opts).then(function (r) { return r.json(); }); }',
  'function probeText(url, opts) { return probe(url, opts).then(function (r) { return r.text(); }); }',
  'function save(name, text) {',
  '  UP({ k: "save", name: String(name || "\\u0432\\u044b\\u0432\\u043e\\u0434.txt"), text: String(text == null ? "" : text) });',
  '  return "\\u0441\\u043e\\u0445\\u0440\\u0430\\u043d\\u0435\\u043d\\u043e: " + name;',
  '}'
].join('\n');

const UP_WORKER = 'function (m) { try { postMessage(m); } catch (e) {} }';
const UP_FRAME = "function (m) { try { parent.postMessage(m, '*'); } catch (e) {} }";

function bridge(up) {
  return 'var UP = ' + up + ';\n' + BRIDGE_BODY;
}

/* Кадр-песочница. Наружу отдаёт только строки вывода и просьбы к передатчику;
   внутрь принимает «выполнить», «остановить» и ответы передатчика. */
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
    '    OUT("net", "\\u2192 " + u);',
    '    var t0 = Date.now();',
    '    return OF.apply(self, a).then(function (r) {',
    '      OUT("net", "\\u2190 " + r.status + " " + (r.statusText || "") + " (" + (Date.now() - t0) + " \\u043c\\u0441) " + u);',
    '      return r;',
    '    }, function (e) {',
    '      OUT("net", "\\u2717 " + u + " \\u2014 " + ((e && e.message) || e));',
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
  return head() + '\\n' + ${JSON.stringify(bridge(UP_WORKER))} + '\\n' +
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
    /* Просьбы исполнителя идут наверх: к передатчику и на сохранение файлом.
       Проверяем их здесь, а не только в слушателе окна: от исполнителя вести
       приходят именно сюда. */
    if (m.k === 'probe') { toP({ jr: 'probe', pid: m.pid, req: m.req }); return; }
    if (m.k === 'save') { toP({ jr: 'save', name: m.name, text: m.text }); return; }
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

${bridge(UP_FRAME)}

addEventListener('message', function (e) {
  var d = e.data || {};
  if (d.jr === 'run') { run(d); return; }
  if (d.jr === 'stop') { stopW('остановлено'); return; }
  /* Ответ передатчика: исполнителю, а если его нет — мосту выше (он в этом же
     кадре и уже разберёт ответ сам). */
  if (d.jr === 'pb') { if (W) { try { W.postMessage(d); } catch (err) {} } return; }
  if (d.jr === 1) return;
  if (d.k) toP({ jr: 1, k: d.k, id: CUR, text: d.text, why: d.why });
});

toP({ jr: 1, k: 'ready' });
</script>
</body></html>`;
