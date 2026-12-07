import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const indexHtml = await readFile(
  new URL("../public/game/index.html", import.meta.url),
  "utf8",
);
const localBootstrap = await readFile(
  new URL("../public/game/local-bootstrap.js", import.meta.url),
  "utf8",
);

// PR #452 暴风引擎：旧 multi-game.html 及旧引擎脚本已删除，多账号入口统一为
// game/index.html?scope=…&bin_id=…（gameLauncher.buildMultiGameFrameSrc 生成，
// local-bootstrap.js 负责种子读取、存储隔离与 ready/fatal 上报）。
// 本测试守住本地定制与新机制的集成契约。

// PR #452 删除的旧引擎文件：新入口若再引用即白屏，逐个列为禁区。
const removedRuntimeFiles = [
  "main.2a00e.js",
  "cocos2d-js-min.a5841.js",
  "game-defines.a175e.js",
  "patch.decrypted_readable.js",
  "diagnose_require.js",
  "sh1.readable.js",
  "src/settings.da7ef.js",
  "style-mobile.1777a.css",
  "multi-game.html",
];

test("index.html bootstraps the storm engine without stale legacy references", () => {
  const staticScriptSources = [
    ...indexHtml.matchAll(/<script\s+src="([^"]+)"/g),
  ].map((match) => match[1]);

  // ws-trace.js 是十殿实验台的报文录制脚本（只上报埋点，不执行游戏逻辑），必须最先加载
  assert.equal(staticScriptSources[0], "ws-trace.js?v=4");

  for (const removed of removedRuntimeFiles) {
    assert.ok(!indexHtml.includes(removed), `stale reference: ${removed}`);
  }

  // 新引擎引导链：存储桥 + 本地 H5 协议桩 + 会话门 + 引擎启动器
  for (const required of [
    "multi-game-storage-bridge.js",
    "local-bootstrap.js",
    "session-gate.js",
    "boot-loader.js",
  ]) {
    assert.ok(indexHtml.includes(required), required);
  }

  // 本地辅助脚本：天天开心（沿用旧引擎时代的加载顺序，紧跟雪花之后）
  assert.ok(
    staticScriptSources.indexOf("tiantiankaixin.3.8.2.js") >
      staticScriptSources.indexOf("./xh.js?v=20260810140000"),
    "tiantiankaixin should load right after xh.js",
  );

  // 注入式浮动面板隐藏（helper 托管会话，?showTools=1 可临时恢复）
  assert.match(indexHtml, /params\.get\("showTools"\) === "1"/);
  assert.match(indexHtml, /#binTool,#binToast,#script-tool-toggle/);
});

test("local-bootstrap keeps the multi-game iframe contract used by gameLauncher", () => {
  // 种子读取沿用 multi-game:{scope}: 前缀（gameLauncher 落种子的同一协议）
  assert.match(localBootstrap, /`multi-game:\$\{scope\}:`/);
  // 就绪/失败上报与 gameLauncher.resolveMultiGameFrameMessage 的握手一致
  assert.match(localBootstrap, /channel: "multi-game"/);
  assert.match(localBootstrap, /version: 1/);
  assert.match(localBootstrap, /postToParent\("ready"\)/);
  assert.match(localBootstrap, /postToParent\("fatal"/);
  // 旧版桥就绪旗标语义保留（GameMultiPlayer 与旧调试工具均依赖）
  assert.match(localBootstrap, /__MULTI_GAME_BRIDGE_READY__/);
});
