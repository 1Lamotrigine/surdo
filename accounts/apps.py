from django.apps import AppConfig
from django.contrib.admin import apps as admin_apps


class AccountsConfig(AppConfig):
    default_auto_field = 'django.db.models.BigAutoField'
    name = 'accounts'


class EmailCodeAdminConfig(admin_apps.AdminConfig):
    default = False
    default_site = "accounts.admin_site.EmailCodeAdminSite"
