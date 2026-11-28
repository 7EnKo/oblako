/* Как читать стили документа Word. Word пишет имена стилей на языке
   системы, поэтому заголовки в русских файлах называются «Заголовок 1», а в
   английских — «Heading 1»: перечисляем оба вида, чтобы заголовки, названия
   и подзаголовки не превращались в обычный абзац.

   Отдельный файл: его одного достаточно и в фоновом разборе документа,
   где тянуть всю библиотеку показа незачем. */
export const DOCX_STYLE_MAP = [
  "p[style-name='Heading 1'] => h1:fresh",
  "p[style-name='Heading 2'] => h2:fresh",
  "p[style-name='Heading 3'] => h3:fresh",
  "p[style-name='Heading 4'] => h4:fresh",
  "p[style-name='Heading 5'] => h5:fresh",
  "p[style-name='Heading 6'] => h6:fresh",
  "p[style-name='Заголовок 1'] => h1:fresh",
  "p[style-name='Заголовок 2'] => h2:fresh",
  "p[style-name='Заголовок 3'] => h3:fresh",
  "p[style-name='Заголовок 4'] => h4:fresh",
  "p[style-name='Заголовок 5'] => h5:fresh",
  "p[style-name='Заголовок 6'] => h6:fresh",
  "p[style-name='заголовок 1'] => h1:fresh",
  "p[style-name='заголовок 2'] => h2:fresh",
  "p[style-name='заголовок 3'] => h3:fresh",
  "p[style-name='заголовок 4'] => h4:fresh",
  "p[style-name='заголовок 5'] => h5:fresh",
  "p[style-name='заголовок 6'] => h6:fresh",
  "p[style-name='Title'] => h1:fresh",
  "p[style-name='Название'] => h1:fresh",
  "p[style-name='название'] => h1:fresh",
  "p[style-name='Subtitle'] => h2:fresh",
  "p[style-name='Подзаголовок'] => h2:fresh",
  "p[style-name='подзаголовок'] => h2:fresh",
  "p[style-name='Quote'] => blockquote:fresh",
  "p[style-name='Цитата'] => blockquote:fresh",
  "p[style-name='цитата'] => blockquote:fresh",
  "p[style-name='Intense Quote'] => blockquote:fresh",
  "p[style-name='Выделенная цитата'] => blockquote:fresh",
  "p[style-name='выделенная цитата'] => blockquote:fresh",
  "p[style-name='List Paragraph'] => p:fresh",
  "r[style-name='Strong'] => strong",
  "r[style-name='Emphasis'] => em",
  "r[style-name='Курсив'] => em",
  "b => strong",
  "i => em",
  "u => u"
];
