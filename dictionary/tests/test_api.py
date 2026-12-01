"""HTTP API словаря: публичный список и загрузка клипа редактором."""

import json

import pytest
from django.core.files.uploadedfile import SimpleUploadedFile
from django.urls import reverse

from accounts.models import Role
from dictionary.models import (
    DictionaryVersion,
    Language,
    Sign,
    SignClip,
    SignStatus,
    UnknownWordStatus,
)
from dictionary.services import queue_unknown_word, record_unknown_word
from services.clips import pack_clip

pytestmark = pytest.mark.django_db

LAYOUT = {"pose": 33, "hand_l": 21, "hand_r": 21, "face": 468}


@pytest.fixture
def editor(django_user_model):
    return django_user_model.objects.create_user(
        email="editor@example.com",
        password="StrongPass-12345",
        name="Редактор",
        role=Role.EDITOR,
    )


@pytest.fixture
def expert(django_user_model):
    return django_user_model.objects.create_user(
        email="expert@example.com",
        password="StrongPass-12345",
        name="Эксперт",
        role=Role.EXPERT,
    )


@pytest.fixture
def teacher(django_user_model):
    return django_user_model.objects.create_user(
        email="teacher@example.com",
        password="StrongPass-12345",
        name="Преподаватель",
        role=Role.TEACHER,
    )


@pytest.fixture
def admin_user(django_user_model):
    return django_user_model.objects.create_superuser(
        email="admin@example.com",
        password="StrongPass-12345",
        name="Администратор",
    )


def _clip_file(**overrides) -> SimpleUploadedFile:
    payload = {
        "version": 1,
        "gloss": "УЧЕБНИК",
        "fps": 30,
        "frames": 54,
        "layout": LAYOUT,
        "data": "H4sIA",
    }
    payload.update(overrides)
    blob = pack_clip(
        gloss=payload["gloss"],
        fps=payload["fps"],
        frames=payload["frames"],
        layout=payload["layout"],
        data=payload["data"],
        version=payload["version"],
    )
    return SimpleUploadedFile("clip.json.gz", blob, content_type="application/gzip")


# --- GET /api/dictionary/ -------------------------------------------------


def test_dictionary_list_is_public(client, editor):
    Sign.objects.create(gloss="УЧЕБНИК", status=SignStatus.VERIFIED, recorded_by=editor)

    response = client.get(reverse("api-dictionary"))

    assert response.status_code == 200
    glosses = [s["gloss"] for s in response.json()["signs"]]
    assert glosses == ["УЧЕБНИК"]


def test_dictionary_sign_reports_allowed_transitions(client, editor):
    Sign.objects.create(gloss="ЧЕРНОВИК", status=SignStatus.DRAFT, recorded_by=editor)
    client.force_login(editor)

    response = client.get(reverse("api-dictionary"), {"status": SignStatus.DRAFT})

    sign = response.json()["signs"][0]
    assert sign["allowed_transitions"] == ["review"]
    assert sign["comment"] == ""


def test_dictionary_list_excludes_drafts_by_default(client, editor):
    Sign.objects.create(gloss="УЧЕБНИК", status=SignStatus.VERIFIED, recorded_by=editor)
    Sign.objects.create(gloss="ЧЕРНОВИК", status=SignStatus.DRAFT, recorded_by=editor)

    response = client.get(reverse("api-dictionary"))

    assert [s["gloss"] for s in response.json()["signs"]] == ["УЧЕБНИК"]


def test_dictionary_list_filters_by_language(client, editor):
    Sign.objects.create(gloss="УЧЕБНИК", lang=Language.RSL, status=SignStatus.VERIFIED)
    Sign.objects.create(gloss="КІТАП", lang=Language.KSL, status=SignStatus.VERIFIED)

    response = client.get(reverse("api-dictionary"), {"lang": Language.KSL})

    assert [s["gloss"] for s in response.json()["signs"]] == ["КІТАП"]


def test_dictionary_list_reports_version(client, editor):
    DictionaryVersion.objects.create(lang=Language.RSL, number=3)
    Sign.objects.create(gloss="УЧЕБНИК", status=SignStatus.VERIFIED)

    response = client.get(reverse("api-dictionary"), {"lang": Language.RSL})

    assert response.json()["version"] == 3


