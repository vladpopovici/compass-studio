"""Read-only annotation store: schema check, bbox queries, decoders, tiles."""

import sqlite3

import numpy as np
import pyarrow as pa
import pytest
import shapely

from compass_studio.annot.schema import SQLITE_DDL, TYPE_CODE
from compass_studio.annot.store import (AnnotationStore, SchemaError, decode_polygons, encode_ipc,
                                        polygon_tile)
from compass_studio.synth.generate import Params, generate


@pytest.fixture(scope="module")
def store(tmp_path_factory):
    d = tmp_path_factory.mktemp("s")
    generate(d, "t", Params(width=20_000, height=10_000, points=2000, cells=3000, regions=4,
                            region_vertices=(100, 200), region_radius_px=(300.0, 900.0)),
             arrow=False, log=lambda m: None)
    s = AnnotationStore(d / "t.ann.sqlite")
    yield s
    s.close()


def test_layers_and_points(store):
    assert store.layers == {1: "points", 2: "cells", 3: "regions"}
    oid, gid, xy = store.points(1)
    assert len(oid) == 2000 and set(gid.tolist()) <= {g.id for g in store.groups[1]}
    assert oid.dtype == np.int64
    assert (xy >= 0).all() and (xy[:, 0] <= 20_000).all()


def test_bbox_query_matches_brute_force(store):
    bbox = (5000.0, 2000.0, 9000.0, 6000.0)
    got = {r[0] for r in store.query_rows(2, bbox)}
    c = store._conn
    expect = {oid for oid, x0, y0, x1, y1 in c.execute(
        "SELECT o.object_id, min_x, min_y, max_x, max_y FROM objects o "
        "JOIN object_groups og USING(object_id) JOIN groups g USING(group_id) "
        "WHERE g.layer_id = 2")
        if x1 >= bbox[0] and x0 <= bbox[2] and y1 >= bbox[1] and y0 <= bbox[3]}
    assert got == expect and got


def test_decoders_agree_and_tile_roundtrip(store):
    rows = store.query_rows(2, (0, 0, 20_000, 10_000))
    a, b = decode_polygons(rows, "direct"), decode_polygons(rows, "shapely")
    np.testing.assert_array_equal(a.starts, b.starts)
    np.testing.assert_array_equal(a.xy, b.xy)
    tile = pa.ipc.open_stream(encode_ipc(polygon_tile(a, store.group_index(2, a.group_ids)))).read_all()
    assert tile.num_rows == len(rows)
    assert tile.schema.metadata[b"schema"] == b"polygon-tile" and tile.schema.metadata[b"version"] == b"1"
    assert set(tile["group"].to_pylist()) <= set(range(len(store.groups[2])))
    ring = np.asarray(tile["coords"][7].as_py()).reshape(-1, 2)
    tri = np.asarray(tile["triangles"][7].as_py()).reshape(-1, 3)
    area = sum(shapely.Polygon(ring[t]).area for t in tri)
    assert area == pytest.approx(shapely.Polygon(ring).area, rel=1e-4)


def test_holes(tmp_path):
    p = tmp_path / "h.ann.sqlite"
    c = sqlite3.connect(p)
    c.executescript(SQLITE_DDL)
    c.execute("INSERT INTO meta VALUES ('schema_version', '1')")
    c.execute("INSERT INTO layers VALUES (1, 'l')")
    c.execute("INSERT INTO groups VALUES (1, 1, 'g')")
    poly = shapely.Polygon([(0, 0), (100, 0), (100, 100), (0, 100)],
                           [[(20, 20), (40, 20), (40, 40), (20, 40)]])
    c.execute("INSERT INTO objects VALUES (0, ?, NULL, ?, NULL, 0, 0, 100, 100)",
              (TYPE_CODE["POLYGON"], shapely.to_wkb(poly)))
    c.execute("INSERT INTO object_groups VALUES (0, 1)")
    c.commit()
    c.close()
    s = AnnotationStore(p)
    for dec in ("direct", "shapely"):
        b = s.polygons(1, (0, 0, 10, 10), decoder=dec)
        assert b.starts.tolist() == [0, 8] and b.hole_starts[0].tolist() == [4]
        t = pa.ipc.open_stream(encode_ipc(polygon_tile(b, s.group_index(1, b.group_ids)))).read_all()
        assert t["holes"][0].as_py() == [4]
        xy = np.asarray(t["coords"][0].as_py()).reshape(-1, 2)
        tri = np.asarray(t["triangles"][0].as_py()).reshape(-1, 3)
        assert sum(shapely.Polygon(xy[k]).area for k in tri) == pytest.approx(poly.area)


def test_refuses_unknown_schema(tmp_path):
    p = tmp_path / "x.ann.sqlite"
    c = sqlite3.connect(p)
    c.executescript(SQLITE_DDL)
    c.execute("INSERT INTO meta VALUES ('schema_version', '99')")
    c.commit()
    c.close()
    with pytest.raises(SchemaError):
        AnnotationStore(p)


