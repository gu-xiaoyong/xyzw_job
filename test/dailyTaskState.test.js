import assert from "node:assert/strict";
import { test } from "node:test";
import { bon } from "../src/utils/bonProtocol.js";
import {
  getClaimablePointRewards,
  getDailyTaskStates,
  loadDailyTaskConfig,
  validateDailyTaskConfig,
} from "../src/utils/dailyTaskState.js";

function officialConfig() {
  return {
    DailyTaskConf: {
      1: { id: 1, completeCondition: 6, completeValue: 3 },
      8: { id: 8, completeCondition: 13, completeValue: 1 },
      9: { id: 9, completeCondition: 12, completeValue: 1 },
    },
    DayLimitConf: { 1: { id: 1, limit: 20 }, 2: { id: 2, limit: 40 } },
    WeekLimitConf: { 1: { id: 1, limit: 100 }, 2: { id: 2, limit: 200 } },
  };
}
function role(complete = {}) {
  return { dailyTask: { dailyTime: 1700000000, complete } };
}

test("server counters distinguish unfinished, completed-unclaimed and claimed", () => {
  const config = validateDailyTaskConfig(officialConfig());
  const states = getDailyTaskStates(role({ 6: 2, 13: 1, 12: -1 }), config);
  assert.equal(states[0].status, "pending");
  assert.equal(states[0].remaining, 1);
  assert.equal(states[1].status, "claimable");
  assert.equal(states[1].id, 8);
  assert.equal(states[2].status, "claimed");
  assert.equal(states[2].id, 9);
});

test("progress above target requires claiming, not repeating the action", () => {
  const states = getDailyTaskStates(
    role({ 6: 20 }),
    validateDailyTaskConfig(officialConfig()),
  );
  assert.equal(states[0].status, "claimable");
  assert.equal(states[0].remaining, 0);
});

test("an absent counter in a valid server map means zero; null does not", () => {
  const config = validateDailyTaskConfig(officialConfig());
  assert.equal(getDailyTaskStates(role(), config)[0].remaining, 3);
  assert.throws(
    () => getDailyTaskStates(role({ 6: null }), config),
    /进度无效/,
  );
});

test("missing or malformed server task data cannot be treated as completed", () => {
  const config = validateDailyTaskConfig(officialConfig());
  for (const input of [
    {},
    { dailyTask: {} },
    { dailyTask: { dailyTime: 1, complete: [] } },
  ]) {
    assert.throws(() => getDailyTaskStates(input, config), /列表不完整/);
  }
  for (const count of [-2, "3", 1.5])
    assert.throws(
      () => getDailyTaskStates(role({ 6: count }), config),
      /进度无效/,
    );
});

test("official targets are used instead of client hardcoded thresholds", () => {
  const raw = officialConfig();
  raw.DailyTaskConf[1].completeValue = 5;
  assert.equal(
    getDailyTaskStates(role({ 6: 3 }), validateDailyTaskConfig(raw))[0]
      .remaining,
    2,
  );
});

test("invalid or duplicate configuration stops execution", () => {
  const raw = officialConfig();
  raw.DailyTaskConf[8].completeCondition = 6;
  assert.throws(() => validateDailyTaskConfig(raw), /配置无效/);
  assert.throws(() => validateDailyTaskConfig({}), /配置无效/);
});

test("point reward selection uses server points and claimed map for daily and weekly rewards", () => {
  const config = validateDailyTaskConfig(officialConfig());
  const daily = {
    dailyPoint: 40,
    dailyReward: { 1: true },
    weekPoint: 150,
    weekReward: {},
  };
  assert.deepEqual(getClaimablePointRewards(daily, config.dailyRewards), [2]);
  assert.deepEqual(
    getClaimablePointRewards(daily, config.weeklyRewards, true),
    [1],
  );
  assert.throws(
    () => getClaimablePointRewards({ dailyPoint: 40 }, config.dailyRewards),
    /不完整/,
  );
  assert.throws(
    () =>
      getClaimablePointRewards(
        { dailyPoint: 40, dailyReward: { 1: "true" } },
        config.dailyRewards,
      ),
    /不完整/,
  );
});

// loadDailyTaskConfig 的版本号来自 CDN 的 version.json，所有 fetch mock 按 URL 形态路由。
const VERSION_URL = "xxz-xyzw-res.hortorgames.com/data/version.json";

function bundleManifest() {
  const native = [];
  native[10] = 5;
  native[11] = "17431";
  // paths 与 uuids 是平行数组：paths["5"] 对应 uuids[5]，必须用稀疏数组对齐索引
  const uuids = [];
  uuids[5] = "ffrEZCeQdEDaF8CLPFWVY0";
  return {
    paths: { 5: ["configc", 1] },
    uuids,
    versions: { native },
  };
}

