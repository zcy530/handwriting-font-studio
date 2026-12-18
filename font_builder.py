"""
Vector stroke -> TrueType (.ttf) font builder + dataset PNG renderer + iPad .mobileconfig profile builder.
Uses Google Skia PathOps (skia-pathops) for clean boolean union of overlapping strokes
and fontTools (Cu2QuPen + TTGlyphPen) for crisp TrueType quadratic curves.
"""

from __future__ import annotations

import copy
import math
import plistlib
import re
import time
import unicodedata
import uuid
from pathlib import Path
from typing import Any

import pathops
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.cu2quPen import Cu2QuPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont
from PIL import Image, ImageDraw
from shapely.geometry import Point, Polygon
from shapely.ops import unary_union

# Logical iPad canvas dimensions (matches frontend 600x600 space)
CANVAS_SIZE = 600.0
UPM = 1000
ASCENDER = 880
DESCENDER = -120

# Exact mapping matching LXGWWenKai-Regular.ttf metrics:
#   canvas_x 50..550  -> font_x 0..1000   (center 300 -> 500)
#   canvas_y 50..550  -> font_y 880..-120 (center 300 -> 380, baseline y=490 -> font_y=0)
#   capHeight y=135 -> font_y=710, xHeight y=250 -> font_y=480, descender y=580 -> font_y=-180
FULLWIDTH_PUNCTUATION = set(
    "，。！？、；：“”‘’（）【】《》—…·～￥「」『』〈〉〔〕—―"
)
NARROW_LATIN = set("iIlj1!.,:;'|()[]{}`")


def is_fullwidth_char(ch: str) -> bool:
    if not ch:
        return True
    if ch in FULLWIDTH_PUNCTUATION:
        return True
    cp = ord(ch)
    if (
        0x2E80 <= cp <= 0x9FFF
        or 0xF900 <= cp <= 0xFAFF
        or 0xFE30 <= cp <= 0xFE4F
        or 0xFF00 <= cp <= 0xFFEF
        or 0x20000 <= cp <= 0x2FA1F
    ):
        return True
    ea = unicodedata.east_asian_width(ch)
    return ea in ("W", "F")


def sanitize_ps_name(name: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9\-]", "", name)
    return cleaned[:40] if cleaned else "MyHandwritingFont"


def canvas_to_font_xy(cx: float, cy: float) -> tuple[float, float]:
    fx = (cx - 50.0) * 2.0
    fy = 980.0 - cy * 2.0
    return fx, fy


def stroke_points_to_circles(
    raw_points: list[list[float]], brush: dict[str, Any]
) -> list[tuple[float, float, float]]:
    """Convert raw (x, y, pressure) stroke points into smooth (x, y, radius) nib samples."""
    if not raw_points:
        return []

    size = float(brush.get("size", 22))
    thinning = float(brush.get("thinning", 0.42))
    streamline = float(brush.get("streamline", 0.48))
    preset = str(brush.get("preset", "fountain"))

    # Floor Apple Pencil's ultra-light touchdown value (0.08) so stroke starts stay lush and full
    min_p_floor = 0.16 if preset == "calligraphy" else 0.30
    alpha = 1.0 - streamline * 0.68

    sx = float(raw_points[0][0])
    sy = float(raw_points[0][1])
    sp = max(min_p_floor, float(raw_points[0][2] if len(raw_points[0]) > 2 else 0.5))

    pts: list[tuple[float, float, float, float]] = [(sx, sy, sp, 0.0)]
    total_len = 0.0

    for i in range(1, len(raw_points)):
        rx = float(raw_points[i][0])
        ry = float(raw_points[i][1])
        rp = max(min_p_floor, float(raw_points[i][2] if len(raw_points[i]) > 2 else 0.5))
        sx += (rx - sx) * alpha
        sy += (ry - sy) * alpha
        sp += (rp - sp) * 0.25

        px, py, _, _ = pts[-1]
        d = math.hypot(sx - px, sy - py)
        if d >= 2.8 or i == len(raw_points) - 1:
            total_len += d
            pts.append((sx, sy, sp, total_len))

    circles: list[tuple[float, float, float]] = []
    for x, y, p, dist in pts:
        p_clamped = max(0.10, min(1.0, p))
        r = (size * 0.5) * (1.0 - thinning * (0.58 - p_clamped))
        if preset == "calligraphy" and total_len > 20.0:
            t_end = min(1.0, (total_len - dist) / 22.0)
            r *= 0.62 + 0.38 * math.sin(t_end * math.pi * 0.5)
        r = max(2.2, min(size * 0.9, r))
        circles.append((x, y, r))

    return circles


