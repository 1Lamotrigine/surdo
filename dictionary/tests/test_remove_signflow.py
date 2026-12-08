import gzip
import hashlib
import json
from importlib import import_module
from types import SimpleNamespace

import pytest
from django.apps import apps
from django.db import connection

from dictionary.models import DictionaryVersion, Sign, SignClip

migration = import_module("dictionary.migrations.0006_remove_signflow")


@pytest.mark.django_db
def test_removes_only_matching_bundled_versions(
    settings, tmp_path, monkeypatch, django_capture_on_commit_callbacks
):
    settings.MEDIA_ROOT = tmp_path
    folder = tmp_path / "clips"
    folder.mkdir()
    old_motion = "known-recording"
    old_digest = hashlib.sha256(old_motion.encode()).hexdigest()
    monkeypatch.setattr(migration, "_legacy_motion_hashes", lambda: {old_digest})

    def sign(gloss, **fields):
        return Sign.objects.create(gloss=gloss, description="Импорт жеста Slovo", **fields)

    def clip(parent, filename, payload, version=1):
        path = "clips/" + filename
        (tmp_path / path).write_bytes(gzip.compress(json.dumps(payload).encode()))
        return SignClip.objects.create(sign=parent, file=path, version=version)

    exclusive = sign("АБСТРАКЦИЯ")
    overlap = sign("ИЛИ")
    manual = sign("бомба", is_import=True, source_video="clips/bomb.mp4")
    (tmp_path / manual.source_video).write_bytes(b"original video")
    other_language = sign("ИЛИ", lang="ksl")
    removed = clip(exclusive, "old.gz", {"data": old_motion})
    clip(exclusive, "new.gz", {"dataset": "SignFlow"})
    retained = clip(overlap, "slovo.gz", {"data": "original Slovo"})
    clip(overlap, "shared.gz", {"dataset": "SignFlow"}, version=2)
    shared = SignClip.objects.create(sign=manual, file="clips/shared.gz")
    clip(other_language, "ksl.gz", {"data": old_motion})
    unrelated_empty = sign("ЧЕРНОВИК")
    DictionaryVersion.objects.create(lang="rsl", number=9)

    with django_capture_on_commit_callbacks(execute=True):
        migration.remove_signflow(apps, SimpleNamespace(connection=connection))
        assert (tmp_path / removed.file.name).exists()

    assert not Sign.objects.filter(pk=exclusive.pk).exists()
    assert overlap.best_clip.pk == retained.pk
    assert manual.best_clip.pk == shared.pk
    assert set(Sign.objects.values_list("pk", flat=True)) == {
        overlap.pk,
        manual.pk,
        other_language.pk,
        unrelated_empty.pk,
    }
    assert {path.name for path in folder.iterdir()} == {
        "slovo.gz",
        "shared.gz",
        "ksl.gz",
        "bomb.mp4",
    }
    assert (tmp_path / manual.source_video).read_bytes() == b"original video"
    migration.remove_signflow(apps, SimpleNamespace(connection=connection))
    assert list(DictionaryVersion.objects.values_list("number", flat=True)) == [10, 9]


@pytest.mark.django_db
def test_unidentified_clip_keeps_parent(settings, tmp_path, django_capture_on_commit_callbacks):
    settings.MEDIA_ROOT = tmp_path
    parent = Sign.objects.create(gloss="ПРИМЕР", description="Импорт жеста SignFlow")
    folder = tmp_path / "clips"
    folder.mkdir()
    for name, data in (
        ("matched.gz", gzip.compress(b'{"dataset":"SignFlow"}')),
        ("unknown.gz", gzip.compress(b'{"data":"different recording"}')),
        ("corrupt.gz", b"unreadable"),
    ):
        (folder / name).write_bytes(data)
        SignClip.objects.create(sign=parent, file="clips/" + name)
    SignClip.objects.create(sign=parent, file="clips/missing.gz")

    with django_capture_on_commit_callbacks(execute=True):
        migration.remove_signflow(apps, SimpleNamespace(connection=connection))

    assert set(parent.clips.values_list("file", flat=True)) == {
        "clips/unknown.gz",
        "clips/corrupt.gz",
        "clips/missing.gz",
    }
    assert (folder / "unknown.gz").exists()
    assert (folder / "corrupt.gz").exists()
    assert not (folder / "matched.gz").exists()
