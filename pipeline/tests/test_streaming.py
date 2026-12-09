"""Тесты потокового (синхронного) режима перевода: стыки чанков, контекст Whisper и API."""

from __future__ import annotations

import io
import wave

import pytest
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import override_settings
from django.urls import reverse

from dictionary.models import Language, Sign, SignStatus
from pipeline import queue as queue_module
from pipeline.models import Utterance
from pipeline.queue import PipelineQueue
from pipeline.streaming import StreamTracker, deduplicate_stream_overlap, stream_tracker
from rooms.models import Room
from services.asr import AsrResult

pytestmark = pytest.mark.django_db(transaction=True)


def _wav_bytes() -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(16_000)
        writer.writeframes(b"\x01\x00" * 1600)
    return buf.getvalue()


def test_deduplicate_stream_overlap_handles_boundaries_and_duplicates():
    assert (
        deduplicate_stream_overlap("Сегодня мы изучаем", "изучаем новую тему")
        == "новую тему"
    )
    assert (
        deduplicate_stream_overlap("Привет, ёжик!", "Ежик бежит дальше")
        == "бежит дальше"
    )
    assert deduplicate_stream_overlap("Один два три", "два три") == ""
    assert deduplicate_stream_overlap("Привет", "Как дела?") == "Как дела?"


def test_stream_tracker_provides_prompt_and_clears_on_final():
    tracker = StreamTracker()
    assert tracker.prompt_for(1, "s1") is None
    assert tracker.consume(1, "s1", "Сегодня мы изучаем", is_final=False) == "Сегодня мы изучаем"
    assert tracker.prompt_for(1, "s1") == "Сегодня мы изучаем"
    assert tracker.consume(1, "s1", "изучаем новую тему", is_final=True) == "новую тему"
    assert tracker.prompt_for(1, "s1") is None


@override_settings(ASR_TIMEOUT=20, LLM_PROVIDER="", LLM_MODEL="", LLM_API_KEY="")
def test_sync_audio_stream_deduplicates_passes_prompt_and_emits_stream_metadata(
    django_user_model, monkeypatch
):
    stream_tracker.clear()
    owner = django_user_model.objects.create_user(
        username="sync_teacher",
        password="StrongPass-12345",
        name="Преподаватель",
    )
    room = Room.objects.create(owner=owner, lang=Room.Language.RU)
    Sign.objects.create(gloss="СЕГОДНЯ", lang=Language.RSL, status=SignStatus.VERIFIED)
    Sign.objects.create(gloss="ТЕМА", lang=Language.RSL, status=SignStatus.VERIFIED)

    prompts: list[str | None] = []
    broadcasts: list[tuple[str, str, bool]] = []
    responses = iter(
        [
            "Сегодня мы изучаем",
            "изучаем новую тему",
            "новую тему",
        ]
    )

    async def fake_transcribe(audio, lang, *, timeout=None, prompt=None):
        prompts.append(prompt)
        return AsrResult(text=next(responses), duration_ms=1500, language=lang)

    def fake_broadcast(utterance, *, stream_id="", is_final=True):
        broadcasts.append((utterance.text, stream_id, is_final))

    monkeypatch.setattr(queue_module, "transcribe_async", fake_transcribe)
    monkeypatch.setattr(queue_module, "broadcast_asr_text", lambda *args, **kwargs: None)
    monkeypatch.setattr(queue_module, "broadcast_utterance", fake_broadcast)

    queue = PipelineQueue(max_concurrency=1)
    try:
        first = queue.submit_audio(
            room.pk, b"chunk-1", sync_mode=True, stream_id="s-42", is_final=False
        ).result(timeout=10)
        second = queue.submit_audio(
            room.pk, b"chunk-2", sync_mode=True, stream_id="s-42", is_final=False
        ).result(timeout=10)
        duplicate = queue.submit_audio(
            room.pk, b"chunk-3", sync_mode=True, stream_id="s-42", is_final=True
        ).result(timeout=10)
    finally:
        queue.close()
        stream_tracker.clear()

    assert first is not None and first.text == "Сегодня мы изучаем"
    assert first.degraded is False
    assert second is not None and second.text == "новую тему"
    assert duplicate is None
    assert prompts == [None, "Сегодня мы изучаем", "Сегодня мы изучаем новую тему"]
    assert broadcasts == [
        ("Сегодня мы изучаем", "s-42", False),
        ("новую тему", "s-42", False),
    ]
    assert Utterance.objects.filter(room=room).count() == 2


def test_phrase_api_forwards_sync_stream_fields(client, django_user_model, monkeypatch):
    owner = django_user_model.objects.create_user(
        username="sync_api_teacher",
        password="StrongPass-12345",
        name="Преподаватель",
    )
    room = Room.objects.create(owner=owner, lang=Room.Language.RU)
    client.force_login(owner)

    captured: list[dict] = []

    def fake_submit_audio(room_id, audio, **kwargs):
        captured.append({"room_id": room_id, "size": len(audio), **kwargs})

    monkeypatch.setattr("pipeline.api.submit_audio", fake_submit_audio)

    upload = SimpleUploadedFile("chunk.wav", _wav_bytes(), content_type="audio/wav")
    resp = client.post(
        reverse("api-room-phrase", args=[room.join_code]),
        {
            "audio": upload,
            "mode": "sync",
            "stream_id": "s-99",
            "is_final": "0",
        },
    )
    assert resp.status_code == 202
    assert len(captured) == 1
    assert captured[0]["sync_mode"] is True
    assert captured[0]["stream_id"] == "s-99"
    assert captured[0]["is_final"] is False
