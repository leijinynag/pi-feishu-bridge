/** 旧配置兼容：升级不要求手改配置，也不允许继续写已经取消的开关。 */
import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { getRuntimeSource, loadConfig, setRuntimeSource } from "../src/feishu/config.ts";
import {
  formatRuntimeConfig, getRuntimeOverrides, RUNTIME_CONFIG_KEYS, runtimeOverridesPath, setRuntimeConfig,
} from "../src/feishu/runtime-config.ts";
import { resolveStreamOptions } from "../src/feishu/reply-card-options.ts";
import { registerFeishuCommand } from "../src/adapters/pi/pi-feishu-command.ts";

const legacy = { progressMode: "off", progressMaxLines: 3, progressTimeoutSeconds: 45 };
function checkRemoved(value: object) {
  for (const key of Object.keys(legacy)) assert.equal(Object.hasOwn(value, key), false, key);
}

test("TC-BRIDGE-PROGRESS-01 配置文件、旧运行覆盖和调用参数均不再改变慢调用规则", t => {
  const previous = getRuntimeSource();
  const configPath = join(process.env.FEISHU_DATA_DIR!, "old-config.json");
  t.after(() => setRuntimeSource(previous));
  setRuntimeSource({ ...previous, envPrefix: "TEST_OLD_BRIDGE", configPath });
  writeFileSync(configPath, JSON.stringify({ appId: "test", appSecret: "fake", ...legacy }));
  writeFileSync(runtimeOverridesPath(), JSON.stringify({ ...legacy, progressMode: "smart", streamPushIntervalMs: 60000 }));
  checkRemoved(loadConfig()!);
  checkRemoved(getRuntimeOverrides());
  const options = resolveStreamOptions({ enabled: true, ...legacy });
  checkRemoved(options);
  assert.equal(options.pushIntervalMs, 60000);
});

test("TC-BRIDGE-PROGRESS-02 环境变量不再读取旧开关，其他配置仍生效", t => {
  const previous = getRuntimeSource();
  const env = { APP_ID: "test", APP_SECRET: "fake", PROGRESS_MODE: "steps", PROGRESS_MAX_LINES: "4",
    PROGRESS_TIMEOUT_SECONDS: "90", STREAM_PRINT_STEP: "3" };
  t.after(() => {
    for (const key in env) delete process.env[`TEST_OLD_BRIDGE_${key}`];
    setRuntimeSource(previous);
  });
  setRuntimeSource({ ...previous, envPrefix: "TEST_OLD_BRIDGE" });
  for (const [key, value] of Object.entries(env)) process.env[`TEST_OLD_BRIDGE_${key}`] = value;
  checkRemoved(loadConfig()!);
  assert.equal(resolveStreamOptions().printStep, 3);
});

test("TC-BRIDGE-PROGRESS-03 飞书 /config 不列旧开关、不接受旧写入", () => {
  for (const [key, value] of Object.entries(legacy)) {
    assert.ok(!RUNTIME_CONFIG_KEYS.some(k => k === key));
    assert.equal(setRuntimeConfig(key, String(value)).ok, false);
  }
  assert.doesNotMatch(formatRuntimeConfig(legacy), /progress|进度展示/i);
});

test("TC-BRIDGE-PROGRESS-04 Pi 命令不注册进度档位，旧写法落到帮助而不改配置", async () => {
  let command: any;
  const notices: string[] = [];
  registerFeishuCommand({ registerCommand: (_: string, spec: any) => { command = spec; } } as any,
    { daemon: {}, setUi() {} } as any);
  assert.doesNotMatch(command.description, /progress/);
  await command.handler("progress steps", { ui: { notify: (text: string) => notices.push(text) } });
  assert.match(notices.join(""), /可用命令/);
  assert.doesNotMatch(notices.join(""), /progress|进度展示/);
  checkRemoved(getRuntimeOverrides());
});
