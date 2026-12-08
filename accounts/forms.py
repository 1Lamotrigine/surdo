"""Формы входа, смены временного пароля и создания пользователя админом."""

from django import forms
from django.contrib.auth.forms import AuthenticationForm, SetPasswordForm

from accounts.models import Role, User
from accounts.services import AccountValidationError, normalize_username


class LoginForm(AuthenticationForm):
    username = forms.CharField(
        label="Логин или email",
        max_length=150,
        widget=forms.TextInput(
            attrs={
                "autofocus": True,
                "autocomplete": "username",
                "placeholder": "ivanov",
            }
        ),
    )
    password = forms.CharField(
        label="Пароль",
        strip=False,
        widget=forms.PasswordInput(attrs={"autocomplete": "current-password"}),
    )


class ForcePasswordChangeForm(SetPasswordForm):
    """Установка постоянного пароля после входа по временному 8-значному."""

    new_password1 = forms.CharField(
        label="Новый постоянный пароль",
        strip=False,
        widget=forms.PasswordInput(
            attrs={"autofocus": True, "autocomplete": "new-password"}
        ),
        help_text="Минимум 8 символов, не только цифры и не слишком простой пароль.",
    )
    new_password2 = forms.CharField(
        label="Повторите новый пароль",
        strip=False,
        widget=forms.PasswordInput(attrs={"autocomplete": "new-password"}),
    )

    def clean_new_password1(self) -> str:
        password = self.cleaned_data.get("new_password1", "")
        if password and self.user.check_password(password):
            raise forms.ValidationError("Новый пароль должен отличаться от временного.")
        return password


class AdminCreateUserForm(forms.Form):
    """Форма создания пользователя администратором прямо на сайте."""

    username = forms.CharField(
        label="Логин (username)",
        max_length=150,
        widget=forms.TextInput(
            attrs={
                "placeholder": "ivanov",
                "autocomplete": "off",
            }
        ),
    )
    name = forms.CharField(
        label="Имя (необязательно)",
        max_length=150,
        required=False,
        widget=forms.TextInput(
            attrs={
                "placeholder": "Иван Петров",
                "autocomplete": "off",
            }
        ),
    )
    role = forms.ChoiceField(
        label="Роль",
        choices=Role.choices,
        initial=Role.TEACHER,
    )

    def clean_username(self) -> str:
        raw = self.cleaned_data.get("username", "")
        try:
            username = normalize_username(raw)
        except AccountValidationError as exc:
            raise forms.ValidationError(str(exc)) from exc
        if User.objects.filter(username__iexact=username).exists() or User.objects.filter(
            email__iexact=username
        ).exists():
            raise forms.ValidationError(f"Пользователь с логином «{username}» уже существует.")
        return username
