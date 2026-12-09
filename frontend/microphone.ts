/**
 * Микрофон преподавателя с VAD в браузере (F7) + синхронный потоковый режим.
 *
 * `vad-web` держит модель Silero VAD в Web Worker и отдаёт:
 * - `onSpeechOngoing` раз в ~1 с прямо во время непрерывной речи (используется
 *   в синхронном режиме, чтобы отправлять части речи каждые ~1.8 с, пока
 *   преподаватель продолжает говорить);
 * - `onSpeechAvailable` по окончании речи (отправляет оставшийся хвост в
 *   синхронном режиме или целую фразу в фразовом режиме).
 *
 * Отправка идёт последовательно, чтобы сервер и аватар получали части речи
 * строго в порядке произнесения. Текстовая форма рядом остаётся запасным
 * режимом (FR-7).
 */

import {
  encodeWav,
  findQuietCutPoint,
  preprocessSpeechAudio,
  splitLongSpeech,
  uploadPhrase,
  type UploadPhraseOptions,
} from "./audio-phrase";

export type SpeechData = {
  audioData: Float32Array;
  sampleRate: number;
  startTime: number;
  endTime: number;
};

export type MicrophoneMode = "sync" | "phrase";

export type VadHandlers = {
  onSpeechStart?: () => void;
  onSpeechEnd?: () => void;
  onSpeechOngoing?: (data: SpeechData) => void;
  onSpeechAvailable?: (data: SpeechData) => void;
};

export type VadDispose = () => Promise<void>;
export type VadRecorder = (handlers: VadHandlers) => Promise<VadDispose>;

export type MicrophoneSetupOptions = {
  /** URL F6 endpoint для комнаты. */
  phraseUrl: string;
  /** CSRF-токен страницы панели. */
  csrfToken: string;
  /** Режим работы: `"sync"` (потоковый, по умолчанию) или `"phrase"` (по паузам). */
  mode?: MicrophoneMode;
  /** Целевая длина чанка в синхронном режиме, мс (по умолчанию 1.8 с). */
  streamChunkMs?: number;
  /** Перекрытие на стыке потоковых чанков, мс (по умолчанию 160 мс). */
  streamOverlapMs?: number;
  /** Таймаут автовыключения при тишине, мс (по умолчанию 5 с; <=0 отключает). */
  idleTimeoutMs?: number;
  /** Подмена VAD в тестах. */
  loadRecorder?: () => Promise<VadRecorder>;
  /** Подмена отправки в тестах. */
  upload?: (options: UploadPhraseOptions) => Promise<void>;
  fetchImpl?: typeof fetch;
};

export type MicrophoneElements = {
  panel: HTMLElement | null;
  toggle: HTMLButtonElement | null;
  status: HTMLElement | null;
  count: HTMLElement | null;
  modeSync?: HTMLButtonElement | null;
  modePhrase?: HTMLButtonElement | null;
  modeHint?: HTMLElement | null;
};

type StatusState = "idle" | "loading" | "listening" | "speech" | "uploading" | "error";

export const DEFAULT_IDLE_TIMEOUT_MS = 5_000;
export const DEFAULT_STREAM_CHUNK_MS = 1_800;
export const DEFAULT_STREAM_OVERLAP_MS = 160;
const STATUS_IDLE = "Микрофон выключен. Можно ввести фразу текстом.";
const HINT_SYNC =
  "Синхронный режим: переводит и показывает жесты прямо во время речи, не дожидаясь конца фразы.";
const HINT_PHRASE =
  "Фразовый режим: отправляет предложение целиком после паузы (удобно для длинных терминов).";

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Понятные подсказки вместо технических имён ошибок браузера. Остальные
 * сообщения (например, от VAD или API) показываем как есть.
 */
