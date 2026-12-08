import type { VRM } from "@pixiv/three-vrm";
import { Euler, Object3D, Quaternion, Vector3 } from "three";
import { expect, it } from "vitest";

import { decodeClipPayload } from "./clip";
import { buildClipFixture } from "./clip.fixture";
import { ClipPlayer } from "./clip-player";
import { prepareSlovoMotion } from "./slovo-motion";
import { retargetSlovo, slovoSpace } from "./slovo-retarget";
import { applyRetargetedFrame, resetToNeutral } from "./vrm-rig";

it.each([[true, false], [false, false], [true, true], [false, true]])("переносит движение на правую руку (метка: %s, VRM 0: %s)", async (marked, vrm0) => {
  const spine = new Object3D();
  const bones: Record<string, Object3D> = { spine };
  for (const [side, sign] of [["left", 1], ["right", -1]] as const) {
    let parent = spine;
    for (const name of ["UpperArm", "LowerArm", "Hand"]) {
      const bone = new Object3D();
      bone.position.set(sign, 0, 0);
      parent.add(bone);
      bones[side + name] = parent = bone;
    }
  }
  for (const [finger, x, z] of [["Index", -0.2, -0.1], ["Middle", -0.2, 0], ["Little", -0.2, 0.1]] as const) {
    const bone = new Object3D();
    bone.position.set(x, 0, z);
    bones.rightHand.add(bone);
    bones[`right${finger}Proximal`] = bone;
  }
  if (vrm0) {
    const scene = new Object3D();
    scene.add(spine);
    scene.rotation.y = Math.PI;
    for (const bone of Object.values(bones)) bone.position.multiply(new Vector3(-1, 1, -1));
  }
  const rest = Object.fromEntries(Object.entries(bones).map(([name, bone]) => [
    name, { position: bone.position.toArray() },
  ]));
  const vrm = {
    meta: { metaVersion: vrm0 ? "0" : "1" },
    humanoid: {
      normalizedRestPose: rest,
      resetNormalizedPose: () => {},
      getNormalizedBoneNode: (name: string) => bones[name],
    },
  } as unknown as VRM;

  const points = Array.from({ length: 33 }, () => [0, 0, 0]);
  points[11] = [0.2, -0.4, 0]; // левая рука опущена
  points[13] = [0.2, -0.2, 0];
  points[15] = [0.2, 0.1, 0];
  points[12] = [-0.2, -0.4, 0]; // правый локоть в сторону, предплечье вверх и вперёд
  points[14] = [-0.4, -0.4, 0];
  points[16] = [-0.4, -0.6, -0.2];
  points[23] = [0.1, 0, 0];
  points[24] = [-0.1, 0, 0];

  const hand = Array.from({ length: 21 }, () => [0, 0, 0]);
  hand[9] = [0.2, 0, 0];
  hand[5] = [0.2, 0, 0.1];
  hand[17] = [0.2, 0, -0.1];
  const { payload } = buildClipFixture({
    frames: 1,
    layout: { pose: 33, hand_l: 21, hand_r: 21 },
    values: [...points.flat(), ...Array(63).fill(0), ...hand.flat()],
  });
  const clip = await decodeClipPayload(marked ? { ...payload, coordinate_space: "mediapipe-world" } : payload);
  expect(slovoSpace(clip)).toBe(marked ? "world" : "legacy");

  const player = new ClipPlayer(vrm);
  player.load(clip);
  player.tick();
  const forearm = (side: string) => bones[side + "Hand"].getWorldPosition(new Vector3())
    .sub(bones[side + "LowerArm"].getWorldPosition(new Vector3()))
    .normalize();

  expect(forearm("left").dot(new Vector3(0, -1, 0))).toBeCloseTo(1);
  expect(forearm("right").dot(new Vector3(0, 1, 1).normalize())).toBeCloseTo(1);
  const palm = bones.rightMiddleProximal.getWorldPosition(new Vector3())
    .sub(bones.rightHand.getWorldPosition(new Vector3())).normalize();
  expect(palm.x).toBeCloseTo(1);
  const across = bones.rightLittleProximal.getWorldPosition(new Vector3())
    .sub(bones.rightIndexProximal.getWorldPosition(new Vector3())).normalize();
  expect(across.z).toBeCloseTo(1);
});

function makeNarrowHumanoidVrm() {
  const hips = new Object3D();
  hips.position.set(0, 0.91, 0);
  const spine = new Object3D();
  spine.position.set(0, 0.05, 0);
  hips.add(spine);
  const chest = new Object3D();
  chest.position.set(0, 0.11, 0);
  spine.add(chest);
  const upperChest = new Object3D();
  upperChest.position.set(0, 0.12, 0);
  chest.add(upperChest);
  const neck = new Object3D();
  neck.position.set(0, 0.11, 0);
  upperChest.add(neck);
  const head = new Object3D();
  head.position.set(0, 0.07, 0);
  neck.add(head);

  const bones: Record<string, Object3D> = { hips, spine, chest, upperChest, neck, head };
  for (const [side, sign] of [["left", 1], ["right", -1]] as const) {
    const sh = new Object3D();
    sh.position.set(sign * 0.022, 0.087, 0);
    upperChest.add(sh);
    bones[`${side}Shoulder`] = sh;

    const ua = new Object3D();
    ua.position.set(sign * 0.086, -0.015, 0);
    sh.add(ua);
    bones[`${side}UpperArm`] = ua;

    const la = new Object3D();
    la.position.set(sign * 0.219, -0.01, 0);
    ua.add(la);
    bones[`${side}LowerArm`] = la;

    const h = new Object3D();
    h.position.set(sign * 0.214, 0, 0);
    la.add(h);
    bones[`${side}Hand`] = h;

    for (const [finger, z] of [["Index", 0.02], ["Middle", 0], ["Ring", -0.015], ["Little", -0.03]] as const) {
      let parent = h;
      for (const seg of ["Proximal", "Intermediate", "Distal"] as const) {
        const b = new Object3D();
        b.position.set(sign * (seg === "Proximal" ? 0.065 : 0.03), 0, seg === "Proximal" ? z : 0);
        parent.add(b);
        bones[`${side}${finger}${seg}`] = parent = b;
      }
    }
  }
  const rest = Object.fromEntries(
    Object.entries(bones).map(([name, bone]) => [name, { position: bone.position.toArray() }]),
  );
  const vrm = {
    meta: { metaVersion: "1" },
    humanoid: {
      normalizedRestPose: rest,
      resetNormalizedPose: () => {
        for (const b of Object.values(bones)) b.quaternion.identity();
      },
      getNormalizedBoneNode: (name: string) => bones[name] ?? null,
    },
  } as unknown as VRM;
  return { vrm, bones };
}

