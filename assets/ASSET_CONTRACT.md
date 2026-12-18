# 42E commuter library

`npm run build:assets` rebuilds and verifies all 25 binaries. Use Node 22, npm/npx,
Forma 0.4.6 (pinned in the script) and Blender 4.5.1 LTS. Set `BLENDER` to the
executable path if different from `/Applications/Blender.app/Contents/MacOS/Blender`.
The first npx run needs registry access; the GLBs have no external dependencies.
`npm run build:assets -- --previews` also renders the imported binaries to
`bakeoff/stage1_previews/{commuters,props}_lineup.png`. Props use individual
preview scales; the ten people share one scale.

## Bind pose

`public/assets/npc/commuter_{slim,average,stocky,heavy,student,kid,lola,lolo,businessman,dress}.glb`: metres, +Y up,
+Z facing the aisle, +X anatomical left (`_L`, hands/feet index 0). Origin is
the floor between ankles with footwear attached. Arms hang slightly outward.
Bone heads below are in **model space**; s = +1 for L and -1 for R.

```text
Armature
  pelvis                      (0, .890, 0)
    spine                     (0, .950, 0)
      chest                   (0, 1.150, 0)
        neck                  (0, 1.380, 0)
          head                (0, 1.465, .012)
        upperArm_L/R          (s*(.182+d), 1.317, 0)
          forearm_L/R         (s*(.245+d), 1.045, 0)
            hand_L/R          (s*(.262+d), .806, .048)
    thigh_L/R                 (s*.096, .890, 0)
      shin_L/R                (s*.096, .485, .008)
        foot_L/R              (s*.096, .080, 0)
```

| Build | d (m) | Crown Y (m) | Hair | Outfit |
|---|---:|---:|---|---|
| slim | -.010 | 1.732 | textured | oversized tee and shorts |
| average | 0 | 1.682 | bob | polo and trousers |
| stocky | .024 | 1.694 | cap | box tee and cargo shorts |
| heavy | .034 | 1.682 | bun | loose shirt and pants |
| student | 0 | 1.682 | ponytail | ribbon blouse and tailored shorts |
| kid | -0.006 | 1.253 | fringe | striped tee and shorts |
| lola | 0.014 | 1.522 | silver bun | blouse and woven-trim skirt |
| lolo | 0 | 1.598 | silver | collared polo and slacks |
| businessman | 0 | 1.682 | side part | shirt, tie and slacks |
| dress | -0.008 | 1.682 | bob | belted flared midi |

Multiply nominal rig dimensions, shoulder offsets and shoes by 0.73 for kid,
0.905 for lola and 0.95 for lolo. The runtime derives this from pelvis height.
`prop_backpack` moves from chest to lap; `prop_bayong`, `prop_briefcase` and
`prop_cane` move from hand_L to pelvis when seated. See `Figure.setSeated` for offsets.

Only slim adds `.050 * clamp((y - .950)/.360, 0, 1)` to each listed Y.
Terminal tails: head `(0,1.640,.012)`, hands `(s*(.263+d),.694,.072)`,
feet `(s*.096,.045,.154)`, subject to the same lift. Derive IK lengths from
bind positions. The existing procedural limb constants differ. Local +Y runs
along bones; retain their bind quaternions. Set pelvis Y **absolutely** to .550
when seated. Verification rotates thighs by -79.65° around model X relative to
rest, keeping shins and feet at their bind world orientation. Ankles land near
`(±.096,.080,.392)`. See `assets/src/blender/verify.py` for the pose test.

## Palette and instancing

One glTF mesh per person, named after its file stem, one skin, 17 joints, no
clips. Linear blend skinning uses up to two nonzero weights per vertex.
Each body is one primitive with one `mat_commuter` MeshStandardMaterial
(roughness .85, metallic 0): one draw per color pass, excluding props.
`UVMap` (`TEXCOORD_0`) is constant across each triangle. It samples one pixel
of an embedded 5×1 sRGB RGBA8 PNG with nearest filtering and no mipmaps.

| Slot | Region | UV |
|---:|---|---|
| 0 | skin | (.1, .5) |
| 1 | top | (.3, .5) |
| 2 | bottom | (.5, .5) |
| 3 | hair | (.7, .5) |
| 4 | accent | (.9, .5) |

