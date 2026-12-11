# Roadmap

Agreed next steps for sakay. Each part has a tracking issue on
[gOps132/sakay](https://github.com/gOps132/sakay/issues); the issue holds the detail and acceptance criteria.

- [ ] **1. Filipino / Cebuano commuter NPCs and cloth simulation** — [#1](https://github.com/gOps132/sakay/issues/1)
  - [ ] Real-time cloth simulation via [NeDO](https://zhoujingyu.com/nedo/). Evaluate the `nedo-web-sim` WebGPU WGSL neural cloth kernel for loose tees, shirts, skirts, jackets and bag straps, with a lightweight CPU/vertex fallback when WebGPU is unavailable.
  - [ ] Randomized Cebuano footwear: *tsinelas* / flip-flops, slides/sandals, clogs, sneakers, office/school black shoes.
  - [ ] Realistic body diversity: varied heights, shoulder widths, slim/average/stocky/heavier builds, posture/slouch, knee-spread.
  - [ ] Local outfits and accessories: oversized tees, IT Park BPO lanyards/IDs, school uniforms, shorts, jeans, umbrellas, eco-bags, sling/chest bags, totes, sunglasses.

- [ ] **2. Accurate Mango Jeep (Class 2 PUV) interior geometry** — [#2](https://github.com/gOps132/sakay/issues/2)
  - [ ] Authentic swaying grab handles: overhead tubular rail clamps, flexible strap webbing, rigid clear acrylic ad-insert housing with a rounded bottom grip bar, two-stage pendulum physics, neighbour damping.
  - [ ] Exact cabin shell and fixtures: curved ceiling cove, twin overhead AC louver vents with round directional nozzles, perforated dot-matrix window film and emergency window latches, pillar-mounted red glass-breaker hammer, bench bolsters, under-seat wheel wells, ribbed anti-slip aisle flooring, stainless stanchions, overhead `42E · IT PARK – TALISAY` signboard, tap-card reader and fare box by the driver.

- [ ] **3. Richer NPC behaviours and cramped-jeep spatial awareness** — [#3](https://github.com/gOps132/sakay/issues/3)
  - [ ] Commuter micro-behaviours: scrolling and texting on phones (thumb motion, downward gaze, screen glow), looking left and right out of the windows at landmarks and stops, glancing across the aisle, nodding off against the window pillar, bracing on hard braking, checking watch or phone before standing up.
  - [ ] Crowded rush-hour awareness ("sikit-sikit" / *iswag gamay*): peak boarding waves at IT Park, JY Square, Capitol and Tabunok.
  - [ ] Seat-scooting and a build-aware personal-space solver that prevents shoulder and knee clipping.
  - [ ] Tight-aisle yielding: standing riders pivot sideways and tuck bags to let boarding and alighting passengers squeeze past, with queued doorway flow.

- [ ] **4. Building-accurate 42E exteriors (later phase)** — [#4](https://github.com/gOps132/sakay/issues/4)
  - [ ] Real building geometry and facade accuracy along the 42E corridor. Evaluate Google Maps Photorealistic 3D Tiles harmonized with the golden-hour, fog and halation shaders, against an offline Street-View / Mapillary-informed facade atlas plus upgraded OSM / Overture 3D building footprints and landmarks.

- [ ] **5. Streaming, frustum culling and memory optimization (cross-cutting gate)** — [#5](https://github.com/gOps132/sakay/issues/5)
  - [ ] Strict corridor streaming window and explicit GPU disposal, so `renderer.info.memory` stays flat over a 60+ minute soak.
  - [ ] Proper spatial-bucket bounding spheres and Three.js frustum culling for instanced meshes, plus seated blind-spot culling behind the player's bench.
  - [ ] Distance LOD tiers: near full-detail shadow casters, mid simplified non-shadow blocks, far haze skyline.
  - [ ] Toggleable Perf HUD (`P` key): FPS, frame time, draw calls, triangles, GPU geometry and texture counts.
  - [ ] 60 fps and zero-leak verification gate.
