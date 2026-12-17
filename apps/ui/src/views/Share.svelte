<script>
  import { stopPropagation } from 'svelte/legacy';

  import { onMount } from 'svelte';
  /* Надпись о ходе работы берём из общего места: та же анимация, что в
     облаке и в беседе. */
  import Busy from '../lib/Busy.svelte';
  import { base } from '$app/paths';
  import * as api from '../lib/api.js';
  import { sizeText } from '../lib/aiAttach.js';
  /* Разбор записи архива — тот же, что в облаке и в беседе: иначе на странице
     ссылки одна и та же запись ведёт себя иначе, чем в остальных просмотрах. */
  import { readZipEntryByParts, keepEntryCopy, saveEntryCopy, textFromBytes } from '../lib/preview.js';

  /**
   * @typedef {Object} Props
   * @property {string} [arg]
   */

  /** @type {Props} */
  let { arg = '' } = $props();

  const IMAGE = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'avif', 'heic', 'heif', 'jfif', 'ico'];
  const VIDEO = ['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'wmv', 'flv', '3gp', 'mpeg', 'mpg', 'ts'];
  const AUDIO = ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'wma', 'amr'];
  const TEXT = ['txt', 'md', 'markdown', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'css', 'scss', 'less',
    'html', 'htm', 'json', 'csv', 'xml', 'yml', 'yaml', 'ini', 'cfg', 'conf', 'log', 'sh', 'bash', 'bat', 'cmd',
    'sql', 'svelte', 'vue', 'java', 'c', 'h', 'cpp', 'hpp', 'go', 'rs', 'php', 'rb', 'toml', 'patch', 'diff',
    'srt', 'vtt', 'env', 'gitignore'];
  const ARCH = ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz'];

  function extName(n) {
    const s = String(n || '');
    const dot = s.lastIndexOf('.');
    return dot >= 0 && dot < s.length - 1 ? s.slice(dot + 1).toLowerCase() : '';
  }

  function kindOf(n) {
    const e = extName(n);
    if (IMAGE.indexOf(e) >= 0) return 'image';
    if (VIDEO.indexOf(e) >= 0) return 'video';
    if (AUDIO.indexOf(e) >= 0) return 'audio';
    if (e === 'pdf') return 'pdf';
    if (TEXT.indexOf(e) >= 0) return 'text';
    if (ARCH.indexOf(e) >= 0) return 'archive';
    return 'other';
  }

  let name = $state('');
  let size = $state(0);
  let docId = '';
  let raw = $state('');
  let site = $state('');
  let busy = $state(true);
  let inside = $state(false);
  let tabBusy = $state(false);
  let note = $state('');
  let text = $state('');
  let entries = $state([]);
  let part = $state(false);      // перечень архива показан не весь
  let tab = $state('');
  let tabText = $state('');
  let direct = false;   // (не используется: к службе напрямую не обращаемся)
  let next = $state(null);      // с какого места продолжать большой текст
  let total = $state(0);        // сколько всего в файле
  let moreBusy = $state(false);

  let kind = $derived(kindOf(name));
  let ext = $derived(extName(name));
  let helper = $derived(raw ? api.blobUrl(raw, name, '', false) : '');
  let src = $derived(raw ? helper : '');   // всегда через нашу сторону, без адресов службы
  let dl = $derived(raw ? api.blobUrl(raw, name, '', true) : '');
  let kindLabel = $derived(({ image: 'изображение', video: 'видео', audio: 'звук', pdf: 'документ PDF',
                    text: 'текстовый файл', archive: 'архив', other: 'файл' })[kind]);

  onMount(async () => {
    const p = new URLSearchParams(String(arg || '').replace(/^\?/, ''));
    docId = p.get('doc_id') || '';
    name = p.get('name') || '';
    size = Number(p.get('size') || 0) || 0;
    if (!docId) {
      busy = false;
      note = 'В ссылке нет данных о файле. Возможно, она скопирована не полностью.';
      return;
    }
    const f = { doc_id: docId, filename: name };
    try { raw = await api.rawUrlOf(f); } catch (e) { raw = ''; }
    try { site = await api.serviceShareUrl(f); } catch (e) { site = ''; }
    busy = false;
    if (!raw) {
      note = 'Служба не отдала этот файл — возможно, ссылка устарела или доступ закрыт.';
      return;
    }
    if (kind === 'text' || kind === 'archive') loadInside();
  });

  /* Что внутри текстового файла или архива. */
  /* Большой текст отдаётся порциями: тут добираем следующую и держим место
     чтения — страница не должна прыгать к началу, когда порция доехала. */
  let gestureAt = 0;
  onMount(() => {
    const touch = () => { gestureAt = Date.now(); };
    const near = () => {
      if (!next || moreBusy) return;
      if (Date.now() - gestureAt > 1200) return;
      if (window.innerHeight + window.scrollY >= document.body.scrollHeight - 200) more();
    };
    window.addEventListener('wheel', touch, { passive: true });
    window.addEventListener('touchstart', touch, { passive: true });
    window.addEventListener('scroll', near, { passive: true });
    return () => {
      window.removeEventListener('wheel', touch);
      window.removeEventListener('touchstart', touch);
      window.removeEventListener('scroll', near);
    };
  });

  async function more() {
    if (!next || moreBusy) return;
    moreBusy = true;
    const from = next;
    const y = window.scrollY;
    try {
      const res = await fetch(api.moreUrl(raw, name, from), { credentials: 'same-origin' });
      const d = await res.json();
      if (d && typeof d.text === 'string') text = (text || '') + d.text;
      next = (d && d.next) || null;
      if (d && d.size) total = Number(d.size) || total;
    } catch (e) { /* следующая попытка доберёт остаток */ }
    moreBusy = false;
    requestAnimationFrame(() => { try { window.scrollTo(0, y); } catch (e) {} });
  }

  async function loadInside() {
    if (!raw) return;
    inside = true;
    tab = '';
    tabText = '';
    entries = [];
    text = '';
    try {
      const res = await fetch(api.inspectUrl(raw, name), { credentials: 'same-origin' });
      const d = await res.json();
      if (d && d.kind === 'text') { text = d.text || ''; next = d.next || null; total = Number(d.size) || 0; }
      else if (d && d.kind === 'zip') {
        entries = d.entries || [];
        part = !!d.partial;
        const first = entries.filter((x) => x.text)[0] || entries[0];
        if (first) openEntry(first.name);
      } else note = 'Содержимое посмотреть не вышло — файл можно скачать.';
    } catch (e) { note = 'Содержимое посмотреть не вышло — файл можно скачать.'; }
    inside = false;
  }

  async function openEntry(nm) {
    const entry = entries.filter((x) => x.name === nm)[0] || {};
    tab = nm;
    tabBusy = true;
    tabText = 'Открываем…';
    if (entry.text) {
      try {
        const res = await fetch(api.pieceUrl(raw, name, nm), { credentials: 'same-origin' });
        const d = await res.json();
        const got = (d && d.text) || '';
        if (got) { tabText = got; tabBusy = false; return; }
      } catch (e) { /* ниже берём запись прямо из архива */ }
    }
    /* Служба запись не отдала — берём её из самого архива, по частям: тем же
       способом, что и в облаке с беседой. Целиком архив при этом не тянется. */
    let bytes = null;
    try { bytes = await readZipEntryByParts(raw, entry, {}); } catch (e) { bytes = null; }
    if (tab !== nm) return;
    if (bytes && bytes.length) {
      /* Копия записи остаётся у нас — скачивание возьмёт именно её. */
      keepEntryCopy(nm, bytes, Number(entry.size) || 0);
      tabText = textFromBytes(bytes) || 'Эту запись не покажем — её можно скачать.';
      tabBusy = false;
      return;
    }
    tabText = 'Эту запись не покажем — её можно скачать.';
    tabBusy = false;
  }

  function entryDownload(nm) {
    if (!raw) return;
    const only = String(nm || '').split('/').pop() || nm;
    /* Запись уже показывали — её содержимое у нас в руках: отдаём эту же
       копию, а не тянем тот же файл заново. */
    const rec = (entries || []).filter((x) => x.name === nm)[0] || {};
    if (saveEntryCopy(nm, only, Number(rec.size) || 0)) return;
    window.open(api.blobUrl(raw, name, nm, true), '_blank', 'noopener');
  }

  /* Если файл не открылся с нашей стороны — адреса службы не берём
     (они не работают и тянут браузер в сторону), просто предлагаем скачать. */
  function mediaErr() {
    note = 'Этот файл не открывается в браузере — скачайте его кнопкой «Скачать».';
  }