export function microphoneErrorMessage(error: unknown): string {
  const raw = errorText(error).trim();
  const name =
    error && typeof error === "object" && "name" in error
      ? String((error as { name?: unknown }).name)
      : "";

  if (name === "NotAllowedError" || /permission|denied|запрещ/i.test(raw)) {
    return "Доступ к микрофону запрещён. Разрешите его в настройках браузера.";
  }
  if (name === "NotFoundError" || /no microphone|not found|не найден/i.test(raw)) {
    return "Микрофон не найден. Проверьте подключение.";
  }
  if (name === "NotReadableError" || /could not start|занят/i.test(raw)) {
    return "Микрофон занят другим приложением.";
  }
  if (/secure context|audioworklet|https/i.test(raw)) {
    return "Микрофон работает только по HTTPS или на localhost.";
  }
  return raw || "Не удалось включить микрофон.";
}

async function loadVadRecorder(): Promise<VadRecorder> {
  const { recordAudio } = await import("vad-web");
  return recordAudio;
}

/** Проверить браузер до загрузки тяжёлого VAD-модуля. */
export function microphoneSupportError(): string | null {
  if (typeof navigator === "undefined") {
    return "Браузер не поддерживает запись с микрофона.";
  }
  if (typeof window !== "undefined" && window.isSecureContext === false) {
    return "Микрофон работает только по HTTPS или на localhost.";
  }
  if (typeof AudioWorkletNode === "undefined") {
    return "Браузер не поддерживает AudioWorklet: обновите Chrome, Edge или Safari.";
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    return "Браузер не поддерживает запись с микрофона.";
  }
  return null;
}

/**
 * Состояние и действия панели микрофона. Не читает DOM самостоятельно:
 * `setupMicrophone` находит элементы и передаёт их сюда.
 */
export class MicrophoneController {
  private readonly elements: MicrophoneElements;
  private readonly options: MicrophoneSetupOptions;
  private readonly upload: (options: UploadPhraseOptions) => Promise<void>;
  private recorder: VadDispose | null = null;
  private uploadChain: Promise<void> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private mode: MicrophoneMode;
  private streamSeq = 0;
  private currentStreamId: string | null = null;
  private streamCursor = 0;
  private streamChunkIndex = 0;
  private runToken = 0;
  private starting = false;
  private active = false;
  private speechActive = false;
  private autoStoppedByIdle = false;
  private disabled = false;
  private disposed = false;
  private pendingUploads = 0;
  private sentPhrases = 0;
  private lastError = "";

  constructor(elements: MicrophoneElements, options: MicrophoneSetupOptions) {
    this.elements = elements;
    this.options = options;
    this.upload = options.upload ?? uploadPhrase;
    this.mode = options.mode ?? "sync";
    // Разметка закрытой комнаты уже отключает кнопку — не включаем её обратно.
    this.disabled = elements.toggle?.disabled ?? false;
    if (this.disabled) this.lastError = "Комната закрыта: микрофон недоступен.";
    this.render();
  }

  get isActive(): boolean {
    return this.active;
  }

  get isStarting(): boolean {
    return this.starting;
  }

  get pending(): number {
    return this.pendingUploads;
  }

  get currentMode(): MicrophoneMode {
    return this.mode;
  }

  /** Переключить режим «синхронный / по фразам» (работает и на ходу). */
  setMode(mode: MicrophoneMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.render();
  }

  async start(): Promise<void> {
    if (this.disposed || this.disabled || this.active || this.starting) return;
    // В тестах и при подменённом VAD проверку браузера пропускаем.
    if (!this.options.loadRecorder) {
      const supportError = microphoneSupportError();
      if (supportError) {
        this.lastError = supportError;
        this.render();
        return;
      }
    }
    const token = ++this.runToken;
    this.starting = true;
    this.autoStoppedByIdle = false;
    this.lastError = "";
    this.resetStreamState();
    this.render();

    try {
      const loadRecorder = this.options.loadRecorder ?? loadVadRecorder;
      const recorder = await loadRecorder();
      if (token !== this.runToken || this.disposed) return;

      const dispose = await recorder({
        onSpeechStart: () => this.onSpeechStart(),
        onSpeechEnd: () => this.onSpeechEnd(),
        onSpeechOngoing: (data) => this.onSpeechOngoing(data),
        onSpeechAvailable: (data) => this.onSpeechAvailable(data),
      });
      if (token !== this.runToken || this.disposed) {
        await dispose();
        return;
      }
      this.recorder = dispose;
      this.active = true;
      this.speechActive = false;
      this.resetIdleTimer();
    } catch (error) {
      if (token === this.runToken && !this.disposed) {
        this.lastError = microphoneErrorMessage(error);
      }
    } finally {
      if (token === this.runToken) {
        this.starting = false;
        this.render();
      }
    }
  }

