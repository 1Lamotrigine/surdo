import htmx from "htmx.org";

import { setupPwa } from "./pwa";

/**
 * Точка входа клиента: HTMX, подтверждения, копирование, подсказки дубликатов и PWA (G1).
 * Модули аватара и записи жестов подключаются только на своих страницах.
 */
function markClientReady(): void {
  document.documentElement.dataset.htmxVersion = htmx.version;
  console.info(`[client] Vite module loaded, HTMX ${htmx.version}`);
}

/**
 * Подтверждение опасных действий (закрытие комнаты, смена ID, удаление жеста).
 * Кнопка с `data-confirm` не отправляет форму, пока пользователь не согласится.
 */
function setupConfirmButtons(): void {
  document.addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null;
    const button = target?.closest<HTMLElement>("[data-confirm]");
    if (!button) return;

    const question = button.dataset.confirm ?? "Продолжить?";
    if (!window.confirm(question)) {
      event.preventDefault();
      event.stopPropagation();
    }
  });
}

/** Копирование текста (например, временного 8-значного пароля) по кнопке `data-copy-text`. */
function setupCopyButtons(): void {
  document.addEventListener("click", async (event) => {
    const target = event.target as HTMLElement | null;
    const button = target?.closest<HTMLButtonElement>("[data-copy-text]");
    if (!button) return;
    const text = button.dataset.copyText ?? "";
    if (!text) return;

    const original = button.dataset.copyOriginal ?? button.textContent ?? "";
    button.dataset.copyOriginal = original;
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = button.dataset.copyDone ?? "Скопировано";
      window.setTimeout(() => {
        button.textContent = original;
      }, 2200);
    } catch {
      window.prompt("Скопируйте значение:", text);
    }
  });
}

type DuplicateMatch = {
  id: number;
  gloss: string;
  status: string;
  status_label: string;
  match_type: "exact" | "similar";
  match_label: string;
  similarity: number;
};

/** Живая проверка дубликатов при вводе названия жеста на форме «Предложить жест». */
function setupDuplicateHints(): void {
  const form = document.querySelector<HTMLFormElement>("[data-sign-form][data-duplicates-url]");
  if (!form) return;
  const endpoint = form.dataset.duplicatesUrl;
  const glossInput = form.querySelector<HTMLInputElement>("[data-sign-gloss]");
  const langSelect = form.querySelector<HTMLSelectElement>("[data-sign-lang]");
  const box = form.querySelector<HTMLElement>("[data-duplicate-box]");
  if (!endpoint || !glossInput || !box) return;

  let timer: number | undefined;
  let seq = 0;

  const renderMatches = (matches: DuplicateMatch[]): void => {
    box.replaceChildren();
    if (matches.length === 0) {
      box.hidden = true;
      return;
    }
    const hasExact = matches.some((item) => item.match_type === "exact");
    box.className = `dup-hint ${hasExact ? "dup-hint-danger" : "dup-hint-warn"}`;

    const title = document.createElement("p");
    title.className = "dup-hint-title";
    title.textContent = hasExact
      ? "Такой жест уже есть в словаре или на проверке:"
      : "В словаре уже есть похожие жесты:";
    box.appendChild(title);

    const list = document.createElement("ul");
    list.className = "dup-hint-list";
    for (const item of matches) {
      const li = document.createElement("li");
      const name = document.createElement("strong");
      name.textContent = item.gloss;
      const meta = document.createElement("span");
      meta.className = `pill ${item.match_type === "exact" ? "pill-danger" : "pill-warning"}`;
      meta.textContent = `${item.match_label} · ${item.status_label}`;
      li.append(name, " ", meta);
      list.appendChild(li);
    }
    box.appendChild(list);
    box.hidden = false;
  };

  const check = (): void => {
    const gloss = glossInput.value.trim();
    if (gloss.length < 2) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    const requestId = ++seq;
    const params = new URLSearchParams({ gloss });
    if (langSelect?.value) params.set("lang", langSelect.value);
    void fetch(`${endpoint}?${params.toString()}`, {
      headers: { Accept: "application/json" },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { duplicates?: DuplicateMatch[] } | null) => {
        if (requestId !== seq || !data) return;
        renderMatches(Array.isArray(data.duplicates) ? data.duplicates : []);
      })
      .catch(() => {
        // Не мешаем пользователю при временном сбое сети.
      });
  };

  const schedule = (): void => {
    if (timer !== undefined) window.clearTimeout(timer);
    timer = window.setTimeout(check, 240);
  };

  glossInput.addEventListener("input", schedule);
  langSelect?.addEventListener("change", check);
}

function setupTheme(): void {
  const button = document.querySelector<HTMLButtonElement>("[data-theme-toggle]");
  if (!button) return;
  const root = document.documentElement;
  const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
  const isDark = () => root.dataset.theme ? root.dataset.theme === "dark" : systemTheme.matches;
  const refresh = () => {
    const dark = isDark();
    button.setAttribute("aria-pressed", String(dark));
    document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute(
      "content",
      dark ? "#13122c" : "#f7f6fc",
    );
  };
  button.addEventListener("click", () => {
    const theme = isDark() ? "light" : "dark";
    root.dataset.theme = theme;
    try {
      localStorage.setItem("gesture-theme", theme);
    } catch {
      // Тема остаётся активной до перехода на другую страницу.
    }
    refresh();
  });
  systemTheme.addEventListener("change", refresh);
  refresh();
  button.hidden = false;
}

function init(): void {
  setupTheme();
  markClientReady();
  setupConfirmButtons();
  setupCopyButtons();
  setupDuplicateHints();
  // PWA (G1): манифест и service worker. Регистрация не критична для работы.
  setupPwa();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init, { once: true });
} else {
  init();
}
