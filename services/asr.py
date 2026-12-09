"""Распознавание речи: faster-whisper за интерфейсом и пул потоков (F5).

ТЗ 7.1 задаёт контракт ``services.asr.transcribe(audio, lang) -> AsrResult``:
на вход байты одной фразы (WAV/Opus, 16 кГц, mono), на выход текст и
длительность аудио. Реализация по умолчанию — `faster-whisper`, но интерфейс
``AsrProvider`` позволяет подменить её внешним API или моком в тестах.

Тяжёлая модель загружается **лениво и один раз** на процесс. Вызовы идут через
отдельный ``ThreadPoolExecutor`` с ``BoundedSemaphore``: цикл событий не
блокируется, а одновременно распознаётся не больше ``ASR_MAX_CONCURRENCY`` фраз.
Аудио живёт только в памяти и никуда не сохраняется.
"""

from __future__ import annotations

import asyncio
import io
import os
import re
import threading
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeoutError
from dataclasses import dataclass
from typing import Any, Protocol

from django.conf import settings


class AsrError(RuntimeError):
    """Базовая ошибка распознавания речи."""


class AsrValidationError(AsrError, ValueError):
    """Аудио или язык не подходят для распознавания."""


class AsrUnavailableError(AsrError):
    """faster-whisper не установлен или модель не загрузилась."""


class AsrTimeoutError(AsrError):
    """Распознавание не уложилось в отведённое время."""


@dataclass(frozen=True)
class AsrResult:
    """Результат распознавания одной фразы.

    ``duration_ms`` — длительность исходного аудио, а не время работы модели;
    время распознавания измеряет конвейер (``Utterance.asr_ms``).
    """

    text: str
    duration_ms: int
    language: str = ""


class AsrProvider(Protocol):
    """Контракт распознавателя: байты аудио и язык → текст."""

    def transcribe(self, audio: bytes, lang: str) -> AsrResult:
        """Распознать одну фразу."""


# Язык комнаты/жестов → язык речи для Whisper. В комнате хранится ``ru``/``kk``,
# но сервис принимает и обозначения языков жестов, чтобы F6 не дублировал
# преобразование.
_SPOKEN_LANG_BY_CODE = {
    "ru": "ru",
    "kk": "kk",
    "rsl": "ru",
    "ksl": "kk",
}
_SPOKEN_LANGUAGES = frozenset({"ru", "kk"})

# Подсказка контекста улучшает пунктуацию, академическую лексику и подавляет
# характерные субтитровые галлюцинации Whisper.
_INITIAL_PROMPTS = {
    "ru": "Лекция в университете. Чёткая русская речь.",
    "kk": "Университеттегі дәріс. Анық қазақ тілі.",
}

# Типичные галлюцинации Whisper на коротких паузах и тишине.
_HALLUCINATION_RE = re.compile(
    r"^(?:"
    r"субтитры\s+(?:сделал|создавал|добавил|подготовил|подогнал)[^.!?]*[.!?]?|"
    r"редактор\s+субтитров[^.!?]*[.!?]?|"
    r"корректор[^.!?]*[.!?]?|"
    r"продолжение\s+следует[.!?\s]*|"
    r"спасибо\s+за\s+(?:просмотр|внимание)[.!?\s]*|"
    r"подписывайтесь\s+на\s+канал[.!?\s]*|"
    r"ставьте\s+лайки?[.!?\s]*|"
    r"до\s+новых\s+встреч[.!?\s]*|"
    r"[\W_]+"
    r")$",
    re.IGNORECASE,
)


def _keep_segment(segment: Any) -> bool:
    """Отфильтровать сегменты, которые Whisper сам считает тишиной или шумом."""
    no_speech = getattr(segment, "no_speech_prob", None)
    avg_logprob = getattr(segment, "avg_logprob", None)
    if (
        isinstance(no_speech, (int, float))
        and isinstance(avg_logprob, (int, float))
        and no_speech >= 0.72
        and avg_logprob < -0.9
    ):
        return False
    return True


def _clean_asr_text(raw: str) -> str:
    """Убрать лишние пробелы и известные галлюцинации Whisper на тишине."""
    cleaned = " ".join((raw or "").split())
    if not cleaned:
        return ""
    if _HALLUCINATION_RE.match(cleaned):
        return ""
    return cleaned


