/* Короткий сигнал о готовом ответе.
   Звук собирается прямо в браузере — никаких лишних файлов, и он не мешает,
   пока страница не получила ни одного действия от человека. */

let ctx = null;

function ac() {
  if (ctx) return ctx;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) ctx = new AC();
  } catch (e) { ctx = null; }
  return ctx;
}

/* Первое действие человека на странице «разблокирует» звук: браузеры не дают
   играть до первого нажатия. Дальше сигнал звучит всегда — и когда вы в чате,
   и когда вы в списке бесед. */
export function armSound() {
  const c = ac();
  try { if (c && c.state === 'suspended') c.resume(); } catch (e) { /* тихо */ }
}

/* Две ноты — короткое «дон-дин», как уведомление о готовом ответе. */
export function playDing() {
  const c = ac();
  if (!c) return;
  try {
    if (c.state === 'suspended') c.resume();
    const t0 = c.currentTime + 0.01;
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(0.22, t0 + 0.03);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.65);
    g.connect(c.destination);
    [880, 1319].forEach((f, i) => {
      const o = c.createOscillator();
      const at = t0 + i * 0.13;
      o.type = 'sine';
      o.frequency.setValueAtTime(f, at);
      o.connect(g);
      o.start(at);
      o.stop(at + 0.55);
    });
  } catch (e) { /* тишина вместо ошибки */ }
}
