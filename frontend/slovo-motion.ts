import type { VRM } from "@pixiv/three-vrm";

import { FACIAL_CHANNELS, type DecodedClip } from "./clip";
import { ease, lerpFrames } from "./clip-blend";
import { splitFrame, type FingerPose, type Landmark, type RetargetedFrame } from "./retarget";
import { measureBodyHeadPitch, retargetSlovo, type SlovoRetargetState } from "./slovo-retarget";

function trackedHand(hand: Landmark[] | undefined, legacy: boolean): hand is Landmark[] {
  if (hand?.length !== 21) return false;
  const wrist = hand[0];
  const middle = hand[9];
  // В мировых координатах (в метрах) ладонь 7–10 см, но в старых клипах Slovo
  // при ракурсе «в камеру» сжимается до ~2.8–4.4 см. Порог 2.5 см сохраняет живые
  // кадры Slovo и отсекает пустые нули / схлопнутый мусор на краю кадра.
  return legacy
    ? hand.some((point) => Math.abs(point.z - wrist.z) > 1e-4)
    : Math.hypot(wrist.x - middle.x, wrist.y - middle.y, wrist.z - middle.z) > 0.025;
}

function bridgeHand(before: Landmark[], after: Landmark[], t: number): Landmark[] {
  return before.map((point, i) => ({
    x: (point.x - before[0].x) * (1 - t) + (after[i].x - after[0].x) * t,
    y: (point.y - before[0].y) * (1 - t) + (after[i].y - after[0].y) * t,
    z: (point.z - before[0].z) * (1 - t) + (after[i].z - after[0].z) * t,
  }));
}

function palmNormal(hand: Landmark[]): [number, number, number] | null {
  const w = hand[0];
  const m = hand[9];
  const i = hand[5];
  const p = hand[17];
  const ax = m.x - w.x;
  const ay = m.y - w.y;
  const az = m.z - w.z;
  const bx = p.x - i.x;
  const by = p.y - i.y;
  const bz = p.z - i.z;
  const nx = ay * bz - az * by;
  const ny = az * bx - ax * bz;
  const nz = ax * by - ay * bx;
  const len = Math.hypot(nx, ny, nz);
  if (!Number.isFinite(len) || len < 1e-6) return null;
  return [nx / len, ny / len, nz / len];
}

function dot3(a: [number, number, number], b: [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function dist3(a: Landmark, b: Landmark): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) * 0.5 : sorted[mid];
}

function median3(a: number, b: number, c: number): number {
  if (a > b) {
    if (b > c) return b;
    return a > c ? c : a;
  }
  if (a > c) return a;
  return b > c ? c : b;
}

/**
 * Относительное опускание запястья вниз от линии плеч (в единицах ширины плеч;
 * в СК MediaPipe ось Y направлена вниз: < 0 — выше плеч, ~0.4 — грудь, > 0.95 — опущена у бедра).
 */
function wristDropRatio(pose: Landmark[] | undefined, wristIndex: 15 | 16): number {
  if (!pose || pose.length !== 33) return 0;
  const shW = Math.hypot(
    pose[11].x - pose[12].x,
    pose[11].y - pose[12].y,
    pose[11].z - pose[12].z,
  );
  if (shW < 0.06) return 0;
  const shY = (pose[11].y + pose[12].y) * 0.5;
  return (pose[wristIndex].y - shY) / shW;
}

/**
 * Убрать изолированные 1-кадровые «островки» детекции и короткие (1–4 кадра)
 * перевороты нормали ладони, чтобы `bridgeHand` плавно интерполировал кисть.
 */
function stripPalmFlipSpikes(tracked: (Landmark[] | undefined)[]): void {
  if (tracked.length >= 3) {
    for (let i = 0; i < tracked.length; i += 1) {
      if (!tracked[i]) continue;
      const hasPrev = i > 0 && Boolean(tracked[i - 1]);
      const hasNext = i + 1 < tracked.length && Boolean(tracked[i + 1]);
      if (!hasPrev && !hasNext) {
        tracked[i] = undefined;
      }
    }
  }

  const normals = tracked.map((hand) => (hand ? palmNormal(hand) : null));
  for (let span = 1; span <= 4; span += 1) {
    for (let i = 1; i + span < tracked.length; i += 1) {
      const before = normals[i - 1];
      const after = normals[i + span];
      if (!before || !after || dot3(before, after) < 0.30) continue;
      let flipped = true;
      for (let k = 0; k < span; k += 1) {
        const cur = normals[i + k];
        if (!cur || dot3(cur, before) > -0.15 || dot3(cur, after) > -0.15) {
          flipped = false;
          break;
        }
      }
      if (flipped) {
        for (let k = 0; k < span; k += 1) {
          tracked[i + k] = undefined;
          normals[i + k] = null;
        }
      }
    }
  }

  for (let pass = 0; pass < 2; pass += 1) {
    for (let i = 0; i < tracked.length; i += 1) {
      const cur = normals[i];
      if (!cur) continue;
      const prev = i > 0 ? normals[i - 1] : null;
      const next = i + 1 < tracked.length ? normals[i + 1] : null;
      if (!prev && next && dot3(cur, next) < -0.15) {
        tracked[i] = undefined;
        normals[i] = null;
      } else if (prev && !next && dot3(cur, prev) < -0.15) {
        tracked[i] = undefined;
        normals[i] = null;
      }
    }
  }
}