def normalize_language(lang: str) -> str:
    """Привести язык к коду Whisper (``ru``/``kk``) или отказать."""
    code = (lang or "").strip().lower()
    code = _SPOKEN_LANG_BY_CODE.get(code, code)
    if code not in _SPOKEN_LANGUAGES:
        raise AsrValidationError(f"Язык распознавания не поддерживается: {lang!r}.")
    return code


def _load_whisper_model(
    model_size: str,
    *,
    device: str,
    compute_type: str,
    cpu_threads: int | None = None,
) -> Any:
    """Импортировать faster-whisper только при первой реальной фразе."""
    try:
        from faster_whisper import WhisperModel
    except ImportError as exc:  # pragma: no cover — зависит от окружения
        raise AsrUnavailableError(
            "faster-whisper не установлен: выполните pip install -r requirements.txt."
        ) from exc
    kwargs: dict[str, Any] = {}
    if cpu_threads and cpu_threads > 0:
        # CTranslate2 иначе берёт одно ядро и распознаёт медленнее.
        kwargs["cpu_threads"] = cpu_threads
    return WhisperModel(
        model_size,
        device=device,
        compute_type=compute_type,
        **kwargs,
    )


class FasterWhisperProvider:
    """Ленивая реализация ``AsrProvider`` поверх faster-whisper.

    ``model_factory`` существует для тестов и внешних адаптеров: по умолчанию
    импортируется ``faster_whisper.WhisperModel``. Модель создаётся под замком
    ровно один раз, поэтому параллельные первые фразы не загрузят её дважды.
    """

    def __init__(
        self,
        *,
        model_size: str | None = None,
        device: str | None = None,
        compute_type: str | None = None,
        cpu_threads: int | None = None,
        model_factory: Callable[..., Any] | None = None,
    ) -> None:
        self.model_size = (
            model_size if model_size is not None else settings.WHISPER_MODEL
        ).strip()
        if not self.model_size:
            raise AsrValidationError("WHISPER_MODEL не может быть пустым.")
        self.device = (
            device if device is not None else settings.WHISPER_DEVICE
        ).strip().lower()
        if self.device not in {"cpu", "cuda", "auto"}:
            raise AsrValidationError(
                f"WHISPER_DEVICE должен быть cpu, cuda или auto, а не {self.device!r}."
            )
        self.compute_type = (
            compute_type
            if compute_type is not None
            else self._default_compute_type(self.device)
        )
        # Ядра для CTranslate2: без этого распознавание идёт в один поток.
        self.cpu_threads = (
            cpu_threads
            if cpu_threads is not None
            else int(os.environ.get("WHISPER_CPU_THREADS") or (os.cpu_count() or 1))
        )
        self._model_factory = model_factory or _load_whisper_model
        self._model: Any | None = None
        self._model_lock = threading.Lock()

    @staticmethod
    def _default_compute_type(device: str) -> str:
        if device == "cpu":
            return "int8"
        if device == "cuda":
            return "float16"
        return "default"

    @property
    def model_loaded(self) -> bool:
        return self._model is not None

    def warm_up(self) -> None:
        """Заранее загрузить модель, если она ещё не в памяти.

        Первая фраза после старта контейнера иначе платит за чтение весов с
        диска (а при пустом кэше — ещё и за скачивание), поэтому субтитры
        появляются с задержкой или не появляются вовсе, если не уложились в
        ``ASR_TIMEOUT``. Загрузка идёт под тем же замком, что и в
        ``transcribe``, поэтому повторный вызов безопасен.
        """
        self._get_model()

    def _get_model(self) -> Any:
        if self._model is not None:
            return self._model
        with self._model_lock:
            if self._model is None:
                try:
                    self._model = self._model_factory(
                        self.model_size,
                        device=self.device,
                        compute_type=self.compute_type,
                        cpu_threads=self.cpu_threads,
                    )
                except AsrError:
                    raise
                except Exception as exc:
                    # Причина важна для диагностики (например, PermissionError
                    # на кэш моделей при HOME=/nonexistent).
                    raise AsrUnavailableError(
                        f"Не удалось загрузить модель распознавания "
                        f"{self.model_size!r}: {type(exc).__name__}: {exc}"
                    ) from exc
        return self._model

    def transcribe(
        self,
        audio: bytes,
        lang: str,
        *,
        prompt: str | None = None,
    ) -> AsrResult:
        """Распознать WAV/Opus в памяти; модель загрузится при первом вызове."""
        if not isinstance(audio, (bytes, bytearray, memoryview)):
            raise AsrValidationError("Аудио должно быть байтами.")
        payload = bytes(audio)
        if not payload:
            raise AsrValidationError("Аудио фразы пустое.")
        language = normalize_language(lang)
        model = self._get_model()
        effective_prompt = (prompt or "").strip() or _INITIAL_PROMPTS.get(language)

        try:
            segments, info = model.transcribe(
                io.BytesIO(payload),
                language=language,
                task="transcribe",
                # beam_size=1 (жадное декодирование) вместо 5: та же точность на
                # коротких фразах, но в 1.5–2 раза быстрее — важнее для задержки.
                beam_size=1,
                best_of=1,
                temperature=(0.0, 0.2),
                compression_ratio_threshold=2.2,
                log_prob_threshold=-1.0,
                no_speech_threshold=0.65,
                repetition_penalty=1.1,
                no_repeat_ngram_size=3,
                initial_prompt=effective_prompt,
                vad_filter=False,
                condition_on_previous_text=False,
                without_timestamps=True,
            )
            parts = [
                part
                for segment in segments
                if _keep_segment(segment)
                and (part := str(getattr(segment, "text", "")).strip())
            ]
            text = _clean_asr_text(" ".join(parts))
        except AsrError:
            raise
        except Exception as exc:
            raise AsrError("Не удалось распознать аудио фразы.") from exc

        duration = getattr(info, "duration", 0.0)
        try:
            duration_ms = max(0, round(float(duration or 0.0) * 1000))
        except (TypeError, ValueError):
            duration_ms = 0
        detected = getattr(info, "language", None) or language
        return AsrResult(
            text=text,
            duration_ms=duration_ms,
            language=str(detected),
        )


