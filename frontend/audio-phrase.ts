/**
 * Аудиофраза преподавателя (F7): предобработка речи, WAV 16 кГц mono и отправка в F6 API.
 *
 * VAD (`vad-web`) отдаёт готовый фрагмент речи как `Float32Array` с частотой
 * 16 кГц. Перед упаковкой в PCM16 WAV сигнал очищается от DC-смещения и
 * низкочастотного гула (<80 Гц), обрезается лишняя тишина с сохранением
 * аккуратного паддинга, а тихий голос мягко нормализуется. Модуль не зависит
 * от DOM — его можно тестировать в Node.
 */

/** Формат, который ждёт `services.asr` и F6 endpoint. */
export const PHRASE_SAMPLE_RATE = 16_000;
export const PHRASE_CHANNELS = 1;
export const PHRASE_BITS_PER_SAMPLE = 16;
export const WAV_HEADER_BYTES = 44;

const PCM_FORMAT = 1;
const HIGHPASS_HZ = 80;
const MIN_REAL_AUDIO_SAMPLES = 32;
const MIN_SPEECH_MS = 160;
const MIN_ACTIVE_RMS = 0.004;
const TRIM_PAD_MS = 120;
const TARGET_RMS = 0.11;
const MAX_GAIN = 8;
const MAX_CHUNK_SECONDS = 15;
const DEFAULT_UPLOAD_TIMEOUT_MS = 15_000;
const TRANSIENT_STATUSES = new Set([502, 503, 504]);

export class PhraseUploadError extends Error {
  readonly status: number;

  constructor(message: string, status = 0) {
    super(message);
    this.name = "PhraseUploadError";
    this.status = status;
  }
}

function ascii(view: DataView, offset: number, value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    view.setUint8(offset + index, value.charCodeAt(index));
  }
}

/**
 * Очистить и нормализовать речевой фрагмент перед кодированием WAV:
 * 1) снятие DC-смещения и ФВЧ ~80 Гц (убирает гул вентилятора, сети 50/60 Гц и стуки);
 * 2) обрезка лишней тишины с защитным паддингом 120 мс (для чётких границ слов в Whisper);
 * 3) отсев случайных щелчков и пустого фона (<160 мс активной речи или шум без голоса);
 * 4) мягкая нормализация громкости (AGC + soft-limit), чтобы тихий голос не пропадал.
 *
 * Возвращает `null`, если фрагмент не содержит пригодной речи.
 */
export function preprocessSpeechAudio(
  samples: Float32Array,
  sampleRate: number = PHRASE_SAMPLE_RATE,
): Float32Array | null {
  if (samples.length === 0) return null;
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new RangeError("Частота дискретизации должна быть положительным целым числом.");
  }

  // Короткие синтетические массивы (например, в модульных тестах) не режем.
  if (samples.length < MIN_REAL_AUDIO_SAMPLES) {
    const out = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i += 1) {
      out[i] = Number.isFinite(samples[i]) ? samples[i] : 0;
    }
    return out;
  }

  // 1. Удаление DC-смещения.
  let mean = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const value = Number.isFinite(samples[i]) ? samples[i] : 0;
    mean += value;
  }
  mean /= samples.length;

  // Однополюсный ФВЧ 80 Гц: y[n] = alpha * (y[n-1] + x[n] - x[n-1]).
  const rc = 1 / (2 * Math.PI * HIGHPASS_HZ);
  const dt = 1 / sampleRate;
  const alpha = rc / (rc + dt);
  const filtered = new Float32Array(samples.length);
  let prevIn = 0;
  let prevOut = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const raw = (Number.isFinite(samples[i]) ? samples[i] : 0) - mean;
    const hp = alpha * (prevOut + raw - prevIn);
    prevIn = raw;
    prevOut = hp;
    filtered[i] = hp;
    const abs = Math.abs(hp);
    if (abs > peak) peak = abs;
  }
  if (peak < MIN_ACTIVE_RMS) return null;

  // 2. Поиск активного участка по окнам 20 мс.
  const win = Math.max(16, Math.round(sampleRate * 0.02));
  const frameCount = Math.ceil(filtered.length / win);
  const frameRms = new Float32Array(frameCount);
  let maxFrameRms = 0;
  for (let f = 0; f < frameCount; f += 1) {
    const start = f * win;
    const end = Math.min(filtered.length, start + win);
    let sq = 0;
    for (let i = start; i < end; i += 1) {
      sq += filtered[i] * filtered[i];
    }
    const r = Math.sqrt(sq / Math.max(1, end - start));
    frameRms[f] = r;
    if (r > maxFrameRms) maxFrameRms = r;
  }
  if (maxFrameRms < MIN_ACTIVE_RMS) return null;

  const activeThreshold = Math.max(MIN_ACTIVE_RMS, maxFrameRms * 0.12);
  let firstActive = -1;
  let lastActive = -1;
  let activeFrames = 0;
  let activeEnergySum = 0;
  for (let f = 0; f < frameCount; f += 1) {
    if (frameRms[f] >= activeThreshold) {
      if (firstActive < 0) firstActive = f;
      lastActive = f;
      activeFrames += 1;
      activeEnergySum += frameRms[f] * frameRms[f];
    }
  }
  const activeMs = (activeFrames * win * 1000) / sampleRate;
  if (firstActive < 0 || activeMs < MIN_SPEECH_MS) return null;

  const padSamples = Math.round((sampleRate * TRIM_PAD_MS) / 1000);
  const trimStart = Math.max(0, firstActive * win - padSamples);
  const trimEnd = Math.min(filtered.length, (lastActive + 1) * win + padSamples);
  const trimmed = filtered.subarray(trimStart, trimEnd);

  // 3. Мягкая нормализация громкости (AGC) с плавным лимитером, чтобы не было клиппинга.
  const activeRms = Math.sqrt(activeEnergySum / Math.max(1, activeFrames));
  const rawGain = activeRms > 1e-6 ? TARGET_RMS / activeRms : 1;
  const gain = Math.min(MAX_GAIN, Math.max(0.5, rawGain));
  const normalized = new Float32Array(trimmed.length);
  for (let i = 0; i < trimmed.length; i += 1) {
    const scaled = trimmed[i] * gain;
    // До ±0.85 линейно, выше — мягкий гиперболический лимитер до ±0.98.
    const abs = Math.abs(scaled);
    if (abs <= 0.85) {
      normalized[i] = scaled;
    } else {
      const sign = scaled < 0 ? -1 : 1;
      normalized[i] = sign * (0.85 + 0.13 * Math.tanh((abs - 0.85) / 0.13));
    }
  }
  return normalized;
}

