"""Настройки проекта, значения читаются из переменных окружения."""

import os
from pathlib import Path

import dj_database_url

BASE_DIR = Path(__file__).resolve().parent.parent


def env_bool(name: str, default: bool = False) -> bool:
    value = os.environ.get(name)
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


def env_list(name: str, default: str = "") -> list[str]:
    return [item.strip() for item in os.environ.get(name, default).split(",") if item.strip()]


SECRET_KEY = os.environ.get(
    "SECRET_KEY",
    "dev-insecure-key-change-me-in-production",
)
DEBUG = env_bool("DEBUG", True)
ALLOWED_HOSTS = env_list("ALLOWED_HOSTS", "localhost,127.0.0.1,[::1],web")
CSRF_TRUSTED_ORIGINS = env_list("CSRF_TRUSTED_ORIGINS")

INSTALLED_APPS = [
    "accounts.apps.EmailCodeAdminConfig",
    "django.contrib.auth",
    "django.contrib.contenttypes",
    "django.contrib.sessions",
    "django.contrib.messages",
    "django.contrib.staticfiles",
    "channels",
    "django_vite",
    "accounts",
    "rooms",
    "dictionary",
    "pipeline",
]

MIDDLEWARE = [
    "django.middleware.security.SecurityMiddleware",
    "whitenoise.middleware.WhiteNoiseMiddleware",
    "django.contrib.sessions.middleware.SessionMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.contrib.auth.middleware.AuthenticationMiddleware",
    "django.contrib.messages.middleware.MessageMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
]

ROOT_URLCONF = "config.urls"

TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "DIRS": [BASE_DIR / "templates"],
        "APP_DIRS": True,
        "OPTIONS": {
            "context_processors": [
                "django.template.context_processors.request",
                "django.contrib.auth.context_processors.auth",
                "django.contrib.messages.context_processors.messages",
            ],
        },
    },
]

WSGI_APPLICATION = "config.wsgi.application"
ASGI_APPLICATION = "config.asgi.application"

REDIS_URL = os.environ.get("REDIS_URL", "")

if REDIS_URL:
    CHANNEL_LAYERS = {
        "default": {
            "BACKEND": "channels_redis.core.RedisChannelLayer",
            "CONFIG": {"hosts": [REDIS_URL]},
        }
    }
else:
    # Допустимо для локальной разработки; в Docker и проде задан REDIS_URL.
    CHANNEL_LAYERS = {
        "default": {"BACKEND": "channels.layers.InMemoryChannelLayer"},
    }

# Кэш используется для rate limit (перебор кода комнаты, чат, фразы).
# С Redis счётчики общие для всех процессов; без него — локальный кэш процесса.
if REDIS_URL:
    CACHES = {
        "default": {
            "BACKEND": "django.core.cache.backends.redis.RedisCache",
            "LOCATION": REDIS_URL,
        }
    }
else:
    CACHES = {
        "default": {
            "BACKEND": "django.core.cache.backends.locmem.LocMemCache",
            "LOCATION": "gluho-nemye",
        }
    }

# Ограничение перебора кода комнаты: попыток за окно на IP.
JOIN_RATE_LIMIT_ATTEMPTS = int(os.environ.get("JOIN_RATE_LIMIT_ATTEMPTS", "10"))
JOIN_RATE_LIMIT_WINDOW = int(os.environ.get("JOIN_RATE_LIMIT_WINDOW", "60"))

# Ограничение чата: сообщений за окно на участника.
CHAT_RATE_LIMIT_MESSAGES = int(os.environ.get("CHAT_RATE_LIMIT_MESSAGES", "5"))
CHAT_RATE_LIMIT_WINDOW = int(os.environ.get("CHAT_RATE_LIMIT_WINDOW", "5"))

# Heartbeat WebSocket: клиент шлёт ping раз в ROOM_PING_INTERVAL секунд,
# сервер закрывает соединение без ping за ROOM_PING_TIMEOUT секунд (ТЗ 7.6).
ROOM_PING_INTERVAL = int(os.environ.get("ROOM_PING_INTERVAL", "20"))
ROOM_PING_TIMEOUT = int(os.environ.get("ROOM_PING_TIMEOUT", "60"))

# Обработка фраз (ТЗ 5.7): глобальный предел одновременных тяжёлых задач и
# размер очереди одной комнаты. Очереди живут в памяти процесса, поэтому в
# проде запускается один процесс uvicorn.
ASR_MAX_CONCURRENCY = max(1, int(os.environ.get("ASR_MAX_CONCURRENCY", os.cpu_count() or 1)))
ROOM_QUEUE_MAX = max(1, int(os.environ.get("ROOM_QUEUE_MAX", "5")))

