<script>
  /* Раздел «Преобразовать»: для каждого направления — отдельная плашка.
     Файл можно взять из облака или перетащить/выбрать с компьютера.
     Преобразование считает служба облака, готовый файл появляется в
     папке «Format Conversion». */
  import { onMount } from 'svelte';
  import * as api from '../lib/api.js';
  import { humanSize } from '../lib/format.js';
  import { extOfName } from '../lib/docview.js';

  export let demo = false;

  const dirs = api.convertDirections();

  let cloudFiles = [];
  let loadingCloud = true;
  let cloudErr = '';

  let srcByKey = {};
  let stByKey = {};
  let dragKey = '';
  let pendingKey = '';
  let fileEl = null;

  let pickerKey = '';
  let pickFilter = '';

  const MAX_DIRS = 80;
  const MAX_FILES = 400;

  async function scanCloud() {
    loadingCloud = true;
    cloudErr = '';
    cloudFiles = [];
    if (demo) { loadingCloud = false; cloudErr = 'Это предпросмотр вида: список файлов здесь не собираем.'; return; }
    try {
      const seen = new Set();
      const queue = ['/'];
      const out = [];
      while (queue.length && seen.size < MAX_DIRS && out.length < MAX_FILES) {
        const d = queue.shift();
        if (seen.has(d)) continue;
        seen.add(d);
        let list = [];
        try { list = await api.list(d, { num: 300 }); } catch (e) { continue; }
        for (const it of list) {
          if (it.isdir) {
            const p = it.path || (d.replace(/\/$/, '') + '/' + it.server_filename);
            if (!seen.has(p)) queue.push(p);
          } else if (it.md5) {
            out.push({ name: it.server_filename || 'файл', size: Number(it.size) || 0, md5: it.md5,
              fsid: it.fs_id, path: it.path, ext: extOfName(it.server_filename || '') });
          }
        }
      }
      cloudFiles = out;
    } catch (e) { cloudErr = (e && e.message) || 'Не удалось получить список файлов.'; }
    loadingCloud = false;
  }

  onMount(scanCloud);

  const dirOf = (key) => dirs.find((x) => x.key === key);
  const extSetOf = (key) => { const d = dirOf(key); return d ? d.from : []; };
  const labelOf = (key) => { const d = dirOf(key); return d ? d.label : key; };
  const accepts = (key, ext) => extSetOf(key).indexOf(String(ext || '').toLowerCase()) >= 0;

  $: pickList = pickerKey
    ? cloudFiles.filter((f) => accepts(pickerKey, f.ext)
        && (!pickFilter || f.name.toLowerCase().indexOf(pickFilter.toLowerCase()) >= 0))
    : [];

  function openPicker(key) { pickerKey = key; pickFilter = ''; }
  const closePicker = () => (pickerKey = '');

  function setCloud(key, f) {
    srcByKey = Object.assign({}, srcByKey, { [key]: { type: 'cloud', name: f.name, size: f.size, md5: f.md5, fsid: f.fsid, path: f.path, ext: f.ext } });
    stByKey = Object.assign({}, stByKey, { [key]: {} });
    pickerKey = '';
  }

  function openLocal(key) { pendingKey = key; if (fileEl) { fileEl.value = ''; fileEl.click(); } }

  function takeLocal(key, f) {
    const ext = extOfName(f.name || '');
    if (!accepts(key, ext)) {
      stByKey = Object.assign({}, stByKey, { [key]: { note: 'Этот файл не подходит для направления «' + labelOf(key) + '».' } });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      srcByKey = Object.assign({}, srcByKey, { [key]: { type: 'local', name: f.name, size: f.size, ext: ext, bytes: reader.result } });
      stByKey = Object.assign({}, stByKey, { [key]: {} });
    };
    reader.readAsArrayBuffer(f);
  }

  function onFileChange() {
    const f = fileEl && fileEl.files && fileEl.files[0];
    if (f && pendingKey) takeLocal(pendingKey, f);
  }

  function onDrop(key, e) {
    e.preventDefault();
    dragKey = '';
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) takeLocal(key, f);
  }

  function clearSrc(key) {
    const s = Object.assign({}, srcByKey); delete s[key]; srcByKey = s;
    stByKey = Object.assign({}, stByKey, { [key]: {} });
  }

  const BUSY = {
    download: 'Забираем файл из облака…',
    send: 'Передаём файл на преобразование…',
    upload: 'Передаём на преобразование…',
    convert: 'Преобразуем…'
  };

  async function run(key) {
    const src = srcByKey[key];
    if (!src) return;
    const busy = (stage) => {
      stByKey = Object.assign({}, stByKey, { [key]: { busy: BUSY[stage] || 'Преобразуем…' } });
    };
    busy(src.type === 'cloud' ? 'download' : 'send');
    try {
      const opts = src.type === 'cloud'
        ? { path: src.path, size: src.size, ext: src.ext, filename: src.name, cnvType: key }
        : { bytes: src.bytes, ext: src.ext, filename: src.name, cnvType: key };
      opts.onStage = busy;
      if (api.serverRoute(key)) {
        /* Направления с получением PDF считает наш сервер: сразу, без ожидания
           и без отказов облачной службы приёму файлов. */
        const res = await api.convertOnServer(opts);
        stByKey = Object.assign({}, stByKey, { [key]: { note: 'Готово: файл преобразован — жмите «Скачать готовый файл».', out: res.filename, bytes: res.bytes } });
      } else {
        /* Обратные направления — из PDF в Word, Excel, слайды — пока считает
           служба облака; готовый файл она кладёт в папку преобразований. */
        const res = await api.convertDocument(opts);
        stByKey = Object.assign({}, stByKey, { [key]: { note: 'Готово: файл сохранён в облаке, папка «Format Conversion».', out: res.filename, path: res.path } });
      }
    } catch (e) {
      stByKey = Object.assign({}, stByKey, { [key]: { note: (e && e.message) || 'Преобразовать не удалось.' } });
    }
  }

  function save(key, st) {
    try {
      if (st.bytes && st.bytes.byteLength) { api.saveBytes(st.bytes, st.out || 'документ'); return; }
      if (st.path) { api.saveCloud(st.path, st.out || 'документ'); }
    } catch (e) {
      stByKey = Object.assign({}, stByKey, { [key]: Object.assign({}, st, { note: (e && e.message) || 'Не удалось сохранить готовый файл.' }) });
    }
  }
