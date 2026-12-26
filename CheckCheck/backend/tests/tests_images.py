"""Images on cards: processing, API, access, change feed, copies, quota and clean-up.

The test instance runs with small limits (see ``conftest``): 2 MB per file, 4 images per
card, 1 MB per user. Every test therefore works with users of its own.
"""

import asyncio
import datetime
import io
import os
import uuid
from pathlib import Path

import pytest
import requests
from PIL import Image, ImageCms

from utils import (
    authorize_for_access_token,
    authorize_for_session,
    create_test_user,
    get_server_base_url,
    req,
)

# ── helpers ───────────────────────────────────────────────────────────────────

SECRET = b"SECRET-CAMERA-NOTE"


def _user(prefix: str) -> str:
    name = f"img-{prefix}-{uuid.uuid4().hex[:8]}"
    create_test_user(name, "img_pw_secure1", f"{name}@test.de")
    return authorize_for_access_token(name, "img_pw_secure1")


def _user_id(token: str) -> str:
    return req("api/user/me", access_token=token)["id"]


def _picture(size=(60, 40), color=(200, 30, 30), fmt="PNG", **save) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", size, color).save(out, fmt, **save)
    return out.getvalue()


def _noise(kilobytes: int) -> bytes:
    """A PNG that stays about this large, noise cannot be compressed."""
    edge = int((kilobytes * 1024 / 3) ** 0.5)
    out = io.BytesIO()
    Image.frombytes("RGB", (edge, edge), os.urandom(edge * edge * 3)).save(out, "PNG")
    return out.getvalue()


def _exif(orientation: int = 1) -> bytes:
    exif = Image.Exif()
    exif[0x0112] = orientation
    exif[0x010E] = SECRET.decode()
    exif.get_ifd(0x8825)[1] = "N"
    exif.get_ifd(0x8825)[2] = (52.0, 31.0, 12.0)
    return exif.tobytes()


def _card(token: str, name: str = "with images") -> str:
    return req("api/checklist", "post", b={"name": name}, access_token=token)["id"]


def _upload(token: str, cl_id: str, data: bytes = None, **params) -> requests.Response:
    return requests.post(
        f"{get_server_base_url()}/api/checklist/{cl_id}/image",
        params=params,
        data=data if data is not None else _picture(),
        headers={"Authorization": f"Bearer {token}"},
    )


def _add(token: str, cl_id: str, data: bytes = None, **params) -> dict:
    response = _upload(token, cl_id, data, **params)
    assert response.status_code == 200, response.text
    return response.json()


def _fetch(path: str, token: str = None) -> requests.Response:
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    return requests.get(f"{get_server_base_url()}/api/{path}", headers=headers)


def _images(token: str, cl_id: str) -> list:
    return req(f"api/checklist/{cl_id}", access_token=token)["images"]


def _share(token: str, cl_id: str, other: str, permission: str) -> None:
    req(
        f"api/checklist/{cl_id}/shares/{_user_id(other)}",
        "put",
        b={"permission": permission},
        access_token=token,
    )


def _used(token: str) -> int:
    return req("api/user/me/image-storage", access_token=token)["used"]


# ── processing ────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("fmt", ["JPEG", "PNG", "WEBP"])
@pytest.mark.parametrize("orientation", [1, 6])
def test_processing_removes_metadata_and_applies_the_orientation(fmt, orientation):
    from checkcheckserver.images.processing import process_image

    extra = {"comment": SECRET} if fmt == "JPEG" else {}
    if fmt != "PNG":
        extra["xmp"] = b"<x>" + SECRET + b"</x>"
    source = _picture((60, 40), fmt=fmt, exif=_exif(orientation), **extra)
    assert SECRET in source

    result = process_image(source)

    assert (result.width, result.height) == ((60, 40) if orientation == 1 else (40, 60))
    for data in (result.original, *result.previews.values()):
        assert SECRET not in data
        image = Image.open(io.BytesIO(data))
        assert not image.getexif()
        assert "xmp" not in image.info and not image.info.get("comment")
    stored = Image.open(io.BytesIO(result.original))
    assert stored.format == fmt and stored.size == (result.width, result.height)


