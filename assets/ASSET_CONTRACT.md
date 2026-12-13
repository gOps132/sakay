# 42E commuter library

`npm run build:assets` rebuilds and verifies all 15 binaries. Use Node 22, npm/npx,
Forma 0.4.6 (pinned in the script) and Blender 4.5.1 LTS. Set `BLENDER` to the
executable path if different from `/Applications/Blender.app/Contents/MacOS/Blender`.
The first npx run needs registry access; the GLBs have no external dependencies.
`npm run build:assets -- --previews` also renders the imported binaries to
`bakeoff/stage1_previews/{commuters,props}_lineup.png`. Props use individual
preview scales; the four people share one scale.

## Bind pose

`public/assets/npc/commuter_{slim,average,stocky,heavy}.glb`: metres, +Y up,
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
clips. Linear blend skinning uses up to two nonzero weights per vertex. Five
primitives in order: `mat_skin`, `mat_top`, `mat_bottom`, `mat_hair`, `mat_accent`.
Three.js GLTFLoader may expose **five SkinnedMesh children**. Clone the entire
scene with SkeletonUtils.clone and share geometry. Clone or cache the first four
materials by seed color before setting `.color.set(hex)`. Keep vertex colors on:
`COLOR_0` multiplies the tint for shadow seams. Keep `mat_accent` white for cap,
watch, studs and trims. Hair is baked. All surfaces are matte (roughness .85).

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
multiplied by .90 / 1 / 1.12 / 1.30 in build order, and add .02222 to offset
Y for slim. For a standing sling use spine, `(.060,.096,.239)`, `(0,12,-12)`.
Props are rigid: adjust hand orientation for phone reading and avoid assigning
two objects to the same grip.

## Verified binary metrics

Indexed triangles and POSITION accessor counts summed across primitives,
including normal splits. KB = 1,000 bytes. One mesh means one glTF mesh.

| Stem | Tris | Verts | Meshes | Materials | Bones | KB |
|---|---:|---:|---:|---:|---:|---:|
| commuter_slim | 2236 | 4208 | 1 | 5 | 17 | 243.056 |
| commuter_average | 2268 | 4264 | 1 | 5 | 17 | 246.024 |
| commuter_stocky | 2416 | 4508 | 1 | 5 | 17 | 259.520 |
| commuter_heavy | 2112 | 3968 | 1 | 5 | 17 | 229.808 |
| footwear_tsinelas | 921 | 1825 | 1 | 1 | 0 | 72.420 |
| footwear_slides | 532 | 1068 | 1 | 1 | 0 | 42.828 |
| footwear_clogs | 1084 | 2204 | 1 | 1 | 0 | 87.036 |
| footwear_sneakers | 876 | 2100 | 1 | 1 | 0 | 82.048 |
| footwear_black_shoes | 892 | 2100 | 1 | 1 | 0 | 82.152 |
| prop_sling_bag | 1412 | 2892 | 1 | 1 | 0 | 113.768 |
| prop_bpo_lanyard | 1434 | 2524 | 1 | 1 | 0 | 100.656 |
| prop_phone | 976 | 1632 | 1 | 1 | 0 | 65.788 |
| prop_tote_bag | 932 | 1816 | 1 | 1 | 0 | 72.152 |
| prop_umbrella | 1016 | 1931 | 1 | 1 | 0 | 76.792 |
| prop_sunglasses | 484 | 796 | 1 | 1 | 0 | 32.744 |