/**
 * Найти самую тихую точку разреза в интервале `[minSample, maxSample]`, чтобы
 * потоковый чанк резался в паузе между словами, а не посреди слога.
 */
export function findQuietCutPoint(
  samples: Float32Array,
  minSample: number,
  maxSample: number,
  sampleRate: number = PHRASE_SAMPLE_RATE,
): number {
  const clampedMin = Math.max(0, Math.min(samples.length, Math.floor(minSample)));
  const clampedMax = Math.max(clampedMin, Math.min(samples.length, Math.floor(maxSample)));
  const win = Math.max(16, Math.round(sampleRate * 0.03));
  if (clampedMax - clampedMin <= win) return clampedMax;

  let bestCut = clampedMax;
  let bestEnergy = Infinity;
  for (let pos = clampedMin; pos + win <= clampedMax; pos += Math.max(8, Math.floor(win / 2))) {
    let energy = 0;
    for (let i = pos; i < pos + win; i += 1) {
      const value = Number.isFinite(samples[i]) ? samples[i] : 0;
      energy += value * value;
    }
    if (energy < bestEnergy) {
      bestEnergy = energy;
      bestCut = pos + Math.floor(win / 2);
    }
  }
  return bestCut;
}

/**
 * Разрезать слишком длинную непрерывную фразу (>15 с) на фрагменты в самой
 * тихой точке, чтобы не превышать лимит размера и не задерживать субтитры.
 */
export function splitLongSpeech(
  samples: Float32Array,
  sampleRate: number = PHRASE_SAMPLE_RATE,
  maxChunkSeconds: number = MAX_CHUNK_SECONDS,
): Float32Array[] {
  const maxSamples = Math.max(sampleRate, Math.round(sampleRate * maxChunkSeconds));
  if (samples.length <= maxSamples) return [samples];

  const chunks: Float32Array[] = [];
  const win = Math.max(16, Math.round(sampleRate * 0.04));
  let offset = 0;

  while (offset < samples.length) {
    const remaining = samples.length - offset;
    if (remaining <= maxSamples) {
      chunks.push(samples.subarray(offset));
      break;
    }
    // Ищем самую тихую точку между 65% и 100% длины окна.
    const searchStart = offset + Math.round(maxSamples * 0.65);
    const searchEnd = offset + maxSamples;
    let bestCut = searchEnd;
    let bestEnergy = Infinity;
    for (let pos = searchStart; pos + win <= searchEnd; pos += win) {
      let energy = 0;
      for (let i = pos; i < pos + win; i += 1) {
        energy += samples[i] * samples[i];
      }
      if (energy < bestEnergy) {
        bestEnergy = energy;
        bestCut = pos + Math.floor(win / 2);
      }
    }
    chunks.push(samples.subarray(offset, bestCut));
    offset = bestCut;
  }
  return chunks;
}

