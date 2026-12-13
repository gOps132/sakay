"""Validate shipped GLBs and exercise their actual skin modifiers after reimport."""

import json, math, struct, sys
from collections import Counter
from pathlib import Path
import bpy as b
from mathutils import Matrix, Vector

root = Path("public/assets").resolve()
out = Path("bakeoff/stage1_previews").resolve()
shapes = "slim average stocky heavy student".split()
shoes = "tsinelas slides clogs sneakers black_shoes".split()
extras = "sling_bag bpo_lanyard phone tote_bag umbrella sunglasses".split()
people = [root / "npc" / f"commuter_{s}.glb" for s in shapes]
props = [root / "props" / f"footwear_{s}.glb" for s in shoes] + [
    root / "props" / f"prop_{s}.glb" for s in extras
]
exteriors = root / "exteriors"
assert {f for f in root.rglob("*.glb") if exteriors not in f.parents} == set(
    people + props
)

args = sys.argv[sys.argv.index("--") + 1 :]
only_exteriors = "--only" in args or "--batch" in args
batch = args[args.index("--batch") + 1] if "--batch" in args else None
queue = json.loads(Path("assets/exteriors/queue.json").read_text())
budgets = {
    a["id"]: {**a, "tier": q["tier"], "batch": q["id"]}
    for q in queue["batches"]
    for a in q["assets"]
}
sources = Path("assets/src/forma/exteriors").resolve()
authored = {f.relative_to(sources).with_suffix("") for f in sources.glob("*/*.forma")}
shipped = {f.relative_to(exteriors).with_suffix("") for f in exteriors.rglob("*.glb")}
if batch:
    in_batch = lambda f: budgets.get(f.name, {}).get("batch") == batch
    authored, shipped = set(filter(in_batch, authored)), set(filter(in_batch, shipped))
assert authored == shipped, (
    "exterior .forma sources and .glb files differ: "
    f"unbuilt {sorted(map(str, authored - shipped))}, "
    f"orphaned {sorted(map(str, shipped - authored))}"
)
exterior_files = [exteriors / f"{f}.glb" for f in sorted(shipped)]


