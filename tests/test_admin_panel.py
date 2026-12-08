"""Тесты встроенной админки `/manage/`, временных паролей, дубликатов и удаления жестов."""

from __future__ import annotations

import gzip
import json
import re

import pytest
from django.urls import reverse

from accounts.models import Role, User
from dictionary.duplicates import find_duplicate_signs
from dictionary.models import DictionaryVersion, Language, Sign, SignClip, SignStatus
from rooms.models import Room

pytestmark = pytest.mark.django_db


def _make_admin() -> User:
    return User.objects.create_superuser(
        username="boss",
        email="boss@example.com",
        password="AdminPassword-99",
        name="Главный админ",
    )


def test_panel_requires_admin_role(client):
    assert client.get(reverse("panel:dashboard")).status_code == 302

    for role in (Role.TEACHER, Role.EDITOR, Role.EXPERT):
        user = User.objects.create_user(
            username=f"user_{role}",
            password="StrongPassword-1",
            role=role,
        )
        client.force_login(user)
        assert client.get(reverse("panel:dashboard")).status_code == 403
        assert client.get(reverse("panel:users")).status_code == 403
        assert client.get(reverse("panel:dictionary")).status_code == 403
        assert client.get(reverse("panel:reviews")).status_code == 403

    admin = _make_admin()
    client.force_login(admin)
    assert client.get(reverse("panel:dashboard")).status_code == 200
    assert b'href="/manage/"' in client.get(reverse("home")).content
    assert client.get("/workspace/").status_code == 404
    assert b'href="/workspace/"' not in client.get(reverse("home")).content


def test_admin_creates_user_and_resets_password_on_site(client):
    admin = _make_admin()
    client.force_login(admin)

    create_resp = client.post(
        reverse("panel:users"),
        {"username": "Sidorov", "name": "Алексей Сидоров", "role": Role.TEACHER},
        follow=True,
    )
    assert create_resp.status_code == 200
    html = create_resp.content.decode()
    pin_match = re.search(r'class="cred-value cred-pin">(\d{8})</code>', html)
    assert pin_match is not None
    temp_pin = pin_match.group(1)

    created = User.objects.get(username="sidorov")
    assert created.name == "Алексей Сидоров"
    assert created.email is None
    assert created.role == Role.TEACHER
    assert created.must_change_password is True
    assert created.check_password(temp_pin)

    # Повторный GET больше не показывает одноразовый пароль.
    second_get = client.get(reverse("panel:users")).content.decode()
    assert temp_pin not in second_get

    # Админ может поменять роль и сбросить пароль на новый 8-значный.
    role_resp = client.post(
        reverse("panel:user-role", args=[created.pk]),
        {"role": Role.EDITOR},
    )
    assert role_resp.status_code == 302
    created.refresh_from_db()
    assert created.role == Role.EDITOR

    reset_resp = client.post(
        reverse("panel:user-reset-password", args=[created.pk]),
        follow=True,
    )
    assert reset_resp.status_code == 200
    reset_match = re.search(r'class="cred-value cred-pin">(\d{8})</code>', reset_resp.content.decode())
    assert reset_match is not None
    new_pin = reset_match.group(1)

    created.refresh_from_db()
    assert created.must_change_password is True
    assert created.check_password(new_pin)

    # Себя админ сбросить или отключить не может.
    client.post(reverse("panel:user-reset-password", args=[admin.pk]))
    admin.refresh_from_db()
    assert admin.must_change_password is False
    client.post(reverse("panel:user-toggle-active", args=[admin.pk]))
    admin.refresh_from_db()
    assert admin.is_active is True


