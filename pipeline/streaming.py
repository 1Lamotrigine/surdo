"""Дедупликация стыков и контекст потокового (синхронного) распознавания речи."""

from __future__ import annotations

import re
import threading
import time
from dataclasses import dataclass

_WORD_CLEAN_RE = re.compile(r"[^\w]+", re.UNICODE)
_STREAM_TTL_SECONDS = 90.0
_MAX_STREAMS = 256
_MAX_CONTEXT_WORDS = 16


def _norm_token(word: str) -> str:
    return _WORD_CLEAN_RE.sub("", word.lower().replace("ё", "е"))


def deduplicate_stream_overlap(
    previous_text: str,
    next_text: str,
    *,
    max_overlap_words: int = 5,
) -> str:
    """Убрать повторяющиеся слова на стыке двух соседних чанков одного потока.

    Из-за небольшого аудио-перекрытия (~160 мс) Whisper может повторить 1–2
    последних слова предыдущего чанка в начале следующего. Находим наибольшее
    совпадение суффикса ``previous_text`` с префиксом ``next_text`` и отрезаем
    его. Если весь ``next_text`` оказался повтором — возвращается пустая строка.
    """
    next_clean = " ".join((next_text or "").split())
    if not next_clean:
        return ""
    prev_clean = " ".join((previous_text or "").split())
    if not prev_clean:
        return next_clean

    prev_words = prev_clean.split()
    next_words = next_clean.split()
    prev_norm = [_norm_token(w) for w in prev_words]
    next_norm = [_norm_token(w) for w in next_words]

    # Убираем пустые токены из сравнения (например одиночное «—»), но индексы храним.
    prev_pairs = [(idx, norm) for idx, norm in enumerate(prev_norm) if norm]
    next_pairs = [(idx, norm) for idx, norm in enumerate(next_norm) if norm]
    if not prev_pairs or not next_pairs:
        return next_clean

    prev_seq = [norm for _, norm in prev_pairs]
    next_seq = [norm for _, norm in next_pairs]
    limit = min(max_overlap_words, len(prev_seq), len(next_seq))

    matched = 0
    for k in range(limit, 0, -1):
        if prev_seq[-k:] == next_seq[:k]:
            matched = k
            break

    if matched == 0:
        return next_clean
    if matched >= len(next_pairs):
        return ""

    cut_word_index = next_pairs[matched][0]
    return " ".join(next_words[cut_word_index:]).strip()


@dataclass
class _StreamState:
    words: list[str]
    updated_at: float


class StreamTracker:
    """Хранит недавние слова активных синхронных потоков по ``(room_id, stream_id)``."""

    def __init__(self, *, ttl_seconds: float = _STREAM_TTL_SECONDS) -> None:
        self._ttl = ttl_seconds
        self._lock = threading.Lock()
        self._streams: dict[tuple[int, str], _StreamState] = {}

    def _evict_locked(self, now: float) -> None:
        expired = [
            key
            for key, state in self._streams.items()
            if now - state.updated_at > self._ttl
        ]
        for key in expired:
            self._streams.pop(key, None)
        while len(self._streams) > _MAX_STREAMS:
            oldest = min(self._streams.items(), key=lambda item: item[1].updated_at)[0]
            self._streams.pop(oldest, None)

    def prompt_for(self, room_id: int, stream_id: str) -> str | None:
        """Вернуть хвост предыдущего текста потока для контекстной подсказки Whisper."""
        if not stream_id:
            return None
        now = time.monotonic()
        with self._lock:
            self._evict_locked(now)
            state = self._streams.get((room_id, stream_id))
            if state is None or not state.words:
                return None
            return " ".join(state.words[-_MAX_CONTEXT_WORDS:])

    def consume(
        self,
        room_id: int,
        stream_id: str,
        raw_text: str,
        *,
        is_final: bool = False,
    ) -> str:
        """Дедуплицировать новый фрагмент, обновить состояние потока и вернуть дельту."""
        clean = " ".join((raw_text or "").split())
        if not stream_id:
            return clean

        now = time.monotonic()
        key = (room_id, stream_id)
        with self._lock:
            self._evict_locked(now)
            state = self._streams.get(key)
            previous = " ".join(state.words) if state is not None else ""
            delta = deduplicate_stream_overlap(previous, clean)
            if is_final:
                self._streams.pop(key, None)
            elif delta:
                merged = (state.words if state is not None else []) + delta.split()
                self._streams[key] = _StreamState(
                    words=merged[-_MAX_CONTEXT_WORDS:],
                    updated_at=now,
                )
            elif state is not None:
                state.updated_at = now
        return delta

    def clear(self) -> None:
        with self._lock:
            self._streams.clear()


stream_tracker = StreamTracker()