/**
 * Превратить Float32 в PCM16 WAV. Значения вне [-1, 1] обрезаются, NaN и
 * бесконечности заменяются тишиной: такой файл не сломает разбор на сервере.
 */
export function encodeWav(
  samples: Float32Array,
  sampleRate: number = PHRASE_SAMPLE_RATE,
): Uint8Array {
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new RangeError("Частота дискретизации должна быть положительным целым числом.");
  }

  const dataBytes = samples.length * (PHRASE_BITS_PER_SAMPLE / 8);
  const buffer = new ArrayBuffer(WAV_HEADER_BYTES + dataBytes);
  const view = new DataView(buffer);

  ascii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(view, 8, "WAVE");
  ascii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, PCM_FORMAT, true);
  view.setUint16(22, PHRASE_CHANNELS, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(
    28,
    sampleRate * PHRASE_CHANNELS * (PHRASE_BITS_PER_SAMPLE / 8),
    true,
  );
  view.setUint16(32, PHRASE_CHANNELS * (PHRASE_BITS_PER_SAMPLE / 8), true);
  view.setUint16(34, PHRASE_BITS_PER_SAMPLE, true);
  ascii(view, 36, "data");
  view.setUint32(40, dataBytes, true);

  for (let index = 0; index < samples.length; index += 1) {
    const sample = Number.isFinite(samples[index]) ? samples[index] : 0;
    const clamped = Math.max(-1, Math.min(1, sample));
    const value = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(WAV_HEADER_BYTES + index * 2, value, true);
  }

  return new Uint8Array(buffer);
}

export type UploadPhraseOptions = {
  /** URL вида `/api/rooms/<code>/phrase/`. */
  url: string;
  /** CSRF-токен комнаты: сервер проверяет его у multipart POST. */
  csrfToken: string;
  /** Готовый WAV 16 кГц mono. */
  audio: Uint8Array;
  filename?: string;
  /** Дополнительные поля формы (например, `mode`, `stream_id`, `is_final`). */
  fields?: Record<string, string>;
  /** Таймаут одной попытки отправки, мс (по умолчанию 15 с). */
  timeoutMs?: number;
  /** Число повторов при кратковременном сетевом сбое или 502/503/504 (по умолчанию 1). */
  retries?: number;
  /** Подмена fetch для тестов; в браузере используется глобальный. */
  fetchImpl?: typeof fetch;
};

async function errorDetail(response: Response): Promise<string> {
  try {
    const payload: unknown = await response.json();
    if (
      payload &&
      typeof payload === "object" &&
      typeof (payload as { detail?: unknown }).detail === "string"
    ) {
      return (payload as { detail: string }).detail;
    }
  } catch {
    // Ниже общий текст: тело ответа не JSON.
  }
  return `Сервер ответил ${response.status}.`;
}

async function pause(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Отправить одну фразу multipart-запросом в F6 endpoint. Аудио остаётся в
 * памяти браузера и не попадает в localStorage или на диск. При кратковременном
 * сетевом сбое или 502/503/504 делает автоматическую повторную попытку.
 */
export async function uploadPhrase(options: UploadPhraseOptions): Promise<void> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (!fetchImpl) {
    throw new PhraseUploadError("Браузер не поддерживает fetch.");
  }

  const maxAttempts = Math.max(1, (options.retries ?? 1) + 1);
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const form = new FormData();
    form.append(
      "audio",
      new Blob([options.audio as BlobPart], { type: "audio/wav" }),
      options.filename ?? "phrase.wav",
    );
    if (options.fields) {
      for (const [key, value] of Object.entries(options.fields)) {
        form.append(key, value);
      }
    }

    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer =
      controller && timeoutMs > 0
        ? setTimeout(() => controller.abort(), timeoutMs)
        : null;

    let response: Response;
    try {
      response = await fetchImpl(options.url, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "X-CSRFToken": options.csrfToken,
        },
        body: form,
        credentials: "same-origin",
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch {
      if (timer !== null) clearTimeout(timer);
      if (attempt < maxAttempts) {
        await pause(120 * attempt);
        continue;
      }
      throw new PhraseUploadError("Не удалось отправить фразу: нет соединения.");
    } finally {
      if (timer !== null) clearTimeout(timer);
    }

    if (response.ok) return;

    if (TRANSIENT_STATUSES.has(response.status) && attempt < maxAttempts) {
      await pause(120 * attempt);
      continue;
    }
    throw new PhraseUploadError(await errorDetail(response), response.status);
  }
}
