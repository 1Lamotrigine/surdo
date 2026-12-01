"""Вход, регистрация и восстановление доступа."""

from django.contrib import messages
from django.contrib.auth import login, logout
from django.contrib.auth.forms import SetPasswordForm
from django.contrib.auth.views import LoginView
from django.http import HttpRequest
from django.shortcuts import redirect, render
from django.views.decorators.cache import never_cache
from django.views.decorators.debug import sensitive_post_parameters
from django.views.decorators.http import require_http_methods

from accounts import email_codes
from accounts.email_codes import Purpose
from accounts.forms import EmailCodeForm, RegistrationForm, ResetEmailForm

ADMIN_PENDING = "admin_email_pending"
ADMIN_VERIFIED = "admin_email_verified"
RESET_PENDING = "password_reset_pending"
INVALID_CODE = "Код неверный, истёк или исчерпан лимит попыток. Проверьте код или запросите новый."


def register(request: HttpRequest):
    if request.user.is_authenticated:
        return redirect("home")

    form = RegistrationForm(request.POST or None)
    if request.method == "POST" and form.is_valid():
        user = form.save()
        login(request, user)
        messages.success(request, "Аккаунт создан. Добро пожаловать!")
        return redirect("home")

    return render(request, "accounts/register.html", {"form": form})


class EmailCodeLoginView(LoginView):
    def form_valid(self, form):
        user = form.get_user()
        if not email_codes.requires_email_code(user) or email_codes.local_admin_without_code(
            self.request, user
        ):
            self.request.session.pop(ADMIN_PENDING, None)
            return super().form_valid(form)

        nonce = email_codes.issue_code(user, Purpose.ADMIN_LOGIN)
        if nonce is None:
            form.add_error(None, "Не удалось отправить код. Повторите попытку позже.")
            return self.form_invalid(form)

        self.request.session.cycle_key()
        self.request.session[ADMIN_PENDING] = {
            "user": user.pk,
            "nonce": nonce,
            "backend": user.backend,
            "next": self.get_success_url(),
        }
        return redirect("accounts:admin-code")


def step(request, form, title, button, **context):
    return render(
        request,
        "accounts/verification.html",
        {"form": form, "title": title, "button": button, **context},
    )


@never_cache
@sensitive_post_parameters()
@require_http_methods(["GET", "POST"])
def admin_code(request):
    pending = request.session.get(ADMIN_PENDING)
    if pending is None:
        return redirect("admin:login")
    form = EmailCodeForm(request.POST if request.method == "POST" else None)
    if form.is_valid():
        user = email_codes.verify_code(
            pending["user"], Purpose.ADMIN_LOGIN, pending["nonce"], form.cleaned_data["code"]
        )
        if user:
            request.session.pop(ADMIN_PENDING, None)
            login(request, user, backend=pending["backend"])
            request.session.cycle_key()
            request.session[ADMIN_VERIFIED] = email_codes.account_state(user)
            return redirect(pending["next"])
        form.add_error("code", INVALID_CODE)
    return step(
        request,
        form,
        "Подтверждение входа",
        "Войти",
        description="Введите одноразовый код из письма. Код действует 10 минут.",
        restart_url="admin:login",
        restart_label="Начать вход заново",
    )


@never_cache
@require_http_methods(["GET", "POST"])
def password_reset(request):
    form = ResetEmailForm(request.POST if request.method == "POST" else None)
    if form.is_valid():
        email = form.cleaned_data["email"]
        user = email_codes.reset_user(email)
        nonce = email_codes.issue_code(user, Purpose.PASSWORD_RESET) if user else None
        pending = request.session.get(RESET_PENDING, {})
        if nonce or pending.get("email") != email.lower():
            request.session[RESET_PENDING] = {
                "email": email.lower(),
                "user": user.pk if user else None,
                "nonce": nonce,
            }
        return redirect("accounts:password-reset-code")
    return step(request, form, "Сброс пароля", "Отправить код")


@never_cache
@sensitive_post_parameters()
@require_http_methods(["GET", "POST"])
def password_reset_code(request):
    pending = request.session.get(RESET_PENDING)
    if pending is None:
        return redirect("accounts:password-reset")
    form = EmailCodeForm(request.POST if request.method == "POST" else None)
    if form.is_valid():
        user = email_codes.verify_code(
            pending["user"], Purpose.PASSWORD_RESET, pending["nonce"], form.cleaned_data["code"]
        )
        if user:
            request.session.cycle_key()
            request.session[RESET_PENDING] = {**pending, "verified": True}
            return redirect("accounts:password-reset-confirm")
        form.add_error("code", INVALID_CODE)
    return step(
        request,
        form,
        "Код для сброса пароля",
        "Подтвердить",
        description="Если для этого адреса доступен сброс, мы отправим письмо с кодом.",
        restart_url="accounts:password-reset",
        restart_label="Запросить новый код",
    )


@never_cache
@sensitive_post_parameters()
@require_http_methods(["GET", "POST"])
def password_reset_confirm(request):
    pending = request.session.get(RESET_PENDING, {})
    if not pending.get("verified"):
        return redirect("accounts:password-reset")
    data = request.POST if request.method == "POST" else None
    form = email_codes.save_reset_password(pending["user"], pending["nonce"], SetPasswordForm, data)
    if form is None:
        request.session.pop(RESET_PENDING, None)
        return redirect("accounts:password-reset")
    if form.is_valid():
        request.session.pop(RESET_PENDING, None)
        # При сбросе из открытой сессии форма входа тоже должна быть доступна.
        logout(request)
        messages.success(request, "Пароль обновлён. Войдите с новым паролем.")
        return redirect("accounts:login")
    return step(request, form, "Новый пароль", "Сохранить пароль")
