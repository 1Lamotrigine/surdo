"""Встроенная панель администратора: обзор, словарь, модерация, пользователи и комнаты."""

from __future__ import annotations

from functools import wraps

from django.conf import settings
from django.contrib import messages
from django.contrib.auth.decorators import login_required
from django.core.exceptions import PermissionDenied
from django.core.paginator import Paginator
from django.db.models import Count, Q
from django.http import HttpRequest
from django.shortcuts import get_object_or_404, redirect, render
from django.utils.http import url_has_allowed_host_and_scheme
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_http_methods, require_POST

from accounts.forms import AdminCreateUserForm
from accounts.models import Role, User
from accounts.services import (
    AccountValidationError,
    create_user_with_temp_password,
    reset_user_password,
)
from dictionary.duplicates import find_duplicate_signs, find_duplicates_for_signs
from dictionary.models import Language, Sign, SignStatus, UnknownWord, UnknownWordStatus
from dictionary.services import (
    SignPermissionError,
    SignValidationError,
    delete_sign,
    list_unknown_words,
    reject_sign,
    update_sign_metadata,
    verify_sign,
)
from rooms.management import close_room
from rooms.models import Room

TEMP_CREDENTIALS_SESSION_KEY = "panel_temp_credentials"


def admin_required(view_func):
    """Пускать во встроенную админку только активного администратора."""

    @login_required
    @never_cache
    @wraps(view_func)
    def wrapped(request: HttpRequest, *args, **kwargs):
        if not (request.user.is_active and request.user.is_admin):
            raise PermissionDenied("Доступ открыт только администратору.")
        return view_func(request, *args, **kwargs)

    return wrapped


def _panel_nav_counts() -> dict[str, int]:
    return {
        "review_count": Sign.objects.filter(status=SignStatus.REVIEW).count(),
        "sign_count": Sign.objects.count(),
        "user_count": User.objects.count(),
        "open_rooms_count": Room.objects.filter(status=Room.Status.OPEN).count(),
        "unknown_count": UnknownWord.objects.exclude(status=UnknownWordStatus.RECORDED).count(),
    }


def _safe_next_url(request: HttpRequest, fallback: str) -> str:
    candidate = request.POST.get("next") or request.GET.get("next") or ""
    if candidate and url_has_allowed_host_and_scheme(
        candidate,
        allowed_hosts={request.get_host()},
        require_https=request.is_secure(),
    ):
        return candidate
    return fallback


@admin_required
def dashboard(request: HttpRequest):
    """Обзорная страница встроенной админки."""
    nav = _panel_nav_counts()
    verified_signs = Sign.objects.filter(status=SignStatus.VERIFIED).count()
    pending_password_users = User.objects.filter(must_change_password=True, is_active=True).count()
    total_rooms = Room.objects.count()

    recent_reviews = list(
        Sign.objects.filter(status=SignStatus.REVIEW)
        .select_related("recorded_by")
        .order_by("-created_at")[:6]
    )
    dup_map = find_duplicates_for_signs(recent_reviews, limit=2)
    review_rows = [
        {"sign": sign, "duplicates": dup_map.get(sign.pk, [])} for sign in recent_reviews
    ]
    recent_users = list(User.objects.order_by("-created_at")[:6])

    return render(
        request,
        "panel/dashboard.html",
        {
            "panel_tab": "dashboard",
            "nav": nav,
            "stats": {
                "total_signs": nav["sign_count"],
                "verified_signs": verified_signs,
                "review_signs": nav["review_count"],
                "total_users": nav["user_count"],
                "pending_password_users": pending_password_users,
                "open_rooms": nav["open_rooms_count"],
                "total_rooms": total_rooms,
                "unknown_words": nav["unknown_count"],
            },
            "review_rows": review_rows,
            "recent_users": recent_users,
        },
    )


@admin_required
def dictionary_list(request: HttpRequest):
    """Управление словарём жестов: поиск, фильтры, пагинация и удаление."""
    q = (request.GET.get("q") or "").strip()
    status = request.GET.get("status") or ""
    lang = request.GET.get("lang") or ""

    if status not in SignStatus.values:
        status = ""
    if lang not in Language.values:
        lang = ""

    queryset = (
        Sign.objects.select_related("recorded_by", "verified_by")
        .prefetch_related("clips")
        .order_by("gloss", "lang")
    )
    if q:
        queryset = queryset.filter(Q(gloss__icontains=q) | Q(description__icontains=q))
    if status:
        queryset = queryset.filter(status=status)
    if lang:
        queryset = queryset.filter(lang=lang)

    paginator = Paginator(queryset, 30)
    page_obj = paginator.get_page(request.GET.get("page"))

    status_counts = {
        row["status"]: row["total"]
        for row in Sign.objects.values("status").annotate(total=Count("id"))
    }
    status_tabs = [
        {"value": "", "label": "Все", "count": sum(status_counts.values())},
        {
            "value": SignStatus.VERIFIED,
            "label": "Проверены",
            "count": status_counts.get(SignStatus.VERIFIED, 0),
        },
        {
            "value": SignStatus.REVIEW,
            "label": "На проверке",
            "count": status_counts.get(SignStatus.REVIEW, 0),
        },
        {
            "value": SignStatus.DRAFT,
            "label": "Черновики",
            "count": status_counts.get(SignStatus.DRAFT, 0),
        },
        {
            "value": SignStatus.REJECTED,
            "label": "Отклонены",
            "count": status_counts.get(SignStatus.REJECTED, 0),
        },
    ]

    return render(
        request,
        "panel/dictionary.html",
        {
            "panel_tab": "dictionary",
            "nav": _panel_nav_counts(),
            "page_obj": page_obj,
            "q": q,
            "status": status,
            "lang": lang,
            "languages": Language.choices,
            "status_tabs": status_tabs,
        },
    )


