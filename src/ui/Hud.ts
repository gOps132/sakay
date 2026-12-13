import type { SoundEngine } from '../audio/SoundEngine';
import type { Direction, Route42E, RoutePose } from '../route/Route42E';
import { MOODS, type Atmosphere, type LabSettings, type MoodId } from '../scene/Atmosphere';
import { MiniMap } from './MiniMap';
import { PAINT_DEFAULTS, type PainterlySettings } from '../shaders/painterly';
import { PerfHud, type PerfSnapshot } from './PerfHud';

export interface HudActions {
  setMood(mood: MoodId): void;
  lugar(): void;
  recenter(): void;
  setAnalog(enabled: boolean): void;
  painterly: Readonly<PainterlySettings>;
  setPainterly(values: Partial<PainterlySettings>): void;
  jumpTo(s: number): void;
  readPerf(): PerfSnapshot;
  targetFps(): number;
  setTargetFps(fps: number): void;
}

const IDLE_MS = 3500;

/** Render caps offered in the Lab. */
const FPS_CHOICES = [24, 30, 60];

const HEADED: Record<Direction, string> = { talisay: 'to Talisay', itpark: 'to IT Park' };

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

/** Corner controls that get out of the way, plus the Atmosphere Lab drawer. */
export class Hud {
  private idleTimer = 0;
  private toastTimer = 0;
  private dragDepth = 0;
  private analog = true;
  private labOpen = false;
  private leg = -1;
  private readonly map: MiniMap;
  private readonly perf = new PerfHud();
  private readonly abort = new AbortController();

  constructor(
    private readonly root: HTMLElement,
    private readonly atmosphere: Atmosphere,
    private readonly sound: SoundEngine,
    private readonly actions: HudActions,
    private readonly route: Route42E,
  ) {
    root.innerHTML = template(route);
    this.map = new MiniMap(route);
    root.append(this.map.element, this.perf.element);
    this.bind();
    this.syncMood();
    this.syncFps();
    this.syncPainterly();
    this.syncSliders();
    this.syncAudio();
    this.wake();
    sound.onTrack = (name) => this.toast(`♪ ${name}`);
    sound.onStateChange = () => this.syncAudio();
  }

  /** Called once per drawn frame; free unless the Perf HUD is showing. */
  frame(): void {
    this.perf.frame(this.actions.readPerf);
  }

  /** Marks the render cap in force; none of the buttons when uncapped. */
  syncFps(): void {
    const cap = this.actions.targetFps();
    for (const button of this.root.querySelectorAll<HTMLButtonElement>('button[data-fps]')) {
      button.setAttribute('aria-pressed', String(Number(button.dataset.fps) === cap));
    }
  }

  syncPainterly(): void {
    for (const input of this.root.querySelectorAll<HTMLInputElement>('input[data-paint]')) {
      input.value = String(this.actions.painterly[input.dataset.paint as keyof PainterlySettings]);
      this.syncOutput(input);
    }
  }

  setRideStatus(requested: boolean, speedKmh: number, stopped: boolean): void {
    const button = this.q<HTMLButtonElement>('[data-action="lugar"]');
    button.classList.toggle('requested', requested);
    button.setAttribute('aria-pressed', String(requested));
    const status = stopped ? 'stopped' : requested ? 'pulling over' : `${Math.round(speedKmh)} km/h`;
    const label = this.q('.ride-status');
    if (label.textContent !== status) label.textContent = status;
  }

  /** Where along the loop the jeep is; cheap enough to call every frame. */
  setRoutePosition(s: number, pose: RoutePose): void {
    const { from, to } = this.route.between(s);
    this.map.update(pose, to);
    const index = this.route.landmarks.indexOf(from);
    if (index === this.leg) return;
    this.leg = index;
    this.q('.route-leg').textContent = `42E · ${from.short} → ${to.short}`;
    this.q('.route-dir').textContent = HEADED[this.route.directionAt(from.s)];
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
    window.clearTimeout(this.idleTimer);
    window.clearTimeout(this.toastTimer);
    this.root.innerHTML = '';
  }

  private q<T extends HTMLElement = HTMLElement>(selector: string): T {
    const element = this.root.querySelector<T>(selector);
    if (!element) throw new Error(`HUD element missing: ${selector}`);
    return element;
  }

