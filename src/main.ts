import { App } from './App';
import { Route42E } from './route/Route42E';
import { AssetLibrary } from './scene/AssetLibrary';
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
  let failure = 'The 42E route data or commuter models did not load. Reload to try again.';
  try {
    const [route, assets] = await Promise.all([
      Route42E.load(`${import.meta.env.BASE_URL}data/route42e.json`),
      AssetLibrary.load(import.meta.env.BASE_URL),
    ]);
    failure = 'Sakay needs WebGL 2. Try a recent browser with hardware acceleration enabled.';
    const app = new App(container, hud, route, assets);
    if (import.meta.env.DEV) {
      // Handy for poking at the ride from the console.
      window.__sakay = app;
    }
    import.meta.hot?.dispose(() => {
      app.dispose();
      assets.dispose();
    });
    // Let a couple of frames land before lifting the curtain.
    requestAnimationFrame(() => requestAnimationFrame(() => loading?.classList.add('done')));
  } catch (error) {
    console.error(error);
    loading?.remove();
    hud.textContent = failure;
  }
}

void board(container, hud);
