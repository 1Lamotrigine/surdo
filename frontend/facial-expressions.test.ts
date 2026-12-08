import { readFileSync } from "node:fs";
import {
  VRMExpressionLoaderPlugin, VRMExpressionMorphTargetBind, VRMHumanoidLoaderPlugin, type VRM,
} from "@pixiv/three-vrm";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { expect, it } from "vitest";

import { buildClipFixture } from "./clip.fixture";
import { buildPose, flatten } from "./retarget.fixture";
import { FACIAL_CHANNELS, decodeClipPayload } from "./clip";
import { lerpFrames, neutralFrame } from "./clip-blend";
import { prepareSlovoMotion } from "./slovo-motion";
import { applyRetargetedFrame, resetToNeutral } from "./vrm-rig";

const frames = 2;
const source = {
  ...buildClipFixture({
    frames,
    layout: { pose: 33 },
    values: [...flatten(buildPose(0)), ...flatten(buildPose(1))],
  }).payload,
  coordinate_space: "mediapipe-world",
};
const tracks = Object.fromEntries(FACIAL_CHANNELS.map((name, channel) =>
  [name, Array.from({ length: frames }, (_, i) => i === 0 ? 0 : (channel + 1) / 8)],
));

/** Оставляем настоящие сетки, morph targets и скелет; текстуры требуют DOM. */
async function loadRig(): Promise<VRM> {
  const bytes = readFileSync(new URL("../static/models/AvatarSample_D.vrm", import.meta.url));
  const loader = new GLTFLoader().register((parser) => {
    for (const mesh of parser.json.meshes) {
      for (const primitive of mesh.primitives) delete primitive.material;
    }
    return new VRMHumanoidLoaderPlugin(parser);
  }).register((parser) => new VRMExpressionLoaderPlugin(parser));
  const gltf = await loader.parseAsync(Uint8Array.from(bytes).buffer, "");
  return {
    scene: gltf.scene,
    humanoid: gltf.userData.vrmHumanoid,
    expressionManager: gltf.userData.vrmExpressionManager,
    meta: { metaVersion: "0" },
  } as VRM;
}

it("покадрово меняет морфы рта и век штатной модели и сохраняет поворот головы", async () => {
  const rig = await loadRig();
  const oldClip = await decodeClipPayload({ ...source, facial_expressions: undefined });
  const clip = await decodeClipPayload({ ...source, facial_expressions: tracks });
  const baseline = prepareSlovoMotion(rig, oldClip, false);
  const motion = prepareSlovoMotion(rig, clip, false);
  const head = rig.humanoid.getNormalizedBoneNode("head")!;
  const neck = rig.humanoid.getNormalizedBoneNode("neck")!;

  applyRetargetedFrame(rig, baseline[1]);
  const expectedHead = head.quaternion.clone();
  const expectedNeck = neck.quaternion.clone();
  applyRetargetedFrame(rig, motion[1]);
  expect(head.quaternion.angleTo(expectedHead)).toBeLessThan(1e-6);
  expect(neck.quaternion.angleTo(expectedNeck)).toBeLessThan(1e-6);

  for (const [frame, fraction] of [
    [motion[1], 1], [lerpFrames(motion[0], motion[1], 0.5), 0.5],
    [lerpFrames(motion[1], baseline[1], 0.75), 0.25], [baseline[1], 0],
    [motion[1], 1], [neutralFrame(), 0],
  ] as const) {
    applyRetargetedFrame(rig, frame);
    const manager = rig.expressionManager!;
    manager.update();
    for (const name of FACIAL_CHANNELS) {
      const weight = tracks[name][1] * fraction;
      expect(manager.getValue(name), name).toBeCloseTo(weight);
      const bind = manager.getExpression(name)!.binds.find((b) => b instanceof VRMExpressionMorphTargetBind)!;
      expect(bind.primitives.length, name).toBeGreaterThan(0);
      expect(bind.primitives[0].morphTargetInfluences![bind.index], name).toBeCloseTo(weight * bind.weight);
    }
  }
  applyRetargetedFrame(rig, motion[1]);
  resetToNeutral(rig);
  for (const name of FACIAL_CHANNELS) expect(rig.expressionManager!.getValue(name)).toBe(0);
});

it("проверяет длину и диапазон дорожек и принимает клипы со старым форматом", async () => {
  for (const samples of [[0.5], tracks.aa.map(() => 1.1), tracks.aa.map(() => Number.NaN)]) {
    await expect(decodeClipPayload({ ...source, facial_expressions: { aa: samples } }))
      .rejects.toThrow("Дорожка мимики aa");
  }
  const clip = await decodeClipPayload({ ...source, facial_expressions: { aa: tracks.aa } });
  expect(clip.facialTracks?.aa).toEqual(tracks.aa);
  expect(clip.facialTracks?.ou).toBeUndefined();
  expect((await decodeClipPayload({ ...source, facial_expressions: undefined })).facialTracks).toBeUndefined();
});
