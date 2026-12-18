import bpy as b, bmesh, math, sys
from math import sin, cos, pi, radians
from mathutils import Vector
from pathlib import Path
import struct
import tempfile
import zlib

shape = sys.argv[-1]
# torso width, depth, arm spread (mm), complexion and default clothing palette
width, depth, spread, tone, shirt, pants, locks = {
    "slim": (0.91, 0.90, -10, "bc704b", "e76a37", "30455b", "241c2a"),
    "average": (1, 1, 0, "d39568", "318980", "293551", "38222a"),
    "stocky": (1.13, 1.12, 24, "975333", "e2a337", "425960", "241c2a"),
    "heavy": (1.18, 1.30, 34, "af6442", "9e4043", "283352", "291b24"),
    "student": (1, 1, 0, "bd805c", "fff3da", "263955", "301e26"),
    "kid": (0.94, 0.94, -6, "c5855a", "ef9d34", "216879", "34242a"),
    "lola": (1.06, 1.08, 14, "be8059", "bd6070", "673f58", "d1c8b8"),
    "lolo": (1, 1, 0, "ad7049", "84a99c", "514239", "aaa69b"),
    "businessman": (1, 1, 0, "b87752", "c4d9e4", "24304a", "271e29"),
    "dress": (0.92, 0.93, -8, "bd805c", "ffb484", "ad463e", "301e26"),
}[shape]
size = {"kid": 0.73, "lola": 0.905, "lolo": 0.95}.get(shape, 1)
skirt = shape in ("lola", "dress")
b.ops.wm.read_factory_settings(use_empty=True)
scene = b.context.scene


def v(x, d, z):
    return Vector((x, -d, z)) * (0.001 * size)


def rgb(h):
    return tuple((int(h[i : i + 2], 16) / 255) ** 2.2 for i in (0, 2, 4)) + (1,)


skin = "bc704b"
hair = "241c2a"
tee = "e76a37"
shade = "bd442e"
gold = "ffb63e"
cream = "ffedbf"
ink = "172536"
blue = "30455b"
sea = "15706c"
teal = "31988a"
regions = {skin: 0, tee: 1, shade: 1, blue: 2, hair: 3, "352433": 3, "402b35": 3}
V = []
F = []
W = []
C = []


def mix(a, b, t):
    return {a: 1 - t, b: t}


def shell(rows, c):
    n = len(rows[0][0])
    start = len(V)

    def face(ids, color):
        F.append(ids)
        C.append(color)

    for j, (row, w) in enumerate(rows):
        k = len(V)
        V.extend(row)
        W.extend([w] * n)
        if j:
            for i in range(n):
                a = k + i
                d = k + (i + 1) % n
                face([a - n, d - n, d, a], c if isinstance(c, str) else c[j - 1])
    face(list(range(start, start + n))[::-1], c if isinstance(c, str) else c[0])
    face(list(range(k, k + n)), c if isinstance(c, str) else c[-1])


def loft(c, w, rows, n=10, p=1, style=None):
    out = []

    def powr(x):
        return math.copysign(abs(x) ** p, x)

    for j, (z, x, d, rx, rd, *weight) in enumerate(rows):
        row = []
        for i in range(n):
            a = i * 2 * pi / n
            point = (x + rx * powr(sin(a)), d + rd * powr(cos(a)), z)
            row.append(v(*(style(j, i, *point) if style else point)))
        out.append((row, weight[0] if weight else w))
    shell(out, c)


def panel(c, w, x, d, z, width, height, depth, r=0, angle=0):
    a = radians(angle)
    X = width / 2
    Y = height / 2
    corners = [
        (-X + r, -Y),
        (X - r, -Y),
        (X, -Y + r),
        (X, Y - r),
        (X - r, Y),
        (-X + r, Y),
        (-X, Y - r),
        (-X, -Y + r),
    ]
    shell(
        [
            (
                [
                    v(x + i * cos(a) - j * sin(a), d + k, z + j * cos(a) + i * sin(a))
                    for i, j in corners[:: 1 if r else 2]
                ],
                w,
            )
            for k in (-depth / 2, depth / 2)
        ],
        c,
    )


def strap(c, w, path, width, t=5):
    rows = []
    for x, d, z, *axis in path:
        dx, dy, dz = axis or (1, 0, 0)
        q = v(dx, dy, dz).normalized() * width * 0.0005
        e = v(0, 1, 0) * t / 2 if abs(dy) < 0.5 else v(0, 0, 1) * t / 2
        rows.append(
            (
                [
                    v(x, d, z) + q * i + e * j
                    for i, j in [(-1, -1), (1, -1), (1, 1), (-1, 1)]
                ],
                w,
            )
        )
    shell(rows, c)


