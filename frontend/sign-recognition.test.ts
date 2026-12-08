import { readFile, readdir } from "node:fs/promises";
import { beforeAll, describe, expect, it } from "vitest";

import { decodeClip } from "./clip";
import {
  isActiveSignFrame,
  recognizeSign,
  recognizeSignCandidates,
  referenceFromClip,
  signFeatures,
  type SignReference,
} from "./sign-recognition";

describe("isolated Slovo sign recognition", () => {
  let references: SignReference[];

  beforeAll(async () => {
    const folder = new URL("./sign-references/", import.meta.url);
    const files = (await readdir(folder)).filter((name) => name.endsWith(".json.gz"));
    references = await Promise.all(files.map(async (name) =>
      referenceFromClip(await decodeClip(await readFile(new URL(name, folder)))),
    ));
  });

  it("loads all bundled references and recognizes their trajectories after resampling", () => {
    expect(references.map((reference) => reference.text).sort()).toEqual(
      ["вопрос", "да", "плохо", "пока", "привет", "хорошо"],
    );
    for (const reference of references) {
      const slower = reference.frames.flatMap((frame) => [frame, frame]);
      expect(recognizeSign(slower, references)).toBe(reference.text);
    }
  });

  it("rejects short, untracked, out-of-range and ambiguous observations", () => {
    const { frames } = references[0];
    expect(recognizeSign(frames, [references[0], references[0]])).toBe(references[0].text);
    const idle = { ...frames[0], arms: frames[0].arms.map((v, i) => i === 7 || i === 10 ? 1.5 : v) };
    const resting = Array(20).fill(idle);
    expect(recognizeSign(resting, [{ text: "верблюд", frames: resting }])).toBeNull();
    expect(recognizeSign(frames.slice(0, 4), references)).toBeNull();
    expect(recognizeSign(frames.map((frame) => ({ ...frame, hands: [null, null] })), references)).toBeNull();
    expect(recognizeSign(frames.map((frame) => ({
      ...frame, arms: frame.arms.map((value) => value + 10),
    })), references)).toBeNull();
    expect(recognizeSign(frames, [references[0], { frames, text: "другой жест" }])).toBeNull();
  });

  it("masks resting hands below shoulders and detects active vs idle frames", () => {
    const pose = Array.from({ length: 33 }, () => ({ x: 0, y: 0, z: 0 }));
    pose[11] = { x: 0.16, y: -0.45, z: 0 };
    pose[12] = { x: -0.16, y: -0.45, z: 0 };
    pose[13] = { x: 0.18, y: -0.20, z: 0 };
    pose[14] = { x: -0.18, y: -0.25, z: -0.1 };
    // Левая рука опущена в покое (relY > 0.92), правая поднята (relY = 0.47).
    pose[15] = { x: 0.20, y: -0.05, z: 0 };
    pose[16] = { x: -0.10, y: -0.30, z: -0.25 };
    const hand = Array.from({ length: 21 }, (_, i) => ({ x: 0, y: -0.01 * i, z: 0 }));

    const features = signFeatures({ pose, leftHand: hand, rightHand: hand });
    expect(features).not.toBeNull();
    expect(features!.hands[0]).toBeNull();
    expect(features!.hands[1]).not.toBeNull();
    expect(isActiveSignFrame(features)).toBe(true);

    // Обе руки опущены в покое → обе маскируются и кадр считается неактивным.
    pose[16] = { x: -0.20, y: -0.05, z: 0 };
    const idle = signFeatures({ pose, leftHand: hand, rightHand: hand });
    expect(idle).not.toBeNull();
    expect(idle!.hands).toEqual([null, null]);
    expect(isActiveSignFrame(idle)).toBe(false);
  });

  it("bridges brief hand dropouts and returns top candidates with aliases", () => {
    const target = references[0];
    // Удаляем трекинг кисти в каждом 5-м кадре (имитация смаза веб-камеры).
    const withDropouts = target.frames.map((frame, i) =>
      i > 0 && i < target.frames.length - 1 && i % 5 === 0
        ? { ...frame, hands: [null, null] }
        : frame,
    );
    expect(recognizeSign(withDropouts, references)).toBe(target.text);

    // На спорной траектории (идентичные два разных слова) match=null, но оба в candidates с синонимами.
    const outcome = recognizeSignCandidates(
      target.frames,
      [
        { ...target, aliases: ["синоним-1"], source: "slovo" },
        { text: "другой жест", frames: target.frames, aliases: ["синоним-2"], source: "slovo" },
      ],
      3,
    );
    expect(outcome.match).toBeNull();
    expect(outcome.candidates).toHaveLength(2);
    expect(outcome.candidates[0].aliases).toEqual(["синоним-1"]);
    expect(outcome.candidates[0].confidence).toBeGreaterThan(0);

    // Заполняет более длинный пропуск кисти (4 кадра подряд) и устойчив к шуму по оси Z.
    const withLongGapAndZNoise = target.frames.map((frame, i) => ({
      arms: frame.arms.map((v, idx) => (idx % 3 === 2 ? v + (i % 2 === 0 ? 0.06 : -0.06) : v)),
      hands: i >= 6 && i <= 9 ? [null, null] : frame.hands,
    }));
    expect(recognizeSign(withLongGapAndZNoise, references)).toBe(target.text);
  });
});