/** Сгладить относительные координаты костяшек ладони внутри непрерывных участков трекинга. */
function smoothTrackedHands(tracked: (Landmark[] | undefined)[]): (Landmark[] | undefined)[] {
  if (tracked.length < 3) return tracked;
  return tracked.map((hand, i) => {
    if (!hand) return undefined;
    const prev = tracked[i - 1];
    const next = tracked[i + 1];
    if (!prev || !next) return hand;
    const w = hand[0];
    const pw = prev[0];
    const nw = next[0];
    return hand.map((pt, j) => {
      if (j === 0) return pt;
      const rx = (pt.x - w.x) * 0.55 + ((prev[j].x - pw.x) + (next[j].x - nw.x)) * 0.225;
      const ry = (pt.y - w.y) * 0.55 + ((prev[j].y - pw.y) + (next[j].y - nw.y)) * 0.225;
      const rz = (pt.z - w.z) * 0.55 + ((prev[j].z - pw.z) + (next[j].z - nw.z)) * 0.225;
      return { x: w.x + rx, y: w.y + ry, z: w.z + rz };
    });
  });
}

function handTrack(
  hands: (Landmark[] | undefined)[],
  poses: (Landmark[] | undefined)[],
  wristIndex: 15 | 16,
  fps: number,
  legacy: boolean,
  isPassiveArm: boolean,
) {
  // Для полностью неактивной руки (одноручный жест, вторая рука висит вдоль тела)
  // полностью гасим шумные ложные срабатывания кисти у нижнего края кадра.
  if (isPassiveArm) {
    return hands.map(() => ({ hand: undefined, weight: 0 }));
  }

  const drops = poses.map((p) => wristDropRatio(p, wristIndex));
  const trackedRaw = hands.map((hand, i) => {
    if (!trackedHand(hand, legacy)) return undefined;
    // Если рука опущена низко у бедра (drop > 0.98) в многокадровом клипе,
    // детектор кисти у края кадра часто выдаёт вывернутую на 150° ладонь.
    if (hands.length >= 6 && drops[i] > 0.98) return undefined;
    return hand;
  });
  stripPalmFlipSpikes(trackedRaw);
  const tracked = smoothTrackedHands(trackedRaw);

  // Когда рука поднята в рабочей зоне жеста (drop < 0.88), интерполируем кисть через
  // внутренние перекрытия вплоть до 0.85 с, чтобы предплечье не крутилось в 0° и обратно.
  const activeBridgeLimit = Math.max(6, Math.round(fps * 0.85));
  const restBridgeLimit = Math.max(1, Math.round(fps * 0.14));
  const fade = Math.max(2, Math.round(fps * 0.16));

  const next = new Array<number>(tracked.length);
  let nearest = Infinity;
  for (let i = tracked.length - 1; i >= 0; i -= 1) {
    if (tracked[i]) nearest = i;
    next[i] = nearest;
  }

  let previous = -Infinity;
  return tracked.map((hand, i) => {
    if (hand) {
      previous = i;
      return { hand, weight: 1 };
    }
    const after = next[i];
    const raised = drops[i] < 0.88;
    const limit = raised ? activeBridgeLimit : restBridgeLimit;
    if (Number.isFinite(previous) && Number.isFinite(after) && after - previous - 1 <= limit) {
      return {
        hand: bridgeHand(tracked[previous]!, tracked[after]!, (i - previous) / (after - previous)),
        weight: 1,
      };
    }
    const closest = i - previous <= after - i ? previous : after;
    const distance = Math.abs(closest - i);
    return distance <= fade
      ? { hand: tracked[closest], weight: ease(1 - distance / (fade + 1)) }
      : { hand: undefined, weight: 0 };
  });
}

/**
 * Заморозить покоящуюся нерабочую руку в одноручных жестах (напр. «ТЫ», «ПЕТУХ»),
 * и подавить 1-кадровые выбросы глубины Z и сгладить позу.
 */
