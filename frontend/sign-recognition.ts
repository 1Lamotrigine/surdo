/// <reference types="vite/client" />

import { pointAt, type DecodedClip } from "./clip";
import type { HolisticFrame, Landmark } from "./skeleton";

type SignFrame = Omit<HolisticFrame, "face">;
export type Features = {
  arms: number[];
  hands: (number[] | null)[];
};

type SignSource = "slovo";

export type SignReference = {
  text: string;
  frames: Features[];
  aliases?: string[];
  source?: SignSource;
};

export type SignCandidate = {
  text: string;
  aliases: string[];
  score: number;
  confidence?: number;
  source?: SignSource;
};

export type RecognitionOutcome = {
  match: string | null;
  candidates: SignCandidate[];
};

const POSE_POINTS = [11, 12, 13, 14, 15, 16];
const SAMPLE_COUNT = 20;
const MIN_FRAMES = 6;
const MAX_DISTANCE = 0.31;
const SUGGESTION_MAX_DISTANCE = 0.46;
const MIN_RELATIVE_MARGIN = 0.06;
// Относительная высота запястья ниже плеч (>0.92 ширины плеч = рука опущена в покое).
const REST_WRIST_Y = 0.92;
const SHORTLIST_SIZE = 150;
const COARSE_INDICES = [0, 3, 6, 9, 12, 15, 19] as const;

// Веса для 12 координат рук: локти (0..5) менее информативны, чем запястья (6..11);
// ось Z на веб-камере шумнее X и Y, поэтому ей задаётся пониженный вес.
const ARM_WEIGHTS = [
  0.65, 0.65, 0.35, // left elbow (x, y, z)
  0.65, 0.65, 0.35, // right elbow (x, y, z)
  1.35, 1.35, 0.72, // left wrist (x, y, z)
  1.35, 1.35, 0.72, // right wrist (x, y, z)
] as const;
const ARM_WEIGHT_SUM = ARM_WEIGHTS.reduce((sum, weight) => sum + weight, 0);

// Кончики пальцев (индексы 4, 8, 12, 16, 20 в кисти = 3, 7, 11, 15, 19 после среза запястья)
// определяют конфигурацию кисти сильнее средних фаланг.
const FINGERTIP_SLOTS = new Set([3, 7, 11, 15, 19]);
const HAND_WEIGHTS = Array.from({ length: 60 }, (_, idx) => {
  const pointIndex = Math.floor(idx / 3);
  const axis = idx % 3;
  const pointWeight = FINGERTIP_SLOTS.has(pointIndex) ? 1.55 : 0.85;
  const axisWeight = axis === 2 ? 0.58 : 1.0;
  return pointWeight * axisWeight;
});
const HAND_WEIGHT_SUM = HAND_WEIGHTS.reduce((sum, weight) => sum + weight, 0);

function distance(a: Landmark, b: Landmark): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function relative(point: Landmark, origin: Landmark, scale: number): number[] {
  return [(point.x - origin.x) / scale, (point.y - origin.y) / scale, (point.z - origin.z) / scale];
}

function handFeatures(hand: Landmark[]): number[] | null {
  if (hand.length !== 21) return null;
  const scale = distance(hand[0], hand[9]);
  if (!Number.isFinite(scale) || scale < 0.02) return null;
  return hand.slice(1).flatMap((point) => relative(point, hand[0], scale));
}

export function signFeatures(frame: SignFrame, maskRestingHands = true): Features | null {
  const joints = POSE_POINTS.map((index) => frame.pose[index]);
  if (joints.some((point) => !point)) return null;
  const [left, right] = joints;
  const scale = distance(left, right);
  if (!Number.isFinite(scale) || scale < 0.1) return null;
  const center = { x: (left.x + right.x) / 2, y: (left.y + right.y) / 2, z: (left.z + right.z) / 2 };
  const arms = joints.slice(2).flatMap((point) => relative(point, center, scale));
  let leftHand = handFeatures(frame.leftHand);
  let rightHand = handFeatures(frame.rightHand);
  // Игнорируем кисть, если соответствующая рука опущена в покое: это устраняет
  // расхождение между студийным кадром и веб-камерой (где опущенная
  // нерабочая рука остаётся видимой внизу кадра).
  if (maskRestingHands) {
    if (arms[7] > REST_WRIST_Y) leftHand = null;
    if (arms[10] > REST_WRIST_Y) rightHand = null;
  }
  const hands = [leftHand, rightHand];
  if (![...arms, ...hands.flatMap((hand) => hand ?? [])].every(Number.isFinite)) return null;
  return { arms, hands };
}

