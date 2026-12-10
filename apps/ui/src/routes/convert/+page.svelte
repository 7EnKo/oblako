<script>
  import { page } from '$app/stores';
  import Convert from '../../views/Convert.svelte';
  import { demoFrom } from '../../lib/nav.js';

  let demo = $derived(demoFrom($page.url));
</script>

<Convert {demo} />
