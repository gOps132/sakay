# sakay

A quiet ride on a Cebu modern jeepney (Class 2 PUV), seated across the aisle from the
other commuters. Raw Three.js + TypeScript + Vite. Every shape, texture and sound is
generated in code; there are no 3D or audio asset files.

```sh
npm install
npm run dev        # http://localhost:5173
npm run build      # type-check + production build into dist/
npm run preview    # serve the build
```

## Controls

| Input | Action |
| --- | --- |
| Drag | Look around (yaw ±78°, pitch −20° to +30°) |
| Double-click / `R` | Re-centre |
| `Space` / "Lugar!" | Ask the driver to stop |
| `L` / `Esc` | Open / close the Atmosphere Lab |
| `1` `2` `3` | Golden Hour, Rainy Dusk, Night |
| Drop audio files on the window | Play your own music (loops as a playlist) |

The Lab's **Astigmatism** dial streaks bright lights the way an astigmatic eye sees them;
`0` turns it off. Like grain, speed and sway, it stays put when you change mood.

Sound starts on your first click or key press. "Music" mutes only the music, so the jeep
ambience can sit under whatever you're playing elsewhere.

## Layout

```
src/
  main.ts, App.ts        entry point and wiring
  engine/                Engine (fixed timestep), Spring, JeepPhysics (ride state machine)
  scene/                 JeepInterior, Figure + Passengers, CityStreamer,
                         Atmosphere (moods + lighting), PostFX
  shaders/               halation, analog finish, window film + raindrops, sky, dust
  camera/SeatedCamera    seated point of view
  audio/                 SoundEngine (ambience, effects, user tracks), LofiSynth
  ui/Hud                 auto-hiding controls and the Atmosphere Lab
```

Cabin axes: `+X` is the kerb (door) side, `-Z` is forward. The cabin stays still in world
space; the street carries the suspension motion and the riders, straps and camera react to
`JeepPhysics`.

In development the running app is available as `window.__sakay`.