/** Проверить, активен ли кадр жеста (рука поднята в зону показа или быстро движется). */
export function isActiveSignFrame(frame: Features | null, previous?: Features | null): boolean {
  if (!frame || !frame.hands.some(Boolean)) return false;
  if (frame.arms[7] <= REST_WRIST_Y || frame.arms[10] <= REST_WRIST_Y) return true;
  if (!previous) return false;
  const dl = Math.hypot(
    frame.arms[6] - previous.arms[6],
    frame.arms[7] - previous.arms[7],
    frame.arms[8] - previous.arms[8],
  );
  const dr = Math.hypot(
    frame.arms[9] - previous.arms[9],
    frame.arms[10] - previous.arms[10],
    frame.arms[11] - previous.arms[11],
  );
  return Math.max(dl, dr) > 0.08;
}

/** Заполнить короткие (до 5 кадров) пропуски трекинга кисти линейной интерполяцией. */
function bridgeMissingHands(frames: Features[], maxGap = 5): Features[] {
  const out = frames.map((frame) => ({
    arms: frame.arms,
    hands: [frame.hands[0], frame.hands[1]] as (number[] | null)[],
  }));
  const n = out.length;
  for (const side of [0, 1] as const) {
    let i = 0;
    while (i < n) {
      if (out[i].hands[side] !== null) {
        i += 1;
        continue;
      }
      const start = i;
      while (i < n && out[i].hands[side] === null) i += 1;
      const gap = i - start;
      if (gap > 0 && gap <= maxGap && start > 0 && i < n) {
        const before = out[start - 1].hands[side]!;
        const after = out[i].hands[side]!;
        for (let k = 0; k < gap; k += 1) {
          const t = (k + 1) / (gap + 1);
          out[start + k].hands[side] = before.map((v, j) => v * (1 - t) + after[j] * t);
        }
      }
    }
  }
  return out;
}

/** Подавить покадровую дрожь веб-камеры симметричным фильтром [0.2, 0.6, 0.2]. */
function smoothFeatures(frames: Features[]): Features[] {
  if (frames.length < 3) return frames;
  return frames.map((cur, i) => {
    if (i === 0 || i === frames.length - 1) return cur;
    const prev = frames[i - 1];
    const next = frames[i + 1];
    const arms = cur.arms.map((v, j) => prev.arms[j] * 0.2 + v * 0.6 + next.arms[j] * 0.2);
    const hands = ([0, 1] as const).map((side) => {
      const h = cur.hands[side];
      const p = prev.hands[side];
      const n = next.hands[side];
      if (!h || !p || !n) return h;
      return h.map((v, j) => p[j] * 0.2 + v * 0.6 + n[j] * 0.2);
    });
    return { arms, hands };
  });
}

function sample(frames: Features[]): Features[] {
  const bridged = smoothFeatures(bridgeMissingHands(frames));
  const firstHand = bridged.findIndex((frame) => frame.hands.some(Boolean));
  let lastHand = bridged.length - 1;
  while (lastHand > firstHand && !bridged[lastHand].hands.some(Boolean)) lastHand -= 1;
  if (firstHand < 0 || lastHand - firstHand + 1 < MIN_FRAMES) return [];

  // Выделяем активную фазу жеста (поднятые или движущиеся руки), отрезая
  // неподвижное вступление/хвост с опущенными руками.
  const activeIndices: number[] = [];
  for (let i = firstHand; i <= lastHand; i += 1) {
    if (isActiveSignFrame(bridged[i], i > 0 ? bridged[i - 1] : null)) {
      activeIndices.push(i);
    }
  }
  let first = firstHand;
  let last = lastHand;
  if (activeIndices.length >= MIN_FRAMES) {
    first = Math.max(firstHand, activeIndices[0] - 1);
    last = Math.min(lastHand, activeIndices[activeIndices.length - 1] + 1);
  }
  if (last - first + 1 < MIN_FRAMES) {
    first = firstHand;
    last = lastHand;
  }
  return Array.from({ length: SAMPLE_COUNT }, (_, index) =>
    bridged[first + Math.round(index * (last - first) / (SAMPLE_COUNT - 1))],
  );
}

