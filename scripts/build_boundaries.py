"""Build the display boundaries in data/ from the OCHA COD-AB source files.

    pip install shapely pyproj
    python scripts/build_boundaries.py

The files in boundaries/source/ are unmodified and remain the source of truth. This script
checks them, writes simplified copies for the web map, and checks those too. Run it only when
the source files change. It stops without writing if any check fails.
"""

import json
import sys
from pathlib import Path

import shapely
from pyproj import Transformer
from shapely.geometry import mapping, shape

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "boundaries" / "source"
DATA = ROOT / "data"

TOLERANCE = 100  # metres, for coverage simplification; one screen pixel is about 75 m at the closest zoom
MAX_SHIFT = 100  # metres; the largest accepted distance between a source line and its display copy
DECIMALS = 5  # about 1 m
EQUAL_AREA = "+proj=laea +lat_0=9 +lon_0=8.5 +ellps=WGS84 +units=m"

ZONES = {
    "North Central": "Benue, Federal Capital Territory, Kogi, Kwara, Nasarawa, Niger, Plateau",
    "North East": "Adamawa, Bauchi, Borno, Gombe, Taraba, Yobe",
    "North West": "Jigawa, Kaduna, Kano, Katsina, Kebbi, Sokoto, Zamfara",
    "South East": "Abia, Anambra, Ebonyi, Enugu, Imo",
    "South South": "Akwa Ibom, Bayelsa, Cross River, Delta, Edo, Rivers",
    "South West": "Ekiti, Lagos, Ogun, Ondo, Osun, Oyo",
}
ZONE_OF = {state: zone for zone, states in ZONES.items() for state in states.split(", ")}

to_metres = Transformer.from_crs(4326, EQUAL_AREA, always_xy=True).transform
to_degrees = Transformer.from_crs(EQUAL_AREA, 4326, always_xy=True).transform


def project(geometry, function):
    return shapely.transform(geometry, function, interleaved=False)


def read(name, key):
    features = json.loads((SOURCE / name).read_text(encoding="utf-8"))["features"]
    return {f["properties"][key]: shape(f["geometry"]) for f in features}


def check(label, states, country):
    """Report on a set of state polygons (in metres) and return a list of problems."""
    shapes = list(states.values())
    tree = shapely.STRtree(shapes)
    left, right = tree.query(shapes, predicate="intersects")
    overlap = sum(shapes[a].intersection(shapes[b]).area for a, b in zip(left, right, strict=True) if a < b)
    union = shapely.union_all(shapes)
    holes = shapely.get_num_interior_rings(shapely.get_parts(union)).sum()
    west, south, east, north = project(union, to_degrees).bounds
    results = {
        "features": len(states),
        "vertices": int(shapely.get_num_coordinates(shapes).sum()),
        "invalid": sum(not s.is_valid for s in shapes),
        "empty": sum(s.is_empty for s in shapes),
        "overlap_m2": round(overlap, 2),
        "gaps": int(holes),
        "union_minus_country_m2": round(union.difference(country).area, 2),
        "country_minus_union_m2": round(country.difference(union).area, 2),
        "area_km2": round(union.area / 1e6, 1),
        "bounds": [round(v, 4) for v in (west, south, east, north)],
    }
    print(label, json.dumps(results, indent=2))
    problems = [k for k in ("invalid", "empty", "gaps") if results[k]]
    problems += [k for k in ("overlap_m2", "union_minus_country_m2", "country_minus_union_m2") if results[k] > 1]
    if set(states) != set(ZONE_OF):
        problems.append("state names")
    if not (2 < west < east < 15 and 4 < south < north < 14):
        problems.append("coordinate order or reference system")
    return problems


def largest_shift(original, simplified):
    """Largest distance from a source vertex to the display line. Simplifying only drops vertices, so this is the full error."""
    line = simplified.boundary
    shapely.prepare(line)
    return shapely.distance(shapely.points(shapely.get_coordinates(original)), line).max()


def write(name, features):
    text = json.dumps({"type": "FeatureCollection", "features": features}, ensure_ascii=False, separators=(",", ":"))
    (DATA / name).write_text(text, encoding="utf-8")
    print(f"{name}: {len(text.encode()) // 1024} KB")


def feature(geometry, **properties):
    if geometry.geom_type == "MultiPolygon" and len(geometry.geoms) == 1:
        geometry = geometry.geoms[0]
    return {"type": "Feature", "properties": properties, "geometry": mapping(geometry)}


def main():
    source = {name: project(g, to_metres) for name, g in sorted(read("nga_admin1.geojson", "adm1_name").items())}
    country = project(read("nga_admin0.geojson", "adm0_name")["Nigeria"], to_metres)
    problems = check("Source", source, country)

    # Coverage simplification moves each shared border once, so neighbours stay joined.
    simplified = shapely.coverage_simplify(list(source.values()), TOLERANCE)
    display = {
        name: shapely.transform(project(g, to_degrees), lambda xy: xy.round(DECIMALS))
        for name, g in zip(source, simplified, strict=True)
    }
    outline = shapely.union_all(list(display.values()))
    in_metres = {name: project(g, to_metres) for name, g in display.items()}
    problems += check("Display", in_metres, project(outline, to_metres))

    shift = max(largest_shift(source[name], in_metres[name]) for name in source)
    parts = [sum(int(shapely.get_num_geometries(g)) for g in group.values()) for group in (source, display)]
    print(f"Largest shift from the source: {shift:.0f} m. Polygon parts, source and display: {parts}")
    if shift > MAX_SHIFT:
        problems.append("shift")
    if problems:
        sys.exit(f"Not written. Failed checks: {', '.join(problems)}")

    write("nigeria_states.geojson", [feature(g, state=name, zone=ZONE_OF[name]) for name, g in display.items()])
    write("nigeria_outline.geojson", [feature(outline, name="Nigeria")])


if __name__ == "__main__":
    main()
