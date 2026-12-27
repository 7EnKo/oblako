<script>
  /* Gold — отдельный раздел: баланс, задания и запуск сбора. */
  import { page } from '$app/stores';
  import Gold from '../../views/Gold.svelte';
  import { demoFrom } from '../../lib/nav.js';

  let demo = $derived(demoFrom($page.url));
</script>

<Gold {demo} />
