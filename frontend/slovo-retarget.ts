import type { VRM, VRMHumanBoneName } from "@pixiv/three-vrm";
import { Euler, Matrix4, Quaternion, Vector3 } from "three";

import { pointAt, type DecodedClip } from "./clip";
import type { BonePose, ClipParts, FingerPose, Landmark, RetargetedFrame } from "./retarget";

const ZERO = { x: 0, y: 0, z: 0 };
const X = new Vector3(1, 0, 0);
const Y = new Vector3(0, 1, 0);
const Z = new Vector3(0, 0, 1);

const SIDES = [
  { side: "left", prefix: "Left", part: "hand_l", sign: 1, pose: [11, 13, 15, 19, 17] },
  { side: "right", prefix: "Right", part: "hand_r", sign: -1, pose: [12, 14, 16, 20, 18] },
] as const;

const FINGERS = [
  ["Index", 5],
  ["Middle", 9],
  ["Ring", 13],
  ["Little", 17],
] as const;

/** Анатомические пределы (радианы) для чистого ретаргета без вывихов. */
const MAX_SPINE_PITCH = 0.14; // ±8°
const MAX_SPINE_YAW = 0.32; // ±18°
const MAX_SPINE_ROLL = 0.18; // ±10°
const MAX_HEAD_PITCH = 0.16; // ±9°
const MAX_HEAD_YAW = 0.35; // ±20°
const MAX_HEAD_ROLL = 0.22; // ±12.5°
const MAX_FOREARM_TWIST = (145 * Math.PI) / 180; // ±145° анатомическая пронация/супинация
const MAX_TWIST_STEP = (24 * Math.PI) / 180; // не более 24° за кадр — убирает паразитное кручение рук
const MAX_WRIST_SWING = (85 * Math.PI) / 180; // 85° (0° осевого скручивания)
const MIN_ELBOW_COS = Math.cos((145 * Math.PI) / 180); // сгиб локтя не более 145°

export type SlovoRetargetState = {
  twist?: Partial<Record<"left" | "right", number>>;
  elbowFwd?: Partial<Record<"left" | "right", Vector3>>;
  /** Базовый медианный наклон корпуса клипа (снимает смещение бёдер вне кадра). */
  baselineSpinePitch?: number;
  /** Базовый медианный наклон головы клипа (выравнивает взгляд в камеру). */
  baselineHeadPitch?: number;
  /** Медианная ширина плеч человека по клипу (стабилизирует масштаб). */
  medianMpShW?: number;
  /** Медианная длина руки человека по клипу. */
  medianMpArmLen?: number;
};

/** Старые клипы Slovo хранят позу в метрах без метки, а кисти в координатах кадра. */
export function slovoSpace(clip: DecodedClip): "world" | "legacy" | null {
  if (clip.coordinate_space === "mediapipe-world") return "world";
  const { pose, hand_l, hand_r, face } = clip.offsets;
  if (pose?.count !== 33 || hand_l?.count !== 21 || hand_r?.count !== 21 || face) return null;
  const middle = Math.floor(clip.frames / 2);
  const leftShoulder = pointAt(clip, middle, pose.start + 11)!;
  const rightShoulder = pointAt(clip, middle, pose.start + 12)!;
  const leftHip = pointAt(clip, middle, pose.start + 23)!;
  const rightHip = pointAt(clip, middle, pose.start + 24)!;
  const hipsCentered =
    Math.abs(leftHip[0] + rightHip[0]) < 0.2 && Math.abs(leftHip[1] + rightHip[1]) < 0.2;
  return hipsCentered && Math.max(leftShoulder[1], rightShoulder[1]) < -0.1 ? "legacy" : null;
}

/** MediaPipe: x вправо по кадру, y вниз, z от камеры. VRM смотрит вдоль +z. */
export function mpVector(point: Landmark, legacyHand = false): Vector3 {
  // z экранной кисти измеряется в долях ширины, как x. Для старых клипов
  // ширина/высота не сохранены, используем типичный вертикальный кадр Slovo.
  return new Vector3(point.x, -point.y * (legacyHand ? 16 / 9 : 1), -point.z);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function wrapPi(angle: number): number {
  const turn = 2 * Math.PI;
  return angle - turn * Math.round(angle / turn);
}

function direction(points: Vector3[], from: number, to: number): Vector3 {
  return points[to].clone().sub(points[from]);
}

function usable(v: Vector3): boolean {
  return Number.isFinite(v.lengthSq()) && v.lengthSq() > 1e-10;
}

function basis(forward: Vector3, across: Vector3): Quaternion | null {
  if (!usable(forward)) return null;
  const x = forward.clone().normalize();
  const z = new Vector3().crossVectors(x, across);
  if (!usable(z)) return null;
  z.normalize();
  const y = new Vector3().crossVectors(z, x);
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z));
}

/** Поворот, совмещающий ортонормированный базис (a0, b0) с (a1, b1). */
function frameRotation(a0: Vector3, b0: Vector3, a1: Vector3, b1: Vector3): Quaternion {
  const q0 = basisFromPair(a0, b0);
  const q1 = basisFromPair(a1, b1);
  if (!q0 || !q1) return aim(a0.clone(), a1);
  return q1.multiply(q0.invert());
}