def test_dictionary_version_is_null_without_versions(client):
    response = client.get(reverse("api-dictionary"), {"lang": Language.RSL})

    assert response.json()["version"] is None


def test_dictionary_list_rejects_unknown_language(client):
    response = client.get(reverse("api-dictionary"), {"lang": "xx"})

    assert response.status_code == 400


def test_drafts_require_dictionary_role(client, teacher):
    client.force_login(teacher)

    response = client.get(reverse("api-dictionary"), {"status": SignStatus.DRAFT})

    assert response.status_code == 403


def test_editor_sees_drafts(client, editor):
    Sign.objects.create(gloss="ЧЕРНОВИК", status=SignStatus.DRAFT, recorded_by=editor)
    client.force_login(editor)

    response = client.get(reverse("api-dictionary"), {"status": SignStatus.DRAFT})

    assert response.status_code == 200
    assert [s["gloss"] for s in response.json()["signs"]] == ["ЧЕРНОВИК"]


def test_dictionary_sign_includes_clip_url(client, editor, settings, tmp_path):
    settings.MEDIA_ROOT = tmp_path
    sign = Sign.objects.create(gloss="УЧЕБНИК", status=SignStatus.VERIFIED)
    clip = SignClip.objects.create(sign=sign, file="clips/a.json.gz", frames=54)

    response = client.get(reverse("api-dictionary"))

    clips = response.json()["signs"][0]["clips"]
    assert clips[0]["id"] == clip.pk
    assert clips[0]["url"].endswith(f"/media/clips/{clip.pk}.json.gz")


# --- POST /api/signs/ -----------------------------------------------------


def test_create_sign_requires_authentication(client):
    response = client.post(reverse("api-sign-create"), {"gloss": "УЧЕБНИК"})

    assert response.status_code == 401
    assert Sign.objects.count() == 0


def test_create_sign_rejects_teacher(client, teacher):
    client.force_login(teacher)

    response = client.post(reverse("api-sign-create"), {"gloss": "УЧЕБНИК"})

    assert response.status_code == 403
    assert Sign.objects.count() == 0


def test_create_sign_rejects_anonymous_draft_listing(client):
    response = client.get(reverse("api-dictionary"), {"status": SignStatus.REJECTED})

    assert response.status_code == 403


def test_editor_creates_sign_from_form(client, editor, settings, tmp_path):
    settings.MEDIA_ROOT = tmp_path
    client.force_login(editor)

    response = client.post(
        reverse("api-sign-create"),
        {"gloss": "УЧЕБНИК", "lang": Language.RSL, "description": "школьный"},
    )

    assert response.status_code == 201
    sign = Sign.objects.get()
    assert sign.gloss == "УЧЕБНИК"
    assert sign.status == SignStatus.DRAFT
    assert sign.recorded_by == editor
    assert response.json()["id"] == sign.pk


def test_editor_creates_sign_from_json(client, editor):
    client.force_login(editor)

    response = client.post(
        reverse("api-sign-create"),
        data=json.dumps({"gloss": "УЧЕБНИК", "lang": Language.RSL}),
        content_type="application/json",
    )

    assert response.status_code == 201
    assert Sign.objects.filter(gloss="УЧЕБНИК").exists()


def test_create_sign_with_uploaded_clip(client, editor, expert, settings, tmp_path):
    settings.MEDIA_ROOT = tmp_path
    client.force_login(editor)

    response = client.post(
        reverse("api-sign-create"),
        {"gloss": "УЧЕБНИК", "clip": _clip_file()},
    )

    assert response.status_code == 201
    clip = SignClip.objects.get()
    assert clip.frames == 54
    assert clip.fps == 30
    assert clip.size_bytes > 0
    # Файл реально сохранён в хранилище.
    assert (tmp_path / clip.file.name).is_file()


def test_create_sign_rejects_empty_gloss(client, editor):
    client.force_login(editor)

    response = client.post(reverse("api-sign-create"), {"gloss": "   "})

    assert response.status_code == 400
    assert Sign.objects.count() == 0


def test_create_sign_rejects_unknown_language(client, editor):
    client.force_login(editor)

    response = client.post(
        reverse("api-sign-create"), {"gloss": "УЧЕБНИК", "lang": "xx"}
    )

    assert response.status_code == 400


