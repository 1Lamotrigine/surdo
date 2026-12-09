"""Фоновые очереди фраз: одна очередь и один обработчик на комнату.

E2/F6: HTTP-запрос принимает текст или аудио и ставит его в очередь, не выполняя
обработку в цикле событий ASGI. Требования ТЗ 5.7:

- фразы одной комнаты обрабатываются строго по порядку — у комнаты один
  ``asyncio.Queue`` и одна задача-обработчик;
- разные комнаты обрабатываются параллельно, но число одновременно работающих
  тяжёлых задач ограничено глобальным семафором (``ASR_MAX_CONCURRENCY``);
- очередь комнаты ограничена (``ROOM_QUEUE_MAX``): при переполнении самые старые
  ещё не начатые фразы пропускаются.

Очереди хранятся в памяти процесса, поэтому в проде запускается один процесс
uvicorn. Цикл событий очереди живёт в отдельном daemon-потоке: Django-вью —
синхронная функция и не может создать долгоживущую задачу в цикле запроса
(в тестах и у WSGI-сервера такой цикл закрывается вместе с запросом). Так
обработка не зависит от того, кто и когда вызвал ``submit``.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import inspect
import logging
import threading
from dataclasses import dataclass, field
from datetime import datetime
from time import perf_counter

from channels.db import database_sync_to_async
from django.conf import settings
from django.db import connections
from django.utils import timezone

from pipeline.events import broadcast_asr_text, broadcast_utterance
from pipeline.gloss_engine import compute_glosses_async, get_llm_provider
from pipeline.lag_policy import lag_playback_policy, should_compress
from pipeline.models import Utterance
from pipeline.services import (
    UtteranceValidationError,
    create_utterance,
    latest_display_lag_ms,
    normalize_text,
    sign_language_for_utterance,
)
from pipeline.streaming import stream_tracker
from services.asr import transcribe_async
from services.gloss import compress

logger = logging.getLogger(__name__)

# Очередь работает в собственном цикле событий в отдельном потоке. В таком
# цикле «thread-sensitive» режим asgiref не работает: `database_sync_to_async`
# по умолчанию идёт через CurrentThreadExecutor, привязанный к потоку, который
# вызвал `async_to_sync`, а у нас такого потока нет — отсюда
# «CurrentThreadExecutor already quit or is broken». Поэтому ORM в очереди
# всегда вызывается с `thread_sensitive=False` (обычный пул потоков).
def _db(func):
    """Обёртка ORM для фонового цикла очереди (thread_sensitive=False)."""
    return database_sync_to_async(func, thread_sensitive=False)


class RoomQueueFullError(RuntimeError):
    """Самая старая необработанная фраза комнаты выброшена из очереди."""


@dataclass(frozen=True)
class TextJob:
    """Задание на обработку одной текстовой фразы."""

    room_id: int
    text: str
    lang: str | None = None
    asr_ms: int | None = None
    started_at: datetime | None = None
    # Результат для тестов и диагностики; в HTTP-ответе не используется.
    future: concurrent.futures.Future = field(
        default_factory=concurrent.futures.Future,
        compare=False,
        repr=False,
    )


@dataclass(frozen=True)
class AudioJob:
    """Задание на распознавание и обработку одной аудиофразы или потокового чанка (F6)."""

    room_id: int
    audio: bytes
    started_at: datetime | None = None
    sync_mode: bool = False
    stream_id: str = ""
    is_final: bool = True
    # Результат для тестов и диагностики; в HTTP-ответе не используется.
    future: concurrent.futures.Future = field(
        default_factory=concurrent.futures.Future,
        compare=False,
        repr=False,
    )


def _prepare_job(job: TextJob):
    """Синхронная часть перед LLM: комната, текст, язык и время старта."""
    from rooms.models import Room

    room = Room.objects.get(pk=job.room_id)
    return (
        room,
        normalize_text(job.text),
        sign_language_for_utterance(room, job.lang),
        job.started_at or timezone.now(),
    )


def _prepare_audio_job(job: AudioJob):
    """Синхронная часть перед ASR: комната, язык жестов и время старта."""
    from rooms.models import Room

    room = Room.objects.get(pk=job.room_id)
    return (
        room,
        sign_language_for_utterance(room),
        job.started_at or timezone.now(),
    )


async def _compress_for_policy_async(text: str, policy) -> tuple[str, bool]:
    """Сжать фразу для догона, не блокируя цикл очереди.

    ``services.gloss.compress`` сначала пробует LLM, затем локальный резерв F3,
    поэтому отсутствие провайдера не мешает догону. Жёсткий таймаут страхует
    конвейер от зависшей модели: тогда показываем исходный текст, но скорость и
    пропуск пауз из политики всё равно применяются.
    """
    if not should_compress(policy, text) or policy.target_ratio is None:
        return text, False

    timeout = max(0.001, float(getattr(settings, "COMPRESS_TIMEOUT", 4.0)))
    try:
        candidate = await asyncio.wait_for(
            asyncio.to_thread(
                compress,
                text,
                policy.target_ratio,
                provider=get_llm_provider(),
                timeout=timeout,
            ),
            timeout,
        )
        candidate = normalize_text(candidate)
    except TimeoutError:
        logger.warning("phrase compression timeout: %.3fs", timeout)
        return text, False
    except Exception:  # noqa: BLE001 — сжатие не должно ронять показ фразы
        logger.exception("phrase compression failed")
        return text, False

    if 0 < len(candidate) < len(text):
        return candidate, True
    return text, False


async def _finish_phrase_async(
    room,
    clean_text: str,
    sign_lang: str,
    started_at: datetime,
    *,
    asr_ms: int | None,
    broadcast_text: bool,
    sync_mode: bool = False,
    stream_id: str = "",
    is_final: bool = True,
) -> Utterance:
    """Общий путь текстовой и аудиофразы: субтитры, глоссы, сохранение."""
    if broadcast_text:
        broadcast_asr_text(room.pk, clean_text)

    # F8: пока новая фраза обрабатывается, фактическое отставание ещё
    # неизвестно. Берём последнее показанное и заранее решаем, ускорять ли
    # показ и сжимать ли текст. Сжатие идёт до глосс, чтобы клипы и субтитры
    # соответствовали уже сокращённой фразе.
    lag_ms = await _db(latest_display_lag_ms)(room.pk)
    policy = lag_playback_policy(lag_ms)
    if not sync_mode:
        clean_text, compressed = await _compress_for_policy_async(clean_text, policy)
    else:
        compressed = False

    outcome = await (
        compute_glosses_async(clean_text, sign_lang, prefer_fast=True)
        if sync_mode
        else compute_glosses_async(clean_text, sign_lang)
    )
    utterance = await _db(create_utterance)(
        room,
        clean_text,
        lang=sign_lang,
        asr_ms=asr_ms,
        started_at=started_at,
        glosses=outcome.glosses,
        gloss_ms=outcome.elapsed_ms,
        degraded=outcome.degraded,
        playback=policy.as_event(compressed=compressed),
    )
    # Сборка клипов и рассылка обращаются к БД, поэтому тоже уходят из loop.
    if stream_id:
        await _db(broadcast_utterance)(
            utterance,
            stream_id=stream_id,
            is_final=is_final,
        )
    else:
        await _db(broadcast_utterance)(utterance)
    return utterance


async def process_text_job_async(job: TextJob) -> Utterance:
    """Обработать фразу без блокировки цикла очереди (F4).

    E3: сначала в комнату уходит распознанный текст (``asr_text``), затем —
    сохранённая фраза с глоссами и ссылками на клипы (``utterance``). Глоссы
    получает ``pipeline.gloss_engine``: LLM вызывается в ``asyncio.to_thread``
    с таймаутом ``LLM_TIMEOUT``. Если LLM настроена и упала/зависла, сохраняем
    только субтитры с ``degraded=True``; если не настроена — работает F2.
    """
    broadcast_asr_text(job.room_id, job.text)
    try:
        room, clean_text, sign_lang, started_at = await _db(
            _prepare_job
        )(job)
        return await _finish_phrase_async(
            room,
            clean_text,
            sign_lang,
            started_at,
            asr_ms=job.asr_ms,
            broadcast_text=False,
        )
    finally:
        # Цикл очереди живёт всё время работы процесса; не держим соединение
        # фонового потока открытым между редкими фразами. Ошибку закрытия
        # глотаем: иначе она затрёт настоящую причину сбоя фразы (например,
        # недоступный Whisper) и в логах останется только RuntimeError.
        try:
            await _db(connections.close_all)()
        except Exception:  # noqa: BLE001 — закрытие не должно прятать причину
            logger.debug("close_all после текстовой фразы не удался", exc_info=True)


async def process_audio_job_async(job: AudioJob) -> Utterance | None:
    """Распознать аудиофразу и провести её дальше по общему конвейеру (F6).

    Аудио пришло байтами в памяти, поэтому после распознавания оно просто
    становится недоступно вместе с заданием: на диск ничего не пишется.
    ``asr_ms`` измеряет только вызов ASR; время LLM остаётся в ``gloss_ms``.
    Тишина или пустое распознавание не создают ``Utterance``: субтитров нет.
    """
    try:
        room, sign_lang, started_at = await _db(_prepare_audio_job)(
            job
        )
        started = perf_counter()
        context_prompt = (
            stream_tracker.prompt_for(job.room_id, job.stream_id)
            if job.stream_id
            else None
        )
        if context_prompt:
            result = await transcribe_async(
                job.audio,
                room.lang,
                timeout=settings.ASR_TIMEOUT,
                prompt=context_prompt,
            )
        else:
            result = await transcribe_async(
                job.audio,
                room.lang,
                timeout=settings.ASR_TIMEOUT,
            )
        asr_ms = max(0, round((perf_counter() - started) * 1000))
        raw_text = (
            stream_tracker.consume(
                job.room_id,
                job.stream_id,
                result.text,
                is_final=job.is_final,
            )
            if job.stream_id
            else result.text
        )
        try:
            clean_text = normalize_text(raw_text)
        except UtteranceValidationError:
            logger.info("empty asr result: room=%s", job.room_id)
            return None
        return await _finish_phrase_async(
            room,
            clean_text,
            sign_lang,
            started_at,
            asr_ms=asr_ms,
            broadcast_text=True,
            sync_mode=job.sync_mode,
            stream_id=job.stream_id,
            is_final=job.is_final,
        )
    finally:
        # См. комментарий в process_text_job_async: закрытие не должно затирать
        # настоящую ошибку обработки фразы.
        try:
            await _db(connections.close_all)()
        except Exception:  # noqa: BLE001 — закрытие не должно прятать причину
            logger.debug("close_all после аудиофразы не удался", exc_info=True)


def process_text_job(job: TextJob) -> Utterance:
    """Синхронная обёртка F4 для прямых вызовов и старых обработчиков.

    Очередь по умолчанию использует :func:`process_phrase_job_async`, чтобы
    таймаут LLM не ждал завершения зависшего потока. Эта обёртка нужна тестам и
    коду, который исторически вызывает обработчик из своего потока.
    """
    return asyncio.run(process_text_job_async(job))


def process_audio_job(job: AudioJob) -> Utterance | None:
    """Синхронная обёртка F6 для прямых вызовов из тестов и скриптов."""
    return asyncio.run(process_audio_job_async(job))


async def process_phrase_job_async(job: TextJob | AudioJob) -> Utterance | None:
    """Обработчик очереди по умолчанию: текст или аудио (E2/F6)."""
    if isinstance(job, AudioJob):
        return await process_audio_job_async(job)
    return await process_text_job_async(job)


def _job_label(job: TextJob | AudioJob) -> str:
    """Короткая подпись задания для логов без раскрытия аудио."""
    if isinstance(job, AudioJob):
        return f"audio:{len(job.audio)}b"
    return job.text[:80]


class PipelineQueue:
    """Очереди фраз по комнатам поверх одного фонового цикла событий."""

    def __init__(
        self,
        *,
        processor=process_phrase_job_async,
        max_concurrency: int | None = None,
        room_queue_max: int | None = None,
    ) -> None:
        self._processor = processor
        self._max_concurrency = max(
            1,
            max_concurrency if max_concurrency is not None else settings.ASR_MAX_CONCURRENCY,
        )
        self._room_queue_max = max(
            1,
            room_queue_max if room_queue_max is not None else settings.ROOM_QUEUE_MAX,
        )
        self._queues: dict[int, asyncio.Queue[TextJob | AudioJob]] = {}
        self._workers: dict[int, asyncio.Task] = {}
        self._semaphore: asyncio.Semaphore | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._ready = threading.Event()
        self._stopped = threading.Event()
        self._lock = threading.Lock()

    @property
    def max_concurrency(self) -> int:
        return self._max_concurrency

    @property
    def room_queue_max(self) -> int:
        return self._room_queue_max

    def submit(
        self,
        room_id: int,
        text: str,
        *,
        lang: str | None = None,
        asr_ms: int | None = None,
        started_at: datetime | None = None,
    ) -> concurrent.futures.Future:
        """Поставить фразу в очередь комнаты и сразу вернуть управление.

        Возвращается ``Future``: он завершится сохранённой ``Utterance`` или
        ошибкой. HTTP-вью результат не ждёт; future нужен тестам и логам.
        """
        job = TextJob(
            room_id=room_id,
            text=text,
            lang=lang,
            asr_ms=asr_ms,
            started_at=started_at,
        )
        loop = self._ensure_loop()
        loop.call_soon_threadsafe(self._enqueue, job)
        return job.future

    def submit_audio(
        self,
        room_id: int,
        audio: bytes,
        *,
        started_at: datetime | None = None,
        sync_mode: bool = False,
        stream_id: str = "",
        is_final: bool = True,
    ) -> concurrent.futures.Future:
        """Поставить аудиофразу в очередь, не сохраняя её на диск (F6)."""
        if not isinstance(audio, (bytes, bytearray, memoryview)):
            raise ValueError("Аудио должно быть байтами.")
        payload = bytes(audio)
        if not payload:
            raise ValueError("Аудио фразы пустое.")
        job = AudioJob(
            room_id=room_id,
            audio=payload,
            started_at=started_at,
            sync_mode=sync_mode,
            stream_id=stream_id,
            is_final=is_final,
        )
        loop = self._ensure_loop()
        loop.call_soon_threadsafe(self._enqueue, job)
        return job.future

    def _ensure_loop(self) -> asyncio.AbstractEventLoop:
        with self._lock:
            if self._loop is not None:
                return self._loop
            loop = asyncio.new_event_loop()
            thread = threading.Thread(
                target=self._run_loop,
                args=(loop,),
                daemon=True,
                name="pipeline-queue",
            )
            self._loop = loop
            self._thread = thread
            thread.start()
        if not self._ready.wait(timeout=5):
            raise RuntimeError("Не удалось запустить цикл обработки фраз.")
        return loop

    def _run_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        asyncio.set_event_loop(loop)
        self._semaphore = asyncio.Semaphore(self._max_concurrency)
        self._ready.set()
        try:
            loop.run_until_complete(self._run_forever_in_context())
        finally:
            pending = [task for task in asyncio.all_tasks(loop) if not task.done()]
            for task in pending:
                task.cancel()
            if pending:
                loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
            loop.run_until_complete(loop.shutdown_asyncgens())
            loop.close()

    async def _run_forever_in_context(self) -> None:
        """Ждать вечно, пока очередь не закроют (см. _run_loop)."""
        while not self._stopped.is_set():
            await asyncio.sleep(0.2)

    def _enqueue(self, job: TextJob | AudioJob) -> None:
        """Выполняется в фоновом цикле: создать очередь комнаты или дополнить её."""
        queue = self._queues.get(job.room_id)
        if queue is None:
            queue = asyncio.Queue(maxsize=self._room_queue_max)
            self._queues[job.room_id] = queue
            self._workers[job.room_id] = asyncio.create_task(
                self._worker(job.room_id, queue),
                name=f"pipeline-room-{job.room_id}",
            )

        if queue.full():
            dropped = queue.get_nowait()
            queue.task_done()
            dropped.future.set_exception(
                RoomQueueFullError("Очередь комнаты переполнена: фраза пропущена.")
            )
            logger.warning(
                "phrase queue full: room=%s dropped=%r",
                job.room_id,
                _job_label(dropped),
            )

        queue.put_nowait(job)

    async def _worker(
        self, room_id: int, queue: asyncio.Queue[TextJob | AudioJob]
    ) -> None:
        """Последовательно обрабатывать фразы одной комнаты."""
        assert self._semaphore is not None
        try:
            while True:
                job = await queue.get()
                try:
                    async with self._semaphore:
                        if inspect.iscoroutinefunction(self._processor):
                            result = await self._processor(job)
                        else:
                            # Старые синхронные обработчики и тестовые функции
                            # по-прежнему уходят в пул потоков.
                            result = await asyncio.to_thread(self._processor, job)
                            if inspect.isawaitable(result):
                                result = await result
                    job.future.set_result(result)
                except Exception as exc:  # обработчик не должен убивать воркер
                    if not job.future.done():
                        job.future.set_exception(exc)
                    logger.exception("phrase processing failed: room=%s", room_id)
                finally:
                    queue.task_done()
                    # Не держим последнее задание (и байты аудио) в локальной
                    # переменной, пока воркер ждёт следующую фразу.
                    job = None
        except asyncio.CancelledError:
            raise
        finally:
            self._queues.pop(room_id, None)
            self._workers.pop(room_id, None)

    def close(self) -> None:
        """Остановить фоновый цикл (тесты, завершение процесса)."""
        with self._lock:
            loop = self._loop
            thread = self._thread
            self._loop = None
            self._thread = None
        if loop is None or thread is None:
            return
        # Снимаем флаг: корутина внутри ThreadSensitiveContext завершится сама,
        # и цикл остановится штатно (без «Event loop stopped before Future»).
        self._stopped.set()
        thread.join(timeout=5)
        if thread.is_alive():
            loop.call_soon_threadsafe(loop.stop)
            thread.join(timeout=5)
        self._stopped.clear()

    def wait_for_idle(self, timeout: float = 5) -> None:
        """Дождаться, пока все комнаты опустеют (тесты, диагностика)."""
        loop = self._loop
        if loop is None:
            return
        # Проверяем через фоновый цикл, чтобы не читать asyncio.Queue из чужого
        # потока: join() у каждой очереди дождётся task_done().
        done = threading.Event()
        loop.call_soon_threadsafe(self._wait_queues, done)
        done.wait(timeout)

    def _wait_queues(self, done: threading.Event) -> None:
        async def waiter() -> None:
            try:
                await asyncio.gather(*(queue.join() for queue in self._queues.values()))
            finally:
                done.set()

        asyncio.create_task(waiter())


_default_queue: PipelineQueue | None = None
_default_lock = threading.Lock()


def get_pipeline_queue() -> PipelineQueue:
    """Общая очередь процесса (лениво, чтобы импорт не запускал поток)."""
    global _default_queue
    with _default_lock:
        if _default_queue is None:
            _default_queue = PipelineQueue()
        return _default_queue


def submit_text(
    room_id: int,
    text: str,
    *,
    lang: str | None = None,
    asr_ms: int | None = None,
    started_at: datetime | None = None,
) -> concurrent.futures.Future:
    """Поставить текстовую фразу в общую очередь процесса."""
    return get_pipeline_queue().submit(
        room_id,
        text,
        lang=lang,
        asr_ms=asr_ms,
        started_at=started_at,
    )


def submit_audio(
    room_id: int,
    audio: bytes,
    *,
    started_at: datetime | None = None,
    sync_mode: bool = False,
    stream_id: str = "",
    is_final: bool = True,
) -> concurrent.futures.Future:
    """Поставить аудиофразу в общую очередь процесса (F6)."""
    return get_pipeline_queue().submit_audio(
        room_id,
        audio,
        started_at=started_at,
        sync_mode=sync_mode,
        stream_id=stream_id,
        is_final=is_final,
    )