  async stop(reason: "manual" | "idle" = "manual"): Promise<void> {
    this.clearIdleTimer();
    this.autoStoppedByIdle = reason === "idle";
    if (this.disposed && !this.recorder) {
      this.active = false;
      this.starting = false;
      this.render();
      return;
    }
    this.runToken += 1;
    this.starting = false;
    const recorder = this.recorder;
    this.recorder = null;
    this.active = false;
    this.speechActive = false;
    this.render();

    if (!recorder) return;
    try {
      await recorder();
    } catch (error) {
      this.lastError = `Не удалось корректно остановить микрофон: ${errorText(error)}`;
    }
    this.resetStreamState();
    this.render();
  }

  /** Комнату закрыли: выключить запись и больше не включать. */
  disable(message = "Комната закрыта: микрофон недоступен."): void {
    this.disabled = true;
    this.lastError = message;
    if (this.elements.toggle) this.elements.toggle.disabled = true;
    void this.stop();
    this.render();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.disabled = true;
    await this.stop();
    // Дождаться уже поставленных в очередь отправок перед уходом со страницы;
    // новая запись после dispose не начинается.
    await this.uploadChain.catch(() => undefined);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      globalThis.clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    if (this.disposed || !this.active || this.speechActive) return;
    const timeoutMs = this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return;
    this.idleTimer = globalThis.setTimeout(() => {
      this.idleTimer = null;
      if (!this.disposed && this.active && !this.speechActive) {
        void this.stop("idle");
      }
    }, timeoutMs);
  }

  private resetStreamState(): void {
    this.currentStreamId = null;
    this.streamCursor = 0;
    this.streamChunkIndex = 0;
  }

  private ensureStreamId(): string {
    if (!this.currentStreamId) {
      this.streamSeq += 1;
      this.currentStreamId = `s${Date.now().toString(36)}-${this.streamSeq}`;
      this.streamCursor = 0;
      this.streamChunkIndex = 0;
    }
    return this.currentStreamId;
  }

  private onSpeechStart(): void {
    if (this.disposed) return;
    this.speechActive = true;
    this.clearIdleTimer();
    this.lastError = "";
    this.resetStreamState();
    if (this.mode === "sync") {
      this.ensureStreamId();
    }
    this.render();
  }

  private onSpeechEnd(): void {
    if (this.disposed) return;
    this.speechActive = false;
    this.resetIdleTimer();
    this.render();
  }

  /**
   * Синхронный режим: вызывается ~раз в секунду, пока человек говорит без пауз.
   * Как только накопилось >= 1.8 с новых сэмплов, режем по самой тихой точке
   * между словами и сразу отправляем на сервер — аватар начинает перевод
   * параллельно с продолжением речи.
   */
  private onSpeechOngoing(data: SpeechData): void {
    if (this.disposed || this.disabled || this.mode !== "sync") return;
    if (data.audioData.length === 0 || !Number.isInteger(data.sampleRate) || data.sampleRate <= 0) {
      return;
    }
    this.speechActive = true;
    this.clearIdleTimer();

    const chunkMs = this.options.streamChunkMs ?? DEFAULT_STREAM_CHUNK_MS;
    const overlapMs = this.options.streamOverlapMs ?? DEFAULT_STREAM_OVERLAP_MS;
    const minChunkSamples = Math.max(
      Math.round(data.sampleRate * 0.8),
      Math.round((data.sampleRate * chunkMs) / 1000),
    );
    const overlapSamples = Math.max(0, Math.round((data.sampleRate * overlapMs) / 1000));

    // Защита от сброса буфера VAD: если новый буфер короче курсора, начинаем новый поток.
    if (data.audioData.length < this.streamCursor) {
      this.resetStreamState();
    }

    const available = data.audioData.length - this.streamCursor;
    if (available < minChunkSamples) return;

    const streamId = this.ensureStreamId();
    const minCut = this.streamCursor + Math.round(minChunkSamples * 0.65);
    const cutPoint = findQuietCutPoint(data.audioData, minCut, data.audioData.length, data.sampleRate);
    const sliceStart = this.streamCursor > 0 ? Math.max(0, this.streamCursor - overlapSamples) : 0;
    const slice = data.audioData.subarray(sliceStart, cutPoint);

    this.streamCursor = cutPoint;
    const chunkIndex = this.streamChunkIndex;
    this.streamChunkIndex += 1;

    this.enqueueAudioSamples(slice, data.sampleRate, {
      mode: "sync",
      stream_id: streamId,
      chunk_index: String(chunkIndex),
      is_final: "0",
    });
  }