def test_create_sign_rejects_broken_clip(client, editor, settings, tmp_path):
    settings.MEDIA_ROOT = tmp_path
    client.force_login(editor)
    broken = SimpleUploadedFile("bad.json.gz", b"not gzip")

    response = client.post(
        reverse("api-sign-create"), {"gloss": "УЧЕБНИК", "clip": broken}
    )

    assert response.status_code == 400
    assert Sign.objects.count() == 0
    assert SignClip.objects.count() == 0


def test_create_sign_rejects_oversized_frame_count(client, editor, settings, tmp_path):
    settings.MEDIA_ROOT = tmp_path
    settings.CLIP_MAX_FRAMES = 10
    client.force_login(editor)

    response = client.post(
        reverse("api-sign-create"),
        {"gloss": "УЧЕБНИК", "clip": _clip_file(frames=999)},
    )

    assert response.status_code == 400
    assert Sign.objects.count() == 0


def test_create_sign_rejects_oversized_file(client, editor, settings, tmp_path):
    settings.MEDIA_ROOT = tmp_path
    settings.CLIP_MAX_SIZE_BYTES = 10
    client.force_login(editor)

    response = client.post(
        reverse("api-sign-create"),
        {"gloss": "УЧЕБНИК", "clip": _clip_file()},
    )

    assert response.status_code == 413
    assert Sign.objects.count() == 0


def test_create_sign_with_clip_marks_queued_word_recorded(
    client, editor, settings, tmp_path
):
    settings.MEDIA_ROOT = tmp_path
    word = record_unknown_word("ИВАНОВ")
    queue_unknown_word(word)
    client.force_login(editor)

    response = client.post(
        reverse("api-sign-create"),
        {
            "gloss": "ИВАНОВ",
            "lang": Language.RSL,
            "unknown_word": word.pk,
            "clip": _clip_file(gloss="ИВАНОВ"),
        },
    )

    assert response.status_code == 201
    word.refresh_from_db()
    assert word.status == UnknownWordStatus.RECORDED
    assert response.json()["unknown_word"]["id"] == word.pk
    assert response.json()["unknown_word"]["status"] == UnknownWordStatus.RECORDED
    assert SignClip.objects.count() == 1


def test_create_sign_rejects_word_not_queued(client, editor):
    word = record_unknown_word("ИВАНОВ")
    client.force_login(editor)

    response = client.post(
        reverse("api-sign-create"),
        {"gloss": "ИВАНОВ", "unknown_word": word.pk},
    )

    assert response.status_code == 400
    assert Sign.objects.count() == 0
    word.refresh_from_db()
    assert word.status == UnknownWordStatus.NEW


def test_create_sign_rejects_missing_queue_word(client, editor):
    client.force_login(editor)

    response = client.post(
        reverse("api-sign-create"),
        {"gloss": "ИВАНОВ", "unknown_word": 9999},
    )

    assert response.status_code == 404
    assert Sign.objects.count() == 0


def test_created_draft_appears_in_admin(client, editor, admin_user, mailoutbox):
    client.force_login(editor)
    created = client.post(
        reverse("api-sign-create"),
        data=json.dumps({"gloss": "УЧЕБНИК", "lang": Language.RSL}),
        content_type="application/json",
    )
    assert created.status_code == 201

    changelist = reverse("admin:dictionary_sign_changelist")
    challenge = client.post(
        reverse("admin:login"),
        {"username": admin_user.email, "password": "StrongPass-12345", "next": changelist},
    )
    code = mailoutbox[0].body.splitlines()[0].rsplit(" ", 1)[-1]
    assert client.post(challenge.url, {"code": code}).url == changelist
    response = client.get(changelist)

    assert response.status_code == 200
    assert "УЧЕБНИК" in response.content.decode()


def test_expert_can_create_sign(client, expert, settings, tmp_path):
    settings.MEDIA_ROOT = tmp_path
    client.force_login(expert)

    response = client.post(
        reverse("api-sign-create"),
        data=json.dumps({"gloss": "ЖЕСТ"}),
        content_type="application/json",
    )

    assert response.status_code == 201


def test_admin_can_create_sign(client, admin_user, settings, tmp_path):
    settings.MEDIA_ROOT = tmp_path
    client.force_login(admin_user)

    response = client.post(
        reverse("api-sign-create"),
        data=json.dumps({"gloss": "ЖЕСТ"}),
        content_type="application/json",
    )

    assert response.status_code == 201