def accessor(g, blob, index):
    a = g["accessors"][index]
    view = g["bufferViews"][a["bufferView"]]
    form = {5121: "B", 5123: "H", 5125: "I", 5126: "f"}[a["componentType"]]
    form = "<%d%s" % ({"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[a["type"]], form)
    stride = view.get("byteStride", struct.calcsize(form))
    start = view.get("byteOffset", 0) + a.get("byteOffset", 0)
    return [struct.unpack_from(form, blob, start + i * stride) for i in range(a["count"])]


def check(file):
    data = file.read_bytes()
    magic, version, total, size, chunk = struct.unpack_from("<4s3I4s", data)
    assert (magic, version, total, chunk) == (b"glTF", 2, len(data), b"JSON")
    g = json.loads(data[20 : 20 + size])
    npc = file in people
    assert g["asset"]["version"] == "2.0" and len(g["meshes"]) == 1
    materials = [m["name"] for m in g["materials"]]
    assert materials == (["mat_commuter"] if npc else ["mat_prop"])
    joints = [
        g["nodes"][i]["name"] for skin in g.get("skins", []) for i in skin["joints"]
    ]
    assert len(joints) == (17 if npc else 0)
    tris = verts = 0
    primitives = g["meshes"][0]["primitives"]
    assert len(primitives) == len(materials)
    for p in primitives:
        a = p["attributes"]
        assert p.get("mode", 4) == 4 and {"NORMAL", "COLOR_0"} <= a.keys()
        if npc:
            assert {"WEIGHTS_0", "JOINTS_0", "TEXCOORD_0"} <= a.keys()
            pbr = g["materials"][p["material"]]["pbrMetallicRoughness"]
            texture = g["textures"][pbr["baseColorTexture"]["index"]]
            sampler = g["samplers"][texture["sampler"]]
            assert sampler["minFilter"] == sampler["magFilter"] == 9728, sampler
            image = g["images"][texture["source"]]
            assert image["mimeType"] == "image/png" and "bufferView" in image
            view = g["bufferViews"][image["bufferView"]]
            offset = 28 + size + view.get("byteOffset", 0)
            assert struct.unpack_from(">IIBB", data, offset + 16) == (5, 1, 8, 6)
        verts += g["accessors"][a["POSITION"]]["count"]
        tris += g["accessors"][p["indices"]]["count"] // 3
    print(
        f"| {file.stem} | {tris} | {verts} | 1 | {len(materials)} | {len(joints)} | {total / 1000:.3f} |",
        flush=True,
    )
    if npc:
        seams(g, data[28 + size :], file)
    limit = {"prop_phone": 1400, "prop_sling_bag": 1500}.get(file.stem, 1600)
    assert 0 < tris <= (2600 if npc else limit), file


def seams(g, blob, file):
    """Flat shading repeats each corner per face; the copies must stay one surface."""

    read = lambda index: accessor(g, blob, index)

    primitive = g["meshes"][0]["primitives"][0]
    attributes = primitive["attributes"]
    ids, skin, region = {}, {}, {}
    corner = [
        ids.setdefault(tuple(round(c * 1e5) for c in p), len(ids))
        for p in read(attributes["POSITION"])
    ]
    for i, joints, weights, uv in zip(
        corner,
        read(attributes["JOINTS_0"]),
        read(attributes["WEIGHTS_0"]),
        read(attributes["TEXCOORD_0"]),
    ):
        binding = sorted((j, w) for j, w in zip(joints, weights) if w)
        assert skin.setdefault(i, binding) == binding, (file, "split skin weights")
        region.setdefault(i, set()).add(int(uv[0] * 5))
    index = [corner[i] for (i,) in read(primitive["indices"])]
    edges = Counter()
    parent = list(range(len(ids)))

    def root(i):
        while parent[i] != i:
            parent[i] = i = parent[parent[i]]
        return i

    for a, b_, c in zip(index[0::3], index[1::3], index[2::3]):
        edges.update([(a, b_), (b_, c), (c, a)])
        parent[root(b_)] = root(a)
        parent[root(c)] = root(a)
    assert all(n == edges[(b_, a)] for (a, b_), n in edges.items()), (file, "open seam")
    cloth = {}
    for i, regions in region.items():
        cloth.setdefault(root(i), set()).update(regions & {1, 2, 3})
    # The runtime sways a whole shell as one cloth type.
    assert all(len(kinds) <= 1 for kinds in cloth.values()), (file, "mixed cloth shell")


def check_exterior(file):
    """Gate an exterior against its queue.json budget and bounds (glTF axes)."""
    spec = budgets.get(file.stem)
    assert spec and file.parent == exteriors / spec["tier"], (file, "not in queue.json")
    data = file.read_bytes()
    magic, version, total, size, chunk = struct.unpack_from("<4s3I4s", data)
    assert (magic, version, total, chunk) == (b"glTF", 2, len(data), b"JSON"), file
    g = json.loads(data[20 : 20 + size])
    blob = data[28 + size :]
    assert g["asset"]["version"] == "2.0" and len(g["meshes"]) == 1, file
    assert [m["name"] for m in g["materials"]] == ["mat_exterior"], file
    assert not g.get("skins") and not g.get("animations"), file
    assert all("uri" not in x for x in g["buffers"] + g["images"]), (file, "external")
    # Positions are only the runtime's positions if no node transforms them.
    assert len(g["nodes"]) == 1, file
    assert not {"matrix", "translation", "rotation", "scale"} & g["nodes"][0].keys()
    assert len(g["meshes"][0]["primitives"]) == 1, file
    p = g["meshes"][0]["primitives"][0]
    a = p["attributes"]
    assert p.get("mode", 4) == 4, file
    assert {"POSITION", "NORMAL", "COLOR_0", "TEXCOORD_0"} <= a.keys(), file
    assert not {"JOINTS_0", "WEIGHTS_0"} & a.keys(), file

    pbr = g["materials"][0]["pbrMetallicRoughness"]
    texture = g["textures"][pbr["baseColorTexture"]["index"]]
    sampler = g["samplers"][texture["sampler"]]
    assert sampler["minFilter"] == sampler["magFilter"] == 9728, (file, sampler)
    view = g["bufferViews"][g["images"][texture["source"]]["bufferView"]]
    offset = 28 + size + view.get("byteOffset", 0)
    width, height, depth, _ = struct.unpack_from(">IIBB", data, offset + 16)
    assert (width, height, depth) == (5, 1, 8), (file, "palette is not 5x1")

    points = accessor(g, blob, a["POSITION"])
    assert points and all(math.isfinite(x) for p_ in points for x in p_), (file, "NaN")
    index = [i for (i,) in accessor(g, blob, p["indices"])]
    tris = len(index) // 3
    assert 0 < tris <= spec["maxTris"], (file, f"{tris} tris > {spec['maxTris']}")
    uvs = accessor(g, blob, a["TEXCOORD_0"])
    volume = 0.0
    for i in range(0, len(index), 3):
        corners = index[i : i + 3]
        slots = {tuple(round(c, 4) for c in uvs[j]) for j in corners}
        assert len(slots) == 1, (file, "triangle spans palette slots")
        assert slots <= {(u, 0.5) for u in (0.1, 0.3, 0.5, 0.7, 0.9)}, (file, slots)
        u, v, w = (Vector(points[j]) for j in corners)
        volume += u.dot(v.cross(w)) / 6
    assert volume > 1e-3, (file, "no volume or inside-out", volume)

    low = [min(p_[i] for p_ in points) for i in range(3)]
    high = [max(p_[i] for p_ in points) for i in range(3)]
    slack = lambda metres: max(0.1, 0.05 * metres)
    assert abs(low[1]) <= 0.05, (file, f"lowest point is y={low[1]:.3f}, not ground")
    for axis, key in ((0, "w"), (1, "h"), (2, "d")):
        extent = high[axis] - low[axis]
        assert extent > 0.01 and abs(extent - spec[key]) <= slack(spec[key]), (
            file,
            f"{key} is {extent:.2f} m, queue.json says {spec[key]}",
        )
        if key != "h":
            centre = (high[axis] + low[axis]) / 2
            assert abs(centre) <= slack(spec[key]), (file, f"off-centre {key}: {centre:.2f}")
    print(
        f"| {file.stem} | {tris} | {len(points)} | 1 | 1 | 0 | {total / 1000:.3f} |",
        flush=True,
    )


def load(file):
    before = set(b.context.scene.objects.keys())
    b.ops.import_scene.gltf(filepath=str(file), bone_heuristic="BLENDER")
    objects = [o for o in b.context.scene.objects if o.name not in before]
    mesh = next(o for o in objects if o.type == "MESH")
    return mesh, next((o for o in objects if o.type == "ARMATURE"), None)


def seated(mesh, rig):
    uv = mesh.data.uv_layers.active.data
    centers = set()
    for face in mesh.data.polygons:
        coords = {
            (round(uv[i].uv.x, 6), round(uv[i].uv.y, 6)) for i in face.loop_indices
        }
        assert len(coords) == 1
        centers.update(coords)
    assert centers == {(0.1, 0.5), (0.3, 0.5), (0.5, 0.5), (0.7, 0.5), (0.9, 0.5)}
    bones = rig.pose.bones

    def pose(name, degrees):
        bone = bones[name]
        m = Matrix.Rotation(math.radians(degrees), 4, "X") @ bone.bone.matrix_local
        m.translation = bone.head.copy() if name != "pelvis" else Vector((0, 0, 0.55))
        bone.matrix = m
        b.context.view_layer.update()

    for name, angle in zip("pelvis spine chest neck head".split(), [0, 5, 8, 12, 19]):
        pose(name, angle)
    for side in ("_L", "_R"):
        for name, angle in zip(
            "thigh shin foot upperArm forearm hand".split(),
            [-79.65, 0, 0, -4, -54, -67],
        ):
            pose(name + side, angle)
        ankle = bones["foot" + side].head
        assert abs(ankle.z - 0.08) < 0.004 and abs(ankle.y + 0.392) < 0.004, ankle
    evaluated = mesh.evaluated_get(b.context.evaluated_depsgraph_get())
    vertices = evaluated.data.vertices
    assert vertices and all(math.isfinite(x) for vertex in vertices for x in vertex.co)
    assert (
        max(v.co.z for v in vertices) < 1.42 and min(v.co.y for v in vertices) < -0.50
    )
    for bone in bones:
        group = mesh.vertex_groups[bone.name].index
        cloud = [
            v.co
            for v in vertices
            if any(g.group == group and g.weight > 0.3 for g in v.groups)
        ]
        assert cloud and max((v - bone.head).length for v in cloud) > 0.025, bone.name
        assert min((v - bone.head).length for v in cloud) < 0.18, bone.name
        assert max(v.x for v in cloud) - min(v.x for v in cloud) > 0.018, bone.name
    print("Checked seated skin:", mesh.name, flush=True)


if only_exteriors:
    people, props = [], []
for file in people + props:
    check(file)
for file in exterior_files:
    check_exterior(file)
print(f"Checked exteriors: {len(exterior_files)}", flush=True)
b.ops.wm.read_factory_settings(use_empty=True)
for i, file in enumerate(people):
    for sitting in (False, True):
        mesh, rig = load(file)
        if sitting:
            seated(mesh, rig)
        rig.rotation_mode = "XYZ"
        rig.rotation_euler.z = math.radians(50 if sitting else 24)
        rig.location = ((i - 2) * 0.79 - 0.08, 0, 0 if sitting else 1.74)


def studio(name, scale, center):
    scene = b.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 8
    scene.cycles.use_denoising = True
    scene.render.resolution_x = scene.render.resolution_y = 1600
    scene.render.resolution_percentage = 100
    scene.view_settings.look = "AgX - Medium High Contrast"
    scene.world = b.data.worlds.new("Sky")
    scene.world.color = (0.38, 0.43, 0.52)

    def aim(o):
        o.rotation_euler = (
            (Vector(center) - o.location).to_track_quat("-Z", "Y").to_euler()
        )

    for xyz, power, color in [
        ((-3, -3, 4), 550, (1, 0.74, 0.52)),
        ((3, -2, 2), 260, (0.58, 0.78, 1)),
        ((1, 2, 3), 600, (1, 0.74, 0.45)),
    ]:
        b.ops.object.light_add(type="AREA", location=Vector(center) + Vector(xyz))
        o = b.context.object
        o.data.energy = power
        o.data.size = 3
        o.data.color = color
        aim(o)
    b.ops.object.camera_add(location=Vector(center) + Vector((0, -8, 1.3)))
    cam = scene.camera = b.context.object
    cam.data.type = "ORTHO"
    cam.data.ortho_scale = scale
    aim(cam)
    scene.render.filepath = str(out / (name + "_lineup.png"))
    b.ops.render.render(write_still=True)


if "--previews" in args and not only_exteriors:
    out.mkdir(parents=True, exist_ok=True)
    for z in [0.39, 1.68]:
        b.ops.mesh.primitive_cube_add(size=1, location=(0, 0, z))
        bench = b.context.object
        bench.dimensions = (4.06, 0.37, 0.11)
        material = b.data.materials.new("bench")
        material.diffuse_color = (0.045, 0.12, 0.135, 1)
        bench.data.materials.append(material)
    studio("commuters", 4.21, (0, 0, 1.69))
    b.ops.wm.read_factory_settings(use_empty=True)
    for i, file in enumerate(props):
        mesh, _ = load(file)
        mesh.rotation_mode = "XYZ"
        mesh.rotation_euler = (0.75 if i < 5 else 0.12, 0, 0.88 if i < 5 else 0.33)
        b.context.view_layer.update()
        points = [mesh.matrix_world @ Vector(p) for p in mesh.bound_box]
        extent = max(
            max(p[a] for p in points) - min(p[a] for p in points) for a in range(3)
        )
        factor = 0.85 / extent
        mesh.scale *= factor
        mesh.location = (
            Vector((i % 4 - 1.5 + (0.5 if i >= 8 else 0), 0, 1.22 - 1.22 * (i // 4)))
            - sum(points, Vector()) * factor / 8
        )
    studio("props", 4.25, (0, 0, 0))


if "--previews" in args and exterior_files:
    out.mkdir(parents=True, exist_ok=True)
    b.ops.wm.read_factory_settings(use_empty=True)
    columns = math.ceil(math.sqrt(len(exterior_files)))
    rows = math.ceil(len(exterior_files) / columns)
    cell = 4.0 / columns
    for i, file in enumerate(exterior_files):
        mesh, _ = load(file)
        # Turn to show the front and one side, then tip the roof toward the camera.
        mesh.rotation_mode = "ZYX"
        mesh.rotation_euler = (0.3, 0, 0.5)
        b.context.view_layer.update()
        points = [mesh.matrix_world @ Vector(p) for p in mesh.bound_box]
        factor = 0.85 * cell / max(
            max(p[a] for p in points) - min(p[a] for p in points) for a in (0, 2)
        )
        mesh.scale *= factor
        slot = Vector(
            (
                (i % columns - (columns - 1) / 2) * cell,
                0,
                ((rows - 1) / 2 - i // columns) * cell,
            )
        )
        mesh.location = slot - sum(points, Vector()) * factor / 8
        print(f"Contact sheet cell {i + 1}: {file.stem}", flush=True)
    studio(f"exteriors_{batch or 'all'}", 4.25, (0, 0, 0))
