#!/usr/bin/env python3
"""
Offline YouTube Studio CSV/ZIP & Audience Comments Analyzer (Python 3 stdlib only).

Reads YouTube Studio exported CSVs or .zip bundles from /mnt/input (read-only host
drop-in dir) or /mnt/artifacts (captured MCP tab artifacts) plus any *.md/*.txt comment
or Advanced Mode snapshots, and writes JSON + Markdown reports to /mnt/out.
"""

from __future__ import annotations

import argparse
import collections
import contextlib
import csv
import io
import json
import re
import statistics
import zipfile

from pathlib import Path
from typing import Any
from typing import Dict
from typing import Iterator
from typing import List
from typing import Optional
from typing import Tuple

STOPWORDS = {
    "the",
    "and",
    "for",
    "with",
    "that",
    "this",
    "from",
    "into",
    "your",
    "how",
    "what",
    "why",
    "when",
    "con",
    "para",
    "como",
    "cómo",
    "sobre",
    "desde",
    "entre",
    "todo",
    "toda",
    "todos",
    "una",
    "uno",
    "unos",
    "las",
    "los",
    "del",
    "que",
    "por",
    "sin",
    "más",
    "mas",
    "mi",
    "tu",
    "en",
    "de",
    "la",
    "el",
    "un",
    "y",
    "o",
    "a",
    "in",
    "of",
    "to",
    "is",
    "vs",
}

IGNORED_CSV_NAMES = (
    "totales.csv",
    "totals.csv",
    "datos del gráfico",
    "datos del grafico",
    "chart data",
)

PREFERRED_TABLE_NAMES = (
    "datos de la tabla",
    "tabla de datos",
    "table data",
)


def normalize_col(name: str) -> str:
    return re.sub(r"\s+", " ", name.strip().lower())


def parse_number(raw: Any) -> Optional[float]:
    if raw is None:
        return None
    s = str(raw).strip()
    if not s or s in {"-", "—", "N/A", "nan"}:
        return None
    s = s.replace("%", "").replace("$", "").replace("€", "").strip()
    if "," in s and "." in s:
        if s.rfind(",") > s.rfind("."):
            s = s.replace(".", "").replace(",", ".")
        else:
            s = s.replace(",", "")
    elif "," in s:
        parts = s.split(",")
        if len(parts) == 2 and len(parts[1]) <= 2:
            s = s.replace(",", ".")
        else:
            s = s.replace(",", "")
    try:
        return float(s)
    except ValueError:
        return None


def parse_duration_seconds(raw: Any) -> Optional[int]:
    if raw is None:
        return None
    s = str(raw).strip()
    if not s or s in {"-", "—"}:
        return None
    if ":" in s:
        parts = s.split(":")
        try:
            nums = [int(float(p)) for p in parts]
        except ValueError:
            return None
        if len(nums) == 3:
            return nums[0] * 3600 + nums[1] * 60 + nums[2]
        if len(nums) == 2:
            return nums[0] * 60 + nums[1]
    val = parse_number(s)
    return int(round(val)) if val is not None else None


def find_column(
    headers: List[str],
    candidates: Tuple[str, ...],
    *,
    allow_substring: bool = True,
) -> Optional[str]:
    norm_map = {normalize_col(h): h for h in headers}
    for cand in candidates:
        if cand in norm_map:
            return norm_map[cand]
    if not allow_substring:
        return None
    for cand in candidates:
        for nh, orig in norm_map.items():
            if cand in nh:
                return orig
    return None


def _is_video_table_headers(headers: List[str]) -> bool:
    has_title = (
        find_column(
            headers,
            ("video title", "título del video", "titulo del video", "title", "título"),
        )
        is not None
    )
    has_views = (
        find_column(
            headers,
            ("views", "vistas", "visualizaciones"),
            allow_substring=False,
        )
        is not None
    )
    return has_title and has_views


def _score_csv_candidate(name: str, headers: List[str]) -> int:
    low = name.lower()
    base = Path(low).name
    if any(bad in base for bad in IGNORED_CSV_NAMES):
        return -100
    score = 0
    if any(pref in base for pref in PREFERRED_TABLE_NAMES):
        score += 50
    if _is_video_table_headers(headers):
        score += 40
    if find_column(headers, ("content", "contenido", "video_id", "video id")) is not None:
        score += 10
    return score


def discover_source() -> Tuple[str, Optional[str]]:
    """Return (path_str, zip_member_or_none) preferring /mnt/input over /mnt/artifacts."""
    candidates: List[Tuple[int, str, Optional[str]]] = []
    for directory in (Path("/mnt/input"), Path("/mnt/artifacts")):
        if not directory.is_dir():
            continue
        for path in sorted(directory.rglob("*")):
            if not path.is_file():
                continue
            suf = path.suffix.lower()
            if suf == ".csv":
                try:
                    with path.open("r", encoding="utf-8-sig", newline="") as f:
                        headers = next(csv.reader(f), [])
                    score = _score_csv_candidate(path.name, headers)
                except Exception:
                    score = -10
                candidates.append((score + (5 if directory.name == "input" else 0), str(path), None))
            elif suf == ".zip":
                try:
                    with zipfile.ZipFile(path, "r") as zf:
                        for info in zf.infolist():
                            if info.is_dir() or not info.filename.lower().endswith(".csv"):
                                continue
                            with zf.open(info, "r") as raw_f:
                                wrapper = io.TextIOWrapper(raw_f, encoding="utf-8-sig", newline="")
                                headers = next(csv.reader(wrapper), [])
                            score = _score_csv_candidate(info.filename, headers)
                            candidates.append(
                                (score + (5 if directory.name == "input" else 0), str(path), info.filename)
                            )
                except Exception:
                    continue

    valid = [c for c in candidates if c[0] > -50]
    if not valid and candidates:
        valid = candidates
    if not valid:
        raise FileNotFoundError("No .csv or .zip file found in /mnt/input or /mnt/artifacts")
    valid.sort(key=lambda item: (-item[0], item[1], item[2] or ""))
    _, path_str, member = valid[0]
    return path_str, member


@contextlib.contextmanager
def open_table_csv(source_path: str, zip_member: Optional[str] = None) -> Iterator[io.TextIOBase]:
    path = Path(source_path)
    if zip_member is not None:
        with zipfile.ZipFile(path, "r") as zf:
            with zf.open(zip_member, "r") as raw_f:
                yield io.TextIOWrapper(raw_f, encoding="utf-8-sig", newline="")
        return
    if path.suffix.lower() == ".zip":
        with zipfile.ZipFile(path, "r") as zf:
            best_member: Optional[str] = None
            best_score = -999
            for info in zf.infolist():
                if info.is_dir() or not info.filename.lower().endswith(".csv"):
                    continue
                with zf.open(info, "r") as raw_f:
                    headers = next(csv.reader(io.TextIOWrapper(raw_f, encoding="utf-8-sig", newline="")), [])
                score = _score_csv_candidate(info.filename, headers)
                if score > best_score:
                    best_score = score
                    best_member = info.filename
            if best_member is None:
                raise ValueError(f"ZIP '{source_path}' contains no CSV entries")
            with zf.open(best_member, "r") as raw_f:
                yield io.TextIOWrapper(raw_f, encoding="utf-8-sig", newline="")
        return
    with path.open("r", encoding="utf-8-sig", newline="") as f:
        yield f


