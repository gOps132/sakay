# 0001. Build 42E exteriors from offline footprints, Forma landmarks and an instanced Cebu kitbash

- Status: proposed (accepted when the pull request merges)
- Date: 2026-12-14
- Issue: [#4](https://github.com/gOps132/sakay/issues/4), "Building-accurate 42E exteriors"
- Work queue: [`assets/exteriors/queue.json`](../../assets/exteriors/queue.json)

## Context

`CityStreamer` draws the street from OpenStreetMap footprints reduced to oriented boxes
(`scripts/bake-42e.mjs`), dressed with three facade shaders, awnings, shop signs and procedural
trees and poles. `Landmarks.ts` hand-builds a few places from boxes and cylinders. It reads as a
city, but not as Cebu.

Facts measured from the current bake (route revision 202611291318):

- 4,394 building prisms along 32.8 km. Median box 11.0 × 8.7 m, 6.1 m high.
- IT Park has only 24 of them. Its look comes mostly from procedural infill.
- Of 4,599 downloaded OSM ways, 19 have `height` and 47 have `building:levels`. Nearly every
  height in the game is a district-based guess. No way has `roof:shape`.
- Within 65 m of the jeep there are 11 OSM buildings at the median, 44 at the 90th percentile and
  82 at most, before infill.

Issue #4 asks for a choice between two options:

- **A.** Google Maps Photorealistic 3D Tiles, harmonized with the golden-hour, fog and halation
  shaders.
- **B.** Upgraded OSM / Overture footprints and landmarks, informed by street-level reference.
  This ADR refines B: the facade detail comes from authored low-poly geometry, not from a
  photographic facade atlas.

## Comparison

| | A. Photorealistic 3D Tiles | B. Offline footprints, hero landmarks, kitbash |
|---|---|---|
| Visual fidelity | Real massing and facades where Google has coverage (not checked for Cebu) | Approximate massing; recognisable landmarks and building types |
| Aesthetic fit | Poor: photogrammetry has baked sunlight and melted street-level detail | Good: crisp faceted silhouettes under one warm palette |
| Load | Streams tiles while riding | Files from the app's own origin, loaded once |
| GPU memory | Mesh and texture per tile, churned for the whole ride | Fixed set of shared geometries; only instance buffers change |
| Licensing | Google Maps Platform terms: restricted caching, required attribution, billed, API key | ODbL map data with attribution; our own authored models |
| Offline | No | Yes |

### 1. Visual fidelity and Firewatch aesthetic

A would be more literally accurate from above. The camera here is a seated rider looking out of a
jeepney window a few metres from the frontage, where aerial photogrammetry is weakest: smeared
walls, lumpy trees and parked cars fused to the ground. Its photographed lighting fixes one time
of day into the texture, which conflicts with the moods, the sun-occlusion model and the lit
windows at night. Fog and halation would tint it but not remove the clash with the faceted
commuters in the cabin.

B gives up survey accuracy. It keeps what a rider recognises: the landmark in the right place,
the right building types per district, corrugated *yero* roofs, *sari-sari* fronts and utility
poles, all flat-shaded in the game's palette.

### 2. Load cost and runtime performance

A needs tile selection and streaming code (and in practice a new dependency such as
`3d-tiles-renderer`), with draw calls and triangle counts set by Google's tile tree instead of by
us. It also has its own visibility logic that would replace `CityStreamer`'s corridor window.

B fits the existing design. `CityStreamer` already rebuilds every 20 m, draws buildings within
215 m and splits them into three LOD tiers. Kitbash modules replace the box in the near tier
only (under 65 m); mid and far keep today's boxes. Cost to check, not assume: 100 near buildings
at 1,200 triangles is 120k triangles, doubled for those that also cast shadows.

Both must hold 60 fps of headroom; drawing stays capped at the 24 fps default.

### 3. GPU memory and leak discipline

A allocates and frees geometry and textures continuously, so the `renderer.info.memory` flatness
gate would depend on a third-party cache.

B uploads each archetype once. Each gets an `InstancedMesh` per pool: one draw call per
archetype per pool. The current `BucketedPool` splits a pool into six wedges for frustum culling,
so an archetype costs up to six draw calls (shadow passes extra). District grouping keeps four
building archetypes live at a time, eight at a district boundary. Every pool, geometry, material
and palette texture is disposed with the streamer.

### 4. Licensing

**A.** The [Map Tiles API policies](https://developers.google.com/maps/documentation/tile/policies)
restrict pre-fetching, caching, storage and offline use, require Google and data-provider
attribution on screen, and forbid extracting or tracing geometry from the tiles. Use is billed
per request and needs an API key in a client-side app.

**B.**

| Source | Licence | Use and obligation |
|---|---|---|
| OpenStreetMap | [ODbL](https://www.openstreetmap.org/copyright) | Footprints and tags. Keep the attribution; the baked data is share-alike |
| Overture, buildings theme | ODbL, **not** CDLA-Permissive, because it includes OSM ([guide](https://docs.overturemaps.org/guides/buildings)) | Optional height and footprint fill. Add the Overture credit |
| Overture, places theme | CDLA-Permissive 2.0 (some sources differ; check per release) | Optional hints for archetype choice |
| Our `.forma` sources and built `.glb` files | Authored for this repo | No third-party geometry or textures |
| `forma-3d` tool | GPL-3.0-or-later | Build-time only; the package is never shipped with the app |
| Mapillary photos | CC BY-SA 4.0 | Eyeball reference only. No pixels or traced geometry in assets |

Google Street View and 3D Tiles are not used, including as modelling reference. The repository
has no `LICENSE` file yet, so the terms for our own assets still need to be stated.

### 5. Offline suitability

`AGENTS.md` forbids network calls at run time. A breaks that rule on every ride, and its terms
rule out baking the tiles into the app to get around it. B satisfies it: downloads happen in
`scripts/bake-42e.mjs`, models are built offline, and the app loads both from its own origin.

## Decision

Choose **B**, as three tiers. A hybrid with A is rejected: any tile streaming brings back its
offline, licensing and style problems.

1. **Hero landmarks in Forma.** One model each for the places a rider navigates by: Capitol, JY
   Square, Talisay City College, IT Park, UP Cebu and the Tabunok flyover. 3,500–4,500
   triangles each.
2. **16 instanced Cebu kitbash modules in Forma.** 12 buildings (four per district group) and 4
   street and foliage pieces, sized from the corridor statistics. At most 1,200 triangles for a
   building and 900 for foliage or furniture. Every module is one mesh, one primitive, one
   material and the same 5×1 UV palette: `wall`, `trim`, `roof`, `glass`, `signage`.
3. **Offline tag enrichment in `bake-42e.mjs`.** Use `building`, `building:levels`, `height`,
   `name`, `amenity` and `shop` (plus Overture heights if worthwhile) to pick an archetype and
   height per footprint, with a deterministic district default where tags are absent, which is
   most of the time. The result is baked into `route42e.json`.

Accuracy therefore means accurate placement, footprint and type, not a survey of each facade.

## Micro-batch cycle contract

Assets are authored in small model runs so that each cycle has a bounded token cost and a
reviewable result.

1. A cycle bot checks its usage budget (Armada). If there is no headroom, it does nothing.
2. It reads `assets/exteriors/queue.json` and takes the first `pending` batch in file order, only
   once every entry in `prerequisites` is `done`. It marks the batch `in_progress`.
3. **One `gpt-6.3-astra` run per batch, 3–4 `.forma` assets**, written to
   `assets/src/forma/exteriors/<tier>/`. The run gets that batch, the conventions and palette from the
   manifest and one existing `.forma` file as a syntax example, not the whole repository.
4. Blender consolidates each scene into **one mesh, one primitive, one material**
   (`mat_exterior`), writes the 5×1 palette UVs and `COLOR_0` shading, and exports
   `public/assets/exteriors/<tier>/<id>.glb` (`<tier>` is `landmarks`, `kitbash` or `street`).
5. `assets/src/blender/verify.py` is the gate: triangle budget, single mesh and material, palette
   UVs, bounds against the manifest `w` / `d` / `h`, origin and facing. A failed asset is not
   committed.
6. On success the batch becomes `done`; on failure it returns to `pending` with a note, and after
   two failures becomes `blocked` for a human. One batch per cycle, one pull request per batch.

Runtime integration is separate work from asset batches and is measured on its own (Perf HUD
before and after, then `npm run perf:soak`).

## Consequences and work needed before batch 1

- `AGENTS.md` approves `.glb` files only for commuters and props, and says not to add other
  binary assets without approval. Merging this ADR should come with that approval and a matching
  edit to `AGENTS.md` and `assets/ASSET_CONTRACT.md`.
- `verify.py` asserts that the `.glb` files under `public/assets` are exactly the commuters and
  props, so the first exterior file would fail `npm run build:assets`. It must learn the exterior
  set first.
- `build-assets.mjs` only reads the top level of `assets/src/forma`. It needs an exterior step
  with its own consolidation script.
- Per-instance colour multiplies every palette slot. Independent wall, roof and glass colours,
  and lit windows from the `glass` slot, need a small shader in the runtime work.
- Signs carry no model text. The runtime keeps drawing names on canvas textures over the
  `signage` slot. No brand logos.
- Modules are scaled to each footprint. Large stretches look wrong, so the runtime should clamp
  scale (start at 0.75–1.35) and repeat bays beyond that.
- Landmark looks in the queue come from `Landmarks.ts` and general knowledge. Check them against
  permitted reference before modelling, especially UP Cebu and Talisay City College.
