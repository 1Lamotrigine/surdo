"""Одноразовые коды и разрешения на смену пароля."""

import logging
import secrets
from datetime import timedelta
from smtplib import SMTPException
from urllib.parse import urlsplit
from uuid import uuid4

from django.conf import settings
from django.core.mail import send_mail
from django.db import transaction
from django.utils import timezone
from django.utils.crypto import constant_time_compare, salted_hmac

from accounts.models import EmailChallenge, User

logger = logging.getLogger(__name__)
Purpose = EmailChallenge.Purpose
CODE_LIFETIME = timedelta(minutes=10)
SEND_COOLDOWN = timedelta(minutes=1)
SEND_WINDOW = timedelta(minutes=15)
MAX_SENDS = 3
MAX_ATTEMPTS = 5


def requires_email_code(user):
    return user.is_staff or user.is_admin


def local_admin_without_code(request, user):
    return (
        settings.DEBUG
        and user.is_superuser
        and user.email.lower() == settings.LOCAL_ADMIN_WITHOUT_2FA
        and request.META.get("REMOTE_ADDR") in {"127.0.0.1", "::1"}
        and urlsplit(f"//{request.get_host()}").hostname in {"localhost", "127.0.0.1", "::1"}
        and not any(
            header in request.META
            for header in ("HTTP_FORWARDED", "HTTP_X_FORWARDED_FOR", "HTTP_X_FORWARDED_HOST")
        )
    )


def account_state(user):
    return salted_hmac(
        "accounts.email.account", f"{user.pk}:{user.email}:{user.password}", algorithm="sha256"
    ).hexdigest()


def code_digest(purpose, nonce, code):
    return salted_hmac(
        "accounts.email.code", f"{purpose}:{nonce}:{code}", algorithm="sha256"
    ).hexdigest()


def reset_user(email):
    users = list(User.objects.filter(email__iexact=email, is_active=True)[:2])
    if len(users) == 1 and users[0].has_usable_password():
        return users[0]
    return None


def issue_code(user, purpose):
    with transaction.atomic():
        current = User.objects.select_for_update().filter(pk=user.pk, is_active=True).first()
        if current is None:
            return None
        state = account_state(current)
        if state != account_state(user):
            return None

        now = timezone.now()
        challenge = EmailChallenge.objects.filter(user=current, purpose=purpose).first()
        if challenge:
            if now - challenge.sent_at < SEND_COOLDOWN:
                return None
            if now - challenge.window_started_at >= SEND_WINDOW:
                challenge.window_started_at = now
                challenge.sends = 0
            if challenge.sends >= MAX_SENDS:
                return None
            if (
                challenge.verified
                and challenge.expires_at > now
                and challenge.account_state == state
            ):
                return None
        else:
            challenge = EmailChallenge(user=current, purpose=purpose, window_started_at=now)

        code = f"{secrets.randbelow(1_000_000):06d}"
        challenge.nonce = uuid4()
        challenge.digest = code_digest(purpose, challenge.nonce, code)
        challenge.account_state = state
        challenge.expires_at = now + CODE_LIFETIME
        challenge.sent_at = now
        challenge.sends += 1
        challenge.attempts = 0
        challenge.verified = False
        challenge.save()

    subject = (
        "Код подтверждения входа" if purpose == Purpose.ADMIN_LOGIN else "Код для сброса пароля"
    )
    try:
        sent = send_mail(
            subject,
            f"{subject}: {code}\n\nКод действует 10 минут. Никому его не сообщайте.",
            None,
            [current.email],
        )
    except (OSError, SMTPException):
        logger.warning("Не удалось отправить письмо с кодом для %s", purpose)
        return None
    return str(challenge.nonce) if sent else None


def active_challenge(user, purpose, nonce):
    """Вызывается под блокировкой строки пользователя при изменении кода."""
    if not user.is_active or not nonce:
        return None
    return EmailChallenge.objects.filter(
        user=user,
        purpose=purpose,
        nonce=nonce,
        account_state=account_state(user),
        expires_at__gt=timezone.now(),
    ).first()


@transaction.atomic
def verify_code(user_id, purpose, nonce, code):
    user = User.objects.select_for_update().filter(pk=user_id).first()
    if user is None:
        return None
    if purpose == Purpose.ADMIN_LOGIN and not requires_email_code(user):
        return None
    challenge = active_challenge(user, purpose, nonce)
    if not challenge or not challenge.digest or challenge.attempts >= MAX_ATTEMPTS:
        return None

    challenge.attempts += 1
    matched = constant_time_compare(challenge.digest, code_digest(purpose, nonce, code))
    if matched:
        challenge.digest = ""
        if purpose == Purpose.PASSWORD_RESET:
            challenge.verified = True
            challenge.expires_at = timezone.now() + CODE_LIFETIME
    challenge.save(update_fields=("attempts", "digest", "verified", "expires_at"))
    return user if matched else None


@transaction.atomic
def save_reset_password(user_id, nonce, form_class, data):
    user = User.objects.select_for_update().filter(pk=user_id).first()
    challenge = active_challenge(user, Purpose.PASSWORD_RESET, nonce) if user else None
    if not challenge or not challenge.verified:
        return None

    form = form_class(user, data)
    if form.is_valid():
        form.save()
        challenge.verified = False
        challenge.save(update_fields=("verified",))
    return form
