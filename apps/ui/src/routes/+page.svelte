<script>
  /* Корень ведёт в «Мои файлы»: раньше это был вид по умолчанию. */
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { base } from '$app/paths';
  onMount(() => { goto(base + '/files', { replaceState: true }); });
</script>
