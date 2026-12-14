# AGENTS.md

## Project overview

**sakay** is a calm, first-person ride on a Cebu modern jeepney (Class 2 PUV). The player sits
inside a Mango Jeep and can pick **any of the 53 real Cebu jeepney routes** on an interactive
Metro Cebu map, defaulting to **`01Kx` (SM Seaside – Urgello – Parkmall)** starting along the
SRP coastal seafront facing the Cebu Strait. The cabin stays still in world space while the
street, vague poetic building impressions, coastline and Fresnel ocean move around it, and the
riders, straps and seated camera react to ride physics.

Stack: raw Three.js (`three` 0.187), TypeScript (strict), Vite. Every shape, texture and sound
is generated in code, except the 16 commuters and their props, which are reproducible
offline-built `.glb` files (`public/assets/{npc,props}/`). Offline data files live in
`public/data/` (`cebu-routes.json`, `cebu-coast.json`, `cebu-starter-01kx.json`).

## Commands

```sh
npm install
npm run dev          # Vite dev server, http://localhost:5173
npx tsc --noEmit     # type-check only (run before every commit)
npm run build        # type-check + production build into dist/
npm run perf:soak    # 60+ min soak, route-switch leak check and frame-rate gate (headless Chrome)
npm run bake:cebu    # rebuild Cebu routes, coastline & starter corridors (needs network)
npm run build:assets # rebuild and verify public/assets/**/*.glb (needs Blender 4.5 + Forma)
```

There is no test runner. Verify behaviour by running `npm run dev` and checking the app
in a browser. In development, the running app is exposed as `window.__sakay`.

## Layout

```
src/
  main.ts, App.ts        entry point and wiring
  engine/                Engine (fixed timestep), Spring, JeepPhysics (ride state machine)
  route/                 CebuRouteEngine (53-route loop & coastline), CorridorFetcher (cached OSRM/Overpass)
  scene/                 JeepInterior, AssetLibrary, Figure + Passengers, CityStreamer + city/,
                         SeaPlane (Fresnel ocean, real landmass & seawall), StreetLife,
                         Atmosphere, PostFX, HalfResPass, SemanticPass, PaintPass
  shaders/               sea (Fresnel gradient waves), sky (multi-stop horizon & distant ridges),
                         painterly (Monet strokes incl. horizontal water strokes), halation,
                         scatter, streaks, finish, windows, dust
  camera/SeatedCamera    seated point of view
  audio/                 SoundEngine, LofiSynth
  ui/                    Hud, RouteMap (53-route interactive Cebu picker), PerfHud
scripts/bake-cebu.mjs    offline 53-route catalog, coastline & starter corridor bake
scripts/perf-soak.mjs    perf and leak gate (`npm run perf:soak`)
scripts/build-assets.mjs commuter and prop asset build (`npm run build:assets`)
assets/                  commuter/prop sources (`src/blender`, `src/forma`) and ASSET_CONTRACT.md
public/assets/           built `.glb` files (npc/, props/); committed, never edited by hand
public/data/             cebu-routes.json, cebu-coast.json, cebu-starter-01kx.json
```

Cabin axes: `+X` is the kerb (door) side, `-Z` is forward.

## Architectural guardrails

- **Stack**: raw Three.js with TypeScript and Vite. Do not add a framework, a scene-graph
  wrapper, or a physics engine. Add a dependency only with a clear reason.
- **Offline-first data with optional cached streaming**: the app boots 100% instantly offline
  from `public/data/{cebu-routes,cebu-coast,cebu-starter-01kx}.json`. When switching to
  non-starter routes online, `CorridorFetcher` politely refines roads via OSRM and fetches
  rolling OSM building tiles via Overpass, caching results in `IndexedDB` + memory, and falls
  back seamlessly to procedural coastal/urban impressions whenever offline or rate-limited.
- **Procedural assets & commuter library**: geometry, textures and audio are generated in code.
  The approved binary assets are the 16 commuter and prop `.glb` files built reproducibly
  offline by the Blender (`bpy`) + Forma (`forma-3d`) pipeline (`assets/src/` -> `public/assets/`,
  `npm run build:assets`). Follow `assets/ASSET_CONTRACT.md`.
  - **Mesh budget**: one glTF mesh and one primitive per file, so a commuter body is one draw
    call; at most 3k triangles per commuter and about 1.6k per prop. The only texture is each
    commuter's embedded 5×1 palette preview, which the runtime replaces.
  - **GPU disposal**: `AssetLibrary` frees the shared geometry, the prop material and every
    rider slot's palette material and its `DataTexture` (disposing a material does not free its
    map). `Figure` slots are pooled and free only their skeletons; recolour a slot by
    rewriting its palette, never by making a new texture.
  - **No bespoke exterior landmark GLBs**: buildings are lightweight instanced impressions
    with soft Fresnel/rim tinting and warm window glow — never heavy bespoke landmark models.
- **Streaming discipline**: the city loads and unloads through a strict corridor window
  around the jeep (`CityStreamer`). Nothing outside the window stays in the scene graph.
- **Frustum culling**: instanced meshes need correct bounding spheres per spatial bucket so
  Three.js frustum culling works. Seated blind-spot culling behind the player's bench is
  also expected.
- **GPU disposal**: when geometry, materials, textures or render targets leave the scene,
  dispose them explicitly. `renderer.info.memory` must stay flat over a 60+ minute soak and
  across live route switches (`01Kx` → `MI-04A` → `01Kx`). A change that leaks GPU resources
  is a bug, even if the frame looks right.
- **Frame budget**: target 60 fps of headroom, although drawing is capped at 24 fps by default
  (`Engine.targetFps`, `?fps=`). Keep per-frame allocations out of the hot path, and reuse
  vectors, matrices and typed arrays. Measure before and after any perf change.
- **Fixed timestep**: simulation runs on the `Engine` fixed step. Do not drive physics from
  raw frame delta.
- **Strict TypeScript**: `tsconfig.json` enables `strict`, `noUnusedLocals`,
  `noUnusedParameters` and `noImplicitOverride`. Keep the build clean.

## Conventions

- Commits use Conventional Commits (`feat:`, `fix:`, `perf:`, `chore:`, ...).
- Keep changes scoped. A perf change should not also restyle the scene.
- Keep `README.md` accurate when controls, layout or the route data change.

## Agent skills

### Issue tracker

GitHub Issues on `gOps132/sakay` via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role triage label vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`CONTEXT.md` + `docs/adr/` at repo root). See `docs/agents/domain.md`.
