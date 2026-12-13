# sakay

A quiet ride on a Cebu modern jeepney (Class 2 PUV), seated across the aisle from the
other commuters, riding the **42E Mango Jeep** loop from Cebu IT Park to Talisay City
College and back (32.8 km, 1:1). Raw Three.js + TypeScript + Vite. The cabin, city, textures
and sound are generated in code. The commuters and what they carry are small faceted models
built offline from source (`assets/`), and the only data file is the baked route.

```sh
npm install
npm run dev        # http://localhost:5173
npm run build      # type-check + production build into dist/
npm run preview    # serve the build
npm run bake:route # rebuild public/data/route42e.json (needs network)
npm run build:assets # rebuild public/assets/**/*.glb (needs Blender 4.5; see assets/ASSET_CONTRACT.md)
```

## Controls

| Input | Action |
| --- | --- |
| Drag | Look around (yaw ±78°, pitch −20° to +30°) |
| Double-click / `R` | Re-centre |
| `Space` / "Lugar!" | Ask the driver to stop |
| `L` / `Esc` | Open / close the Atmosphere Lab |
| `1` `2` `3` | Golden Hour, Rainy Dusk, Night |
| `M` / "Map" | Route mini-map |
| `P` / "Perf" in the Lab | Performance counters (FPS, draw calls, GPU memory, streaming) |
| Drop audio files on the window | Play your own music (loops as a playlist) |

The Lab's **Astigmatism** dial (default `1.85`) streaks bright lights the way an astigmatic
eye sees them; `0` turns it off. Like grain (`0.43`), cruise speed (`46 km/h`) and suspension
sway (`1.90`), it stays put when you switch moods (default **Night**).

**Painterly** is on by default (`0.71`, **Brush** `1.00`, **Impasto** `0.00`). Pass
`?painterly=0` (or `?painterly=off`) to turn it off cleanly, or `?painterly=1` for full paint.
In the Lab, **Brush** moves from fine to bold and **Impasto** adds directional ridge lighting.
All three sliders run from 0 to 1.
The paint runs as a 2-pass CSS-resolution pipeline driven by a 3D normal, depth and semantic-class
G-buffer: overlapping Voronoi-cell SDF brushstrokes reconstruct each surface with depth-sorted
overdraw and a semantic directional flow field (sun-halo sky swirl, architectural gravity and travel
parallax, cabin contours, garment and portrait light-terminator isophotes, and gravity-draped hair),
followed by optional central-difference impasto bump lighting (short-circuited when Impasto is `0`).
Nothing runs and no paint buffers are allocated when Painterly is `0`.
In development, inspect `window.__sakay.painterly` or call
`window.__sakay.setPainterly({ strength: 0.71, brush: 1.0, impasto: 0.0 })`.

Sound starts on your first click or key press. "Music" mutes only the music, so the jeep
ambience can sit under whatever you're playing elsewhere.

Riders come in five builds, including a student in school uniform. Add `?seed=123` to the URL to get the same crowd again (builds, clothes, footwear and what
they carry).

## Frame rate

The ride draws at **24 fps** by default, for a film-like cadence. Only drawing is capped: the
simulation runs on its own fixed 120 Hz step, so the jeep, its springs, the riders and the
stops keep the same pace at any rate. Pick 24, 30 or 60 fps under "Frame rate" in the
Atmosphere Lab, or add `?fps=24`, `?fps=30`, `?fps=60` or `?fps=uncapped` to the URL.

## Performance

Press `P` for live counters, including the frame rate and the cap in force. The streets stream in three distance tiers (full detail and
shadows under 65 m, plain blocks to 140 m, flat skyline to 215 m), split into wedges around
the jeep so whatever is behind you is culled.

```sh
npm run perf:soak    # 60+ simulated minutes, leak check, frame rate at DPR 1 and 2, 24 fps default
```

It needs Google Chrome (or `npx playwright-core install chromium`) and a GPU; it takes a
few minutes. The headroom tests run at `?fps=60` and fail under 58 fps; a separate check
holds the default near 24 fps with the simulation in step with wall time. It also exits
non-zero if memory drifts or errors appear.

On Retina screens, bloom, streaks and light scatter are computed from CSS pixels rather than
device pixels and the scene uses 2× MSAA instead of 4×. Bloom reads a touch wider than a
full-resolution bloom would, matching how it already looks at DPR 1.

## The route

The Lab's **Route 42E** list jumps to any landmark, outbound or return. The sun holds a true
compass bearing, so it swings round the cabin as the jeep turns.

`scripts/bake-42e.mjs` builds the data once; the app makes no API calls at run time.
Downloads are cached in `scripts/.cache` (`--refresh` ignores the cache). The public
Overpass servers are often busy, so a first bake can take a long while.

Where the game departs from the map:

- The source path bypasses OSM's Tabunok Flyover by 120–250 m, so an overpass is placed
  across the path at the Tabunok stop.
- Buildings between the departing jeep and the low sun at IT Park are capped in height, to
  keep the opening view sunlit.
- Buildings are simplified to boxes, narrowed or dropped where they would overlap the road.
  Unmapped frontage is filled in procedurally.

Map data © OpenStreetMap contributors, available under the
[ODbL](https://www.openstreetmap.org/copyright). Route path from
[lugar-lang](https://github.com/CashewDevs/lugar-lang) (MIT), road detail via OSRM.

## Layout

```
src/
  main.ts, App.ts        entry point and wiring
  engine/                Engine (fixed timestep), Spring, JeepPhysics (ride state machine)
  route/Route42E         the baked loop: poses, curvature, landmarks
  scene/                 JeepInterior + interior/ (grab handles, cabin fixtures), AssetLibrary, Figure + Passengers, CityStreamer + city/,
                         StreetLife (traffic, pedestrians), Atmosphere, PostFX, HalfResPass, SemanticPass, PaintPass
  shaders/               halation, scatter, streaks, analog finish, window film, sky, dust,
                         painterly Monet strokes & impasto
  camera/SeatedCamera    seated point of view
  audio/                 SoundEngine (ambience, effects, user tracks), LofiSynth
  ui/                    Hud (controls, Atmosphere Lab), MiniMap, PerfHud
scripts/                 bake-42e (route data), build-assets (models), perf-soak (perf and leak gate)
assets/                  model sources and the rig/prop contract; built into public/assets/
```

Cabin axes: `+X` is the kerb (door) side, `-Z` is forward. The cabin stays still in world
space; the street turns and bounces around it, and the riders, straps and camera react to
`JeepPhysics`.

In development the running app is available as `window.__sakay`.
