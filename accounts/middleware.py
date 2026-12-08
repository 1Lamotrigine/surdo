"""Middleware: не пускать пользователя с временным паролем дальше страницы его смены."""

from __future__ import annotations

from django.conf import settings
from django.http import HttpRequest, JsonResponse
from django.shortcuts import redirect
from django.urls import reverse

_EXEMPT_PREFIXES = (
    "/health/",
    "/manifest.webmanifest",
    "/sw.js",
)


class ForcePasswordChangeMiddleware:
    """Принудительный редирект на установку постоянного пароля."""

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request: HttpRequest):
        user = getattr(request, "user", None)
        if user is not None and user.is_authenticated and getattr(user, "must_change_password", False):
            path = request.path
            change_url = reverse("accounts:force-password-change")
            logout_url = reverse("accounts:logout")
            static_url = settings.STATIC_URL or "/static/"
            allowed = (
                path == change_url
                or path == logout_url
                or path.startswith(static_url)
                or path.startswith(_EXEMPT_PREFIXES)
            )
            if not allowed:
                if path.startswith("/api/") or request.headers.get("Accept") == "application/json":
                    return JsonResponse(
                        {"detail": "Сначала установите постоянный пароль."},
                        status=403,
                    )
                return redirect(change_url)

        return self.get_response(request)