function basisFromPair(primary: Vector3, secondary: Vector3): Quaternion | null {
  if (!usable(primary)) return null;
  const x = primary.clone().normalize();
  const proj = secondary.clone().addScaledVector(x, -secondary.dot(x));
  if (!usable(proj)) return null;
  const y = proj.normalize();
  const z = new Vector3().crossVectors(x, y);
  if (!usable(z)) return null;
  z.normalize();
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z));
}

function aim(rest: Vector3, target: Vector3): Quaternion {
  const rotation = new Quaternion();
  if (usable(rest) && usable(target)) {
    rotation.setFromUnitVectors(rest.clone().normalize(), target.clone().normalize());
  }
  return rotation;
}

function clampQuaternionAngle(q: Quaternion, maxRad: number): Quaternion {
  const out = q.clone();
  if (out.w < 0) out.set(-out.x, -out.y, -out.z, -out.w);
  const half = Math.acos(clamp(out.w, -1, 1));
  const angle = 2 * half;
  if (angle <= maxRad || angle < 1e-6) return out;
  const s = Math.sin(maxRad / 2) / Math.sin(half);
  return new Quaternion(out.x * s, out.y * s, out.z * s, Math.cos(maxRad / 2));
}

/** Разложение q = twist * swing вокруг единичной оси axis. */
function swingTwist(q: Quaternion, axis: Vector3): { twistAngle: number; twist: Quaternion; swing: Quaternion } {
  const a = axis.clone().normalize();
  const qn = q.clone();
  if (qn.w < 0) qn.set(-qn.x, -qn.y, -qn.z, -qn.w);
  const dot = qn.x * a.x + qn.y * a.y + qn.z * a.z;
  const twist = new Quaternion(a.x * dot, a.y * dot, a.z * dot, qn.w);
  if (twist.lengthSq() < 1e-10) {
    return { twistAngle: 0, twist: new Quaternion(), swing: qn };
  }
  twist.normalize();
  const twistAngle = 2 * Math.atan2(twist.x * a.x + twist.y * a.y + twist.z * a.z, twist.w);
  const swing = twist.clone().invert().multiply(qn);
  return { twistAngle: wrapPi(twistAngle), twist, swing };
}

function localRotation(parent: Quaternion, rotation: Quaternion) {
  const { x, y, z } = new Euler().setFromQuaternion(parent.clone().invert().multiply(rotation), "XYZ");
  return { x, y, z };
}

function restVector(vrm: VRM, name: VRMHumanBoneName): Vector3 {
  const position = vrm.humanoid.normalizedRestPose?.[name]?.position;
  if (!position) return new Vector3();
  // Solve in the same forward-facing space as the captured landmarks.
  const sign = vrm.meta?.metaVersion === "0" ? -1 : 1;
  return new Vector3(sign * position[0], position[1], sign * position[2]);
}

function sumRestChain(vrm: VRM, names: VRMHumanBoneName[]): Vector3 {
  const total = new Vector3();
  for (const name of names) {
    total.add(restVector(vrm, name));
  }
  return total;
}

type VrmMetrics = {
  shW: number;
  torsoH: number;
  shoulderOffset: Record<"left" | "right", Vector3>;
  upperRest: Record<"left" | "right", Vector3>;
  lowerRest: Record<"left" | "right", Vector3>;
  hasShoulder: Record<"left" | "right", boolean>;
  hasNeck: boolean;
  hasHead: boolean;
};

function readVrmMetrics(vrm: VRM): VrmMetrics {
  const torsoChain: VRMHumanBoneName[] = ["chest", "upperChest"];
  const leftSh = sumRestChain(vrm, [...torsoChain, "leftShoulder", "leftUpperArm"]);
  const rightSh = sumRestChain(vrm, [...torsoChain, "rightShoulder", "rightUpperArm"]);
  const shCenter = leftSh.clone().lerp(rightSh, 0.5);
  const shW = Math.max(0.05, leftSh.distanceTo(rightSh));
  const spineToHips = restVector(vrm, "spine");
  const torsoH = Math.max(shW * 1.1, Math.abs(shCenter.y + spineToHips.y));

  const upperLeft = restVector(vrm, "leftLowerArm");
  const lowerLeft = restVector(vrm, "leftHand");
  const upperRight = restVector(vrm, "rightLowerArm");
  const lowerRight = restVector(vrm, "rightHand");

  return {
    shW,
    torsoH,
    shoulderOffset: {
      left: leftSh.clone().sub(shCenter),
      right: rightSh.clone().sub(shCenter),
    },
    upperRest: {
      left: usable(upperLeft) ? upperLeft : new Vector3(1, 0, 0),
      right: usable(upperRight) ? upperRight : new Vector3(-1, 0, 0),
    },
    lowerRest: {
      left: usable(lowerLeft) ? lowerLeft : new Vector3(1, 0, 0),
      right: usable(lowerRight) ? lowerRight : new Vector3(-1, 0, 0),
    },
    hasShoulder: {
      left: Boolean(vrm.humanoid.getNormalizedBoneNode("leftShoulder")),
      right: Boolean(vrm.humanoid.getNormalizedBoneNode("rightShoulder")),
    },
    hasNeck: Boolean(vrm.humanoid.getNormalizedBoneNode("neck")),
    hasHead: Boolean(vrm.humanoid.getNormalizedBoneNode("head")),
  };
}

