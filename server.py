"""
Local LAN FastAPI server for iPad Handwriting Font Studio.
Runs on the user's Mac (0.0.0.0:8765) so iPad Safari connects directly over Wi-Fi,
auto-saving every character immediately to local disk with zero manual import/export.
"""

from __future__ import annotations

import io
import json
import socket
import subprocess
import time
from pathlib import Path
from typing import Any, Literal

import qrcode
import qrcode.image.svg

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from font_builder import (
    build_merged_ttf,
    build_pure_ttf,
    generate_ios_mobileconfig,
    render_dataset_png_from_shapes,
    sanitize_ps_name,
    shapes_to_svg_path,
    strokes_to_shapes,
)

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
GLYPHS_DIR = DATA_DIR / "glyphs"
DATASET_DIR = DATA_DIR / "dataset"
BASE_FONTS_DIR = BASE_DIR / "base_fonts"
OUTPUT_DIR = BASE_DIR / "output"
STATIC_DIR = BASE_DIR / "static"
META_FILE = DATA_DIR / "meta.json"

for d in (DATA_DIR, GLYPHS_DIR, DATASET_DIR, BASE_FONTS_DIR, OUTPUT_DIR, STATIC_DIR):
    d.mkdir(parents=True, exist_ok=True)

PORT = 8765

app = FastAPI(title="iPad Handwriting Font Studio")

@app.middleware("http")
async def disable_static_cache(request, call_next):
    response = await call_next(request)
    if request.url.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-store, must-revalidate"
    return response


def get_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(0.5)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def load_meta() -> dict[str, Any]:
    default_meta: dict[str, Any] = {
        "font_name": "SheylaHand",
        "custom_text": "用AI做一套属于自己的手写体！Hello 2026 ✨",
        "preview_text": "Hello 2026! 今天也要开心写字，做一套属于自己的中英文手写体 ✨ 0123456789",
        "last_build": None,
        "build_options": {
            "mode": "pure",
            "base_font": "LXGWWenKai-Regular.ttf",
            "latin_scale": 1.0,
            "cjk_scale": 1.0,
            "baseline_offset": 0,
            "letter_spacing": 0,
        },
    }
    if META_FILE.exists():
        try:
            loaded = json.loads(META_FILE.read_text("utf-8"))
            default_meta.update(loaded)
        except Exception:
            pass
    return default_meta


def save_meta(meta: dict[str, Any]) -> None:
    META_FILE.write_text(json.dumps(meta, ensure_ascii=False, indent=2), "utf-8")


def glyph_file_for_cp(cp: int) -> Path:
    return GLYPHS_DIR / f"U{cp:04X}.json"


def list_base_fonts() -> list[dict[str, Any]]:
    labels = {
        "LXGWWenKai-Regular.ttf": "霞鹜文楷（清秀手写楷风 · 47,000+字 · 免费商用）",
        "ZhuqueFangsong-Regular.ttf": "朱雀仿宋（文艺仿宋风 · 13,800+字 · 免费商用）",
    }
    items = []
    for p in sorted(BASE_FONTS_DIR.glob("*.ttf")):
        items.append(
            {
                "filename": p.name,
                "label": labels.get(p.name, f"{p.stem}（本地字体）"),
                "size_mb": round(p.stat().st_size / (1024 * 1024), 1),
            }
        )
    return items


class SaveGlyphPayload(BaseModel):
    char: str
    codepoint: int | None = None
    strokes: list[dict[str, Any]]
    contours: list[list[list[float]]] = []
    svg_path: str = ""
    brush: dict[str, Any] = {}


class UpdateMetaPayload(BaseModel):
    font_name: str | None = None
    custom_text: str | None = None
    preview_text: str | None = None
    build_options: dict[str, Any] | None = None


class BuildFontPayload(BaseModel):
    font_name: str = "SheylaHand"
    mode: Literal["pure", "merge"] = "pure"
    base_font: str = "LXGWWenKai-Regular.ttf"
    latin_scale: float = 1.0
    cjk_scale: float = 1.0
    baseline_offset: float = 0.0
    letter_spacing: float = 0.0


@app.get("/api/qr.svg")
def api_qr_svg() -> Response:
    lan_url = f"http://{get_lan_ip()}:{PORT}"
    qr = qrcode.QRCode(border=2, box_size=8)
    qr.add_data(lan_url)
    qr.make(fit=True)
    img = qr.make_image(image_factory=qrcode.image.svg.SvgPathImage)
    buf = io.BytesIO()
    img.save(buf)
    svg_text = buf.getvalue().decode("utf-8").replace('fill="#000000"', 'fill="#3c557d"')
    return Response(content=svg_text, media_type="image/svg+xml", headers={"Cache-Control": "no-store"})


