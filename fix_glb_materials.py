#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
GLB 材质修复脚本

把 SimLab 导出的、带 KHR_materials_pbrSpecularGlossiness 扩展的 GLB 转成
标准 metallic-roughness PBR，并修正 alphaMode / baseColorFactor / alphaCutoff，
使效果与「2026-11-20 +树_材质修复.glb」一致。

用法:
    python fix_glb_materials.py 输入.glb 输出.glb

    # 如果模型里需要镂空的透明材质名称不同，可自定义（逗号分隔）：
    python fix_glb_materials.py 输入.glb 输出.glb --transparent "银杏,logo,树叶_透明度"

    # 查看当前模型里所有材质名，用于确认白名单：
    python fix_glb_materials.py 输入.glb --list
"""

import argparse
import json
import struct
import sys

# 需要保留 MASK（镂空）的透明贴图材质名。
# 默认值为当前景观模型中经人工确认的 5 个：树木、logo、线框等。
DEFAULT_TRANSPARENT = ["_2", "logo", "银杏", "未标题-1#1", "wire_1"]

JSON_CHUNK = b"JSON"
BIN_CHUNK = b"BIN\x00"
SPEC_GLOSS = "KHR_materials_pbrSpecularGlossiness"


def read_glb(path):
    with open(path, "rb") as f:
        data = f.read()
    if len(data) < 20:
        raise ValueError("文件过小，不是有效的 GLB")
    magic, version, total = struct.unpack_from("<4sII", data, 0)
    if magic != b"glTF" or version != 2:
        raise ValueError(f"不是 GLB 2.0 文件 (magic={magic!r}, version={version})")
    chunks = []
    off = 12
    while off < total:
        clen, ctype = struct.unpack_from("<I4s", data, off)
        off += 8
        chunks.append((ctype, data[off:off + clen]))
        off += clen
    return chunks


def write_glb(path, chunks):
    body = bytearray()
    for ctype, cdata in chunks:
        pad = (4 - len(cdata) % 4) % 4
        if ctype == JSON_CHUNK:
            cdata = cdata + b" " * pad      # JSON chunk 用空格填充
        else:
            cdata = cdata + b"\x00" * pad   # BIN chunk 用 0 填充
        body += struct.pack("<I4s", len(cdata), ctype)
        body += cdata
    with open(path, "wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, 12 + len(body)))
        f.write(body)


def list_materials(js):
    print(f"共 {len(js.get('materials', []))} 个材质：")
    for i, m in enumerate(js.get("materials", [])):
        pbr = m.get("pbrMetallicRoughness", {})
        has_tex = "baseColorTexture" in pbr or any(
            "diffuseTexture" in v
            for v in m.get("extensions", {}).values()
            if isinstance(v, dict)
        )
        print(f"  [{i:2d}] {m.get('name', '<无名称>'):<40} "
              f"alphaMode={m.get('alphaMode', 'OPAQUE'):<6} "
              f"贴图={'有' if has_tex else '无'}")


def fix_materials(js, transparent_names):
    transparent = set(transparent_names)
    stats = {"specgloss_removed": 0, "mask_to_opaque": 0,
             "mask_kept": 0, "basecolor_added": 0}

    for m in js.get("materials", []):
        exts = m.get("extensions", {})
        pbr = m.setdefault("pbrMetallicRoughness", {})

        # --- 1. SpecGloss -> MetallicRoughness ---
        sg = exts.get(SPEC_GLOSS)
        if sg:
            if "baseColorFactor" not in pbr:
                pbr["baseColorFactor"] = sg.get("diffuseFactor", [1.0, 1.0, 1.0, 1.0])
            if "baseColorTexture" not in pbr and "diffuseTexture" in sg:
                pbr["baseColorTexture"] = sg["diffuseTexture"]
            del exts[SPEC_GLOSS]
            stats["specgloss_removed"] += 1
            if not exts:
                del m["extensions"]

        # --- 2. 补齐 baseColorFactor ---
        if "baseColorFactor" not in pbr:
            pbr["baseColorFactor"] = [1.0, 1.0, 1.0, 1.0]
            stats["basecolor_added"] += 1

        # --- 3. 修正 alphaMode ---
        # 透明贴图白名单 -> 保留 MASK 并补 alphaCutoff；其余 MASK -> OPAQUE
        if m.get("alphaMode") == "MASK":
            if m.get("name", "") in transparent:
                m["alphaCutoff"] = 0.5
                stats["mask_kept"] += 1
            else:
                m["alphaMode"] = "OPAQUE"
                stats["mask_to_opaque"] += 1
        # BLEND 原样保留（玻璃/水等）

    # --- 4. 清理顶层扩展声明 ---
    for key in ("extensionsUsed", "extensionsRequired"):
        if key in js:
            remain = [e for e in js[key] if e != SPEC_GLOSS]
            if remain:
                js[key] = remain
            else:
                del js[key]

    return stats


def main():
    ap = argparse.ArgumentParser(description="修复 GLB 材质，移除 SpecGloss 并修正 alphaMode")
    ap.add_argument("input", help="输入 GLB 路径")
    ap.add_argument("output", nargs="?", help="输出 GLB 路径（不填则只列出材质）")
    ap.add_argument("--transparent", default=",".join(DEFAULT_TRANSPARENT),
                    help="保留镂空(MASK)的透明材质名，逗号分隔")
    ap.add_argument("--list", action="store_true", help="列出材质名后退出")
    args = ap.parse_args()

    chunks = read_glb(args.input)
    js = None
    for i, (ctype, cdata) in enumerate(chunks):
        if ctype == JSON_CHUNK:
            js = json.loads(cdata.decode("utf-8").rstrip("\x00 "))
            json_index = i
            break
    if js is None:
        raise ValueError("GLB 中未找到 JSON chunk")

    if args.list or not args.output:
        list_materials(js)
        return

    transparent = [s.strip() for s in args.transparent.split(",") if s.strip()]
    stats = fix_materials(js, transparent)

    # 重新序列化 JSON chunk，保持与其他 chunk 的顺序
    new_json = json.dumps(js, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    chunks[json_index] = (JSON_CHUNK, new_json)
    write_glb(args.output, chunks)

    print(f"修复完成 -> {args.output}")
    print(f"  移除 SpecGloss 扩展 : {stats['specgloss_removed']} 个材质")
    print(f"  补齐 baseColorFactor: {stats['basecolor_added']} 个材质")
    print(f"  MASK -> OPAQUE      : {stats['mask_to_opaque']} 个材质")
    print(f"  保留 MASK (透明贴图): {stats['mask_kept']} 个材质 -> {', '.join(transparent)}")


if __name__ == "__main__":
    main()