def test_png_text_is_removed():
    from PIL.PngImagePlugin import PngInfo
    from checkcheckserver.images.processing import process_image

    info = PngInfo()
    info.add_text("Comment", SECRET.decode())
    source = _picture(pnginfo=info)
    assert SECRET in source
    assert SECRET not in process_image(source).original


@pytest.mark.parametrize("fmt", ["GIF", "WEBP", "PNG"])
def test_animation_survives_without_its_metadata(fmt):
    from checkcheckserver.images.processing import process_image

    frames = [Image.new("RGB", (30, 20), c) for c in ("red", "green", "blue")]
    out = io.BytesIO()
    extra = {"comment": SECRET} if fmt == "GIF" else {"exif": _exif()}
    frames[0].save(
        out,
        fmt,
        save_all=True,
        append_images=frames[1:],
        duration=[100, 200, 300],
        loop=0,
        **extra,
    )
    assert SECRET in out.getvalue()

    result = process_image(out.getvalue())

    assert SECRET not in result.original
    image = Image.open(io.BytesIO(result.original))
    assert image.format == fmt and image.n_frames == 3
    durations, colors = [], []
    for n in range(3):
        image.seek(n)
        image.load()
        durations.append(image.info["duration"])
        colors.append(max(range(3), key=image.convert("RGB").getpixel((5, 5)).__getitem__))
    assert durations == [100, 200, 300]
    assert colors == [0, 1, 2]
    preview = Image.open(io.BytesIO(result.previews[160]))
    assert getattr(preview, "n_frames", 1) == 1
    assert preview.convert("RGB").getpixel((5, 5))[0] > 200, "shows the first frame"


def test_phone_jpeg_with_a_second_picture_inside_keeps_only_the_first():
    from checkcheckserver.images.processing import process_image

    out = io.BytesIO()
    Image.new("RGB", (60, 40), "red").save(
        out, "MPO", save_all=True, append_images=[Image.new("RGB", (60, 40), "blue")]
    )
    result = process_image(out.getvalue())
    assert result.mime_type == "image/jpeg"
    stored = Image.open(io.BytesIO(result.original))
    assert stored.format == "JPEG"
    assert stored.convert("RGB").getpixel((5, 5))[0] > 200


def test_transparency_and_colour_profile_survive():
    from checkcheckserver.images.processing import process_image

    out = io.BytesIO()
    Image.new("RGBA", (50, 50), (0, 0, 255, 0)).save(out, "PNG")
    result = process_image(out.getvalue())
    for data in (result.original, result.previews[160]):
        assert Image.open(io.BytesIO(data)).convert("RGBA").getpixel((9, 9))[3] == 0

    profile = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    result = process_image(_picture(fmt="JPEG", icc_profile=profile))
    assert Image.open(io.BytesIO(result.original)).info["icc_profile"] == profile
    assert "icc_profile" not in Image.open(io.BytesIO(result.previews[160])).info


def test_cmyk_jpeg_and_palette_png_get_previews():
    from checkcheckserver.images.processing import process_image

    out = io.BytesIO()
    Image.new("CMYK", (50, 50), (0, 200, 200, 0)).save(out, "JPEG")
    assert process_image(out.getvalue()).mime_type == "image/jpeg"
    out = io.BytesIO()
    palette = Image.new("P", (50, 50), 1)
    palette.putpalette([255, 0, 0, 0, 255, 0])
    palette.save(out, "PNG", transparency=1)
    result = process_image(out.getvalue())
    preview = Image.open(io.BytesIO(result.previews[160])).convert("RGBA")
    assert preview.getpixel((9, 9))[3] == 0


def test_preview_sizes():
    from checkcheckserver.images.processing import process_image

    result = process_image(_picture((1200, 600)))
    sizes = {
        n: Image.open(io.BytesIO(data)).size for n, data in result.previews.items()
    }
    assert sizes == {
        160: (160, 80),
        320: (320, 160),
        480: (480, 240),
        640: (640, 320),
        960: (960, 480),
    }
    small = process_image(_picture((50, 30)))
    assert Image.open(io.BytesIO(small.previews[960])).size == (50, 30)