def load_videos(source_path: str, zip_member: Optional[str] = None) -> Tuple[List[Dict[str, Any]], str]:
    with open_table_csv(source_path, zip_member) as f:
        reader = csv.DictReader(f)
        if not reader.fieldnames:
            raise ValueError(f"CSV '{source_path}' has no headers")
        headers = list(reader.fieldnames)

        col_id = find_column(headers, ("content", "contenido", "video_id", "video id"))
        col_title = find_column(headers, ("video title", "título del video", "titulo del video", "title", "título"))
        col_published = find_column(
            headers,
            (
                "video publish time",
                "tiempo de publicación del video",
                "tiempo de publicacion del video",
                "fecha de publicación",
                "published",
            ),
        )
        col_dur = find_column(headers, ("duration", "duración", "duracion", "duration_min"))
        # Use allow_substring=False for short tokens that also appear inside unrelated headers
        # (e.g. "duración promedio de vistas", "suscriptores perdidos", "no me gusta").
        col_views = find_column(headers, ("views", "vistas", "visualizaciones"), allow_substring=False)
        if col_views is None:
            col_views = find_column(headers, ("views", "visualizaciones"))
        col_imp = find_column(headers, ("impressions", "impresiones de miniaturas", "impresiones"))
        col_ctr = find_column(
            headers,
            (
                "impressions click-through rate (%)",
                "tasa de clics de las miniaturas (%)",
                "porcentaje de clics de las impresiones (%)",
                "impressions click-through rate",
                "ctr_pct",
                "ctr",
            ),
        )
        col_ret_pct = find_column(
            headers,
            (
                "average percentage viewed (%)",
                "porcentaje promedio reproducido (%)",
                "porcentaje medio visto (%)",
                "retención (%)",
                "avg_retention_pct",
                "retention",
            ),
        )
        col_avg_dur = find_column(
            headers,
            (
                "average view duration",
                "duración promedio de vistas",
                "duracion promedio de vistas",
                "duración media de visualización",
                "duracion media de visualizacion",
            ),
        )
        col_watch = find_column(
            headers,
            (
                "watch time (hours)",
                "horas de reproducción",
                "horas de reproduccion",
                "tiempo de visualización (horas)",
                "tiempo de visualizacion (horas)",
            ),
        )
        col_subs = find_column(headers, ("subscribers", "suscriptores", "subs_gained", "subs"), allow_substring=False)
        col_subs_gained = find_column(headers, ("subscribers gained", "suscriptores obtenidos"), allow_substring=False)
        col_subs_lost = find_column(headers, ("subscribers lost", "suscriptores perdidos"), allow_substring=False)
        col_engaged = find_column(headers, ("engaged views", "vistas interesadas"), allow_substring=False)
        col_stayed = find_column(headers, ("stayed to watch (%)", "se quedaron para mirar (%)"))
        col_likes = find_column(headers, ("likes", "me gusta"), allow_substring=False)
        col_dislikes = find_column(headers, ("dislikes", "no me gusta"), allow_substring=False)
        col_like_ratio = find_column(headers, ("likes (vs. dislikes) (%)", "me gusta (vs. no me gusta) (%)"))
        col_comments = find_column(
            headers, ("comments added", "comentarios agregados", "comments", "comentarios"), allow_substring=False
        )
        col_shares = find_column(headers, ("shares", "elementos compartidos", "compartidos"), allow_substring=False)
        col_topic = find_column(headers, ("topic", "tema", "category"))

        videos: List[Dict[str, Any]] = []
        for idx, row in enumerate(reader, start=1):
            id_val = (row.get(col_id) or "").strip() if col_id else ""
            title_val = (row.get(col_title) or "").strip() if col_title else ""
            if id_val.lower() in {"total", "totales"} or title_val.lower() in {"total", "totales"}:
                continue
            views = parse_number(row.get(col_views)) if col_views else None
            if views is None and not title_val and not id_val:
                continue

            dur_sec = parse_duration_seconds(row.get(col_dur)) if col_dur else None
            if (
                col_dur
                and normalize_col(col_dur) == "duration_min"
                and dur_sec is not None
                and ":" not in str(row.get(col_dur) or "")
            ):
                dur_sec *= 60

            avg_view_sec = parse_duration_seconds(row.get(col_avg_dur)) if col_avg_dur else None
            ret_pct = parse_number(row.get(col_ret_pct)) if col_ret_pct else None
            if ret_pct is None and dur_sec and avg_view_sec and dur_sec > 0:
                ret_pct = min(100.0, (avg_view_sec * 100.0) / dur_sec)

            imp = parse_number(row.get(col_imp)) if col_imp else None
            ctr = parse_number(row.get(col_ctr)) if col_ctr else None
            if ctr is None and imp and views and imp > 0:
                ctr = (views * 100.0) / imp

            subs_gained_val = parse_number(row.get(col_subs_gained)) if col_subs_gained else None
            subs_lost_val = parse_number(row.get(col_subs_lost)) if col_subs_lost else None
            subs_net_val = parse_number(row.get(col_subs)) if col_subs else None
            if subs_net_val is None:
                if subs_gained_val is not None or subs_lost_val is not None:
                    subs_net_val = (subs_gained_val or 0.0) - (subs_lost_val or 0.0)
                else:
                    subs_net_val = 0.0

            watch_hrs = parse_number(row.get(col_watch)) if col_watch else None
            engaged_views = parse_number(row.get(col_engaged)) if col_engaged else None
            stayed_pct = parse_number(row.get(col_stayed)) if col_stayed else None
            likes = parse_number(row.get(col_likes)) if col_likes else None
            dislikes = parse_number(row.get(col_dislikes)) if col_dislikes else None
            like_ratio = parse_number(row.get(col_like_ratio)) if col_like_ratio else None
            comments = parse_number(row.get(col_comments)) if col_comments else None
            shares = parse_number(row.get(col_shares)) if col_shares else None

            views_num = int(round(views or 0))
            subs_num = int(round(subs_net_val or 0))
            likes_num = int(round(likes or 0))
            comments_num = int(round(comments or 0))
            shares_num = int(round(shares or 0))
            subs_lost_num = int(round(subs_lost_val or 0))
            fmt = "short" if (stayed_pct is not None or (dur_sec is not None and 0 < dur_sec <= 60)) else "long_form"

            videos.append(
                {
                    "id": id_val or f"v{idx:02d}",
                    "title": title_val or id_val or f"Video {idx}",
                    "published": (row.get(col_published) or "").strip() if col_published else None,
                    "format": fmt,
                    "topic": (row.get(col_topic) or "").strip() if col_topic else None,
                    "duration_sec": dur_sec,
                    "avg_view_sec": avg_view_sec,
                    "views": views_num,
                    "engaged_views": int(round(engaged_views)) if engaged_views is not None else None,
                    "stayed_to_watch_pct": round(stayed_pct, 2) if stayed_pct is not None else None,
                    "impressions": int(round(imp or 0)),
                    "ctr_pct": round(ctr, 2) if ctr is not None else None,
                    "retention_pct": round(ret_pct, 2) if ret_pct is not None else None,
                    "watch_hours": round(watch_hrs, 2) if watch_hrs is not None else None,
                    "subs_gained": subs_num,
                    "subs_lost": subs_lost_num,
                    "subs_per_1k_views": round((subs_num * 1000.0) / views_num, 2) if views_num > 0 else 0.0,
                    "likes": likes_num,
                    "dislikes": int(round(dislikes or 0)),
                    "like_ratio_pct": round(like_ratio, 2) if like_ratio is not None else None,
                    "comments": comments_num,
                    "shares": shares_num,
                    "shares_per_1k_views": round((shares_num * 1000.0) / views_num, 2) if views_num > 0 else 0.0,
                    "engagement_rate_pct": round(((likes_num + comments_num + shares_num) * 100.0) / views_num, 2)
                    if views_num > 0
                    else 0.0,
                }
            )
    if not videos:
        raise ValueError(f"No video rows parsed from '{source_path}'")
    display_src = f"{source_path}!{zip_member}" if zip_member else str(source_path)
    return videos, display_src


