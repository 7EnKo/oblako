<script>
  /* Общая ссылка: хвост адреса уходит в раздел как есть. */
  import { page } from '$app/stores';
  import Share from '../../../views/Share.svelte';

  $: arg = $page.params.rest || '';
</script>

<Share {arg} />
