import { App } from './App';
import { CebuRouteEngine, DEFAULT_ROUTE_CODE } from './route/CebuRouteEngine';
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

function routeFromUrl(): string {
  const param = new URLSearchParams(location.search).get('route');
  return param && param.trim() ? param.trim() : DEFAULT_ROUTE_CODE;
}

async function board(container: HTMLElement, hud: HTMLElement): Promise<void> {
  let failure = 'Cebu route data or 3D models did not load. Reload to try again.';
  try {
    const [routeEngine, assets] = await Promise.all([
      CebuRouteEngine.load(import.meta.env.BASE_URL, routeFromUrl()),
      AssetLibrary.load(import.meta.env.BASE_URL),
    ]);
    failure = 'Sakay needs WebGL 2. Try a recent browser with hardware acceleration enabled.';
    const app = new App(container, hud, routeEngine, assets);
    if (import.meta.env.DEV) {
      window.__sakay = app;
    }
    import.meta.hot?.dispose(() => {
      app.dispose();
      routeEngine.dispose();
      assets.dispose();
    });
    requestAnimationFrame(() => requestAnimationFrame(() => loading?.classList.add('done')));
  } catch (error) {
    console.error(error);
    loading?.remove();
    hud.textContent = failure;
  }
}

void board(container, hud);
