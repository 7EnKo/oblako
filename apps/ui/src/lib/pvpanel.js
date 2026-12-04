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

/* Предел ширины: панель не должна закрывать всю страницу. */
export function pvMaxWidth() {
  const vw = (typeof window !== 'undefined' && window.innerWidth) ? window.innerWidth : 1200;
  return Math.max(PV_W_MIN + 60, vw - PV_W_ROOM);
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