it("переносит пронацию на предплечье (0° осевого скручивания на Hand) и сохраняет 1-DoF пальцы", () => {
  const { vrm } = makeNarrowHumanoidVrm();
  const pose = Array.from({ length: 33 }, () => ({ x: 0, y: 0, z: 0 }));
  pose[11] = { x: 0.17, y: -0.45, z: 0 };
  pose[12] = { x: -0.17, y: -0.45, z: 0 };
  pose[13] = { x: 0.20, y: -0.22, z: -0.05 };
  pose[14] = { x: -0.20, y: -0.22, z: -0.05 };
  pose[15] = { x: 0.10, y: -0.28, z: -0.26 };
  pose[16] = { x: -0.10, y: -0.28, z: -0.26 };
  pose[23] = { x: 0.11, y: 0, z: 0 };
  pose[24] = { x: -0.11, y: 0, z: 0 };

  // Развёрнутая ладонь (супинация ~140°) + шумный «выгнутый назад и вбок» палец.
  const handR = Array.from({ length: 21 }, () => ({ x: 0, y: 0, z: 0 }));
  handR[9] = { x: 0.09, y: 0, z: 0 };
  handR[5] = { x: 0.08, y: 0.03, z: -0.03 };
  handR[17] = { x: 0.08, y: -0.03, z: 0.03 };
  // Указательный палец с обратным выгибом и боковым шумом
  handR[6] = { x: 0.11, y: 0.04, z: -0.02 };
  handR[7] = { x: 0.13, y: 0.08, z: -0.06 };
  handR[8] = { x: 0.14, y: 0.12, z: -0.09 };

  const frame = retargetSlovo(vrm, { pose, hand_r: handR }, false);
  const h = frame.bones!.RightHand;
  const hq = new Quaternion().setFromEuler(new Euler(h.x, h.y, h.z, "XYZ"));
  // Осевое скручивание вокруг X на кости кисти должно быть практически нулевым.
  const twistDeg = Math.abs(2 * Math.atan2(-hq.x, hq.w)) * (180 / Math.PI);
  expect(twistDeg).toBeLessThan(2);
  expect(hq.angleTo(new Quaternion()) * (180 / Math.PI)).toBeLessThanOrEqual(86);

  // Средняя и дистальная фаланги — строгий 1-DoF шарнир (x=0, y=0, z >= 0 для правой руки).
  const mid = frame.rightFingers!.RightIndexIntermediate;
  const dist = frame.rightFingers!.RightIndexDistal;
  expect(mid.x).toBe(0);
  expect(mid.y).toBe(0);
  expect(mid.z).toBeGreaterThanOrEqual(0);
  expect(dist.x).toBe(0);
  expect(dist.y).toBe(0);
  expect(dist.z).toBeGreaterThanOrEqual(0);
});

it("убирает постоянную сутулость и точно сводит руки перед грудью на узкоплечем VRM", async () => {
  const { vrm, bones } = makeNarrowHumanoidVrm();
  // Бёдра сильно смещены назад (имитация обрезанного кадра MediaPipe → сырой наклон ~16°),
  // а обе кисти сведены точно по центру груди (x = 0).
  const frameVals = () => {
    const p = Array.from({ length: 33 }, () => [0, 0, 0]);
    p[11] = [0.17, -0.45, 0];
    p[12] = [-0.17, -0.45, 0];
    p[13] = [0.22, -0.23, -0.06];
    p[14] = [-0.22, -0.23, -0.06];
    p[15] = [0.02, -0.28, -0.28];
    p[16] = [-0.02, -0.28, -0.28];
    p[23] = [0.11, 0, 0.13];
    p[24] = [-0.11, 0, 0.13];
    return p.flat();
  };
  const { payload } = buildClipFixture({
    frames: 5,
    layout: { pose: 33 },
    values: [...frameVals(), ...frameVals(), ...frameVals(), ...frameVals(), ...frameVals()],
  });
  const clip = await decodeClipPayload({ ...payload, coordinate_space: "mediapipe-world" });
  const frames = prepareSlovoMotion(vrm, clip, false);

  // Постоянный паразитный наклон корпуса снят: Spine.x близок к 0°.
  expect(Math.abs(frames[2].bones!.Spine.x)).toBeLessThan(0.05);

  // Кисти сходятся близко друг к другу перед грудью, не перехлёстываясь.
  resetToNeutral(vrm);
  applyRetargetedFrame(vrm, frames[2]);
  bones.hips.updateMatrixWorld(true);
  const leftPos = bones.leftHand.getWorldPosition(new Vector3());
  const rightPos = bones.rightHand.getWorldPosition(new Vector3());
  expect(leftPos.x).toBeGreaterThan(rightPos.x);
  expect(leftPos.distanceTo(rightPos)).toBeLessThan(0.08);
});