@app.get("/api/status")
def api_status() -> dict[str, Any]:
    lan_ip = get_lan_ip()
    lan_url = f"http://{lan_ip}:{PORT}"
    meta = load_meta()
    glyph_files = list(GLYPHS_DIR.glob("U*.json"))
    return {
        "ok": True,
        "lan_ip": lan_ip,
        "port": PORT,
        "lan_url": lan_url,
        "data_dir": str(DATA_DIR),
        "output_dir": str(OUTPUT_DIR),
        "saved_count": len(glyph_files),
        "base_fonts": list_base_fonts(),
        "meta": meta,
    }


@app.get("/api/glyphs")
def api_list_glyphs() -> dict[str, Any]:
    items: dict[str, dict[str, Any]] = {}
    for f in sorted(GLYPHS_DIR.glob("U*.json")):
        try:
            rec = json.loads(f.read_text("utf-8"))
            cp = int(rec["codepoint"])
            items[str(cp)] = {
                "char": rec["char"],
                "codepoint": cp,
                "svg_path": rec.get("svg_path", ""),
                "stroke_count": len(rec.get("strokes", [])),
                "updated_at": rec.get("updated_at", 0),
            }
        except Exception:
            continue
    return {"glyphs": items, "count": len(items)}


@app.get("/api/glyph/{codepoint}")
def api_get_glyph(codepoint: int) -> dict[str, Any]:
    f = glyph_file_for_cp(codepoint)
    if not f.exists():
        return {"exists": False, "codepoint": codepoint}
    rec = json.loads(f.read_text("utf-8"))
    rec["exists"] = True
    return rec


@app.post("/api/glyph")
def api_save_glyph(payload: SaveGlyphPayload) -> dict[str, Any]:
    if not payload.char or len(payload.char) != 1:
        raise HTTPException(status_code=400, detail="char must be a single character")
    cp = payload.codepoint if payload.codepoint is not None else ord(payload.char)
    f = glyph_file_for_cp(cp)

    # If user cleared all strokes, delete the glyph record
    if not payload.strokes and not payload.contours:
        if f.exists():
            f.unlink()
        for png in DATASET_DIR.glob(f"U{cp:04X}_*.png"):
            png.unlink(missing_ok=True)
        return {"saved": False, "deleted": True, "codepoint": cp, "char": payload.char}

    # Compute artifact-free unioned vector shapes (outer + holes) from raw strokes
    shapes = strokes_to_shapes(payload.strokes) if payload.strokes else []
    if not shapes and payload.contours:
        shapes = [{"outer": poly, "holes": []} for poly in payload.contours if len(poly) >= 3]

    if not shapes:
        if f.exists():
            f.unlink()
        for png in DATASET_DIR.glob(f"U{cp:04X}_*.png"):
            png.unlink(missing_ok=True)
        return {"saved": False, "deleted": True, "codepoint": cp, "char": payload.char}

    clean_svg_path = shapes_to_svg_path(shapes)

    record = {
        "char": payload.char,
        "codepoint": cp,
        "strokes": payload.strokes,
        "shapes": shapes,
        "svg_path": clean_svg_path,
        "brush": payload.brush,
        "updated_at": time.time(),
    }
    f.write_text(json.dumps(record, ensure_ascii=False), "utf-8")

    # Silently render clean 512x512 black-on-white PNG dataset image for future AI training / export
    safe_char_tag = payload.char if payload.char.isalnum() else f"cp{cp:04X}"
    png_path = DATASET_DIR / f"U{cp:04X}_{safe_char_tag}.png"
    try:
        render_dataset_png_from_shapes(shapes, png_path, size=512)
    except Exception:
        pass

    return {
        "saved": True,
        "codepoint": cp,
        "char": payload.char,
        "svg_path": clean_svg_path,
        "updated_at": record["updated_at"],
        "total_saved": len(list(GLYPHS_DIR.glob("U*.json"))),
    }


@app.delete("/api/glyph/{codepoint}")
def api_delete_glyph(codepoint: int) -> dict[str, Any]:
    f = glyph_file_for_cp(codepoint)
    existed = f.exists()
    if existed:
        f.unlink()
    for png in DATASET_DIR.glob(f"U{codepoint:04X}_*.png"):
        png.unlink(missing_ok=True)
    return {"deleted": existed, "codepoint": codepoint}


@app.post("/api/meta")
def api_update_meta(payload: UpdateMetaPayload) -> dict[str, Any]:
    meta = load_meta()
    if payload.font_name is not None:
        meta["font_name"] = payload.font_name.strip() or "SheylaHand"
    if payload.custom_text is not None:
        meta["custom_text"] = payload.custom_text
    if payload.preview_text is not None:
        meta["preview_text"] = payload.preview_text
    if payload.build_options is not None:
        opts = meta.get("build_options", {})
        opts.update(payload.build_options)
        meta["build_options"] = opts
    save_meta(meta)
    return {"ok": True, "meta": meta}