# Распознавание речи (F5): имя модели faster-whisper или путь к локальной
# модели и устройство. На CPU по умолчанию используется int8, на CUDA —
# float16; модель загружается один раз на процесс при первом запросе.
WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "small").strip() or "small"
WHISPER_DEVICE = os.environ.get("WHISPER_DEVICE", "cpu").strip().lower() or "cpu"
# Жёсткий предел ожидания распознавания одной фразы (ТЗ 5.7). По истечении
# фраза не задерживает очередь; ошибка уходит в лог задания.
ASR_TIMEOUT = float(os.environ.get("ASR_TIMEOUT") or "20")
# Прогрев модели распознавания на старте ASGI-процесса: первая фраза не ждёт
# чтения/скачивания весов. По умолчанию выключен, чтобы `manage.py` и тесты не
# грузили модель; в docker-compose для сервиса web включён.
ASR_WARMUP = env_bool("ASR_WARMUP", False)

# LLM-глоссы (F1/F4): провайдер, модель и ключ. Пустые значения означают, что
# LLM не настроена: конвейер перейдёт в упрощённый режим F2. Таймаут — жёсткий
# предел ожидания глосс; при его превышении фраза показывается только
# субтитрами (ТЗ 5.7). `LLM_API_URL` необязателен: по умолчанию берётся
# OpenAI-compatible endpoint или локальная Ollama.
LLM_PROVIDER = os.environ.get("LLM_PROVIDER", "").strip()
LLM_MODEL = os.environ.get("LLM_MODEL", "").strip()
LLM_API_KEY = os.environ.get("LLM_API_KEY", "").strip()
LLM_API_URL = os.environ.get("LLM_API_URL", "").strip()
LLM_TIMEOUT = float(os.environ.get("LLM_TIMEOUT") or "8")

# Сжатие фразы при отставании (FR-16): жёсткий предел ожидания LLM. Если модель
# не ответила вовремя, работает детерминированное локальное сжатие F3, поэтому
# конвейер не задерживается.
COMPRESS_TIMEOUT = float(os.environ.get("COMPRESS_TIMEOUT") or "4")

# Загрузка клипа жеста (формат — docs/spec/clip-format.md). Ограничения
# защищают хранилище от битых и слишком больших файлов.
CLIP_VERSION = int(os.environ.get("CLIP_VERSION", "1"))
CLIP_MAX_SIZE_BYTES = int(os.environ.get("CLIP_MAX_SIZE_BYTES", str(2 * 1024 * 1024)))
CLIP_MAX_FRAMES = int(os.environ.get("CLIP_MAX_FRAMES", "300"))
CLIP_DEFAULT_FPS = int(os.environ.get("CLIP_DEFAULT_FPS", "30"))
# Анимационные клипы (H1): готовая анимация VRMA/glTF вместо landmarks.
CLIP_MAX_ANIMATION_BYTES = int(os.environ.get("CLIP_MAX_ANIMATION_BYTES", str(20 * 1024 * 1024)))
# У анимационных клипов нет кадров: FPS хранится для единообразия и UI.
ANIMATION_DEFAULT_FPS = int(os.environ.get("ANIMATION_DEFAULT_FPS", "30"))

DATABASES = {
    "default": dj_database_url.parse(
        os.environ.get(
            "DATABASE_URL",
            "postgres://app:app@localhost:5432/app",
        ),
        conn_max_age=60,
        conn_health_checks=True,
    )
}

AUTH_PASSWORD_VALIDATORS = [
    {"NAME": "django.contrib.auth.password_validation.UserAttributeSimilarityValidator"},
    {"NAME": "django.contrib.auth.password_validation.MinimumLengthValidator"},
    {"NAME": "django.contrib.auth.password_validation.CommonPasswordValidator"},
    {"NAME": "django.contrib.auth.password_validation.NumericPasswordValidator"},
]

LANGUAGE_CODE = "ru-ru"
TIME_ZONE = "UTC"
USE_I18N = True
USE_TZ = True

STATIC_URL = "/static/"
STATIC_ROOT = BASE_DIR / "staticfiles"
STATICFILES_DIRS = [BASE_DIR / "static"]

DJANGO_VITE = {
    "default": {
        "dev_mode": env_bool("DJANGO_VITE_DEV_MODE", DEBUG),
        "dev_server_host": os.environ.get("DJANGO_VITE_DEV_SERVER_HOST", "localhost"),
        "dev_server_port": int(os.environ.get("DJANGO_VITE_DEV_SERVER_PORT", "5173")),
        "static_url_prefix": "dist",
        "manifest_path": BASE_DIR / "static" / "dist" / "manifest.json",
    }
}

SQL_WORKSPACE_ROOT = Path(
    os.environ.get("SQL_WORKSPACE_ROOT") or BASE_DIR / "workspace-data"
).resolve()

MEDIA_URL = "/media/"
MEDIA_ROOT = Path(os.environ.get("MEDIA_ROOT", BASE_DIR / "media"))

