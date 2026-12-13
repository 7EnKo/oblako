<script>
  /* Корзина — тот же список файлов с пометкой раздела. */
  import { page } from '$app/stores';
  import Files from '../../views/Files.svelte';
  import { openDir, openItem, demoFrom } from '../../lib/nav.js';

  let demo = $derived(demoFrom($page.url));
</script>

<Files {demo} trash
       on:navigate={(e) => openDir(e.detail)}
       on:open={(e) => openItem(e.detail.item, e.detail.dir)} />