def bucket_duration(sec: Optional[int]) -> str:
    if sec is None:
        return "unknown"
    if sec == 0:
        return "0s/live"
    if sec <= 60:
        return "<=60s (Short)"
    mins = sec / 60.0
    if mins < 8:
        return "1-8m"
    if mins < 15:
        return "8-15m"
    if mins < 25:
        return "15-25m"
    return "25m+"


def tokenize_title(title: str) -> List[str]:
    clean = re.sub(r"#[a-zA-Z0-9_áéíóúñÁÉÍÓÚÑ-]+", " ", title)
    tokens = re.findall(r"[a-zA-ZáéíóúñÁÉÍÓÚÑ0-9+-]{3,}", clean.lower())
    return [t for t in tokens if t not in STOPWORDS]


def scan_comments(artifacts_dir: Path) -> Dict[str, Any]:
    themes = {
        "wasm": re.compile(r"\bwasm\b|webassembly", re.I),
        "mcp_agents": re.compile(r"\bmcp\b|agente|multi-?tab|pestañ|pesta", re.I),
        "security_isolation": re.compile(r"seguridad|injection|aisla|sandbox|vault|privacidad", re.I),
        "linux_offline": re.compile(r"linux|offline|sin internet|python|alpine", re.I),
        "tutorial_or_part2": re.compile(r"parte 2|paso a paso|tutorial|gu[ií]a|ejemplo", re.I),
    }
    counts = collections.Counter()
    lines_scanned = 0
    if artifacts_dir.is_dir():
        for md in sorted(artifacts_dir.glob("*.md")):
            for line in md.read_text(encoding="utf-8", errors="replace").splitlines():
                if not line.strip():
                    continue
                if "[comment]" in line.lower() or "@" in line or "?" in line or "¿" in line:
                    lines_scanned += 1
                    for k, pat in themes.items():
                        if pat.search(line):
                            counts[k] += 1
    return {
        "comment_lines_scanned": lines_scanned,
        "theme_hits": dict(sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))),
    }


def summarize_segment(items: List[Dict[str, Any]], *, min_impressions_for_ctr: int = 0) -> Dict[str, Any]:
    eligible = [v for v in items if v["views"] > 0]
    base = eligible if eligible else items
    ctrs = [
        v["ctr_pct"]
        for v in base
        if v["ctr_pct"] is not None
        and v["impressions"] >= min_impressions_for_ctr
        and (v["ctr_pct"] > 0 or v["impressions"] >= 100)
    ]
    if not ctrs:
        ctrs = [v["ctr_pct"] for v in base if v["ctr_pct"] is not None]
    rets = [
        v["retention_pct"]
        for v in base
        if v["retention_pct"] is not None and (v["retention_pct"] > 0 or v["views"] > 0)
    ]
    stayed = [v["stayed_to_watch_pct"] for v in base if v["stayed_to_watch_pct"] is not None]

    avg_ctr = statistics.mean(ctrs) if ctrs else 0.0
    med_ctr = statistics.median(ctrs) if ctrs else 0.0
    avg_ret = statistics.mean(rets) if rets else 0.0
    med_ret = statistics.median(rets) if rets else 0.0
    avg_stayed = statistics.mean(stayed) if stayed else None
    med_stayed = statistics.median(stayed) if stayed else None

    quad_counts = collections.Counter()
    segmented: List[Dict[str, Any]] = []
    for v in items:
        c = v["ctr_pct"]
        r = v["retention_pct"]
        hi_c = (c is not None) and (c >= med_ctr)
        hi_r = (r is not None) and (r >= med_ret)
        q = "STAR" if (hi_c and hi_r) else ("HIDDEN_GEM" if hi_r else ("HOOK_FIX" if hi_c else "LOW_FIT"))
        quad_counts[q] += 1
        entry = dict(v)
        entry["segment_quadrant"] = q
        segmented.append(entry)

    total_views = sum(v["views"] for v in items)
    total_impr = sum(v["impressions"] for v in items)
    total_subs = sum(v["subs_gained"] for v in items)
    total_watch = sum((v["watch_hours"] or 0.0) for v in items)
    total_shares = sum(v["shares"] for v in items)
    total_likes = sum(v["likes"] for v in items)
    total_comments = sum(v["comments"] for v in items)

    stars = sorted(
        [v for v in segmented if v["segment_quadrant"] == "STAR"],
        key=lambda v: (-v["views"], -(v["retention_pct"] or 0.0)),
    )
    hidden_gems = sorted(
        [v for v in segmented if v["segment_quadrant"] == "HIDDEN_GEM" and v["views"] >= 10],
        key=lambda v: (-(v["retention_pct"] or 0.0), -v["subs_per_1k_views"], -v["views"]),
    )
    if not hidden_gems:
        hidden_gems = sorted(
            [v for v in segmented if v["segment_quadrant"] == "HIDDEN_GEM"],
            key=lambda v: (-(v["retention_pct"] or 0.0), -v["subs_per_1k_views"]),
        )
    hook_fixes = sorted(
        [v for v in segmented if v["segment_quadrant"] == "HOOK_FIX" and v["views"] >= 10],
        key=lambda v: (-(v["ctr_pct"] or 0.0), -v["views"]),
    )
    top_by_stayed = sorted(
        [v for v in segmented if v["stayed_to_watch_pct"] is not None and v["views"] >= 20],
        key=lambda v: (-(v["stayed_to_watch_pct"] or 0.0), -v["views"]),
    )

    return {
        "count": len(items),
        "total_views": total_views,
        "total_impressions": total_impr,
        "weighted_ctr_pct": round((total_views * 100.0) / total_impr, 2) if total_impr > 0 else None,
        "avg_ctr_pct": round(avg_ctr, 2),
        "median_ctr_pct": round(med_ctr, 2),
        "avg_retention_pct": round(avg_ret, 2),
        "median_retention_pct": round(med_ret, 2),
        "avg_stayed_to_watch_pct": round(avg_stayed, 2) if avg_stayed is not None else None,
        "median_stayed_to_watch_pct": round(med_stayed, 2) if med_stayed is not None else None,
        "total_watch_hours": round(total_watch, 2),
        "total_subs_gained": total_subs,
        "subs_per_1k_views": round((total_subs * 1000.0) / total_views, 2) if total_views > 0 else 0.0,
        "total_likes": total_likes,
        "total_comments": total_comments,
        "total_shares": total_shares,
        "quadrant_counts": dict(quad_counts),
        "stars": stars[:10],
        "hidden_gems_quick_wins": hidden_gems[:10],
        "hook_fixes": hook_fixes[:10],
        "top_by_stayed_to_watch": top_by_stayed[:10],
    }


