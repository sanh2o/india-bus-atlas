#!/usr/bin/env python3
"""Pan-India Bus Network & 20-Year EV Transition Aggregator (2026-2045) — v2 Physics & Audited SRTU Edition.

Fuses 4 data layers:
  1. 74 raw bus GTFS feeds in raw_data/india_gtfs/ (26 states/UTs, 68,066 routes)
  2. Audited MoRTH SRTU fleet sizes, actual diesel KMPL, SERC 2025-26 EV/solar tariffs,
     and 2026 PM E-DRIVE / PM-eBus Sewa e-bus baselines (raw_data/srtu_ground_truth.json)
  3. Real Terrarium DEM elevation tiles (raw_data/dem_terrarium_z7/) to compute actual
     metres climbed (+m), peak elevation, and physics-based regenerative-braking % along
     every route's shapes.txt polyline!
  4. Official 36-state India polygon map from IndiaRailSim.

Outputs:
  national/web/data/india_bus_ev.json
"""
from __future__ import annotations

import csv
import io
import json
import math
import sys
import zipfile
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

ATLAS_ROOT = Path(__file__).resolve().parents[2]
GTFS_ROOT = ATLAS_ROOT / "raw_data" / "india_gtfs"
GROUND_TRUTH_PATH = ATLAS_ROOT / "raw_data" / "srtu_ground_truth.json"
OUT_PATH = ATLAS_ROOT / "national" / "web" / "data" / "india_bus_ev.json"
RAIL_DATA = ATLAS_ROOT.parent / "rail" / "india_rail_coo_data.js"

sys.path.insert(0, str(ATLAS_ROOT / "raw_data"))
from fetch_india_dem import IndiaDEM  # noqa: E402

