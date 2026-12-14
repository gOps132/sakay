import { createRoutePose, type ActiveRoute, type CebuCoast, type CebuRouteEntry, type RoutePose } from '../route/CebuRouteEngine';

export interface RouteMapActions {
  onSelectRoute(code: string): void;
  onJumpTo(s: number): void;
  onVisibilityChange?(visible: boolean): void;
}

const VIEW_W = 540;
const VIEW_H = 480;
const PAD = 22;

/**
 * Interactive dark-glass Cebu Route Picker Map:
 * - Real Cebu/Mactan coastline silhouette over a twilight sea gradient
 * - All 53 Cebu jeepney routes, coastal sea-view filter & instant search
 * - Hover previews route path & name; click selects route; click active route jumps there
 */
export class RouteMap {
  readonly element = document.createElement('section');

  private readonly svg: SVGSVGElement;
  private readonly marker: SVGGElement;
  private readonly previewBar: HTMLElement;
  private readonly listEl: HTMLElement;
  private readonly searchEl: HTMLInputElement;
  private readonly routePaths = new Map<string, SVGPathElement>();
  private readonly activeStopGroup: SVGGElement;
  private readonly activeHitPath: SVGPathElement;
  private readonly toSvg: (x: number, z: number) => [number, number];
  private readonly toWorld: (sx: number, sy: number) => [number, number];

  private activeRoute: ActiveRoute;
  private hoveredCode: string | null = null;
  private filterCoastal = false;
  private searchText = '';
  private readonly abort = new AbortController();

