import type { SoundEngine } from '../audio/SoundEngine';
import type { ActiveRoute, CebuCoast, CebuRouteEntry, RoutePose } from '../route/CebuRouteEngine';
import { MOODS, type Atmosphere, type LabSettings, type MoodId } from '../scene/Atmosphere';
import { PAINT_DEFAULTS, type PainterlySettings } from '../shaders/painterly';
import { PerfHud, type PerfSnapshot } from './PerfHud';
import { RouteMap } from './RouteMap';

export interface HudActions {
  setMood(mood: MoodId): void;
  togglePause(): void;
  recenter(): void;
  analog(): boolean;
  setAnalog(enabled: boolean): void;
  saveLab(): void;
  clearLab(): void;
  shareUrl(): string;
  captureScreenshot(): Promise<Blob>;
  painterly: Readonly<PainterlySettings>;
  setPainterly(values: Partial<PainterlySettings>): void;
  selectRoute(code: string, fraction?: number): void;
  jumpTo(s: number): void;
  readPerf(): PerfSnapshot;
  targetFps(): number;
  setTargetFps(fps: number): void;
  setCabinFps(fps: number): void;
  exteriorFps(): number;
  setExteriorFps(fps: number): void;
  resetCadence(): void;
  invalidateExterior(): void;
  traffic(): number;
  setTraffic(value: number): void;
  crowd(): number;
  setCrowd(value: number): void;
}

const IDLE_MS = 3500;
const FPS_CHOICES = [24, 30, 60];
const MOOD_LABELS: Record<MoodId, string> = { golden: 'Golden Hour', rainy: 'Rainy Dusk', night: 'Night' };

const SLIDERS: { key: keyof LabSettings; label: string; min: number; max: number; step: number; unit?: string }[] = [
  { key: 'sunElevation', label: 'Sun Elevation', min: 2, max: 45, step: 0.5, unit: '°' },
  { key: 'sunAzimuth', label: 'Sun Azimuth', min: 0, max: 360, step: 1, unit: '°' },
  { key: 'scatter', label: 'Light Scatter / Glare', min: 0, max: 2, step: 0.01 },
  { key: 'bloom', label: 'Bloom / Halation', min: 0, max: 2, step: 0.01 },
  { key: 'astigmatism', label: 'Astigmatism', min: 0, max: 2, step: 0.05 },
  { key: 'haze', label: 'Haze Density', min: 0, max: 2.5, step: 0.01 },
  { key: 'grain', label: 'Film Grain', min: 0, max: 1, step: 0.01 },
  { key: 'cruiseSpeed', label: 'Cruise Speed', min: 8, max: 55, step: 1, unit: ' km/h' },
  { key: 'suspensionSway', label: 'Suspension Sway', min: 0, max: 2.5, step: 0.05 },
];

/** Corner controls that get out of the way, plus the Cebu Route Map and Atmosphere Lab drawer. */
export class Hud {
  private idleTimer = 0;
  private toastTimer = 0;
  private shareTimer = 0;
  private screenshotTimer = 0;
  private dragDepth = 0;
  private analog = true;
  private labOpen = false;
  private hudHidden = false;
  private capturingScreenshot = false;
  private paused = false;
  private leg = -1;
  private route: ActiveRoute;
  private readonly map: RouteMap;
  private readonly perf = new PerfHud();
  private readonly abort = new AbortController();

  constructor(
    private readonly root: HTMLElement,
    private readonly atmosphere: Atmosphere,
    private readonly sound: SoundEngine,
    private readonly actions: HudActions,
    coast: CebuCoast,
    routes: readonly CebuRouteEntry[],
    route: ActiveRoute,
  ) {
    this.route = route;
    root.innerHTML = template(route);
    this.map = new RouteMap(coast, routes, route, {
      onSelectRoute: (code) => this.actions.selectRoute(code),
      onJumpTo: (s) => {
        this.actions.jumpTo(s);
        this.toast(`Jumped along ${this.route.code}`);
      },
      onVisibilityChange: (visible) => {
        for (const button of this.root.querySelectorAll('[data-action="map"]')) {
          button.setAttribute('aria-pressed', String(visible));
        }
        this.wake();
      },
    });
    root.append(this.map.element, this.perf.element);
    this.bind();
    this.syncMood();
    this.syncFps();
    this.syncPainterly();
    this.syncSliders();
    this.syncTrafficCrowd();
    this.syncAnalog();
    this.syncAudio();
    this.wake();
    sound.onTrack = (name) => this.toast(`♪ ${name}`);
    sound.onStateChange = () => this.syncAudio();
  }