# State metadata: (display, srtu, diesel_p, hill_state, cov_tier, coverage_note, default_lat, default_lon)
# cov_tier: "high" (strong SRTU/urban GTFS), "partial" (city-only or sparse SRTU GTFS), "gap" (no public GTFS / private-permit market)
STATE_META = {
    "andhra-pradesh": ("Andhra Pradesh", "APSRTC", 97.5, False, "high", "High SRTU (APSRTC + Vijayawada)", 15.9, 79.7),
    "arunachal-pradesh": ("Arunachal Pradesh", "APSTS", 89.5, True, "partial", "Hill SRTU (APSTS · 63 routes)", 28.1, 94.7),
    "assam": ("Assam", "ASTC", 90.2, False, "partial", "SRTU + Guwahati (657 routes)", 26.2, 92.9),
    "bihar": ("Bihar", "BSRTC", 93.8, False, "partial", "Sparse SRTU + Patna (90%+ private permits)", 25.6, 85.8),
    "chandigarh": ("Chandigarh", "CTU", 84.5, False, "high", "Full City Tricity (CTU)", 30.73, 76.78),
    "chhattisgarh": ("Chhattisgarh", "Private / City SPVs", 93.5, False, "gap", "No State RTC since 2000; 100% private intercity permits (no public GTFS)", 21.3, 81.9),
    "delhi": ("Delhi", "DTC / DIMTS", 87.7, False, "high", "Full Urban (DTC + Cluster)", 28.64, 77.21),
    "goa": ("Goa", "KTCL", 88.4, False, "high", "Full State (Kadamba)", 15.4, 74.0),
    "gujarat": ("Gujarat", "GSRTC", 90.3, False, "high", "High SRTU + 3 Cities (GSRTC)", 22.4, 71.8),
    "haryana": ("Haryana", "Haryana Roadways", 88.3, False, "partial", "SRTU + Gurugram (568 routes)", 29.1, 76.1),
    "himachal-pradesh": ("Himachal Pradesh", "HRTC", 87.9, True, "high", "Hill SRTU (HRTC · 313 routes)", 31.8, 77.2),
    "jammu-and-kashmir": ("Jammu & Kashmir", "JKSRTC", 87.4, True, "partial", "Hill SRTU + Jammu/Srinagar", 33.5, 75.0),
    "jharkhand": ("Jharkhand", "JSRTC / Private", 92.6, False, "gap", "No public GTFS; JSRTC <400 buses, 90%+ fragmented private intercity permits", 23.6, 85.5),
    "karnataka": ("Karnataka", "KSRTC / BMTC", 89.0, False, "high", "High Urban + SRTU (7 feeds)", 14.8, 75.8),
    "kerala": ("Kerala", "Kerala KSRTC", 95.8, False, "high", "Very High SRTU + Districts (9 feeds)", 10.5, 76.4),
    "ladakh": ("Ladakh", "SIDCO / Private", 88.0, True, "gap", "No public GTFS; high-altitude solar & regenerative-braking showcase (>3,500m)", 34.2, 77.6),
    "madhya-pradesh": ("Madhya Pradesh", "AICTSL / Private", 92.8, False, "partial", "City-only GTFS (4 cities); MPSRTC dissolved 2005 — private intercity permits", 23.4, 77.9),
    "maharashtra": ("Maharashtra", "MSRTC / BEST / PMPML", 92.0, False, "high", "High SRTU + Mumbai/Pune/Nagpur", 19.3, 75.6),
    "manipur": ("Manipur", "MST Manipur", 91.5, True, "partial", "Minimal Hill Feed (2 routes)", 24.8, 93.9),
    "meghalaya": ("Meghalaya", "MTC Meghalaya", 89.5, True, "gap", "No public GTFS; hilly Khasi/Garo plateau ideal for regen e-buses", 25.5, 91.4),
    "mizoram": ("Mizoram", "MST Mizoram", 89.8, True, "partial", "Minimal Hill Feed (7 routes)", 23.4, 92.8),
    "nagaland": ("Nagaland", "NST Nagaland", 90.0, True, "gap", "No public GTFS; hill terrain (NST)", 26.1, 94.5),
    "odisha": ("Odisha", "CRUT / OSRTC", 92.5, False, "partial", "City-only GTFS (Rourkela); OSRTC & Bhubaneswar Mo Bus open GTFS pending", 20.5, 84.4),
    "punjab": ("Punjab", "PUNBUS / PRTC", 88.2, False, "partial", "Partial GTFS (27 routes published vs ~3,100 state buses)", 31.0, 75.4),
    "rajasthan": ("Rajasthan", "RSRTC", 90.7, False, "high", "High SRTU (1,964 RSRTC stop-matched corridors + Jaipur/Udaipur)", 26.8, 73.9),
    "sikkim": ("Sikkim", "SNT", 90.0, True, "partial", "Minimal Hill Feed (10 routes)", 27.5, 88.5),
    "tamil-nadu": ("Tamil Nadu", "TNSTC / MTC", 92.4, False, "high", "High Urban + SRTU (TNSTC + MTC)", 11.1, 78.7),
    "telangana": ("Telangana", "TGSRTC", 95.7, False, "high", "Very High SRTU + Hyderabad", 17.8, 79.1),
    "tripura": ("Tripura", "TRTC", 89.8, False, "gap", "No public GTFS (TRTC + Agartala)", 23.8, 91.6),
    "uttar-pradesh": ("Uttar Pradesh", "UPSRTC", 88.0, False, "high", "High SRTU + 13 Cities (UPSRTC)", 26.9, 80.7),
    "uttarakhand": ("Uttarakhand", "UTC", 88.6, True, "partial", "Hill SRTU (UTC · 135 routes)", 30.1, 79.2),
    "west-bengal": ("West Bengal", "WBTC / Kolkata", 91.8, False, "partial", "Urban Kolkata + WBTC (intercity partial)", 23.0, 87.8),
}

URBAN_FEED_TOKENS = (
    "bengaluru", "mumbai", "pune", "nagpur", "delhi", "hyderabad", "chennai",
    "ahmedabad", "rajkot", "vapi", "jaipur", "udaipur", "lucknow", "kanpur",
    "agra", "varanasi", "prayagraj", "ayodhya", "meerut", "ghaziabad", "noida",
    "gorakhpur", "jhansi", "mathura", "bareilly", "bhopal", "indore", "jabalpur",
    "ujjain", "patna", "guwahati", "gurugram", "tricity", "rourkela", "vijayawada",
    "kolkata", "kochi", "hubballi", "mangaluru", "udupi", "belagavi", "davangere",
    "jammu", "srinagar",
)

LIFE_YEARS = 12
OP_DAYS = 320
DIESEL_CAPEX_LAKH = 48.0


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(a)))


def simplify_coords(pts: list[tuple[float, float]], max_pts: int = 10) -> list[float]:
    n = len(pts)
    if n <= max_pts:
        out = []
        for la, lo in pts:
            out.extend([round(la, 3), round(lo, 3)])
        return out
    step = (n - 1) / (max_pts - 1)
    out = []
    for k in range(max_pts):
        la, lo = pts[min(n - 1, int(round(k * step)))]
        out.extend([round(la, 3), round(lo, 3)])
    return out


