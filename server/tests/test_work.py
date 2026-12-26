"""Large polygons sent and computed once, and annotation work in processes."""

import asyncio
import json
import multiprocessing
import os
import signal
import sqlite3
import time

import numpy as np
import pyarrow as pa
import pytest
import shapely

from compass_studio.annot.schema import SQLITE_DDL, TYPE_CODE
from compass_studio.annot.work import PolygonCache
from compass_studio.app import Dataset, create_app
from compass_studio.imaging.pyramid import SyntheticPyramid
from conftest import HOST, TOKEN
from fastapi.testclient import TestClient

HOLES = 40


def ring(cx, cy, r, n):
    t = np.linspace(0, 2 * np.pi, n, endpoint=False)
    return np.column_stack([cx + r * np.cos(t), cy + r * np.sin(t)])


@pytest.fixture(scope="module")
def big_store(tmp_path_factory):
    """Two groups; 5 small squares and two polygons above 1000 vertices over the whole 8192 px image,
    the larger one (id 3, between small ids) with holes."""
    p = tmp_path_factory.mktemp("big") / "b.ann.sqlite"
    c = sqlite3.connect(p)
    c.executescript(SQLITE_DDL)
    c.executemany("INSERT INTO meta VALUES (?, ?)", [("schema_version", "1"), ("image_width", "8192"),
                                                     ("image_height", "8192")])
    c.execute("INSERT INTO layers VALUES (1, 'l')")
    c.executemany("INSERT INTO groups VALUES (?, 1, ?)", [(1, "a"), (2, "b")])
    holes = [ring(1500 + 700 * (i % 8), 2500 + 700 * (i // 8), 200, 20) for i in range(HOLES)]
    polys = {i: shapely.box(100 * i, 50, 100 * i + 40, 90) for i in (1, 2, 4, 6, 7)}
    polys[3] = shapely.Polygon(ring(4096, 4096, 4000, 3000), holes)
    polys[5] = shapely.Polygon(ring(4096, 4096, 3900, 1500))
    for i, g in polys.items():
        c.execute("INSERT INTO objects VALUES (?, ?, NULL, ?, NULL, ?, ?, ?, ?)",
                  (i, TYPE_CODE["POLYGON"], shapely.to_wkb(g), *g.bounds))
        c.execute("INSERT INTO object_groups VALUES (?, ?)", (i, 1 + i % 2))
    c.commit()
    c.close()
    return p, polys


def serve(tmp_path, store, processes, sidecar=True):
    ds = Dataset.open("s", store, tmp_path / "s.curation.sqlite" if sidecar else None)
    app = create_app({"img": SyntheticPyramid(8192, 8192)}, TOKEN, {HOST}, set(), datasets={"s": ds},
                     annotation_processes=processes)
    c = TestClient(app, base_url=f"http://{HOST}")
    c.headers["Authorization"] = f"Bearer {TOKEN}"
    return c


@pytest.fixture(params=[0, 2])
def api(request, tmp_path, big_store):
    with serve(tmp_path, big_store[0], request.param) as c:
        yield c


def arrow(r):
    assert r.status_code == 200, r.text
    return pa.ipc.open_stream(r.content).read_all()


def test_complete_tiles_stay_v1(api, big_store):
    t = arrow(api.get("/api/v1/layers/s:1/tiles/0/0/0"))
    assert t.schema.metadata[b"version"] == b"1" and b"omitted" not in t.schema.metadata
    assert t["object_id"].to_pylist() == [1, 2, 3, 4, 5]  # 6 and 7 are outside, large ones in their place
    assert t.num_rows and len(t.to_batches()) == 1
    row = t.slice(2, 1).to_pylist()[0]
    assert row["group"] == 1 and len(row["coords"]) == 2 * (3000 + 20 * HOLES) and len(row["holes"]) == HOLES
    xy, tri = np.reshape(row["coords"], (-1, 2)), np.reshape(row["triangles"], (-1, 3))
    a, b, c = xy[tri[:, 0]], xy[tri[:, 1]], xy[tri[:, 2]]
    area = np.abs((b - a)[:, 0] * (c - a)[:, 1] - (b - a)[:, 1] * (c - a)[:, 0]).sum() / 2
    assert area == pytest.approx(big_store[1][3].area, rel=1e-4)


def test_large_polygons_are_omitted_and_sent_once(api):
    whole = arrow(api.get("/api/v1/layers/s:1/tiles/3/0/0"))
    small = arrow(api.get("/api/v1/layers/s:1/tiles/3/0/0?max_vertices=1000"))
    assert small.schema.metadata[b"version"] == b"2" and small["object_id"].to_pylist() == [1, 2, 4, 6, 7]
    omitted = json.loads(small.schema.metadata[b"omitted"])
    assert [i for i, _ in omitted] == [3, 5] and omitted[1][1] == pytest.approx(1500, abs=5)
    # a limit between the two: the smaller comes in the tile
    t = arrow(api.get("/api/v1/layers/s:1/tiles/3/0/0?max_vertices=2000"))
    assert t["object_id"].to_pylist() == [1, 2, 4, 5, 6, 7]
    assert [i for i, _ in json.loads(t.schema.metadata[b"omitted"])] == [3]
    # none omitted; min_area still applies
    t = arrow(api.get("/api/v1/layers/s:1/tiles/3/0/0?max_vertices=100000&min_area=1e6"))
    assert t["object_id"].to_pylist() == [3, 5] and t.schema.metadata[b"omitted"] == b"[]"
    # by id: what the complete tile holds; unknown ids left out
    s = arrow(api.get("/api/v1/layers/s:1/polygons?ids=5,3,99"))
    assert s.schema.metadata[b"schema"] == b"polygon-set" and s.schema.metadata[b"layer_id"] == b"s:1"
    keep = pa.array([i in (3, 5) for i in whole["object_id"].to_pylist()])
    assert s.to_pylist() == whole.filter(keep).to_pylist()
    assert arrow(api.get("/api/v1/layers/s:1/polygons?ids=99")).num_rows == 0
    # each computed once, however many tiles it meets
    assert len(api.app.state.large_polygons) == 2
    assert api.get("/api/v1/layers/s:1/tiles/3/0/0?max_vertices=99").status_code == 400


def test_sidecar_layers_follow_commits(api):
    fork = api.post("/api/v1/layers/s:1/fork", json={}).json()["id"]
    tile = f"/api/v1/layers/{fork}/tiles/3/0/0"
    before = arrow(api.get(tile))
    assert before["object_id"].to_pylist() == [1, 2, 3, 4, 5, 6, 7]
    for n in range(1, 4):  # often enough to reach every process
        rev = api.get("/api/v1/stores/s/revision").json()["revision"]
        g = shapely.geometry.mapping(shapely.Polygon(ring(4096, 4096, 1000 * n, 1200)))
        r = api.post("/api/v1/stores/s/commit", json={"base_revision": rev, "ops": [
            {"op": "update_geometry", "object_id": 3, "geometry": g}]})
        assert r.status_code == 200
        for url in (tile, tile + "?max_vertices=100000", f"/api/v1/layers/{fork}/polygons?ids=3"):
            t = arrow(api.get(url))
            row = next(x for x in t.to_pylist() if x["object_id"] == 3)
            assert max(row["coords"][::2]) == pytest.approx(4096 + 1000 * n)
            assert t.schema.metadata[b"revision"] == str(rev + 1).encode()


def workers():
    return [p for p in multiprocessing.active_children() if p.name.startswith("SpawnProcess")]


def test_processes_end_with_the_server_and_survive_a_kill(tmp_path, big_store):
    with serve(tmp_path, big_store[0], 2, sidecar=False) as c:
        assert c.get("/api/v1/layers/s:1/tiles/0/0/0").status_code == 200
        procs = workers()
        assert procs
        os.kill(procs[0].pid, signal.SIGKILL)
        time.sleep(0.2)
        assert c.get("/api/v1/layers/s:1/tiles/1/0/0").status_code == 200
        procs = workers()
        assert procs
    assert not any(p.is_alive() for p in procs)


def test_polygon_cache_is_bounded_shared_and_forgets_failures():
    made = []

    async def main():
        c = PolygonCache(max_bytes=250)

        def make(k, body):
            async def f():
                made.append(k)
                await asyncio.sleep(0.01)
                if isinstance(body, Exception):
                    raise body
                return body
            return f
        a = await asyncio.gather(*(c.get(("a",), make("a", b"x" * 100)) for _ in range(5)))
        assert a == [b"x" * 100] * 5 and made == ["a"]
        await c.get(("b",), make("b", b"x" * 100))
        await c.get(("a",), make("a", b""))  # used again: b is now the oldest
        await c.get(("c",), make("c", b"x" * 100))
        await asyncio.sleep(0)
        assert c.bytes == 200 and len(c) == 2
        await c.get(("a",), make("a", b""))
        assert made == ["a", "b", "c"]
        for bad in (ValueError("no"), None):
            if bad is None:
                assert await c.get(("d",), make("d", None)) is None
            else:
                with pytest.raises(ValueError):
                    await c.get(("d",), make("d", bad))
            await asyncio.sleep(0)
            assert len(c) == 2
        # one client going away does not cancel the others' work
        t1 = asyncio.ensure_future(c.get(("e",), make("e", b"1")))
        t2 = asyncio.ensure_future(c.get(("e",), make("e", b"1")))
        await asyncio.sleep(0)
        t1.cancel()
        assert await t2 == b"1"
    asyncio.run(main())