  /** Called once per drawn frame; free unless the Perf HUD is showing. */
  frame(): void {
    this.perf.frame(this.actions.readPerf);
  }

  /** Syncs HUD & RouteMap when the active Cebu route changes. */
  setRoute(route: ActiveRoute): void {
    this.route = route;
    this.leg = -1;
    this.map.setActiveRoute(route);
    this.q('.route-heading').textContent = `Route ${route.code}`;
    this.q<HTMLSelectElement>('select[data-route]').innerHTML = routeOptions(route);
    this.q('.route-leg').textContent = `${route.code} · ${route.name}`;
    this.q('.route-dir').textContent = route.coastal ? 'Coastal' : 'Cebu';
  }

  toggleMap(force?: boolean): boolean {
    const visible = this.map.toggle(force);
    this.wake();
    return visible;
  }

  syncFps(): void {
    const cap = this.actions.targetFps();
    for (const button of this.root.querySelectorAll<HTMLButtonElement>('button[data-fps]')) {
      button.setAttribute('aria-pressed', String(Number(button.dataset.fps) === cap));
    }
    const cabin = this.root.querySelector<HTMLInputElement>('input[data-cadence="cabin"]');
    if (cabin) {
      cabin.value = String(cap > 0 ? cap : 60);
      this.syncOutput(cabin);
    }
    const exterior = this.root.querySelector<HTMLInputElement>('input[data-cadence="exterior"]');
    if (exterior) {
      exterior.value = String(this.actions.exteriorFps());
      this.syncOutput(exterior);
    }
  }

  syncPainterly(): void {
    for (const input of this.root.querySelectorAll<HTMLInputElement>('input[data-paint]')) {
      input.value = String(this.actions.painterly[input.dataset.paint as keyof PainterlySettings]);
      this.syncOutput(input);
    }
  }

  syncTrafficCrowd(): void {
    const traffic = this.root.querySelector<HTMLInputElement>('input[data-life="traffic"]');
    if (traffic) {
      traffic.value = String(this.actions.traffic());
      this.syncOutput(traffic);
    }
    const crowd = this.root.querySelector<HTMLInputElement>('input[data-life="crowd"]');
    if (crowd) {
      crowd.value = String(this.actions.crowd());
      this.syncOutput(crowd);
    }
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    const button = this.q<HTMLButtonElement>('[data-action="pause"]');
    const action = paused ? 'Resume' : 'Pause';
    this.q('[data-action="pause"] span').textContent = action;
    button.title = `${action} ride (Space)`;
    button.classList.toggle('paused', paused);
    if (paused) this.q('.ride-status').textContent = 'paused';
    this.syncAudio();
    this.wake();
  }

  setRideStatus(speedKmh: number, stopped: boolean): void {
    const status = this.paused ? 'paused' : stopped ? 'stopped' : `${Math.round(speedKmh)} km/h`;
    const label = this.q('.ride-status');
    if (label.textContent !== status) label.textContent = status;
  }

  /** Where along the loop the jeep is; cheap enough to call every frame. */
  setRoutePosition(s: number, pose: RoutePose): void {
    const { from, to } = this.route.between(s);
    this.map.update(pose);
    const index = this.route.stops.indexOf(from);
    if (index === this.leg) return;
    this.leg = index;
    const legLabel = from === to ? this.route.name : `${from.short} → ${to.short}`;
    this.q('.route-leg').textContent = `${this.route.code} · ${legLabel}`;
    this.q('.route-dir').textContent = this.route.coastal ? 'Coastal' : 'Cebu';
    const select = this.q<HTMLSelectElement>('select[data-route]');
    if (document.activeElement !== select) select.value = from.id;
  }

