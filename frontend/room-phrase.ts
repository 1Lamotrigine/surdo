/**
 * Показ живой фразы на странице студента (E3): аватар, очередь клипов и
 * субтитры. Модуль тяжёлый (Three.js/VRM), поэтому `room-live.ts` загружает
 * его динамически только при первом событии `utterance`.
 */

import { Avatar, type AvatarStatus } from "./avatar";
import { loadAnimationBundle, pickAnimationClip, type AnimationBundle } from "./animation-clip";
import { AnimationPlayer, animationCrossfadeMs, type AnimationQueueItem } from "./animation-player";
import { ClipPlayer } from "./clip-player";
import { DEFAULT_AVATAR_SPEED, clampSpeed } from "./clip-queue";
import {
  DEFAULT_PLAYBACK_POLICY,
  effectivePlaybackSpeed,
  normalizePlaybackPolicy,
  playbackGapMs,
  type NormalizedPlaybackPolicy,
  type PlaybackPolicy,
} from "./lag-policy";
import {
  PhraseQueue,
  clipRefsFromEvent,
  loadClipQueue,
  type LoadedClip,
  type UtteranceClipRef,
  type UtteranceEvent,
} from "./room-clips";
import {
  SubtitleView,
  alignTokens,
  wordIndexForToken,
  type UtteranceGlosses,
} from "./subtitles";

export const SUBTITLE_HIDE_DELAY_MS = 5_000;

