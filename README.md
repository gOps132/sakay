# sakay

A quiet ride on a Cebu modern jeepney (Class 2 PUV), seated across the aisle from the
other commuters. Pick **any of the 53 real Metro Cebu jeepney routes** on an interactive
coastline map — starting by default on **`01Kx` (SM Seaside – Urgello – Parkmall)** right
along the **SRP coastal seafront** facing the Cebu Strait — with Fresnel sea reflections,
hazy distant island horizons, vague atmospheric impressions of real map buildings, and
adjustable traffic and passenger flow.

Raw Three.js + TypeScript + Vite. The cabin, city, sea, textures and sound are generated in
code. The 25 commuter, footwear and prop models are built offline from source
(`assets/`), and the offline starter route/coast data live in `public/data/`.

```sh
npm install
npm run dev          # http://localhost:5173
npm run build        # type-check + production build into dist/
npm run preview      # serve the build
npm run bake:cebu    # rebuild 53 Cebu routes, coastline & starter corridors (needs network)
npm run build:assets # rebuild public/assets/**/*.glb (needs Blender 4.5; see assets/ASSET_CONTRACT.md)
```

## Controls

| Input | Action |
| --- | --- |
| Drag | Look around (yaw ±78°, pitch −20° to +30°) |
| Double-click / `R` | Re-centre |
| `Space` / Pause | Pause or resume the ride and audio. Look around, recenter, and adjust Lab settings while paused. |
| `M` / top-left Route pill | Interactive 53-route Cebu Map (pick any route or click the active line to jump) |
| `L` / `Esc` | Open / close the Atmosphere Lab (moods, Traffic Density, Passenger Flow, paint) |
| `1` `2` `3` | Golden Hour, Rainy Dusk, Night |
| `P` / "Perf" in the Lab | Performance counters (FPS, draw calls, GPU memory, streaming) |
| Drop audio files on the window | Play your own music (loops as a playlist) |

Pass `?route=MI-04A` (or `?route=42E`, `?route=01B`, etc.) in the URL to board any of the 53
Cebu routes directly.

The Lab's **Traffic Density** (`0.00–2.00`, default `1.00`) and **Passenger Flow** (`0.00–2.00`,
default `1.00`) sliders let you dial passing vehicles and cabin turnover from a quiet late-night
ride to rush hour. **Astigmatism** (default `1.85`), grain (`0.43`), cruise speed (`46 km/h`)
and suspension sway (`1.90`) stay put when you switch moods (default **Night**).

**Painterly** is on by default (`0.71`, **Brush** `1.00`, **Impasto** `0.00`). Pass
`?painterly=0` (or `?painterly=off`) to turn it off cleanly, or `?painterly=1` for full paint.
The 2-pass CSS-resolution Monet pipeline uses a 3D normal, depth and semantic-class G-buffer
including a dedicated **water** class (`0.10`) for horizontal curved wave and reflection
brushstrokes over the Fresnel ocean.

Sound starts on your first click or key press. "Music" mutes only the music, so the jeep
ambience can sit under whatever you're playing elsewhere.

Riders come in ten builds, including kids, grandparents, students and office workers.
Neighbors chat and help pass fares. Cabin chatter follows occupancy; boarding chimes and
occasional double horn toots share the Ambience control. Add `?seed=123` to the URL
to replay the same crowd.

## Frame rate

The ride draws at **24 fps** by default, for a film-like cadence. Only drawing is capped: the
simulation runs on its own fixed 120 Hz step, so the jeep, its springs, waves, riders and
stops keep the same pace at any rate. Pick 24, 30 or 60 fps under "Frame rate" in the
Atmosphere Lab, or add `?fps=24`, `?fps=30`, `?fps=60` or `?fps=uncapped` to the URL.

## Performance

Press `P` for live counters, including the frame rate and the cap in force. Streets stream in
three distance tiers (near shadow casters under 65 m, mid blocks to 140 m, far skyline haze
to 215 m), split into spatial wedges around the jeep so everything behind you is culled.

```sh
npm run perf:soak    # 60+ simulated minutes, route-switch & teardown leak check, DPR 1 & 2 fps, 24 fps default
```

## Routes, Coastline & Sea Views

`scripts/bake-cebu.mjs` builds three compact offline datasets cached in `scripts/.cache`:

- `public/data/cebu-routes.json`: all 53 Cebu jeepney routes from
  [lugar-lang](https://github.com/CashewDevs/lugar-lang) (MIT), with coastal sea-view tags.
- `public/data/cebu-coast.json`: Metro Cebu, Mactan & Olango coastline landmass polygons from
  OpenStreetMap (`natural=coastline`) for exact land-vs-sea clipping, coastal seawalls and the
  interactive route map.
- `public/data/cebu-starter-01kx.json`: pre-baked OSRM + OSM building corridors for the default
  `01Kx` SRP coastal seafront route and `MI-04A` (Lapu-Lapu – Mactan Bridge) so boot is instant
  even completely offline.

When switching to any of the other 51 routes online, `CorridorFetcher` refines the road path
via OSRM and streams nearby OSM building footprints via Overpass in the background (cached in
`IndexedDB`), falling back seamlessly to procedural coastal/urban impressions whenever offline
or rate-limited.

Map data © OpenStreetMap contributors, available under the
[ODbL](https://www.openstreetmap.org/copyright). Route catalog from
[lugar-lang](https://github.com/CashewDevs/lugar-lang) (MIT), road detail via OSRM.

## Layout

```
src/
  main.ts, App.ts        entry point and wiring
  engine/                Engine (fixed timestep), Spring, JeepPhysics (ride state machine)
  route/                 CebuRouteEngine (53-route loop & coastline), CorridorFetcher (cached OSRM/Overpass)
  scene/                 JeepInterior + interior/ (grab handles, dynamic signboard & fixtures),
                         AssetLibrary, Figure + Passengers, CityStreamer + city/,
                         SeaPlane (Fresnel ocean, real landmass & seawall), StreetLife,
                         Atmosphere, PostFX, HalfResPass, SemanticPass, PaintPass
  shaders/               sea, sky, painterly Monet strokes & impasto, halation, scatter,
                         streaks, analog finish, window film, dust
  camera/SeatedCamera    seated point of view
  audio/                 SoundEngine (ambience, effects, user tracks), LofiSynth
  ui/                    Hud (controls, Atmosphere Lab), RouteMap (53-route picker), PerfHud
scripts/                 bake-cebu (53 routes + coast + starter), build-assets (models), perf-soak
assets/                  commuter/prop model sources and contract; built into public/assets/
```

Cabin axes: `+X` is the kerb (door) side, `-Z` is forward. In development the running app is
exposed as `window.__sakay` (`setRoute(code, fraction?)`, `setTraffic(v)`, `setCrowd(v)`,
`routes`, `painterly`, `setPainterly(...)`).
