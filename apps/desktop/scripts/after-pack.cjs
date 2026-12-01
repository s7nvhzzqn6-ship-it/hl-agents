/**
 * 打包后精简 Electron 运行时。
 * 本项目 UI 不使用 WebGL / WebGPU，也不播放音视频，因此可以移除以下组件：
 * - vk_swiftshader / vulkan-1：无 GPU 时的软件 WebGL 渲染后端
 * - d3dcompiler_47：GPU 着色器编译器（Windows 自带同名 DLL 可回退）
 * - ffmpeg：<video> / <audio> 解码
 * 如后续要支持音视频或 3D 预览，请从列表中移除对应项。
 */
const { rm } = require("node:fs/promises");
const path = require("node:path");

const REMOVABLE = [
  "vk_swiftshader.dll",
  "vk_swiftshader_icd.json",
  "vulkan-1.dll",
  "d3dcompiler_47.dll",
  "ffmpeg.dll",
  "dxcompiler.dll",
];

module.exports = async function afterPack(context) {
  for (const name of REMOVABLE) {
    await rm(path.join(context.appOutDir, name), { force: true });
  }
};
