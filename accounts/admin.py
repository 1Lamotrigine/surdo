"""Админка пользователей и ролей."""

from django.contrib import admin
from django.contrib.auth.admin import UserAdmin as DjangoUserAdmin

from accounts.models import User


@admin.register(User)
class UserAdmin(DjangoUserAdmin):
    ordering = ("username",)
    list_display = ("username", "email", "name", "role", "must_change_password", "is_staff", "is_active")
    list_filter = ("role", "must_change_password", "is_staff", "is_active", "is_superuser")
    search_fields = ("username", "email", "name")
    readonly_fields = ("created_at", "last_login", "date_joined")

    fieldsets = (
        (None, {"fields": ("username", "email", "password", "must_change_password")}),
        ("Профиль", {"fields": ("name", "role", "created_at")}),
        (
            "Права",
            {"fields": ("is_active", "is_staff", "is_superuser", "groups", "user_permissions")},
        ),
        ("Даты", {"fields": ("last_login", "date_joined")}),
    )
    add_fieldsets = (
        (
            None,
            {
                "classes": ("wide",),
                "fields": ("username", "email", "name", "role", "password1", "password2"),
            },
        ),
    )