# VRM-модель аватара (C1). Пусто — тестовая страница откроется без модели:
# файл модели выбирает человек (ТЗ 15.3), URL задаётся здесь или в поле на странице.
AVATAR_MODEL_URL = os.environ.get("AVATAR_MODEL_URL", "/static/models/mira.vrm")

# Модель поставляется со статикой и может быть заменена через окружение.
MEDIAPIPE_HOLISTIC_MODEL_URL = os.environ.get(
    "MEDIAPIPE_HOLISTIC_MODEL_URL", "/static/models/holistic_landmarker.task"
)

DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"

AUTH_USER_MODEL = "accounts.User"

LOGIN_URL = "accounts:login"
LOGIN_REDIRECT_URL = "home"
LOGOUT_REDIRECT_URL = "home"

LOCAL_ADMIN_WITHOUT_2FA = os.environ.get("LOCAL_ADMIN_WITHOUT_2FA", "").strip().lower()

EMAIL_PROVIDER = os.environ.get("EMAIL_PROVIDER", "").strip().lower()
MAIL_PROVIDERS = {
    "gmail": ("smtp.gmail.com", 587, False),
    "mailru": ("smtp.mail.ru", 465, True),
}
default_email_host, default_email_port, default_email_ssl = MAIL_PROVIDERS.get(
    EMAIL_PROVIDER, ("localhost", 587, False)
)
EMAIL_HOST = os.environ.get("EMAIL_HOST") or default_email_host
EMAIL_PORT = int(os.environ.get("EMAIL_PORT") or default_email_port)
EMAIL_HOST_USER = os.environ.get("EMAIL_HOST_USER", "").strip()
EMAIL_HOST_PASSWORD = os.environ.get("EMAIL_HOST_PASSWORD", "")
EMAIL_USE_SSL = env_bool("EMAIL_USE_SSL", default_email_ssl)
EMAIL_USE_TLS = env_bool("EMAIL_USE_TLS", not EMAIL_USE_SSL)
EMAIL_TIMEOUT = 10
DEFAULT_FROM_EMAIL = (
    os.environ.get("DEFAULT_FROM_EMAIL") or EMAIL_HOST_USER or "webmaster@localhost"
)
EMAIL_BACKEND = os.environ.get("EMAIL_BACKEND") or (
    "django.core.mail.backends.console.EmailBackend"
    if DEBUG and not (EMAIL_HOST_USER and EMAIL_HOST_PASSWORD)
    else "django.core.mail.backends.smtp.EmailBackend"
)

WHITENOISE_AUTOREFRESH = DEBUG
WHITENOISE_USE_FINDERS = DEBUG

# Caddy (или прокси университета) завершает HTTPS и передаёт исходную схему.
SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")

# Продакшен (G4): включается вместе с `DEBUG=False`. За HTTPS отвечает Caddy,
# поэтому приложение только помечает куки и редиректы безопасными; HSTS не
# ставим жёстко на разработку, чтобы не сломать локальный HTTP.
if not DEBUG:
    SESSION_COOKIE_SECURE = env_bool("SESSION_COOKIE_SECURE", True)
    CSRF_COOKIE_SECURE = env_bool("CSRF_COOKIE_SECURE", True)
    SECURE_SSL_REDIRECT = env_bool("SECURE_SSL_REDIRECT", False)  # редирект делает Caddy
    SECURE_HSTS_SECONDS = int(os.environ.get("SECURE_HSTS_SECONDS", "31536000"))
    SECURE_HSTS_INCLUDE_SUBDOMAINS = env_bool("SECURE_HSTS_INCLUDE_SUBDOMAINS", True)
    SECURE_HSTS_PRELOAD = env_bool("SECURE_HSTS_PRELOAD", False)
    SECURE_CONTENT_TYPE_NOSNIFF = True
    SECURE_REFERRER_POLICY = "same-origin"
    X_FRAME_OPTIONS = "DENY"

# Срок хранения персональных данных (ТЗ 17): чат, фразы и завершённые комнаты
# старше этого числа дней удаляет команда `purge_old_data` по cron.
RETENTION_DAYS = max(1, int(os.environ.get("RETENTION_DAYS", "90")))

STORAGES = {
    "default": {"BACKEND": "django.core.files.storage.FileSystemStorage"},
    "staticfiles": {"BACKEND": "whitenoise.storage.CompressedManifestStaticFilesStorage"},
}

if DEBUG:
    # В разработке и тестах манифеста ещё нет: отдаём статику как есть.
    STORAGES["staticfiles"] = {
        "BACKEND": "django.contrib.staticfiles.storage.StaticFilesStorage",
    }

LOGGING = {
    "version": 1,
    "disable_existing_loggers": False,
    "formatters": {
        "plain": {"format": "%(asctime)s %(levelname)s %(name)s: %(message)s"},
    },
    "handlers": {
        "console": {"class": "logging.StreamHandler", "formatter": "plain"},
    },
    "root": {"handlers": ["console"], "level": os.environ.get("LOG_LEVEL", "INFO")},
}