def analyze(videos: List[Dict[str, Any]], source_display: str, comments_info: Dict[str, Any]) -> Dict[str, Any]:
    ctrs = [v["ctr_pct"] for v in videos if v["ctr_pct"] is not None]
    rets = [v["retention_pct"] for v in videos if v["retention_pct"] is not None]
    avg_ctr = statistics.mean(ctrs) if ctrs else 0.0
    med_ctr = statistics.median(ctrs) if ctrs else 0.0
    avg_ret = statistics.mean(rets) if rets else 0.0
    med_ret = statistics.median(rets) if rets else 0.0

    total_views = sum(v["views"] for v in videos)
    total_impr = sum(v["impressions"] for v in videos)
    total_subs = sum(v["subs_gained"] for v in videos)
    total_watch = sum((v["watch_hours"] or 0.0) for v in videos)
    total_likes = sum(v["likes"] for v in videos)
    total_comments = sum(v["comments"] for v in videos)
    total_shares = sum(v["shares"] for v in videos)

    quadrants: List[Dict[str, Any]] = []
    quad_counts = collections.Counter()
    for v in videos:
        c = v["ctr_pct"]
        r = v["retention_pct"]
        hi_c = (c is not None) and (c >= med_ctr)
        hi_r = (r is not None) and (r >= med_ret)
        q = "STAR" if (hi_c and hi_r) else ("HIDDEN_GEM" if hi_r else ("HOOK_FIX" if hi_c else "LOW_FIT"))
        quad_counts[q] += 1
        entry = dict(v)
        entry["quadrant"] = q
        quadrants.append(entry)

    by_dur: Dict[str, List[Dict[str, Any]]] = collections.defaultdict(list)
    for v in quadrants:
        by_dur[bucket_duration(v["duration_sec"])].append(v)
    duration_summary = []
    for bname, items in sorted(by_dur.items()):
        b_views = sum(x["views"] for x in items)
        b_subs = sum(x["subs_gained"] for x in items)
        b_ctrs = [x["ctr_pct"] for x in items if x["ctr_pct"] is not None]
        b_rets = [x["retention_pct"] for x in items if x["retention_pct"] is not None]
        duration_summary.append(
            {
                "bucket": bname,
                "videos": len(items),
                "total_views": b_views,
                "total_subs": b_subs,
                "avg_ctr_pct": round(statistics.mean(b_ctrs), 2) if b_ctrs else None,
                "avg_retention_pct": round(statistics.mean(b_rets), 2) if b_rets else None,
                "subs_per_1k_views": round((b_subs * 1000.0) / b_views, 2) if b_views > 0 else 0.0,
            }
        )

    kw_videos: Dict[str, List[Dict[str, Any]]] = collections.defaultdict(list)
    for v in quadrants:
        for tok in set(tokenize_title(v["title"])):
            kw_videos[tok].append(v)
    keyword_lift = []
    for tok, items in kw_videos.items():
        if len(items) < 2:
            continue
        k_views = sum(x["views"] for x in items)
        k_subs = sum(x["subs_gained"] for x in items)
        k_shares = sum(x["shares"] for x in items)
        k_ctrs = [x["ctr_pct"] for x in items if x["ctr_pct"] is not None]
        k_rets = [x["retention_pct"] for x in items if x["retention_pct"] is not None]
        keyword_lift.append(
            {
                "keyword": tok,
                "videos": len(items),
                "total_views": k_views,
                "total_subs": k_subs,
                "total_shares": k_shares,
                "subs_per_1k_views": round((k_subs * 1000.0) / k_views, 2) if k_views > 0 else 0.0,
                "avg_ctr_pct": round(statistics.mean(k_ctrs), 2) if k_ctrs else None,
                "avg_retention_pct": round(statistics.mean(k_rets), 2) if k_rets else None,
            }
        )
    keyword_lift.sort(key=lambda x: (-x["subs_per_1k_views"], -x["total_views"]))

    long_items = [v for v in quadrants if v["format"] == "long_form"]
    short_items = [v for v in quadrants if v["format"] == "short"]
    long_summary = (
        summarize_segment(long_items, min_impressions_for_ctr=200)
        if long_items
        else summarize_segment([], min_impressions_for_ctr=0)
    )
    short_summary = (
        summarize_segment(short_items, min_impressions_for_ctr=0)
        if short_items
        else summarize_segment([], min_impressions_for_ctr=0)
    )

    hidden_gems = sorted(
        [v for v in quadrants if v["quadrant"] == "HIDDEN_GEM"],
        key=lambda v: (-(v["retention_pct"] or 0.0), -v["subs_per_1k_views"]),
    )
    stars = sorted(
        [v for v in quadrants if v["quadrant"] == "STAR"],
        key=lambda v: -v["views"],
    )
    hook_fixes = sorted(
        [v for v in quadrants if v["quadrant"] == "HOOK_FIX"],
        key=lambda v: (-(v["ctr_pct"] or 0.0), -v["views"]),
    )
    top_by_subs = sorted(quadrants, key=lambda v: (-v["subs_gained"], -v["views"]))[:10]
    top_by_shares = sorted(quadrants, key=lambda v: (-v["shares"], -v["views"]))[:10]

    return {
        "source_csv": source_display,
        "totals": {
            "videos_analyzed": len(videos),
            "long_form_count": len(long_items),
            "shorts_count": len(short_items),
            "total_views": total_views,
            "total_impressions": total_impr,
            "total_watch_hours": round(total_watch, 2),
            "total_subs_gained": total_subs,
            "subs_per_1k_views": round((total_subs * 1000.0) / total_views, 2) if total_views > 0 else 0.0,
            "total_likes": total_likes,
            "total_comments": total_comments,
            "total_shares": total_shares,
            "avg_ctr_pct": round(avg_ctr, 2),
            "median_ctr_pct": round(med_ctr, 2),
            "avg_retention_pct": round(avg_ret, 2),
            "median_retention_pct": round(med_ret, 2),
            "quadrant_counts": dict(quad_counts),
        },
        "long_form": long_summary,
        "shorts": short_summary,
        "duration_buckets": duration_summary,
        "top_keywords": keyword_lift[:20],
        "stars": stars[:10],
        "hidden_gems_quick_wins": hidden_gems[:10],
        "hook_fixes": hook_fixes[:10],
        "top_by_subs": top_by_subs,
        "top_by_shares": top_by_shares,
        "audience_comments": comments_info,
        "videos": quadrants,
    }


