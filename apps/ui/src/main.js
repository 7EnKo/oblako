import { wipeSnapshots } from './lib/store.js';
try { wipeSnapshots(); } catch (e) { /* необязательно */ }
import './app.css';
import App from './App.svelte';

// Режим предпросмотра: ?demo=1 в адресе. Показывает интерфейс с примерными
// данными — для показа вида без входа в аккаунт.
const DEMO = new URLSearchParams(location.search).get('demo') === '1';

export const app = new App({
  target: document.getElementById('app'),
  props: { demo: DEMO }
});
