"""Удалить записи комплектного импорта SignFlow, сохранив версии других источников."""

import gzip
import hashlib
import json
import zlib
from pathlib import Path

from django.db import migrations, transaction
from django.db.models import Max


def _legacy_motion_hashes():
    # SHA-256 поля data четырёх выпусков до появления dataset и двух пробных
    # конвертаций. Одинаковые движения у синонимов имеют один отпечаток.
    return set(Path(__file__).with_name("0006_legacy_motion.sha256").read_text().splitlines())


def _is_signflow(file, legacy_hashes):
    try:
        with file.open("rb") as stream, gzip.GzipFile(fileobj=stream) as unpacked:
            payload = json.load(unpacked)
    except (
        FileNotFoundError,
        gzip.BadGzipFile,
        EOFError,
        zlib.error,
        UnicodeDecodeError,
        json.JSONDecodeError,
    ):
        # У отсутствующего или повреждённого файла источник неизвестен.
        return False
    if not isinstance(payload, dict):
        return False
    if payload.get("dataset") == "SignFlow":
        return True
    data = payload.get("data")
    return (
        isinstance(data, str) and hashlib.sha256(data.encode("utf-8")).hexdigest() in legacy_hashes
    )


def remove_signflow(apps, schema_editor):
    alias = schema_editor.connection.alias
    Sign = apps.get_model("dictionary", "Sign")
    Clip = apps.get_model("dictionary", "SignClip")
    Version = apps.get_model("dictionary", "DictionaryVersion")
    signs = Sign.objects.using(alias)
    clips = Clip.objects.using(alias)
    seeds = signs.filter(lang="rsl", is_import=False, recorded_by_id=None, source_video="")
    candidates = clips.filter(sign_id__in=seeds, format="landmarks")
    legacy_hashes = _legacy_motion_hashes()
    removed = []
    parents = set()
    paths = set()

    for clip in candidates.only("pk", "sign_id", "file").order_by("pk").iterator():
        if clip.file and _is_signflow(clip.file, legacy_hashes):
            removed.append(clip.pk)
            parents.add(clip.sign_id)
            paths.add(clip.file.name)
    if not removed:
        return

    clips.filter(pk__in=removed).delete()
    # Ранний импортёр записывал описание Slovo даже у созданных им жестов
    # SignFlow. Удаляем родителя только когда все его клипы опознаны и удалены.
    seeds.filter(
        pk__in=parents,
        description__in=["Импорт жеста SignFlow", "Импорт жеста Slovo"],
        clips__isnull=True,
    ).delete()
    versions = Version.objects.using(alias)
    last = versions.filter(lang="rsl").aggregate(n=Max("number"))["n"] or 0
    versions.create(lang="rsl", number=last + 1)

    def delete_unreferenced_media():
        used = set(clips.filter(file__in=paths).values_list("file", flat=True))
        used.update(signs.filter(source_video__in=paths).values_list("source_video", flat=True))
        storage = Clip._meta.get_field("file").storage
        for path in paths - used:
            storage.delete(path)

    transaction.on_commit(delete_unreferenced_media, using=alias)


class Migration(migrations.Migration):
    dependencies = [("dictionary", "0005_sign_import")]
    operations = [migrations.RunPython(remove_signflow)]