def render_markdown(insights: Dict[str, Any]) -> str:
    t = insights["totals"]
    lf = insights["long_form"]
    sh = insights["shorts"]
    lines = [
        "# YouTube Studio Offline Channel Analysis",
        "",
        f"- **Source:** `{insights['source_csv']}`",
        f"- **Videos analyzed:** {t['videos_analyzed']} (`{t['long_form_count']}` long-form, `{t['shorts_count']}` Shorts) | **Total views:** {t['total_views']:,} | **Watch hours:** {t['total_watch_hours']:,.2f} h",
        f"- **Impressions:** {t['total_impressions']:,} | **Net subs:** +{t['total_subs_gained']:,} (`{t['subs_per_1k_views']}` / 1k views) | **Likes:** {t['total_likes']:,} | **Comments:** {t['total_comments']:,} | **Shares:** {t['total_shares']:,}",
        f"- **Global CTR:** median `{t['median_ctr_pct']}%` (avg `{t['avg_ctr_pct']}%`) | **Global Retention:** median `{t['median_retention_pct']}%` (avg `{t['avg_retention_pct']}%`)",
        "",
        f"## Long-Form Segment ({lf['count']} videos | {lf['total_views']:,} views | +{lf['total_subs_gained']} subs | med CTR `{lf['median_ctr_pct']}%` | med Ret `{lf['median_retention_pct']}%`)",
        "",
        "### Long-Form Stars (Scale Winning Formats)",
    ]
    for v in lf["stars"][:8]:
        lines.append(
            f"- `{v['id']}` **{v['title']}** — {v['views']:,} views, `{v['impressions']:,}` impr, CTR `{v['ctr_pct']}%`, Ret `{v['retention_pct']}%`, `+{v['subs_gained']}` subs, `{v['shares']}` shares"
        )
    lines.append("")
    lines.append("### Long-Form Hidden Gems (High Retention, Low CTR — Retitle / New Thumbnail First)")
    for v in lf["hidden_gems_quick_wins"][:8]:
        lines.append(
            f"- `{v['id']}` **{v['title']}** — Ret `{v['retention_pct']}%`, CTR `{v['ctr_pct']}%` (`{v['impressions']:,}` impr), {v['views']:,} views, `{v['subs_per_1k_views']}` subs/1k"
        )
    lines.append("")
    lines.append("### Long-Form Hook Fixes (High CTR, Lower Retention)")
    for v in lf["hook_fixes"][:6]:
        lines.append(
            f"- `{v['id']}` **{v['title']}** — CTR `{v['ctr_pct']}%`, Ret `{v['retention_pct']}%`, {v['views']:,} views, `+{v['subs_gained']}` subs"
        )
    lines.append("")
    lines.append(
        f"## Shorts Segment ({sh['count']} videos | {sh['total_views']:,} views | +{sh['total_subs_gained']} subs | med Stayed `{sh['median_stayed_to_watch_pct']}%` | med Ret `{sh['median_retention_pct']}%`)"
    )
    lines.append("")
    lines.append("### Shorts Top by Stayed to Watch (%) (min 20 views)")
    for v in sh["top_by_stayed_to_watch"][:8]:
        lines.append(
            f"- `{v['id']}` **{v['title']}** — Stayed `{v['stayed_to_watch_pct']}%`, Ret `{v['retention_pct']}%`, {v['views']:,} views, `+{v['subs_gained']}` subs"
        )
    lines.append("")
    lines.append("## Top Videos by Subscribers Gained")
    for v in insights["top_by_subs"][:8]:
        lines.append(
            f"- `{v['id']}` [{v['format']}] **{v['title']}** — `+{v['subs_gained']}` subs (`{v['subs_per_1k_views']}` / 1k), {v['views']:,} views"
        )
    lines.append("")
    lines.append("## Top Videos by Shares")
    for v in insights["top_by_shares"][:8]:
        lines.append(
            f"- `{v['id']}` [{v['format']}] **{v['title']}** — `{v['shares']}` shares (`{v['shares_per_1k_views']}` / 1k), {v['views']:,} views"
        )
    lines.append("")
    lines.append("## Top Keywords by Subscriber Conversion (>= 2 videos)")
    for kw in insights["top_keywords"][:12]:
        lines.append(
            f"- `{kw['keyword']}` ({kw['videos']} videos, {kw['total_views']:,} views): `+{kw['total_subs']}` subs (`{kw['subs_per_1k_views']}` / 1k) | avg CTR `{kw['avg_ctr_pct']}%` | avg Ret `{kw['avg_retention_pct']}%`"
        )
    if insights["audience_comments"]["comment_lines_scanned"] > 0:
        lines.append("")
        lines.append("## Audience Comment Demand")
        for k, cnt in insights["audience_comments"]["theme_hits"].items():
            lines.append(f"- `{k}`: {cnt} mentions")
    lines.append("")
    return "\n".join(lines)


