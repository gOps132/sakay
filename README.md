<a id="readme-top"></a>

<!--
  Logo: the owner is choosing one. When docs/images/logo.png exists, add it above the title:
  <img src="docs/images/logo.png" alt="sakay logo" width="120">
-->

<div align="center">

<h1>sakay</h1>

<p>
  A quiet ride on a Cebu modern jeepney, with 53 real Metro Cebu routes to choose from.
</p>

<p>
  <a href="https://github.com/gOps132/sakay/stargazers"><img src="https://img.shields.io/github/stars/gOps132/sakay?style=for-the-badge" alt="Stars"></a>
  <a href="https://github.com/gOps132/sakay/network/members"><img src="https://img.shields.io/github/forks/gOps132/sakay?style=for-the-badge" alt="Forks"></a>
  <a href="https://github.com/gOps132/sakay/issues"><img src="https://img.shields.io/github/issues/gOps132/sakay?style=for-the-badge" alt="Open issues"></a>
  <a href="https://github.com/gOps132/sakay/graphs/contributors"><img src="https://img.shields.io/github/contributors/gOps132/sakay?style=for-the-badge" alt="Contributors"></a>
</p>

<p>
  <img src="https://img.shields.io/badge/Three.js-0.187-000000?style=for-the-badge&logo=threedotjs&logoColor=white" alt="Three.js">
  <img src="https://img.shields.io/badge/TypeScript-strict-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/Vite-8-646CFF?style=for-the-badge&logo=vite&logoColor=white" alt="Vite">
  <img src="https://img.shields.io/badge/Blender-4.5-E87D0D?style=for-the-badge&logo=blender&logoColor=white" alt="Blender">
</p>

</div>

<details>
  <summary>Table of Contents</summary>
  <ol>
    <li><a href="#about-the-project">About The Project</a></li>
    <li><a href="#built-with">Built With</a></li>
    <li>
      <a href="#getting-started">Getting Started</a>
      <ul>
        <li><a href="#prerequisites">Prerequisites</a></li>
        <li><a href="#installation">Installation</a></li>
        <li><a href="#scripts">Scripts</a></li>
      </ul>
    </li>
    <li>
      <a href="#usage">Usage</a>
      <ul>
        <li><a href="#controls">Controls</a></li>
        <li><a href="#routes">Routes</a></li>
        <li><a href="#atmosphere-lab">Atmosphere Lab</a></li>
        <li><a href="#painterly-look">Painterly look</a></li>
        <li><a href="#sound">Sound</a></li>
        <li><a href="#commuters">Commuters</a></li>
        <li><a href="#frame-rate">Frame rate</a></li>
        <li><a href="#performance">Performance</a></li>
      </ul>
    </li>
    <li><a href="#project-layout">Project Layout</a></li>
    <li><a href="#roadmap">Roadmap</a></li>
    <li><a href="#contributing">Contributing</a></li>
    <li><a href="#license">License</a></li>
    <li><a href="#acknowledgments">Acknowledgments</a></li>
  </ol>
</details>

## About The Project

<p align="center">
  <img src="docs/images/01-archetypes-diverse-cabin.jpg" alt="Commuters seated in the Mango Jeep during golden hour, with the Cebu Strait visible through the windows" width="100%">
</p>

**sakay** is a calm, first-person ride on a Cebu modern jeepney (Class 2 PUV). You sit inside a
Mango Jeep and can pick **any of the 53 real Metro Cebu jeepney routes** on an interactive
coastline map. The default is **`01Kx` (SM Seaside – Urgello – Parkmall)**, which starts on the
SRP coastal seafront facing the Cebu Strait.

The cabin stays still while the street, the coastline and the Fresnel ocean move past it. The
ride has hazy distant island horizons, vague impressions of real map buildings and passing traffic
(cars, taxis, motorbikes, trucks and jeepneys). Commuters board, alight, sit, stand and chat, and a
konduktor works the aisle to collect fares. The riders, their straps and the seated camera react
to ride physics.

