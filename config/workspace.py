"""Страницы и JSON API административного SQL Workspace."""

import json
from functools import wraps

import psycopg
from django.contrib.auth.decorators import login_required
from django.core.exceptions import PermissionDenied
from django.http import JsonResponse
from django.shortcuts import render
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_GET, require_POST

from services.sql_workspace import WorkspaceError, execute_sql


def workspace_admin(view):
    @never_cache
    @login_required
    @wraps(view)
    def wrapped(request, *args, **kwargs):
        if not (request.user.is_active and request.user.is_admin):
            raise PermissionDenied
        return view(request, *args, **kwargs)

    return wrapped


@workspace_admin
@require_GET
def sql_workspace(request):
    return render(request, "workspace/index.html")


@workspace_admin
@require_POST
def query(request):
    try:
        payload = json.loads(request.body)
        if not isinstance(payload, dict) or not isinstance(payload.get("params", []), list):
            raise WorkspaceError("Некорректный формат запроса.")
        return JsonResponse(
            execute_sql(payload.get("sql"), payload.get("mode"), payload.get("params"))
        )
    except (WorkspaceError, ValueError, TypeError) as exc:
        return JsonResponse({"error": str(exc)}, status=400)
    except psycopg.Error as exc:
        return JsonResponse(
            {
                "error": str(exc),
                "code": exc.sqlstate,
                "detail": exc.diag.message_detail,
                "hint": exc.diag.message_hint,
            },
            status=400,
        )