def _capsule_polygon(
    x0: float, y0: float, r0: float, x1: float, y1: float, r1: float, arc_steps: int = 8
) -> Polygon:
    """Exact convex hull of two circles (x0, y0, r0) and (x1, y1, r1)."""
    dx = x1 - x0
    dy = y1 - y0
    d = math.hypot(dx, dy)
    if d <= abs(r1 - r0) + 1e-4:
        cx, cy, r = (x0, y0, r0) if r0 >= r1 else (x1, y1, r1)
        return Polygon(
            [
                (cx + r * math.cos(2.0 * math.pi * k / 20), cy + r * math.sin(2.0 * math.pi * k / 20))
                for k in range(20)
            ]
        )

    theta = math.atan2(dy, dx)
    cos_a = max(-1.0, min(1.0, (r0 - r1) / d))
    alpha = math.acos(cos_a)

    pts: list[tuple[float, float]] = []
    a0_start = theta + alpha
    a0_end = theta + 2.0 * math.pi - alpha
    for k in range(arc_steps + 1):
        ang = a0_start + (a0_end - a0_start) * (k / arc_steps)
        pts.append((x0 + r0 * math.cos(ang), y0 + r0 * math.sin(ang)))

    a1_start = theta - alpha
    a1_end = theta + alpha
    for k in range(arc_steps + 1):
        ang = a1_start + (a1_end - a1_start) * (k / arc_steps)
        pts.append((x1 + r1 * math.cos(ang), y1 + r1 * math.sin(ang)))

    return Polygon(pts)