function smoothAndStabilizePoses(
  poses: (Landmark[] | undefined)[],
): { poses: (Landmark[] | undefined)[]; passiveLeft: boolean; passiveRight: boolean } {
  if (poses.length < 3) {
    return { poses, passiveLeft: false, passiveRight: false };
  }

  // 1. Подавление 1-кадровых телепортов (>20 см за 1 кадр).
  const despiked = poses.map((pose, i) => {
    if (!pose || pose.length !== 33 || i === 0 || i === poses.length - 1) return pose;
    const prev = poses[i - 1];
    const next = poses[i + 1];
    if (!prev || !next || prev.length !== 33 || next.length !== 33) return pose;
    let changed = false;
    const cleaned = pose.map((pt, j) => {
      const mid: Landmark = {
        x: (prev[j].x + next[j].x) * 0.5,
        y: (prev[j].y + next[j].y) * 0.5,
        z: (prev[j].z + next[j].z) * 0.5,
        visibility: pt.visibility,
      };
      if (dist3(pt, mid) > 0.20 && dist3(prev[j], next[j]) < 0.18) {
        changed = true;
        return mid;
      }
      return pt;
    });
    return changed ? cleaned : pose;
  });

  // 2. Определяем, является ли левая или правая рука полностью пассивной (одноручный жест).
  let passiveLeft = false;
  let passiveRight = false;
  if (despiked.length >= 8) {
    const leftDrops = despiked.map((p) => wristDropRatio(p, 15));
    const rightDrops = despiked.map((p) => wristDropRatio(p, 16));
    const minLeftDrop = Math.min(...leftDrops);
    const minRightDrop = Math.min(...rightDrops);
    // В одноручном жесте рабочая рука поднимается выше пояса (drop < 0.72),
    // а вторая всё время висит внизу (minDrop > 0.88).
    passiveLeft = minLeftDrop > 0.88 && minRightDrop < 0.72;
    passiveRight = minRightDrop > 0.88 && minLeftDrop < 0.72;
  }

  // Если рука пассивна весь жест — фиксируем её локоть и запястье на спокойной медианной позиции.
  const medianJoint = (idx: number): Landmark | null => {
    const xs: number[] = [];
    const ys: number[] = [];
    const zs: number[] = [];
    for (const p of despiked) {
      if (p && p.length === 33) {
        xs.push(p[idx].x);
        ys.push(p[idx].y);
        zs.push(p[idx].z);
      }
    }
    if (xs.length === 0) return null;
    return { x: median(xs), y: median(ys), z: median(zs), visibility: 1 };
  };

  const leftElMed = passiveLeft ? medianJoint(13) : null;
  const leftWrMed = passiveLeft ? medianJoint(15) : null;
  const rightElMed = passiveRight ? medianJoint(14) : null;
  const rightWrMed = passiveRight ? medianJoint(16) : null;

  const stabilized = despiked.map((pose) => {
    if (!pose || pose.length !== 33 || (!passiveLeft && !passiveRight)) return pose;
    const copy = [...pose];
    if (passiveLeft && leftElMed && leftWrMed) {
      copy[13] = { ...leftElMed, x: Math.max(leftElMed.x, pose[11].x + 0.03) };
      copy[15] = {
        ...leftWrMed,
        x: Math.max(leftWrMed.x, pose[11].x + 0.05),
        z: Math.min(leftWrMed.z, pose[11].z - 0.03),
      };
    }
    if (passiveRight && rightElMed && rightWrMed) {
      copy[14] = { ...rightElMed, x: Math.min(rightElMed.x, pose[12].x - 0.03) };
      copy[16] = {
        ...rightWrMed,
        x: Math.min(rightWrMed.x, pose[12].x - 0.05),
        z: Math.min(rightWrMed.z, pose[12].z - 0.03),
      };
    }
    return copy;
  });

  // 3. Два прохода симметричного сглаживания позы [0.22, 0.56, 0.22].
  const pass = (arr: (Landmark[] | undefined)[]) =>
    arr.map((pose, i) => {
      if (!pose || pose.length !== 33) return pose;
      const prev = arr[i - 1] ?? pose;
      const next = arr[i + 1] ?? pose;
      if (prev.length !== 33 || next.length !== 33) return pose;
      return pose.map((pt, j) => ({
        x: pt.x * 0.56 + (prev[j].x + next[j].x) * 0.22,
        y: pt.y * 0.56 + (prev[j].y + next[j].y) * 0.22,
        z: pt.z * 0.56 + (prev[j].z + next[j].z) * 0.22,
        visibility: pt.visibility,
      }));
    });

  return {
    poses: pass(pass(stabilized)),
    passiveLeft,
    passiveRight,
  };
}

