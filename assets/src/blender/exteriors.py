"""Bake a Forma exterior scene into one mesh, one primitive and one palette material.

Each part's mat() name is its palette slot. The embedded 5x1 texture holds the
brightest colour of each slot and linear COLOR_0 holds every part's shade of it,
so texture x COLOR_0 gives the authored colour and the runtime can retint a slot.
"""

import re
import sys
from pathlib import Path
import bpy as b
import bmesh
from mathutils import Vector

SLOTS = "wall trim roof glass signage".split()


def srgb(c):
    return 12.92 * c if c <= 0.0031308 else 1.055 * c ** (1 / 2.4) - 0.055


def consolidate(source, target):
    b.ops.wm.read_factory_settings(use_empty=True)
    b.ops.import_scene.gltf(filepath=str(source))
    vertices, faces, slots, colors = [], [], [], []
    for part in sorted(b.context.scene.objects, key=lambda item: item.name):
        if part.type != "MESH":
            continue
        materials = []
        for material in part.data.materials:
            # Blender suffixes a repeated name: "wall.001" is another shade of wall.
            name = re.sub(r"\.\d+$", "", material.name) if material else None
            assert name in SLOTS, (
                f"{source.stem}: part {part.name} uses mat({name!r}); use one of {SLOTS}"
            )
            shader = material.node_tree.nodes.get("Principled BSDF")
            color = tuple(shader.inputs["Base Color"].default_value)[:3]
            materials.append((SLOTS.index(name), color))
        assert materials, f"{source.stem}: part {part.name} has no mat()"
        # One part at a time: welding touching solids would make non-manifold edges.
        bm = bmesh.new()
        bm.from_mesh(part.data)
        bm.transform(part.matrix_world)
        bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=1e-6)
        bmesh.ops.dissolve_limit(
            bm,
            angle_limit=0.002,
            verts=list(bm.verts),
            edges=list(bm.edges),
            delimit={"NORMAL", "MATERIAL"},
        )
        bmesh.ops.triangulate(bm, faces=list(bm.faces))
        bm.verts.index_update()
        base = len(vertices)
        vertices.extend(v.co.copy() for v in bm.verts)
        for face in bm.faces:
            faces.append([base + v.index for v in face.verts])
            slot, color = materials[face.material_index]
            slots.append(slot)
            colors.append(color)
        bm.free()
    assert faces, f"{source.stem}: no geometry"

    bases = []
    for slot in range(len(SLOTS)):
        used = [c for s, c in zip(slots, colors) if s == slot]
        bases.append(tuple(map(max, zip(*used))) if used else (1.0, 1.0, 1.0))

    b.ops.object.select_all(action="SELECT")
    b.ops.object.delete()
    mesh = b.data.meshes.new(source.stem)
    mesh.from_pydata(vertices, [], faces)
    mesh.uv_layers.new(name="UVMap")
    shade = mesh.color_attributes.new(
        name="Palette", type="FLOAT_COLOR", domain="CORNER"
    )
    # Fetched after the last layer is added: adding one invalidates earlier handles.
    uv = mesh.uv_layers["UVMap"].data
    for face, slot, color in zip(mesh.polygons, slots, colors):
        ratio = [c / m if m else 1.0 for c, m in zip(color, bases[slot])]
        for i in face.loop_indices:
            uv[i].uv = ((slot + 0.5) / len(SLOTS), 0.5)
            shade.data[i].color = (*ratio, 1.0)

    image = b.data.images.new("palette", len(SLOTS), 1, alpha=True)
    image.pixels = [v for color in bases for v in (*map(srgb, color), 1.0)]
    image.file_format = "PNG"
    image.pack()
    mat = b.data.materials.new("mat_exterior")
    mat.use_nodes = True
    tree = mat.node_tree
    shader = tree.nodes.get("Principled BSDF")
    shader.inputs["Roughness"].default_value = 0.85
    texture = tree.nodes.new("ShaderNodeTexImage")
    texture.image = image
    texture.interpolation = "Closest"
    tree.links.new(texture.outputs["Color"], shader.inputs["Base Color"])
    mesh.materials.append(mat)
    b.context.scene.collection.objects.link(b.data.objects.new(source.stem, mesh))
    target.parent.mkdir(parents=True, exist_ok=True)
    b.ops.export_scene.gltf(
        filepath=str(target),
        export_animations=False,
        export_yup=True,
        export_vertex_color="ACTIVE",
    )


for path in sorted(Path(sys.argv[-1]).glob("*/*.glb")):
    consolidate(
        path, Path("public/assets/exteriors").resolve() / path.parent.name / path.name
    )
