import { App } from './App';
import './style.css';

const container = document.querySelector<HTMLElement>('#app');
const hud = document.querySelector<HTMLElement>('#hud');
if (!container || !hud) throw new Error('Missing #app or #hud');

try {
  const app = new App(container, hud);
  if (import.meta.env.DEV) {
    // Handy for poking at the ride from the console.
    Object.assign(window, { __sakay: app });
  }
  import.meta.hot?.dispose(() => app.dispose());
} catch (error) {
  console.error(error);
  hud.textContent = 'Sakay needs WebGL 2. Try a recent browser with hardware acceleration enabled.';
}
