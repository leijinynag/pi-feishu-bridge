/**
 * subagentStatusCard 配置：config.pi.json / 环境变量 / runtime overrides 与 /config 解析。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PI_SOURCE, loadBaseConfig, setRuntimeSource } from "../src/feishu/config.ts";
import {
  applyRuntimeOverrides,
  formatRuntimeConfig,
  parseRuntimeConfigValue,
} from "../src/feishu/runtime-config.ts";

function withConfig(raw: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "feishu-subagent-cfg-"));
  const configPath = join(dir, "config.pi.json");
  writeFileSync(configPath, JSON.stringify({ appId: "cli_test", appSecret: "s", ...raw }));
  setRuntimeSource({ ...PI_SOURCE, configPath });
  return loadBaseConfig();
}

test("subagentStatusCard：config.pi.json 的 auto/off 会被读取，非法值回落默认", () => {
  try {
    assert.equal(withConfig({ subagentStatusCard: "off" })?.subagentStatusCard, "off");
    assert.equal(withConfig({ subagentStatusCard: "auto" })?.subagentStatusCard, "auto");
    assert.equal(withConfig({ subagentStatusCard: "noisy" })?.subagentStatusCard, "auto", "非法值回落默认");
    assert.equal(withConfig({})?.subagentStatusCard, "auto", "applyRuntimeDefaults 默认 auto");
  } finally {
    setRuntimeSource(PI_SOURCE);
  }
});

test("subagentStatusCard：/config 解析仅接受 auto|off，format 输出该行", () => {
  assert.deepEqual(parseRuntimeConfigValue("subagentStatusCard", "off"), { ok: true, value: "off" });
  assert.equal(parseRuntimeConfigValue("subagentStatusCard", "auto").ok, true);
  const bad = parseRuntimeConfigValue("subagentStatusCard", "on");
  assert.equal(bad.ok, false);

  const merged = applyRuntimeOverrides(
    { subagentStatusCard: "auto" as const },
    { subagentStatusCard: "off" },
  );
  assert.equal(merged.subagentStatusCard, "off");
  const text = formatRuntimeConfig({ ...merged });
  assert.match(text, /subagentStatusCard: off/);
});
