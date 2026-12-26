"""Overviews: thinned centres and simplified outlines in a cache file beside the store."""

import json
import os
import signal
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import pyarrow as pa
import pytest
import shapely
from fastapi.testclient import TestClient

from compass_studio import serve
from compass_studio.annot import overview as ov
from compass_studio.annot.schema import SQLITE_DDL, TYPE_CODE
from compass_studio.annot.store import AnnotationStore
from compass_studio.app import Dataset, create_app
from compass_studio.imaging.pyramid import SyntheticPyramid
from conftest import HOST, TOKEN

W, H = 40_000, 30_000


def blob(rng, cx, cy, r, n):
    t = np.linspace(0, 2 * np.pi, n, endpoint=False)
    q = r * (1 + 0.05 * rng.standard_normal(n))
    return np.column_stack([cx + q * np.cos(t), cy + q * np.sin(t)])


@pytest.fixture(scope="module")
def store_path(tmp_path_factory):
    """3 groups; 20,000 cells (dense in one corner), 30 regions with holes of all sizes, one of 6,000 vertices."""
    rng = np.random.default_rng(3)
    p = tmp_path_factory.mktemp("ov") / "s.ann.sqlite"
    c = sqlite3.connect(p)
    c.executescript(SQLITE_DDL)
    c.executemany("INSERT INTO meta VALUES (?, ?)", [("schema_version", "1"), ("image_width", str(W)), ("image_height", str(H))])
    c.execute("INSERT INTO layers VALUES (1, 'l'), (2, 'pts')")
    c.executemany("INSERT INTO groups VALUES (?, 1, ?)", [(2, "a"), (4, "b"), (7, "c")])
    c.execute("INSERT INTO groups VALUES (8, 2, 'p')")
    polys = []
    for i in range(20_000):
        cx, cy = rng.random(2) * ((W, H) if i % 4 else (3000, 3000))
        polys.append(shapely.Polygon(blob(rng, cx, cy, rng.uniform(4, 25), 8)))
    for i in range(30):
        cx, cy, r = rng.uniform(4000, W - 4000), rng.uniform(4000, H - 4000), rng.uniform(300, 3000)
        holes = [blob(rng, cx + r / 2 * np.cos(a), cy + r / 2 * np.sin(a), s, 12) for a, s in ((0, r / 5), (2, r / 40), (4, 3))]
        polys.append(shapely.Polygon(blob(rng, cx, cy, r, 6000 if i == 0 else 400), holes).buffer(0))
    polys = [g if g.geom_type == "Polygon" else max(g.geoms, key=lambda x: x.area) for g in polys]
    ids = rng.permutation(len(polys)) + 1
    for i, g in zip(ids.tolist(), polys):
        c.execute("INSERT INTO objects VALUES (?, ?, NULL, ?, NULL, ?, ?, ?, ?)", (i, TYPE_CODE["POLYGON"], shapely.to_wkb(g), *g.bounds))
        c.execute("INSERT INTO object_groups VALUES (?, ?)", (i, (2, 4, 7)[i % 3]))
    c.execute("INSERT INTO object_groups VALUES (1, 2) ON CONFLICT DO NOTHING")  # in two groups: counts for the smallest
    c.execute("INSERT INTO objects VALUES (90000, 1, NULL, ?, NULL, 5, 5, 5, 5)", (shapely.to_wkb(shapely.Point(5, 5)),))
    c.execute("INSERT INTO object_groups VALUES (90000, 8)")
    c.commit()
    c.close()
    return p


@pytest.fixture(scope="module")
def built(store_path, tmp_path_factory):
    out = tmp_path_factory.mktemp("cache") / "s.overview-cache.sqlite"
    ov.build(store_path, out)
    return ov.load(out, store_path)


def table(b) -> pa.Table:
    return pa.ipc.open_stream(b).read_all()


