/* ============================================================
   Разбор ответа ИИ и аккуратный показ текста.
   Никакого чужого HTML мы не вставляем: сначала всё экранируется,
   потом добавляется только простое оформление (жирный, списки, код).
   ============================================================ */

/* Достать текст из кусочка ответа. Сервис присылает разные формы,
   поэтому проверяем самые частые места. */
export function sliceText(payload) {
  return deep(payload && payload.content, 0);
}

function deep(node, depth) {
  if (node == null || depth > 5) return '';
  if (typeof node === 'string') {
    const t = node.trim();
    if (t && (t.charAt(0) === '{' || t.charAt(0) === '[')) {
      try { return deep(JSON.parse(t), depth + 1); } catch (e) { return node; }
    }
    return node;
  }
  if (typeof node === 'object') {
    const keys = ['answer', 'text', 'content', 'msg', 'value', 'result', 'msg_info', 'data'];
    for (const k of keys) {
      if (node[k] !== undefined) {
        const r = deep(node[k], depth + 1);
        if (r) return r;
      }
    }
  }
  return '';
}

export function isEnd(p) { return !!(p && (p.is_end === 1 || p.is_end === true)); }
export function isFailed(p) { return !!(p && (p.is_failed === 1 || p.is_failed === true)); }

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* Простое, безопасное оформление текста ответа. */
export function niceText(src) {
  const blocks = [];
  const hold = (html) => { blocks.push(html); return '\u0000B' + (blocks.length - 1) + '\u0000'; };

  let s = esc(src == null ? '' : src);

  // тройные блоки кода
  s = s.replace(/```([a-zA-Z0-9+#-]*)\n?([\s\S]*?)```/g, (m, lang, code) =>
    hold('<pre class="ai-code">' + code.replace(/\s+$/, '') + '</pre>'));
  // одиночные — на случай незакрытого блока
  s = s.replace(/```([a-zA-Z0-9+#-]*)\n?([\s\S]*)$/g, (m, lang, code) =>
    hold('<pre class="ai-code">' + code.replace(/\s+$/, '') + '</pre>'));
  // строчный код
  s = s.replace(/`([^`\n]+)`/g, (m, code) => hold('<code class="ai-inline">' + code + '</code>'));

  // выделения
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>');
  // заголовки
  s = s.replace(/^#{1,4}\s*(.+)$/gm, '<div class="ai-h">$1</div>');

  // списки: сначала обычные, потом нумерованные
  s = s.replace(/^\s*[-*•]\s+(.+)$/gm, '<li>$1</li>');
  s = s.replace(/(<li>[\s\S]*?<\/li>)(?!\s*<li>)/g, '<ul>$1</ul>');
  s = s.replace(/^\s*(\d{1,2})[.)]\s+(.+)$/gm, '<li>$2</li>');
  s = s.replace(/(<li>[\s\S]*?<\/li>)(?!\s*<li>)/g, '<ol>$1</ol>');

  // ссылки — только обычные, без служебных схем
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
    '<a href="$2" target="_blank" rel="noreferrer">$1</a>');

  // абзацы
  s = s.replace(/\n{2,}/g, '</p><p>');
  s = s.replace(/\n/g, '<br>');
  s = '<p>' + s + '</p>';

  // вернуть блоки на место
  s = s.replace(/\u0000B(\d+)\u0000/g, (m, i) => blocks[Number(i)] || '');
  return s;
}

export function plainText(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

/* Свой вопрос показываем так, как его набрали: переносы строк сохраняем.
   Всё экранируется, поэтому вставка безопасна. */
export function niceUserText(src) {
  const s = esc(src == null ? '' : src).replace(/\r\n?/g, '\n').replace(/\n/g, '<br>');
  return '<p>' + s + '</p>';
}