Clone the whole scene with SkeletonUtils.clone. Share geometry. For each seed,
cache a material with a 20-byte `THREE.DataTexture` as `.map`: four sRGB byte
triples in the order above and white for accent, each followed by alpha 255.
Set `colorSpace = THREE.SRGBColorSpace`, minFilter and magFilter to
`THREE.NearestFilter`, `generateMipmaps = false` and `needsUpdate = true`.
Leave `.color` white and `vertexColors` enabled. Linear `COLOR_0` multiplies
these samples to shade seams and retain fixed cap, ribbon, piping and jewelry
colors. Hair geometry is baked. Dispose palette maps with their owning cache;
disposing the material alone does not free its map.

## Prop sockets

`public/assets/props/<stem>.glb`, one primitive with `mat_prop` and linear
`COLOR_0`. Offsets in metres and XYZ Euler angles in degrees below are **local to
a bind-aligned socket**: make a Group at the bone origin, parent it to the bone,
and set its local quaternion once to inverse(bone bind quaternion in model space).
Equivalently the exact direct bone-local transform is
`R_bind^-1 * T(offset) * R_XYZ * S`, excluding root placement and outfit scale.
This cancels bone roll without cancelling subsequent animation. Scale = 1 unless
specified. These are starting placements for Stage 2 pose fitting.

| Stem | Bone | Offset XYZ | Rotation XYZ | Pivot / usage |
|---|---|---|---|---|
| footwear_tsinelas | foot_R/L | 0,0,0 | 0,0,0 | ankle |
| footwear_slides | foot_R/L | 0,0,0 | 0,0,0 | ankle |
| footwear_clogs | foot_R/L | 0,0,0 | 0,0,0 | ankle |
| footwear_sneakers | foot_R/L | 0,0,0 | 0,0,0 | ankle |
| footwear_black_shoes | foot_R/L | 0,0,0 | 0,0,0 | ankle |
| prop_sling_bag | pelvis | 0,.110,.265 | -7,0,0 | pouch centre, seated lap |
| prop_bpo_lanyard | chest | 0,-.022,.149 | 0,0,0 | badge centre, loop up |
| prop_phone | hand_R | .053,-.045,.036 | 0,0,0 | grip centre, screen faces -Z |
| prop_tote_bag | hand_L | .050,-.336,.020 | 0,90,0 | canvas centre, handles up |
| prop_umbrella | hand_R | .032,-.050,.035 | 0,0,0 | grip centre, tip down |
| prop_sunglasses | head | 0,.080,.106 | 0,0,0 | bridge centre |

All footwear is a single right shoe; set scale.x = -1 on the left copy. The
sole sits .080 below the pivot. For the lanyard, use Z scale and offset Z
multiplied by .90 / 1 / 1.12 / 1.30 / 1.00 in build order, and add .02222 to offset
Y for slim. For a standing sling use spine, `(.060,.096,.239)`, `(0,12,-12)`.
Props are rigid: adjust hand orientation for phone reading and avoid assigning
two objects to the same grip.

## Verified binary metrics

Indexed triangles and POSITION accessor counts summed across primitives,
including normal splits. KB = 1,000 bytes. One mesh means one glTF mesh.

| Stem | Tris | Verts | Meshes | Materials | Bones | KB |
|---|---:|---:|---:|---:|---:|---:|
| commuter_slim | 2236 | 4208 | 1 | 1 | 17 | 272.184 |
| commuter_average | 2268 | 4264 | 1 | 1 | 17 | 275.608 |
| commuter_stocky | 2416 | 4508 | 1 | 1 | 17 | 291.056 |
| commuter_heavy | 2112 | 3968 | 1 | 1 | 17 | 257.012 |
| commuter_student | 2474 | 4644 | 1 | 1 | 17 | 299.644 |
| commuter_kid | 2236 | 4208 | 1 | 1 | 17 | 272.016 |
| commuter_lola | 2468 | 4648 | 1 | 1 | 17 | 300.024 |
| commuter_lolo | 2236 | 4200 | 1 | 1 | 17 | 272.016 |
| commuter_businessman | 2200 | 4136 | 1 | 1 | 17 | 267.532 |
| commuter_dress | 2448 | 4608 | 1 | 1 | 17 | 297.432 |
| prop_backpack | 264 | 456 | 1 | 1 | 0 | 19.176 |
| prop_bayong | 364 | 672 | 1 | 1 | 0 | 27.544 |
| prop_cane | 416 | 710 | 1 | 1 | 0 | 29.224 |
| prop_briefcase | 136 | 240 | 1 | 1 | 0 | 10.628 |
| footwear_tsinelas | 921 | 1825 | 1 | 1 | 0 | 72.420 |
| footwear_slides | 532 | 1068 | 1 | 1 | 0 | 42.828 |
| footwear_clogs | 1084 | 2204 | 1 | 1 | 0 | 87.036 |
| footwear_sneakers | 876 | 2100 | 1 | 1 | 0 | 82.048 |
| footwear_black_shoes | 892 | 2100 | 1 | 1 | 0 | 82.152 |
| prop_sling_bag | 1112 | 2356 | 1 | 1 | 0 | 92.672 |
| prop_bpo_lanyard | 1434 | 2524 | 1 | 1 | 0 | 100.656 |
| prop_phone | 976 | 1632 | 1 | 1 | 0 | 65.788 |
| prop_tote_bag | 932 | 1816 | 1 | 1 | 0 | 72.152 |
| prop_umbrella | 1016 | 1931 | 1 | 1 | 0 | 76.792 |
| prop_sunglasses | 484 | 796 | 1 | 1 | 0 | 32.744 |