def sample_route_elevation(dem: IndiaDEM, pts: list[tuple[float, float]], km: float) -> tuple[int, int, int, float]:
    """Compute real DEM cumulative climb (+m), peak elevation (m), relief (m), and physics regen credit (0..0.24)."""
    if not pts or len(pts) < 2:
        return 0, 0, 0, 0.0
    # Sample up to 24 evenly spaced points along the road shape
    n = len(pts)
    k_pts = min(n, 24)
    step = (n - 1) / max(1, k_pts - 1)
    elevs: list[float] = []
    for i in range(k_pts):
        la, lo = pts[min(n - 1, int(round(i * step)))]
        el = dem.sample(la, lo)
        if el is not None and -50.0 <= el <= 6500.0:
            elevs.append(el)
    if len(elevs) < 2:
        return 0, 0, 0, 0.0

    climb = 0.0
    prev = elevs[0]
    for e in elevs[1:]:
        diff = e - prev
        if diff > 12.0:  # ignore minor DEM quantization jitter
            climb += diff
        prev = e

    min_e = min(elevs)
    max_e = max(elevs)
    relief = max(0.0, max_e - min_e)
    # Physics-based regenerative recovery: ~12-22% net energy advantage on steep climbs/descents
    climb_per_km = climb / max(5.0, km)
    if climb >= 320.0 or relief >= 260.0 or climb_per_km >= 10.0:
        regen = min(0.24, 0.08 + min(0.16, climb_per_km * 0.0085 + relief * 0.00006))
    else:
        regen = 0.0
    return int(round(climb)), int(round(max_e)), int(round(relief)), round(regen, 3)