def render_dashboard_html(insights: Dict[str, Any]) -> str:
    """Render a self-contained, 100%-offline interactive HTML+SVG dashboard (zero external URLs)."""
    payload = {
        "source": insights["source_csv"],
        "totals": insights["totals"],
        "long_form": {k: v for k, v in insights["long_form"].items() if k != "top_by_stayed_to_watch"},
        "shorts": insights["shorts"],
        "duration_buckets": insights["duration_buckets"],
        "top_keywords": insights["top_keywords"][:12],
        "top_by_subs": insights["top_by_subs"][:8],
        "top_by_shares": insights["top_by_shares"][:8],
        "audience_comments": insights["audience_comments"],
        "videos": [
            {
                "id": v["id"],
                "title": v["title"],
                "published": v.get("published"),
                "format": v.get("format", "long_form"),
                "duration_sec": v.get("duration_sec"),
                "views": v["views"],
                "impressions": v["impressions"],
                "ctr_pct": v["ctr_pct"],
                "retention_pct": v["retention_pct"],
                "stayed_to_watch_pct": v.get("stayed_to_watch_pct"),
                "watch_hours": v.get("watch_hours"),
                "subs_gained": v["subs_gained"],
                "subs_per_1k_views": v["subs_per_1k_views"],
                "shares": v.get("shares", 0),
                "likes": v.get("likes", 0),
                "quadrant": v.get("quadrant", "LOW_FIT"),
            }
            for v in insights["videos"]
        ],
    }
    embedded_json = json.dumps(payload, ensure_ascii=False).replace("</", "<\\/")

    return f"""<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>YouTube Studio — Offline Unkernel Dashboard</title>
<style>
  :root {{
    --bg: #0b101b;
    --card: #12192b;
    --card2: #172136;
    --border: #24324d;
    --text: #e6edf7;
    --muted: #8ea0be;
    --accent: #38bdf8;
    --green: #34d399;
    --amber: #fbbf24;
    --pink: #f472b6;
    --red: #f87171;
  }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0;
    padding: 24px;
    background: var(--bg);
    color: var(--text);
    font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    line-height: 1.45;
  }}
  .wrap {{ max-width: 1320px; margin: 0 auto; }}
  header {{
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    margin-bottom: 20px;
    padding-bottom: 14px;
    border-bottom: 1px solid var(--border);
  }}
  h1 {{ margin: 0; font-size: 1.45rem; font-weight: 700; letter-spacing: -0.01em; }}
  .badge {{
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: rgba(52, 211, 153, 0.12);
    color: var(--green);
    border: 1px solid rgba(52, 211, 153, 0.35);
    padding: 5px 11px;
    border-radius: 999px;
    font-size: 0.8rem;
    font-weight: 600;
  }}
  .sub {{ color: var(--muted); font-size: 0.85rem; margin-top: 4px; }}
  .kpis {{
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
    gap: 12px;
    margin-bottom: 20px;
  }}
  .kpi {{
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px 16px;
  }}
  .kpi .lbl {{ color: var(--muted); font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; }}
  .kpi .val {{ font-size: 1.45rem; font-weight: 700; margin-top: 4px; }}
  .kpi .hint {{ color: var(--muted); font-size: 0.78rem; margin-top: 3px; }}
  .grid2 {{
    display: grid;
    grid-template-columns: 1.25fr 1fr;
    gap: 16px;
    margin-bottom: 20px;
  }}
  @media (max-width: 980px) {{ .grid2 {{ grid-template-columns: 1fr; }} }}
  .panel {{
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 16px;
  }}
  .panel-head {{
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    margin-bottom: 12px;
  }}
  .panel h2 {{ margin: 0; font-size: 1.05rem; font-weight: 650; }}
  .tabs {{ display: inline-flex; gap: 6px; background: var(--card2); padding: 3px; border-radius: 8px; border: 1px solid var(--border); }}
  .tab-btn {{
    background: transparent;
    color: var(--muted);
    border: 0;
    padding: 5px 11px;
    border-radius: 6px;
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
  }}
  .tab-btn.active {{ background: var(--accent); color: #07101f; }}
  svg.chart {{ width: 100%; height: auto; display: block; background: #0d1424; border-radius: 8px; border: 1px solid var(--border); }}
  .scatter-info {{
    margin-top: 10px;
    padding: 9px 12px;
    background: var(--card2);
    border: 1px solid var(--border);
    border-radius: 8px;
    font-size: 0.84rem;
    min-height: 40px;
  }}
  .cards3 {{
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(290px, 1fr));
    gap: 14px;
    margin-bottom: 20px;
  }}
  .list-item {{
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--card2);
    border: 1px solid var(--border);
    margin-bottom: 8px;
    font-size: 0.84rem;
  }}
  .list-item:last-child {{ margin-bottom: 0; }}
  .list-title {{ font-weight: 600; color: var(--text); }}
  .list-meta {{ color: var(--muted); font-size: 0.78rem; margin-top: 2px; }}
  .controls {{
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-bottom: 12px;
    align-items: center;
  }}
  input[type="search"], select {{
    background: var(--card2);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 7px 11px;
    font-size: 0.85rem;
  }}
  input[type="search"] {{ flex: 1; min-width: 220px; }}
  .table-wrap {{ overflow-x: auto; max-height: 460px; overflow-y: auto; border: 1px solid var(--border); border-radius: 8px; }}
  table {{ width: 100%; border-collapse: collapse; font-size: 0.83rem; }}
  th, td {{ padding: 8px 10px; text-align: left; border-bottom: 1px solid var(--border); }}
  th {{ position: sticky; top: 0; background: var(--card2); color: var(--muted); font-weight: 600; }}
  td.num, th.num {{ text-align: right; font-variant-numeric: tabular-nums; }}
  .pill {{
    display: inline-block;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: 0.72rem;
    font-weight: 700;
  }}
  .q-STAR {{ background: rgba(52, 211, 153, 0.16); color: var(--green); }}
  .q-HIDDEN_GEM {{ background: rgba(56, 189, 248, 0.16); color: var(--accent); }}
  .q-HOOK_FIX {{ background: rgba(251, 191, 36, 0.16); color: var(--amber); }}
  .q-LOW_FIT {{ background: rgba(142, 160, 190, 0.14); color: var(--muted); }}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>YouTube Studio — Dashboard Offline Analítico</h1>
      <div class="sub" id="src-line"></div>
    </div>
    <span class="badge">Air-Gapped Sandbox • Zero External Network</span>
  </header>

  <section class="kpis" id="kpi-grid"></section>

  <section class="grid2">
    <div class="panel">
      <div class="panel-head">
        <h2>Matriz CTR % vs. Retención %</h2>
        <div class="tabs">
          <button class="tab-btn active" data-fmt="long_form">Long-Form</button>
          <button class="tab-btn" data-fmt="short">Shorts</button>
        </div>
      </div>
      <svg id="scatter-svg" class="chart" viewBox="0 0 640 360" role="img" aria-label="CTR vs Retention Scatter Plot"></svg>
      <div class="scatter-info" id="scatter-info">Pasa el cursor o haz clic en un punto para ver el detalle del video.</div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <h2>Top Palabras Clave (Subs / 1k vistas)</h2>
      </div>
      <svg id="kw-svg" class="chart" viewBox="0 0 520 360" role="img" aria-label="Top Keywords Bar Chart"></svg>
    </div>
  </section>

  <section class="cards3" id="action-cards"></section>

  <section class="panel">
    <div class="panel-head">
      <h2>Explorador de Videos</h2>
      <span class="sub" id="table-count"></span>
    </div>
    <div class="controls">
      <input type="search" id="search-box" placeholder="Buscar por título o ID...">
      <select id="fmt-filter">
        <option value="all">Todos los formatos</option>
        <option value="long_form">Solo Long-Form</option>
        <option value="short">Solo Shorts</option>
      </select>
      <select id="quad-filter">
        <option value="all">Todos los cuadrantes</option>
        <option value="STAR">STAR (Escalar)</option>
        <option value="HIDDEN_GEM">HIDDEN_GEM (Mejorar título/miniatura)</option>
        <option value="HOOK_FIX">HOOK_FIX (Mejorar gancho/ritmo)</option>
        <option value="LOW_FIT">LOW_FIT</option>
      </select>
      <select id="sort-by">
        <option value="views">Orden: Vistas</option>
        <option value="ctr_pct">Orden: CTR %</option>
        <option value="retention_pct">Orden: Retención %</option>
        <option value="subs_gained">Orden: Suscriptores</option>
        <option value="shares">Orden: Compartidos</option>
      </select>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Video</th>
            <th>Formato</th>
            <th>Cuadrante</th>
            <th class="num">Vistas</th>
            <th class="num">Impr.</th>
            <th class="num">CTR %</th>
            <th class="num">Ret. %</th>
            <th class="num">Subs</th>
            <th class="num">Comp.</th>
          </tr>
        </thead>
        <tbody id="videos-tbody"></tbody>
      </table>
    </div>
  </section>
</div>

<script id="yt-data" type="application/json">{embedded_json}</script>
<script>
(() => {{
  const DATA = JSON.parse(document.getElementById("yt-data").textContent);
  const SVG_NS = "http://www.w3.org/2000/svg";
  const COLORS = {{
    STAR: "#34d399",
    HIDDEN_GEM: "#38bdf8",
    HOOK_FIX: "#fbbf24",
    LOW_FIT: "#64748b",
  }};
  const fmtInt = (n) => Number(n || 0).toLocaleString("es-MX");
  const el = (tag, cls, text) => {{
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }};
  const svgEl = (tag, attrs) => {{
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs || {{}})) node.setAttribute(k, String(v));
    return node;
  }};

  const t = DATA.totals;
  const lf = DATA.long_form;
  const sh = DATA.shorts;
  document.getElementById("src-line").textContent =
    `Fuente: ${{DATA.source}} • ${{fmtInt(t.videos_analyzed)}} videos (${{lf.count}} long-form, ${{sh.count}} Shorts)`;

  const kpiGrid = document.getElementById("kpi-grid");
  const kpis = [
    ["Vistas Totales", fmtInt(t.total_views), `${{fmtInt(t.total_impressions)}} impresiones`],
    ["Horas Vistas", `${{Number(t.total_watch_hours || 0).toFixed(1)}} h`, `Long-form: ${{Number(lf.total_watch_hours || 0).toFixed(1)}} h`],
    ["Suscriptores Netos", `+${{fmtInt(t.total_subs_gained)}}`, `${{t.subs_per_1k_views}} / 1k vistas (LF: +${{lf.total_subs_gained}})`],
    ["CTR Long-Form", `${{lf.weighted_ctr_pct ?? lf.median_ctr_pct}}%`, `Mediana por video: ${{lf.median_ctr_pct}}%`],
    ["Retención Mediana", `${{lf.median_retention_pct}}% LF`, `Shorts mediana: ${{sh.median_retention_pct}}%`],
    ["Compartidos + Likes", fmtInt(t.total_shares), `${{fmtInt(t.total_likes)}} likes • ${{fmtInt(t.total_comments)}} comentarios`],
  ];
  for (const [lbl, val, hint] of kpis) {{
    const card = el("div", "kpi");
    card.append(el("div", "lbl", lbl), el("div", "val", val), el("div", "hint", hint));
    kpiGrid.append(card);
  }}

  let currentScatterFmt = "long_form";
  function renderScatter(fmt) {{
    currentScatterFmt = fmt;
    const svg = document.getElementById("scatter-svg");
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    const seg = fmt === "short" ? sh : lf;
    const medC = Number(seg.median_ctr_pct || 0);
    const medR = Number(seg.median_retention_pct || 0);
    const pts = DATA.videos.filter((v) => v.format === fmt && v.views > 0 && v.ctr_pct !== null && v.retention_pct !== null);

    const W = 640, H = 360, L = 52, R = 18, T = 22, B = 38;
    const pw = W - L - R, ph = H - T - B;
    const maxC = Math.max(8, medC * 2.2, ...pts.map((p) => Number(p.ctr_pct || 0)));
    const maxR = Math.max(60, medR * 1.8, ...pts.map((p) => Math.min(120, Number(p.retention_pct || 0))));
    const sx = (c) => L + (Math.min(maxC, Math.max(0, c)) / maxC) * pw;
    const sy = (r) => T + ph - (Math.min(maxR, Math.max(0, r)) / maxR) * ph;

    svg.append(svgEl("line", {{ x1: L, y1: T, x2: L, y2: T + ph, stroke: "#334155" }}));
    svg.append(svgEl("line", {{ x1: L, y1: T + ph, x2: L + pw, y2: T + ph, stroke: "#334155" }}));
    const mx = sx(medC), my = sy(medR);
    svg.append(svgEl("line", {{ x1: mx, y1: T, x2: mx, y2: T + ph, stroke: "#475569", "stroke-dasharray": "4 4" }}));
    svg.append(svgEl("line", {{ x1: L, y1: my, x2: L + pw, y2: my, stroke: "#475569", "stroke-dasharray": "4 4" }}));

    const addTxt = (x, y, txt, fill, anchor = "start", size = 11) => {{
      const node = svgEl("text", {{ x, y, fill, "font-size": size, "text-anchor": anchor, "font-family": "sans-serif" }});
      node.textContent = txt;
      svg.append(node);
    }};
    addTxt(L + 6, T + 14, "HIDDEN GEM (Alta Ret / Bajo CTR)", "#38bdf8");
    addTxt(L + pw - 6, T + 14, "STAR (Escalar)", "#34d399", "end");
    addTxt(L + pw - 6, T + ph - 8, "HOOK FIX (Alto CTR / Baja Ret)", "#fbbf24", "end");
    addTxt(L + pw / 2, H - 10, `CTR % (mediana ${{medC}}%)`, "#8ea0be", "middle");
    addTxt(14, T + 12, `Ret %`, "#8ea0be", "start");

    const info = document.getElementById("scatter-info");
    for (const v of pts) {{
      const cx = sx(v.ctr_pct);
      const cy = sy(v.retention_pct);
      const rad = Math.max(3.5, Math.min(13, 3 + Math.sqrt(v.views) * 0.22));
      const color = COLORS[v.segment_quadrant || v.quadrant] || "#64748b";
      const circle = svgEl("circle", {{
        cx: cx.toFixed(1),
        cy: cy.toFixed(1),
        r: rad.toFixed(1),
        fill: color,
        "fill-opacity": "0.78",
        stroke: "#0b101b",
        "stroke-width": "1",
        style: "cursor:pointer",
      }});
      const show = () => {{
        info.textContent = `${{v.title}} (${{v.id}}) — ${{fmtInt(v.views)}} vistas • CTR ${{v.ctr_pct}}% • Ret ${{v.retention_pct}}% • +${{v.subs_gained}} subs • ${{v.shares}} comp.`;
      }};
      circle.addEventListener("mouseenter", show);
      circle.addEventListener("click", show);
      svg.append(circle);
    }}
  }}

  function renderKeywordsChart() {{
    const svg = document.getElementById("kw-svg");
    const kws = DATA.top_keywords.slice(0, 10);
    if (!kws.length) return;
    const maxVal = Math.max(1, ...kws.map((k) => Number(k.subs_per_1k_views || 0)));
    const L = 128, W = 520, R = 74, top = 16, rowH = 32;
    kws.forEach((kw, idx) => {{
      const y = top + idx * rowH;
      const bw = Math.max(4, (kw.subs_per_1k_views / maxVal) * (W - L - R));
      const lbl = svgEl("text", {{ x: L - 8, y: y + 16, fill: "#cbd5e1", "font-size": 12, "text-anchor": "end", "font-family": "sans-serif" }});
      lbl.textContent = `${{kw.keyword}} (${{kw.videos}})`;
      const bar = svgEl("rect", {{ x: L, y: y + 4, width: bw.toFixed(1), height: 17, rx: 4, fill: "#38bdf8" }});
      const val = svgEl("text", {{ x: L + bw + 6, y: y + 16, fill: "#34d399", "font-size": 11, "font-family": "sans-serif" }});
      val.textContent = `${{kw.subs_per_1k_views}}/1k (+${{kw.total_subs}})`;
      svg.append(lbl, bar, val);
    }});
  }}

  function renderActionCards() {{
    const host = document.getElementById("action-cards");
    const buildCard = (title, items, formatter) => {{
      const panel = el("div", "panel");
      panel.append(el("div", "panel-head"));
      panel.firstChild.append(el("h2", "", title));
      if (!items.length) {{
        panel.append(el("div", "sub", "Sin elementos en este segmento."));
      }} else {{
        for (const it of items.slice(0, 5)) {{
          const row = el("div", "list-item");
          row.append(el("div", "list-title", it.title), el("div", "list-meta", formatter(it)));
          panel.append(row);
        }}
      }}
      host.append(panel);
    }};
    buildCard("Long-Form Stars (Escalar)", lf.stars || [], (v) =>
      `${{fmtInt(v.views)}} vistas • CTR ${{v.ctr_pct}}% • Ret ${{v.retention_pct}}% • +${{v.subs_gained}} subs`
    );
    buildCard("Hidden Gems (Retitular / Nueva Miniatura)", lf.hidden_gems_quick_wins || [], (v) =>
      `Ret ${{v.retention_pct}}% • CTR ${{v.ctr_pct}}% (${{fmtInt(v.impressions)}} impr.) • ${{fmtInt(v.views)}} vistas`
    );
    buildCard("Shorts Top (Se quedaron para mirar)", sh.top_by_stayed_to_watch || [], (v) =>
      `Stayed ${{v.stayed_to_watch_pct}}% • Ret ${{v.retention_pct}}% • ${{fmtInt(v.views)}} vistas`
    );
  }}

  function renderTable() {{
    const q = document.getElementById("search-box").value.trim().toLowerCase();
    const fmt = document.getElementById("fmt-filter").value;
    const quad = document.getElementById("quad-filter").value;
    const sortKey = document.getElementById("sort-by").value;
    const rows = DATA.videos
      .filter((v) => (!q || v.title.toLowerCase().includes(q) || v.id.toLowerCase().includes(q)))
      .filter((v) => fmt === "all" || v.format === fmt)
      .filter((v) => quad === "all" || v.quadrant === quad)
      .sort((a, b) => Number(b[sortKey] ?? -1) - Number(a[sortKey] ?? -1));

    document.getElementById("table-count").textContent = `${{rows.length}} videos mostrados`;
    const tbody = document.getElementById("videos-tbody");
    while (tbody.firstChild) tbody.removeChild(tbody.firstChild);
    for (const v of rows.slice(0, 150)) {{
      const tr = el("tr");
      tr.append(el("td", "", v.title));
      tr.append(el("td", "", v.format === "short" ? "Short" : "Long-Form"));
      const qtd = el("td");
      qtd.append(el("span", `pill q-${{v.quadrant}}`, v.quadrant));
      tr.append(qtd);
      tr.append(el("td", "num", fmtInt(v.views)));
      tr.append(el("td", "num", fmtInt(v.impressions)));
      tr.append(el("td", "num", v.ctr_pct !== null ? `${{v.ctr_pct}}%` : "—"));
      tr.append(el("td", "num", v.retention_pct !== null ? `${{v.retention_pct}}%` : "—"));
      tr.append(el("td", "num", `+${{v.subs_gained}}`));
      tr.append(el("td", "num", fmtInt(v.shares)));
      tbody.append(tr);
    }}
  }}

  document.querySelectorAll(".tab-btn").forEach((btn) => {{
    btn.addEventListener("click", () => {{
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      renderScatter(btn.getAttribute("data-fmt"));
    }});
  }});
  ["search-box", "fmt-filter", "quad-filter", "sort-by"].forEach((id) => {{
    document.getElementById(id).addEventListener("input", renderTable);
    document.getElementById(id).addEventListener("change", renderTable);
  }});

  renderScatter(currentScatterFmt);
  renderKeywordsChart();
  renderActionCards();
  renderTable();
}})();
</script>
</body>
</html>
"""


def main() -> int:
    parser = argparse.ArgumentParser(description="Analyze YouTube Studio CSV/ZIP offline inside unkernel")
    parser.add_argument(
        "--csv", help="Path to CSV or ZIP inside guest (default: auto-discover in /mnt/input or /mnt/artifacts)"
    )
    parser.add_argument("--out-dir", default="/mnt/out", help="Output directory (default: /mnt/out)")
    args = parser.parse_args()

    if args.csv:
        source_path, zip_member = args.csv, None
    else:
        source_path, zip_member = discover_source()

    videos, display_src = load_videos(source_path, zip_member)
    comments_info = scan_comments(Path("/mnt/artifacts"))
    insights = analyze(videos, display_src, comments_info)

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "youtube_insights.json").write_text(
        json.dumps(insights, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    (out_dir / "youtube_report.md").write_text(render_markdown(insights), encoding="utf-8")
    (out_dir / "youtube_dashboard.html").write_text(render_dashboard_html(insights), encoding="utf-8")
    print(
        json.dumps(
            {
                "ok": True,
                "source": display_src,
                "videos": len(videos),
                "out_json": str(out_dir / "youtube_insights.json"),
                "out_html": str(out_dir / "youtube_dashboard.html"),
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
