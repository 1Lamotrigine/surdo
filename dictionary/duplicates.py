"""Поиск дубликатов и похожих жестов в словаре (для заявок и модерации)."""

from __future__ import annotations

import re
from difflib import SequenceMatcher

from dictionary.models import Language, Sign, SignStatus

_NON_WORD_RE = re.compile(r"[^\w\s]+", re.UNICODE)
_STATUS_RANK = {
    SignStatus.VERIFIED: 0,
    SignStatus.REVIEW: 1,
    SignStatus.DRAFT: 2,
    SignStatus.REJECTED: 3,
}


def normalize_gloss(text: str) -> str:
    """Привести глоссу к каноническому виду для сравнения дубликатов."""
    cleaned = (text or "").strip().lower().replace("ё", "е")
    cleaned = _NON_WORD_RE.sub(" ", cleaned)
    return " ".join(cleaned.split())


def score_gloss_match(target_norm: str, candidate_norm: str) -> tuple[str, float] | None:
    """Оценить совпадение двух нормализованных глосс.

    Возвращает ``("exact", 1.0)`` при точном совпадении, ``("similar", score)``
    при совпадении слова/основы или близком написании, либо ``None``.
    """
    if not target_norm or not candidate_norm:
        return None
    if target_norm == candidate_norm:
        return ("exact", 1.0)

    min_len = min(len(target_norm), len(candidate_norm))
    if min_len < 2:
        return None

    ratio = SequenceMatcher(None, target_norm, candidate_norm).ratio()

    # Совпадение по целому слову во фразе (например «ПРИВЕТ» и «ПРИВЕТ ДРУГ»).
    target_tokens = set(target_norm.split())
    cand_tokens = set(candidate_norm.split())
    if min_len >= 3 and (target_norm in cand_tokens or candidate_norm in target_tokens):
        return ("similar", max(0.86, ratio))

    # Общий префикс / корень (например «УЧИТЕЛЬ» и «УЧИТЕЛЯ», «РАБОТА» и «РАБОТАТЬ»).
    if min_len >= 4 and (
        candidate_norm.startswith(target_norm) or target_norm.startswith(candidate_norm)
    ):
        return ("similar", max(0.82, ratio))

    if min_len >= 3 and ratio >= 0.78:
        return ("similar", ratio)

    return None


def _serialize_match(sign: Sign, match_type: str, score: float) -> dict:
    best = sign.best_clip
    return {
        "sign": sign,
        "id": sign.pk,
        "gloss": sign.gloss,
        "lang": sign.lang,
        "lang_label": sign.get_lang_display(),
        "status": sign.status,
        "status_label": sign.get_status_display(),
        "match_type": match_type,
        "match_label": "Точное совпадение" if match_type == "exact" else "Похожий жест",
        "similarity": round(score * 100),
        "has_clip": best is not None,
        "clip_url": best.file_url() if best is not None else None,
    }


def _match_against_pool(
    gloss: str,
    pool: list[tuple[Sign, str]],
    *,
    exclude_sign_id: int | None = None,
    limit: int = 5,
) -> list[dict]:
    target_norm = normalize_gloss(gloss)
    if not target_norm:
        return []

    matches: list[tuple[tuple[int, int, float, str], dict]] = []
    for candidate, cand_norm in pool:
        if exclude_sign_id is not None and candidate.pk == exclude_sign_id:
            continue
        scored = score_gloss_match(target_norm, cand_norm)
        if scored is None:
            continue
        match_type, score = scored
        sort_key = (
            0 if match_type == "exact" else 1,
            _STATUS_RANK.get(candidate.status, 9),
            -score,
            candidate.gloss.lower(),
        )
        matches.append((sort_key, _serialize_match(candidate, match_type, score)))

    matches.sort(key=lambda item: item[0])
    return [item[1] for item in matches[:limit]]


def find_duplicate_signs(
    gloss: str,
    *,
    lang: str = Language.RSL,
    exclude_sign_id: int | None = None,
    limit: int = 5,
) -> list[dict]:
    """Найти возможные дубликаты для одной глоссы в словаре того же языка."""
    if not normalize_gloss(gloss):
        return []
    candidates = (
        Sign.objects.filter(lang=lang)
        .exclude(status=SignStatus.REJECTED)
        .prefetch_related("clips")
        .only("id", "gloss", "lang", "status")
    )
    pool = [(sign, normalize_gloss(sign.gloss)) for sign in candidates]
    return _match_against_pool(gloss, pool, exclude_sign_id=exclude_sign_id, limit=limit)


def find_duplicates_for_signs(signs, *, limit: int = 3) -> dict[int, list[dict]]:
    """Пакетный поиск дубликатов для списка жестов без N+1 запросов."""
    sign_list = list(signs)
    if not sign_list:
        return {}

    langs = {sign.lang for sign in sign_list}
    pools: dict[str, list[tuple[Sign, str]]] = {lang: [] for lang in langs}
    candidates = (
        Sign.objects.filter(lang__in=langs)
        .exclude(status=SignStatus.REJECTED)
        .prefetch_related("clips")
        .only("id", "gloss", "lang", "status")
    )
    for candidate in candidates:
        pools[candidate.lang].append((candidate, normalize_gloss(candidate.gloss)))

    return {
        sign.pk: _match_against_pool(
            sign.gloss,
            pools.get(sign.lang, []),
            exclude_sign_id=sign.pk,
            limit=limit,
        )
        for sign in sign_list
    }