def test_too_many_pixels_are_refused_without_decoding():
    from checkcheckserver.images.processing import UnsupportedImage, process_image

    out = io.BytesIO()
    Image.new("1", (20_000, 20_000)).save(out, "PNG")
    assert len(out.getvalue()) < 200_000
    with pytest.raises(UnsupportedImage, match="too many pixels"):
        process_image(out.getvalue())
    out = io.BytesIO()
    Image.new("1", (8_000, 8_000)).save(out, "PNG")
    with pytest.raises(UnsupportedImage, match="too many pixels"):
        process_image(out.getvalue())


# ── API ───────────────────────────────────────────────────────────────────────


def test_upload_shows_up_on_the_card_and_can_be_read():
    token = _user("basic")
    cl_id = _card(token)
    assert _images(token, cl_id) == []
    image = _add(token, cl_id, _picture((1200, 600)))
    assert image["mime_type"] == "image/png"
    assert (image["width"], image["height"], image["index"]) == (1200, 600, 0)
    assert "storage_key" not in image and "uploader_id" not in image

    assert _images(token, cl_id) == [image]
    listed = req("api/checklist", access_token=token)["items"]
    assert [c["images"] for c in listed if c["id"] == cl_id] == [[image]]

    full = _fetch(f"checklist/{cl_id}/image/{image['id']}", token)
    assert full.headers["content-type"] == "image/png"
    assert len(full.content) == image["size"]
    assert "immutable" in full.headers["cache-control"]
    assert "private" in full.headers["cache-control"]
    assert full.headers["x-content-type-options"] == "nosniff"
    preview = _fetch(f"checklist/{cl_id}/image/{image['id']}/preview/320", token)
    assert preview.headers["content-type"] == "image/webp"
    assert Image.open(io.BytesIO(preview.content)).size == (320, 160)
    unknown = _fetch(f"checklist/{cl_id}/image/{image['id']}/preview/333", token)
    assert unknown.status_code == 404


def test_images_load_with_the_session_cookie():
    """The browser sends no Authorization header for an <img>."""
    name = f"img-cookie-{uuid.uuid4().hex[:8]}"
    create_test_user(name, "img_pw_secure1", f"{name}@test.de")
    token = authorize_for_access_token(name, "img_pw_secure1")
    cl_id = _card(token)
    image = _add(token, cl_id)
    session = authorize_for_session(name, "img_pw_secure1")
    response = session.get(
        f"{get_server_base_url()}/api/checklist/{cl_id}/image/{image['id']}/preview/160"
    )
    assert response.status_code == 200


def test_order_and_move():
    token = _user("order")
    cl_id = _card(token)
    first, second = _add(token, cl_id), _add(token, cl_id)
    between = _add(token, cl_id, index=0.5)
    order = [i["id"] for i in _images(token, cl_id)]
    assert order == [first["id"], between["id"], second["id"]]
    req(
        f"api/checklist/{cl_id}/image/{first['id']}",
        "patch",
        b={"index": 9},
        access_token=token,
    )
    order = [i["id"] for i in _images(token, cl_id)]
    assert order == [between["id"], second["id"], first["id"]]


def test_upload_replay_and_delete_are_idempotent():
    token = _user("replay")
    cl_id, other_card = _card(token), _card(token)
    image_id = str(uuid.uuid4())
    image = _add(token, cl_id, id=image_id)
    assert image["id"] == image_id
    assert _add(token, cl_id, id=image_id) == image
    assert len(_images(token, cl_id)) == 1
    assert _upload(token, other_card, id=image_id).status_code == 409

    path = f"api/checklist/{cl_id}/image/{image_id}"
    for _ in range(2):
        req(path, "delete", access_token=token, expected_http_code=204)
    assert _images(token, cl_id) == []
    assert _upload(token, cl_id, id=image_id).status_code == 410
    req(path, "patch", b={"index": 1}, access_token=token, expected_http_code=410)
    assert _fetch(f"checklist/{cl_id}/image/{image_id}", token).status_code == 410