export type RoomPhraseOptions = {
  /** URL VRM-модели; без него остаются субтитры. */
  modelUrl?: string;
  /** Скорость показа 0.6–1.3x (по умолчанию 1). */
  speed?: number;
  /** Через сколько мс скрыть субтитры после завершения показа жестов (по умолчанию 5 с). */
  subtitleHideDelayMs?: number;
  /** Фраза действительно начала показываться (E4: display_started). */
  onDisplayStarted?: (utterance: UtteranceEvent) => void;
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/**
 * Одна сцена на страницу: очередь фраз, загрузка клипов и подсветка слов.
 * Субтитры обновляются сразу, а аватар и клипы догоняют их по мере загрузки.
 */
export class RoomPhrasePlayer {
  private readonly subtitleRoot: HTMLElement;
  private readonly subtitles: SubtitleView;
  private readonly status: HTMLElement | null;
  private readonly avatar: Avatar | null;
  private readonly ready: Promise<void>;
  private readonly queue: PhraseQueue<UtteranceEvent>;
  private readonly baseSpeed: number;
  private readonly subtitleHideDelayMs: number;
  private readonly onDisplayStarted?: (utterance: UtteranceEvent) => void;
  private playbackPolicy: NormalizedPlaybackPolicy = DEFAULT_PLAYBACK_POLICY;
  private player: ClipPlayer | null = null;
  private animationPlayer: AnimationPlayer | null = null;
  private subtitleHideTimer: ReturnType<typeof setTimeout> | null = null;
  private activeStreamId: string | null = null;
  private activeStreamLoaded: LoadedClip[] = [];
  private activeStreamGlosses: UtteranceGlosses | null = null;
  private activeStreamDegraded = false;
  private lastAcceptedSeq = 0;
  private streamAppendChain: Promise<void> = Promise.resolve();
  /** Кэш файлов анимаций: один GLB может содержать несколько жестов (H1). */
  private animationBundles = new Map<string, Promise<AnimationBundle>>();
  /** Идентификаторы моделей для ключа кэша VRMA-анимаций. */
  private modelKeys = new WeakMap<object, string>();
  private modelKeyCounter = 0;
  private activeResolve: (() => void) | null = null;
  private disposed = false;

  constructor(root: HTMLElement, options: RoomPhraseOptions = {}) {
    this.baseSpeed = clampSpeed(options.speed ?? DEFAULT_AVATAR_SPEED);
    this.subtitleHideDelayMs = options.subtitleHideDelayMs ?? SUBTITLE_HIDE_DELAY_MS;
    this.onDisplayStarted = options.onDisplayStarted;
    this.status = root.querySelector<HTMLElement>("[data-room-phrase-status]");

    const avatarStage = root.querySelector<HTMLElement>("[data-room-avatar-stage]");
    const subtitleRoot = root.querySelector<HTMLElement>("[data-room-subtitles]");
    if (!subtitleRoot) {
      throw new Error("Не найден контейнер субтитров комнаты");
    }
    this.subtitleRoot = subtitleRoot;
    this.subtitles = new SubtitleView(subtitleRoot, { size: "large", theme: "dark" });
    this.subtitleRoot.hidden = true;

    if (avatarStage) {
      try {
        this.avatar = new Avatar({
          container: avatarStage,
          framing: avatarStage.hasAttribute("data-avatar-close") ? "close" : undefined,
          onStatus: (state, detail) => this.onAvatarStatus(state, detail),
        });
      } catch {
        this.avatar = null;
      }
      if (this.avatar) {
        this.ready = this.avatar.load(options.modelUrl);
      } else {
        this.ready = Promise.resolve();
        this.setStatus("WebGL недоступен: показываем субтитры.");
      }
    } else {
      this.avatar = null;
      this.ready = Promise.resolve();
      this.setStatus("Область аватара не найдена: показываем субтитры.");
    }

    this.queue = new PhraseQueue((utterance) => this.play(utterance), {
      onError: () => this.setStatus("Не удалось показать фразу."),
    });
  }

  /** Показать распознанный текст сразу, не дожидаясь глосс. */
  showAsrText(text: string): void {
    if (!text.trim()) return;
    this.cancelSubtitleHide();
    const utterance: UtteranceGlosses = { text, tokens: [] };
    this.subtitles.applyStyles({ size: "large", theme: "dark" });
    this.subtitles.render(utterance, alignTokens(utterance));
    this.subtitleRoot.hidden = false;
  }

  /** Поставить фразу в очередь; повторы по `seq` отбрасываются.
   *
   * В синхронном потоковом режиме, если пришёл следующий чанк той же речи
   * (`stream.id`), его клипы догружаются параллельно и бесшовно докидываются
   * прямо в активный `ClipPlayer` без остановки и сброса позы аватара.
   */
  enqueue(utterance: UtteranceEvent): boolean {
    if (this.disposed) return false;
    if (!Number.isFinite(utterance.seq) || utterance.seq <= this.lastAcceptedSeq) {
      return false;
    }

    const streamId = utterance.stream?.id;
    const refs = clipRefsFromEvent(utterance);
    const allLandmarks = refs.length > 0 && refs.every((ref) => ref.format !== "animation");

    if (
      streamId &&
      this.activeStreamId === streamId &&
      this.player !== null &&
      this.queue.pending === 0 &&
      allLandmarks
    ) {
      this.lastAcceptedSeq = utterance.seq;
      this.cancelSubtitleHide();
      this.streamAppendChain = this.streamAppendChain
        .then(() => this.appendStreamChunk(utterance, streamId))
        .catch(() => undefined);
      return true;
    }

    const accepted = this.queue.enqueue(utterance);
    if (accepted) {
      this.lastAcceptedSeq = utterance.seq;
      this.cancelSubtitleHide();
    }
    return accepted;
  }

  /**
   * Применить политику догона к текущей и следующим фразам (F8).
   *
   * Событие `playback` приходит после `display_started`, когда фраза уже
   * играет: скорость и паузу меняем на ходу, не начиная очередь заново.
   * Сжатие уже показанного текста невозможно, но следующая фраза будет
   * обработана сервером с учётом нового отставания.
   */
  setPlaybackPolicy(policy: PlaybackPolicy): void {
    const normalized = normalizePlaybackPolicy(policy);
    this.playbackPolicy = normalized;
    const speed = effectivePlaybackSpeed(this.baseSpeed, normalized);
    this.player?.setSpeed(speed);
    this.player?.setGapMs(playbackGapMs(normalized));
    this.animationPlayer?.setSpeed(speed);
  }

  /** Дождаться конца очереди (диагностика и тесты). */
  waitForIdle(): Promise<void> {
    return this.queue.waitForIdle();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelSubtitleHide();
    this.queue.stop();
    this.activeResolve?.();
    this.activeResolve = null;
    this.player?.dispose();
    this.player = null;
    this.animationPlayer?.dispose();
    this.animationPlayer = null;
    this.animationBundles.clear();
    this.avatar?.dispose();
  }

  private setStatus(text: string): void {
    if (this.status) this.status.textContent = text;
  }

  private onAvatarStatus(state: AvatarStatus, detail?: string): void {
    if (state === "loading") {
      this.setStatus("Загрузка аватара…");
    } else if (state === "error") {
      this.setStatus(
        detail ? `Аватар недоступен: ${detail}. Показываем субтитры.` : "Аватар недоступен.",
      );
    } else if (this.avatar?.model) {
      this.setStatus("Аватар готов.");
    } else {
      this.setStatus("Аватар не настроен: показываем субтитры.");
    }
  }

  private cancelSubtitleHide(): void {
    if (this.subtitleHideTimer !== null) {
      globalThis.clearTimeout(this.subtitleHideTimer);
      this.subtitleHideTimer = null;
    }
  }

  private scheduleSubtitleHide(): void {
    this.cancelSubtitleHide();
    if (this.disposed || this.queue.pending > 0) return;
    if (!Number.isFinite(this.subtitleHideDelayMs) || this.subtitleHideDelayMs <= 0) return;
    this.subtitleHideTimer = globalThis.setTimeout(() => {
      this.subtitleHideTimer = null;
      if (this.disposed || this.queue.pending > 0 || this.activeResolve !== null) return;
      this.subtitles.clear();
      this.subtitleRoot.hidden = true;
      if (this.avatar?.model) this.setStatus("Аватар готов.");
    }, this.subtitleHideDelayMs);
  }

  private renderSubtitles(utterance: UtteranceEvent): void {
    this.cancelSubtitleHide();
    const glosses: UtteranceGlosses = {
      ...utterance.glosses,
      text: utterance.glosses?.text || utterance.text,
    };
    this.subtitles.applyStyles({
      size: "large",
      theme: "dark",
      degraded: utterance.degraded,
    });
    this.subtitles.render(glosses, alignTokens(glosses));
    this.subtitleRoot.hidden = false;
  }

  private async play(utterance: UtteranceEvent): Promise<void> {
    if (this.disposed) return;

    this.playbackPolicy = normalizePlaybackPolicy(
      utterance.playback ?? this.playbackPolicy,
    );

    // Текст и слова появляются сразу; клипы и аватар могут догружаться.
    // С этого момента фраза считается показанной: очередь уже доиграла
    // предыдущие фразы, поэтому задержка отражает реальное отставание (E4).
    this.renderSubtitles(utterance);
    this.onDisplayStarted?.(utterance);
    this.setStatus(utterance.degraded ? "Фраза показана только субтитрами." : "Загрузка клипов…");

    const refs = clipRefsFromEvent(utterance);
    await this.ready;
    if (this.disposed) return;
    const vrm = this.avatar?.model ?? null;
    if (!refs.length) {
      await this.playSubtitlesOnly([]);
      this.scheduleSubtitleHide();
      return;
    }
    // Проигрываем соседние клипы одного формата вместе, сохраняя порядок слов.
    for (let i = 0; i < refs.length && !this.disposed;) {
      let end = i + 1;
      while (end < refs.length && refs[end].format === refs[i].format) end++;
      const group = refs.slice(i, end);
      i = end;
      if (group[0].format === "animation") {
        if (vrm) await this.playAnimations(vrm, utterance, group);
        else await this.playAnimationSubtitlesOnly(utterance, group);
        continue;
      }
      const loaded = await loadClipQueue({ ...utterance, clips: group }, {
        onError: () => this.setStatus("Часть клипов недоступна."),
      });
      if (this.disposed) return;
      if (!loaded.length) continue;
      this.setStatus("Показ фразы…");
      if (vrm) await this.playClips(vrm, loaded, utterance);
      else await this.playSubtitlesOnly(loaded);
    }
    this.subtitles.highlight(-1);
    this.scheduleSubtitleHide();
  }

  private async appendStreamChunk(utterance: UtteranceEvent, streamId: string): Promise<void> {
    if (this.disposed) return;
    const loaded = await loadClipQueue(utterance, {
      onError: () => this.setStatus("Часть клипов недоступна."),
    });
    if (this.disposed) return;

    if (
      this.player &&
      this.activeStreamId === streamId &&
      this.activeStreamGlosses &&
      loaded.length > 0
    ) {
      const prevTokens = this.activeStreamGlosses.tokens ?? [];
      const nextTokens = utterance.glosses?.tokens ?? [];
      const nextText = (utterance.glosses?.text || utterance.text || "").trim();
      const mergedText = [this.activeStreamGlosses.text, nextText].filter(Boolean).join(" ");
      const mergedGlosses: UtteranceGlosses = {
        ...this.activeStreamGlosses,
        text: mergedText,
        tokens: [...prevTokens, ...nextTokens],
      };
      const mergedWords = alignTokens(mergedGlosses);
      const tokenOffset = prevTokens.length;
      const shiftedLoaded: LoadedClip[] = loaded.map((item) => ({
        ...item,
        wordIndex: wordIndexForToken(mergedWords, item.ref.token_index + tokenOffset),
      }));

      const prevHighlight = this.subtitles.active;
      this.activeStreamGlosses = mergedGlosses;
      this.activeStreamDegraded = this.activeStreamDegraded && utterance.degraded;
      this.subtitles.applyStyles({
        size: "large",
        theme: "dark",
        degraded: this.activeStreamDegraded,
      });
      this.subtitles.render(mergedGlosses, mergedWords);
      if (prevHighlight >= 0) this.subtitles.highlight(prevHighlight);
      this.subtitleRoot.hidden = false;

      this.activeStreamLoaded.push(...shiftedLoaded);
      this.player.appendClips(shiftedLoaded.map((item) => item.clip));
      this.onDisplayStarted?.(utterance);
      return;
    }

    // Если плеер успел доиграть предыдущий чанк до загрузки клипов — играем
    // этот чанк сразу как следующую фразу очереди, ничего не теряя.
    this.queue.enqueue(utterance);
  }

  private async playClips(
    vrm: NonNullable<Avatar["model"]>,
    loaded: LoadedClip[],
    utterance: UtteranceEvent,
  ): Promise<void> {
    const clips = loaded.map((item) => item.clip);
    const policy = this.playbackPolicy;
    const streamId = utterance.stream?.id ?? null;
    const activeLoaded = [...loaded];

    if (streamId) {
      this.activeStreamId = streamId;
      this.activeStreamLoaded = activeLoaded;
      this.activeStreamGlosses = {
        ...utterance.glosses,
        text: utterance.glosses?.text || utterance.text,
      };
      this.activeStreamDegraded = utterance.degraded;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        this.activeResolve = null;
        if (this.activeStreamId === streamId) {
          this.activeStreamId = null;
          this.activeStreamLoaded = [];
          this.activeStreamGlosses = null;
        }
        this.player?.dispose();
        this.player = null;
        resolve();
      };
      this.activeResolve = done;

      const player = new ClipPlayer(vrm, {
        speed: effectivePlaybackSpeed(this.baseSpeed, policy),
        gapMs: playbackGapMs(policy),
        mode: "phrase",
        onClip: (index) => {
          this.subtitles.highlight(activeLoaded[index]?.wordIndex ?? -1);
        },
        onEnd: done,
      });
      this.player = player;
      player.loadQueue(clips);
      this.subtitles.highlight(activeLoaded[0]?.wordIndex ?? -1);
      player.start();
    });
  }

  /** Загрузить файл анимации один раз, даже если из него идут разные жесты. */
  private loadAnimation(url: string, vrm: Avatar["model"]): Promise<AnimationBundle> {
    // VRMA разворачивается под конкретную модель, поэтому кэш ключуется парой
    // «URL + модель»: при смене VRM старые бандлы не переиспользуются.
    const key = vrm ? `${url}#${this.modelKey(vrm)}` : url;
    let pending = this.animationBundles.get(key);
    if (!pending) {
      pending = loadAnimationBundle(url, { vrm });
      this.animationBundles.set(key, pending);
      pending.catch(() => this.animationBundles.delete(key));
    }
    return pending;
  }

  /** Идентификатор модели для ключа кэша анимаций (VRMA зависит от неё). */
  private modelKey(vrm: NonNullable<Avatar["model"]>): string {
    let key = this.modelKeys.get(vrm);
    if (!key) {
      key = `vrm-${++this.modelKeyCounter}`;
      this.modelKeys.set(vrm, key);
    }
    return key;
  }

  /** Показать фразу из готовых анимаций (H1) через `AnimationMixer`. */
  private async playAnimations(
    vrm: NonNullable<Avatar["model"]>,
    utterance: UtteranceEvent,
    refs: UtteranceClipRef[],
  ): Promise<void> {
    const words = alignTokens(utterance.glosses);
    const items: (AnimationQueueItem | null)[] = await Promise.all(
      refs.map(async (ref) => {
        try {
          const bundle = await this.loadAnimation(ref.url, vrm);
          const clip = pickAnimationClip(bundle, ref.animation_name);
          if (!clip) {
            this.setStatus(
              `Анимация «${ref.animation_name ?? ""}» не найдена в файле — субтитры.`,
            );
            return null;
          }
          return {
            clip,
            wordIndex: wordIndexForToken(words, ref.token_index),
          };
        } catch {
          this.setStatus("Часть анимаций недоступна — показываем субтитры.");
          return null;
        }
      }),
    );
    const queue = items.filter((item): item is AnimationQueueItem => item !== null);
    if (queue.length === 0) {
      await this.playAnimationSubtitlesOnly(utterance, refs);
      return;
    }

    const speed = effectivePlaybackSpeed(this.baseSpeed, this.playbackPolicy);
    const shortestMs = Math.min(...queue.map((item) => item.clip.duration * 1000));
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        this.activeResolve = null;
        this.animationPlayer?.dispose();
        this.animationPlayer = null;
        resolve();
      };
      this.activeResolve = done;

      const player = new AnimationPlayer(vrm, {
        speed,
        crossfadeMs: animationCrossfadeMs(200, shortestMs),
        onClip: (index) => this.subtitles.highlight(queue[index]?.wordIndex ?? -1),
        onEnd: done,
      });
      this.animationPlayer = player;
      player.loadQueue(queue);
      this.subtitles.highlight(queue[0]?.wordIndex ?? -1);
      player.start();
    });
  }

  /** Без VRM подсвечиваем слова по длительности анимаций. */
  private async playAnimationSubtitlesOnly(
    utterance: UtteranceEvent,
    refs: UtteranceClipRef[],
  ): Promise<void> {
    const words = alignTokens(utterance.glosses);
    const speed = effectivePlaybackSpeed(this.baseSpeed, this.playbackPolicy);
    for (const ref of refs) {
      if (this.disposed) return;
      this.subtitles.highlight(wordIndexForToken(words, ref.token_index));
      const duration = ref.duration_ms && ref.duration_ms > 0 ? ref.duration_ms : 1000;
      await delay(Math.max(200, duration / speed));
    }
    this.subtitles.highlight(-1);
  }

  /** Без VRM или клипов подсвечиваем слова по длительности клипов. */
  private async playSubtitlesOnly(loaded: LoadedClip[]): Promise<void> {
    if (loaded.length === 0) {
      this.setStatus("Клипы не найдены: фраза показана субтитрами.");
      await delay(1500);
      return;
    }
    const speed = effectivePlaybackSpeed(this.baseSpeed, this.playbackPolicy);
    for (const item of loaded) {
      if (this.disposed) return;
      this.subtitles.highlight(item.wordIndex);
      const seconds = item.clip.frames / Math.max(item.clip.fps, 1);
      await delay(Math.max(200, (seconds * 1000) / speed));
    }
    this.subtitles.highlight(-1);
  }
}

/** Создать сцену по разметке страницы студента. */
export function createRoomPhrasePlayer(
  root: HTMLElement,
  options: Pick<RoomPhraseOptions, "onDisplayStarted"> = {},
): RoomPhrasePlayer {
  const modelUrl = root.dataset.avatarModelUrl || undefined;
  const speed = Number(root.dataset.avatarSpeed ?? DEFAULT_AVATAR_SPEED);
  return new RoomPhrasePlayer(root, {
    modelUrl,
    speed: Number.isFinite(speed) ? speed : undefined,
    onDisplayStarted: options.onDisplayStarted,
  });
}