def process_feed(zip_path: Path, dem: IndiaDEM, gt_states: dict) -> tuple[list[dict], dict[tuple[int, int], list]]:
    rel = zip_path.relative_to(GTFS_ROOT)
    state = rel.parts[0]
    feed_name = "/".join(rel.parts[1:]).removesuffix(".zip")
    is_urban_feed = any(tok in feed_name.lower() for tok in URBAN_FEED_TOKENS)

    s_name, srtu_code, diesel_p, is_hill_state, _, _, _, _ = STATE_META[state]
    gt = gt_states[state]
    base_kmpl = float(gt["audited_kmpl"])
    solar_t = float(gt["solar_blend_tariff"])

    routes_out: list[dict] = []
    hub_hits: dict[tuple[int, int], list] = defaultdict(lambda: [0.0, 0, "", 0.0, 0.0])

    with zipfile.ZipFile(zip_path) as zf:
        names = set(zf.namelist())
        if "routes.txt" not in names:
            return [], {}

        route_info: dict[str, tuple[str, str]] = {}
        with zf.open("routes.txt") as f:
            for row in csv.DictReader(io.TextIOWrapper(f, encoding="utf-8-sig", errors="replace")):
                rid = (row.get("route_id") or "").strip()
                if not rid:
                    continue
                short_n = (row.get("route_short_name") or "").strip()
                long_n = (row.get("route_long_name") or "").strip()
                route_info[rid] = (short_n, long_n or short_n or rid)

        route_svc_trips: dict[str, Counter] = defaultdict(Counter)
        route_shape: dict[str, str] = {}
        if "trips.txt" in names:
            with zf.open("trips.txt") as f:
                for row in csv.DictReader(io.TextIOWrapper(f, encoding="utf-8-sig", errors="replace")):
                    rid = (row.get("route_id") or "").strip()
                    if rid not in route_info:
                        continue
                    sid = (row.get("service_id") or "default").strip()
                    route_svc_trips[rid][sid] += 1
                    shid = (row.get("shape_id") or "").strip()
                    if shid and rid not in route_shape:
                        route_shape[rid] = shid

        needed_shapes = set(route_shape.values())
        shape_pts: dict[str, list[tuple[int, float, float]]] = defaultdict(list)
        if needed_shapes and "shapes.txt" in names:
            with zf.open("shapes.txt") as f:
                for row in csv.DictReader(io.TextIOWrapper(f, encoding="utf-8-sig", errors="replace")):
                    shid = (row.get("shape_id") or "").strip()
                    if shid not in needed_shapes:
                        continue
                    try:
                        lat = float(row["shape_pt_lat"])
                        lon = float(row["shape_pt_lon"])
                        seq = int(float(row.get("shape_pt_sequence") or 0))
                    except (ValueError, KeyError):
                        continue
                    if 6.0 <= lat <= 38.0 and 68.0 <= lon <= 98.0:
                        shape_pts[shid].append((seq, lat, lon))

        shape_len_km: dict[str, float] = {}
        shape_simple: dict[str, list[tuple[float, float]]] = {}
        shape_elev: dict[str, tuple[int, int, int, float]] = {}
        for shid, raw_pts in shape_pts.items():
            if len(raw_pts) < 2:
                continue
            raw_pts.sort(key=lambda x: x[0])
            pts = [(p[1], p[2]) for p in raw_pts]
            step = max(1, len(pts) // 60)
            dist = 0.0
            prev = pts[0]
            for idx in range(step, len(pts), step):
                cur = pts[idx]
                d = haversine_km(prev[0], prev[1], cur[0], cur[1])
                if d < 250.0:
                    dist += d
                prev = cur
            if prev != pts[-1]:
                d = haversine_km(prev[0], prev[1], pts[-1][0], pts[-1][1])
                if d < 250.0:
                    dist += d
            if dist > 0.4:
                km_clamped = min(1400.0, dist)
                shape_len_km[shid] = km_clamped
                shape_simple[shid] = pts
                shape_elev[shid] = sample_route_elevation(dem, pts, km_clamped)

        stop_centroid = None
        stop_by_name: dict[str, tuple[float, float]] = {}
        if "stops.txt" in names:
            slats, slons = [], []
            with zf.open("stops.txt") as f:
                for row in csv.DictReader(io.TextIOWrapper(f, encoding="utf-8-sig", errors="replace")):
                    try:
                        lat = float(row["stop_lat"])
                        lon = float(row["stop_lon"])
                    except (ValueError, KeyError):
                        continue
                    if 6.0 <= lat <= 38.0 and 68.0 <= lon <= 98.0:
                        slats.append(lat)
                        slons.append(lon)
                        sn = (row.get("stop_name") or "").strip().lower()
                        if sn and sn not in stop_by_name:
                            stop_by_name[sn] = (lat, lon)
                        sid = (row.get("stop_id") or "").strip().lower().lstrip("p")
                        if sid and sid not in stop_by_name:
                            stop_by_name[sid] = (lat, lon)
            if slats:
                stop_centroid = (sum(slats) / len(slats), sum(slons) / len(slons))

        for rid, (short_n, label) in route_info.items():
            svc_counts = route_svc_trips.get(rid)
            daily_trips = min(180, max(svc_counts.values())) if svc_counts else 0
            shid = route_shape.get(rid)
            km = shape_len_km.get(shid, 0.0) if shid else 0.0
            pts = shape_simple.get(shid) if shid else None
            climb_m, peak_m, relief_m, regen = shape_elev.get(shid, (0, 0, 0, 0.0)) if shid else (0, 0, 0, 0.0)

            # Fallback: match "<Origin> To <Destination> [Via <Mid>]" against geocoded stops.txt (unlocks 1,964 RSRTC routes!)
            if pts is None and stop_by_name:
                low = label.lower()
                if " to " in low:
                    left, rest = low.split(" to ", 1)
                    if " via " in rest:
                        right, via = rest.split(" via ", 1)
                    else:
                        right, via = rest, ""
                    p1 = stop_by_name.get(left.strip()) or stop_by_name.get(left.strip().replace(" ", "-"))
                    p2 = stop_by_name.get(right.strip()) or stop_by_name.get(right.strip().replace(" ", "-"))
                    pm = (stop_by_name.get(via.strip()) or stop_by_name.get(via.strip().replace(" ", "-"))) if via else None
                    if p1 and p2 and haversine_km(p1[0], p1[1], p2[0], p2[1]) >= 8.0:
                        pts = [p1, pm, p2] if (pm and pm != p1 and pm != p2) else [p1, p2]
                        raw_d = sum(haversine_km(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]) for i in range(len(pts) - 1))
                        km = min(1200.0, raw_d * 1.22)
                        # Sample interpolated DEM points along the corridor
                        interp = []
                        for i in range(len(pts) - 1):
                            for k in range(6):
                                f = k / 6.0
                                interp.append((pts[i][0] + (pts[i + 1][0] - pts[i][0]) * f, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * f))
                        interp.append(pts[-1])
                        climb_m, peak_m, relief_m, regen = sample_route_elevation(dem, interp, km)

            if km <= 0.5:
                km = 18.0 if is_urban_feed else 85.0

            is_urban = is_urban_feed or (km <= 32.0 and daily_trips >= 10)
            hill = is_hill_state or (climb_m >= 320) or (relief_m >= 260)
            if hill and regen == 0.0:
                regen = 0.16

            if is_urban:
                if daily_trips == 0:
                    buses, kbd = 2, 195.0
                else:
                    buses = max(1, min(28, math.ceil((daily_trips * 65.0) / 900.0)))
                    kbd = min(260.0, max(150.0, (daily_trips * km) / buses))
            else:
                eff_trips = max(2, daily_trips) if daily_trips > 0 else 2
                cycle_min = max(55.0, (km / 42.0) * 60.0 + 30.0)
                buses = max(1, min(30, math.ceil((eff_trips * cycle_min) / 960.0)))
                kbd = min(480.0, max(145.0, (eff_trips * km) / buses))

            daily_route_km = buses * kbd

            if is_urban:
                phase = 1
            elif km <= 300.0 and (daily_trips >= 8 or (hill and daily_trips >= 4) or (km >= 60 and daily_trips >= 6)):
                phase = 1
            elif km <= 300.0 and (daily_trips >= 3 or hill):
                phase = 2
            elif km <= 325.0:
                phase = 3
            else:
                phase = 4

            # Calibrated 2030 TCO using MoRTH audited KMPL & SERC solar-blend tariff + DEM physics!
            d_kmpl = max(2.9, base_kmpl * (0.80 if (hill and not is_hill_state) else 1.0))
            d_tco = (diesel_p / d_kmpl) + (11.8 if hill else 9.6) + (DIESEL_CAPEX_LAKH * 1e5) / (kbd * OP_DAYS * LIFE_YEARS)
            ev_kwh_km = (1.15 * (1.0 - regen)) if hill else (1.05 if is_urban else 1.12)
            ev_capex = 96.0 if phase <= 2 else (78.0 if phase == 3 else 118.0)
            e_tco = (ev_kwh_km * solar_t) + 4.6 + (ev_capex * 1e5) / (kbd * OP_DAYS * LIFE_YEARS)
            net_save = d_tco - e_tco

            if km >= 170.0 and pts and len(pts) >= 2:
                for ep_idx, weight in ((0, 1.0), (-1, 0.5)):
                    la, lo = pts[ep_idx]
                    cell = (int(round(la * 8)), int(round(lo * 8)))
                    slot = hub_hits[cell]
                    slot[0] += daily_route_km * weight
                    slot[1] += 1
                    if not slot[2]:
                        clean = label.replace(" - ", " to ").replace("→", " to ")
                        toks = [t.strip() for t in clean.split(" to ") if t.strip()]
                        slot[2] = (toks[0] if ep_idx == 0 else toks[-1])[:36] if toks else state.title()
                        slot[3] = la
                        slot[4] = lo

            routes_out.append({
                "st": state,
                "nm": label[:64],
                "km": round(km, 1),
                "tr": daily_trips,
                "b": buses,
                "kbd": round(kbd, 1),
                "dkm": round(daily_route_km, 1),
                "p": phase,
                "h": 1 if hill else 0,
                "u": 1 if is_urban else 0,
                "cl": climb_m,
                "mx": peak_m,
                "rg": int(round(regen * 100)),
                "dt": round(d_tco, 2),
                "et": round(e_tco, 2),
                "ns": round(net_save, 2),
                "pts": pts,
                "cen": stop_centroid,
            })

    return routes_out, hub_hits


