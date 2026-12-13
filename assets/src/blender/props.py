"""Bake Forma's hierarchy and per-part linear albedo into one flat-shaded primitive."""

import sys
from pathlib import Path
import bpy as b
import bmesh
from mathutils import Vector


def consolidate(source):
    b.ops.wm.read_factory_settings(use_empty=True)
    b.ops.import_scene.gltf(filepath=str(source))
    vertices, faces, colors = [], [], []
    for part in sorted(b.context.scene.objects, key=lambda item: item.name):
        if part.type != "MESH":
            continue
        base = len(vertices)
        for vertex in part.data.vertices:
            x, y, z = part.matrix_world @ vertex.co
            if source.stem.startswith("footwear_"):
                # Forma sole points toward +Y. Rotate around Z, anchor at ankle.
                if source.stem == "footwear_tsinelas":
                    x -= 0.070
                x, y, z = -x, -y - 0.064, z - 0.080
            elif source.stem in ("prop_phone", "prop_bpo_lanyard", "prop_sunglasses"):
                y, z = -z, y
            vertices.append(Vector((x, y, z)))
        for face in part.data.polygons:
            faces.append([base + i for i in face.vertices])
            material = part.data.materials[face.material_index]
            colors.append(
                tuple(
                    material.node_tree.nodes.get("Principled BSDF")
                    .inputs["Base Color"]
                    .default_value
                )
            )
    b.ops.object.select_all(action="SELECT")
    b.ops.object.delete()
    mesh = b.data.meshes.new(source.stem)
    mesh.from_pydata(vertices, [], faces)
    palette = mesh.color_attributes.new(
        name="Palette", type="FLOAT_COLOR", domain="CORNER"
    )
    for face, color in zip(mesh.polygons, colors):
        for i in face.loop_indices:
            palette.data[i].color = color
    bm = bmesh.new()
    bm.from_mesh(mesh)
    bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=1e-7)
    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    # Remove redundant samples on straight edges within each Forma solid.
    bmesh.ops.dissolve_limit(
        bm,
        angle_limit=0.002,
        verts=list(bm.verts),
        edges=list(bm.edges),
        delimit={"NORMAL"},
    )
    bmesh.ops.triangulate(bm, faces=list(bm.faces))
    bm.to_mesh(mesh)
    bm.free()
    mat = b.data.materials.new("mat_prop")
    mat.use_nodes = True
    tree = mat.node_tree
    shader = tree.nodes.get("Principled BSDF")
    shader.inputs["Roughness"].default_value = 0.85
    color = tree.nodes.new("ShaderNodeVertexColor")
    color.layer_name = "Palette"
    tree.links.new(color.outputs[0], shader.inputs["Base Color"])
    mesh.materials.append(mat)
    b.context.scene.collection.objects.link(b.data.objects.new(source.stem, mesh))
    b.ops.export_scene.gltf(
        filepath=str(Path("public/assets/props").resolve() / source.name),
        export_animations=False,
        export_yup=True,
        export_vertex_color="MATERIAL",
    )


for path in sorted(Path(sys.argv[-1]).glob("*.glb")):
    consolidate(path)