def test_duplicate_detection_and_reject_as_duplicate(client):
    admin = _make_admin()
    author = User.objects.create_user(username="author1", password="StrongPassword-1")

    existing = Sign.objects.create(
        gloss="ПРИВЕТ",
        lang=Language.RSL,
        status=SignStatus.VERIFIED,
    )
    Sign.objects.create(
        gloss="ПРИВЕТСТВОВАТЬ",
        lang=Language.RSL,
        status=SignStatus.VERIFIED,
    )
    proposed = Sign.objects.create(
        gloss="Привет!",
        lang=Language.RSL,
        status=SignStatus.REVIEW,
        recorded_by=author,
        is_import=True,
    )

    matches = find_duplicate_signs(proposed.gloss, lang=Language.RSL, exclude_sign_id=proposed.pk)
    assert matches[0]["id"] == existing.pk
    assert matches[0]["match_type"] == "exact"
    assert any(m["gloss"] == "ПРИВЕТСТВОВАТЬ" for m in matches)

    # API поиска дубликатов работает для авторизованного пользователя.
    client.force_login(author)
    api_resp = client.get(reverse("dictionary:duplicates"), {"gloss": "привет", "lang": "rsl"})
    assert api_resp.status_code == 200
    payload = api_resp.json()
    assert payload["duplicates"][0]["gloss"] == "ПРИВЕТ"
    assert payload["duplicates"][0]["match_type"] == "exact"

    # Встроенная админка и страница проверки показывают дубликат и дают отклонить.
    client.force_login(admin)
    reviews_html = client.get(reverse("panel:reviews")).content.decode()
    assert "Точный дубликат: ПРИВЕТ" in reviews_html

    detail_html = client.get(reverse("panel:sign-detail", args=[proposed.pk])).content.decode()
    assert "Отклонить как дубликат" in detail_html

    reject_resp = client.post(
        reverse("panel:sign-detail", args=[proposed.pk]),
        {
            "action": "reject",
            "comment": "Дубликат уже существующего жеста «ПРИВЕТ».",
            "next": reverse("panel:reviews"),
        },
    )
    assert reject_resp.status_code == 302
    proposed.refresh_from_db()
    assert proposed.status == SignStatus.REJECTED
    assert "Дубликат" in proposed.comment


def test_admin_can_delete_sign_and_cleanup_media(
    client, settings, tmp_path, django_capture_on_commit_callbacks
):
    settings.MEDIA_ROOT = tmp_path
    admin = _make_admin()
    teacher = User.objects.create_user(username="teach1", password="StrongPassword-1")

    sign = Sign.objects.create(
        gloss="УДАЛИТЬ_ТЕСТ",
        lang=Language.RSL,
        status=SignStatus.VERIFIED,
        source_video="clips/source/test.mp4",
    )
    (tmp_path / "clips" / "source").mkdir(parents=True)
    (tmp_path / "clips" / "source" / "test.mp4").write_bytes(b"video")
    clip_path = "clips/test-del.json.gz"
    (tmp_path / clip_path).write_bytes(gzip.compress(json.dumps({"gloss": "УДАЛИТЬ_ТЕСТ"}).encode()))
    SignClip.objects.create(sign=sign, file=clip_path, frames=10, fps=30)
    DictionaryVersion.objects.create(lang=Language.RSL, number=5)

    # Не-админ удалить жест не может.
    client.force_login(teacher)
    assert client.post(reverse("panel:sign-delete", args=[sign.pk])).status_code == 403
    assert Sign.objects.filter(pk=sign.pk).exists()

    # Админ удаляет жест: запись, клип и файлы исчезают, версия словаря растёт.
    client.force_login(admin)
    with django_capture_on_commit_callbacks(execute=True):
        resp = client.post(reverse("panel:sign-delete", args=[sign.pk]))
    assert resp.status_code == 302
    assert not Sign.objects.filter(pk=sign.pk).exists()
    assert not (tmp_path / clip_path).exists()
    assert not (tmp_path / "clips" / "source" / "test.mp4").exists()
    assert DictionaryVersion.current(Language.RSL).number == 6


def test_admin_can_edit_sign_and_close_room(client):
    admin = _make_admin()
    teacher = User.objects.create_user(username="lector", password="StrongPassword-1")
    sign = Sign.objects.create(gloss="СТАРОЕ", lang=Language.RSL, status=SignStatus.DRAFT)
    room = Room.objects.create(owner=teacher, title="Лекция 1", join_code="ABC234")

    client.force_login(admin)
    resp = client.post(
        reverse("panel:sign-detail", args=[sign.pk]),
        {"action": "update", "gloss": "НОВОЕ", "lang": Language.RSL, "description": "Обновлено"},
    )
    assert resp.status_code == 302
    sign.refresh_from_db()
    assert sign.gloss == "НОВОЕ"
    assert sign.description == "Обновлено"

    close_resp = client.post(reverse("panel:room-close", args=[room.pk]))
    assert close_resp.status_code == 302
    room.refresh_from_db()
    assert not room.is_open