/** Измерить «сырой» наклон корпуса и головы для оценки базовой линии клипа. */
export function measureBodyHeadPitch(posePoints: Landmark[]): { spinePitch: number; headPitch: number | null } {
  const pose = posePoints.map((p) => mpVector(p));
  const center = (a: number, b: number) => pose[a].clone().lerp(pose[b], 0.5);
  const rawBody = basis(direction(pose, 12, 11), center(11, 12).sub(center(23, 24))) ?? new Quaternion();
  const spineEuler = new Euler().setFromQuaternion(rawBody, "XYZ");

  let headPitch: number | null = null;
  const earLine = direction(pose, 8, 7);
  if (earLine.length() > 0.08) {
    const earMid = center(7, 8);
    const noseFwd = pose[0].clone().sub(earMid);
    if (noseFwd.length() > 0.04) {
      const z = noseFwd.normalize();
      const y = new Vector3().crossVectors(z, earLine);
      if (usable(y)) {
        y.normalize();
        const x = new Vector3().crossVectors(y, z).normalize();
        const headQ = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z));
        headPitch = new Euler().setFromQuaternion(headQ, "XYZ").x;
      }
    }
  }
  return { spinePitch: spineEuler.x, headPitch };
}

/**
 * Преобразовать точку из пространства человека (относительно центра плеч)
 * в пространство VRM с сохранением и ширины груди, и вытянутой длины руки.
 */
function mapBodyPoint(
  rel: Vector3,
  halfMpSh: number,
  halfVrmSh: number,
  armScale: number,
): Vector3 {
  const absX = Math.abs(rel.x);
  const shRatio = halfVrmSh / halfMpSh;
  // У узкоплечих моделей (напр. AvatarSample_D) кисти пропорциональны длине руки, а не узким плечам.
  // Если сжимать X по ширине плеч (0.64×), две кисти сталкиваются и проходят друг сквозь друга.
  if (shRatio < armScale) {
    const scaleX = armScale * 0.92;
    return new Vector3(rel.x * scaleX, rel.y * armScale, rel.z * armScale);
  }
  const mappedX =
    absX <= halfMpSh
      ? rel.x * shRatio
      : Math.sign(rel.x) * (halfVrmSh + (absX - halfMpSh) * armScale);
  return new Vector3(mappedX, rel.y * armScale, rel.z * armScale);
}

/**
 * Вычислить глубину проникновения точки (в локальной СК корпуса относительно центра плеч)
 * внутрь грудной клетки аватара. Возвращает 0, если точка снаружи, иначе величину сдвига по +Z.
 */
function torsoPenetrationZ(local: Vector3, vrmShW: number, vrmTorsoH: number): number {
  if (local.y > vrmShW * 0.12 || local.y < -vrmTorsoH * 1.05) return 0;
  // Грудная клетка и жилет строго внутри ширины плеч (±0.49 shW), но выступают вперёд по +Z.
  const rx = vrmShW * 0.49;
  const rz = vrmShW * 0.64;
  const nx = local.x / rx;
  if (Math.abs(nx) >= 1) return 0;
  const surfaceZ = rz * Math.sqrt(Math.max(0, 1 - nx * nx));
  if (local.z > -rz * 0.65 && local.z < surfaceZ) {
    return surfaceZ - local.z;
  }
  return 0;
}

/** Не давать кисти проваливаться внутрь грудной клетки аватара. */
function keepOutsideTorso(
  wristFromShCenter: Vector3,
  bodyQ: Quaternion,
  vrmShW: number,
  vrmTorsoH: number,
): Vector3 {
  const local = wristFromShCenter.clone().applyQuaternion(bodyQ.clone().invert());
  const pen = torsoPenetrationZ(local, vrmShW, vrmTorsoH);
  if (pen > 0) {
    local.z += pen;
    return local.applyQuaternion(bodyQ);
  }
  return wristFromShCenter;
}

/** Аналитическая 2-костная IK руки с направлением локтя (pole vector). */
function solveTwoBoneArm(
  shoulderPos: Vector3,
  targetWrist: Vector3,
  poleHint: Vector3,
  L1: number,
  L2: number,
  sideSign: number,
): { upperDir: Vector3; lowerDir: Vector3 } {
  const toTarget = targetWrist.clone().sub(shoulderPos);
  const rawDist = toTarget.length();
  const minDist = Math.max(
    Math.abs(L1 - L2) + 0.015,
    Math.sqrt(Math.max(0.0001, L1 * L1 + L2 * L2 + 2 * L1 * L2 * MIN_ELBOW_COS)),
  );
  const maxDist = (L1 + L2) * 0.9995;
  const d = clamp(rawDist, minDist, maxDist);
  const dir = rawDist > 1e-6 ? toTarget.clone().divideScalar(rawDist) : new Vector3(sideSign, -1, 0).normalize();

  const cosA = clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -1, 1);
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));

  // Проекция направления локтя перпендикулярно линии плечо→запястье.
  const bendAxis = poleHint.clone().addScaledVector(dir, -poleHint.dot(dir));
  if (bendAxis.lengthSq() < 1e-6) {
    const fallback = new Vector3(sideSign * 0.4, -0.5, -0.75);
    bendAxis.copy(fallback).addScaledVector(dir, -fallback.dot(dir));
    if (bendAxis.lengthSq() < 1e-6) {
      bendAxis.crossVectors(dir, Y);
    }
  }
  bendAxis.normalize();

  const upperVec = dir.clone().multiplyScalar(L1 * cosA).addScaledVector(bendAxis, L1 * sinA);
  const lowerVec = dir.clone().multiplyScalar(d).sub(upperVec);
  return {
    upperDir: upperVec.normalize(),
    lowerDir: lowerVec.normalize(),
  };
}

