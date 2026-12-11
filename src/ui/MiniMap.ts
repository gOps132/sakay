import type { Landmark, Route42E, RoutePose } from '../route/Route42E';

const PAD = 14;
const WIDTH = 176;

/** A north-up sketch of the 42E loop with a live marker for the jeep. */
export class MiniMap {
  readonly element = document.createElement('figure');
  private readonly marker: SVGGElement;
  private readonly ticks: SVGCircleElement[];
  private readonly project: (x: number, z: number) => [number, number];
  private current = -1;

  constructor(private readonly route: Route42E) {
    const path = route.data.path;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < path.length; i += 2) {
      minX = Math.min(minX, path[i]!);
      maxX = Math.max(maxX, path[i]!);
      minZ = Math.min(minZ, path[i + 1]!);
      maxZ = Math.max(maxZ, path[i + 1]!);
    }
    const scale = (WIDTH - PAD * 2) / (maxX - minX);
    const height = Math.round((maxZ - minZ) * scale + PAD * 2);
    this.project = (x, z) => [PAD + (x - minX) * scale, PAD + (z - minZ) * scale];

    const points: string[] = [];
    for (let i = 0; i < path.length; i += 16) {
      const [x, y] = this.project(path[i]!, path[i + 1]!);
      points.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    }
    const pose = { x: 0, z: 0, heading: 0, kappa: 0 };
    const at = (mark: Landmark) => {
      route.pose(mark.s, pose);
      return this.project(pose.x, pose.z);
    };
    const ticks = route.landmarks
      .map((mark) => {
        const [x, y] = at(mark);
        return `<circle class="tick" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="1.8"><title>${mark.name}</title></circle>`;
      })
      .join('');
    const ends = [route.landmarks[0]!, route.landmarks.find((m) => m.dir === 'itpark')!];
    const labels = ends
      .map((mark, i) => {
        const [x, y] = at(mark);
        const text = i === 0 ? 'IT Park' : 'Talisay';
        return i === 0
          ? `<text x="${(x - 7).toFixed(1)}" y="${(y + 3).toFixed(1)}" text-anchor="end">${text}</text>`
          : `<text x="${(x + 9).toFixed(1)}" y="${(y + 3).toFixed(1)}">${text}</text>`;
      })
      .join('');

    this.element.className = 'minimap';
    this.element.hidden = true;
    this.element.innerHTML = `
      <svg viewBox="0 0 ${WIDTH} ${height}" width="${WIDTH}" height="${height}" role="img" aria-label="Map of the 42E loop">
        <polygon class="loop" points="${points.join(' ')}"/>
        ${ticks}${labels}
        <g class="jeep"><circle r="7" class="halo"/><path d="M0 -8 L4.5 4 L0 1.5 L-4.5 4 Z"/></g>
      </svg>
      <figcaption>42E · © OpenStreetMap</figcaption>`;
    this.marker = this.element.querySelector('.jeep')!;
    this.ticks = [...this.element.querySelectorAll<SVGCircleElement>('.tick')];
  }

  get visible(): boolean {
    return !this.element.hidden;
  }

  toggle(): boolean {
    this.element.hidden = !this.element.hidden;
    return this.visible;
  }

  update(pose: RoutePose, next: Landmark): void {
    if (!this.visible) return;
    const [x, y] = this.project(pose.x, pose.z);
    const degrees = (pose.heading * 180) / Math.PI;
    this.marker.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${degrees.toFixed(0)})`);
    const index = this.route.landmarks.indexOf(next);
    if (index !== this.current) {
      this.ticks[this.current]?.classList.remove('next');
      this.ticks[index]?.classList.add('next');
      this.current = index;
    }
  }
}