def strokes_to_shapes(strokes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """
    Union all strokes into clean, non-self-intersecting polygon shapes (outer + holes) in 600x600 canvas space.
    """
    polys: list[Polygon] = []
    for s in strokes:
        raw_pts = s.get("points") or []
        brush = s.get("brush") or {}
        circles = stroke_points_to_circles(raw_pts, brush)
        if not circles:
            continue
        if len(circles) == 1:
            x0, y0, r0 = circles[0]
            polys.append(Point(x0, y0).buffer(r0, quad_segs=8))
        else:
            for i in range(len(circles) - 1):
                p = _capsule_polygon(*circles[i], *circles[i + 1], arc_steps=8)
                if p.is_valid and not p.is_empty:
                    polys.append(p)

    if not polys:
        return []

    merged = unary_union(polys)
    if merged.is_empty:
        return []

    merged = merged.simplify(0.45, preserve_topology=True)
    geoms = list(merged.geoms) if hasattr(merged, "geoms") else [merged]

    shapes: list[dict[str, Any]] = []
    for g in geoms:
        if not isinstance(g, Polygon) or g.is_empty or g.area < 4.0:
            continue
        ext_coords = [[round(float(x), 2), round(float(y), 2)] for x, y in list(g.exterior.coords)[:-1]]
        if len(ext_coords) < 3:
            continue
        holes = []
        for interior in g.interiors:
            h_coords = [[round(float(x), 2), round(float(y), 2)] for x, y in list(interior.coords)[:-1]]
            if len(h_coords) >= 3:
                holes.append(h_coords)
        shapes.append({"outer": ext_coords, "holes": holes})

    return shapes


def _ring_to_svg_d(ring: list[list[float]]) -> str:
    n = len(ring)
    if n < 3:
        return ""
    sx = (ring[-1][0] + ring[0][0]) * 0.5
    sy = (ring[-1][1] + ring[0][1]) * 0.5
    parts = [f"M {sx:.1f} {sy:.1f}"]
    for i in range(n):
        cx, cy = ring[i]
        nx, ny = ring[(i + 1) % n]
        mx = (cx + nx) * 0.5
        my = (cy + ny) * 0.5
        parts.append(f"Q {cx:.1f} {cy:.1f} {mx:.1f} {my:.1f}")
    parts.append("Z")
    return " ".join(parts)


def shapes_to_svg_path(shapes: list[dict[str, Any]]) -> str:
    parts: list[str] = []
    for sh in shapes:
        d_outer = _ring_to_svg_d(sh.get("outer") or [])
        if d_outer:
            parts.append(d_outer)
        for hole in sh.get("holes") or []:
            d_hole = _ring_to_svg_d(hole)
            if d_hole:
                parts.append(d_hole)
    return " ".join(parts)


def _add_smooth_ring_to_pen(pen: Any, pts: list[tuple[float, float]]) -> bool:
    """Draw a closed ring as a C1-smooth quadratic Bézier spline onto a pathops pen."""
    clean: list[tuple[float, float]] = []
    for x, y in pts:
        if not clean or math.hypot(x - clean[-1][0], y - clean[-1][1]) > 0.35:
            clean.append((float(x), float(y)))
    if len(clean) >= 2 and math.hypot(clean[0][0] - clean[-1][0], clean[0][1] - clean[-1][1]) <= 0.35:
        clean.pop()
    if len(clean) < 3:
        return False

    n = len(clean)
    start_x = (clean[-1][0] + clean[0][0]) * 0.5
    start_y = (clean[-1][1] + clean[0][1]) * 0.5
    pen.moveTo((start_x, start_y))
    for i in range(n):
        cx, cy = clean[i]
        nx, ny = clean[(i + 1) % n]
        mx = (cx + nx) * 0.5
        my = (cy + ny) * 0.5
        pen.qCurveTo((cx, cy), (mx, my))
    pen.closePath()
    return True


def _extract_shapes_from_record(rec: dict[str, Any]) -> list[dict[str, Any]]:
    """Prefer clean shapes computed from raw strokes; fall back to stored shapes/contours."""
    strokes = rec.get("strokes") or []
    if strokes and any(len(s.get("points") or []) >= 1 for s in strokes):
        shapes = strokes_to_shapes(strokes)
        if shapes:
            return shapes

    shapes_field = rec.get("shapes")
    if shapes_field:
        return shapes_field
    contours = rec.get("contours") or []
    return [{"outer": poly, "holes": []} for poly in contours if len(poly) >= 3]


def _build_glyph_path_and_metrics(
    ch: str,
    shapes_canvas: list[dict[str, Any]],
    latin_scale: float = 1.0,
    cjk_scale: float = 1.0,
    baseline_offset: float = 0.0,
    letter_spacing: float = 0.0,
) -> tuple[pathops.Path | None, int, int]:
    """
    Build a clean CW-outer / CCW-hole pathops.Path in font coordinates,
    and compute (advance_width, lsb).
    """
    fullwidth = is_fullwidth_char(ch)
    if not shapes_canvas:
        return None, 1000 if fullwidth else 400, 0

    raw_shapes: list[dict[str, Any]] = []
    min_x, max_x = float("inf"), float("-inf")
    for sh in shapes_canvas:
        outer = [canvas_to_font_xy(float(pt[0]), float(pt[1])) for pt in (sh.get("outer") or [])]
        if len(outer) < 3:
            continue
        for fx, _ in outer:
            min_x = min(min_x, fx)
            max_x = max(max_x, fx)
        holes = [
            [canvas_to_font_xy(float(pt[0]), float(pt[1])) for pt in h]
            for h in (sh.get("holes") or [])
            if len(h) >= 3
        ]
        raw_shapes.append({"outer": outer, "holes": holes})

    if not raw_shapes or min_x == float("inf"):
        return None, 1000 if fullwidth else 400, 0

    t_min_x, t_max_x = float("inf"), float("-inf")
    transformed: list[dict[str, Any]] = []

    if fullwidth:
        cx0, cy0 = 500.0, 380.0
        for sh in raw_shapes:
            to = [
                (
                    cx0 + (x - cx0) * cjk_scale + letter_spacing * 0.5,
                    cy0 + (y - cy0) * cjk_scale + baseline_offset,
                )
                for x, y in sh["outer"]
            ]
            for x, _ in to:
                t_min_x = min(t_min_x, x)
                t_max_x = max(t_max_x, x)
            th = [
                [
                    (
                        cx0 + (x - cx0) * cjk_scale + letter_spacing * 0.5,
                        cy0 + (y - cy0) * cjk_scale + baseline_offset,
                    )
                    for x, y in h
                ]
                for h in sh["holes"]
            ]
            transformed.append({"outer": to, "holes": th})

        advance_width = max(300, int(round(1000 + letter_spacing)))
        shift_x = 0.0
        if ch not in FULLWIDTH_PUNCTUATION:
            if t_min_x < -40:
                shift_x = 20.0 - t_min_x
            elif t_max_x > advance_width + 40:
                shift_x = (advance_width - 20.0) - t_max_x
    else:
        cx0 = (min_x + max_x) * 0.5
        for sh in raw_shapes:
            to = [((x - cx0) * latin_scale, y * latin_scale + baseline_offset) for x, y in sh["outer"]]
            for x, _ in to:
                t_min_x = min(t_min_x, x)
                t_max_x = max(t_max_x, x)
            th = [
                [((x - cx0) * latin_scale, y * latin_scale + baseline_offset) for x, y in h]
                for h in sh["holes"]
            ]
            transformed.append({"outer": to, "holes": th})

        glyph_w = max(40.0, t_max_x - t_min_x)
        base_sb = 42.0 if ch in NARROW_LATIN else 56.0
        if ch.isdigit():
            base_sb = 58.0
        lsb_target = max(16.0, base_sb + letter_spacing * 0.5)
        rsb_target = max(16.0, base_sb + letter_spacing * 0.5)
        shift_x = lsb_target - t_min_x
        advance_width = max(180, int(round(glyph_w + lsb_target + rsb_target)))

    shape_paths: list[pathops.Path] = []
    for sh in transformed:
        outer_p = pathops.Path()
        if not _add_smooth_ring_to_pen(outer_p.getPen(), [(x + shift_x, y) for x, y in sh["outer"]]):
            continue
        if sh["holes"]:
            hole_paths: list[pathops.Path] = []
            for h in sh["holes"]:
                hp = pathops.Path()
                if _add_smooth_ring_to_pen(hp.getPen(), [(x + shift_x, y) for x, y in h]):
                    hole_paths.append(hp)
            if hole_paths:
                diff_p = pathops.Path()
                pathops.difference([outer_p], hole_paths, diff_p.getPen())
                shape_paths.append(diff_p)
                continue
        shape_paths.append(outer_p)

    if not shape_paths:
        return None, advance_width, 0

    merged = pathops.Path()
    if len(shape_paths) == 1:
        merged = shape_paths[0]
    else:
        try:
            pathops.union(shape_paths, merged.getPen())
        except Exception:
            pen = merged.getPen()
            for sp in shape_paths:
                sp.draw(pen)

    try:
        merged.simplify(fix_winding=True, clockwise=True)
    except Exception:
        pass

    bounds = merged.bounds
    lsb = int(round(bounds[0])) if bounds is not None else 0
    return merged, advance_width, lsb


def _path_to_tt_glyph(path: pathops.Path) -> Any:
    tt_pen = TTGlyphPen(None)
    cu2qu = Cu2QuPen(tt_pen, max_err=1.2, reverse_direction=False)
    path.draw(cu2qu)
    return tt_pen.glyph()


def render_dataset_png_from_shapes(
    shapes_canvas: list[dict[str, Any]], out_path: Path, size: int = 512
) -> None:
    """Render a crisp supersampled black-on-white square PNG (exteriors black, holes white)."""
    scale = 2
    hi = size * scale
    ratio = hi / CANVAS_SIZE
    img = Image.new("L", (hi, hi), 255)
    draw = ImageDraw.Draw(img)
    for sh in shapes_canvas:
        outer = sh.get("outer") or []
        if len(outer) >= 3:
            draw.polygon([(float(x) * ratio, float(y) * ratio) for x, y in outer], fill=0)
        for hole in sh.get("holes") or []:
            if len(hole) >= 3:
                draw.polygon([(float(x) * ratio, float(y) * ratio) for x, y in hole], fill=255)
    final = img.resize((size, size), Image.Resampling.LANCZOS)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    final.save(out_path, format="PNG", optimize=True)


def render_dataset_png(contours_canvas: list[list[list[float]]], out_path: Path, size: int = 512) -> None:
    shapes = [{"outer": poly, "holes": []} for poly in contours_canvas if len(poly) >= 3]
    render_dataset_png_from_shapes(shapes, out_path, size=size)


def _update_name_table(tt: TTFont, family_name: str, style_name: str = "Regular") -> None:
    ps_name = sanitize_ps_name(f"{family_name}-{style_name}")
    version_str = f"Version 1.{int(time.time()) % 100000}"
    unique_id = f"{ps_name}-{int(time.time())}"
    full_name = f"{family_name} {style_name}" if style_name != "Regular" else family_name

    name_table = tt["name"]
    name_table.names = []

    records = {
        0: f"Created by {family_name} with iPad Handwriting Font Studio (base fallback: SIL OFL 1.1)",
        1: family_name,
        2: style_name,
        3: unique_id,
        4: full_name,
        5: version_str,
        6: ps_name,
        16: family_name,
        17: style_name,
    }
    # Windows Unicode BMP (platformID=3, platEncID=1, langID=0x0409 English & 0x0804 Zh-CN)
    for name_id, text in records.items():
        name_table.setName(text, name_id, 3, 1, 0x0409)
        name_table.setName(text, name_id, 3, 1, 0x0804)
        # macOS Roman (only ASCII safe)
        ascii_text = text.encode("ascii", "ignore").decode("ascii").strip() or ps_name
        name_table.setName(ascii_text, name_id, 1, 0, 0)


def build_pure_ttf(
    glyph_records: list[dict[str, Any]],
    out_path: Path,
    font_name: str = "SheylaHand",
    latin_scale: float = 1.0,
    cjk_scale: float = 1.0,
    baseline_offset: float = 0.0,
    letter_spacing: float = 0.0,
) -> dict[str, Any]:
    """Build a standalone lightweight TrueType font containing ONLY user-written glyphs."""
    fb = FontBuilder(UPM, isTTF=True)

    glyph_order = [".notdef", "space", "uni3000"]
    cmap: dict[int, str] = {0x0020: "space", 0x3000: "uni3000"}
    glyf_map: dict[str, Any] = {}
    metrics: dict[str, tuple[int, int]] = {
        ".notdef": (600, 60),
        "space": (360, 0),
        "uni3000": (1000, 0),
    }

    # Build clean .notdef box
    notdef_pen = TTGlyphPen(None)
    notdef_pen.moveTo((60, 0))
    notdef_pen.lineTo((60, 700))
    notdef_pen.lineTo((540, 700))
    notdef_pen.lineTo((540, 0))
    notdef_pen.closePath()
    notdef_pen.moveTo((120, 60))
    notdef_pen.lineTo((480, 60))
    notdef_pen.lineTo((480, 640))
    notdef_pen.lineTo((120, 640))
    notdef_pen.closePath()
    glyf_map[".notdef"] = notdef_pen.glyph()

    empty_pen = TTGlyphPen(None)
    glyf_map["space"] = empty_pen.glyph()
    glyf_map["uni3000"] = copy.deepcopy(glyf_map["space"])

    written_count = 0
    for rec in glyph_records:
        ch = rec.get("char", "")
        shapes = _extract_shapes_from_record(rec)
        if not ch or not shapes:
            continue
        cp = ord(ch)
        if cp in (0x0020, 0x3000):
            continue
        gn = f"uni{cp:04X}" if cp <= 0xFFFF else f"u{cp:05X}"
        path, adv, lsb = _build_glyph_path_and_metrics(
            ch,
            shapes,
            latin_scale=latin_scale,
            cjk_scale=cjk_scale,
            baseline_offset=baseline_offset,
            letter_spacing=letter_spacing,
        )
        if path is None:
            continue
        tt_glyph = _path_to_tt_glyph(path)
        if gn not in glyf_map:
            glyph_order.append(gn)
        glyf_map[gn] = tt_glyph
        metrics[gn] = (adv, lsb)
        cmap[cp] = gn
        written_count += 1

    fb.setupGlyphOrder(glyph_order)
    fb.setupCharacterMap(cmap)
    fb.setupGlyf(glyf_map)
    fb.setupHorizontalMetrics(metrics)
    fb.setupHorizontalHeader(ascent=928, descent=-256)

    ps_name = sanitize_ps_name(f"{font_name}-Regular")
    fb.setupNameTable(
        {
            "familyName": font_name,
            "styleName": "Regular",
            "uniqueFontIdentifier": f"{ps_name}-{int(time.time())}",
            "fullName": font_name,
            "version": f"Version 1.{int(time.time()) % 10000}",
            "psName": ps_name,
        }
    )
    fb.setupOS2(
        sTypoAscender=ASCENDER,
        sTypoDescender=DESCENDER,
        usWinAscent=928,
        usWinDescent=256,
        sxHeight=480,
        sCapHeight=710,
    )
    fb.setupPost()

    out_path.parent.mkdir(parents=True, exist_ok=True)
    fb.save(str(out_path))
    return {
        "path": str(out_path),
        "filename": out_path.name,
        "written_glyphs": written_count,
        "total_glyphs": len(glyph_order),
        "size_bytes": out_path.stat().st_size,
    }


def build_merged_ttf(
    glyph_records: list[dict[str, Any]],
    base_font_path: Path,
    out_path: Path,
    font_name: str = "SheylaHand",
    latin_scale: float = 1.0,
    cjk_scale: float = 1.0,
    baseline_offset: float = 0.0,
    letter_spacing: float = 0.0,
) -> dict[str, Any]:
    """
    Merge user-written glyphs into an open-source TrueType fallback font (e.g. LXGWWenKai-Regular.ttf).
    All user-written characters overwrite the base font glyphs seamlessly, while unwritten CJK chars
    fall back gracefully to the open-source handwriting base font.
    """
    tt = TTFont(str(base_font_path), lazy=True)
    if "glyf" not in tt:
        raise ValueError(f"Base font {base_font_path.name} is not a TrueType (.ttf) outline font.")

    # Force load mutable tables
    glyf = tt["glyf"]
    hmtx = tt["hmtx"]
    cmap_table = tt["cmap"]
    best_cmap = tt.getBestCmap() or {}
    glyph_order = list(tt.getGlyphOrder())
    has_vmtx = "vmtx" in tt
    vmtx = tt["vmtx"] if has_vmtx else None
    upm = tt["head"].unitsPerEm
    upm_ratio = upm / float(UPM)

    replaced_count = 0
    added_count = 0
    replaced_gnames: set[str] = set()

    for rec in glyph_records:
        ch = rec.get("char", "")
        shapes = _extract_shapes_from_record(rec)
        if not ch or not shapes:
            continue
        cp = ord(ch)
        if cp in (0x0020, 0x3000):
            continue

        path, adv, lsb = _build_glyph_path_and_metrics(
            ch,
            shapes,
            latin_scale=latin_scale,
            cjk_scale=cjk_scale,
            baseline_offset=baseline_offset,
            letter_spacing=letter_spacing,
        )
        if path is None:
            continue

        # If base font has non-1000 UPM, scale path cleanly
        if abs(upm_ratio - 1.0) > 1e-4:
            scaled = pathops.Path()
            from fontTools.pens.transformPen import TransformPen

            tp = TransformPen(scaled.getPen(), (upm_ratio, 0, 0, upm_ratio, 0, 0))
            path.draw(tp)
            path = scaled
            adv = int(round(adv * upm_ratio))
            lsb = int(round(lsb * upm_ratio))

        tt_glyph = _path_to_tt_glyph(path)
        tt_glyph.recalcBounds(glyf)

        existing_gn = best_cmap.get(cp)
        if existing_gn and existing_gn in glyf:
            gn = existing_gn
            glyf[gn] = tt_glyph
            hmtx[gn] = (adv, lsb)
            replaced_count += 1
            replaced_gnames.add(gn)
        else:
            gn = f"uni{cp:04X}" if cp <= 0xFFFF else f"u{cp:05X}"
            if gn not in glyf:
                glyph_order.append(gn)
            glyf[gn] = tt_glyph
            hmtx[gn] = (adv, lsb)
            if has_vmtx and vmtx is not None:
                vmtx[gn] = (int(round(upm)), int(round(upm * 0.88)))
            for sub in cmap_table.tables:
                if sub.isUnicode():
                    if sub.format == 4 and cp > 0xFFFF:
                        continue
                    sub.cmap[cp] = gn
            best_cmap[cp] = gn
            added_count += 1
            replaced_gnames.add(gn)

    if added_count > 0:
        tt.setGlyphOrder(glyph_order)

    # Rename font cleanly so it installs as the user's own personal font without conflicting with base font
    _update_name_table(tt, font_name, "Regular")
    # Bump modified timestamp so macOS/iPadOS refresh caches cleanly
    tt["head"].modified = int(time.time()) + 2082844800

    if "GPOS" in tt and any(ord(r.get("char", " ")) < 128 for r in glyph_records):
        if "kern" in tt:
            del tt["kern"]

    out_path.parent.mkdir(parents=True, exist_ok=True)
    tt.save(str(out_path))
    total_glyphs = len(tt.getGlyphOrder())
    tt.close()

    return {
        "path": str(out_path),
        "filename": out_path.name,
        "written_glyphs": replaced_count + added_count,
        "replaced_glyphs": replaced_count,
        "added_glyphs": added_count,
        "total_glyphs": total_glyphs,
        "size_bytes": out_path.stat().st_size,
    }


def generate_ios_mobileconfig(ttf_path: Path, font_display_name: str) -> bytes:
    """
    Generate an Apple iOS/iPadOS .mobileconfig profile embedding the .ttf font
    so the user can install their custom font system-wide on iPad with one tap in Safari!
    """
    font_bytes = ttf_path.read_bytes()
    profile_uuid = str(uuid.uuid4()).upper()
    payload_uuid = str(uuid.uuid4()).upper()
    safe_id = sanitize_ps_name(font_display_name).lower()

    profile = {
        "PayloadContent": [
            {
                "Font": font_bytes,
                "Name": ttf_path.name,
                "PayloadDescription": f"Install custom handwriting font {font_display_name}",
                "PayloadDisplayName": font_display_name,
                "PayloadIdentifier": f"com.sheyla.handwritingfont.{safe_id}.font.{payload_uuid[:8]}",
                "PayloadType": "com.apple.font",
                "PayloadUUID": payload_uuid,
                "PayloadVersion": 1,
            }
        ],
        "PayloadDescription": f"安装你的专属手写字体「{font_display_name}」到 iPad（安装后可在 GoodNotes、Procreate、剪映、Keynote 中直接使用）",
        "PayloadDisplayName": f"个人手写字体 · {font_display_name}",
        "PayloadIdentifier": f"com.sheyla.handwritingfont.{safe_id}.{profile_uuid[:8]}",
        "PayloadOrganization": "MyFont Studio",
        "PayloadRemovalDisallowed": False,
        "PayloadType": "Configuration",
        "PayloadUUID": profile_uuid,
        "PayloadVersion": 1,
    }
    return plistlib.dumps(profile, fmt=plistlib.FMT_XML)
