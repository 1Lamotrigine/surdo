"""Пользователь проекта и роли."""

from django.contrib.auth.models import AbstractUser, BaseUserManager
from django.db import models


class Role(models.TextChoices):
    TEACHER = "teacher", "Преподаватель"
    EDITOR = "editor", "Редактор словаря"
    EXPERT = "expert", "Эксперт-носитель"
    ADMIN = "admin", "Администратор"


class UserManager(BaseUserManager):
    """Менеджер пользователей: логин (username) с поддержкой входа по email."""

    use_in_migrations = True

    def _create_user(
        self,
        username: str | None,
        password: str | None,
        *,
        email: str | None = None,
        **extra_fields,
    ):
        clean_email: str | None = None
        if email:
            clean_email = self.normalize_email(email).strip().lower()

        clean_username = (username or "").strip().lower()
        if not clean_username and clean_email:
            clean_username = clean_email
        if not clean_username:
            raise ValueError("Логин или email обязателен")

        if clean_email is None and "@" in clean_username:
            clean_email = self.normalize_email(clean_username).strip().lower()

        user = self.model(username=clean_username, email=clean_email, **extra_fields)
        user.set_password(password)
        user.save(using=self._db)
        return user

    def create_user(
        self,
        username: str | None = None,
        password: str | None = None,
        **extra_fields,
    ):
        email = extra_fields.pop("email", None)
        extra_fields.setdefault("role", Role.TEACHER)
        extra_fields.setdefault("is_staff", False)
        extra_fields.setdefault("is_superuser", False)
        return self._create_user(username, password, email=email, **extra_fields)

    def create_superuser(
        self,
        username: str | None = None,
        password: str | None = None,
        **extra_fields,
    ):
        email = extra_fields.pop("email", None)
        extra_fields.setdefault("role", Role.ADMIN)
        extra_fields.setdefault("is_staff", True)
        extra_fields.setdefault("is_superuser", True)

        if extra_fields.get("is_staff") is not True:
            raise ValueError("Суперпользователь должен иметь is_staff=True")
        if extra_fields.get("is_superuser") is not True:
            raise ValueError("Суперпользователь должен иметь is_superuser=True")
        if extra_fields.get("role") != Role.ADMIN:
            raise ValueError("Суперпользователь должен иметь роль admin")

        return self._create_user(username, password, email=email, **extra_fields)

    def get_by_natural_key(self, username: str):
        # Вход по логину (username) или email без учёта регистра.
        value = (username or "").strip()
        try:
            return self.get(username__iexact=value)
        except self.model.DoesNotExist:
            if value:
                return self.get(email__iexact=value)
            raise


class User(AbstractUser):
    """Пользователь сервиса: вход по логину (или email), роль, временный пароль."""

    username = models.CharField("логин", max_length=150, unique=True)
    email = models.EmailField("email", unique=True, null=True, blank=True)
    name = models.CharField("имя", max_length=150, blank=True, default="")
    role = models.CharField(
        "роль",
        max_length=20,
        choices=Role.choices,
        default=Role.TEACHER,
    )
    must_change_password = models.BooleanField("нужна смена пароля", default=False)
    created_at = models.DateTimeField("создан", auto_now_add=True)

    USERNAME_FIELD = "username"
    REQUIRED_FIELDS: list[str] = []

    objects = UserManager()

    class Meta:
        verbose_name = "пользователь"
        verbose_name_plural = "пользователи"
        ordering = ["username"]

    def __str__(self) -> str:
        return self.username or self.email or ""

    @property
    def display_name(self) -> str:
        return self.name or self.username or self.email or ""

    @property
    def is_admin(self) -> bool:
        return self.role == Role.ADMIN or self.is_superuser

    @property
    def is_teacher(self) -> bool:
        return self.role == Role.TEACHER

    @property
    def is_editor(self) -> bool:
        return self.role == Role.EDITOR

    @property
    def is_expert(self) -> bool:
        return self.role == Role.EXPERT

    def has_role(self, *roles: str) -> bool:
        return self.role in roles
