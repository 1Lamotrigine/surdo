"""Сервисы управления пользователями: временный 8-значный пароль и сброс."""

from __future__ import annotations

import re
import secrets

from django.db.models import Q

from accounts.models import Role, User

TEMP_PASSWORD_LENGTH = 8
_USERNAME_RE = re.compile(r"^[A-Za-z0-9._@+-]{2,150}$")


class AccountValidationError(ValueError):
    """Ошибка проверки данных аккаунта."""


def generate_temp_password() -> str:
    """Сгенерировать криптостойкий временный пароль ровно из 8 цифр."""
    return "".join(secrets.choice("0123456789") for _ in range(TEMP_PASSWORD_LENGTH))


def normalize_username(raw: str) -> str:
    username = (raw or "").strip().lower()
    if not username:
        raise AccountValidationError("Укажите логин (username).")
    if not _USERNAME_RE.match(username):
        raise AccountValidationError(
            "Логин должен содержать от 2 до 150 символов: латинские буквы, цифры и знаки . _ - @ +"
        )
    return username


def create_user_with_temp_password(
    *,
    username: str,
    name: str = "",
    role: str = Role.TEACHER,
) -> tuple[User, str]:
    """Создать пользователя с временным 8-значным паролем и обязательной сменой."""
    clean_username = normalize_username(username)
    if role not in Role.values:
        raise AccountValidationError("Неизвестная роль пользователя.")
    if User.objects.filter(
        Q(username__iexact=clean_username) | Q(email__iexact=clean_username)
    ).exists():
        raise AccountValidationError(f"Пользователь с логином «{clean_username}» уже существует.")

    temp_password = generate_temp_password()
    user = User.objects.create_user(
        username=clean_username,
        password=temp_password,
        name=(name or "").strip(),
        role=role,
        is_staff=role == Role.ADMIN,
        must_change_password=True,
    )
    return user, temp_password


def reset_user_password(user: User) -> str:
    """Сбросить пароль пользователя на новый временный пароль из 8 цифр."""
    temp_password = generate_temp_password()
    user.set_password(temp_password)
    user.must_change_password = True
    user.save(update_fields=("password", "must_change_password"))
    return temp_password