@app.post("/api/build")
def api_build_font(payload: BuildFontPayload) -> dict[str, Any]:
    records: list[dict[str, Any]] = []
    for f in sorted(GLYPHS_DIR.glob("U*.json")):
        try:
            rec = json.loads(f.read_text("utf-8"))
            if rec.get("strokes") or rec.get("shapes") or rec.get("contours"):
                records.append(rec)
        except Exception:
            continue

    if not records:
        raise HTTPException(status_code=400, detail="还没有写任何字哦，先在画布上写几个字吧！")

    font_name = payload.font_name.strip() or "SheylaHand"
    safe_file_stem = sanitize_ps_name(font_name)
    t0 = time.time()

    if payload.mode == "pure":
        out_path = OUTPUT_DIR / f"{safe_file_stem}-Pure.ttf"
        info = build_pure_ttf(
            records,
            out_path=out_path,
            font_name=font_name,
            latin_scale=payload.latin_scale,
            cjk_scale=payload.cjk_scale,
            baseline_offset=payload.baseline_offset,
            letter_spacing=payload.letter_spacing,
        )
    else:
        base_path = (BASE_FONTS_DIR / payload.base_font).resolve()
        if (base_path.parent != BASE_FONTS_DIR or base_path.suffix != ".ttf"
                or not base_path.is_file() or payload.base_font != base_path.name):
            raise HTTPException(status_code=404, detail="找不到指定的本地底库，请选择纯亲笔模式。")
        out_path = OUTPUT_DIR / f"{safe_file_stem}.ttf"
        info = build_merged_ttf(
            records,
            base_font_path=base_path,
            out_path=out_path,
            font_name=font_name,
            latin_scale=payload.latin_scale,
            cjk_scale=payload.cjk_scale,
            baseline_offset=payload.baseline_offset,
            letter_spacing=payload.letter_spacing,
        )

    elapsed = round(time.time() - t0, 2)
    version_ts = int(time.time())
    info["elapsed_sec"] = elapsed
    info["font_name"] = font_name
    info["mode"] = payload.mode
    info["version_ts"] = version_ts
    info["download_url"] = f"/output/{out_path.name}?v={version_ts}"
    info["mobileconfig_url"] = (
        f"/api/mobileconfig?file={out_path.name}&name={font_name}&v={version_ts}"
    )

    meta = load_meta()
    meta["font_name"] = font_name
    meta["build_options"] = payload.model_dump()
    meta["last_build"] = info
    save_meta(meta)

    return {"ok": True, "build": info}


@app.get("/api/mobileconfig")
def api_mobileconfig(
    file: str = Query(...),
    name: str = Query("SheylaHand"),
) -> Response:
    safe_name = Path(file).name
    ttf_path = OUTPUT_DIR / safe_name
    if not ttf_path.exists():
        raise HTTPException(status_code=404, detail="字体文件不存在，请先点击生成字体")
    xml_bytes = generate_ios_mobileconfig(ttf_path, name)
    filename = f"{sanitize_ps_name(name)}.mobileconfig"
    return Response(
        content=xml_bytes,
        media_type="application/x-apple-aspen-config",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.post("/api/reveal-in-finder")
def api_reveal_in_finder() -> dict[str, Any]:
    try:
        subprocess.Popen(["open", str(OUTPUT_DIR)])
        return {"ok": True, "path": str(OUTPUT_DIR)}
    except Exception as e:
        return {"ok": False, "error": str(e)}


@app.get("/output/{filename}")
def serve_output_font(filename: str) -> FileResponse:
    safe = Path(filename).name
    target = OUTPUT_DIR / safe
    if not target.exists():
        raise HTTPException(status_code=404, detail="Font not found")
    return FileResponse(
        path=target,
        media_type="font/ttf",
        filename=safe,
        headers={"Cache-Control": "no-store"},
    )


@app.get("/")
def serve_index() -> FileResponse:
    return FileResponse(
        path=STATIC_DIR / "index.html",
        headers={"Cache-Control": "no-store"},
    )


app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


if __name__ == "__main__":
    import uvicorn

    lan = get_lan_ip()
    print(f"\n✨ iPad 手写造字工坊已启动！")
    print(f"   💻 Mac 打开:  http://127.0.0.1:{PORT}")
    print(f"   📱 iPad 打开: http://{lan}:{PORT}")
    print(f"   📂 字稿存储:  {DATA_DIR}")
    print(f"   📦 字体导出:  {OUTPUT_DIR}\n")
    uvicorn.run(app, host="0.0.0.0", port=PORT, log_level="warning")