def test_refused_uploads_name_the_reason():
    token = _user("refused")
    cl_id = _card(token)

    def refused(data: bytes, status: int, code: str):
        response = _upload(token, cl_id, data)
        assert response.status_code == status, response.text
        assert response.json()["detail"]["code"] == code
        assert response.json()["detail"]["message"]

    refused(b"\0" * (2 * 1024 * 1024 + 1), 413, "image_too_large")
    svg = b'<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"></svg>'
    refused(svg, 422, "image_unsupported")
    refused(b"", 422, "image_unsupported")
    refused(_noise(50)[:20_000], 422, "image_unsupported")
    refused(_picture(fmt="BMP"), 422, "image_unsupported")
    for _ in range(4):
        _add(token, cl_id)
    refused(_picture(), 409, "image_card_limit")
    assert len(_images(token, cl_id)) == 4


def test_size_limit_without_content_length():
    token = _user("chunked")
    cl_id = _card(token)
    response = _upload(token, cl_id, (b"\0" * 65536 for _ in range(40)))
    assert response.status_code == 413
    assert response.json()["detail"]["code"] == "image_too_large"


def test_a_refused_upload_leaves_no_files():
    """Two uploads at once for the last free slot of the card."""
    from concurrent.futures import ThreadPoolExecutor

    token = _user("race")
    cl_id = _card(token)
    for _ in range(3):
        _add(token, cl_id)
    folder = Path(os.environ["IMAGE_STORAGE_DIR"])
    before = len(list(folder.glob("??/*")))
    with ThreadPoolExecutor(3) as pool:
        codes = list(pool.map(lambda _: _upload(token, cl_id).status_code, range(3)))
    assert sorted(codes) == [200, 409, 409]
    assert len(_images(token, cl_id)) == 4
    assert len(list(folder.glob("??/*"))) == before + 1
    assert not list(folder.glob("tmp-*"))


def test_public_config_tells_the_limits():
    config = req("api/public-config", suppress_auth=True)
    assert config["images_enabled"] is True
    assert config["image_max_file_size"] == 2 * 1024 * 1024
    assert config["image_max_per_card"] == 4


# ── access ────────────────────────────────────────────────────────────────────


def test_access_follows_the_card():
    owner, viewer, editor, stranger = (
        _user(n) for n in ("owner", "viewer", "editor", "stranger")
    )
    cl_id = _card(owner)
    image = _add(owner, cl_id)
    _share(owner, cl_id, viewer, "check")
    _share(owner, cl_id, editor, "edit")
    path = f"checklist/{cl_id}/image/{image['id']}"

    assert _fetch(path, viewer).status_code == 200
    assert _images(viewer, cl_id) == [image]
    assert _upload(viewer, cl_id).status_code == 403
    for method, body in (("patch", {"index": 5}), ("delete", None)):
        req(f"api/{path}", method, b=body, access_token=viewer, expected_http_code=403)

    assert _fetch(path, stranger).status_code == 403
    assert _fetch(f"{path}/preview/160", stranger).status_code == 403
    assert _fetch(path).status_code == 401
    assert _upload(stranger, cl_id).status_code == 403

    # The image of a foreign card, asked for through an own one.
    own = _card(stranger)
    detour = f"checklist/{own}/image/{image['id']}"
    assert _fetch(detour, stranger).status_code == 404
    assert _fetch(f"{detour}/preview/160", stranger).status_code == 404
    req(f"api/{detour}", "delete", access_token=stranger, expected_http_code=404)

    assert _add(editor, cl_id)
    req(f"api/{path}", "delete", access_token=editor, expected_http_code=204)


def test_public_link_shows_images_read_only():
    token = _user("public")
    cl_id, other = _card(token), _card(token)
    image, foreign = _add(token, cl_id), _add(token, other)
    link = req(
        f"api/checklist/{cl_id}/public-links",
        "post",
        b={"permission": "edit"},
        access_token=token,
    )
    public = f"public/checklist/{link['token']}"
    assert _fetch(public).json()["images"] == [image]
    assert _fetch(f"{public}/image/{image['id']}").status_code == 200
    assert _fetch(f"{public}/image/{image['id']}/preview/160").status_code == 200
    assert _fetch(f"{public}/image/{foreign['id']}").status_code == 404
    url = f"{get_server_base_url()}/api/{public}/image"
    assert requests.post(url, data=_picture()).status_code in (404, 405)
    assert requests.delete(f"{url}/{image['id']}").status_code == 405