function weightedArmRms(a: number[], b: number[]): number {
  let sum = 0;
  for (let i = 0; i < ARM_WEIGHTS.length; i += 1) {
    const diff = a[i] - b[i];
    sum += diff * diff * ARM_WEIGHTS[i];
  }
  return Math.sqrt(sum / ARM_WEIGHT_SUM);
}

function weightedHandRms(a: number[], b: number[]): number {
  let sum = 0;
  const len = Math.min(a.length, b.length, HAND_WEIGHTS.length);
  for (let i = 0; i < len; i += 1) {
    const diff = a[i] - b[i];
    sum += diff * diff * HAND_WEIGHTS[i];
  }
  return Math.sqrt(sum / HAND_WEIGHT_SUM);
}

function frameDistance(a: Features, b: Features): number {
  const left =
    a.hands[0] && b.hands[0]
      ? weightedHandRms(a.hands[0], b.hands[0])
      : a.hands[0] || b.hands[0]
        ? 0.30
        : 0;
  const right =
    a.hands[1] && b.hands[1]
      ? weightedHandRms(a.hands[1], b.hands[1])
      : a.hands[1] || b.hands[1]
        ? 0.30
        : 0;
  return weightedArmRms(a.arms, b.arms) * 0.64 + (left + right) * 0.24;
}

/** Скорость запястий между соседними кадрами: помогает различать направление маха. */
function wristDeltas(sequence: Features[]): number[][] {
  return sequence.map((frame, i) => {
    const prev = sequence[Math.max(0, i - 1)];
    return [
      frame.arms[6] - prev.arms[6],
      frame.arms[7] - prev.arms[7],
      (frame.arms[8] - prev.arms[8]) * 0.5,
      frame.arms[9] - prev.arms[9],
      frame.arms[10] - prev.arms[10],
      (frame.arms[11] - prev.arms[11]) * 0.5,
    ];
  });
}

function deltaDistance(a: number[], b: number[]): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    const diff = a[i] - b[i];
    sum += diff * diff;
  }
  return Math.sqrt(sum / a.length);
}

/** Сравниваем траектории с допуском на темп исполнения (DTW с полосой Сакоэ–Чиба). */
function sequenceDistance(
  a: Features[],
  b: Features[],
  band = 6,
  stepPenalty = 0.02,
  aDeltas?: number[][],
  bDeltas?: number[][],
): number {
  const m = b.length;
  let previous = Array<number>(m + 1).fill(Infinity);
  previous[0] = 0;
  const useMotion = Boolean(aDeltas && bDeltas);
  for (let i = 1; i <= a.length; i += 1) {
    const row = Array<number>(m + 1).fill(Infinity);
    const jStart = Math.max(1, i - band);
    const jEnd = Math.min(m, i + band);
    const ai = a[i - 1];
    const da = aDeltas?.[i - 1];
    for (let j = jStart; j <= jEnd; j += 1) {
      let cost = frameDistance(ai, b[j - 1]);
      if (useMotion && da && bDeltas) {
        cost = cost * 0.84 + deltaDistance(da, bDeltas[j - 1]) * 0.42;
      }
      row[j] =
        cost + Math.min(previous[j - 1], previous[j] + stepPenalty, row[j - 1] + stepPenalty);
    }
    previous = row;
  }
  return previous[m] / a.length;
}

function scoreToConfidence(score: number): number {
  const ratio = 1 - score / SUGGESTION_MAX_DISTANCE;
  return Math.max(10, Math.min(99, Math.round(ratio * 100)));
}