@admin_required
@require_http_methods(["GET", "POST"])
def sign_detail(request: HttpRequest, sign_id: int):
    """Карточка жеста в админке: 3D-просмотр, дубликаты, редактирование, решение и удаление."""
    sign = get_object_or_404(
        Sign.objects.select_related("recorded_by", "verified_by").prefetch_related("clips"),
        pk=sign_id,
    )

    if request.method == "POST":
        action = request.POST.get("action")
        if action == "update":
            try:
                update_sign_metadata(
                    sign,
                    actor=request.user,
                    gloss=request.POST.get("gloss", ""),
                    lang=request.POST.get("lang", sign.lang),
                    description=request.POST.get("description", ""),
                )
            except (SignValidationError, SignPermissionError) as exc:
                messages.error(request, str(exc))
            else:
                messages.success(request, f"Жест «{sign.gloss}» обновлён.")
            return redirect("panel:sign-detail", sign_id=sign.pk)

        if action in {"approve", "reject"}:
            comment = request.POST.get("comment", "")
            handler = verify_sign if action == "approve" else reject_sign
            verb = "утверждён" if action == "approve" else "отклонён"
            try:
                handler(sign, actor=request.user, comment=comment)
            except (SignValidationError, SignPermissionError) as exc:
                messages.error(request, str(exc))
            else:
                messages.success(request, f"Жест «{sign.gloss}» {verb}.")
            return redirect(_safe_next_url(request, request.path))

        messages.error(request, "Неизвестное действие.")
        return redirect("panel:sign-detail", sign_id=sign.pk)

    duplicates = find_duplicate_signs(sign.gloss, lang=sign.lang, exclude_sign_id=sign.pk, limit=6)
    return render(
        request,
        "panel/sign_detail.html",
        {
            "panel_tab": "reviews" if sign.status == SignStatus.REVIEW else "dictionary",
            "nav": _panel_nav_counts(),
            "sign": sign,
            "best_clip": sign.best_clip,
            "duplicates": duplicates,
            "languages": Language.choices,
            "avatar_model_url": settings.AVATAR_MODEL_URL,
        },
    )


@admin_required
@require_POST
def sign_delete(request: HttpRequest, sign_id: int):
    """Удалить жест из словаря вместе с его клипами."""
    sign = get_object_or_404(Sign, pk=sign_id)
    try:
        gloss = delete_sign(sign, actor=request.user)
    except SignPermissionError as exc:
        messages.error(request, str(exc))
    else:
        messages.success(request, f"Жест «{gloss}» удалён из словаря.")
    return redirect(_safe_next_url(request, "panel:dictionary"))


@admin_required
def reviews_list(request: HttpRequest):
    """Очередь предложенных жестов на проверку с автоматическим поиском дубликатов."""
    signs = list(
        Sign.objects.filter(status=SignStatus.REVIEW)
        .select_related("recorded_by")
        .prefetch_related("clips")
        .order_by("created_at")
    )
    duplicates_map = find_duplicates_for_signs(signs, limit=3)
    rows = [{"sign": sign, "duplicates": duplicates_map.get(sign.pk, [])} for sign in signs]
    return render(
        request,
        "panel/reviews.html",
        {
            "panel_tab": "reviews",
            "nav": _panel_nav_counts(),
            "rows": rows,
        },
    )


