"""Django Admin с обязательным подтверждением входа по email."""

from django.contrib.admin import AdminSite
from django.contrib.auth.decorators import login_not_required
from django.shortcuts import redirect
from django.urls import reverse
from django.utils.decorators import method_decorator
from django.views.decorators.cache import never_cache

from accounts.email_codes import account_state, local_admin_without_code
from accounts.forms import AdminEmailAuthenticationForm
from accounts.views import ADMIN_VERIFIED, EmailCodeLoginView


class EmailCodeAdminSite(AdminSite):
    def has_permission(self, request):
        return super().has_permission(request) and (
            request.session.get(ADMIN_VERIFIED) == account_state(request.user)
            or local_admin_without_code(request, request.user)
        )

    @method_decorator(never_cache)
    @login_not_required
    def login(self, request, extra_context=None):
        if request.method == "GET" and self.has_permission(request):
            return redirect(reverse("admin:index", current_app=self.name))
        return EmailCodeLoginView.as_view(
            authentication_form=AdminEmailAuthenticationForm,
            template_name="accounts/login.html",
            next_page=reverse("admin:index", current_app=self.name),
            extra_context={"admin_login": True, **(extra_context or {})},
        )(request)