  private wake = (): void => {
    this.root.classList.remove('idle');
    document.body.classList.remove('idle');
    window.clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(this.sleep, IDLE_MS);
  };

  private sleep = (): void => {
    const hovered = this.root.querySelector('.panel:hover') !== null;
    const keyboard = this.root.querySelector(':focus-visible') !== null;
    if (this.labOpen || hovered || keyboard) {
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
        if (button.dataset.fps) this.actions.setTargetFps(Number(button.dataset.fps));
        switch (button.dataset.action) {
          case 'lugar':
            this.actions.lugar();
            break;
          case 'music':
            this.sound.toggleMusic();
            this.syncAudio();
            break;
          case 'ambience':
            this.sound.toggleAmbience();
            this.syncAudio();
            break;
          case 'load':
            this.q<HTMLInputElement>('input[type="file"]').click();
            break;
          case 'analog':
            this.analog = !this.analog;
            button.setAttribute('aria-pressed', String(this.analog));
            this.q('.datestamp').classList.toggle('hidden', !this.analog);
            this.actions.setAnalog(this.analog);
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
          case 'reset':
            this.atmosphere.reset();
            this.actions.setPainterly(PAINT_DEFAULTS);
            this.syncSliders();
            break;
        }
        // Mouse clicks shouldn't leave a button focused (and hold the HUD open).
        if (event.detail > 0) button.blur();
      },
      { signal },
    );

    this.root.addEventListener(
      'input',
      (event) => {
        const input = event.target as HTMLInputElement;
        const key = input.dataset.key as keyof LabSettings | undefined;
        if (key) {
          this.atmosphere.set(key, Number(input.value));
          this.syncOutput(input);
        }
        const volume = input.dataset.volume;
        if (input.dataset.paint) this.actions.setPainterly({ [input.dataset.paint]: Number(input.value) });
        if (volume === 'master' || volume === 'ambience') {
          this.sound.settings[volume] = Number(input.value);
          this.sound.applySettings();
          this.syncOutput(input);
        }
      },
      { signal },
    );