  constructor(
    private readonly coast: CebuCoast,
    private readonly routes: readonly CebuRouteEntry[],
    activeRoute: ActiveRoute,
    private readonly actions: RouteMapActions,
  ) {
    this.activeRoute = activeRoute;

    // Frame Metro Cebu, SRP seafront, Mactan Island & Mactan Channel crisply into the SVG viewport.
    const [bMinX, bMaxZ] = coast.project(10.225, 123.825);
    const [bMaxX, bMinZ] = coast.project(10.388, 124.018);
    const minX = bMinX;
    const maxX = bMaxX;
    const minZ = bMinZ;
    const maxZ = bMaxZ;

    const spanX = maxX - minX;
    const spanZ = maxZ - minZ;
    const scale = Math.min((VIEW_W - PAD * 2) / spanX, (VIEW_H - PAD * 2) / spanZ);
    const offX = (VIEW_W - spanX * scale) / 2;
    const offY = (VIEW_H - spanZ * scale) / 2;
    this.toSvg = (x, z) => [offX + (x - minX) * scale, offY + (z - minZ) * scale];
    this.toWorld = (sx, sy) => [minX + (sx - offX) / scale, minZ + (sy - offY) / scale];

    const coastalCount = routes.filter((r) => r.coastal).length;

    // Build landmass fills + true shoreline strokes (omitting the artificial far-west closing edge).
    const landPaths = coast.landPolygons
      .map((poly) => {
        if (poly.length < 3) return '';
        const fillPts = poly
          .map(([x, z], idx) => {
            const [sx, sy] = this.toSvg(x, z);
            return `${idx === 0 ? 'M' : 'L'}${sx.toFixed(1)},${sy.toFixed(1)}`;
          })
          .join('');
        // Stroke only true shoreline segments (skip far-west closing chord of mainland Cebu).
        const shoreParts: string[] = [];
        let penDown = false;
        for (let i = 0; i < poly.length; i++) {
          const [x, z] = poly[i]!;
          if (x < -14000) {
            penDown = false;
            continue;
          }
          const [sx, sy] = this.toSvg(x, z);
          shoreParts.push(`${penDown ? 'L' : 'M'}${sx.toFixed(1)},${sy.toFixed(1)}`);
          penDown = true;
        }
        return `<path class="land" d="${fillPts}Z"/><path class="shore" d="${shoreParts.join('')}"/>`;
      })
      .join('');

    // Geographic labels anchored to real Cebu coordinates
    const placeLabels: [string, number, number, string][] = [
      ['CEBU CITY', 10.318, 123.882, 'place'],
      ['SRP SEAFRONT', 10.278, 123.884, 'place sea-place'],
      ['MACTAN', 10.305, 123.972, 'place'],
      ['MANDAUE', 10.342, 123.932, 'place'],
      ['CEBU STRAIT', 10.258, 123.938, 'water-label'],
      ['MACTAN CHANNEL', 10.308, 123.935, 'water-label'],
    ];
    const labelsSvg = placeLabels
      .map(([text, lat, lng, cls]) => {
        const [x, z] = coast.project(lat, lng);
        const [sx, sy] = this.toSvg(x, z);
        return `<text class="${cls}" x="${sx.toFixed(1)}" y="${sy.toFixed(1)}" text-anchor="middle">${text}</text>`;
      })
      .join('');

    // Build all 53 route paths
    const routesSvg = routes
      .map((r) => {
        const d = this.entryPathD(r);
        const cls = `route-line${r.coastal ? ' coastal' : ''}`;
        return `<path class="${cls}" data-code="${escapeHtml(r.code)}" d="${d}"/>`;
      })
      .join('');

    this.element.className = 'routemap-backdrop';
    this.element.hidden = true;
    this.element.setAttribute('role', 'dialog');
    this.element.setAttribute('aria-label', 'Cebu Jeepney Route Map');
    this.element.innerHTML = `
      <div class="routemap-card">
        <div class="routemap-head">
          <div class="routemap-title">
            <h2>Cebu Jeepney Routes</h2>
            <span class="routemap-sub">53 routes · click a route to ride, click the active line to jump</span>
          </div>
          <button type="button" class="routemap-close" data-map-close aria-label="Close map">✕</button>
        </div>
        <div class="routemap-body">
          <div class="routemap-canvas">
            <svg viewBox="0 0 ${VIEW_W} ${VIEW_H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Interactive Metro Cebu jeepney route map">
              <defs>
                <linearGradient id="cebu-sea-bg" x1="0" y1="0" x2="1" y2="1">
                  <stop offset="0%" stop-color="#0a1624"/>
                  <stop offset="55%" stop-color="#0f2336"/>
                  <stop offset="100%" stop-color="#091522"/>
                </linearGradient>
              </defs>
              <rect x="0" y="0" width="${VIEW_W}" height="${VIEW_H}" fill="url(#cebu-sea-bg)"/>
              <g class="land-layer">${landPaths}</g>
              <g class="labels-layer">${labelsSvg}</g>
              <g class="routes-layer">${routesSvg}</g>
              <path class="active-hit" d=""/>
              <g class="stops-layer"></g>
              <g class="jeep-marker"><circle r="8.5" class="halo"/><path d="M0 -8 L4.6 4.2 L0 1.6 L-4.6 4.2 Z"/></g>
            </svg>
            <div class="routemap-preview" aria-live="polite"></div>
          </div>
          <div class="routemap-sidebar">
            <input type="search" class="routemap-search" placeholder="Search 01Kx, MI-04A, 42E, SRP, Pier…" aria-label="Search Cebu routes"/>
            <div class="routemap-filters" role="group" aria-label="Route filter">
              <button type="button" data-filter="all" aria-pressed="true">All (${routes.length})</button>
              <button type="button" data-filter="coastal" aria-pressed="false">Coastal Sea Views (${coastalCount})</button>
            </div>
            <div class="routemap-list" role="listbox" aria-label="Routes"></div>
          </div>
        </div>
      </div>
    `;

    this.svg = this.element.querySelector('svg')!;
    this.marker = this.element.querySelector('.jeep-marker')!;
    this.previewBar = this.element.querySelector('.routemap-preview')!;
    this.listEl = this.element.querySelector('.routemap-list')!;
    this.searchEl = this.element.querySelector('.routemap-search')!;
    this.activeStopGroup = this.element.querySelector('.stops-layer')!;
    this.activeHitPath = this.element.querySelector('.active-hit')!;

    for (const el of this.svg.querySelectorAll<SVGPathElement>('.route-line')) {
      const code = el.dataset.code;
      if (code) this.routePaths.set(code, el);
    }

    this.bind();
    this.setActiveRoute(activeRoute);
    this.renderList();
  }