/** Распознать жест и вернуть как уверенный ответ, так и топ-N ближайших вариантов. */
export function recognizeSignCandidates(
  frames: Features[],
  references: SignReference[],
  limit = 5,
): RecognitionOutcome {
  if (!references.length || frames.filter((frame) => frame.hands.some(Boolean)).length < MIN_FRAMES) {
    return { match: null, candidates: [] };
  }
  const observed = sample(frames);
  if (!observed.length) return { match: null, candidates: [] };

  // Ignore idle arms below the shoulders, while preserving held signs near the face.
  const first = observed[0];
  if (
    observed.every(
      (frame) =>
        frame.arms[7] > 0.95 && frame.arms[10] > 0.95 && frameDistance(frame, first) < 0.025,
    )
  ) {
    return { match: null, candidates: [] };
  }

  // Грубый DTW по 7 опорным точкам с полосой 2 устойчив к фазовому сдвигу начала/конца.
  const obsCoarse = COARSE_INDICES.map((index) => observed[index]);
  const shortlist =
    references.length <= SHORTLIST_SIZE
      ? references
      : references
          .map((reference) => ({
            reference,
            score: sequenceDistance(
              obsCoarse,
              COARSE_INDICES.map((index) => reference.frames[index]),
              2,
              0.018,
            ),
          }))
          .sort((a, b) => a.score - b.score)
          .slice(0, SHORTLIST_SIZE)
          .map((item) => item.reference);

  const obsDeltas = wristDeltas(observed);
  const ranked = shortlist
    .map((reference) => {
      const score = sequenceDistance(
        observed,
        reference.frames,
        6,
        0.02,
        obsDeltas,
        wristDeltas(reference.frames),
      );
      return {
        text: reference.text,
        aliases: reference.aliases ?? [],
        source: reference.source,
        score,
        confidence: scoreToConfidence(score),
      };
    })
    .sort((a, b) => a.score - b.score);

  // Для нескольких записей одного слова выбираем лучшее совпадение.
  const byText = new Map<string, SignCandidate>();
  for (const item of ranked) {
    const existing = byText.get(item.text);
    if (!existing) {
      byText.set(item.text, { ...item, aliases: [...item.aliases] });
    } else if (item.aliases.length) {
      for (const alias of item.aliases) {
        if (!existing.aliases.includes(alias)) existing.aliases.push(alias);
      }
    }
  }
  const unique = Array.from(byText.values());
  const best = unique[0];
  const runnerUp = unique[1];
  const candidates = unique
    .filter((item) => item.score <= SUGGESTION_MAX_DISTANCE)
    .slice(0, Math.max(1, limit));

  const confident = Boolean(
    best &&
      best.score <= MAX_DISTANCE &&
      (!runnerUp || runnerUp.score - best.score > Math.max(0.002, best.score * MIN_RELATIVE_MARGIN)),
  );
  return {
    match: confident ? best.text : null,
    candidates,
  };
}

export function recognizeSign(frames: Features[], references: SignReference[]): string | null {
  return recognizeSignCandidates(frames, references, 5).match;
}

function clipPoints(clip: DecodedClip, frame: number, start: number, length: number): Landmark[] {
  return Array.from({ length }, (_, index) => {
    const [x, y, z] = pointAt(clip, frame, start + index)!;
    return { x, y, z };
  });
}

export function referenceFromClip(
  clip: DecodedClip,
  meta: { aliases?: string[]; source?: SignSource } = {},
): SignReference {
  const extract = (maskResting: boolean): Features[] => {
    const features: Features[] = [];
    for (let i = 0; i < clip.frames; i += 1) {
      const frame = signFeatures(
        {
          pose: clipPoints(clip, i, 0, 33),
          leftHand: clipPoints(clip, i, 33, 21),
          rightHand: clipPoints(clip, i, 54, 21),
        },
        maskResting,
      );
      if (frame) features.push(frame);
    }
    return sample(features);
  };

  // Сначала пробуем с маскировкой опущенных рук; если весь жест ниже плеч, откатываемся без маски.
  const frames = extract(true);
  const finalFrames = frames.length ? frames : extract(false);
  if (!finalFrames.length) throw new Error("Эталон жеста не содержит достаточно кадров.");
  return {
    text: clip.gloss.toLocaleLowerCase("ru"),
    frames: finalFrames,
    ...(meta.aliases?.length ? { aliases: meta.aliases } : {}),
    ...(meta.source ? { source: meta.source } : {}),
  };
}

export async function loadSignReferences(signal?: AbortSignal): Promise<SignReference[]> {
  const response = await fetch(new URL("./sign-references/library.gz", import.meta.url), { signal });
  if (!response.ok || !response.body) throw new Error("Не удалось загрузить словарь жестов.");
  const stream = response.body.pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).json();
}
