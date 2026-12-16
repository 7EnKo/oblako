/* ============================================================
   Боковая панель просмотра: одно общее устройство для облака и беседы.

   Раньше в беседе панель можно было растянуть за левый край, а в облаке
   нет; ширина запоминалась только в беседе. Правила ширины, «зажима» и
   запоминания теперь лежат здесь, поэтому панель ведёт себя одинаково и
   там, и там, и ширина у неё одна на оба места.
   ============================================================ */

export const PV_W_KEY = 'tb.pv.width';   /* где храним ширину панели */
export const PV_W_MIN = 300;             /* уже этого панель не сделать */
const PV_W_ROOM = 90;                    /* столько места оставляем странице слева */

/* Сколько места занимает левая панель страницы: список бесед в беседе,
   список разделов в прочих местах. Панель просмотра не должна заезжать на неё —
   иначе её левый край (за него тянут, чтобы менять ширину) уходит под неё,
   и сузить панель обратно становится нечем. */
function leftRailRight() {
  if (typeof document === 'undefined') return 0;
  try {
    const el = document.querySelector('.msg-side.open, .side.open');
    if (!el) return 0;
    const r = el.getBoundingClientRect();
    return r.width > 40 ? Math.round(r.right) : 0;
  } catch (e) { return 0; }
}

/* Предел ширины: панель не должна закрывать всю страницу и не должна
   накрывать левую панель. */
export function pvMaxWidth() {
  const vw = (typeof window !== 'undefined' && window.innerWidth) ? window.innerWidth : 1200;
  const rail = leftRailRight();
  const room = Math.max(PV_W_ROOM, rail + PV_W_ROOM);
  return Math.max(PV_W_MIN + 60, vw - room);
}

/* Ширина, которую человек задал раньше (ноль — не задавал). */
export function pvSavedWidth() {
  try {
    const v = Number(localStorage.getItem(PV_W_KEY) || 0);
    return v >= PV_W_MIN ? v : 0;
  } catch (e) { return 0; }
}

export function pvSaveWidth(w) {
  try { localStorage.setItem(PV_W_KEY, String(Math.round(w))); } catch (e) { /* необязательно */ }
}

export function pvForgetWidth() {
  try { localStorage.removeItem(PV_W_KEY); } catch (e) { /* необязательно */ }
}

/* Как выглядит заданная ширина: пусто — значит ширина по оформлению. */
export function pvWidthStyle(w) {
  return w ? ('width: ' + Math.round(w) + 'px') : '';
}

export function pvClampWidth(w) {
  return Math.min(pvMaxWidth(), Math.max(PV_W_MIN, w));
}
