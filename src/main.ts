import { App } from './App';
import { Route42E } from './route/Route42E';
import './style.css';

declare global {
  interface Window {
    /** Development and soak-test handle on the running ride. */
    __sakay?: App;
  }
}

const container = document.querySelector<HTMLElement>('#app');
const hud = document.querySelector<HTMLElement>('#hud');
const loading = document.querySelector<HTMLElement>('.loading');
if (!container || !hud) throw new Error('Missing #app or #hud');

async function board(container: HTMLElement, hud: HTMLElement): Promise<void> {
  let failure = 'The 42E route data did not load. Reload to try again.';
  try {
    const route = await Route42E.load(`${import.meta.env.BASE_URL}data/route42e.json`);
    failure = 'Sakay needs WebGL 2. Try a recent browser with hardware acceleration enabled.';
    const app = new App(container, hud, route);
    if (import.meta.env.DEV) {
      // Handy for poking at the ride from the console.
      window.__sakay = app;
    }
    import.meta.hot?.dispose(() => app.dispose());
    // Let a couple of frames land before lifting the curtain.
    requestAnimationFrame(() => requestAnimationFrame(() => loading?.classList.add('done')));
  } catch (error) {
    console.error(error);
    loading?.remove();
    hud.textContent = failure;
  }
}

void board(container, hud);