def test_public_link_with_passphrase_needs_the_grant():
    token = _user("locked")
    cl_id = _card(token)
    image = _add(token, cl_id)
    link = req(
        f"api/checklist/{cl_id}/public-links",
        "post",
        b={"permission": "view", "password": "open sesame"},
        access_token=token,
    )
    path = f"public/checklist/{link['token']}/image/{image['id']}/preview/160"
    assert _fetch(path).status_code == 404
    grant = req(
        f"api/public/checklist/{link['token']}/unlock",
        "post",
        b={"password": "open sesame"},
        suppress_auth=True,
    )["grant"]
    assert _fetch(f"{path}?share_grant={grant}").status_code == 200


# ── change feed ───────────────────────────────────────────────────────────────


def test_every_change_sends_the_card_to_everybody_on_it():
    owner, other = _user("feed"), _user("feed2")
    cl_id = _card(owner)
    _share(owner, cl_id, other, "view")

    def pull(since: int) -> dict:
        return req(
            "api/changes", q={"since": since, "known": [cl_id]}, access_token=other
        )

    cursor = pull(0)["next_cursor"]

    def images_after_change() -> list:
        nonlocal cursor
        delta = pull(cursor)
        assert [c["id"] for c in delta["checklists"]] == [cl_id]
        assert delta["items"] == []
        cursor = delta["next_cursor"]
        assert pull(cursor)["checklists"] == []
        return [i["id"] for i in delta["checklists"][0]["images"]]

    first = _add(owner, cl_id)["id"]
    assert images_after_change() == [first]
    second = _add(owner, cl_id)["id"]
    assert images_after_change() == [first, second]
    path = f"api/checklist/{cl_id}/image/{first}"
    req(path, "patch", b={"index": 7}, access_token=owner)
    assert images_after_change() == [second, first]
    req(path, "delete", access_token=owner)
    assert images_after_change() == [second]


# ── copies and quota ──────────────────────────────────────────────────────────


def test_both_copy_actions_keep_the_images():
    token = _user("copy")
    cl_id = _card(token)
    first, second = _add(token, cl_id), _add(token, cl_id, _noise(40))
    used = _used(token)
    new_id = str(uuid.uuid4())
    copy = req(
        f"api/checklist/{cl_id}/duplicate",
        "post",
        b={"image_ids": {second["id"]: new_id}},
        access_token=token,
    )
    assert [i["size"] for i in copy["images"]] == [first["size"], second["size"]]
    assert copy["images"][1]["id"] == new_id
    assert copy["images"][0]["id"] != first["id"]
    assert _used(token) == used, "a copy of an own card costs nothing"

    # A replayed id, and one id for two images.
    for ids, status in (
        ({second["id"]: new_id}, 409),
        ({first["id"]: str(uuid.UUID(int=5)), second["id"]: str(uuid.UUID(int=5))}, 422),
    ):
        req(
            f"api/checklist/{cl_id}/duplicate",
            "post",
            b={"image_ids": ids},
            access_token=token,
            expected_http_code=status,
        )

    moved = req(f"api/checklist/{cl_id}/items/move-checked", "post", access_token=token)
    assert len(moved["images"]) == 2

    # The copies do not depend on the original.
    req(f"api/checklist/{cl_id}", "delete", access_token=token)
    response = _fetch(f"checklist/{copy['id']}/image/{new_id}", token)
    assert len(response.content) == second["size"]


def test_quota_counts_against_the_uploader_and_is_freed():
    owner, helper = _user("quota"), _user("quota2")
    cl_id = _card(owner)
    _share(owner, cl_id, helper, "edit")
    image = _add(helper, cl_id, _noise(700))
    assert (_used(owner), _used(helper)) == (0, image["size"])

    response = _upload(helper, _card(helper), _noise(700))
    assert response.status_code == 413
    assert response.json()["detail"]["code"] == "image_quota_exceeded"
    assert _used(helper) == image["size"]
    own = _add(owner, cl_id, _noise(700))

    # Copying is allowed beyond the quota, but blocks further uploads.
    copy = req(f"api/checklist/{cl_id}/duplicate", "post", access_token=owner)
    assert len(copy["images"]) == 2
    assert _used(owner) == image["size"] + own["size"] > 1024 * 1024
    assert _upload(owner, cl_id).status_code == 413

    req(f"api/checklist/{copy['id']}", "delete", access_token=owner)
    assert _used(owner) == own["size"]
    req(f"api/checklist/{cl_id}/image/{image['id']}", "delete", access_token=owner)
    assert _used(helper) == 0