  toast(message: string): void {
    const toast = this.q('.toast');
    toast.textContent = message;
    toast.classList.add('show');
    window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => toast.classList.remove('show'), 4200);
  }

  dispose(): void {
    this.abort.abort();
    this.map.dispose();
    window.clearTimeout(this.idleTimer);
    window.clearTimeout(this.toastTimer);
    window.clearTimeout(this.shareTimer);
    window.clearTimeout(this.screenshotTimer);
    this.root.inert = false;
    this.root.removeAttribute('aria-hidden');
    this.root.classList.remove('hud-hidden');
    this.root.innerHTML = '';
  }

  toggleHudHidden(force?: boolean): boolean {
    const next = force ?? !this.hudHidden;
    if (next === this.hudHidden) return this.hudHidden;
    this.hudHidden = next;
    if (next) {
      if (document.activeElement instanceof HTMLElement && this.root.contains(document.activeElement)) {
        document.activeElement.blur();
      }
      this.root.classList.add('hud-hidden');
      this.root.inert = true;
      this.root.setAttribute('aria-hidden', 'true');
    } else {
      this.root.inert = false;
      this.root.removeAttribute('aria-hidden');
      this.root.classList.remove('hud-hidden');
      this.wake();
    }
    return this.hudHidden;
  }

  private q<T extends HTMLElement = HTMLElement>(selector: string): T {
    const element = this.root.querySelector<T>(selector);
    if (!element) throw new Error(`HUD element missing: ${selector}`);
    return element;
  }

  private wake = (): void => {
    document.body.classList.remove('idle');
    if (!this.hudHidden) this.root.classList.remove('idle');
    window.clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(this.sleep, IDLE_MS);
  };

  private sleep = (): void => {
    if (this.paused) return;
    if (this.hudHidden) {
      document.body.classList.add('idle');
      return;
    }
    const hovered = this.root.querySelector('.panel:hover') !== null;
    const keyboard = this.root.querySelector(':focus-visible') !== null;
    if (this.labOpen || this.map.visible || hovered || keyboard) {
      this.idleTimer = window.setTimeout(this.sleep, IDLE_MS);
      return;
    }
    this.root.classList.add('idle');
    document.body.classList.add('idle');
  };

  private bind(): void {
    const { signal } = this.abort;

    for (const type of ['pointermove', 'pointerdown', 'keydown', 'focusin'] as const) {
      window.addEventListener(type, this.wake, { signal });
    }

    this.root.addEventListener(
      'click',
      (event) => {
        const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
        if (!button) return;
        const mood = button.dataset.mood as MoodId | undefined;
        if (mood && mood in MOODS) this.chooseMood(mood);
        if (button.dataset.fps) {
          this.actions.setTargetFps(Number(button.dataset.fps));
          this.actions.saveLab();
        }
        switch (button.dataset.action) {
          case 'pause':
            this.actions.togglePause();
            break;
          case 'music':
            this.sound.toggleMusic();
            this.syncAudio();
            this.actions.saveLab();
            break;
          case 'ambience':
            this.sound.toggleAmbience();
            this.syncAudio();
            this.actions.saveLab();
            break;
          case 'load':
            this.q<HTMLInputElement>('input[type="file"]').click();
            break;
          case 'analog':
            this.analog = !this.analog;
            this.actions.setAnalog(this.analog);
            this.syncAnalog();
            this.actions.saveLab();
            break;
          case 'lab':
            this.toggleLab();
            break;
          case 'map':
            this.toggleMap();
            break;
          case 'perf':
            this.togglePerf();
            break;
          case 'prev':
            this.step(-1);
            break;
          case 'next':
            this.step(1);
            break;
          case 'share':
            void this.shareSettings();
            break;
          case 'screenshot':
            void this.copyScreenshot();
            break;
          case 'reset':
            this.atmosphere.reset();
            this.actions.setPainterly(PAINT_DEFAULTS);
            this.actions.resetCadence();
            this.sound.resetVolumes();
            this.actions.setTraffic(1);
            this.actions.setCrowd(1);
            this.actions.setAnalog(true);
            this.syncAnalog();
            this.syncSliders();
            this.syncTrafficCrowd();
            this.actions.clearLab();
            break;
        }
        if (event.detail > 0) button.blur();
      },
      { signal },
    );

    this.root.addEventListener(
      'input',
      (event) => {
        const input = event.target as HTMLInputElement;
        const key = input.dataset.key as keyof LabSettings | undefined;
        let persisted = false;
        if (key) {
          this.atmosphere.set(key, Number(input.value));
          this.actions.invalidateExterior();
          this.syncOutput(input);
          persisted = true;
        }
        if (input.dataset.paint) {
          this.actions.setPainterly({ [input.dataset.paint]: Number(input.value) });
          this.actions.invalidateExterior();
          persisted = true;
        }
        if (input.dataset.cadence === 'cabin') {
          this.actions.setCabinFps(Number(input.value));
          persisted = true;
        }
        if (input.dataset.cadence === 'exterior') {
          this.actions.setExteriorFps(Number(input.value));
          persisted = true;
        }
        if (input.dataset.life === 'traffic') {
          this.actions.setTraffic(Number(input.value));
          this.syncOutput(input);
          persisted = true;
        }
        if (input.dataset.life === 'crowd') {
          this.actions.setCrowd(Number(input.value));
          this.syncOutput(input);
          persisted = true;
        }
        const volume = input.dataset.volume;
        if (volume === 'master' || volume === 'ambience') {
          this.sound.settings[volume] = Number(input.value);
          this.sound.applySettings();
          this.syncOutput(input);
          persisted = true;
        }
        if (persisted) this.actions.saveLab();
      },
      { signal },
    );

    const select = this.q<HTMLSelectElement>('select[data-route]');
    select.addEventListener(
      'change',
      () => {
        this.jump(this.route.stops.findIndex((m) => m.id === select.value));
        select.blur();
      },
      { signal },
    );

    this.q<HTMLInputElement>('input[type="file"]').addEventListener(
      'change',
      (event) => {
        const input = event.target as HTMLInputElement;
        if (input.files) this.loadFiles(input.files);
        input.value = '';
      },
      { signal },
    );

    window.addEventListener(
      'keydown',
      (event) => {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        if (event.code === 'Escape') {
          if (!event.repeat) this.toggleHudHidden();
          return;
        }
        if (event.target instanceof HTMLSelectElement) return;
        if (event.target instanceof HTMLInputElement && event.target.type !== 'range') return;
        if (event.target instanceof HTMLTextAreaElement || (event.target instanceof HTMLElement && event.target.isContentEditable)) return;
        switch (event.code) {
          case 'Space':
            if (this.map.visible && !this.hudHidden) return;
            if (!this.hudHidden && event.target instanceof HTMLButtonElement && event.target.dataset.action !== 'pause' && event.target.matches(':focus-visible')) return;
            event.preventDefault();
            if (!event.repeat) this.actions.togglePause();
            break;
          case 'KeyL':
            if (!this.hudHidden) this.toggleLab();
            break;
          case 'KeyM':
            if (!this.hudHidden) this.toggleMap();
            break;
          case 'KeyP':
            if (!this.hudHidden && !event.repeat) this.togglePerf();
            break;
          case 'KeyR':
            this.actions.recenter();
            break;
          case 'Digit1':
            this.chooseMood('golden');
            break;
          case 'Digit2':
            this.chooseMood('rainy');
            break;
          case 'Digit3':
            this.chooseMood('night');
            break;
        }
      },
      { signal },
    );

    const overlay = this.q('.drop-overlay');
    const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false;
    window.addEventListener(
      'dragenter',
      (event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        this.dragDepth++;
        overlay.classList.add('show');
      },
      { signal },
    );
    window.addEventListener(
      'dragover',
      (event) => {
        if (hasFiles(event)) event.preventDefault();
      },
      { signal },
    );
    window.addEventListener(
      'dragleave',
      (event) => {
        if (!hasFiles(event)) return;
        this.dragDepth = Math.max(0, this.dragDepth - 1);
        if (this.dragDepth === 0) overlay.classList.remove('show');
      },
      { signal },
    );
    window.addEventListener(
      'drop',
      (event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        this.dragDepth = 0;
        overlay.classList.remove('show');
        if (event.dataTransfer) this.loadFiles(event.dataTransfer.files);
      },
      { signal },
    );
  }

  private loadFiles(files: FileList): void {
    if (this.sound.loadFiles(files) === 0) this.toast('Drop an MP3, WAV, OGG or M4A file');
    this.syncAudio();
  }

  private chooseMood(mood: MoodId): void {
    this.actions.setMood(mood);
    this.syncMood();
    this.syncSliders();
    this.actions.saveLab();
  }

  private toggleLab(): void {
    this.labOpen = !this.labOpen;
    const drawer = this.q('.lab');
    drawer.classList.toggle('open', this.labOpen);
    drawer.inert = !this.labOpen;
    this.root.classList.toggle('lab-open', this.labOpen);
    this.q('[data-action="lab"]').setAttribute('aria-pressed', String(this.labOpen));
    this.wake();
  }

  private togglePerf(): void {
    this.q('[data-action="perf"]').setAttribute('aria-pressed', String(this.perf.toggle()));
  }

  private async shareSettings(): Promise<void> {
    const button = this.q<HTMLButtonElement>('[data-action="share"]');
    const url = this.actions.shareUrl();
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied) copied = fallbackCopyText(url);
    window.clearTimeout(this.shareTimer);
    button.classList.remove('copied', 'failed');
    if (copied) {
      button.textContent = 'Link copied';
      button.classList.add('copied');
    } else {
      button.textContent = 'Copy blocked';
      button.classList.add('failed');
      this.toast('Clipboard permission blocked');
    }
    this.shareTimer = window.setTimeout(() => {
      button.textContent = 'Share';
      button.classList.remove('copied', 'failed');
    }, 2000);
  }

  private async copyScreenshot(): Promise<void> {
    if (this.capturingScreenshot) return;
    this.capturingScreenshot = true;
    const button = this.q<HTMLButtonElement>('[data-action="screenshot"]');
    const label = this.q('.screenshot-label');
    try {
      if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
        throw new Error('Clipboard image API unavailable');
      }
      const blob = await this.actions.captureScreenshot();
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      this.showScreenshotFeedback(button, label, 'copied', 'Copied');
    } catch (error) {
      const denied = error instanceof DOMException && error.name === 'NotAllowedError';
      this.showScreenshotFeedback(button, label, 'failed', denied ? 'Blocked' : 'Failed');
      this.toast(denied ? 'Clipboard permission blocked' : 'Could not copy screenshot');
    } finally {
      this.capturingScreenshot = false;
    }
  }

  private showScreenshotFeedback(
    button: HTMLButtonElement,
    label: HTMLElement,
    state: 'copied' | 'failed',
    text: string,
  ): void {
    window.clearTimeout(this.screenshotTimer);
    button.classList.remove('copied', 'failed');
    button.classList.add(state);
    label.textContent = text;
    this.screenshotTimer = window.setTimeout(() => {
      button.classList.remove('copied', 'failed');
      label.textContent = '';
    }, 1900);
  }

  private step(by: number): void {
    const count = this.route.stops.length;
    if (count === 0) return;
    this.jump((Math.max(0, this.leg) + by + count) % count);
  }

  private jump(index: number): void {
    const mark = this.route.stops[index];
    if (!mark) return;
    this.actions.jumpTo(mark.s < 12 ? mark.s : mark.s - 11);
    this.toast(`${this.route.code} · ${mark.name}`);
  }

  syncMood(): void {
    for (const button of this.root.querySelectorAll<HTMLButtonElement>('[data-mood]')) {
      button.setAttribute('aria-pressed', String(button.dataset.mood === this.atmosphere.mood));
    }
    this.syncSliders();
  }

  private syncSliders(): void {
    for (const input of this.root.querySelectorAll<HTMLInputElement>('input[data-key]')) {
      input.value = String(this.atmosphere.target[input.dataset.key as keyof LabSettings]);
      this.syncOutput(input);
    }
    for (const input of this.root.querySelectorAll<HTMLInputElement>('input[data-volume]')) {
      input.value = String(this.sound.settings[input.dataset.volume as 'master' | 'ambience']);
      this.syncOutput(input);
    }
  }

  private syncOutput(input: HTMLInputElement): void {
    const output = input.parentElement?.querySelector('output');
    if (!output) return;
    const value = Number(input.value);
    const unit = input.dataset.unit ?? '';
    output.textContent = `${Number(input.step) >= 0.5 ? Math.round(value) : value.toFixed(2)}${unit}`;
  }

  private syncAnalog(): void {
    this.analog = this.actions.analog();
    this.q('[data-action="analog"]').setAttribute('aria-pressed', String(this.analog));
    this.q('.datestamp').classList.toggle('hidden', !this.analog);
  }

  private syncAudio(): void {
    const { musicOn, ambienceOn } = this.sound.settings;
    this.q('[data-action="music"]').setAttribute('aria-pressed', String(musicOn));
    this.q('[data-action="ambience"]').setAttribute('aria-pressed', String(ambienceOn));
    this.q('.sound-pill').classList.toggle('hidden', this.paused || this.sound.running);
  }
}

