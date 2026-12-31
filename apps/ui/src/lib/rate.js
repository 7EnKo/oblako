/* Курс китайского юаня к рублю по данным ЦБ РФ. Нужен только чтобы рядом
   с оценкой стоимости ответа показать её же в рублях. Спрашиваем редко:
   держим число в памяти и в браузере, обновляем раз в 12 часов. Если
   спросить не удалось — остаётся прошлое значение, а без него показываем
   только юани. */
const KEY = 'tb.ai.cnyRub';
const TTL = 12 * 3600 * 1000;
let mem = 0;
let at = 0;
let busy = null;

/* Курс, который уже знаем, без похода в сеть. */
export function cnyRubKnown() {
  if (mem) return mem;
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (s && Number(s.v) > 0) {
      mem = Number(s.v);
      at = Number(s.t) || 0;
      return mem;
    }
  } catch (e) { /* необязательно */ }
  return 0;
}

function parseCny(txt) {
  const parts = String(txt || '').split(/<Valute\b/i).slice(1);
  for (const p of parts) {
    if (!/<CharCode>\s*CNY\s*<\/CharCode>/i.test(p)) continue;
    const nom = /<Nominal>\s*([\d\s]+)\s*<\/Nominal>/i.exec(p);
    const val = /<Value>\s*([\d\s.,]+)\s*<\/Value>/i.exec(p);
    if (!val) continue;
    const v = parseFloat(val[1].replace(/\s/g, '').replace(',', '.'));
    const n = nom ? parseFloat(nom[1].replace(/\s/g, '')) : 1;
    if (v > 0 && n > 0) return v / n;
  }
  return 0;
}

/* Свежий курс: из памяти, из браузера или с сервера. */
export async function cnyRub() {
  const known = cnyRubKnown();
  if (known && Date.now() - at < TTL) return known;
  if (busy) return busy;
  busy = (async () => {
    try {
      const res = await fetch('/cloud/rate.xml', { credentials: 'same-origin' });
      if (!res.ok) throw new Error('rate ' + res.status);
      /* Таблица ЦБ приходит в windows-1251 — читаем как байты. */
      const buf = await res.arrayBuffer();
      let txt = '';
      try { txt = new TextDecoder('windows-1251').decode(buf); }
      catch (e) { txt = new TextDecoder('utf-8').decode(buf); }
      const v = parseCny(txt);
      if (!(v > 0)) throw new Error('rate parse');
      mem = v;
      at = Date.now();
      try { localStorage.setItem(KEY, JSON.stringify({ v: mem, t: at })); } catch (e) { /* необязательно */ }
      return mem;
    } catch (e) {
      return known || 0;
    } finally {
      busy = null;
    }
  })();
  return busy;
}