P = "pelvis"
S = "spine"
T = "chest"
H = "head"
N = "neck"
bones = {
    P: (None, (0, 0, 890), (0, 0, 950)),
    S: (P, (0, 0, 950), (0, 0, 1150)),
    T: (S, (0, 0, 1150), (0, 0, 1380)),
    N: (T, (0, 0, 1380), (0, 12, 1465)),
    H: (N, (0, 12, 1465), (0, 12, 1640)),
}
loft(
    blue,
    P,
    [(797, 0, -12, 149, 91), (853, 0, -9, 177, 121), (951, 0, 0, 153, 99)],
    12,
    0.74,
    lambda j, i, x, d, z: (x * width, d * depth, z),
)


def hem(j, i, x, d, z):
    return (
        x * width * (1.13 if shape == "slim" and j < 3 else 1.06 if j < 4 else 1),
        d
        * depth
        * (
            1.14
            if shape == "slim" and j < 3
            else 1.10
            if shape == "heavy" and j in (2, 3, 4)
            else 1
        ),
        z + ([0, 4, 12, 19, 12, 3, -6, -9, -5, 6, 2, -4][i] if j < 3 else 0),
    )


loft(
    {
        "kid": [shade, tee, tee, cream, tee, cream, tee],
        "lola": [shade, shade, tee, tee, tee, shade, tee],
        "dress": [shade, shade, gold, tee, tee, cream, tee],
        "lolo": [shade, tee, tee, tee, shade, tee, tee],
        "businessman": [ink, ink, tee, tee, tee, tee, tee],
    }.get(shape, [shade, tee, tee, tee, tee, tee, tee]),
    T,
    [
        (862, 0, 0, 188, 132, P),
        (875, 0, 0, 189, 134, P),
        (951, 0, 0, 177, 120, mix(P, S, 0.72)),
        (1030, -5, 0, 171, 115, S),
        (1150, 0, 0, 181, 123, mix(S, T, 0.6)),
        (1265, 0, 0, 195, 124),
        (1344, 0, -6, 195, 92),
        (1398, 0, -4, 79, 69),
    ],
    12,
    0.8,
    hem,
)
loft(shade, T, [(1387, 0, 0, 88, 78), (1406, 0, 0, 74, 66)], 12)
if shape in ("average", "lolo", "businessman"):
    panel(shade, T, 0, 123, 1302, 24, 108, 8)
    for i in range(3):
        panel(cream, T, 0, 129, 1270 + i * 26, 7, 7, 5)
    for side in [-1, 1]:
        strap(
            shade,
            T,
            [(side * 54, 49, 1400), (side * 63, 106, 1355), (side * 33, 128, 1318)],
            53,
            10,
        )
if shape == "businessman":
    strap(blue, T, [(0, 115, 1350), (0, 138, 1305), (0, 134, 1175)], 34, 9)
    panel(ink, T, 0, 129, 1340, 32, 31, 10, 6)
    panel(gold, P, 0, 137, 910, 45, 23, 8, 4)
if shape == "lolo":
    loft(hair, H, [(1465, 0, -65, 67, 28), (1525, 0, -53, 99, 65), (1608, 0, -40, 95, 66)])
    for side in (-1, 1):
        panel(hair, H, 17 * side, 116, 1490, 40, 13, 9, 4, -side * 12)
if shape == "student":
    # Folded collar, two ribbon tails and a piped breast pocket.
    for side in (-1, 1):
        strap(
            shade,
            T,
            [(side * 52, 53, 1400), (side * 70, 99, 1359), (side * 42, 125, 1310)],
            48,
            11,
        )
        strap(
            "963042",
            T,
            [(side * 4, 119, 1342), (side * 14, 131, 1296), (side * 30, 134, 1232)],
            22,
            6,
        )
        panel("963042", T, side * 26, 125, 1340, 49, 29, 12, 4, side * 18)
    panel(gold, T, 0, 134, 1339, 17, 17, 8, 3)
    panel(tee, T, 89, 108, 1220, 67, 72, 19, 8)
    panel(ink, T, 89, 118, 1251, 70, 7, 4)
    panel(gold, T, 89, 119, 1237, 9, 9, 3)
    loft(
        hair,
        H,
        [
            (1375, 25, -176, 17, 15),
            (1442, 18, -155, 38, 36),
            (1530, 5, -139, 46, 42),
            (1604, 0, -106, 33, 36),
            (1631, 0, -95, 18, 24),
        ],
        9,
    )
    loft("963042", H, [(1572, 0, -123, 43, 42), (1590, 0, -115, 42, 40)], 9)
