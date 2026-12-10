<script>
  /* Раздел «Мои файлы»: путь к папке берётся из адреса.
     /files → корень, /files/Видео/2026 → папка внутри. */
  import { page } from '$app/stores';
  import Files from '../../../views/Files.svelte';
  import { openDir, openItem, demoFrom } from '../../../lib/nav.js';

  $: demo = demoFrom($page.url);
  $: dir = '/' + ($page.params.path || '');
</script>

<Files {demo} {dir}
       on:navigate={(e) => openDir(e.detail)}
       on:open={(e) => openItem(e.detail.item, e.detail.dir)} />