</script>

<svelte:window on:dragover|preventDefault on:drop|preventDefault />

<div class="bar">
  <h1>Преобразование документов</h1>
  <span class="chip">Word, PDF, Excel, презентации</span>
  <button class="chip" on:click={scanCloud} disabled={loadingCloud}>{loadingCloud ? 'Обновляем…' : 'Обновить облако'}</button>
</div>

{#if cloudErr}<div class="demo-flag">{cloudErr}</div>{/if}

<div class="conv-grid">
  {#each dirs as d (d.key)}
    {@const s = srcByKey[d.key]}
    {@const st = stByKey[d.key] || {}}
    <div class="conv-plate" class:drag={dragKey === d.key}
         on:dragover|preventDefault={() => (dragKey = d.key)}
         on:dragleave|preventDefault={() => (dragKey === d.key ? dragKey = '' : null)}
         on:drop|preventDefault={(e) => onDrop(d.key, e)}>
      <div class="cp-head">
        <h3>{d.label}</h3>
        <span class="cp-from">{d.from.map((x) => x.toUpperCase()).join(' / ')}</span>
      </div>

      {#if !s}
        <div class="cp-drop">
          <span>Перетащите файл сюда</span>
          <span class="cp-or">или</span>
          <div class="cp-choose">
            <button class="chip small" on:click={() => openPicker(d.key)} disabled={loadingCloud}>Из облака</button>
            <button class="chip small" on:click={() => openLocal(d.key)}>С компьютера</button>
          </div>
        </div>
      {:else}
        <div class="cp-file">
          <span class="cp-fname" title={s.name}>{s.name}</span>
          <span class="cp-fmeta">{s.type === 'cloud' ? 'из облака' : 'с компьютера'}{s.size ? ' · ' + humanSize(s.size) : ''}</span>
        </div>
        <div class="cp-actions">
          <button class="btn primary" disabled={!!st.busy} on:click={() => run(d.key)}>{st.busy || 'Преобразовать'}</button>
          <button class="btn" disabled={!!st.busy} on:click={() => clearSrc(d.key)}>Другой файл</button>
        </div>
      {/if}

      {#if st.note}
        <div class="cp-note">
          <span>{st.note}</span>
          {#if st.path || st.bytes}<button class="chip small" on:click={() => save(d.key, st)}>Скачать готовый файл</button>{/if}
        </div>
      {/if}
    </div>
  {/each}
</div>

<input class="hidden-file" type="file" bind:this={fileEl} on:change={onFileChange} />

{#if pickerKey}
  <div class="pick-overlay" on:click={closePicker}>
    <div class="pick-box" on:click|stopPropagation={() => {}}>
      <div class="pick-head">
        <strong>Файл из облака — «{labelOf(pickerKey)}»</strong>
        <button class="chip small" on:click={closePicker}>Закрыть</button>
      </div>
      <input class="chip" style="width:100%" placeholder="поиск по имени" bind:value={pickFilter} />
      <div class="pick-list">
        {#if pickList.length === 0}
          <div class="pick-empty">В облаке нет подходящих файлов.</div>
        {:else}
          {#each pickList as f (f.name + f.md5)}
            <button class="pick-row" on:click={() => setCloud(pickerKey, f)}>
              <span class="pick-name">{f.name}</span>
              <span class="pick-size">{humanSize(f.size)}</span>
            </button>
          {/each}
        {/if}
      </div>
    </div>
  </div>
{/if}
