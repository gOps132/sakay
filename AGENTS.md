# AGENTS.md

## Project overview

**sakay** is a calm, first-person ride on a Cebu modern jeepney (Class 2 PUV). The player sits
inside a Mango Jeep on the **42E** loop, from Cebu IT Park to Talisay City College and back
(32.8 km, 1:1). The cabin stays still in world space while the street moves around it, and
the riders, straps and seated camera react to ride physics.

Stack: raw Three.js (`three` 0.187), TypeScript (strict), Vite. Every shape, texture and sound
is generated in code, except the commuters, their props and the 42E exterior library, which are
reproducible offline-built `.glb` files (`public/assets/`). The only data file is the offline-baked route
(`public/data/route42e.json`).

## Commands

```sh
npm install
npm run dev          # Vite dev server, http://localhost:5173
npx tsc --noEmit     # type-check only (run before every commit)
npm run build        # type-check + production build into dist/
npm run perf:soak    # 60+ min soak, GPU leak check and frame-rate gate (headless Chrome)
npm run bake:route   # rebuild the route data (needs network; Overpass/OSRM)
npm run build:assets # rebuild and verify public/assets/**/*.glb (needs Blender 4.5 + Forma)
```

There is no test runner. Verify behaviour by running `npm run dev` and checking the app
in a browser. In development, the running app is exposed as `window.__sakay`.

## Layout

```
src/
  main.ts, App.ts        entry point and wiring
  engine/                Engine (fixed timestep), Spring, JeepPhysics (ride state machine)
  route/Route42E         the baked loop: poses, curvature, landmarks
  scene/                 JeepInterior, AssetLibrary, Figure + Passengers, CityStreamer + city/,
                         StreetLife, Atmosphere, PostFX, HalfResPass
  shaders/               halation, scatter, streaks, analog finish, window film, sky, dust
  camera/SeatedCamera    seated point of view
  audio/                 SoundEngine, LofiSynth
  ui/                    Hud, MiniMap, PerfHud
scripts/bake-42e.mjs     offline route bake (writes public/data/route42e.json)
scripts/perf-soak.mjs    perf and leak gate (`npm run perf:soak`)
scripts/build-assets.mjs commuter and prop asset build (`npm run build:assets`)
assets/                  asset sources (`src/blender`, `src/forma`) and ASSET_CONTRACT.md
public/assets/           built `.glb` files (npc/, props/, exteriors/); committed, never edited by hand
```

Cabin axes: `+X` is the kerb (door) side, `-Z` is forward.

## Architectural guardrails

- **Stack**: raw Three.js with TypeScript and Vite. Do not add a framework, a scene-graph
  wrapper, or a physics engine. Add a dependency only with a clear reason.
- **Offline data only**: the app makes no network calls at run time. Route and map data come
  from `scripts/bake-42e.mjs`, which caches downloads in `scripts/.cache`. Do not fetch
  OSM, Overpass, OSRM or any other service from the client.
- **Procedural assets**: geometry, textures and audio are generated in code. The approved
  exceptions are the commuter and exterior libraries: `.glb` files built reproducibly and offline
  by the Blender (`bpy`) + Forma (`forma-3d`) pipeline (`assets/src/` -> `public/assets/`,
  `npm run build:assets`). Change the source and rebuild; follow `assets/ASSET_CONTRACT.md`.
  - **Mesh budget**: one glTF mesh and one primitive per file, so a commuter body is one draw
    call; at most 3k triangles per commuter and about 1.6k per prop. The only texture is each
    commuter's embedded 5×1 palette preview, which the runtime replaces.
  - **No runtime network**: `AssetLibrary` loads the files once from the app's own origin.
  - **GPU disposal**: `AssetLibrary` frees the shared geometry, the prop material and every
    rider slot's palette material and its `DataTexture` (disposing a material does not free its
    map). `Figure` slots are pooled and free only their skeletons; recolour a slot by
    rewriting its palette, never by making a new texture.
  - **Exterior library** (owner-approved, `docs/adr/0001-42e-exteriors-pipeline.md`):
    `assets/src/forma/exteriors/<tier>/<id>.forma` ->
    `public/assets/exteriors/{landmarks,kitbash,street}/<id>.glb`. One mesh, one primitive and
    one material (`mat_exterior`) per file, within the triangle budget and bounds in
    `assets/exteriors/queue.json`; its only texture is the embedded 5×1 palette. Same rules as
    above: built offline, loaded from the app's own origin, never fetched from elsewhere. The
    runtime code that loads one must dispose its geometry, material and palette texture.
  - Do not add other binary models or image assets unless explicitly approved.
- **Streaming discipline**: the city loads and unloads through a strict corridor window
  around the jeep (`CityStreamer`). Nothing outside the window stays in the scene graph.
- **Frustum culling**: instanced meshes need correct bounding spheres per spatial bucket so
  Three.js frustum culling works. Seated blind-spot culling behind the player's bench is
  also expected.
- **GPU disposal**: when geometry, materials, textures or render targets leave the scene,
  dispose them explicitly. `renderer.info.memory` must stay flat over a 60+ minute soak.
  A change that leaks GPU resources is a bug, even if the frame looks right.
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
