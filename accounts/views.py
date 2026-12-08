"""HTTP-представления аккаунтов: вход и смена временного пароля."""

from __future__ import annotations

from django.contrib import messages
from django.contrib.auth import update_session_auth_hash
from django.contrib.auth.decorators import login_required
from django.contrib.auth.views import LoginView
from django.http import HttpRequest
from django.shortcuts import redirect, render
from django.urls import reverse
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_http_methods

from accounts.forms import ForcePasswordChangeForm, LoginForm


class AccountLoginView(LoginView):
    """Вход по логину/email и паролю с перенаправлением на смену временного пароля."""

    template_name = "accounts/login.html"
    authentication_form = LoginForm
    redirect_authenticated_user = True

    def get_success_url(self) -> str:
        user = self.request.user
        if user.is_authenticated and getattr(user, "must_change_password", False):
            return reverse("accounts:force-password-change")
        return super().get_success_url()


@never_cache
@login_required
@require_http_methods(["GET", "POST"])
def force_password_change(request: HttpRequest):
    """Создание постоянного пароля после входа по временному 8-значному паролю."""
    user = request.user
    form = ForcePasswordChangeForm(user, request.POST or None)
    if request.method == "POST" and form.is_valid():
        form.save()
        if user.must_change_password:
            user.must_change_password = False
            user.save(update_fields=("must_change_password",))
        update_session_auth_hash(request, user)
        messages.success(request, "Постоянный пароль установлен. Добро пожаловать!")
        return redirect("home")

    return render(
        request,
        "accounts/force_password_change.html",
        {
            "form": form,
            "is_forced": bool(user.must_change_password),
        },
    )
