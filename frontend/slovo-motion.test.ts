import type { VRM } from "@pixiv/three-vrm";
import { Euler, Object3D, Quaternion } from "three";
import { expect, it, vi } from "vitest";

import { decodeClipPayload } from "./clip";
import { buildClipFixture } from "./clip.fixture";
import { ClipPlayer } from "./clip-player";
import { prepareSlovoMotion } from "./slovo-motion";

function makeVrm() {
  const rightLowerArm = new Object3D();
  const vrm = {
    humanoid: {
      normalizedRestPose: {},
      resetNormalizedPose: () => rightLowerArm.quaternion.identity(),
      getNormalizedBoneNode: (name: string) => name === "rightLowerArm" ? rightLowerArm : null,
    },
  } as unknown as VRM;
  return { vrm, rightLowerArm };
}

function makeClip(wristHeights: number[], missingHands: number[] = []) {
  const values = wristHeights.flatMap((height, i) => {
    const pose = Array.from({ length: 33 }, () => [0, 0, 0]);
    pose[11] = [0.2, -0.4, 0];
    pose[12] = [-0.2, -0.4, 0];
    pose[13] = [0.2, -0.2, 0];
    pose[14] = [-0.4, -0.4, 0];
    pose[15] = [0.2, 0.1, 0];
    pose[16] = [-0.4, height, -0.2];
    const hand = Array.from({ length: 21 }, () => [0, 0, 0]);
    if (!missingHands.includes(i)) {
      hand[5] = [0.2, 0, 0.1];
      hand[9] = [0.2, 0, 0];
      hand[17] = [0.2, 0, -0.1];
    }
    return [...pose.flat(), ...hand.flat()];
  });
  const { payload } = buildClipFixture({
    frames: wristHeights.length, layout: { pose: 33, hand_r: 21 }, values,
  });
  return decodeClipPayload({ ...payload, coordinate_space: "mediapipe-world" });
}

it("сохраняет ориентацию кисти при коротком пропуске трекинга", async () => {
  const { vrm } = makeVrm();
  const clip = await makeClip([-0.6, -0.6, -0.6], [1]);
  const poses = prepareSlovoMotion(vrm, clip, false);
  const wrist = (i: number) => {
    const { x, y, z } = poses[i].bones!.RightHand;
    return new Quaternion().setFromEuler(new Euler(x, y, z));
  };
  expect(wrist(1).angleTo(wrist(0))).toBeCloseTo(0);
  expect(wrist(1).angleTo(wrist(2))).toBeCloseTo(0);
});

it("обновляет кости между соседними кадрами записи и останавливает отрисовку", async () => {
  const callbacks = new Map<number, FrameRequestCallback>();
  let nextId = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callbacks.set(++nextId, callback);
    return nextId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => callbacks.delete(id));
  const render = (time: number) => {
    const [id, callback] = callbacks.entries().next().value!;
    callbacks.delete(id);
    callback(time);
  };

  try {
    const { vrm, rightLowerArm } = makeVrm();
    const player = new ClipPlayer(vrm, { smoothing: false });
    player.load(await makeClip([0.1, 0, -0.1, -0.2, -0.3, -0.4]));
    player.start();
    render(0);
    render(130);
    render(177);
    const previous = rightLowerArm.quaternion.clone();
    const frame = player.currentFrame;
    render(190);
    expect(player.currentFrame).toBe(frame);
    expect(rightLowerArm.quaternion.angleTo(previous)).toBeGreaterThan(0.01);
    player.stop();
    expect(callbacks.size).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("сглаживает одиночный переворот ладони на 180 градусов", async () => {
  const { vrm } = makeVrm();
  // Кадр 1 переворачивает ось index→little (нормаль ладони на 180°).
  const values = [0, 1, 2].flatMap((i) => {
    const pose = Array.from({ length: 33 }, () => [0, 0, 0]);
    pose[11] = [0.2, -0.4, 0];
    pose[12] = [-0.2, -0.4, 0];
    pose[13] = [0.2, -0.2, 0];
    pose[14] = [-0.4, -0.4, 0];
    pose[15] = [0.2, 0.1, 0];
    pose[16] = [-0.4, -0.6, -0.2];
    const hand = Array.from({ length: 21 }, () => [0, 0, 0]);
    const flip = i === 1 ? -1 : 1;
    hand[5] = [0.2, 0, 0.1 * flip];
    hand[9] = [0.2, 0, 0];
    hand[17] = [0.2, 0, -0.1 * flip];
    return [...pose.flat(), ...hand.flat()];
  });
  const { payload } = buildClipFixture({
    frames: 3, layout: { pose: 33, hand_r: 21 }, values,
  });
  const clip = await decodeClipPayload({ ...payload, coordinate_space: "mediapipe-world" });
  const poses = prepareSlovoMotion(vrm, clip, false);
  const wrist = (i: number) => {
    const { x, y, z } = poses[i].bones!.RightHand;
    return new Quaternion().setFromEuler(new Euler(x, y, z));
  };
  expect(wrist(1).angleTo(wrist(0))).toBeLessThan(0.2);
});

it("в смешанной очереди (30 fps + 60 fps) переключает шаг интерполяции по FPS клипа", async () => {
  const callbacks = new Map<number, FrameRequestCallback>();
  let nextId = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callbacks.set(++nextId, callback);
    return nextId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => callbacks.delete(id));
  const render = (time: number) => {
    const [id, callback] = callbacks.entries().next().value!;
    callbacks.delete(id);
    callback(time);
  };

  try {
    const { vrm } = makeVrm();
    const clip30 = await makeClip([-0.4, -0.5]);
    const raw60 = buildClipFixture({
      frames: 6,
      fps: 60,
      layout: { pose: 33, hand_r: 21 },
      values: [-0.5, -0.5, -0.5, -0.5, -0.5, -0.5].flatMap((height) => {
        const pose = Array.from({ length: 33 }, () => [0, 0, 0]);
        pose[11] = [0.2, -0.4, 0];
        pose[12] = [-0.2, -0.4, 0];
        pose[13] = [0.2, -0.2, 0];
        pose[14] = [-0.4, -0.4, 0];
        pose[15] = [0.2, 0.1, 0];
        pose[16] = [-0.4, height, -0.2];
        const hand = Array.from({ length: 21 }, () => [0, 0, 0]);
        hand[5] = [0.2, 0, 0.1];
        hand[9] = [0.2, 0, 0];
        hand[17] = [0.2, 0, -0.1];
        return [...pose.flat(), ...hand.flat()];
      }),
    });
    const clip60 = await decodeClipPayload({ ...raw60.payload, coordinate_space: "mediapipe-world" });

    const player = new ClipPlayer(vrm, { smoothing: false });
    player.loadQueue([clip30, clip60]);
    player.start();
    // t=0: clip 0 frame 0 (step = 33.33ms)
    render(0);
    expect(player.currentClip).toBe(0);
    // t=34: clip 0 frame 1
    render(34);
    expect(player.currentClip).toBe(0);
    // t=68: переходит на clip 1 (60 fps → шаг 16.67ms)
    render(68);
    expect(player.currentClip).toBe(1);
    const frameAtStartOfClip1 = player.currentFrame;
    // Через 50 мс на 60 fps должно пройти ровно 3 кадра (на 30 fps прошёл бы только 1).
    render(118);
    expect(player.currentFrame - frameAtStartOfClip1).toBe(3);
    player.stop();
  } finally {
    vi.unstubAllGlobals();
  }
});
