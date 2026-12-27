"""v1 server: security, images, annotations, editing, events, spike endpoints."""

import io
import json
import queue
import threading

import numpy as np
import pyarrow as pa
from fastapi.testclient import TestClient
from PIL import Image

from compass_studio.annot.sidecar import NEW_ID_BASE
from compass_studio.app import create_app
from compass_studio.imaging.pyramid import SyntheticPyramid
from conftest import HOST, TOKEN

SQ = {"type": "Polygon", "coordinates": [[[100, 100], [140, 100], [140, 150], [100, 150], [100, 100]]]}


def arrow(r):
    assert r.status_code == 200 and r.headers["content-type"] == "application/vnd.apache.arrow.stream"
    return pa.ipc.open_stream(r.content).read_all()


def test_security(client):
    assert client.get("/api/v1/info").status_code == 200
    assert client.get("/api/v1/info", headers={"Authorization": "Bearer x"}).status_code == 401
    assert client.get("/api/v1/info", headers={"Host": "evil.example:8765"}).status_code == 421
    assert client.get("/api/v1/info", headers={"Origin": "http://evil.example"}).status_code == 403
    assert client.get("/api/v1/info", headers={"Origin": f"http://{HOST}"}).status_code == 200


def test_info(client):
    i = client.get("/api/v1/info").json()
    assert i["api_version"] == "1.9.0" and "tiles.max_vertices" in i["capabilities"] and "channels" in i["capabilities"] and "lines" in i["capabilities"] and "tiles.area" in i["capabilities"] and "edit" in i["capabilities"]
    assert i["schemas"] == {"point-layer": ["1"], "polygon-tile": ["1", "2"], "polygon-set": ["1"], "centroid-tile": ["1"],
                            "line-layer": ["1"], "overview-centres": ["1"], "overview-shapes": ["1"]}


def test_image_tiles(client):
    info = client.get("/api/v1/images/img").json()
    assert [lv["width"] for lv in info["levels"]] == [3000, 1500, 750, 375]
    im = np.asarray(Image.open(io.BytesIO(client.get("/api/v1/images/img/tiles/0/5/2.png").content)))
    assert im.shape == (1200 - 2 * 512, 3000 - 5 * 512, 3)
    assert client.get("/api/v1/images/img/tiles/0/6/0.jpg").status_code == 404
    assert client.get("/api/v1/images/img/tiles/9/0/0.jpg").status_code == 404
    assert client.get("/api/v1/images/img/tiles/0/0/0.gif").status_code == 400
    r = client.get("/api/v1/images/img/tiles/0/0/0.webp")
    assert r.headers["content-type"] == "image/webp"
    im = np.asarray(Image.open(io.BytesIO(r.content)).convert("RGB"))
    np.testing.assert_array_equal(im, SyntheticPyramid(3000, 1200).read_tile(0, 0, 0))  # lossless


def test_tile_caching(client):
    info = client.get("/api/v1/images/img").json()
    ver = info["version"]
    assert ver and info["name"] and info["objective_power"] is None
    r = client.get("/api/v1/images/img/tiles/0/0/0.jpg")
    assert r.headers["cache-control"] == "private, no-cache" and r.headers["etag"] == f'"{ver}"'
    r = client.get(f"/api/v1/images/img/tiles/0/0/0.jpg?v={ver}")
    assert r.headers["cache-control"] == "private, max-age=31536000, immutable"
    assert client.get("/api/v1/images/img/tiles/0/0/0.jpg?v=old").headers["cache-control"] == "private, no-cache"
    r = client.get("/api/v1/images/img/tiles/0/0/0.jpg", headers={"If-None-Match": f'"{ver}"'})
    assert r.status_code == 304 and not r.content
    assert client.get("/api/v1/images/img/tiles/0/0/0.jpg", headers={"If-None-Match": '"x"'}).status_code == 200
    assert client.get("/api/v1/images/img/tiles/0/99/0.jpg",
                      headers={"If-None-Match": f'"{ver}"'}).status_code == 404