class AsrService:
    """Пул потоков и семафор вокруг ``AsrProvider``.

    Свой executor нужен, чтобы ограничение ASR не смешивалось с другими
    ``asyncio.to_thread`` задачами. ``transcribe_async`` удобен конвейеру F6,
    синхронный ``transcribe`` — тестам и скриптам.
    """

    def __init__(
        self,
        *,
        provider: AsrProvider | None = None,
        max_concurrency: int | None = None,
    ) -> None:
        self.provider = provider or FasterWhisperProvider()
        limit = (
            max_concurrency
            if max_concurrency is not None
            else getattr(settings, "ASR_MAX_CONCURRENCY", 1)
        )
        self.max_concurrency = max(1, int(limit))
        self._semaphore = threading.BoundedSemaphore(self.max_concurrency)
        self._executor = ThreadPoolExecutor(
            max_workers=self.max_concurrency,
            thread_name_prefix="asr",
        )
        self._closed = False
        self._close_lock = threading.Lock()

    def _validate(self, audio: bytes, lang: str) -> tuple[bytes, str]:
        if not isinstance(audio, (bytes, bytearray, memoryview)):
            raise AsrValidationError("Аудио должно быть байтами.")
        payload = bytes(audio)
        if not payload:
            raise AsrValidationError("Аудио фразы пустое.")
        return payload, normalize_language(lang)

    def _run(
        self,
        audio: bytes,
        language: str,
        prompt: str | None = None,
    ) -> AsrResult:
        with self._semaphore:
            try:
                if prompt:
                    try:
                        result = self.provider.transcribe(audio, language, prompt=prompt)
                    except TypeError:
                        result = self.provider.transcribe(audio, language)
                else:
                    result = self.provider.transcribe(audio, language)
            except AsrError:
                raise
            except Exception as exc:
                raise AsrError("Распознавание речи завершилось ошибкой.") from exc
        if not isinstance(result, AsrResult):
            raise AsrError("Провайдер ASR вернул не AsrResult.")
        return result

    def warm_up(self, *, timeout: float | None = None) -> bool:
        """Подготовить провайдер в пуле, не блокируя вызывающий поток.

        Возвращает ``False``, если у подменённого провайдера (например, в
        тестах) нет метода ``warm_up``: такой провайдер не требует загрузки.
        """
        warm = getattr(self.provider, "warm_up", None)
        if warm is None:
            return False
        if self._closed:
            raise AsrUnavailableError("Пул распознавания уже остановлен.")
        future = self._executor.submit(warm)
        try:
            future.result(timeout=timeout)
        except FutureTimeoutError as exc:
            future.cancel()
            raise AsrTimeoutError(
                f"Загрузка модели не уложилась в {timeout} с."
            ) from exc
        return True

    def submit(
        self,
        audio: bytes,
        lang: str,
        *,
        prompt: str | None = None,
    ) -> Future[AsrResult]:
        """Поставить фразу в пул и вернуть ``Future`` без ожидания."""
        payload, language = self._validate(audio, lang)
        if self._closed:
            raise AsrUnavailableError("Пул распознавания уже остановлен.")
        return self._executor.submit(self._run, payload, language, prompt)

    def transcribe(
        self,
        audio: bytes,
        lang: str,
        *,
        timeout: float | None = None,
        prompt: str | None = None,
    ) -> AsrResult:
        """Синхронно распознать фразу через пул."""
        future = self.submit(audio, lang, prompt=prompt)
        try:
            return future.result(timeout=timeout)
        except FutureTimeoutError as exc:
            future.cancel()
            raise AsrTimeoutError(
                f"Распознавание не уложилось в {timeout} с."
            ) from exc

    async def transcribe_async(
        self,
        audio: bytes,
        lang: str,
        *,
        timeout: float | None = None,
        prompt: str | None = None,
    ) -> AsrResult:
        """Распознать фразу, не блокируя цикл событий."""
        future = self.submit(audio, lang, prompt=prompt)
        wrapped = asyncio.wrap_future(future)
        try:
            if timeout is None:
                return await wrapped
            return await asyncio.wait_for(wrapped, timeout)
        except TimeoutError as exc:
            future.cancel()
            raise AsrTimeoutError(
                f"Распознавание не уложилось в {timeout} с."
            ) from exc
        except asyncio.CancelledError:
            future.cancel()
            raise

    def close(self, *, wait: bool = True) -> None:
        """Остановить пул. Повторный вызов безопасен."""
        with self._close_lock:
            if self._closed:
                return
            self._closed = True
            self._executor.shutdown(wait=wait, cancel_futures=True)

    def __enter__(self) -> AsrService:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()