  private onSpeechAvailable(data: SpeechData): void {
    if (this.disposed || this.disabled || data.audioData.length === 0) return;
    this.speechActive = false;
    this.resetIdleTimer();

    const overlapMs = this.options.streamOverlapMs ?? DEFAULT_STREAM_OVERLAP_MS;
    const overlapSamples = Math.max(0, Math.round((data.sampleRate * overlapMs) / 1000));

    let samples = data.audioData;
    let fields: Record<string, string> | undefined;

    if (this.mode === "sync" && this.currentStreamId && this.streamCursor > 0) {
      const start =
        this.streamCursor < data.audioData.length
          ? Math.max(0, this.streamCursor - overlapSamples)
          : data.audioData.length;
      samples = data.audioData.subarray(start);
      fields = {
        mode: "sync",
        stream_id: this.currentStreamId,
        chunk_index: String(this.streamChunkIndex),
        is_final: "1",
      };
    } else if (this.mode === "sync") {
      // Короткая фраза закончилась быстрее первого тика onSpeechOngoing.
      const streamId = this.ensureStreamId();
      fields = {
        mode: "sync",
        stream_id: streamId,
        chunk_index: "0",
        is_final: "1",
      };
    }

    this.resetStreamState();
    if (samples.length === 0) {
      this.render();
      return;
    }

    this.enqueueAudioSamples(samples, data.sampleRate, fields);
  }

  private enqueueAudioSamples(
    samples: Float32Array,
    sampleRate: number,
    fields?: Record<string, string>,
  ): void {
    let wavChunks: Uint8Array[];
    try {
      const cleaned = preprocessSpeechAudio(samples, sampleRate);
      if (!cleaned) {
        this.render();
        return;
      }
      const segments = splitLongSpeech(cleaned, sampleRate);
      wavChunks = segments.map((segment) => encodeWav(segment, sampleRate));
    } catch (error) {
      this.lastError = `Не удалось упаковать фразу: ${errorText(error)}`;
      this.render();
      return;
    }

    for (let i = 0; i < wavChunks.length; i += 1) {
      const wav = wavChunks[i];
      const suffix = wavChunks.length > 1 ? `-p${i + 1}` : "";
      const chunkFields = fields
        ? {
            ...fields,
            ...(wavChunks.length > 1 && i < wavChunks.length - 1 ? { is_final: "0" } : {}),
          }
        : undefined;
      this.pendingUploads += 1;
      this.render();
      const task = this.uploadChain.then(async () => {
        if (this.disposed) return;
        await this.upload({
          url: this.options.phraseUrl,
          csrfToken: this.options.csrfToken,
          audio: wav,
          filename: `phrase-${Date.now()}${suffix}.wav`,
          ...(chunkFields ? { fields: chunkFields } : {}),
          fetchImpl: this.options.fetchImpl,
        });
      });
      this.uploadChain = task
        .then(() => {
          this.sentPhrases += 1;
          this.lastError = "";
        })
        .catch((error: unknown) => {
          this.lastError = `Не удалось отправить фразу: ${errorText(error)}`;
        })
        .finally(() => {
          this.pendingUploads = Math.max(0, this.pendingUploads - 1);
          this.render();
        });
    }
  }

