# Roadmap

Agreed next steps for sakay. Each part has a tracking issue on
[gOps132/sakay](https://github.com/gOps132/sakay/issues); the issue holds the detail and acceptance criteria.

- [x] **1. Filipino / Cebuano commuter NPCs and cloth simulation** — [#1](https://github.com/gOps132/sakay/issues/1)
  - [x] Firewatch-style faceted commuters and props, built reproducibly offline with Blender + Forma to `.glb` (`npm run build:assets`), one draw call per body, with GPU vertex-shader hem/sleeve/hair sway and spring-driven lanyard and bag swing (this replaces the NeDO WebGPU neural cloth idea).
  - [x] Randomized Cebuano footwear: *tsinelas* / flip-flops, slides/sandals, clogs, sneakers, office/school black shoes.
  - [x] Realistic body diversity: varied heights, shoulder widths, slim/average/stocky/heavier/student builds, posture/slouch, knee-spread.
  - [x] Local outfits and accessories: oversized tees, IT Park BPO lanyards/IDs, school uniforms, polo-and-trousers office looks, shorts, umbrellas, eco-bags/totes, sling bags, phones, sunglasses.

- [x] **2. Accurate Mango Jeep (Class 2 PUV) interior geometry** — [#2](https://github.com/gOps132/sakay/issues/2)
  - [x] Authentic swaying grab handles: overhead tubular rail clamps, flexible strap webbing, rigid clear acrylic ad-insert housing with a rounded bottom grip bar, two-stage pendulum physics, neighbour damping.
  - [x] Exact cabin shell and fixtures: curved ceiling cove, twin overhead AC louver vents with round directional nozzles, perforated dot-matrix window film and emergency window latches, pillar-mounted red glass-breaker hammer, bench bolsters, under-seat wheel wells, ribbed anti-slip aisle flooring, stainless stanchions, overhead `42E · IT PARK – TALISAY` signboard, tap-card reader and fare box by the driver.

- [ ] **3. Richer NPC behaviours and cramped-jeep spatial awareness** — [#3](https://github.com/gOps132/sakay/issues/3)
  - [ ] Commuter micro-behaviours: scrolling and texting on phones (thumb motion, downward gaze, screen glow), looking left and right out of the windows at landmarks and stops, glancing across the aisle, nodding off against the window pillar, bracing on hard braking, checking watch or phone before standing up.
  - [ ] Crowded rush-hour awareness ("sikit-sikit" / *iswag gamay*): peak boarding waves at IT Park, JY Square, Capitol and Tabunok.
  - [ ] Seat-scooting and a build-aware personal-space solver that prevents shoulder and knee clipping.
  - [ ] Tight-aisle yielding: standing riders pivot sideways and tuck bags to let boarding and alighting passengers squeeze past, with queued doorway flow.

- [ ] **4. Building-accurate 42E exteriors (later phase)** — [#4](https://github.com/gOps132/sakay/issues/4)
  - [ ] Real building geometry and facade accuracy along the 42E corridor. Evaluate Google Maps Photorealistic 3D Tiles harmonized with the golden-hour, fog and halation shaders, against an offline Street-View / Mapillary-informed facade atlas plus upgraded OSM / Overture 3D building footprints and landmarks.

- [x] **5. Streaming, frustum culling and memory optimization (cross-cutting gate)** — [#5](https://github.com/gOps132/sakay/issues/5)
  - [x] Strict corridor streaming window and explicit GPU disposal, so `renderer.info.memory` stays flat over a 60+ minute soak.
  - [x] Proper spatial-bucket bounding spheres and Three.js frustum culling for instanced meshes, plus seated blind-spot culling behind the player's bench.
  - [x] Distance LOD tiers: near full-detail shadow casters, mid simplified non-shadow blocks, far haze skyline.
  - [x] Toggleable Perf HUD (`P` key): FPS, frame time, draw calls, triangles, GPU geometry and texture counts.
  - [x] 60 fps and zero-leak verification gate.