def tiles(o, level, kind):
    side = 512 * 2 ** level
    for c in range(-(-W // side)):
        for r in range(-(-H // side)):
            b = o.tile(1, level, kind, c, r)
            if b:
                yield (c * side, r * side, (c + 1) * side, (r + 1) * side), table(b)


@pytest.mark.parametrize("level", [4, 5, 6, 7])
def test_centres_keep_one_real_object_per_cell_and_group(built, store_path, level):
    s = AnnotationStore(store_path)
    ids, gids, xy = s.centroids(1, (0, 0, W, H), max_area=ov.MIN_AREA * 4 ** level)
    g = s.group_index(1, gids)
    s.close()
    got = pa.concat_tables([t.replace_schema_metadata(None) for _, t in tiles(built, level, "centres")])
    gi = got["object_id"].to_numpy()
    assert len(np.unique(gi)) == len(gi)
    where = np.searchsorted(ids, gi)
    assert (ids[where] == gi).all()  # real objects at their places, all under the limit
    assert (np.abs(np.stack([got["x"], got["y"]], 1) - xy[where]) < 0.01).all() and (got["group"].to_numpy() == g[where]).all()
    cell = ov.CELL * 2 ** level
    best = {}
    for i, k in zip(ids.tolist(), zip(*np.floor(xy / cell).astype(int).T.tolist(), g.tolist())):
        best[k] = max(best.get(k, 0), i)
    assert sorted(best.values()) == sorted(gi.tolist())  # every occupied cell and group, by its highest id
    # count: all objects of the group in the surrounding pixel of the coarsest zoom; ascending, ties by group
    big = {}
    keys = dict(zip(ids.tolist(), zip(*np.floor(xy / 2 ** (level + 1)).astype(int).T.tolist(), g.tolist())))
    for k in keys.values():
        big[k] = big.get(k, 0) + 1
    for _, t in tiles(built, level, "centres"):
        rows = list(zip(t["count"].to_pylist(), (-t["group"].to_numpy().astype(int)).tolist(), t["object_id"].to_pylist()))
        assert rows == sorted(rows) and all(n == big[keys[i]] for n, _, i in rows)
    assert level < 7 or len(gi) < len(ids) * 0.95


@pytest.mark.parametrize("level", [4, 5, 6, 7])
def test_shapes_and_centres_split_the_layer(built, store_path, level):
    s = AnnotationStore(store_path)
    b = s.polygons(1, (0, 0, W, H), min_area=ov.MIN_AREA * 4 ** level)
    exact = dict(zip(b.object_ids.tolist(), (shapely.from_wkb(w) for _, _, w in s.query_rows(1, (0, 0, W, H), min_area=ov.MIN_AREA * 4 ** level))))
    s.close()
    px, seen = 2 ** level, {}
    for box, t in tiles(built, level, "shapes"):
        omitted = json.loads(t.schema.metadata[b"omitted"])
        if omitted:
            many = table(ov.encode(pa.concat_tables([table(x).replace_schema_metadata(None) for x in built.polygons(1, level, [i for i, _ in omitted])]), {}))
            t = pa.concat_tables([t.replace_schema_metadata(None), many.replace_schema_metadata(None)])
        ids = t["object_id"].to_pylist()
        meets = {i for i, g in exact.items() if g.bounds[0] <= box[2] and g.bounds[2] >= box[0] and g.bounds[1] <= box[3] and g.bounds[3] >= box[1]}
        assert meets - {i for i in meets if min(abs(g - e) for g in exact[i].bounds for e in box) < 1} <= set(ids) <= meets
        for r in t.to_pylist():
            seen[r["object_id"]] = r
    assert set(seen) == set(exact)
    for i, r in seen.items():
        xy = np.array(r["coords"]).reshape(-1, 2)
        rings = np.split(xy, r["holes"])
        e, used = exact[i], np.zeros(len(xy), bool)
        used[r["triangles"]] = True
        filled = [h for h, u in zip(rings[1:], np.split(used, r["holes"])[1:]) if u.any()]
        g = shapely.Polygon(rings[0], filled)
        assert abs(r["area"] / np.prod(np.subtract(e.bounds[2:], e.bounds[:2])) - 1) < 1e-3
        assert shapely.hausdorff_distance(shapely.LinearRing(rings[0]), e.exterior) <= 1.5 * px
        assert len(rings) - 1 <= len(e.interiors) and all(shapely.Polygon(h).area > 0.9 * px * px for h in filled)
        assert sum(shapely.Polygon(h).area > 4 * px * px for h in e.interiors) <= len(filled)
        # every hole has an outline within a pixel or so, also those too small to leave unfilled
        if len(xy) > 4:
            drawn = shapely.MultiLineString([np.vstack([h, h[:1]]) for h in rings[1:]])
            assert all(shapely.distance(h, drawn) <= 1.5 * px for h in e.interiors)
        tri = xy[np.array(r["triangles"])].reshape(-1, 3, 2)
        d1, d2 = tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]
        area = np.abs(d1[:, 0] * d2[:, 1] - d1[:, 1] * d2[:, 0]).sum() / 2
        assert abs(area - g.area) <= max(0.03 * g.area, 2 * px * px)


def test_counts_are_the_stores(built, store_path):
    s = AnnotationStore(store_path)
    assert built.counts == {lid: s.counts(lid) for lid in s.layers}
    s.close()
    assert set(built.levels) == {1}  # the point layer has none


def copy(store_path, folder):
    p = folder / "s.ann.sqlite"
    p.write_bytes(store_path.read_bytes())
    return p


def test_changed_store_or_version_makes_it_invalid(store_path, tmp_path, monkeypatch):
    p, out = copy(store_path, tmp_path), tmp_path / "s.overview-cache.sqlite"
    ov.build(p, out)
    cache = ov.OverviewCache(p, [out])
    assert cache.state() == "ready"
    with monkeypatch.context() as m:
        m.setattr(ov, "OVERVIEW_VERSION", ov.OVERVIEW_VERSION + 1)
        assert ov.load(out, p) is None
    c = sqlite3.connect(p)
    c.execute("PRAGMA journal_mode = WAL")
    c.execute("PRAGMA wal_autocheckpoint = 0")
    c.commit()
    ov.build(p, out)
    assert cache.state() == "ready"
    c.execute("DELETE FROM objects WHERE object_id = 5")
    c.commit()  # only in the write-ahead log
    assert cache.get() is None and cache.state() == "off"
    ov.build(p, out)
    assert cache.get().counts[1]["polygon"] == 20_029
    c.close()


def test_failed_build_leaves_nothing_and_old_leftovers_go(store_path, tmp_path, monkeypatch):
    out = tmp_path / "s.overview-cache.sqlite"
    gone = subprocess.run([sys.executable, "-c", "import os; print(os.getpid())"], capture_output=True, text=True).stdout.strip()
    old, running = Path(f"{out}.tmp-{gone}"), Path(f"{out}.tmp-{os.getppid()}")
    old.write_bytes(b"half")
    running.write_bytes(b"of another server")
    with monkeypatch.context() as m:
        m.setattr(ov, "_layer", lambda *a: 1 / 0)
        with pytest.raises(ZeroDivisionError):
            ov.build(store_path, out)
    assert [p.name for p in tmp_path.iterdir()] == [running.name]
    out.write_bytes(b"not a database, though it has the name")
    assert ov.load(out, store_path) is None
    ov.build(store_path, out)
    assert ov.load(out, store_path)


def app_client(store, places, **kw):
    ds = Dataset.open("s", store, None)
    ds.overview = ov.OverviewCache(store, places) if places else None
    c = TestClient(create_app({"img": SyntheticPyramid(W, H)}, TOKEN, {HOST}, set(), datasets={"s": ds}, **kw), base_url=f"http://{HOST}")
    c.headers["Authorization"] = f"Bearer {TOKEN}"
    return c


def wait_ready(c):
    for _ in range(300):
        s = c.get("/api/v1/stores").json()[0]["overview"]
        if s != "building":
            return s
        time.sleep(0.1)


def test_server_builds_serves_and_drops_it(store_path, tmp_path):
    p, out = copy(store_path, tmp_path), tmp_path / "s.overview-cache.sqlite"
    with app_client(p, [out]) as c:
        assert "overview" in c.get("/api/v1/info").json()["capabilities"]
        assert wait_ready(c) == "ready"
        layer = c.get("/api/v1/layers").json()[0]
        assert layer["overview"] == {"levels": [4, 5, 6, 7, 8], "min_area": 4}
        r = c.get("/api/v1/layers/s:1/overview/6/0/0/centres")
        assert table(r.content).num_rows and r.headers["cache-control"] == "private, no-cache"
        big = json.loads(table(c.get("/api/v1/layers/s:1/overview/4/1/1/shapes").content).schema.metadata.get(b"omitted", b"[]"))
        for i, n in big:
            t = table(c.get(f"/api/v1/layers/s:1/overview/4/polygons?ids={i}").content)
            assert t["object_id"].to_pylist() == [i] and len(t["coords"][0]) == 2 * n
        before = c.get("/api/v1/layers/s:1/tiles/6/0/0").content
        os.utime(p, ns=(1, 1))  # the store changed
        assert c.get("/api/v1/layers/s:1/overview/6/0/0/centres").status_code == 410
        assert c.get("/api/v1/layers/s:1").json()["overview"] is None
        assert c.get("/api/v1/layers/s:1/tiles/6/0/0").content == before  # the live tiles still work


def test_server_without_overview(store_path):
    with app_client(store_path, None) as c:
        assert "overview" not in c.get("/api/v1/info").json()["capabilities"]
        assert c.get("/api/v1/stores/s").json()["overview"] == "off"
        assert c.get("/api/v1/layers/s:1/overview/6/0/0/centres").status_code == 410
        assert table(c.get("/api/v1/layers/s:1/tiles/6/0/0").content).num_rows


def test_unwritable_place_falls_back_to_live_tiles(store_path, tmp_path):
    (tmp_path / "file").write_text("")
    with app_client(store_path, [tmp_path / "file" / "s.overview-cache.sqlite"]) as c:
        assert wait_ready(c) == "off"
        assert table(c.get("/api/v1/layers/s:1/tiles/6/0/0").content).num_rows


def test_places(store_path, tmp_path, monkeypatch):
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path / "xdg"))
    p = copy(store_path, tmp_path)
    beside, user = tmp_path / "s.overview-cache.sqlite", ov.user_cache_path(p)
    assert user.is_relative_to(tmp_path / "xdg") and "s.ann" not in user.name
    assert serve.overview_places("s", p, None, False)[0] == beside
    assert serve.overview_places("s", p, tmp_path / "side", False)[0] == tmp_path / "side" / "s.overview-cache.sqlite"
    assert serve.overview_places("s", p, tmp_path / "side", True)[0] == user
    tmp_path.chmod(0o555)
    try:
        assert os.geteuid() == 0 or serve.overview_places("s", p, None, False)[0] == user
    finally:
        tmp_path.chmod(0o755)


def test_read_only_build_ahead_writes_nothing_beside_the_store(store_path, tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path / "xdg"))
    d = tmp_path / "data"
    d.mkdir()
    p = copy(store_path, d)
    for said in (" MB in ", "up to date"):
        with pytest.raises(SystemExit) as e:
            serve.main([str(p), "--read-only", "--build-overviews"])
        assert e.value.code == 0 and said in capsys.readouterr().out
    assert [x.name for x in d.iterdir()] == ["s.ann.sqlite"]
    assert (tmp_path / "xdg" / "compass-studio" / "overview").stat().st_mode & 0o777 == 0o700
    with pytest.raises(SystemExit) as e:
        serve.main([str(p), "--build-overviews"])  # finds the one in the user's cache
    assert e.value.code == 0 and "up to date" in capsys.readouterr().out


@pytest.mark.skipif(not hasattr(signal, "SIGKILL"), reason="needs signals")
def test_interrupted_build_leaves_no_overview(store_path, tmp_path):
    out = tmp_path / "s.overview-cache.sqlite"
    code = ("import sys, time; from pathlib import Path; from compass_studio.annot import overview as ov\n"
            "ov._layer = lambda *a: (print('go', flush=True), time.sleep(60))\n"
            "ov.build(Path(sys.argv[1]), Path(sys.argv[2]))")
    p = subprocess.Popen([sys.executable, "-c", code, str(store_path), str(out)], stdout=subprocess.PIPE)
    assert p.stdout.readline() == b"go\n"
    p.kill()
    p.wait()
    assert len(list(tmp_path.iterdir())) == 1 and not out.exists()  # its unfinished file
    cache = ov.OverviewCache(store_path, [out])
    assert cache.state() == "off"
    ov.build(store_path, out)
    assert cache.state() == "ready" and [x.name for x in tmp_path.iterdir()] == [out.name]
