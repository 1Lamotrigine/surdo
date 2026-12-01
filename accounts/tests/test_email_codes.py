from datetime import timedelta

import pytest
from django.urls import reverse
from django.utils import timezone

from accounts.models import EmailChallenge

pytestmark = pytest.mark.django_db
OLD_PASSWORD = "StrongPass-12345"
NEW_PASSWORD = "NewStrongPass-67890"


@pytest.fixture
def user(django_user_model):
    return django_user_model.objects.create_user("teacher@example.com", OLD_PASSWORD)


def sent_code(mailoutbox):
    return mailoutbox[-1].body.splitlines()[0].rsplit(" ", 1)[-1]


def test_admin_public_login_also_requires_code(client, django_user_model, mailoutbox):
    user = django_user_model.objects.create_superuser(
        "admin@example.com", OLD_PASSWORD, name="Admin"
    )
    response = client.post(
        reverse("accounts:login"), {"username": user.email, "password": OLD_PASSWORD}
    )
    assert response.url == reverse("accounts:admin-code")
    assert "_auth_user_id" not in client.session
    assert client.post(response.url, {"code": sent_code(mailoutbox)}).url == reverse("home")
    assert client.get(reverse("admin:index")).status_code == 200


def test_reset_requires_code_and_then_new_login(client, user, mailoutbox):
    request_url = reverse("accounts:password-reset")
    code_url = reverse("accounts:password-reset-code")
    confirm_url = reverse("accounts:password-reset-confirm")
    assert client.get(confirm_url).url == request_url
    assert client.post(request_url, {"email": user.email.upper()}).url == code_url
    code = sent_code(mailoutbox)
    assert client.post(code_url, {"code": code}).url == confirm_url
    assert client.get(confirm_url).status_code == 200
    assert client.post(code_url, {"code": code}).status_code == 200

    response = client.post(confirm_url, {"new_password1": NEW_PASSWORD, "new_password2": "Other"})
    assert response.status_code == 200
    user.refresh_from_db()
    assert user.check_password(OLD_PASSWORD)

    response = client.post(
        confirm_url, {"new_password1": NEW_PASSWORD, "new_password2": NEW_PASSWORD}
    )
    assert response.url == reverse("accounts:login")
    assert "_auth_user_id" not in client.session
    assert client.get(confirm_url).url == request_url
    user.refresh_from_db()
    assert user.check_password(NEW_PASSWORD)
    assert client.post(
        response.url, {"username": user.email, "password": NEW_PASSWORD}
    ).url == reverse("home")


def test_reset_unknown_address_has_same_response(client, user, mailoutbox):
    url = reverse("accounts:password-reset")
    known = client.post(url, {"email": user.email}, follow=True)
    unknown = client.post(url, {"email": "missing@example.com"}, follow=True)
    assert known.redirect_chain == unknown.redirect_chain
    assert known.context["description"] == unknown.context["description"]
    assert len(mailoutbox) == 1


@pytest.mark.parametrize("expire", [True, False])
def test_reset_rejects_expired_or_locked_code(client, user, mailoutbox, expire):
    url = reverse("accounts:password-reset")
    response = client.post(url, {"email": user.email})
    code_url = response.url
    code = sent_code(mailoutbox)
    assert client.post(url, {"email": user.email}).url == code_url
    assert len(mailoutbox) == 1
    if expire:
        EmailChallenge.objects.update(expires_at=timezone.now() - timedelta(seconds=1))
    else:
        wrong = "000000" if code != "000000" else "111111"
        for _ in range(5):
            assert client.post(code_url, {"code": wrong}).status_code == 200
    assert client.post(code_url, {"code": code}).status_code == 200


def test_mail_failure_fails_closed_for_admin(client, django_user_model, monkeypatch):
    def failing_mail(*args, **kwargs):
        raise OSError

    monkeypatch.setattr("accounts.email_codes.send_mail", failing_mail)
    user = django_user_model.objects.create_superuser(
        "admin@example.com", OLD_PASSWORD, name="Admin"
    )
    response = client.post(
        reverse("admin:login"), {"username": user.email, "password": OLD_PASSWORD}
    )
    assert response.status_code == 200
    assert "_auth_user_id" not in client.session
    assert client.get(reverse("admin:index")).status_code == 302


@pytest.mark.parametrize(
    ("debug", "request_headers", "skip_code"),
    [
        (True, {}, True),
        (True, {"REMOTE_ADDR": "192.0.2.1"}, False),
        (True, {"HTTP_X_FORWARDED_FOR": "192.0.2.1"}, False),
        (False, {}, False),
    ],
)
def test_local_admin_exception(
    client, django_user_model, mailoutbox, settings, debug, request_headers, skip_code
):
    settings.DEBUG = debug
    settings.LOCAL_ADMIN_WITHOUT_2FA = "admin@admin.admin"
    user = django_user_model.objects.create_superuser(
        settings.LOCAL_ADMIN_WITHOUT_2FA, OLD_PASSWORD, name="admin"
    )
    response = client.post(
        reverse("admin:login"),
        {"username": user.email, "password": OLD_PASSWORD},
        HTTP_HOST="localhost",
        **request_headers,
    )
    if skip_code:
        assert response.url == reverse("admin:index")
        assert not mailoutbox
        assert client.get(response.url, HTTP_HOST="localhost").status_code == 200
        assert (
            client.get(response.url, HTTP_HOST="localhost", REMOTE_ADDR="192.0.2.1").status_code
            == 302
        )
    else:
        assert response.url == reverse("accounts:admin-code")
        assert len(mailoutbox) == 1
        assert "_auth_user_id" not in client.session