  private statusView(): { state: StatusState; text: string } {
    if (this.starting) {
      return { state: "loading", text: "Запрашиваем доступ к микрофону…" };
    }
    if (this.lastError) {
      return {
        state: "error",
        text: this.active
          ? `Микрофон работает. ${this.lastError}`
          : this.lastError,
      };
    }
    if (this.speechActive && this.mode === "sync") {
      return {
        state: "speech",
        text:
          this.streamChunkIndex > 0
            ? `Слышу речь — перевожу синхронно (отправлено частей: ${this.streamChunkIndex})…`
            : "Слышу речь…",
      };
    }
    if (this.pendingUploads > 0) {
      return {
        state: "uploading",
        text: this.active
          ? `Отправляем фраз: ${this.pendingUploads}. Можно продолжать говорить.`
          : `Микрофон выключен. Отправляем оставшиеся фразы: ${this.pendingUploads}.`,
      };
    }
    if (this.speechActive) {
      return { state: "speech", text: "Слышу речь…" };
    }
    if (this.active) {
      return {
        state: "listening",
        text:
          this.mode === "sync"
            ? "Слушаю в синхронном режиме. Говорите свободно — перевод пойдёт сразу."
            : "Слушаю. Скажите фразу и сделайте паузу.",
      };
    }
    if (this.disabled) {
      return { state: "idle", text: "Микрофон недоступен." };
    }
    if (this.autoStoppedByIdle) {
      return {
        state: "idle",
        text:
          this.sentPhrases > 0
            ? `Микрофон выключен после 5 с тишины. Отправлено фраз: ${this.sentPhrases}.`
            : "Микрофон автоматически выключен после 5 с тишины.",
      };
    }
    if (this.sentPhrases > 0) {
      return {
        state: "idle",
        text: `Микрофон выключен. Отправлено фраз: ${this.sentPhrases}.`,
      };
    }
    return { state: "idle", text: STATUS_IDLE };
  }

  private render(): void {
    const { panel, toggle, status, count, modeSync, modePhrase, modeHint } = this.elements;
    const view = this.statusView();

    if (panel) {
      panel.dataset.state = view.state;
      panel.dataset.mode = this.mode;
    }
    if (status) {
      status.dataset.state = view.state;
      status.textContent = view.text;
    }
    if (toggle) {
      toggle.disabled = this.disabled || this.starting;
      toggle.textContent = this.starting
        ? "Включаем…"
        : this.active
          ? "Остановить микрофон"
          : "Включить микрофон";
      toggle.setAttribute("aria-pressed", String(this.active));
    }
    if (modeSync) {
      modeSync.setAttribute("aria-pressed", String(this.mode === "sync"));
    }
    if (modePhrase) {
      modePhrase.setAttribute("aria-pressed", String(this.mode === "phrase"));
    }
    if (modeHint) {
      modeHint.textContent = this.mode === "sync" ? HINT_SYNC : HINT_PHRASE;
    }
    if (count) {
      const pending = this.pendingUploads > 0 ? ` · в очереди: ${this.pendingUploads}` : "";
      count.textContent =
        this.sentPhrases > 0 || this.pendingUploads > 0
          ? `Отправлено фраз: ${this.sentPhrases}${pending}`
          : "";
      count.hidden = count.textContent.length === 0;
    }
  }
}

/** Найти разметку микрофона в панели преподавателя и включить обработчики. */
export function setupMicrophone(
  root: HTMLElement,
  options: MicrophoneSetupOptions,
): MicrophoneController {
  const toggle = root.querySelector<HTMLButtonElement>("[data-mic-toggle]");
  const modeSync = root.querySelector<HTMLButtonElement>("[data-mic-mode='sync']");
  const modePhrase = root.querySelector<HTMLButtonElement>("[data-mic-mode='phrase']");
  const controller = new MicrophoneController(
    {
      panel: root,
      toggle,
      status: root.querySelector<HTMLElement>("[data-mic-status]"),
      count: root.querySelector<HTMLElement>("[data-mic-count]"),
      modeSync,
      modePhrase,
      modeHint: root.querySelector<HTMLElement>("[data-mic-mode-hint]"),
    },
    options,
  );

  toggle?.addEventListener("click", () => {
    if (controller.isActive || controller.isStarting) {
      void controller.stop();
    } else {
      void controller.start();
    }
  });
  modeSync?.addEventListener("click", () => controller.setMode("sync"));
  modePhrase?.addEventListener("click", () => controller.setMode("phrase"));
  return controller;
}