_default_service: AsrService | None = None
_default_lock = threading.Lock()


def get_asr_service() -> AsrService:
    """Ленивый общий сервис распознавания на процесс."""
    global _default_service
    if _default_service is None:
        with _default_lock:
            if _default_service is None:
                _default_service = AsrService()
    return _default_service


def set_asr_provider(provider: AsrProvider) -> AsrService:
    """Подменить провайдера по умолчанию (тесты, внешний ASR)."""
    global _default_service
    with _default_lock:
        previous = _default_service
        _default_service = AsrService(provider=provider)
        service = _default_service
    if previous is not None:
        previous.close(wait=False)
    return service


def reset_asr_service() -> None:
    """Забыть общий сервис; следующий вызов создаст его заново."""
    global _default_service
    with _default_lock:
        previous = _default_service
        _default_service = None
    if previous is not None:
        previous.close(wait=False)


def warm_up(*, timeout: float | None = 180.0) -> bool:
    """Заранее загрузить модель общего сервиса (прогрев на старте).

    Щедрый таймаут нужен только для скачивания весов при первом запуске;
    обычный ``ASR_TIMEOUT`` к отдельной фразе остаётся прежним.
    """
    return get_asr_service().warm_up(timeout=timeout)


def transcribe(
    audio: bytes,
    lang: str,
    *,
    timeout: float | None = None,
    prompt: str | None = None,
) -> AsrResult:
    """Контракт ТЗ 7.1: распознать фразу общим сервисом."""
    return get_asr_service().transcribe(audio, lang, timeout=timeout, prompt=prompt)


async def transcribe_async(
    audio: bytes,
    lang: str,
    *,
    timeout: float | None = None,
    prompt: str | None = None,
) -> AsrResult:
    """Асинхронный вариант ``transcribe`` для конвейера фраз."""
    return await get_asr_service().transcribe_async(
        audio, lang, timeout=timeout, prompt=prompt
    )