/** Безопасный расчёт угла сгиба фаланги без перескока atan2 из +180° в -180° → 0°. */
function hingeCurl(
  forwardProj: number,
  palmDownProj: number,
  minRad: number,
  maxRad: number,
): number {
  if (forwardProj < -0.15 && palmDownProj < 0) return maxRad;
  return clamp(Math.atan2(palmDownProj, forwardProj), minRad, maxRad);
}

/** Анатомический ретаргет пальцев (1-DoF шарниры на средних/концевых фалангах, без скручивания). */
function solveFingers(
  vrm: VRM,
  side: "left" | "right",
  prefix: "Left" | "Right",
  sideSign: 1 | -1,
  hand: Vector3[] | undefined,
  detected: boolean,
  handQ: Quaternion,
  weight: number,
): FingerPose {
  const fingers: FingerPose = {};
  const handInv = handQ.clone().invert();
  const palmLen = detected && hand ? Math.max(0.03, hand[0].distanceTo(hand[9])) : 0.088;

  // Четыре основных пальца: Proximal (сгиб + лёгкое разведение), Intermediate и Distal (только 1-DoF сгиб).
  for (const [finger, first] of FINGERS) {
    if (!detected || !hand || weight <= 1e-4) {
      fingers[`${prefix}${finger}Proximal`] = ZERO;
      fingers[`${prefix}${finger}Intermediate`] = ZERO;
      fingers[`${prefix}${finger}Distal`] = ZERO;
      continue;
    }

    const d0 = direction(hand, first, first + 1);
    const d1 = direction(hand, first + 1, first + 2);
    const d2 = direction(hand, first + 2, first + 3);
    if (!usable(d0) || !usable(d1) || !usable(d2)) {
      fingers[`${prefix}${finger}Proximal`] = ZERO;
      fingers[`${prefix}${finger}Intermediate`] = ZERO;
      fingers[`${prefix}${finger}Distal`] = ZERO;
      continue;
    }

    const restSeg = restVector(vrm, `${side}${finger}Intermediate` as VRMHumanBoneName);
    const restDir = usable(restSeg) ? restSeg.clone().normalize() : new Vector3(sideSign, 0, 0);
    const restCurl = Math.atan2(-restDir.y, sideSign * restDir.x);
    const restSplay = Math.atan2(restDir.z, sideSign * restDir.x);

    const v0 = d0.clone().normalize().applyQuaternion(handInv);
    const out0 = sideSign * v0.x;
    const down0 = -v0.y;
    let curl0 = hingeCurl(out0, down0, -0.18 + restCurl, 1.66 + restCurl) - restCurl;
    curl0 = clamp(curl0, -0.18, 1.66); // -10°..95°

    // Предварительно оцениваем сгиб средней фаланги и близость кончика пальца к ладони:
    // когда палец поджат в кулак (напр. жест «1» / «ЕДИНСТВЕННЫЙ» / «ТЫ»), пястно-фаланговый
    // сустав (Proximal) обязан сгибаться вместе с ним, а не торчать вверх из-за сжатия Z.
    const q0Initial = new Quaternion().setFromEuler(new Euler(0, 0, -sideSign * curl0, "XYZ"));
    const v1Initial = d1.clone().normalize().applyQuaternion(handInv).applyQuaternion(q0Initial.invert());
    const curl1Initial = hingeCurl(sideSign * v1Initial.x, -v1Initial.y, 0, 1.85);
    const tipToMcp = hand[first + 3].distanceTo(hand[first]) / palmLen;
    if (curl1Initial > 0.90 && tipToMcp < 0.62) {
      const fistFactor = smoothstep(0.62, 0.32, tipToMcp) * smoothstep(0.90, 1.35, curl1Initial);
      curl0 = Math.max(curl0, fistFactor * 1.32);
    }

    // При сгибании пальцев в кулак анатомически разведение (splay) гасится;
    // лёгкая мёртвая зона и демпфирование не дают сомкнутым пальцам «веером» расходиться от шума.
    const splayScale = Math.cos(clamp(curl0, 0, Math.PI / 2));
    const rawSplay = Math.atan2(v0.z, Math.hypot(Math.max(0.05, out0), Math.max(0, down0))) - restSplay;
    const deadSplay =
      Math.abs(rawSplay) <= 0.07 ? 0 : Math.sign(rawSplay) * (Math.abs(rawSplay) - 0.07);
    const splay0 = clamp(deadSplay * 0.72 * splayScale, -0.26, 0.26); // ±15°

    const rotY0 = -sideSign * splay0 * weight;
    const rotZ0 = -sideSign * curl0 * weight;
    fingers[`${prefix}${finger}Proximal`] = { x: 0, y: rotY0, z: rotZ0 };

    const q0 = new Quaternion().setFromEuler(new Euler(0, -sideSign * splay0, -sideSign * curl0, "XYZ"));
    const v1 = d1.clone().normalize().applyQuaternion(handInv).applyQuaternion(q0.clone().invert());
    const curl1 = hingeCurl(sideSign * v1.x, -v1.y, 0, 1.85); // 0°..106°
    fingers[`${prefix}${finger}Intermediate`] = { x: 0, y: 0, z: -sideSign * curl1 * weight };

    const q1 = q0.clone().multiply(new Quaternion().setFromEuler(new Euler(0, 0, -sideSign * curl1, "XYZ")));
    const v2 = d2.clone().normalize().applyQuaternion(handInv).applyQuaternion(q1.clone().invert());
    // Сухожильная связь DIP-PIP: концевая фаланга не может загнуться на 80° при прямой средней фаланге.
    const maxDistal = Math.min(1.45, curl1 * 0.85 + 0.32);
    const curl2 = curl1 > 0.7
      ? hingeCurl(sideSign * v2.x, -v2.y, 0, maxDistal)
      : clamp(Math.atan2(-v2.y, sideSign * v2.x), 0, maxDistal);
    fingers[`${prefix}${finger}Distal`] = { x: 0, y: 0, z: -sideSign * curl2 * weight };
  }

  // Большой палец: Metacarpal (выходной ключ ThumbIntermediate), Proximal, Distal.
  if (!detected || !hand || weight <= 1e-4) {
    fingers[`${prefix}ThumbIntermediate`] = ZERO;
    fingers[`${prefix}ThumbProximal`] = ZERO;
    fingers[`${prefix}ThumbDistal`] = ZERO;
  } else {
    const t0 = direction(hand, 1, 2);
    const t1 = direction(hand, 2, 3);
    const t2 = direction(hand, 3, 4);
    const restMeta = restVector(vrm, `${side}ThumbProximal` as VRMHumanBoneName);
    const restProx = restVector(vrm, `${side}ThumbDistal` as VRMHumanBoneName);
    const r0 = usable(restMeta) ? restMeta.clone().normalize() : new Vector3(sideSign * 0.7, -0.06, 0.71).normalize();
    const r1 = usable(restProx) ? restProx.clone().normalize() : r0.clone();

    // 1. Metacarpal (CMC): противопоставление большого пальца, без выкручивания.
    const v0 = usable(t0) ? t0.normalize().applyQuaternion(handInv) : r0.clone();
    const q0Full = clampQuaternionAngle(aim(r0, v0), 0.95);
    const q0 = new Quaternion().slerp(q0Full, weight);
    fingers[`${prefix}ThumbIntermediate`] = localRotation(new Quaternion(), q0);

    // 2. Proximal (MCP): сгиб и лёгкое приведение.
    const parent1Inv = handInv.clone().premultiply(q0Full.clone().invert());
    const v1 = usable(t1) ? t1.normalize().applyQuaternion(parent1Inv) : r1.clone();
    // Защита от обратного выгибания большого пальца вверх (+Y) от ладони.
    if (v1.y > 0.25) {
      v1.y = 0.25;
      v1.normalize();
    }
    const q1Full = clampQuaternionAngle(aim(r1, v1), 1.22);
    const q1 = new Quaternion().slerp(q1Full, weight);
    fingers[`${prefix}ThumbProximal`] = localRotation(new Quaternion(), q1);

    // 3. Distal (IP): чистый 1-DoF шарнир внутрь к ладони.
    const parent2Inv = parent1Inv.clone().premultiply(q1Full.clone().invert());
    const v2 = usable(t2) ? t2.normalize().applyQuaternion(parent2Inv) : r1.clone();
    const curlRef = new Vector3(-sideSign * 0.5, -0.7, -0.5);
    curlRef.addScaledVector(r1, -curlRef.dot(r1));
    if (usable(curlRef)) {
      curlRef.normalize();
      const hingeAxis = new Vector3().crossVectors(r1, curlRef).normalize();
      const curl2 = hingeCurl(v2.dot(r1), v2.dot(curlRef), -0.15, 1.35);
      const q2 = new Quaternion().setFromAxisAngle(hingeAxis, curl2 * weight);
      fingers[`${prefix}ThumbDistal`] = localRotation(new Quaternion(), q2);
    } else {
      fingers[`${prefix}ThumbDistal`] = ZERO;
    }
  }

  return fingers;
}