if shape in ("heavy", "lola"):
    loft(
        hair,
        H,
        [
            (1560, 0, -100, 28, 32),
            (1598, 0, -109, 61, 62),
            (1651, 0, -105, 58, 59),
            (1678, 0, -95, 30, 34),
        ],
    )
if shape in ("average", "dress"):
    loft(
        hair,
        H,
        [(1423, 0, -54, 104, 52), (1528, 0, -53, 113, 66), (1614, 0, -46, 98, 66)],
    )
if shape == "stocky":
    loft(
        ink,
        H,
        [
            (1586, 0, 5, 110, 126),
            (1622, 0, 5, 112, 126),
            (1677, 0, 0, 83, 94),
            (1694, 0, 0, 34, 38),
        ],
        12,
    )
    loft(ink, H, [(1584, 0, 114, 93, 83), (1595, 0, 114, 94, 84)], 12)
    panel(gold, H, 0, 127, 1625, 39, 25, 8, 5)
loft(
    skin,
    N,
    [(1377, 0, 0, 64, 55), (1412, 0, 4, 55, 55), (1488, 0, 8, 58, 62, mix(N, H, 0.6))],
)
loft(
    skin,
    H,
    [
        (1437, 0, 72, 31, 33),
        (1452, 0, 49, 56, 65),
        (1490, 0, 20, 78, 92),
        (1530, 0, 14, 88, 99),
        (1552, 0, 11, 87, 95),
        (1580, 0, 11, 90, 101),
        (1630, 0, 6, 78, 86),
    ],
    12,
    0.82,
)
loft(skin, H, [(1503, 0, 107, 13, 6), (1511, 0, 115, 17, 18), (1552, 0, 103, 9, 6)], 6)


def cut(j, i, x, d, z):
    if j == 0:
        z = [1605, 1597, 1579, 1531, 1486, 1463, 1459, 1465, 1484, 1540, 1596, 1610][i]
        if d < 0:
            d *= 0.70
            x *= 0.9
    if shape == "stocky" and j > 0:
        return 0.85 * x, 0.86 * d, min(z, 1620 + j * 10)
    return x, d, z


loft(
    [hair, hair, "352433", "402b35"],
    H,
    [
        (1540, 0, 3, 97, 117),
        (1610, 0, 4, 104, 123),
        (1641, -8, 1, 103, 118),
        (1672, -18, 11, 76, 82),
        (1682, -27, 20, 42, 44),
    ],
    12,
    0.84,
    cut,
)
for x, z, w in (
    [] if shape not in ("slim", "kid") else [(49, 1576, 44), (9, 1591, 55), (-49, 1603, 36)]
):
    loft(
        hair,
        H,
        [
            (z, x, 113, 4, 4),
            (1635, x - 22, 112, w, 22),
            (1668, x - 34, 74, w * 0.6, 18),
        ],
        6,
    )