def test_layers_points_tiles(client):
    stores = client.get("/api/v1/stores").json()
    assert stores[0]["id"] == "synth" and stores[0]["editable"] and stores[0]["image_width"] == 4096
    layers = {lv["id"]: lv for lv in client.get("/api/v1/layers").json()}
    assert set(layers) == {"synth:1", "synth:2", "synth:3", "synth:4"}
    assert layers["synth:1"]["counts"] == {"point": 500} and layers["synth:2"]["counts"] == {"polygon": 400}
    assert [g["index"] for g in layers["synth:2"]["groups"]] == list(range(8))

    pts = arrow(client.get("/api/v1/layers/synth:1/points"))
    assert pts.num_rows == 500 and pts.schema.field("object_id").type == pa.int64()
    assert pts.schema.metadata[b"schema"] == b"point-layer" and max(pts["group"].to_pylist()) < 8

    assert layers["synth:4"]["counts"] == {"polyline": 4}
    ln = arrow(client.get("/api/v1/layers/synth:4/lines"))
    assert ln.schema.metadata[b"schema"] == b"line-layer" and ln.num_rows == 4
    assert all(len(c) >= 40 and len(c) % 2 == 0 for c in ln["coords"].to_pylist())
    assert arrow(client.get("/api/v1/layers/synth:2/lines")).num_rows == 0

    # polygon tiles: every cell appears in at least one tile of the level-0 grid
    seen = set()
    for col in range(8):
        for row in range(4):
            t = arrow(client.get(f"/api/v1/layers/synth:2/tiles/0/{col}/{row}"))
            assert t.schema.metadata[b"schema"] == b"polygon-tile"
            seen |= set(t["object_id"].to_pylist())
    assert len(seen) == 400
    assert client.get("/api/v1/layers/synth:2/tiles/0/8/0").status_code == 404
    # above polygon_max_level: centroids, each object exactly once
    c = arrow(client.get("/api/v1/layers/synth:2/tiles/4/0/0"))
    assert c.schema.metadata[b"schema"] == b"centroid-tile" and c.num_rows == 400
    # by size: the same cutoff splits the layer into shapes and centres, at any level
    regions = arrow(client.get("/api/v1/layers/synth:3/tiles/4/0/0?min_area=0"))
    assert regions.schema.metadata[b"schema"] == b"polygon-tile" and regions.num_rows == 3
    for level in (0, 4):
        side = 512 * 2 ** level
        cut = 400.0
        big, small = set(), set()
        for col in range(-(-4096 // side)):
            for row in range(-(-2048 // side)):
                big |= set(arrow(client.get(f"/api/v1/layers/synth:2/tiles/{level}/{col}/{row}?min_area={cut}"))["object_id"].to_pylist())
                t = arrow(client.get(f"/api/v1/layers/synth:2/tiles/{level}/{col}/{row}?max_area={cut}"))
                assert t.schema.metadata[b"schema"] == b"centroid-tile"
                small |= set(t["object_id"].to_pylist())
        assert big and small and not big & small and len(big | small) == 400
    assert client.get("/api/v1/layers/synth:2/tiles/0/0/0?min_area=1&max_area=2").status_code == 400
    assert client.get("/api/v1/layers/synth:2/tiles/0/0/0?min_area=-1").status_code == 400

    ids = ",".join(str(i) for i in sorted(seen)[:3])
    fc = client.get(f"/api/v1/layers/synth:2/features?ids={ids}").json()
    assert len(fc["features"]) == 3 and fc["features"][0]["geometry"]["type"] == "Polygon"
    objs = client.get(f"/api/v1/layers/synth:2/objects?ids={ids}").json()["objects"]
    assert len(objs) == 3 and all("values" in o for o in objs)
    assert all(o["area"] > 0 and o["length"] > 0 for o in objs)
    ln_id = ln["object_id"][0].as_py()
    lobj = client.get(f"/api/v1/layers/synth:4/objects?ids={ln_id}").json()["objects"][0]
    assert "area" not in lobj and lobj["length"] > 0
    assert client.get("/api/v1/layers/synth:9").status_code == 404
    assert client.get("/api/v1/layers/nope").status_code == 404
    assert client.get("/api/v1/layers/synth:2/features?ids=x").status_code == 400


def test_save_and_discard(client):
    pt = lambda x: {"type": "Point", "coordinates": [x, 10.0]}
    lay = client.post("/api/v1/stores/synth/layers", json={"name": "saves", "groups": ["a", "b"]}).json()
    assert lay["unsaved"] == 0 and lay["saved_revision"] > 0
    lid, g = lay["id"], lay["groups"]
    rev = lambda: client.get("/api/v1/stores/synth/revision").json()["revision"]
    c = client.post("/api/v1/stores/synth/commit", json={"base_revision": rev(), "ops": [
        {"op": "create", "group_id": g[0]["id"], "geometry": pt(1)}]}).json()
    a = c["created"][0]
    r = client.post(f"/api/v1/layers/{lid}/save")
    assert r.status_code == 200 and r.json()["unsaved"] == 0
    # edits after the save point: one move, one new object, one delete of the saved one
    client.post("/api/v1/stores/synth/commit", json={"base_revision": rev(), "ops": [
        {"op": "move", "object_id": a, "group_id": g[1]["id"]}]})
    b = client.post("/api/v1/stores/synth/commit", json={"base_revision": rev(), "ops": [
        {"op": "create", "group_id": g[0]["id"], "geometry": pt(2)}]}).json()["created"][0]
    client.post("/api/v1/stores/synth/commit", json={"base_revision": rev(), "ops": [{"op": "delete", "object_id": a}]})
    # an edit of another layer is not counted
    other = client.post("/api/v1/stores/synth/layers", json={"name": "other", "groups": ["x"]}).json()
    client.post("/api/v1/stores/synth/commit", json={"base_revision": rev(), "ops": [
        {"op": "create", "group_id": other["groups"][0]["id"], "geometry": pt(3)}]})
    info = client.get(f"/api/v1/layers/{lid}").json()
    assert info["unsaved"] == 3
    r = client.post(f"/api/v1/layers/{lid}/discard", json={"client": "test:undo:{reverted}"})
    assert r.status_code == 200 and len(r.json()["reverted"]) == 3
    entry = client.get(f"/api/v1/stores/synth/log?since={r.json()['revision'] - 1}").json()["entries"][0]
    assert entry["client"] == "test:undo:" + ",".join(map(str, reversed(r.json()["reverted"])))
    info = client.get(f"/api/v1/layers/{lid}").json()
    assert info["unsaved"] == 0 and info["counts"] == {"point": 1}
    objs = client.get(f"/api/v1/layers/{lid}/objects?ids={a},{b}").json()["objects"]
    assert [(o["object_id"], o["group"]) for o in objs] == [(a, 0)]
    assert client.get(f"/api/v1/layers/{other['id']}").json()["counts"] == {"point": 1}
    # the discard is a logged batch: undoing it brings the edits back
    last = client.get(f"/api/v1/stores/synth/log?since={rev() - 1}").json()["entries"][0]
    client.post("/api/v1/stores/synth/commit", json={"base_revision": rev(), "ops": last["inverse"]})
    info = client.get(f"/api/v1/layers/{lid}").json()
    assert info["unsaved"] == 1 and info["counts"] == {"point": 1}  # b back, a deleted again
    assert client.post("/api/v1/layers/synth:2/save").status_code == 400


def test_discard_restores_objects_changed_then_deleted(client):
    pt = lambda x: {"type": "Point", "coordinates": [x, 10.0]}
    lay = client.post("/api/v1/stores/synth/layers", json={"name": "changed then deleted", "groups": ["a", "b"]}).json()
    lid, g = lay["id"], [x["id"] for x in lay["groups"]]
    rev = lambda: client.get("/api/v1/stores/synth/revision").json()["revision"]

    def commit(*ops):
        r = client.post("/api/v1/stores/synth/commit", json={"base_revision": rev(), "ops": list(ops)})
        assert r.status_code == 200, r.text
        return r.json()["created"]

    a, b = commit({"op": "create", "group_id": g[0], "geometry": pt(1), "values": {"v": 1.0}},
                  {"op": "create", "group_id": g[0], "geometry": pt(2)})
    read = lambda: [client.get(f"/api/v1/layers/{lid}/features?ids={a},{b}").json()["features"],
                    client.get(f"/api/v1/layers/{lid}/objects?ids={a},{b}").json()["objects"]]
    client.post(f"/api/v1/layers/{lid}/save")
    saved = read()
    commit({"op": "update_geometry", "object_id": a, "geometry": pt(5)})
    commit({"op": "update_attributes", "object_id": a, "values": {"v": 7.0}})
    commit({"op": "delete", "object_id": a})
    # changed and deleted in one batch
    commit({"op": "update_geometry", "object_id": b, "geometry": pt(6)}, {"op": "delete", "object_id": b})
    # created since, changed and deleted: nothing of it comes back
    c, = commit({"op": "create", "group_id": g[1], "geometry": pt(3)})
    commit({"op": "update_geometry", "object_id": c, "geometry": pt(4)})
    commit({"op": "delete", "object_id": c})
    assert client.get(f"/api/v1/layers/{lid}").json()["unsaved"] == 7
    r = client.post(f"/api/v1/layers/{lid}/discard", json={})
    assert r.status_code == 200 and len(r.json()["reverted"]) == 7
    assert read() == saved
    info = client.get(f"/api/v1/layers/{lid}").json()
    assert info["unsaved"] == 0 and info["counts"] == {"point": 2}


def test_duplicate_layer_names(client):
    r = client.post("/api/v1/stores/synth/layers", json={"name": "dup", "groups": ["a"]})
    assert r.status_code == 201
    r = client.post("/api/v1/stores/synth/layers", json={"name": "dup", "groups": ["a"]})
    assert r.status_code == 422 and "exists" in r.json()["detail"]
    r = client.post("/api/v1/layers/synth:3/fork", json={"name": "dup"})
    assert r.status_code == 422 and "exists" in r.json()["detail"]
    assert client.post("/api/v1/layers/synth:3/fork", json={"name": "regions copy"}).status_code == 201
    # forked objects keep their ids: a layer is forked once
    r = client.post("/api/v1/layers/synth:3/fork", json={"name": "regions copy 2"})
    assert r.status_code == 422 and "already forked" in r.json()["detail"]


def test_fork_edit_undo_conflict(client):
    rev0 = client.get("/api/v1/stores/synth/revision").json()["revision"]
    r = client.post("/api/v1/layers/synth:2/fork", json={"name": "cells curated"})
    assert r.status_code == 201
    layer = r.json()
    assert layer["id"].startswith("synth:edit:") and layer["editable"] and layer["forked_from"] == "synth:2"
    assert layer["counts"] == {"polygon": 400} and layer["revision"] == rev0 + 1
    g = layer["groups"][0]["id"]

    rev = layer["revision"]
    r = client.post("/api/v1/stores/synth/commit", json={"base_revision": rev, "client": "t", "ops": [
        {"op": "create", "group_id": g, "geometry": SQ, "values": {"curated": 1.0}}]})
    assert r.status_code == 200
    new_id = r.json()["created"][0]
    assert new_id >= NEW_ID_BASE and r.json()["revision"] == rev + 1
    t = arrow(client.get(f"/api/v1/layers/{layer['id']}/tiles/0/0/0"))
    assert new_id in t["object_id"].to_pylist()
    assert client.get(f"/api/v1/layers/{layer['id']}/objects?ids={new_id}").json()["objects"][0]["values"] == \
        {"curated": 1.0}

    stale = client.post("/api/v1/stores/synth/commit", json={"base_revision": rev, "ops": []})
    assert stale.status_code == 409 and stale.json()["current_revision"] == rev + 1
    bad = client.post("/api/v1/stores/synth/commit", json={"base_revision": rev + 1, "ops": [{"op": "nope"}]})
    assert bad.status_code == 422

    log = client.get(f"/api/v1/stores/synth/log?since={rev}").json()["entries"]
    assert [e["revision"] for e in log] == [rev + 1]
    undo = client.post("/api/v1/stores/synth/commit", json={"base_revision": rev + 1, "ops": log[0]["inverse"]})
    assert undo.status_code == 200
    t = arrow(client.get(f"/api/v1/layers/{layer['id']}/tiles/0/0/0"))
    assert new_id not in t["object_id"].to_pylist()

    # store layers stay read-only; sidecar layers cannot be forked
    assert client.post(f"/api/v1/layers/{layer['id']}/fork").status_code == 400
    r = client.post("/api/v1/stores/synth/layers", json={"name": "mine", "groups": ["a", "b"]})
    assert r.status_code == 201 and [x["name"] for x in r.json()["groups"]] == ["a", "b"]
    assert client.post("/api/v1/stores/synth/layers", json={"name": "x", "groups": ["a", "a"]}).status_code == 422


def test_events(client):
    events: queue.Queue = queue.Queue()

    def listen():
        with client.stream("GET", "/api/v1/events") as r:
            name = None
            for line in r.iter_lines():
                if line.startswith("event: "):
                    name = line[7:]
                elif line.startswith("data: "):
                    events.put((name, json.loads(line[6:])))
                    if name == "revision":
                        return

    th = threading.Thread(target=listen, daemon=True)
    th.start()
    name, hello = events.get(timeout=10)
    assert name == "hello" and "synth" in hello["revisions"]
    client.post("/api/v1/stores/synth/layers", json={"name": "ev", "groups": ["a"]})
    name, ev = events.get(timeout=10)
    assert name == "revision" and ev["store_id"] == "synth" and ev["revision"] == hello["revisions"]["synth"] + 1


def test_read_only_store(tmp_path, synth_store):
    from compass_studio.app import Dataset
    ds = Dataset.open("ro", synth_store, None)
    app = create_app({}, TOKEN, {HOST}, {f"http://{HOST}"}, datasets={"ro": ds})
    with TestClient(app, base_url=f"http://{HOST}") as c:
        c.headers["Authorization"] = f"Bearer {TOKEN}"
        assert c.get("/api/v1/stores/ro").json()["editable"] is False
        assert c.post("/api/v1/layers/ro:2/fork").status_code == 403
        assert c.get("/api/v1/stores/ro/revision").status_code == 403


def test_spike_endpoints_outside_v1(tmp_path):
    (tmp_path / "f.arrow").write_bytes(b"abc")
    app = create_app({}, TOKEN, {HOST}, {f"http://{HOST}"}, spike_files=tmp_path, results_dir=tmp_path / "r")
    c = TestClient(app, base_url=f"http://{HOST}")
    assert c.get("/api/spike/files/f.arrow").status_code == 401
    auth = {"Authorization": f"Bearer {TOKEN}"}
    r = c.get("/api/spike/files/f.arrow", headers=auth)
    assert r.status_code == 200 and r.content == b"abc"
    assert c.get("/api/spike/files/../pyproject.toml", headers=auth).status_code == 404
    assert c.post("/api/spike/results/s2-pan", json={"a": 1}, headers=auth).status_code == 200
    assert len(list((tmp_path / "r").glob("*-s2-pan.json"))) == 1


def test_client_files_cache(tmp_path):
    """The page is checked at every opening (else an updated client stays hidden behind the cached one); hashed assets are kept."""
    (tmp_path / "assets").mkdir()
    (tmp_path / "index.html").write_text("<!doctype html>")
    (tmp_path / "assets" / "main-abc.js").write_text("1")
    app = create_app({}, TOKEN, {HOST}, set(), web_dir=tmp_path)
    with TestClient(app, base_url=f"http://{HOST}") as c:
        page = c.get("/")
        assert page.status_code == 200 and page.headers["cache-control"] == "no-cache"
        again = c.get("/", headers={"If-None-Match": page.headers["etag"]})
        assert again.status_code == 304 and again.headers["cache-control"] == "no-cache"
        assert "immutable" in c.get("/assets/main-abc.js").headers["cache-control"]
        assert "immutable" not in c.get("/assets/gone.js").headers.get("cache-control", "")
