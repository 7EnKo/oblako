<script>
  /* Корень ведёт в «Мои файлы»: раньше это был вид по умолчанию. */
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  onMount(() => { goto('/files', { replaceState: true }); });
</script>
