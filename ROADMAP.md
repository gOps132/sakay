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
  - [x] Exact cabin shell and fixtures: curved ceiling cove, twin overhead AC louver vents with round directional nozzles, perforated dot-matrix window film and emergency window latches, pillar-mounted red glass-breaker hammer, bench bolsters, under-seat wheel wells, ribbed anti-slip aisle flooring, stainless stanchions, dynamic overhead route signboard, tap-card reader and fare box by the driver.

- [x] **3. Richer NPC behaviours and cramped-jeep spatial awareness** — [#3](https://github.com/gOps132/sakay/issues/3)
  - [x] Commuter micro-behaviours: scrolling and texting on phones (thumb motion, downward gaze, screen glow), looking left and right out of the windows at stops and sea views, glancing across the aisle, nodding off against the window pillar, bracing on hard braking, checking watch or phone before standing up.
  - [x] Crowded rush-hour awareness ("sikit-sikit" / *iswag gamay*): peak boarding waves and dynamic occupancy.
  - [x] Seat-scooting and a build-aware personal-space solver that prevents shoulder and knee clipping.
  - [x] Tight-aisle yielding: standing riders pivot sideways and tuck bags to let boarding and alighting passengers squeeze past, with queued doorway flow.

- [x] **4. Dynamic 53-route Cebu map, Fresnel sea views & vague atmospheric building impressions** *(supersedes bespoke 42E landmark exteriors — [#4](https://github.com/gOps132/sakay/issues/4))*
  - [x] Interactive 53-route Metro Cebu picker map (`M` / Route pill) with real Cebu & Mactan coastline silhouette, coastal sea-view filter, instant search, hover previews and click-to-jump along the active loop.
  - [x] Default `01Kx` (SM Seaside – Urgello – Parkmall) seafront start + pre-baked `MI-04A` (Mactan Bridge) offline starter corridors, plus cached background OSRM/Overpass streaming with seamless procedural fallback.
  - [x] Fresnel gradient ocean (`SeaPlane` + `sea.ts`) with coastal seawall embankment, hazy distant island/ridge horizons (`sky.ts`), and dedicated Monet painterly horizontal wave strokes (`water` semantic class).
  - [x] Vague poetic impressions of houses, shops and towers (no heavy bespoke 42E landmark GLBs) plus Lab sliders for **Traffic Density** and **Passenger Flow**.

- [x] **5. Streaming, frustum culling and memory optimization (cross-cutting gate)** — [#5](https://github.com/gOps132/sakay/issues/5)
  - [x] Strict corridor streaming window and explicit GPU disposal, so `renderer.info.memory` stays flat over a 60+ minute soak and live route switches.
  - [x] Proper spatial-bucket bounding spheres and Three.js frustum culling for instanced meshes, plus seated blind-spot culling behind the player's bench.
  - [x] Distance LOD tiers: near full-detail shadow casters, mid simplified non-shadow blocks, far haze skyline.
  - [x] Toggleable Perf HUD (`P` key): FPS, frame time, draw calls, triangles, GPU geometry and texture counts.
  - [x] 60 fps and zero-leak verification gate.