def load_india_geo() -> dict:
    txt = RAIL_DATA.read_text(encoding="utf-8")
    obj = json.loads(txt[txt.find("{"):txt.rfind("}") + 1])
    return obj["geo"]


def main() -> None:
    gt = json.loads(GROUND_TRUTH_PATH.read_text(encoding="utf-8"))
    gt_states = gt["states"]
    dem = IndiaDEM()
    zips = sorted(GTFS_ROOT.rglob("*.zip"))
    print(f"Processing {len(zips)} GTFS feeds with MoRTH audited KMPL + Terrarium DEM elevation...")

    state_agg = {}
    for st, meta in STATE_META.items():
        g = gt_states[st]
        state_agg[st] = {
            "slug": st,
            "name": meta[0],
            "srtu": meta[1],
            "diesel_p": meta[2],
            "hill_state": meta[3],
            "cov_tier": meta[4],
            "coverage": meta[5],
            "def_lat": meta[6],
            "def_lon": meta[7],
            "official_fleet": g["official_srtu_fleet"],
            "total_reg_buses": int(g.get("total_registered_buses", g["official_srtu_fleet"])),
            "private_other_buses": max(0, int(g.get("total_registered_buses", 0)) - int(g["official_srtu_fleet"])),
            "reg_source": g.get("reg_source", "MoRTH RTYB"),
            "private_market_note": g.get("private_market_note", ""),
            "audited_kmpl": g["audited_kmpl"],
            "grid_t": g["serc_ev_tariff"],
            "solar_t": g["solar_blend_tariff"],
            "ebus_2026": g["ebus_2026_baseline"],
            "discom": g["discom"],
            "feeds": 0, "routes": 0, "trips": 0, "buses": 0, "daily_km": 0.0,
            "under_300": 0, "hill_routes": 0, "hill_buses": 0, "urban_routes": 0, "urban_buses": 0,
            "max_climb": 0, "max_elev": 0, "climb_sum": 0, "climb_cnt": 0,
            "p_buses": [0, 0, 0, 0, 0], "p_routes": [0, 0, 0, 0, 0], "p_dkm": [0.0, 0.0, 0.0, 0.0, 0.0],
            "w_dt": 0.0, "w_et": 0.0, "lat_sum": 0.0, "lon_sum": 0.0, "pt_cnt": 0,
        }

    global_hubs: dict[tuple[int, int], list] = defaultdict(lambda: [0.0, 0, "", 0.0, 0.0, ""])
    corridor_candidates: dict[str, list[dict]] = defaultdict(list)

    tot_routes = tot_buses = tot_under300 = tot_hill_r = tot_hill_b = tot_urban_b = 0
    tot_dkm = 0.0
    phase_routes = [0, 0, 0, 0, 0]
    phase_buses = [0, 0, 0, 0, 0]
    phase_dkm = [0.0, 0.0, 0.0, 0.0, 0.0]

    for zp in zips:
        st = zp.relative_to(GTFS_ROOT).parts[0]
        if st not in state_agg:
            continue
        state_agg[st]["feeds"] += 1
        rows, hubs = process_feed(zp, dem, gt_states)

        for cell, val in hubs.items():
            g = global_hubs[cell]
            g[0] += val[0]
            g[1] += val[1]
            if val[0] > g[0] * 0.4 or not g[2]:
                g[2], g[3], g[4], g[5] = val[2], val[3], val[4], st

        sa = state_agg[st]
        for r in rows:
            tot_routes += 1
            tot_buses += r["b"]
            tot_dkm += r["dkm"]
            if r["km"] <= 300.0:
                tot_under300 += 1
                sa["under_300"] += 1
            if r["h"]:
                tot_hill_r += 1
                tot_hill_b += r["b"]
                sa["hill_routes"] += 1
                sa["hill_buses"] += r["b"]
            if r["u"]:
                tot_urban_b += r["b"]
                sa["urban_routes"] += 1
                sa["urban_buses"] += r["b"]
            if r["cl"] > 0:
                sa["climb_sum"] += r["cl"]
                sa["climb_cnt"] += 1
                if r["cl"] > sa["max_climb"]:
                    sa["max_climb"] = r["cl"]
                if r["mx"] > sa["max_elev"]:
                    sa["max_elev"] = r["mx"]

            p = r["p"]
            phase_routes[p] += 1
            phase_buses[p] += r["b"]
            phase_dkm[p] += r["dkm"]

            sa["routes"] += 1
            sa["trips"] += r["tr"]
            sa["buses"] += r["b"]
            sa["daily_km"] += r["dkm"]
            sa["p_buses"][p] += r["b"]
            sa["p_routes"][p] += 1
            sa["p_dkm"][p] += r["dkm"]
            sa["w_dt"] += r["dt"] * r["dkm"]
            sa["w_et"] += r["et"] * r["dkm"]

            if r["pts"]:
                mid = r["pts"][len(r["pts"]) // 2]
                sa["lat_sum"] += mid[0]
                sa["lon_sum"] += mid[1]
                sa["pt_cnt"] += 1
                if r["km"] >= 22.0 or sa["routes"] <= 120:
                    corridor_candidates[st].append(r)
            elif r["cen"]:
                sa["lat_sum"] += r["cen"][0]
                sa["lon_sum"] += r["cen"][1]
                sa["pt_cnt"] += 1

    # Select ~3,050 visually representative corridors across all 26 states
    selected_corridors = []
    for st, cands in sorted(corridor_candidates.items()):
        cands.sort(key=lambda x: (-x["cl"] * 0.15 - x["h"] * 30 - (1 if x["km"] >= 60 else 0) * 20 - x["dkm"] * 0.01))
        cap = 220 if len(cands) > 1500 else (140 if len(cands) > 400 else 90)
        seen_pairs = set()
        picked = 0
        for r in cands:
            pts = r["pts"]
            if not pts or len(pts) < 2:
                continue
            key = (round(pts[0][0], 1), round(pts[0][1], 1), round(pts[-1][0], 1), round(pts[-1][1], 1), r["p"])
            if key in seen_pairs:
                continue
            seen_pairs.add(key)
            selected_corridors.append({
                "st": st, "nm": r["nm"], "km": r["km"], "b": r["b"], "kbd": r["kbd"],
                "p": r["p"], "h": r["h"], "u": r["u"], "tr": r["tr"],
                "cl": r["cl"], "mx": r["mx"], "rg": r["rg"],
                "sh": simplify_coords(pts, max_pts=10),
            })
            picked += 1
            if picked >= cap:
                break

    states_list = []
    tot_official_fleet = 0
    tot_reg_buses = 0
    tot_private_buses = 0
    tot_ebus_2026 = 0
    for st, sa in sorted(state_agg.items(), key=lambda x: (-x[1]["buses"], -x[1]["official_fleet"])):
        tot_official_fleet += sa["official_fleet"]
        tot_reg_buses += sa["total_reg_buses"]
        tot_private_buses += sa["private_other_buses"]
        tot_ebus_2026 += sa["ebus_2026"]
        pvt_share_pct = round(100.0 * sa["private_other_buses"] / max(1, sa["total_reg_buses"]), 1)
        dkm = max(1.0, sa["daily_km"])
        if sa["routes"] > 0:
            avg_dt = sa["w_dt"] / dkm
            avg_et = sa["w_et"] / dkm
            ann_net_cr = ((avg_dt - avg_et) * dkm * OP_DAYS) / 1e7
            ann_diesel_ml = (dkm * OP_DAYS / sa["audited_kmpl"]) / 1e6
            under_300_pct = round(100.0 * sa["under_300"] / sa["routes"], 1)
        else:
            avg_dt = (sa["diesel_p"] / sa["audited_kmpl"]) + (11.5 if sa["hill_state"] else 9.6) + 4.8
            avg_et = (1.05 * sa["solar_t"]) + 4.6 + 9.2
            ann_net_cr = 0.0
            ann_diesel_ml = 0.0
            under_300_pct = 0.0
            # Sample state centroid elevation for gap states
            el = dem.sample(sa["def_lat"], sa["def_lon"])
            if el is not None and el > 0:
                sa["max_elev"] = int(round(el))
        lat = round(sa["lat_sum"] / sa["pt_cnt"], 3) if sa["pt_cnt"] else sa["def_lat"]
        lon = round(sa["lon_sum"] / sa["pt_cnt"], 3) if sa["pt_cnt"] else sa["def_lon"]
        states_list.append({
            "slug": st, "name": sa["name"], "srtu": sa["srtu"],
            "cov_tier": sa["cov_tier"], "coverage": sa["coverage"],
            "discom": sa["discom"], "official_fleet": sa["official_fleet"],
            "total_reg_buses": sa["total_reg_buses"],
            "private_other_buses": sa["private_other_buses"],
            "private_share_pct": pvt_share_pct,
            "reg_source": sa["reg_source"],
            "private_market_note": sa["private_market_note"],
            "audited_kmpl": sa["audited_kmpl"], "ebus_2026": sa["ebus_2026"],
            "feeds": sa["feeds"], "routes": sa["routes"], "trips": sa["trips"],
            "buses": sa["buses"], "daily_km": round(sa["daily_km"]),
            "under_300": sa["under_300"],
            "under_300_pct": under_300_pct,
            "hill_routes": sa["hill_routes"], "hill_buses": sa["hill_buses"],
            "urban_buses": sa["urban_buses"],
            "max_climb": sa["max_climb"], "max_elev": sa["max_elev"],
            "avg_climb": round(sa["climb_sum"] / max(1, sa["climb_cnt"])),
            "p_buses": sa["p_buses"][1:], "p_routes": sa["p_routes"][1:],
            "p_dkm": [round(x) for x in sa["p_dkm"][1:]],
            "diesel_p": sa["diesel_p"], "grid_t": sa["grid_t"], "solar_t": sa["solar_t"],
            "avg_dt": round(avg_dt, 1), "avg_et": round(avg_et, 1),
            "ann_net_cr": round(ann_net_cr), "ann_diesel_ml": round(ann_diesel_ml, 1),
            "lat": lat, "lon": lon,
        })

    raw_hubs = sorted(global_hubs.values(), key=lambda x: -x[0])
    top_hubs = []
    for val in raw_hubs:
        la, lo = val[3], val[4]
        if any(haversine_km(la, lo, h["lat"], h["lon"]) < 55.0 for h in top_hubs):
            continue
        nm = val[2]
        if len(nm) < 3 or nm.replace("-", "").isdigit():
            nm = f"{STATE_META[val[5]][0]} Hub"
        top_hubs.append({
            "name": nm, "state": val[5], "state_name": STATE_META[val[5]][0],
            "lat": round(la, 3), "lon": round(lo, 3),
            "long_km_day": round(val[0]), "corridors": val[1],
        })
        if len(top_hubs) >= 40:
            break

    phase_labels = [
        ("Phase 1 (2026–2029)", "Urban Depots, Trunks & Hill/Ghat Express"),
        ("Phase 2 (2030–2034)", "2030 LFP Inflection + Daytime Solar Depots"),
        ("Phase 3 (2035–2039)", "Subsidized Rural: 190 kWh + 20m Halt / BaaS / 2nd-Life"),
        ("Phase 4 (2040–2045)", "Long-Haul (>300 km): NH Swap Corridors & LMFP"),
    ]
    phases_summary = []
    for p in (1, 2, 3, 4):
        dkm = phase_dkm[p]
        phases_summary.append({
            "phase": p, "label": phase_labels[p - 1][0], "title": phase_labels[p - 1][1],
            "routes": phase_routes[p], "buses": phase_buses[p],
            "bus_share_pct": round(100.0 * phase_buses[p] / max(1, tot_buses), 1),
            "daily_km": round(dkm), "annual_diesel_ml": round((dkm * OP_DAYS / 4.8) / 1e6, 1),
        })

    payload = {
        "meta": {
            "generated_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "source": "reclaimchennai/India_GTFS (74 bus feeds) + MoRTH SRTU Audited KMPL + MoRTH RTYB/Vahan Registered Private & Total Bus Fleets + SERC 2025-26 EV Tariffs + AWS Terrarium DEM",
            "total_states": len(states_list), "total_feeds": len(zips),
            "total_routes": tot_routes, "total_buses": tot_buses,
            "total_official_srtu_fleet": tot_official_fleet,
            "total_registered_buses": tot_reg_buses,
            "total_private_other_buses": tot_private_buses,
            "national_private_share_pct": round(100.0 * tot_private_buses / max(1, tot_reg_buses), 1),
            "total_ebus_2026_baseline": tot_ebus_2026,
            "total_daily_km": round(tot_dkm),
            "under_300_routes": tot_under300,
            "under_300_pct": round(100.0 * tot_under300 / max(1, tot_routes), 1),
            "hill_routes": tot_hill_r, "hill_buses": tot_hill_b,
            "urban_buses": tot_urban_b, "corridors_drawn": len(selected_corridors),
        },
        "phases": phases_summary,
        "states": states_list,
        "hubs": top_hubs,
        "corridors": selected_corridors,
        "geo": load_india_geo(),
    }

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
    OUT_PATH.write_text(raw, encoding="utf-8")
    print(f"\nWrote {OUT_PATH}: {len(raw)/1024:.1f} KB")
    print(json.dumps(payload["meta"], indent=2))
    print("Top 10 Hill/DEM Climbs across states:")
    for s in sorted(states_list, key=lambda x: -x["max_climb"])[:10]:
        print(f"  {s['name']:18s}: KMPL {s['audited_kmpl']} | max climb +{s['max_climb']:4d} m | peak {s['max_elev']:4d} m | DEM hill buses: {s['hill_buses']:5,} | 2026 e-bus base: {s['ebus_2026']:4,}")


if __name__ == "__main__":
    main()
