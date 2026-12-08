import type { HolisticDetector } from "./holistic";
import type { Features, SignCandidate, SignReference } from "./sign-recognition";
import { drawSkeleton, type HolisticFrame } from "./skeleton";

const SAMPLE_INTERVAL_MS = 50;
const RECORDING_LIMIT_MS = 4_800;
const MIN_RECORDING_MS = 260;
const PAUSE_END_MS = 520;
const PREROLL_FRAMES = 4;

type SignPhase = "idle" | "ready" | "recording" | "matched" | "ambiguous";

export function setupStudentSign(root: HTMLElement): (() => void) | null {
  const panel = root.querySelector<HTMLElement>("[data-sign-panel]");
  const modes = root.querySelector<HTMLElement>("[data-sign-modes]");
  const receive = modes?.querySelector<HTMLButtonElement>("[data-sign-receive]");
  const send = modes?.querySelector<HTMLButtonElement>("[data-sign-send]");
  const stage = panel?.querySelector<HTMLElement>("[data-sign-stage]") ?? null;
  const video = panel?.querySelector<HTMLVideoElement>("[data-sign-video]");
  const canvas = panel?.querySelector<HTMLCanvasElement>("[data-sign-canvas]") ?? null;
  const badge = panel?.querySelector<HTMLElement>("[data-sign-badge]") ?? null;
  const start = panel?.querySelector<HTMLButtonElement>("[data-sign-start]");
  const finish = panel?.querySelector<HTMLButtonElement>("[data-sign-finish]");
  const cancel = panel?.querySelector<HTMLButtonElement>("[data-sign-cancel]");
  const status = panel?.querySelector<HTMLElement>("[data-sign-status]");
  const draft = panel?.querySelector<HTMLTextAreaElement>("[data-sign-draft]");
  const undoBtn = panel?.querySelector<HTMLButtonElement>("[data-sign-undo]") ?? null;
  const clearBtn = panel?.querySelector<HTMLButtonElement>("[data-sign-clear]") ?? null;
  const toChat = panel?.querySelector<HTMLButtonElement>("[data-sign-to-chat]");
  const speak = panel?.querySelector<HTMLButtonElement>("[data-sign-speak]");
  const chat = root.querySelector<HTMLTextAreaElement>("[data-chat-input]");
  const candidatesBox = panel?.querySelector<HTMLElement>("[data-sign-candidates]") ?? null;
  if (!panel || !modes || !receive || !send || !video || !start || !finish || !cancel ||
      !status || !draft || !toChat || !speak || !chat) return null;

  const receiving = root.querySelectorAll<HTMLElement>("[data-receive-panel]");
  let session: AbortController | null = null;
  let stream: MediaStream | null = null;
  let detector: HolisticDetector | null = null;
  let references: SignReference[] | null = null;
  let timer = 0;
  let complete: (() => void) | null = null;
  let speaking: SpeechSynthesisUtterance | null = null;
  let lastInsertedWord: string | null = null;
  let syncingFromDraft = false;
  let syncingFromChat = false;
  const speech = window.speechSynthesis;
  speak.hidden = !speech || !("SpeechSynthesisUtterance" in window);

  const setPhase = (phase: SignPhase, label: string): void => {
    if (stage) stage.dataset.phase = phase;
    if (badge) {
      badge.dataset.phase = phase;
      badge.textContent = label;
      badge.hidden = phase === "idle";
    }
  };

  const clearOverlay = (): void => {
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
  };

  const renderOverlay = (frame: HolisticFrame): void => {
    if (!canvas || !video.videoWidth || !video.videoHeight) return;
    const width = Math.max(1, Math.round(canvas.clientWidth || video.videoWidth));
    const height = Math.max(1, Math.round(canvas.clientHeight || video.videoHeight));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    drawSkeleton(ctx, frame, {
      width,
      height,
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
      mirror: true,
    });
  };

  const clearCandidates = (): void => {
    lastInsertedWord = null;
    if (!candidatesBox) return;
    candidatesBox.replaceChildren();
    candidatesBox.hidden = true;
  };

  const syncButtons = (): void => {
    const hasText = Boolean(draft.value.trim());
    toChat.disabled = !hasText;
    speak.disabled = !hasText;
    if (undoBtn) undoBtn.disabled = !hasText;
    if (clearBtn) clearBtn.disabled = !hasText;
  };

  const flashChatInput = (): void => {
    chat.classList.remove("chat-input-flash");
    void chat.offsetWidth;
    chat.classList.add("chat-input-flash");
  };

  /** Синхронизировать распознанный текст напрямую с формой ввода чата. */
  const setText = (nextText: string, highlightChat = false): void => {
    const trimmed = nextText.slice(0, draft.maxLength);
    syncingFromDraft = true;
    draft.value = trimmed;
    chat.value = trimmed;
    chat.dispatchEvent(new Event("input", { bubbles: true }));
    syncingFromDraft = false;
    syncButtons();
    if (highlightChat && trimmed) flashChatInput();
  };

  const appendWord = (word: string, replaceLast = false): boolean => {
    let base = chat.value.trim() || draft.value.trim();
    if (replaceLast && lastInsertedWord && base.endsWith(lastInsertedWord)) {
      base = base.slice(0, base.length - lastInsertedWord.length).trim();
    }
    const text = [base, word].filter(Boolean).join(" ");
    if (text.length > draft.maxLength) {
      status.textContent = "Сообщение заполнено. Отправьте его в чат и продолжите.";
      return false;
    }
    lastInsertedWord = word;
    setText(text, true);
    return true;
  };

  const renderCandidates = (candidates: SignCandidate[], matchedWord: string | null): void => {
    if (!candidatesBox) return;
    candidatesBox.replaceChildren();

    const options: Array<{ word: string; confidence?: number }> = [];
    const seen = new Set<string>();
    const addOption = (word: string, confidence?: number) => {
      if (!word || seen.has(word)) return;
      seen.add(word);
      options.push({ word, confidence });
    };

    if (matchedWord) {
      seen.add(matchedWord);
      const top = candidates.find((c) => c.text === matchedWord);
      if (top) {
        for (const alias of top.aliases) addOption(alias, top.confidence);
      }
      for (const item of candidates) {
        if (options.length >= 5) break;
        addOption(item.text, item.confidence);
      }
    } else {
      for (const item of candidates) {
        if (options.length >= 5) break;
        addOption(item.text, item.confidence);
        for (const alias of item.aliases) {
          if (options.length < 6) addOption(alias, item.confidence);
        }
      }
    }

    if (!options.length) {
      candidatesBox.hidden = true;
      return;
    }

    const label = document.createElement("span");
    label.className = "student-sign-candidates-label";
    label.textContent = matchedWord ? "Заменить на:" : "Выберите жест:";
    candidatesBox.append(label);

    for (const option of options) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "student-sign-chip";
      chip.textContent =
        option.confidence !== undefined ? `${option.word} · ${option.confidence}%` : option.word;
      chip.addEventListener("click", () => {
        if (appendWord(option.word, Boolean(matchedWord))) {
          setPhase("matched", `Вставлено: ${option.word}`);
          status.textContent = `Вставлено в поле чата: «${option.word}».`;
          clearCandidates();
        }
      });
      candidatesBox.append(chip);
    }
    candidatesBox.hidden = false;
  };

  const stopCapture = (): void => {
    session?.abort();
    session = null;
    window.clearInterval(timer);
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
    video.srcObject = null;
    if (stage) stage.hidden = true;
    video.hidden = true;
    clearOverlay();
    setPhase("idle", "");
    start.disabled = false;
    finish.hidden = true;
    cancel.hidden = true;
    complete = null;
  };

  const stopSpeech = (): void => {
    if (speaking) speech.cancel();
    speaking = null;
  };

  const setMode = (signing: boolean): void => {
    receive.setAttribute("aria-pressed", String(!signing));
    send.setAttribute("aria-pressed", String(signing));
    receiving.forEach((section) => { section.hidden = signing; });
    panel.hidden = !signing;
    if (signing) {
      // Подтягиваем уже набранный в чате текст, чтобы жесты дописывались в него.
      draft.value = chat.value;
      syncButtons();
    } else {
      stopCapture();
      detector?.dispose();
      detector = null;
      stopSpeech();
      clearCandidates();
      status.textContent = "";
    }
  };

  receive.addEventListener("click", () => setMode(false));
  send.addEventListener("click", () => { setMode(true); if (!session) start.click(); });

  draft.addEventListener("input", () => {
    if (syncingFromChat) return;
    lastInsertedWord = null;
    syncingFromDraft = true;
    chat.value = draft.value;
    syncingFromDraft = false;
    syncButtons();
  });

  chat.addEventListener("input", () => {
    if (syncingFromDraft) return;
    syncingFromChat = true;
    draft.value = chat.value;
    syncingFromChat = false;
    lastInsertedWord = null;
    syncButtons();
  });

  chat.form?.addEventListener("submit", () => {
    window.setTimeout(() => {
      if (!chat.value.trim()) {
        draft.value = "";
        clearCandidates();
        syncButtons();
      }
    }, 0);
  });

  undoBtn?.addEventListener("click", () => {
    const words = (chat.value || draft.value).trim().split(/\s+/).filter(Boolean);
    if (!words.length) return;
    const removed = words.pop();
    clearCandidates();
    setText(words.join(" "), true);
    status.textContent = `Удалено слово «${removed}».`;
  });

  clearBtn?.addEventListener("click", () => {
    clearCandidates();
    setText("", false);
    status.textContent = "Текст очищен.";
  });

  toChat.addEventListener("click", () => {
    const text = (draft.value.trim() || chat.value.trim());
    if (!text) return;
    chat.value = text;
    chat.form?.requestSubmit();
    if (!chat.value.trim()) {
      draft.value = "";
      clearCandidates();
      syncButtons();
      status.textContent = "Сообщение отправлено в чат.";
    } else {
      status.textContent = "Нет соединения с чатом. Повторите отправку.";
    }
  });

  speak.addEventListener("click", () => {
    stopSpeech();
    const utterance = new SpeechSynthesisUtterance(draft.value.trim());
    utterance.lang = "ru-RU";
    utterance.voice = speech.getVoices().find((voice) => /^ru\b/i.test(voice.lang)) ?? null;
    utterance.onend = () => { if (speaking === utterance) speaking = null; };
    utterance.onerror = () => {
      if (speaking !== utterance) return;
      speaking = null;
      status.textContent = "Браузер не смог озвучить текст.";
    };
    speaking = utterance;
    speech.speak(utterance);
  });

  cancel.addEventListener("click", () => {
    stopCapture();
    clearCandidates();
    status.textContent = "Камера выключена.";
  });
  finish.addEventListener("click", () => complete?.());

  start.addEventListener("click", async () => {
    if (session) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      status.textContent = "Камера доступна на HTTPS или localhost в поддерживаемом браузере.";
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    session = controller;
    start.disabled = true;
    cancel.hidden = false;
    clearCandidates();
    status.textContent = "Ожидание доступа к камере…";
    try {
      const camera = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
      });
      if (signal.aborted) {
        camera.getTracks().forEach((track) => track.stop());
        return;
      }
      stream = camera;
      video.srcObject = camera;
      if (stage) stage.hidden = false;
      video.hidden = false;
      await video.play();
      if (signal.aborted) return;

      status.textContent = "Загружаем модель распознавания и словарь жестов…";
      const [{ HolisticDetector }, recognition] = await Promise.all([
        import("./holistic"), import("./sign-recognition"),
      ]);
      const library = references ?? await recognition.loadSignReferences(signal);
      if (signal.aborted) return;
      references = library;
      const model = detector ?? await HolisticDetector.create({
        minHandLandmarksConfidence: 0.35,
        wasmBasePath: panel.dataset.mediapipeWasm ?? "",
        modelUrl: panel.dataset.mediapipeModelUrl ?? "",
      });
      if (signal.aborted) {
        model.dispose();
        return;
      }
      detector = model;
      const frames: Features[] = [];
      const preroll: Features[] = [];
      let prevFrame: Features | null = null;
      let startedAt = 0;
      let lastActiveAt = 0;
      let waitForPause = false;

      complete = () => {
        if (!frames.length) return;
        const duration = startedAt ? performance.now() - startedAt : MIN_RECORDING_MS;
        const captured = frames.splice(0);
        startedAt = 0;
        waitForPause = true;
        if (duration < MIN_RECORDING_MS && captured.length < 6) {
          setPhase("ready", "Готов к жесту");
          return;
        }
        const outcome = recognition.recognizeSignCandidates(captured, library, 5);
        clearCandidates();
        if (outcome.match) {
          if (!appendWord(outcome.match, false)) return;
          setPhase("matched", `Распознано: ${outcome.match}`);
          status.textContent = `Добавлено в поле чата: «${outcome.match}». Можете показать следующий жест или отправить.`;
          renderCandidates(outcome.candidates, outcome.match);
          return;
        }
        if (outcome.candidates.length > 0) {
          setPhase("ambiguous", "Выберите вариант");
          status.textContent = "Похожие жесты — нажмите нужный, чтобы вставить в поле чата:";
          renderCandidates(outcome.candidates, null);
          return;
        }
        setPhase("ready", "Готов к жесту");
        status.textContent = "Жест не распознан. Держите плечи и кисти в кадре и повторите чуть плавнее.";
      };

      let lastVideoTime = -1;
      finish.hidden = false;
      setPhase("ready", "Готов к жесту");
      status.textContent = "Покажите жест и ненадолго опустите руки — слово сразу появится в форме ввода чата.";
      timer = window.setInterval(() => {
        const now = performance.now();

        if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || video.currentTime === lastVideoTime) return;
        lastVideoTime = video.currentTime;
        try {
          const detected = model.detectForSign(video, now);
          renderOverlay(detected.screen);
          const frame = recognition.signFeatures(detected.world);
          const active = recognition.isActiveSignFrame(frame, prevFrame);
          prevFrame = frame;
          if (active && frame) {
            if (waitForPause) return;
            if (!startedAt) {
              startedAt = now;
              if (preroll.length) frames.push(...preroll.splice(0));
              setPhase("recording", "Запись жеста…");
              status.textContent = "Записываю жест… После завершения опустите руки на полсекунды.";
            }
            lastActiveAt = now;
            frames.push(frame);
            if (now - startedAt >= RECORDING_LIMIT_MS) complete?.();
          } else {
            if (!startedAt && frame) {
              preroll.push(frame);
              if (preroll.length > PREROLL_FRAMES) preroll.shift();
            }
            if (now - lastActiveAt >= PAUSE_END_MS) {
              if (frames.length) complete?.();
              else if (waitForPause) setPhase("ready", "Готов к жесту");
              waitForPause = false;
            }
          }
        } catch {
          stopCapture();
          detector?.dispose();
          detector = null;
          status.textContent = "Не удалось обработать видео с камеры.";
        }
      }, SAMPLE_INTERVAL_MS);
    } catch (error) {
      if (signal.aborted) return;
      stopCapture();
      console.warn("Не удалось запустить распознавание жестов", error);
      status.textContent = error instanceof DOMException && error.name === "NotAllowedError"
        ? "Разрешите доступ к камере, чтобы распознавать жесты."
        : "Не удалось запустить распознавание. Проверьте камеру и подключение.";
    }
  });

  const pauseWhenHidden = (): void => {
    if (!document.hidden || !session) return;
    stopCapture();
    status.textContent = "Камера выключена после ухода со вкладки.";
  };
  document.addEventListener("visibilitychange", pauseWhenHidden);
  modes.hidden = false;
  syncButtons();
  return () => {
    setMode(false);
    modes.hidden = true;
    document.removeEventListener("visibilitychange", pauseWhenHidden);
  };
}
