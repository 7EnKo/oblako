<script>
  import { page } from '$app/stores';
  import Convert from '../../views/Convert.svelte';
  import { demoFrom } from '../../lib/nav.js';

  $: demo = demoFrom($page.url);
</script>

<Convert {demo} />