@admin_required
@require_http_methods(["GET", "POST"])
def users_list(request: HttpRequest):
    """Управление пользователями: добавление с 8-значным временным паролем и сброс."""
    create_form = AdminCreateUserForm(request.POST or None)
    if request.method == "POST":
        if create_form.is_valid():
            try:
                user, temp_password = create_user_with_temp_password(
                    username=create_form.cleaned_data["username"],
                    name=create_form.cleaned_data["name"],
                    role=create_form.cleaned_data["role"],
                )
            except AccountValidationError as exc:
                create_form.add_error("username", str(exc))
            else:
                request.session[TEMP_CREDENTIALS_SESSION_KEY] = {
                    "action": "created",
                    "username": user.username,
                    "name": user.display_name,
                    "role": user.get_role_display(),
                    "temp_password": temp_password,
                }
                messages.success(
                    request,
                    f"Пользователь «{user.username}» создан. Передайте ему временный пароль.",
                )
                return redirect("panel:users")

    q = (request.GET.get("q") or "").strip()
    role_filter = request.GET.get("role") or ""
    if role_filter not in Role.values:
        role_filter = ""

    users_qs = User.objects.order_by("username")
    if q:
        users_qs = users_qs.filter(
            Q(username__icontains=q) | Q(name__icontains=q) | Q(email__icontains=q)
        )
    if role_filter:
        users_qs = users_qs.filter(role=role_filter)

    temp_credentials = request.session.pop(TEMP_CREDENTIALS_SESSION_KEY, None)

    return render(
        request,
        "panel/users.html",
        {
            "panel_tab": "users",
            "nav": _panel_nav_counts(),
            "create_form": create_form,
            "temp_credentials": temp_credentials,
            "users": list(users_qs),
            "roles": Role.choices,
            "q": q,
            "role_filter": role_filter,
        },
    )


@admin_required
@require_POST
def user_reset_password(request: HttpRequest, user_id: int):
    """Сбросить пароль пользователя на новый временный 8-значный пароль."""
    target = get_object_or_404(User, pk=user_id)
    if target.pk == request.user.pk:
        messages.error(request, "Нельзя сбросить собственный пароль через эту кнопку.")
        return redirect("panel:users")

    temp_password = reset_user_password(target)
    request.session[TEMP_CREDENTIALS_SESSION_KEY] = {
        "action": "reset",
        "username": target.username,
        "name": target.display_name,
        "role": target.get_role_display(),
        "temp_password": temp_password,
    }
    messages.success(
        request,
        f"Пароль пользователя «{target.username}» сброшен. Выдан новый временный пароль.",
    )
    return redirect("panel:users")


@admin_required
@require_POST
def user_change_role(request: HttpRequest, user_id: int):
    """Изменить роль пользователя."""
    target = get_object_or_404(User, pk=user_id)
    new_role = request.POST.get("role", "")
    if new_role not in Role.values:
        messages.error(request, "Указана неизвестная роль.")
        return redirect("panel:users")
    if target.pk == request.user.pk and new_role != Role.ADMIN:
        messages.error(request, "Нельзя снять роль администратора с самого себя.")
        return redirect("panel:users")

    target.role = new_role
    if new_role == Role.ADMIN:
        target.is_staff = True
    elif not target.is_superuser:
        target.is_staff = False
    target.save(update_fields=("role", "is_staff"))
    messages.success(
        request,
        f"Роль пользователя «{target.username}» изменена на «{target.get_role_display()}».",
    )
    return redirect("panel:users")


@admin_required
@require_POST
def user_toggle_active(request: HttpRequest, user_id: int):
    """Включить или отключить аккаунт пользователя."""
    target = get_object_or_404(User, pk=user_id)
    if target.pk == request.user.pk:
        messages.error(request, "Нельзя отключить собственный аккаунт.")
        return redirect("panel:users")

    target.is_active = not target.is_active
    target.save(update_fields=("is_active",))
    state = "включён" if target.is_active else "отключён"
    messages.success(request, f"Аккаунт «{target.username}» {state}.")
    return redirect("panel:users")


@admin_required
def rooms_list(request: HttpRequest):
    """Список лекционных комнат с возможностью закрыть открытые."""
    status = request.GET.get("status") or ""
    if status not in Room.Status.values:
        status = ""

    queryset = (
        Room.objects.select_related("owner")
        .annotate(participants_total=Count("participants"))
        .order_by("-created_at")
    )
    if status:
        queryset = queryset.filter(status=status)

    paginator = Paginator(queryset, 25)
    page_obj = paginator.get_page(request.GET.get("page"))

    return render(
        request,
        "panel/rooms.html",
        {
            "panel_tab": "rooms",
            "nav": _panel_nav_counts(),
            "page_obj": page_obj,
            "status": status,
        },
    )


@admin_required
@require_POST
def room_close(request: HttpRequest, room_id: int):
    """Закрыть комнату прямо из админки."""
    room = get_object_or_404(Room, pk=room_id)
    if room.is_open:
        close_room(room)
        messages.success(request, f"Комната «{room.title}» ({room.join_code}) закрыта.")
    else:
        messages.info(request, f"Комната «{room.title}» уже закрыта.")
    return redirect("panel:rooms")


@admin_required
def unknown_words_list(request: HttpRequest):
    """Очередь неизвестных слов из лекций внутри админки."""
    lang = request.GET.get("lang") or None
    if lang and lang not in Language.values:
        lang = None
    words = list_unknown_words(lang=lang)
    return render(
        request,
        "panel/unknown_words.html",
        {
            "panel_tab": "unknown-words",
            "nav": _panel_nav_counts(),
            "words": words,
            "lang": lang,
            "languages": Language.choices,
        },
    )