    const select = this.q<HTMLSelectElement>('select[data-route]');
    select.addEventListener(
      'change',
      () => {
        this.jump(this.route.landmarks.findIndex((m) => m.id === select.value));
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
        // Type-ahead in the landmark list belongs to the list.
        if (event.target instanceof HTMLSelectElement) return;
        const onButton = event.target instanceof HTMLButtonElement;
        switch (event.code) {
          case 'Space':
            // A focused button keeps its native Space behaviour.
            if (onButton) return;
            event.preventDefault();
            if (!event.repeat) this.actions.lugar();
            break;
          case 'KeyL':
            this.toggleLab();
            break;
          case 'KeyM':
            this.toggleMap();
            break;
          case 'KeyP':
            if (!event.repeat) this.togglePerf();
            break;
          case 'KeyR':
            this.actions.recenter();
            break;
          case 'Escape':
            if (this.labOpen) this.toggleLab();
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

  private toggleMap(): void {
    const visible = this.map.toggle();
    for (const button of this.root.querySelectorAll('[data-action="map"]')) {
      button.setAttribute('aria-pressed', String(visible));
    }
    this.wake();
  }

  private togglePerf(): void {
    this.q('[data-action="perf"]').setAttribute('aria-pressed', String(this.perf.toggle()));
  }

  private step(by: number): void {
    const count = this.route.landmarks.length;
    this.jump((this.leg + by + count) % count);
  }

  private jump(index: number): void {
    const mark = this.route.landmarks[index];
    if (!mark) return;
    // Arrive a few metres short, so the landmark is just coming alongside.
    this.actions.jumpTo(mark.s < 12 ? mark.s : mark.s - 11);
    this.toast(`${mark.name} · ${HEADED[mark.dir]}`);
  }

  private syncMood(): void {
    for (const button of this.root.querySelectorAll<HTMLButtonElement>('[data-mood]')) {
      button.setAttribute('aria-pressed', String(button.dataset.mood === this.atmosphere.mood));
    }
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

  private syncAudio(): void {
    const { musicOn, ambienceOn } = this.sound.settings;
    this.q('[data-action="music"]').setAttribute('aria-pressed', String(musicOn));
    this.q('[data-action="ambience"]').setAttribute('aria-pressed', String(ambienceOn));
    this.q('.sound-pill').classList.toggle('hidden', this.sound.running);
  }
}

function slider(label: string, attributes: string): string {
  return `<label class="slider"><span>${label}</span><output></output><input type="range" ${attributes} aria-label="${label}"></label>`;
}

function dateStamp(date: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(date.getMonth() + 1)} ${two(date.getDate())} ${two(date.getFullYear() % 100)}`;
}

function routeOptions(route: Route42E): string {
  const group = (dir: Direction, label: string) => {
    const options = route.landmarks
      .filter((mark) => mark.dir === dir)
      .map((mark) => `<option value="${mark.id}">${mark.name}</option>`)
      .join('');
    return `<optgroup label="${label}">${options}</optgroup>`;
  };
  return group('talisay', 'Outbound · to Talisay') + group('itpark', 'Return · to IT Park');
}

function template(route: Route42E): string {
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
      <span class="wordmark">sakay</span>
      <span class="route-leg"></span>
      <span class="route-dir"></span>
      <span class="ride-status"></span>
    </header>

    <div class="panel corner top-right group">
      <button type="button" data-action="map" aria-pressed="false" title="Route map (M)">Map <kbd>M</kbd></button>
      <button type="button" data-action="analog" aria-pressed="true" title="Grain, vignette and date stamp">Analog</button>
      <button type="button" data-action="lab" aria-pressed="false" title="Atmosphere Lab (L)">Lab <kbd>L</kbd></button>
    </div>

    <nav class="panel corner bottom-left group" aria-label="Mood">${moods}</nav>

    <div class="corner bottom-right">
      <div class="panel group" aria-label="Sound">
        <button type="button" data-action="music" aria-pressed="true">Music</button>
        <button type="button" data-action="ambience" aria-pressed="true">Ambience</button>
        <button type="button" data-action="load" title="Or drop audio files anywhere">Load track</button>
        <input type="file" accept="audio/*,.mp3,.wav,.ogg,.m4a" multiple hidden>
      </div>
      <button type="button" class="panel lugar" data-action="lugar" aria-pressed="false" title="Ask the driver to stop (Space)">Lugar! <kbd>Space</kbd></button>
    </div>

    <aside class="panel lab" aria-label="Atmosphere Lab" inert>
      <div class="lab-head">
        <h2>Atmosphere Lab</h2>
        <button type="button" data-action="lab" aria-label="Close">✕</button>
      </div>
      <h3>Route 42E</h3>
      <select data-route aria-label="Jump to landmark">${routeOptions(route)}</select>
      <div class="route-row">
        <button type="button" data-action="prev">‹ Previous</button>
        <button type="button" data-action="map" aria-pressed="false">Map</button>
        <button type="button" data-action="next">Next ›</button>
      </div>
      <h3>Frame rate</h3>
      <div class="route-row" role="group" aria-label="Frame rate cap">
        ${FPS_CHOICES.map((fps) => `<button type="button" data-fps="${fps}" aria-pressed="false">${fps} fps</button>`).join('')}
      </div>
      <h3>Atmosphere</h3>
      ${sliders}
      <h3>Paint</h3>
      ${slider('Painterly', 'data-paint="strength" min="0" max="1" step="0.01"')}
      ${slider('Brush', 'data-paint="brush" min="0" max="1" step="0.01"')}
      ${slider('Impasto', 'data-paint="impasto" min="0" max="1" step="0.01"')}
      <h3>Mix</h3>
      ${slider('Master Volume', 'data-volume="master" min="0" max="1" step="0.01"')}
      ${slider('Ambience Volume', 'data-volume="ambience" min="0" max="1" step="0.01"')}
      <button type="button" class="reset" data-action="reset">Reset</button>
      <button type="button" class="perf-toggle" data-action="perf" aria-pressed="false" title="Performance counters (P)">Perf <kbd>P</kbd></button>
      <p class="hint">Drag to look · double-click or R to re-centre · 1 2 3 moods · M map · P perf</p>
      <p class="hint">${route.data.meta.attribution}</p>
    </aside>

    <div class="drop-overlay" aria-hidden="true"><span>Drop to play your music</span></div>
  `;
}