function estimateClipState(poses: (Landmark[] | undefined)[]): SlovoRetargetState {
  const spinePitches: number[] = [];
  const headPitches: number[] = [];
  const shWidths: number[] = [];
  const armLens: number[] = [];

  for (const pose of poses) {
    if (!pose || pose.length !== 33) continue;
    const { spinePitch, headPitch } = measureBodyHeadPitch(pose);
    if (Number.isFinite(spinePitch)) spinePitches.push(spinePitch);
    if (headPitch !== null && Number.isFinite(headPitch)) headPitches.push(headPitch);

    const shW = dist3(pose[11], pose[12]);
    if (shW > 0.08 && shW < 1.2) shWidths.push(shW);

    const lArm = dist3(pose[11], pose[13]) + dist3(pose[13], pose[15]);
    const rArm = dist3(pose[12], pose[14]) + dist3(pose[14], pose[16]);
    if (lArm > 0.15 && lArm < 1.5) armLens.push(lArm);
    if (rArm > 0.15 && rArm < 1.5) armLens.push(rArm);
  }

  return {
    twist: {},
    elbowFwd: {},
    baselineSpinePitch: spinePitches.length >= 3 ? median(spinePitches) : 0,
    baselineHeadPitch: headPitches.length >= 3 ? median(headPitches) : undefined,
    medianMpShW: shWidths.length >= 3 ? median(shWidths) : undefined,
    medianMpArmLen: armLens.length >= 3 ? median(armLens) : undefined,
  };
}

/** 3-точечный медианный фильтр углов пальцев убирает одиночные «выстрелы» лишних пальцев. */
function despikeFingerSide(
  list: (FingerPose | null)[],
): (FingerPose | null)[] {
  if (list.length < 3) return list;
  return list.map((cur, i) => {
    if (!cur || i === 0 || i === list.length - 1) return cur;
    const prev = list[i - 1];
    const next = list[i + 1];
    if (!prev || !next) return cur;
    const out: FingerPose = {};
    for (const key of Object.keys(cur)) {
      const a = prev[key];
      const b = cur[key];
      const c = next[key];
      if (!a || !c) {
        out[key] = b;
      } else {
        out[key] = {
          x: median3(a.x, b.x, c.x),
          y: median3(a.y, b.y, c.y),
          z: median3(a.z, b.z, c.z),
        };
      }
    }
    return out;
  });
}

function despikeFingers(frames: RetargetedFrame[]): RetargetedFrame[] {
  if (frames.length < 3) return frames;
  const left = despikeFingerSide(frames.map((f) => f.leftFingers));
  const right = despikeFingerSide(frames.map((f) => f.rightFingers));
  return frames.map((f, i) => ({
    ...f,
    leftFingers: left[i],
    rightFingers: right[i],
  }));
}

function smoothRetargetedFrames(frames: RetargetedFrame[], alpha: number): RetargetedFrame[] {
  if (frames.length < 3) return frames;
  return frames.map((pose, i) =>
    lerpFrames(pose, lerpFrames(frames[i - 1] ?? pose, frames[i + 1] ?? pose, 0.5), alpha),
  );
}

/** Подготовить дорожку одного клипа с доступом к соседним исходным кадрам. */
export function prepareSlovoMotion(vrm: VRM, clip: DecodedClip, legacy: boolean): RetargetedFrame[] {
  const rawFrames = Array.from({ length: clip.frames }, (_, i) => splitFrame(clip, i));
  const capturedPoses = rawFrames.map((frame) => frame.pose);
  const { poses, passiveLeft, passiveRight } = smoothAndStabilizePoses(capturedPoses);
  const leftTrack = handTrack(
    rawFrames.map((frame) => frame.hand_l),
    poses,
    15,
    clip.fps,
    legacy,
    passiveLeft,
  );
  const rightTrack = handTrack(
    rawFrames.map((frame) => frame.hand_r),
    poses,
    16,
    clip.fps,
    legacy,
    passiveRight,
  );
  const state = estimateClipState(poses);
  const solved = rawFrames.map((parts, i) => {
    const left = leftTrack[i];
    const right = rightTrack[i];
    const frame = retargetSlovo(
      vrm,
      { ...parts, pose: poses[i], hand_l: left.hand, hand_r: right.hand },
      legacy,
      { hand_l: left.weight, hand_r: right.weight },
      state,
    );
    if (clip.facialTracks) {
      frame.expressions = {};
      for (const name of FACIAL_CHANNELS) {
        const track = clip.facialTracks[name];
        if (track) frame.expressions[name] = track[i];
      }
    }
    return frame;
  });
  const despiked = despikeFingers(solved);
  // Два прохода симметричного кватернионного сглаживания без фазовой задержки.
  return smoothRetargetedFrames(smoothRetargetedFrames(despiked, 0.38), 0.30);
}