def test_features_objects_centroids(store):
    rows = store.query_rows(2, (0, 0, 20_000, 10_000))
    ids = [r[0] for r in rows[:5]]
    feats = store.features(2, ids)
    assert {f["id"] for f in feats} == set(ids) and feats[0]["geometry"]["type"] == "Polygon"
    objs = store.objects(2, ids)
    assert {o["object_id"] for o in objs} == set(ids) and all(isinstance(o["values"], dict) for o in objs)
    assert store.counts(2) == {"polygon": 3000}
    # centroids: each object in exactly one tile of a 2x1 split
    a = store.centroids(2, (0, 0, 10_000, 10_000))[0]
    b = store.centroids(2, (10_000, 0, 20_000, 10_000))[0]
    assert not set(a.tolist()) & set(b.tolist()) and len(a) + len(b) == 3000


def _reference(store, layer, bbox, columns, cond, extra):
    """The box query without a fixed join order, from the plain bbox columns' R-tree."""
    x0, y0, x1, y1 = bbox
    gids = ",".join(str(g.id) for g in store.groups[layer])
    return store._conn.execute(
        f"SELECT o.object_id, MIN(og.group_id), {columns} FROM objects_rtree r "
        f"JOIN objects o ON o.object_id = r.object_id JOIN object_groups og ON og.object_id = o.object_id "
        f"WHERE r.max_x >= ? AND r.min_x <= ? AND r.max_y >= ? AND r.min_y <= ? {cond} "
        f"AND o.type_code = ? AND og.group_id IN ({gids}) GROUP BY o.object_id",
        (x0, x1, y0, y1, *extra, TYPE_CODE["POLYGON"])).fetchall()


@pytest.fixture(scope="module")
def grouped(tmp_path_factory):
    """A store without ANALYZE statistics, with some cells in several groups."""
    d = tmp_path_factory.mktemp("g")
    generate(d, "t", Params(width=20_000, height=10_000, points=500, cells=3000, regions=4,
                            region_vertices=(100, 200), region_radius_px=(300.0, 900.0)),
             arrow=False, log=lambda m: None)
    c = sqlite3.connect(d / "t.ann.sqlite")
    gids = [g for (g,) in c.execute("SELECT group_id FROM groups WHERE layer_id = 2 ORDER BY group_id")]
    cells = [o for (o,) in c.execute("SELECT object_id FROM object_groups WHERE group_id >= ? AND group_id <= ? "
                                     "ORDER BY object_id", (gids[0], gids[-1]))]
    c.executemany("INSERT OR IGNORE INTO object_groups VALUES (?, ?)",
                  [(o, g) for o in cells[::7] for g in (gids[0], gids[-1])])
    c.commit()
    # the generator runs ANALYZE; COMPASS does not
    for (n,) in c.execute("SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'").fetchall():
        c.execute(f"DROP TABLE {n}")
    c.commit()
    assert c.execute("SELECT count(*) FROM (SELECT 1 FROM object_groups GROUP BY object_id "
                     "HAVING count(*) > 1)").fetchone()[0] > 100
    assert not c.execute("SELECT 1 FROM sqlite_master WHERE name LIKE 'sqlite_stat%'").fetchall()
    c.close()
    s = AnnotationStore(d / "t.ann.sqlite")
    yield s
    s.close()


@pytest.mark.parametrize("bbox", [(5000.0, 2000.0, 9000.0, 6000.0), (0.0, 0.0, 20_000.0, 10_000.0),
                                  (30_000.0, 0.0, 31_000.0, 1000.0)])
def test_box_queries_match_reference(grouped, bbox):
    area = "AND (r.max_x - r.min_x) * (r.max_y - r.min_y)"
    for layer in (2, 3):
        for cut in (None, 300.0, 1e5):
            cond, extra = ("", ()) if cut is None else (f"{area} >= ?", (cut,))
            assert grouped.query_rows(layer, bbox, min_area=cut) == \
                _reference(grouped, layer, bbox, "o.wkb", cond, extra)
            cond = cond.replace(">=", "<")
            want = [r for r in _reference(grouped, layer, bbox, "(r.min_x + r.max_x) / 2, (r.min_y + r.max_y) / 2",
                                          cond, extra)
                    if bbox[0] <= r[2] < bbox[2] and bbox[1] <= r[3] < bbox[3]]
            ids, gids, xy = grouped.centroids(layer, bbox, max_area=cut)
            assert list(zip(ids.tolist(), gids.tolist(), *xy.T.tolist())) == want


def test_box_queries_read_the_rtree_first(grouped):
    """Without ANALYZE statistics the planner used to walk every polygon and probe the R-tree by id."""
    seen = []
    c = grouped._conn
    c.set_trace_callback(seen.append)
    try:
        grouped.query_rows(2, (0, 0, 500, 500))
        grouped.query_rows(2, (0, 0, 500, 500), min_area=10.0)
        grouped.centroids(2, (0, 0, 500, 500))
        grouped.centroids(2, (0, 0, 500, 500), max_area=10.0)
    finally:
        c.set_trace_callback(None)
    sqls = [s for s in seen if "FROM objects_rtree r" in s]
    assert len(sqls) == 4
    for sql in sqls:
        loops = [r[3] for r in c.execute("EXPLAIN QUERY PLAN " + sql) if r[3].startswith(("SCAN", "SEARCH"))]
        # index 2 is the R-tree's box search (1 is a lookup by id)
        assert loops[0].startswith("SCAN r VIRTUAL TABLE INDEX 2:"), loops