// 合并后的实现保留 DAILY_CONFIG_SOURCES 六源回退链（bundle 清单→native BON→直链 json/bin）。
// mock 让首源（主CDN bundle）命中：清单 URL 返回 manifest，其余（native/直链）返回 BON 编码配置。
// 注意 native 资产 URL 不含版本号，不能按版本匹配，统一走形态路由。
function fetchMock({ version = "test-config", failFirstN = 0 } = {}) {
  let versionReads = 0;
  let configReads = 0;
  const binBytes = bon.encode(officialConfig());
  const fetchConfig = async (url) => {
    if (url.includes(VERSION_URL)) {
      versionReads++;
      return {
        ok: true,
        json: async () => ({
          version:
            typeof version === "function" ? version(versionReads) : version,
        }),
      };
    }
    configReads++;
    if (configReads <= failFirstN) return { ok: false };
    if (url.includes("/remote/config/config.") && url.endsWith(".json")) {
      return { ok: true, json: async () => bundleManifest() };
    }
    return { ok: true, arrayBuffer: async () => binBytes.slice().buffer };
  };
  return {
    fetchConfig,
    reads: () => ({ versionReads, configReads }),
  };
}

test("config version comes from the CDN while immutable configuration requests are merged", async () => {
  const mock = fetchMock();
  const [a, b] = await Promise.all([
    loadDailyTaskConfig({}, "a", mock.fetchConfig),
    loadDailyTaskConfig({}, "b", mock.fetchConfig),
  ]);
  assert.equal(a, b);
  // version.json 每次调用读一次；bundle 首源命中 = 清单 + native 两次请求，
  // 并发账号合并后配置下载共 2 次。
  assert.deepEqual(mock.reads(), { versionReads: 2, configReads: 2 });
});

test("failed config reads can be retried and unsafe versions are rejected", async () => {
  // A distinct version per test: configsByVersion is module-scoped and shared.
  // 首轮前 6 个配置请求（六源各 1 次）全部失败，模拟 CDN 整体不可用
  const failingThenWorking = fetchMock({
    version: "test-config-retry",
    failFirstN: 6,
  });
  await assert.rejects(
    loadDailyTaskConfig({}, "a", failingThenWorking.fetchConfig),
    /读取失败/,
  );
  // 重试时首源（bundle 清单 + native）即可成功
  await loadDailyTaskConfig({}, "a", failingThenWorking.fetchConfig);
  assert.deepEqual(failingThenWorking.reads(), {
    versionReads: 2,
    configReads: 8,
  });
  const unsafe = fetchMock({ version: "../invalid" });
  await assert.rejects(
    loadDailyTaskConfig({}, "a", unsafe.fetchConfig),
    /有效/,
  );
});

test("duplicate point-reward IDs are rejected before duplicate claims can be scheduled", () => {
  for (const name of ["DayLimitConf", "WeekLimitConf"]) {
    const config = officialConfig();
    config[name][2].id = config[name][1].id;
    assert.throws(() => validateDailyTaskConfig(config), /无效/);
  }
});

test("an evicted failed config request cannot remove a newer cached request for the same version", async () => {
  let releaseOldRequest;
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const versions = ["cache-race-a", "cache-race-b", "cache-race-a"];
  let versionCalls = 0;
  let configReads = 0;
  let oldReleased = false;
  const binBytes = bon.encode(officialConfig());
  const respond = (url) => {
    if (url.includes("/remote/config/config.") && url.endsWith(".json")) {
      return { ok: true, json: async () => bundleManifest() };
    }
    return { ok: true, arrayBuffer: async () => binBytes.slice().buffer };
  };
  const fetchConfig = async (url) => {
    if (url.includes(VERSION_URL)) {
      const current = versions[Math.min(versionCalls, versions.length - 1)];
      versionCalls++;
      return { ok: true, json: async () => ({ version: current }) };
    }
    configReads++;
    if (url.includes("cache-race-a") && configReads === 1) {
      // 旧 loading 的首个请求挂起，由测试显式释放（模拟长时间不返回的源）
      entered();
      return new Promise((resolve, reject) => {
        releaseOldRequest = (err) => {
          oldReleased = true;
          reject(err);
        };
      });
    }
    // 旧 loading 释放后的换源请求一律失败；新 loading 与版本 b 的请求正常命中
    if (oldReleased) return { ok: false };
    return respond(url);
  };
  const first = loadDailyTaskConfig({}, "a", fetchConfig);
  const rejected = assert.rejects(first, /读取失败/);
  await started;
  // 用版本 b 驱逐 a，再在旧请求失败前重新加载 a
  await loadDailyTaskConfig({}, "a", fetchConfig);
  const second = await loadDailyTaskConfig({}, "a", fetchConfig);
  // 释放旧请求：旧 loading 六源全败整体 reject，但 a 的新缓存已就位，不受影响
  releaseOldRequest(new Error("first request failed"));
  await rejected;
  const third = await loadDailyTaskConfig({}, "a", fetchConfig);
  assert.equal(third, second);
});
