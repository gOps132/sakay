import type { StreamingStats } from '../App';

/** One frame's cost and what is streamed in. */
export interface PerfSnapshot extends StreamingStats {
  calls: number;
  triangles: number;
  geometries: number;
  textures: number;
  /** Render cap in frames per second; 0 = uncapped. */
  cap: number;
}

const WINDOW = 60;
const REFRESH_MS = 250;

const ROWS = [
  'FPS',
  'Frame ms',
  'Draw calls',
  'Triangles',
  'Geometries',
  'Textures',
  'Buildings n/m/f',
  'Buckets on/culled',
  'Vehicles/walkers',
] as const;

/** A small read-out of frame cost, GPU memory and streaming, off until asked for. */
export class PerfHud {
  readonly element = document.createElement('dl');
  private readonly values: HTMLElement[];
  private readonly times = new Float64Array(WINDOW);
  private head = 0;
  private filled = 0;
  private last = 0;
  private shown = 0;

  constructor() {
    this.element.className = 'perf';
    this.element.hidden = true;
    this.element.setAttribute('aria-label', 'Performance');
    this.element.innerHTML = ROWS.map((row) => `<dt>${row}</dt><dd>–</dd>`).join('');
    this.values = [...this.element.querySelectorAll('dd')];
  }

  toggle(): boolean {
    this.element.hidden = !this.element.hidden;
    this.head = this.filled = this.last = this.shown = 0;
    return !this.element.hidden;
  }

  /** Times the frame and, a few times a second, reads and prints the counters. */
  frame(read: () => PerfSnapshot): void {
    if (this.element.hidden) return;
    const now = performance.now();
    if (this.last) {
      this.times[this.head] = now - this.last;
      this.head = (this.head + 1) % WINDOW;
      this.filled = Math.min(WINDOW, this.filled + 1);
    }
    this.last = now;
    if (!this.filled || now - this.shown < REFRESH_MS) return;
    this.shown = now;

    let total = 0;
    for (let i = 0; i < this.filled; i++) total += this.times[i]!;
    const mean = total / this.filled;
    const p = read();
    const text = [
      `${(1000 / mean).toFixed(1)} · ${p.cap ? `cap ${p.cap}` : 'uncapped'}`,
      mean.toFixed(1),
      String(p.calls),
      p.triangles.toLocaleString('en-US'),
      String(p.geometries),
      String(p.textures),
      `${p.buildings.near} / ${p.buildings.mid} / ${p.buildings.far}`,
      `${p.buckets.active} / ${p.buckets.culled}`,
      `${p.vehicles} / ${p.walkers}`,
    ];
    text.forEach((value, i) => {
      this.values[i]!.textContent = value;
    });
  }
}