# --- POST /api/signs/<id>/review/ -----------------------------------------


def _review_url(sign):
    return reverse("api-sign-review", kwargs={"sign_id": sign.pk})


def test_review_requires_authentication(client, editor):
    sign = Sign.objects.create(gloss="УЧЕБНИК", status=SignStatus.REVIEW)

    response = client.post(
        _review_url(sign),
        data=json.dumps({"decision": "approve"}),
        content_type="application/json",
    )

    assert response.status_code == 401
    sign.refresh_from_db()
    assert sign.status == SignStatus.REVIEW


def test_review_rejects_editor(client, editor):
    sign = Sign.objects.create(gloss="УЧЕБНИК", status=SignStatus.REVIEW)
    client.force_login(editor)

    response = client.post(
        _review_url(sign),
        data=json.dumps({"decision": "approve"}),
        content_type="application/json",
    )

    assert response.status_code == 403
    sign.refresh_from_db()
    assert sign.status == SignStatus.REVIEW


def test_review_rejects_teacher(client, teacher):
    sign = Sign.objects.create(gloss="УЧЕБНИК", status=SignStatus.REVIEW)
    client.force_login(teacher)

    response = client.post(
        _review_url(sign),
        data=json.dumps({"decision": "approve"}),
        content_type="application/json",
    )

    assert response.status_code == 403


def test_expert_approves_sign(client, expert):
    sign = Sign.objects.create(gloss="УЧЕБНИК", status=SignStatus.REVIEW)
    client.force_login(expert)

    response = client.post(
        _review_url(sign),
        data=json.dumps({"decision": "approve", "comment": "Читается хорошо"}),
        content_type="application/json",
    )

    assert response.status_code == 200
    sign.refresh_from_db()
    assert sign.status == SignStatus.VERIFIED
    assert sign.verified_by == expert
    assert sign.comment == "Читается хорошо"
    assert DictionaryVersion.current(Language.RSL).number == 1
    assert response.json()["status"] == SignStatus.VERIFIED


def test_expert_rejects_sign(client, expert):
    sign = Sign.objects.create(gloss="УЧЕБНИК", status=SignStatus.REVIEW)
    client.force_login(expert)

    response = client.post(
        _review_url(sign),
        data=json.dumps({"decision": "reject", "comment": "Слишком быстро"}),
        content_type="application/json",
    )

    assert response.status_code == 200
    sign.refresh_from_db()
    assert sign.status == SignStatus.REJECTED
    assert sign.comment == "Слишком быстро"
    assert DictionaryVersion.objects.count() == 0


def test_review_accepts_form_encoded_body(client, expert):
    sign = Sign.objects.create(gloss="УЧЕБНИК", status=SignStatus.REVIEW)
    client.force_login(expert)

    response = client.post(_review_url(sign), {"decision": "approve", "comment": "ок"})

    assert response.status_code == 200
    sign.refresh_from_db()
    assert sign.status == SignStatus.VERIFIED


def test_review_rejects_unknown_decision(client, expert):
    sign = Sign.objects.create(gloss="УЧЕБНИК", status=SignStatus.REVIEW)
    client.force_login(expert)

    response = client.post(
        _review_url(sign),
        data=json.dumps({"decision": "maybe"}),
        content_type="application/json",
    )

    assert response.status_code == 400
    sign.refresh_from_db()
    assert sign.status == SignStatus.REVIEW


def test_review_rejects_broken_json(client, expert):
    sign = Sign.objects.create(gloss="УЧЕБНИК", status=SignStatus.REVIEW)
    client.force_login(expert)

    response = client.post(
        _review_url(sign), data="{not json", content_type="application/json"
    )

    assert response.status_code == 400


def test_review_conflict_for_draft_sign(client, expert):
    """Утвердить черновик нельзя: фаза перехода не та — 409, статус не меняется."""
    sign = Sign.objects.create(gloss="УЧЕБНИК", status=SignStatus.DRAFT)
    client.force_login(expert)

    response = client.post(
        _review_url(sign),
        data=json.dumps({"decision": "approve"}),
        content_type="application/json",
    )

    assert response.status_code == 409
    sign.refresh_from_db()
    assert sign.status == SignStatus.DRAFT


