"""Маршруты встроенной панели администратора (монтируются под `/manage/`)."""

from django.urls import path

from config import panel

app_name = "panel"

urlpatterns = [
    path("", panel.dashboard, name="dashboard"),
    path("dictionary/", panel.dictionary_list, name="dictionary"),
    path("dictionary/<int:sign_id>/", panel.sign_detail, name="sign-detail"),
    path("dictionary/<int:sign_id>/delete/", panel.sign_delete, name="sign-delete"),
    path("reviews/", panel.reviews_list, name="reviews"),
    path("users/", panel.users_list, name="users"),
    path("users/<int:user_id>/reset-password/", panel.user_reset_password, name="user-reset-password"),
    path("users/<int:user_id>/role/", panel.user_change_role, name="user-role"),
    path("users/<int:user_id>/toggle-active/", panel.user_toggle_active, name="user-toggle-active"),
    path("rooms/", panel.rooms_list, name="rooms"),
    path("rooms/<int:room_id>/close/", panel.room_close, name="room-close"),
    path("unknown-words/", panel.unknown_words_list, name="unknown-words"),
]