## Seams and sway

Flat shading repeats a corner once per face. `verify.py` fails the build if the copies of a
corner carry different skin weights, if an edge is left open, or if one shell (faces joined
at shared corners) mixes top, bottom and hair regions. At run time `AssetLibrary` sways a
shell as one cloth type, by an offset that depends on bind position alone. Never displace a
commuter vertex along its normal, or by a per-face value such as its palette region: the
copies move apart and the faces split.

# 42E exterior library

Design: `docs/adr/0001-42e-exteriors-pipeline.md`. Work list, triangle budgets and
sizes: `assets/exteriors/queue.json`.

## Build

Author `assets/src/forma/exteriors/<tier>/<id>.forma`, where `<id>` and `<tier>`
(`landmarks`, `kitbash` or `street`) come from the asset's batch in `queue.json`.
The build writes `public/assets/exteriors/<tier>/<id>.glb`.

```sh
npm run build:assets -- --batch <batch-id> --previews  # one batch
npm run build:assets -- --only exteriors               # every exterior
npm run build:assets                                   # everything
```

A batch may be built before all its sources exist; the output lists what is
missing. It is complete only when the count reads `3/3 sources` (or `4/4`).
`--previews` renders `bakeoff/stage1_previews/exteriors_<batch-id or all>_lineup.png`,
with each asset scaled to fill its own cell, in the order printed by the build.

## Runtime

`AssetLibrary` loads the hero landmarks (`HERO_LANDMARKS`) once and frees their geometry,
material and palette texture in `releaseGPU`. `Landmarks` places each at its route
feature, origin on the ground and +Z toward the road, and draws the names on the blank
signage panels. `litWindows` adds the night glow to the `glass` slot.

## Authoring

- Forma is Z-up, in metres: `w` along X, `d` along Y, `h` along Z. The
  road-facing front is **-Y** (glTF +Z after export). Ground is z = 0 and the
  footprint is centred on x = y = 0. The build does not move or scale anything.
- Every part needs `mat("<slot>", color=(r, g, b))`, with `color` in sRGB as usual
  in Forma. `<slot>` is `wall`, `trim`, `roof`, `glass` or `signage`. Repeat a slot
  name with another colour for more shades. Faces selected with `faces=` need a
  `mat` for the rest of the part first.
- Every part must pass Forma's strict (watertight) check.

## Output

One mesh, one primitive, one `mat_exterior` material, one untransformed node, no
bones. `UVMap` is constant per triangle at the slot's centre in the table above
(`wall` .1, `trim` .3, `roof` .5, `glass` .7, `signage` .9; v = .5). The embedded
5×1 sRGB texture (nearest, no mipmaps) holds the brightest colour per channel of
each slot; unused slots are white. Linear `COLOR_0` multiplies it, so texture ×
`COLOR_0` is the authored colour and replacing a texel retints that slot.

## Gate

`assets/src/blender/verify.py` fails the build on: a `.glb` without a source (or
the reverse), an id or tier that does not match `queue.json`, more than one mesh,
primitive or material, a skin, an external URI, more than `maxTris` triangles,
non-finite positions, no positive volume, a lowest point more than 0.05 m from
the ground, or `w`, `d`, `h` or the footprint centre off by more than
max(0.1 m, 5 %). It cannot check which way the front faces: look at the preview.