  get visible(): boolean {
    return !this.element.hidden;
  }

  toggle(force?: boolean): boolean {
    const next: boolean = force ?? Boolean(this.element.hidden);
    this.element.hidden = !next;
    this.actions.onVisibilityChange?.(next);
    if (next) this.syncPreview();
    return next;
  }

  setActiveRoute(route: ActiveRoute): void {
    this.activeRoute = route;
    for (const [code, path] of this.routePaths) {
      const isActive = code === route.code;
      path.classList.toggle('active', isActive);
      if (isActive) path.parentElement?.appendChild(path);
    }
    // Render active route smoothed loop path for crisp jump-on-click hit testing.
    const dParts: string[] = [];
    const stride = Math.max(2, Math.floor(route.count / 180) * 2);
    for (let i = 0; i < route.path.length; i += stride) {
      const [sx, sy] = this.toSvg(route.path[i]!, route.path[i + 1]!);
      dParts.push(`${i === 0 ? 'M' : 'L'}${sx.toFixed(1)},${sy.toFixed(1)}`);
    }
    this.activeHitPath.setAttribute('d', dParts.length > 1 ? `${dParts.join('')}Z` : '');

    // Render stop dots along active route.
    const pose = createRoutePose();
    this.activeStopGroup.innerHTML = route.stops
      .slice(0, 24)
      .map((stop) => {
        route.pose(stop.s, pose);
        const [sx, sy] = this.toSvg(pose.x, pose.z);
        return `<circle class="stop-dot" cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="2.2"><title>${escapeHtml(stop.name)}</title></circle>`;
      })
      .join('');

    this.syncPreview();
    this.renderList();
  }

  update(pose: RoutePose): void {
    if (!this.visible) return;
    const [sx, sy] = this.toSvg(pose.x, pose.z);
    const degrees = (pose.heading * 180) / Math.PI;
    this.marker.setAttribute('transform', `translate(${sx.toFixed(1)} ${sy.toFixed(1)}) rotate(${degrees.toFixed(0)})`);
  }

  dispose(): void {
    this.abort.abort();
    this.element.remove();
  }

  private entryPathD(entry: CebuRouteEntry): string {
    const pts = [...entry.outbound, ...entry.inbound];
    const parts: string[] = [];
    const stride = Math.max(1, Math.floor(pts.length / 90));
    for (let i = 0; i < pts.length; i += stride) {
      const [lat, lng] = pts[i]!;
      const [x, z] = this.coast.project(lat, lng);
      const [sx, sy] = this.toSvg(x, z);
      parts.push(`${i === 0 ? 'M' : 'L'}${sx.toFixed(1)},${sy.toFixed(1)}`);
    }
    return parts.join('');
  }

  private setHover(code: string | null): void {
    if (this.hoveredCode === code) return;
    if (this.hoveredCode) this.routePaths.get(this.hoveredCode)?.classList.remove('hover');
    this.hoveredCode = code;
    if (code) {
      const path = this.routePaths.get(code);
      if (path) {
        path.classList.add('hover');
        if (code !== this.activeRoute.code) path.parentElement?.appendChild(path);
      }
    }
    this.syncPreview();
  }

  private syncPreview(): void {
    const code = this.hoveredCode ?? this.activeRoute.code;
    const entry = this.routes.find((r) => r.code === code);
    if (!entry) return;
    const tag = entry.coastal ? '<span class="sea-chip">Coastal Sea View</span>' : '';
    const active = entry.code === this.activeRoute.code ? '<span class="active-chip">Riding · click line to jump</span>' : '';
    this.previewBar.innerHTML = `<strong>${escapeHtml(entry.code)}</strong> <span>${escapeHtml(entry.name)}</span> ${tag}${active}`;
  }

