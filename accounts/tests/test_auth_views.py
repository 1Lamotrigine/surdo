"""Вход, выход, отсутствие публичной регистрации, смена временного пароля и админка."""

import re

import pytest
from django.urls import reverse

from accounts.models import Role
from accounts.services import create_user_with_temp_password, reset_user_password

pytestmark = pytest.mark.django_db


def test_public_registration_is_removed(client):
    assert client.get("/accounts/register/").status_code == 404
    assert client.post("/accounts/register/", {}).status_code == 404
    login_html = client.get(reverse("accounts:login")).content.decode()
    home_html = client.get(reverse("home")).content.decode()
    assert "/accounts/register/" not in login_html
    assert "/accounts/register/" not in home_html


def test_login_by_username_and_by_email(client, django_user_model):
    user = django_user_model.objects.create_user(
        username="ivanov",
        email="login@example.com",
        password="StrongPass-12345",
        name="Преподаватель",
    )

    response = client.post(
        reverse("accounts:login"),
        {"username": "IVANOV", "password": "StrongPass-12345"},
    )
    assert response.status_code == 302
    assert response.url == reverse("home")
    assert client.session["_auth_user_id"] == str(user.pk)

    client.logout()
    response_email = client.post(
        reverse("accounts:login"),
        {"username": "Login@Example.com", "password": "StrongPass-12345"},
    )
    assert response_email.status_code == 302
    assert client.session["_auth_user_id"] == str(user.pk)


def test_login_with_wrong_password_does_not_authenticate(client, django_user_model):
    django_user_model.objects.create_user(
        email="login@example.com",
        password="StrongPass-12345",
        name="Преподаватель",
    )

    response = client.post(
        reverse("accounts:login"),
        {"username": "login@example.com", "password": "wrong-password"},
    )

    assert response.status_code == 200
    assert "_auth_user_id" not in client.session


def test_logout_requires_post_and_clears_session(client, django_user_model):
    user = django_user_model.objects.create_user(
        email="logout@example.com",
        password="StrongPass-12345",
        name="Преподаватель",
    )
    client.force_login(user)

    assert client.get(reverse("accounts:logout")).status_code == 405

    response = client.post(reverse("accounts:logout"))

    assert response.status_code == 302
    assert response.url == reverse("home")
    assert "_auth_user_id" not in client.session


def test_teacher_cannot_open_admin(client, django_user_model):
    user = django_user_model.objects.create_user(
        email="teacher@example.com",
        password="StrongPass-12345",
        name="Преподаватель",
    )
    client.force_login(user)

    response = client.get(reverse("admin:index"))

    assert response.status_code == 302
    assert reverse("admin:login") in response.url


def test_admin_role_opens_admin(client, django_user_model):
    user = django_user_model.objects.create_superuser(
        email="admin@example.com",
        password="StrongPass-12345",
        name="Администратор",
    )
    client.force_login(user)

    response = client.get(reverse("admin:index"))

    assert response.status_code == 200


def test_admin_can_log_in_with_email(client, django_user_model):
    django_user_model.objects.create_superuser(
        email="admin@example.com",
        password="StrongPass-12345",
        name="Администратор",
    )

    response = client.post(
        reverse("admin:login"),
        {"username": "ADMIN@Example.com", "password": "StrongPass-12345", "next": "/admin/"},
    )

    assert response.status_code == 302
    assert response.url == reverse("admin:index")


def test_temp_password_forces_permanent_password_creation(client):
    user, temp_password = create_user_with_temp_password(
        username="petrov",
        name="Пётр",
        role=Role.TEACHER,
    )
    assert re.fullmatch(r"\d{8}", temp_password)
    assert user.must_change_password is True

    login_response = client.post(
        reverse("accounts:login"),
        {"username": "petrov", "password": temp_password},
    )
    assert login_response.status_code == 302
    assert login_response.url == reverse("accounts:force-password-change")

    # Пока пароль не сменён, другие страницы и API закрыты.
    assert client.get(reverse("home")).url == reverse("accounts:force-password-change")
    assert client.get(reverse("dictionary:import")).url == reverse("accounts:force-password-change")
    assert client.get(reverse("api-dictionary")).status_code == 403

    # Нельзя оставить временный пароль или задать пароль только из цифр.
    same_resp = client.post(
        reverse("accounts:force-password-change"),
        {"new_password1": temp_password, "new_password2": temp_password},
    )
    assert same_resp.status_code == 200
    assert "отличаться от временного" in same_resp.content.decode()

    numeric_resp = client.post(
        reverse("accounts:force-password-change"),
        {"new_password1": "87654321", "new_password2": "87654321"},
    )
    assert numeric_resp.status_code == 200

    ok_resp = client.post(
        reverse("accounts:force-password-change"),
        {"new_password1": "MyNewPass-2026!", "new_password2": "MyNewPass-2026!"},
    )
    assert ok_resp.status_code == 302
    assert ok_resp.url == reverse("home")

    user.refresh_from_db()
    assert user.must_change_password is False
    assert user.check_password("MyNewPass-2026!")
    assert not user.check_password(temp_password)
    assert client.get(reverse("home")).status_code == 200

    # После сброса пароля процесс повторяется как при первом входе.
    reset_pin = reset_user_password(user)
    assert re.fullmatch(r"\d{8}", reset_pin)
    client.logout()

    old_login = client.post(
        reverse("accounts:login"),
        {"username": "petrov", "password": "MyNewPass-2026!"},
    )
    assert old_login.status_code == 200
    assert "_auth_user_id" not in client.session

    relogin = client.post(
        reverse("accounts:login"),
        {"username": "petrov", "password": reset_pin},
    )
    assert relogin.status_code == 302
    assert relogin.url == reverse("accounts:force-password-change")