for s, l in [(1, "_L"), (-1, "_R")]:
    U, A, B, Q, K, E = [
        name + l for name in ("upperArm", "forearm", "hand", "thigh", "shin", "foot")
    ]

    def chain(parent, names, points):
        for name, a, d in zip(names, points, points[1:]):
            bones[name] = (parent, a, d)
            parent = name

    chain(
        T,
        [U, A, B],
        [
            ((182 + spread) * s, 0, 1317),
            ((245 + spread) * s, 0, 1045),
            ((262 + spread) * s, 48, 806),
            ((263 + spread) * s, 72, 694),
        ],
    )
    x = 96 * s
    chain(P, [Q, K, E], [(x, 0, 890), (x, 8, 485), (x, 0, 80), (x, 154, 45)])
    loft(
        skin,
        H,
        [
            (1497, 89 * s, 8, 8, 10),
            (1519, 92 * s, 7, 15, 19),
            (1543, 93 * s, 5, 12, 17),
            (1552, 89 * s, 4, 5, 10),
        ],
        7,
    )
    loft(cream, H, [(1499, 102 * s, 11, 5, 6), (1516, 104 * s, 12, 8, 9)], 6)
    if shape == "average":
        loft(
            hair,
            H,
            [
                (1433, 88 * s, 12, 18, 42),
                (1548, 90 * s, 26, 24, 52),
                (1638, 74 * s, 25, 21, 49),
            ],
            8,
        )
    arm_start = len(V)
    loft(
        [shade, tee, tee, tee],
        U,
        [
            (1091, 237 * s, 0, 74, 79),
            (1105, 235 * s, 0, 75, 80),
            (1266, 200 * s, 0, 80, 92, mix(T, U, 0.8)),
            (1346, 171 * s, -3, 67, 74, mix(T, U, 0.42)),
            (1375, 138 * s, -3, 41, 53, T),
        ],
        10,
        0.86,
    )
    loft(
        skin,
        A,
        [
            (689, 255 * s, 72, 12, 22, B),
            (712, 264 * s, 70, 20, 36, B),
            (760, 266 * s, 62, 23, 39, B),
            (806, 262 * s, 48, 24, 29, mix(A, B, 0.5)),
            (895, 259 * s, 25, 33, 40),
            (987, 250 * s, 12, 42, 47),
            (1045, 245 * s, 0, 37, 41, mix(A, U, 0.5)),
            (1090, 236 * s, 0, 41, 45, U),
            (1155, 222 * s, 0, 49, 53, U),
        ],
        8,
    )
    loft(
        skin,
        B,
        [
            (732, 245 * s, 106, 8, 9),
            (764, 247 * s, 97, 13, 17),
            (789, 256 * s, 78, 11, 12),
        ],
        6,
    )
    if s == 1:
        loft(ink, A, [(822, 261, 44, 28, 33), (848, 260, 38, 29, 34)], 8)
        panel(gold, A, 260, 72, 835, 25, 25, 6, 4)
    for point in V[arm_start:]:
        point.x += s * spread * 0.001 * size
    if shape == "stocky":
        panel(blue, Q, x, 103, 641, 117, 122, 22, 10)
        panel(ink, Q, x, 116, 687, 121, 29, 11, 4)
    if shape in ("average", "heavy", "lolo", "businessman"):
        loft(
            blue,
            K,
            [
                (99, x, 0, 64, 68),
                (119, x, 0, 68, 70),
                (317, x, -7, 74, 80),
                (445, x, 5, 72, 72, mix(K, Q, 0.1)),
                (485, x, 8, 75, 81, mix(K, Q, 0.5)),
                (534, x, 7, 79, 85, mix(K, Q, 0.9)),
                (710, x, 2, 91, 101, Q),
                (813, x, 0, 94, 111, mix(Q, P, 0.14)),
                (875, x, -3, 85, 112, mix(Q, P, 0.58)),
                (927, x, 0, 64, 84, P),
            ],
            10,
            0.76,
        )
        loft(
            skin,
            K,
            [
                (52, x, 0, 32, 36, E),
                (92, x, 0, 29, 34, mix(E, K, 0.7)),
                (140, x, 0, 30, 35),
            ],
            8,
        )
    else:
        loft(
            [ink, blue, blue, blue, blue],
            Q,
            [
                (527, x, 7, 90, 93),
                (545, x, 7, 92, 95),
                (710, x, 2, 94, 103),
                (813, x, 0, 91, 111, mix(Q, P, 0.14)),
                (875, x, -3, 82, 105, mix(Q, P, 0.58)),
                (927, x, 0, 64, 84, P),
            ],
            10,
            0.68,
        )
        loft(
            skin,
            K,
            [
                (52, x, 0, 32, 36, E),
                (92, x, 0, 29, 34, mix(E, K, 0.7)),
                (145, x, 0, 30, 35),
                (306, x, -10, 49, 59),
                (368, x, -8, 54, 62),
                (444, x, 5, 46, 51, mix(K, Q, 0.12)),
                (485, x, 8, 50, 57, mix(K, Q, 0.5)),
                (527, x, 4, 52, 58, mix(K, Q, 0.89)),
                (602, x, 0, 62, 72, Q),
            ],
            10,
        )

    def toe(j, i, a, d, z):
        return a + s * (d - 65) * 0.065, d, z

    loft(
        skin,
        E,
        [
            (26, x, 64, 43, 110),
            (46, x, 62, 42, 108),
            (61, x, 27, 37, 73),
            (95, x, 0, 29, 36),
        ],
        10,
        0.76,
        toe,
    )
