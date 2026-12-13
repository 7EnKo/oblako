<script>
  /* Общая ссылка: хвост адреса уходит в раздел как есть. */
  import { page } from '$app/stores';
  import Share from '../../../views/Share.svelte';

  let arg = $derived($page.params.rest || '');
</script>

<Share {arg} />