/** Базис ладони в исходной позе модели. */
function inverseRestPalm(vrm: VRM, side: "left" | "right", outward: Vector3): Quaternion {
  const middle = restVector(vrm, `${side}MiddleProximal`);
  const across = restVector(vrm, `${side}LittleProximal`).sub(restVector(vrm, `${side}IndexProximal`));
  return (basis(middle, across) ?? basis(outward, new Vector3(0, 0, side === "left" ? -1 : 1))!).invert();
}

export function retargetSlovo(
  vrm: VRM,
  parts: ClipParts,
  legacy: boolean,
  weights: Partial<Record<"hand_l" | "hand_r", number>> = {},
  stateOrTwist: SlovoRetargetState | Partial<Record<"left" | "right", number>> = {},
): RetargetedFrame {
  const frame: RetargetedFrame = {
    hasPose: false,
    bones: null,
    leftFingers: null,
    rightFingers: null,
    face: null,
    world: true,
  };
  if (parts.pose?.length !== 33) return frame;

  // Обратная совместимость: допускаем передачу как нового `SlovoRetargetState`, так и старого `{ left, right }`.
  const state: SlovoRetargetState =
    "twist" in stateOrTwist ||
    "baselineSpinePitch" in stateOrTwist ||
    "elbowFwd" in stateOrTwist ||
    "medianMpShW" in stateOrTwist
      ? (stateOrTwist as SlovoRetargetState)
      : { twist: stateOrTwist as Partial<Record<"left" | "right", number>> };
  state.twist ??= {};
  state.elbowFwd ??= {};

  const metrics = readVrmMetrics(vrm);
  const pose = parts.pose.map((point) => mpVector(point));
  const center = (a: number, b: number) => pose[a].clone().lerp(pose[b], 0.5);
  const mpShC = center(11, 12);
  const instantMpShW = pose[11].distanceTo(pose[12]);
  const mpShW = state.medianMpShW && state.medianMpShW > 0.08 ? state.medianMpShW : Math.max(0.08, instantMpShW);

  // 1. Стабилизированный корпус: убираем паразитный постоянный наклон вперёд от обрезанных бёдер.
  const rawBody = basis(direction(pose, 12, 11), mpShC.clone().sub(center(23, 24))) ?? new Quaternion();
  const rawBodyEuler = new Euler().setFromQuaternion(rawBody, "XYZ");
  const baselinePitch = state.baselineSpinePitch ?? 0;
  const spineEuler = new Euler(
    clamp((rawBodyEuler.x - baselinePitch) * 0.55, -MAX_SPINE_PITCH, MAX_SPINE_PITCH),
    clamp(rawBodyEuler.y * 0.72, -MAX_SPINE_YAW, MAX_SPINE_YAW),
    clamp(rawBodyEuler.z * 0.65, -MAX_SPINE_ROLL, MAX_SPINE_ROLL),
    "XYZ",
  );
  const body = new Quaternion().setFromEuler(spineEuler);

  const bones: BonePose = {
    Hips: { position: ZERO, rotation: ZERO },
    Spine: { x: spineEuler.x, y: spineEuler.y, z: spineEuler.z },
    LeftUpperLeg: ZERO, LeftLowerLeg: ZERO, RightUpperLeg: ZERO, RightLowerLeg: ZERO,
    LeftUpperArm: ZERO, LeftLowerArm: ZERO, LeftHand: ZERO,
    RightUpperArm: ZERO, RightLowerArm: ZERO, RightHand: ZERO,
  };

  // 2. Голова и шея: компенсируем остаточный наклон корпуса и мягко передаём поворот головы.
  if (metrics.hasNeck || metrics.hasHead) {
    let headTargetQ = new Quaternion();
    const earLine = direction(pose, 8, 7);
    if (earLine.length() > 0.08) {
      const noseFwd = pose[0].clone().sub(center(7, 8));
      if (noseFwd.length() > 0.04) {
        const z = noseFwd.normalize();
        const y = new Vector3().crossVectors(z, earLine);
        if (usable(y)) {
          y.normalize();
          const x = new Vector3().crossVectors(y, z).normalize();
          const headRaw = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z));
          const he = new Euler().setFromQuaternion(headRaw, "XYZ");
          headTargetQ = new Quaternion().setFromEuler(
            new Euler(
              clamp((he.x - (state.baselineHeadPitch ?? he.x)) * 0.45, -MAX_HEAD_PITCH, MAX_HEAD_PITCH),
              clamp(he.y * 0.65, -MAX_HEAD_YAW, MAX_HEAD_YAW),
              clamp(he.z * 0.55, -MAX_HEAD_ROLL, MAX_HEAD_ROLL),
              "XYZ",
            ),
          );
        }
      }
    }
    const headRel = body.clone().invert().multiply(headTargetQ);
    if (metrics.hasNeck && metrics.hasHead) {
      const neckQ = new Quaternion().slerp(headRel, 0.45);
      const headQ = new Quaternion().slerp(headRel, 0.55);
      bones.Neck = localRotation(new Quaternion(), neckQ);
      bones.Head = localRotation(new Quaternion(), headQ);
    } else if (metrics.hasHead) {
      bones.Head = localRotation(new Quaternion(), headRel);
    } else {
      bones.Neck = localRotation(new Quaternion(), headRel);
    }
  }

  // 3. Руки, ключицы, предплечья, кисти и пальцы.
  for (const { side, prefix, part, sign, pose: [shoulder, elbow, wrist, index, little] } of SIDES) {
    const rawUpper = direction(pose, shoulder, elbow);
    const rawLower = direction(pose, elbow, wrist);
    const upperRest = metrics.upperRest[side];
    const lowerRest = metrics.lowerRest[side];
    const L1 = Math.max(1e-4, upperRest.length());
    const L2 = Math.max(1e-4, lowerRest.length());
    const vrmArmLen = L1 + L2;
    const upperRestDir = upperRest.clone().divideScalar(L1);
    const lowerRestDir = lowerRest.clone().divideScalar(L2);
    const outward = X.clone().multiplyScalar(sign);

    // Для реалистичного гуманоидного VRM берём точные координаты локтя и запястья,
    // не растягивая предплечье к центру груди. Перенормировка сегментов нужна только
    // для синтетических ригов с неестественно широкими плечами (vrmShW >= vrmArmLen * 0.9).
    const mpL1 = rawUpper.length();
    const mpL2 = rawLower.length();
    const mpArmLen = state.medianMpArmLen && state.medianMpArmLen > 0.15
      ? state.medianMpArmLen
      : Math.max(0.15, mpL1 + mpL2);
    const useExactPositions = metrics.shW < vrmArmLen * 0.9;
    let mpElbowRel: Vector3;
    let mpWristRel: Vector3;
    if (useExactPositions) {
      mpElbowRel = pose[elbow].clone().sub(mpShC);
      mpWristRel = pose[wrist].clone().sub(mpShC);
    } else {
      const normUpper = usable(rawUpper)
        ? rawUpper.clone().normalize().multiplyScalar(mpArmLen * (L1 / vrmArmLen))
        : new Vector3(0, -mpArmLen * (L1 / vrmArmLen), 0);
      const normLower = usable(rawLower)
        ? rawLower.clone().normalize().multiplyScalar(mpArmLen * (L2 / vrmArmLen))
        : new Vector3(0, -mpArmLen * (L2 / vrmArmLen), 0);
      mpElbowRel = pose[shoulder].clone().sub(mpShC).add(normUpper);
      mpWristRel = mpElbowRel.clone().add(normLower);
    }
    const armScale = vrmArmLen / mpArmLen;
    const mappedElbow = mapBodyPoint(mpElbowRel, mpShW * 0.5, metrics.shW * 0.5, armScale);
    const mappedWrist = mapBodyPoint(mpWristRel, mpShW * 0.5, metrics.shW * 0.5, armScale);
    const safeWrist = keepOutsideTorso(mappedWrist, body, metrics.shW, metrics.torsoH);

    // Реальная позиция плечевого сустава VRM с учётом поворота корпуса.
    const vrmShoulderPos = metrics.shoulderOffset[side].clone().applyQuaternion(body);
    const elbowOffset = mappedElbow.clone().sub(vrmShoulderPos);
    // Когда локоть ниже плеч, лёгкий гравитационный ориентир держит его у корпуса без «крыльев».
    if (mappedElbow.y < -0.05 * vrmArmLen) {
      elbowOffset.y -= 0.08 * vrmArmLen;
    }
    const poleHint = usable(elbowOffset)
      ? elbowOffset.normalize()
      : new Vector3(sign * 0.35, -0.75, -0.55).normalize();

    let { upperDir, lowerDir } = solveTwoBoneArm(
      vrmShoulderPos,
      safeWrist,
      poleHint,
      L1,
      L2,
      sign,
    );

    // Защита от прохождения локтя и середины предплечья сквозь грудь/жилет при перекрёстных
    // и высоких жестах (например, когда рука идёт по диагонали к подбородку/противоположному плечу).
    if (useExactPositions) {
      const bodyInv = body.clone().invert();
      const solvedElbow = vrmShoulderPos.clone().addScaledVector(upperDir, L1);
      const solvedWrist = solvedElbow.clone().addScaledVector(lowerDir, L2);
      const sampleT = [0.25, 0.5, 0.75];
      let maxPen = torsoPenetrationZ(solvedElbow.clone().applyQuaternion(bodyInv), metrics.shW, metrics.torsoH);
      for (const t of sampleT) {
        const pt = solvedElbow.clone().lerp(solvedWrist, t).applyQuaternion(bodyInv);
        const pen = torsoPenetrationZ(pt, metrics.shW, metrics.torsoH);
        if (pen > maxPen) maxPen = pen;
      }
      if (maxPen > 0.002) {
        const pushedWrist = safeWrist
          .clone()
          .add(new Vector3(0, 0, maxPen * 0.85).applyQuaternion(body));
        const pushedPole = poleHint
          .clone()
          .add(new Vector3(sign * 0.35, 0, 0.85).applyQuaternion(body).multiplyScalar(clamp(maxPen * 6, 0.25, 1.1)))
          .normalize();
        ({ upperDir, lowerDir } = solveTwoBoneArm(
          vrmShoulderPos,
          pushedWrist,
          pushedPole,
          L1,
          L2,
          sign,
        ));
      }
    }

    // Мягкая помощь ключицы (LeftShoulder/RightShoulder) при подъёме или вынесении руки вперёд.
    let upperParentQ = body;
    if (metrics.hasShoulder[side]) {
      const localU = upperDir.clone().applyQuaternion(body.clone().invert());
      const elev = clamp(localU.y - 0.1, 0, 1) * 0.22;
      const prot = clamp(localU.z - 0.15, 0, 1) * 0.14;
      const shoulderLocalQ = new Quaternion().setFromEuler(
        new Euler(0, -sign * prot, sign * elev, "XYZ"),
      );
      bones[`${prefix}Shoulder`] = localRotation(new Quaternion(), shoulderLocalQ);
      upperParentQ = body.clone().multiply(shoulderLocalQ);
    }

    // Стабильный каркас плеча (закон Дондерса): ориентация плечевой кости плавно зависит от upperDir,
    // а не мечется на 60°–120° вокруг оси плеча при малейшем смещении запястья.
    const bendAngle = Math.acos(clamp(upperDir.dot(lowerDir), -1, 1));
    const rawBendFwd = lowerDir.clone().addScaledVector(upperDir, -lowerDir.dot(upperDir));
    const naturalFwd = new Vector3(-0.30 * sign, 0.18, 1.0).applyQuaternion(body);
    naturalFwd.addScaledVector(upperDir, -naturalFwd.dot(upperDir));
    if (!usable(naturalFwd)) {
      naturalFwd.copy(Y).applyQuaternion(body).addScaledVector(upperDir, -Y.dot(upperDir));
    }
    naturalFwd.normalize();

    let bendFwd = naturalFwd.clone();
    if (usable(rawBendFwd)) {
      const normBend = rawBendFwd.clone().normalize();
      const align = normBend.dot(naturalFwd);
      if (align > 0) {
        const bendWeight = smoothstep(0.45, 1.25, bendAngle) * 0.34 * align;
        bendFwd.lerp(normBend, bendWeight);
        bendFwd.addScaledVector(upperDir, -bendFwd.dot(upperDir));
        if (usable(bendFwd)) bendFwd.normalize();
        else bendFwd = naturalFwd.clone();
      }
    }
    const prevFwd = state.elbowFwd[side];
    if (prevFwd) {
      const prevProj = prevFwd.clone().addScaledVector(upperDir, -prevFwd.dot(upperDir));
      if (usable(prevProj) && prevProj.normalize().dot(bendFwd) > 0.2) {
        bendFwd = prevProj.lerp(bendFwd, 0.45).normalize();
      }
    }
    state.elbowFwd[side] = bendFwd.clone();

    const upperQ = frameRotation(upperRestDir, Z, upperDir, bendFwd);
    const unbentLowerDir = lowerRestDir.clone().applyQuaternion(upperQ);
    const lowerBaseQ = aim(unbentLowerDir, lowerDir).multiply(upperQ);

    // Ориентация кисти из 21 точки MediaPipe Hand (или мягкий фолбэк без переворотов).
    const hand = parts[part]?.map((point) => mpVector(point, legacy));
    const detectedBasis =
      hand?.length === 21 && (!legacy || hand.some((point) => Math.abs(point.z - hand[0].z) > 1e-4))
        ? basis(direction(hand, 0, 9), direction(hand, 5, 17))
        : null;
    const posePalm = basis(
      pose[index].clone().lerp(pose[little], 0.5).sub(pose[wrist]),
      direction(pose, index, little),
    );
    const restPalmInv = inverseRestPalm(vrm, side, outward);

    const weight = weights[part] ?? 1;
    let fallbackQ = lowerBaseQ.clone();
    if (posePalm) {
      const candidate = posePalm.clone().multiply(restPalmInv);
      // Когда кисть не отслеживается (опущена у пояса), позовые точки 17/19 часто «переворачивают» ладонь.
      // Принимаем позовую ориентацию только если она близка к естественному положению предплечья.
      const diff = candidate.angleTo(lowerBaseQ);
      if (diff < 1.35) {
        fallbackQ = lowerBaseQ.clone().slerp(candidate, weight > 0 ? 0.85 : 0.4);
      }
    }
    const detectedQ = detectedBasis ? detectedBasis.clone().multiply(restPalmInv) : null;
    const handTargetQ = detectedQ ? fallbackQ.clone().slerp(detectedQ, weight) : fallbackQ;

    // Swing-Twist разложение: ВСЁ пронационное вращение идёт в LowerArm, на Hand — ровно 0° осевого скручивания!
    const relHand = lowerBaseQ.clone().invert().multiply(handTargetQ);
    const { twistAngle } = swingTwist(relHand, lowerRestDir);

    let continuousTwist = clamp(twistAngle, -MAX_FOREARM_TWIST, MAX_FOREARM_TWIST);
    const lastTwist = state.twist[side];
    if (lastTwist !== undefined) {
      let delta = wrapPi(twistAngle - lastTwist);
      // Мёртвая зона и мягкое подавление мелкой Z-дрожи костяшек, чтобы рука не «крутилась» на месте.
      if (Math.abs(delta) < 0.07) {
        delta *= 0.2;
      } else {
        delta *= 0.65;
      }
      const limitedStep = clamp(delta, -MAX_TWIST_STEP, MAX_TWIST_STEP);
      continuousTwist = clamp(lastTwist + limitedStep, -MAX_FOREARM_TWIST, MAX_FOREARM_TWIST);
    }
    state.twist[side] = continuousTwist;

    const forearmTwistQ = new Quaternion().setFromAxisAngle(lowerRestDir, continuousTwist);
    const lowerQ = lowerBaseQ.clone().multiply(forearmTwistQ);

    // Оставшийся поворот кисти: убираем остаточный twist вокруг оси предплечья и ограничиваем угол сгибания.
    const rawHandLocal = lowerQ.clone().invert().multiply(handTargetQ);
    const { swing: pureWristSwing } = swingTwist(rawHandLocal, lowerRestDir);
    const clampedWristSwing = clampQuaternionAngle(pureWristSwing, MAX_WRIST_SWING);
    const handQ = lowerQ.clone().multiply(clampedWristSwing);

    bones[`${prefix}UpperArm`] = localRotation(upperParentQ, upperQ);
    bones[`${prefix}LowerArm`] = localRotation(upperQ, lowerQ);
    bones[`${prefix}Hand`] = localRotation(lowerQ, handQ);

    const fingers = solveFingers(
      vrm,
      side,
      prefix,
      sign,
      hand,
      Boolean(detectedBasis),
      handQ,
      weight,
    );
    if (side === "left") frame.leftFingers = fingers;
    else frame.rightFingers = fingers;
  }

  frame.hasPose = true;
  frame.bones = bones;
  return frame;
}