<p align="center">
  <img src="docs/images/02-social-chat-and-props.jpg" alt="Commuters chatting in the cabin, with bags and a lanyard visible" width="49%">
  <img src="docs/images/03-night-diverse-cabin.jpg" alt="The same cabin at night, with the sea lit by the street" width="49%">
</p>

<p align="center"><sub>Left: commuters chatting with bags and props. Right: the same cabin at night.</sub></p>

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Built With

- [Three.js](https://threejs.org/) 0.187, used directly with no scene-graph wrapper
- [TypeScript](https://www.typescriptlang.org/) in strict mode
- [Vite](https://vitejs.dev/) for the dev server and production build
- [Blender](https://www.blender.org/) 4.5 LTS and [Forma](https://www.npmjs.com/package/forma-3d) (`forma-3d`) for the commuter and prop models
- [playwright-core](https://playwright.dev/) for the browser test and performance scripts

Every shape, texture and sound is generated in code. The only binary assets are the commuter and
prop `.glb` files, which are built offline and committed.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Getting Started

### Prerequisites

- Node.js and npm
- Blender 4.5.1 LTS, only if you rebuild the commuter and prop models (`npm run build:assets`).
  The script looks for `/Applications/Blender.app`. Set `BLENDER` to the binary path if it is
  installed elsewhere.
- Google Chrome, only for the browser scripts (`npm run test:traffic`, `npm run perf:soak`)

### Installation

1. Clone the repository
   ```sh
   git clone git@github.com:gOps132/sakay.git
   cd sakay
   ```
2. Install the dependencies
   ```sh
   npm install
   ```
3. Start the dev server and open <http://localhost:5173>
   ```sh
   npm run dev
   ```

The app boots offline from the data in `public/data/`, so no network is needed for the default route.

### Scripts

```sh
npm run dev           # Vite dev server, http://localhost:5173
npx tsc --noEmit      # type-check only (run before every commit)
npm run build         # type-check + production build into dist/
npm run preview       # serve the production build
npm run test:traffic  # browser traffic check (playwright-core, Chrome)
npm run perf:soak     # 60+ minute soak, route-switch leak check and frame-rate gate
npm run bake:cebu     # rebuild the 53 routes, coastline and starter corridors (needs network)
npm run build:assets  # rebuild and verify public/assets/**/*.glb (needs Blender)
```

`npm run build:assets` also accepts `-- --previews`, which renders lineup PNGs to `bakeoff/`. The
rig and palette contract for the models is in [`assets/ASSET_CONTRACT.md`](assets/ASSET_CONTRACT.md).

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Usage

### Controls

| Input | Action |
| --- | --- |
| Drag | Free-look around the cabin (yaw ±78°, pitch −20° to +30°). Looking still works while paused. |
| Double-click / `R` | Re-centre the view |
| `Space` / Pause button | Pause or resume the ride and audio. Look, re-centre and Lab sliders still work while paused. |
| `M` / Routes | Open the 53-route Cebu map. Pick any route, or click the active line to jump along it. |
| `L` / Lab | Open or close the Atmosphere Lab |
| `Esc` | Hide or show the HUD |
| `1` `2` `3` | Golden Hour, Rainy Dusk, Night |
| `P` / Perf | Performance counters (FPS, draw calls, GPU memory, streaming) |
| Drop audio files on the window | Play your own music, looping as a playlist |

The HUD also has **Analog** (grain, vignette and date stamp), **Screenshot** (copies a PNG to the
clipboard) and, in the Lab, **Share** (copies a link with your current settings).

<p align="right">(<a href="#readme-top">back to top</a>)</p>

### Routes

Pass `?route=MI-04A` (or `?route=42E`, `?route=01B`, and so on) in the URL to board any of the 53
Cebu routes directly.

- `public/data/cebu-routes.json` holds all 53 routes from
  [lugar-lang](https://github.com/CashewDevs/lugar-lang) (MIT), with coastal sea-view tags.
- `public/data/cebu-coast.json` holds the Metro Cebu, Mactan and Olango coastline polygons from
  OpenStreetMap, used for land-vs-sea clipping, seawalls and the route map.
- `public/data/cebu-starter-01kx.json` holds pre-baked OSRM and OSM building corridors for `01Kx`
  and `MI-04A` (Lapu-Lapu – Mactan Bridge), so boot is instant even offline.

When you switch to another route online, `CorridorFetcher` refines the road path via OSRM and
streams nearby OSM building footprints via Overpass in the background. Results are cached in
`IndexedDB`. When it is offline or rate-limited, the app falls back to procedural coastal and urban
impressions.

Map data © OpenStreetMap contributors, available under the
[ODbL](https://www.openstreetmap.org/copyright).

<p align="right">(<a href="#readme-top">back to top</a>)</p>

### Atmosphere Lab

The Lab's **Traffic Density** (`0.00–2.00`, default `1.00`) and **Passenger Flow** (`0.00–2.00`,
default `1.00`) sliders control passing vehicles and cabin turnover, from a quiet late-night ride
to rush hour. **Astigmatism** (default `1.85`), **Film Grain** (`0.43`), **Cruise Speed** (`46 km/h`)
and **Suspension Sway** (`1.90`) stay put when you switch moods. The default mood is **Night**.

The URL can set the starting state with `mood`, `traffic`, `crowd`, `painterly`, `fps`, `cabinFps`
and `exteriorFps`, or use **Share** to copy a link with your current settings.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

### Painterly look

Painterly rendering is on by default (strength `1.00`, **Brush** `0.00`, **Impasto** `0.26`). Pass
`?painterly=0` (or `?painterly=off`) to turn it off, or `?painterly=1` for full paint. The Monet
pipeline runs in two CSS-resolution passes over a 3D normal, depth and semantic-class G-buffer. The
**water** class gets horizontal wave and reflection brushstrokes over the Fresnel ocean.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

### Sound

Sound starts on your first click or key press. **Music** mutes only your music. **Ambience** covers
the cabin sound: road noise, passenger chatter and the occasional double horn toot near a stop.
**Master Volume** and **Ambience Volume** are in the Lab.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

### Commuters

Riders come in ten builds: slim, average, stocky, heavy, student, kid, lola, lolo, businessman and
dress. They carry props such as sling bags, a BPO lanyard, phones, totes, umbrellas, bayong, canes,
briefcases and backpacks, and wear one of five footwear styles. Neighbors chat, and the konduktor
works the aisle to collect fares. Chatter gets louder as the cabin fills. Add `?seed=123` to the URL
to replay the same crowd.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

### Frame rate

The ride draws at **24 fps** by default, for a film-like cadence. Only drawing is capped. The
simulation runs on a fixed 120 Hz step, so the jeep, springs, waves, riders and stops keep the same
pace at any rate. Choose 24, 30 or 60 fps under **Cadence** in the Lab, or set **Cabin FPS** and
**Exterior FPS** separately. The URL accepts `?fps=24`, `?fps=30`, `?fps=60` or `?fps=uncapped`.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

### Performance

Press `P` for live counters, including the frame rate and the cap in force. Streets stream in three
distance tiers: near shadow casters under 65 m, mid blocks to 140 m, and far skyline haze to 215 m.
They are split into spatial wedges around the jeep, so everything behind you is culled.

```sh
npm run perf:soak  # 60+ simulated minutes, route-switch and teardown leak check, DPR 1 & 2 fps, 24 fps default
```

The soak runs headless Chrome on a 01Kx loop, switches routes 01Kx → MI-04A → 01Kx, and checks for
GPU memory leaks at teardown. Pass `--minutes N` to change its length, or `--report out.md` to write
a report.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Project Layout

```
src/
  main.ts, App.ts        entry point and wiring
  engine/                Engine (fixed timestep), Spring, JeepPhysics (ride state machine)
  route/                 CebuRouteEngine (53-route loop & coastline), CorridorFetcher (cached OSRM/Overpass)
  scene/                 JeepInterior + interior/ (grab handles, cabin fixtures, parts),
                         Figure + Passengers, CabinCrowd (crowd agents), Conductor (konduktor),
                         AssetLibrary, CityStreamer + city/ (roads, bridges, instancing),
                         TrafficFootprint, SeaPlane (Fresnel ocean, landmass & seawall),
                         StreetLife, Atmosphere, PostFX, HalfResPass, SemanticPass, PaintPass,
                         layout.ts (cabin dimensions), materials.ts
  shaders/               sea, sky, painterly (Monet strokes & impasto), halation, scatter,
                         streaks, finish (analog), windows, dust
  camera/SeatedCamera    seated point of view and free-look
  audio/                 SoundEngine (ambience, effects, user tracks), LofiSynth
  ui/                    Hud (controls, Atmosphere Lab), LabStorage (URL & saved settings),
                         RouteMap (53-route picker), PerfHud
scripts/                 bake-cebu, build-assets, perf-soak, test-traffic
assets/                  commuter/prop model sources (src/blender, src/forma) and ASSET_CONTRACT.md
public/assets/           built commuter and prop .glb files (npc/, props/)
public/data/             offline route, coastline and starter corridor data
docs/                    architecture decision records (docs/adr/) and README images (docs/images/)
```

Cabin axes: `+X` is the kerb (door) side and `-Z` is forward. In development the running app is
exposed as `window.__sakay` (`setRoute(code, fraction?)`, `setTraffic(v)`, `setCrowd(v)`, `routes`,
`painterly`, `setPainterly(...)`).

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Roadmap

The five agreed steps are complete: commuter NPCs, cloth and footwear; the Mango Jeep interior; NPC
behaviour and crowd awareness; the 53-route map, Fresnel sea and building impressions; and streaming,
culling, LOD and the performance gate. See [ROADMAP.md](ROADMAP.md) for the details and the linked
issues.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Contributing

Contributions are welcome. The contributor guide is [AGENTS.md](AGENTS.md). It covers the commands,
the architectural guardrails (for example, the frame budget and GPU disposal rules) and the
conventions.

1. Fork the repository and clone your fork.
2. Create a branch from `main`, for example `git checkout -b feat/short-description`.
3. Make your change and run `npx tsc --noEmit` before committing. Run `npm run build` if the change
   touches the app.
4. Commit using [Conventional Commits](https://www.conventionalcommits.org/), such as
   `feat:`, `fix:`, `perf:` or `docs:`.
5. Push your branch and open a pull request against `main`.

Keep changes scoped. A perf change should not also restyle the scene. Keep this README accurate when
controls, layout or route data change.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## License

This repository does not currently specify a license.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Acknowledgments

- [OpenStreetMap](https://www.openstreetmap.org/) and its contributors, for the coastline and
  building data (ODbL)
- [lugar-lang](https://github.com/CashewDevs/lugar-lang), for the Cebu jeepney route catalogue (MIT)
- [OSRM](https://project-osrm.org/), for road routing
- [Overpass API](https://overpass-api.de/), for OSM building queries
- [Forma](https://www.npmjs.com/package/forma-3d) and [Blender](https://www.blender.org/), for the
  commuter and prop model pipeline
- [Three.js](https://threejs.org/), [Vite](https://vitejs.dev/) and [TypeScript](https://www.typescriptlang.org/)
- [playwright-core](https://playwright.dev/), for the browser test and performance scripts

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- Reference-style definitions -->
[stars-shield]: https://img.shields.io/github/stars/gOps132/sakay?style=for-the-badge
[stars-url]: https://github.com/gOps132/sakay/stargazers
[forks-shield]: https://img.shields.io/github/forks/gOps132/sakay?style=for-the-badge
[forks-url]: https://github.com/gOps132/sakay/network/members
[issues-shield]: https://img.shields.io/github/issues/gOps132/sakay?style=for-the-badge
[issues-url]: https://github.com/gOps132/sakay/issues
[contributors-shield]: https://img.shields.io/github/contributors/gOps132/sakay?style=for-the-badge
[contributors-url]: https://github.com/gOps132/sakay/graphs/contributors
[roadmap-url]: ROADMAP.md
[contributing-url]: AGENTS.md
[hero-image]: docs/images/01-archetypes-diverse-cabin.jpg
