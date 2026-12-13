<script>
  /* Поиск: запрос берётся из адреса, поэтому ссылкой на находку можно
     поделиться, а «назад» возвращает к прежнему запросу. */
  import { page } from '$app/stores';
  import Search from '../../../views/Search.svelte';
  import { openItem } from '../../../lib/nav.js';

  let key = $derived($page.params.q || '');
</script>

<Search {key} on:open={(e) => openItem(e.detail.item, e.detail.dir)} />