# ── files ─────────────────────────────────────────────────────────────────────


def test_cleanup_removes_only_files_nobody_uses():
    from checkcheckserver.images import storage
    from checkcheckserver.images.cleanup import remove_unused_files
    from checkcheckserver.images.processing import process_image
    from checkcheckserver.db._engine import db_engine
    from checkcheckserver.db._session import get_async_session_context
    from checkcheckserver.db.checklist_image import CheckListImageCRUD

    token = _user("cleanup")
    keep, delete, card, copied = (_card(token) for _ in range(4))
    images = {c: _add(token, c)["id"] for c in (keep, delete, card, copied)}
    req(f"api/checklist/{copied}/duplicate", "post", access_token=token)
    req(
        f"api/checklist/{delete}/image/{images[delete]}", "delete", access_token=token
    )
    for cl_id in (card, copied):
        req(f"api/checklist/{cl_id}", "delete", access_token=token)

    async def run():
        try:
            async with get_async_session_context() as session:
                crud = CheckListImageCRUD(session)
                keys = {}
                for cl_id, image_id in images.items():
                    row = await crud.get(id_=image_id, include_deleted=True)
                    keys[cl_id] = row.storage_key
                unknown = storage.save(process_image(_picture()))

                def existing():
                    stored = set(storage.list_keys())
                    assert unknown in stored, "not in the database, so kept"
                    return {cl_id for cl_id, key in keys.items() if key in stored}

                await remove_unused_files(session)
                assert existing() == set(images), "too early"
                later = datetime.datetime.now(datetime.timezone.utc).replace(
                    tzinfo=None
                ) + datetime.timedelta(hours=2)
                await remove_unused_files(session, now=later)
                assert existing() == {keep, copied}
                storage.delete(unknown)
        finally:
            await db_engine.dispose()

    asyncio.run(run())


def test_in_docker_a_mount_is_required(monkeypatch, tmp_path):
    from checkcheckserver.images import storage

    monkeypatch.setattr(storage.config, "IMAGE_STORAGE_DIR", str(tmp_path / "images"))
    assert storage._find_problem() is None

    monkeypatch.setattr(storage.config, "DOCKER_MODE", True)
    mounts = {"/"}
    monkeypatch.setattr(storage.os.path, "ismount", lambda p: str(p) in mounts)
    assert "no volume is mounted" in storage._find_problem()
    mounts.add(str(tmp_path))
    assert storage._find_problem() is None

    blocked = tmp_path / "file"
    blocked.write_text("")
    monkeypatch.setattr(storage.config, "IMAGE_STORAGE_DIR", str(blocked))
    assert "not writable" in storage._find_problem()
    monkeypatch.setattr(storage.config, "IMAGE_MAX_PER_CARD", 0)
    assert "IMAGE_MAX_PER_CARD" in storage._find_problem()


# ── migration ─────────────────────────────────────────────────────────────────


def test_migration_builds_the_table_of_the_model():
    import importlib.util

    import sqlalchemy as sa
    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    from checkcheckserver.model.checklist_image import CheckListImage

    path = Path(__file__).parent.parent / "migrations/versions/0023_checklist_images.py"
    spec = importlib.util.spec_from_file_location("migration_0023", path)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)

    with sa.create_engine("sqlite://").begin() as conn:
        with Operations.context(MigrationContext.configure(conn)):
            migration.upgrade()
            migration.upgrade()  # the table exists already
            insp = sa.inspect(conn)
            table = CheckListImage.__table__
            columns = {c["name"]: c for c in insp.get_columns("checklist_image")}
            assert set(columns) == set(table.columns.keys())
            for column in table.columns:
                assert columns[column.name]["nullable"] == column.nullable, column.name
            assert {i["name"] for i in insp.get_indexes("checklist_image")} == {
                i.name for i in table.indexes
            }
            migration.downgrade()
            assert not sa.inspect(conn).has_table("checklist_image")