function fallbackCopyText(text: string): boolean {
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-9999px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function slider(label: string, attributes: string): string {
  return `<label class="slider"><span>${label}</span><output></output><input type="range" ${attributes} aria-label="${label}"></label>`;
}

function dateStamp(date: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(date.getMonth() + 1)} ${two(date.getDate())} ${two(date.getFullYear() % 100)}`;
}

function routeOptions(route: ActiveRoute): string {
  return route.stops
    .map((mark) => `<option value="${mark.id}">${mark.name}</option>`)
    .join('');
}

function template(route: ActiveRoute): string {
  const moods = (Object.keys(MOOD_LABELS) as MoodId[])
    .map((id) => `<button type="button" data-mood="${id}">${MOOD_LABELS[id]}</button>`)
    .join('');
  const sliders = SLIDERS.map((s) =>
    slider(s.label, `data-key="${s.key}" min="${s.min}" max="${s.max}" step="${s.step}" data-unit="${s.unit ?? ''}"`),
  ).join('');

  return `
    <div class="datestamp" aria-hidden="true">${dateStamp(new Date())}</div>
    <div class="sound-pill chrome-free" role="status">Click for sound</div>
    <div class="toast" role="status" aria-live="polite"></div>

    <header class="panel corner top-left">
      <button type="button" class="route-pill-btn" data-action="map" aria-pressed="false" title="Choose any of 53 Cebu routes (M)">
        <span class="wordmark">sakay</span>
        <span class="route-leg">${route.code} · ${route.name}</span>
        <span class="route-dir">${route.coastal ? 'Coastal' : 'Cebu'}</span>
      </button>
      <span class="ride-status"></span>
    </header>

    <div class="panel corner top-right group">
      <button type="button" data-action="map" aria-pressed="false" title="Cebu 53-route map (M)">Routes <kbd>M</kbd></button>
      <button type="button" data-action="analog" aria-pressed="true" title="Grain, vignette and date stamp">Analog</button>
      <button type="button" data-action="lab" aria-pressed="false" title="Atmosphere Lab (L)">Lab <kbd>L</kbd></button>
    </div>

    <div class="corner bottom-left">
      <nav class="panel group" aria-label="Mood">${moods}</nav>
      <button type="button" class="panel screenshot-btn" data-action="screenshot" title="Copy screenshot to clipboard" aria-label="Copy screenshot to clipboard">
        <svg class="icon-camera" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M2.75 7.5A1.75 1.75 0 0 1 4.5 5.75h1.85l1.05-1.58A1.2 1.2 0 0 1 8.4 3.65h3.2a1.2 1.2 0 0 1 1 .52l1.05 1.58h1.85a1.75 1.75 0 0 1 1.75 1.75v6.75A1.75 1.75 0 0 1 15.5 16h-11a1.75 1.75 0 0 1-1.75-1.75V7.5Z" />
          <circle cx="10" cy="10.75" r="2.75" />
        </svg>
        <span class="screenshot-label" aria-live="polite"></span>
      </button>
    </div>

    <div class="corner bottom-right">
      <div class="panel group" aria-label="Sound">
        <button type="button" data-action="music" aria-pressed="true">Music</button>
        <button type="button" data-action="ambience" aria-pressed="true">Ambience</button>
        <button type="button" data-action="load" title="Or drop audio files anywhere">Load track</button>
        <input type="file" accept="audio/*,.mp3,.wav,.ogg,.m4a" multiple hidden>
      </div>
      <button type="button" class="panel pause" data-action="pause" aria-keyshortcuts="Space" title="Pause ride (Space)"><span>Pause</span> <kbd aria-hidden="true">Space</kbd></button>
    </div>

    <aside class="panel lab" aria-label="Atmosphere Lab" inert>
      <div class="lab-head">
        <h2>Atmosphere Lab</h2>
        <button type="button" data-action="lab" aria-label="Close">✕</button>
      </div>
      <h3 class="route-heading">Route ${route.code}</h3>
      <select data-route aria-label="Jump to stop">${routeOptions(route)}</select>
      <div class="route-row">
        <button type="button" data-action="prev">‹ Previous</button>
        <button type="button" data-action="map" aria-pressed="false">53 Routes</button>
        <button type="button" data-action="next">Next ›</button>
      </div>
      <h3>Street &amp; Cabin</h3>
      ${slider('Traffic Density', 'data-life="traffic" min="0" max="2" step="0.05"')}
      ${slider('Passenger Flow', 'data-life="crowd" min="0" max="2" step="0.05"')}
      <h3>Cadence</h3>
      <div class="route-row" role="group" aria-label="Frame rate cap">
        ${FPS_CHOICES.map((fps) => `<button type="button" data-fps="${fps}" aria-pressed="false">${fps} fps</button>`).join('')}
      </div>
      ${slider('Cabin FPS', 'data-cadence="cabin" min="6" max="60" step="1" data-unit=" fps"')}
      ${slider('Exterior FPS', 'data-cadence="exterior" min="4" max="60" step="1" data-unit=" fps"')}
      <h3>Atmosphere</h3>
      ${sliders}
      <h3>Paint</h3>
      ${slider('Painterly', 'data-paint="strength" min="0" max="1" step="0.01"')}
      ${slider('Brush', 'data-paint="brush" min="0" max="1" step="0.01"')}
      ${slider('Impasto', 'data-paint="impasto" min="0" max="1" step="0.01"')}
      <h3>Exterior</h3>
      ${slider('Exterior Brushwork', 'data-paint="exteriorBrush" min="0" max="1" step="0.01"')}
      ${slider('Distance Abstraction', 'data-paint="distanceAbstraction" min="0" max="1" step="0.01"')}
      ${slider('Pigment Grouping', 'data-paint="pigmentGrouping" min="0" max="1" step="0.01"')}
      ${slider('Abstraction Start', 'data-paint="abstractionStart" min="4" max="45" step="1" data-unit=" m"')}
      ${slider('Full Abstraction', 'data-paint="abstractionFar" min="15" max="90" step="1" data-unit=" m"')}
      ${slider('Atmospheric Perspective', 'data-paint="perspective" min="0" max="1" step="0.01"')}
      ${slider('Silhouette Preservation', 'data-paint="silhouette" min="0" max="1" step="0.01"')}
      ${slider('Edge Softness', 'data-paint="edgeSoftness" min="0" max="1" step="0.01"')}
      <h3>Mix</h3>
      ${slider('Master Volume', 'data-volume="master" min="0" max="1" step="0.01"')}
      ${slider('Ambience Volume', 'data-volume="ambience" min="0" max="1" step="0.01"')}
      <div class="lab-actions">
        <button type="button" class="lab-action" data-action="share" title="Copy shareable link with current settings">Share</button>
        <button type="button" class="lab-action reset" data-action="reset">Reset</button>
      </div>
      <button type="button" class="perf-toggle" data-action="perf" aria-pressed="false" title="Performance counters (P)">Perf <kbd>P</kbd></button>
      <p class="hint">Drag to look · double-click or R to re-centre · 1 2 3 moods · M routes · P perf · Esc hide HUD</p>
      <p class="hint">${route.attribution}</p>
    </aside>

    <div class="drop-overlay" aria-hidden="true"><span>Drop to play your music</span></div>
  `;
}