def test_review_unknown_sign_returns_404(client, expert):
    client.force_login(expert)

    response = client.post(
        reverse("api-sign-review", kwargs={"sign_id": 999999}),
        data=json.dumps({"decision": "approve"}),
        content_type="application/json",
    )

    assert response.status_code == 404


def test_admin_can_review(client, admin_user):
    sign = Sign.objects.create(gloss="УЧЕБНИК", status=SignStatus.REVIEW)
    client.force_login(admin_user)

    response = client.post(
        _review_url(sign),
        data=json.dumps({"decision": "approve"}),
        content_type="application/json",
    )

    assert response.status_code == 200
    sign.refresh_from_db()
    assert sign.status == SignStatus.VERIFIED


def test_teacher_import_from_website(client, teacher, tmp_path, settings):
    settings.MEDIA_ROOT = tmp_path
    client.force_login(teacher)
    assert client.get("/dictionary/import/").status_code == 200
    response = client.post("/dictionary/import/save/", {
        "gloss": "Тетрадь", "lang": "rsl", "clip": _clip_file(),
    })
    assert response.status_code == 201
    sign = Sign.objects.get(pk=response.json()["id"])
    assert sign.status == "review"
    assert sign.recorded_by == teacher
    assert sign.clips.count() == 1


def test_teacher_sees_own_import_status(client, teacher, editor):
    Sign.objects.create(gloss="Моя запись", recorded_by=teacher, status=SignStatus.REVIEW)
    Sign.objects.create(gloss="Чужая запись", recorded_by=editor, status=SignStatus.REVIEW)
    client.force_login(teacher)
    html = client.get("/dictionary/import/").content.decode()
    assert "Моя запись" in html
    assert "Ожидает решения эксперта" in html
    assert "Чужая запись" not in html


def test_import_video_moderation(client, teacher, expert, editor, django_user_model, settings, tmp_path):
    settings.MEDIA_ROOT = tmp_path
    admin = django_user_model.objects.create_user("moderator@example.com", role="admin")
    video_data = b"\x00\x00\x00\x18ftypmp42"
    client.force_login(teacher)
    save_url = reverse("dictionary:import-save")
    upload = {
        "gloss": "Новый жест",
        "lang": "ksl",
        "clip": _clip_file(),
        "video": SimpleUploadedFile("sign.mp4", video_data),
    }
    response = client.post(save_url, upload)
    assert response.status_code == 201
    sign = Sign.objects.get(pk=response.json()["id"])
    assert sign.status == SignStatus.REVIEW
    assert sign.best_clip
    assert sign.recorded_by == teacher
    assert sign.is_import

    review = reverse("dictionary:review-sign", args=[sign.pk])
    review_api = reverse("api-sign-review", args=[sign.pk])
    video = reverse("dictionary:source-video", args=[sign.pk])
    assert client.get(video).status_code == 403
    assert client.get(reverse("dictionary:import")).content.decode().count(sign.gloss) == 1
    dictionary = reverse("api-dictionary")
    assert client.get(dictionary, {"lang": "ksl"}).json()["signs"] == []

    client.force_login(editor)
    assert client.get(reverse("dictionary:import")).status_code == 200
    assert sign.gloss not in client.get(reverse("dictionary:import")).content.decode()
    client.force_login(expert)
    assert client.get(review).status_code == 403
    assert client.post(review_api, {"decision": "approve"}).status_code == 403

    client.force_login(admin)
    assert video in client.get(review).content.decode()
    response = client.get(video)
    assert response["Content-Type"] == "video/mp4"
    assert "no-store" in response["Cache-Control"]
    assert b"".join(response.streaming_content) == video_data
    response = client.get(video, headers={"Range": "bytes=0-3"})
    assert response.status_code == 206
    assert response["Content-Range"] == f"bytes 0-3/{len(video_data)}"
    assert b"".join(response.streaming_content) == video_data[:4]

    assert client.get(f"/media/{sign.source_video}").status_code == 404
    assert client.get(f"/media/unused/../{sign.source_video}").status_code == 404
    client.post(review, {"decision": "approve"})
    sign.refresh_from_db()
    assert sign.verified_by == admin
    assert client.get(dictionary, {"lang": "ksl"}).json()["signs"][0]["id"] == sign.pk
    version = DictionaryVersion.current("ksl").number
    assert client.post(review_api, {"decision": "approve"}).status_code == 409
    assert DictionaryVersion.current("ksl").number == version
