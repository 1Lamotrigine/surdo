"""Маршруты интерфейса эксперта (монтируются под `/dictionary/`)."""

from django.urls import path

from dictionary import api, views

app_name = "dictionary"

urlpatterns = [
    path("review/", views.review_queue, name="review-queue"),
    path("review/<int:sign_id>/", views.review_sign, name="review-sign"),
    path("review/<int:sign_id>/video/", views.source_video, name="source-video"),
    path("import/", views.import_gesture, name="import"),
    path("import/save/", api.import_gesture_api, name="import-save"),
    path("duplicates/", api.duplicate_signs_api, name="duplicates"),
    path("record/", views.record_gesture, name="record"),
    path("queue/", views.unknown_queue, name="unknown-queue"),
    path("queue/<int:word_id>/action/", views.unknown_word_action, name="unknown-word-action"),
]
