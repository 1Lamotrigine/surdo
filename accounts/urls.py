"""Маршруты аккаунтов (без публичной регистрации)."""

from django.contrib.auth.views import LogoutView
from django.urls import path

from accounts.views import AccountLoginView, force_password_change

app_name = "accounts"

urlpatterns = [
    path("login/", AccountLoginView.as_view(), name="login"),
    path("logout/", LogoutView.as_view(), name="logout"),
    path("password-change/", force_password_change, name="force-password-change"),
]
