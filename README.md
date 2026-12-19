# sakay

A quiet ride on a Cebu modern jeepney (Class 2 PUV), seated across the aisle from the
other commuters. Pick **any of the 53 real Metro Cebu jeepney routes** on an interactive
coastline map. The default is **`01Kx` (SM Seaside – Urgello – Parkmall)**, starting on the
**SRP coastal seafront** facing the Cebu Strait.

The ride has Fresnel sea reflections, hazy distant island horizons, vague impressions of real
map buildings, and passing traffic (cars, taxis, motorbikes, trucks and jeepneys). The cabin is
populated by commuters who board, alight, sit, stand and chat, with a konduktor collecting fares.

Raw Three.js + TypeScript + Vite. The cabin, city, sea, textures and sound are generated in
code. The 25 commuter, footwear and prop models are built offline from source (`assets/`) into
`public/assets/`. The offline route and coastline data live in `public/data/`.

```sh
npm install
npm run dev           # http://localhost:5173
npx tsc --noEmit      # type-check only
npm run build         # type-check + production build into dist/
npm run preview       # serve the build
npm run test:traffic  # browser traffic check (playwright-core, Chrome)
npm run bake:cebu     # rebuild 53 Cebu routes, coastline & starter corridors (needs network)
npm run build:assets  # rebuild and verify public/assets/**/*.glb
```

`build:assets` needs Blender 4.5.1 LTS and the pinned `forma-3d@0.4.6` (run through `npx`). If
Blender is not at `/Applications/Blender.app`, set `BLENDER` to its path. Add `-- --previews` to
also render lineup PNGs to `bakeoff/`. See `assets/ASSET_CONTRACT.md` for the rig and palette
contract.

## Controls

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

Pass `?route=MI-04A` (or `?route=42E`, `?route=01B`, etc.) in the URL to board any of the 53
Cebu routes directly.

The Lab's **Traffic Density** (`0.00–2.00`, default `1.00`) and **Passenger Flow** (`0.00–2.00`,
default `1.00`) sliders control passing vehicles and cabin turnover, from a quiet late-night ride
to rush hour. **Astigmatism** (default `1.85`), **Film Grain** (`0.43`), **Cruise Speed** (`46 km/h`)
and **Suspension Sway** (`1.90`) stay put when you switch moods (default **Night**).

**Painterly** is on by default (strength `1.00`, **Brush** `0.00`, **Impasto** `0.26`). Pass
`?painterly=0` (or `?painterly=off`) to turn it off cleanly, or `?painterly=1` for full paint.
The 2-pass CSS-resolution Monet pipeline uses a 3D normal, depth and semantic-class G-buffer,
including a dedicated **water** class that gets horizontal wave and reflection brushstrokes over
the Fresnel ocean.

Sound starts on your first click or key press. **Music** mutes only your music. **Ambience**
covers the cabin sound: road noise, passenger chatter and the occasional double horn toot near a
stop. **Master Volume** and **Ambience Volume** are in the Lab.

Riders come in ten builds: slim, average, stocky, heavy, student, kid, lola, lolo, businessman and
dress. Neighbors chat, and the konduktor works the aisle to collect fares. Chatter gets louder as
the cabin fills. Add `?seed=123` to the URL to replay the same crowd.

## Frame rate

The ride draws at **24 fps** by default, for a film-like cadence. Only drawing is capped: the
simulation runs on a fixed 120 Hz step, so the jeep, springs, waves, riders and stops keep the same
pace at any rate. Choose 24, 30 or 60 fps under **Cadence** in the Lab, or set **Cabin FPS** and
**Exterior FPS** separately. The URL accepts `?fps=24`, `?fps=30`, `?fps=60` or `?fps=uncapped`.

## Performance

Press `P` for live counters, including the frame rate and the cap in force. Streets stream in
three distance tiers: near shadow casters under 65 m, mid blocks to 140 m, and far skyline haze to
215 m. They are split into spatial wedges around the jeep, so everything behind you is culled.

```sh
npm run perf:soak    # 60+ simulated minutes, route-switch & teardown leak check, DPR 1 & 2 fps, 24 fps default
```

## Routes, Coastline & Sea Views

`scripts/bake-cebu.mjs` builds three compact offline datasets, cached in `scripts/.cache`:

- `public/data/cebu-routes.json`: all 53 Cebu jeepney routes from
  [lugar-lang](https://github.com/CashewDevs/lugar-lang) (MIT), with coastal sea-view tags.
- `public/data/cebu-coast.json`: Metro Cebu, Mactan and Olango coastline landmass polygons from
  OpenStreetMap (`natural=coastline`), for exact land-vs-sea clipping, coastal seawalls and the
  interactive route map.
- `public/data/cebu-starter-01kx.json`: pre-baked OSRM and OSM building corridors for the default
  `01Kx` SRP coastal seafront route and `MI-04A` (Lapu-Lapu – Mactan Bridge), so boot is instant
  even completely offline.

When you switch to any of the other 51 routes online, `CorridorFetcher` refines the road path via
OSRM and streams nearby OSM building footprints via Overpass in the background (cached in
`IndexedDB`). It falls back to procedural coastal and urban impressions whenever it is offline or
rate-limited.

Map data © OpenStreetMap contributors, available under the
[ODbL](https://www.openstreetmap.org/copyright). Route catalog from
[lugar-lang](https://github.com/CashewDevs/lugar-lang) (MIT), road detail via OSRM.

## Layout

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
assets/                  commuter/prop model sources (src/blender, src/forma) and ASSET_CONTRACT.md;
                         built into public/assets/
docs/                    architecture decision records (docs/adr/)
```

Cabin axes: `+X` is the kerb (door) side, `-Z` is forward. In development the running app is
exposed as `window.__sakay` (`setRoute(code, fraction?)`, `setTraffic(v)`, `setCrowd(v)`,
`routes`, `painterly`, `setPainterly(...)`).
