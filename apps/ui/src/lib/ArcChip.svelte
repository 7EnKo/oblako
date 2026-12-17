<script>
  /* Кнопка «Скачать архив в браузер» — одна на всё приложение: и в облаке, и в
     беседе с помощником.

     Раньше условие её показа было записано отдельно в каждой панели, и они
     незаметно расходились: в одной кнопка была, в другой — нет. Теперь решение
     принимается только здесь, и разойтись ему больше негде.

     «Особые» упаковки кнопки не получают вовсе: xz и bz2 (и их родня) не
     разберёт ни браузер, ни служба — качать их в браузер бессмысленно. Обычный
     .gz — вообще не упаковка, а один сжатый файл: он показывается сразу, кнопка
     ему не нужна. */
  import { browserPack, singleGzName } from './preview.js';
  import { bytesText } from './api.js';

  let { name = '', hasArchive = false, hasEntries = false,
        local = false, busy = false, got = 0, pct = 0, on = null } = $props();

  const show = $derived((hasArchive || hasEntries) && browserPack(name) && !singleGzName(name));
  const title = $derived(local
    ? 'Архив скачан в браузер: записи читаются здесь же'
    : 'Скачать весь архив в браузер: без этого часть записей не открыть');
</script>

{#if show}
  <button class="chip small" {title} onclick={on}>
    {#if busy && got}Скачиваем: {pct ? pct + '% · ' : ''}{bytesText(got)}
    {:else if local}Архив скачан в браузер{:else}Скачать архив в браузер{/if}
  </button>
{/if}