  private renderList(): void {
    const q = this.searchText.trim().toLowerCase();
    const filtered = this.routes.filter((r) => {
      if (this.filterCoastal && !r.coastal) return false;
      if (!q) return true;
      if (r.code.toLowerCase().includes(q) || r.name.toLowerCase().includes(q)) return true;
      return r.stops.some((s) => s.name.toLowerCase().includes(q));
    });

    // Keep coastal routes prominently visible when searching empty or browsing.
    const sorted = [...filtered].sort((a, b) => {
      if (a.code === this.activeRoute.code) return -1;
      if (b.code === this.activeRoute.code) return 1;
      if (a.coastal !== b.coastal) return a.coastal ? -1 : 1;
      return a.code.localeCompare(b.code);
    });

    this.listEl.innerHTML = sorted
      .map((r) => {
        const isActive = r.code === this.activeRoute.code;
        const badge = r.coastal ? '<span class="sea-badge" title="Coastal sea views">Sea</span>' : '';
        return `<button type="button" class="route-item${isActive ? ' active' : ''}" data-pick="${escapeHtml(r.code)}" role="option" aria-selected="${isActive}">
          <span class="route-code">${escapeHtml(r.code)}</span>
          <span class="route-name">${escapeHtml(r.name)}</span>
          ${badge}
        </button>`;
      })
      .join('');

    for (const [code, path] of this.routePaths) {
      const visible = filtered.some((r) => r.code === code) || code === this.activeRoute.code;
      path.classList.toggle('dimmed', !visible);
    }
  }

  private bind(): void {
    const { signal } = this.abort;

    this.element.addEventListener(
      'click',
      (e) => {
        const target = e.target as HTMLElement;
        if (target === this.element || target.closest('[data-map-close]')) {
          this.toggle(false);
          return;
        }
        const filterBtn = target.closest<HTMLButtonElement>('button[data-filter]');
        if (filterBtn) {
          this.filterCoastal = filterBtn.dataset.filter === 'coastal';
          for (const btn of this.element.querySelectorAll<HTMLButtonElement>('button[data-filter]')) {
            btn.setAttribute('aria-pressed', String(btn === filterBtn));
          }
          this.renderList();
          return;
        }
        const pickBtn = target.closest<HTMLButtonElement>('button[data-pick]');
        if (pickBtn?.dataset.pick) {
          this.actions.onSelectRoute(pickBtn.dataset.pick);
          this.toggle(false);
          return;
        }
      },
      { signal },
    );

    this.listEl.addEventListener(
      'pointerover',
      (e) => {
        const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-pick]');
        if (btn?.dataset.pick) this.setHover(btn.dataset.pick);
      },
      { signal },
    );
    this.listEl.addEventListener('pointerleave', () => this.setHover(null), { signal });

    this.searchEl.addEventListener(
      'input',
      () => {
        this.searchText = this.searchEl.value;
        this.renderList();
      },
      { signal },
    );

    this.svg.addEventListener(
      'pointermove',
      (e) => {
        const target = e.target as SVGElement;
        if (target.classList.contains('active-hit')) {
          this.setHover(this.activeRoute.code);
          return;
        }
        const code = target.dataset?.code ?? null;
        this.setHover(code);
      },
      { signal },
    );
    this.svg.addEventListener('pointerleave', () => this.setHover(null), { signal });

    this.svg.addEventListener(
      'click',
      (e) => {
        const target = e.target as SVGElement;
        const rect = this.svg.getBoundingClientRect();
        const sx = ((e.clientX - rect.left) / rect.width) * VIEW_W;
        const sy = ((e.clientY - rect.top) / rect.height) * VIEW_H;
        const [wx, wz] = this.toWorld(sx, sy);

        // Clicking directly on the active route line (or within ~420 m of it) jumps there!
        const nearest = this.activeRoute.nearestS(wx, wz);
        if (target.classList.contains('active-hit') || target.dataset?.code === this.activeRoute.code || nearest.distance < 350) {
          this.actions.onJumpTo(nearest.s);
          this.toggle(false);
          return;
        }
        const code = target.dataset?.code;
        if (code) {
          this.actions.onSelectRoute(code);
          this.toggle(false);
        }
      },
      { signal },
    );
  }
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