if skirt:
    # One continuous skirt: centre folds follow both thighs, edges their near leg.
    # Blending to shin below the knee turns the hem down over the seated lap.
    start = len(V)
    loft([blue, cream, blue, blue, blue, blue, blue], P, [
        (389, 0, 5, 232, 114), (412, 0, 5, 230, 115), (425, 0, 5, 229, 116),
        (486, 0, 7, 224, 127), (568, 0, 6, 219, 122), (735, 0, 0, 211, 135),
        (851, 0, -3, 202, 147), (961, 0, 0, 182, 127),
    ], 16, 0.57)
    for i, point in enumerate(V[start:]):
        row = i // 16
        left = max(0, min(1, 0.5 + point.x / (0.16 * size)))
        leg = [1, 1, 1, 1, 1, 1, 0.39, 0][row]
        shin = [1, 0.97, 0.93, 0.5, 0, 0, 0, 0][row]
        weights = {P: 1 - leg}
        for suffix, fraction in (("_L", left), ("_R", 1 - left)):
            weights["thigh" + suffix] = leg * fraction * (1 - shin)
            weights["shin" + suffix] = leg * fraction * shin
        W[start + i] = {name: w for name, w in weights.items() if w > 0}
if shape == "kid":
    for point, weight in zip(V, W):
        if weight == H:
            point -= v(0, 12, 1465)
            point *= 1.16
            point += v(0, 12, 1465)
# Lengthen the slim torso while retaining shared knee and seat anchors.
if shape == "slim":

    def lift(z):
        return 50 * max(0, min(1, (z - 950) / 360))

    def taller(point):
        x, d, z = point
        return (x, d, z + lift(z))

    for point in V:
        point.z += lift(point.z * 1000) * 0.001
    bones = {
        name: (parent, taller(h), taller(t)) for name, (parent, h, t) in bones.items()
    }
arm = b.data.armatures.new("Armature")
rig = b.data.objects.new("Armature", arm)
scene.collection.objects.link(rig)
b.context.view_layer.objects.active = rig
rig.select_set(True)
b.ops.object.mode_set(mode="EDIT")
for name, (parent, h, t) in bones.items():
    bone = arm.edit_bones.new(name)
    bone.head = v(*h)
    bone.tail = v(*t)
    if parent:
        bone.parent = arm.edit_bones[parent]
b.ops.object.mode_set(mode="OBJECT")
mesh = b.data.meshes.new("commuter_" + shape)
mesh.from_pydata(V, [], F)
mesh.update()


# Pack an unfiltered sRGB scanline directly to preserve exact bytes and avoid
# color management, temporary files and timestamps in the generated PNG.
def chunk(tag, payload):
    return (
        struct.pack(">I", len(payload))
        + tag
        + payload
        + struct.pack(">I", zlib.crc32(tag + payload))
    )


rgba = b"".join(bytes.fromhex(h + "ff") for h in (tone, shirt, pants, locks, "ffffff"))
png = (
    b"\x89PNG\r\n\x1a\n"
    + chunk(b"IHDR", struct.pack(">IIBBBBB", 5, 1, 8, 6, 0, 0, 0))
    + chunk(b"IDAT", zlib.compress(b"\0" + rgba))
    + chunk(b"IEND", b"")
)
with tempfile.TemporaryDirectory() as directory:
    palette_path = Path(directory) / f"palette_{shape}.png"
    palette_path.write_bytes(png)
    image = b.data.images.load(str(palette_path))
    image.pack()
mat = b.data.materials.new("mat_commuter")
mat.use_nodes = True
tree = mat.node_tree
bs = tree.nodes.get("Principled BSDF")
bs.inputs["Roughness"].default_value = 0.85
texture = tree.nodes.new("ShaderNodeTexImage")
texture.image = image
texture.interpolation = "Closest"
tree.links.new(texture.outputs["Color"], bs.inputs["Base Color"])
mesh.materials.append(mat)
mesh.uv_layers.new(name="UVMap")
attr = mesh.color_attributes.new(name="Palette", type="FLOAT_COLOR", domain="CORNER")
uv = mesh.uv_layers.active.data
for f, color in zip(mesh.polygons, C):
    for i in f.loop_indices:
        uv[i].uv = ((regions.get(color, 4) + 0.5) / 5, 0.5)
        attr.data[i].color = rgb(
            "ceafaa" if color == shade else "ffffff" if color in regions else color
        )
bm = bmesh.new()
bm.from_mesh(mesh)
bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
bm.to_mesh(mesh)
bm.free()
obj = b.data.objects.new("commuter_" + shape, mesh)
scene.collection.objects.link(obj)
obj.parent = rig
for n in bones:
    obj.vertex_groups.new(name=n)
for i, w in enumerate(W):
    for n, t in ({w: 1} if isinstance(w, str) else w).items():
        obj.vertex_groups[n].add([i], t, "REPLACE")
obj.modifiers.new("Skin", "ARMATURE").object = rig
b.ops.export_scene.gltf(
    filepath=str(Path("public/assets/npc").resolve() / f"commuter_{shape}.glb"),
    export_animations=False,
    export_yup=True,
    export_vertex_color="ACTIVE",
)