</script>

<div class="share-page">
  <div class="share-card">
    <div class="share-head">
      <span class="file-ext">{(ext || 'файл').toUpperCase().slice(0, 4)}</span>
      <div class="share-title">
        <div class="sh-name" title={name}>{name || 'Файл'}</div>
        <div class="mini">{kindLabel}{#if size} · {sizeText(size)}{/if}</div>
      </div>
      <div class="share-actions">
        {#if dl}<a class="btn primary" href={dl} download={name || true}>Скачать</a>{/if}
        {#if site}<a class="btn" href={site} target="_blank" rel="noreferrer">Открыть отдельной страницей</a>{/if}
        <a class="btn" href={base + '/files/'}>Мои файлы</a>
      </div>
    </div>

    <div class="share-body" class:top={kind === 'text' || kind === 'archive'}>
      {#if busy}
        <div class="share-note"><Busy text="Получаем файл…" /></div>
      {:else if !raw}
        <div class="share-note">{note || 'Файл недоступен.'}</div>
      {:else if kind === 'image'}
        <img class="pv-media" src={src} alt={name} onerror={mediaErr} />
      {:else if kind === 'video'}
        <video class="pv-media" src={src} controls playsinline onerror={mediaErr}></video>
      {:else if kind === 'audio'}
        <audio class="pv-audio" src={src} controls onerror={mediaErr}></audio>
      {:else if kind === 'pdf'}
        <iframe class="pdf-frame" src={src} title={name}></iframe>
      {:else if kind === 'text'}
        {#if inside}
          <div class="share-note"><Busy text="Открываем файл…" /></div>
        {:else if text}
          <pre class="code-view">{text}</pre>
          {#if next}
            <div class="mini" style="margin:8px 0 0">
              Прогружено {sizeText(next)}{#if total} из {sizeText(total)}{/if}{#if moreBusy} · догружаем…{:else} · дальше подгрузится само при прокрутке вниз{/if}
            </div>
            <button class="btn" style="margin:10px 0 0" onclick={more} disabled={moreBusy}>
              {moreBusy ? 'Догружаем…' : 'Показать продолжение'}
            </button>
          {:else if total}
            <div class="mini" style="margin:8px 0 0">Показан весь файл: {sizeText(total)} · конец файла</div>
          {/if}
        {:else}
          <div class="share-note">{note || 'Этот файл можно скачать.'}</div>
        {/if}
      {:else if kind === 'archive'}
        <div class="share-entries">
          {#if inside}
            <div class="share-note"><Busy text="Смотрим, что в архиве…" /></div>
          {:else if entries.length}
            <div class="zip-head">В архиве записей: {entries.length}</div>
            {#if part}
              <div class="mini" style="margin:0 2px 10px">
                Показаны не все записи: у крупного архива перечень читается не до конца. Скачайте файл кнопкой «Скачать» вверху — и он откроется целиком на вашем устройстве.
              </div>
            {/if}
            {#each entries as e (e.name)}
              <div class="zip-row" class:on={e.name === tab} role="button" tabindex="0"
                   onclick={() => openEntry(e.name)} onkeydown={(ev) => (ev.key === 'Enter' ? openEntry(e.name) : null)}>
                <span class="zip-ext">{(extName(e.name) || 'файл').toUpperCase().slice(0, 4)}</span>
                <span class="zip-name" title={e.name}>{e.name}</span>
                <span class="zip-size">{sizeText(e.size)}</span>
                <button class="icon-btn small" title="Скачать запись" onclick={stopPropagation(() => entryDownload(e.name))}>
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="m4 6.667 4 4 4-4m-4 4V2m5.333 8v1.333a2 2 0 0 1-2 2H4.667a2 2 0 0 1-2-2V10" stroke="#fff" stroke-width="1.133" stroke-linecap="round" stroke-linejoin="round"></path></svg>
                </button>
              </div>
            {/each}
            {#if tabText}
              {#if tabBusy}<div class="share-note"><Busy text={tabText} /></div>{:else}<pre class="code-view">{tabText}</pre>{/if}
            {/if}
          {:else}
            <div class="share-note">{note || 'Этот архив можно скачать.'}</div>
          {/if}
        </div>
      {:else}
        <div class="share-note">
          Для таких файлов предпросмотра нет — скачайте файл кнопкой вверху.
        </div>
      {/if}
    </div>
  </div>
</div>
