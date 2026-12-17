import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "loader.mjs")).href);

/**
 * 兜底隔离实例数据目录（`FEISHU_DATA_DIR`）：**每个测试进程一个独立临时目录**。
 *
 * 为什么必须有这一层：`config.ts` 在 import 时就按 cwd 定下 `STATE_PI_PATH` 等常量
 * （默认 `<工作区>/.pi/feishu/...`），而 `node --test` 的 cwd 就是仓库根。
 * 只要某个测试忘了隔离，它写进去的假数据就会落到**真实**的 `.pi/feishu/state.pi.json`：
 * 曾经被写进去的有 `sessions["p2p:ou_test"]`、`models["model-runtime-selection-probe"]`
 * （老测试只隔离了 HOME，而 HOME 对数据目录没有影响）。
 *
 * 放在 `--import` 阶段（早于任何测试模块 import），所以模块级常量、子进程探针继承的
 * env 都会跟着走；测试自己再设 `FEISHU_DATA_DIR` 时以测试设为准（这里只在未设时兜底）。
 * 收口时删掉临时目录，不留垃圾。
 */
if (!process.env.FEISHU_DATA_DIR?.trim()) {
  const dataDir = mkdtempSync(join(tmpdir(), "feishu-test-data-"));
  process.env.FEISHU_DATA_DIR = dataDir;
  process.on("exit", () => {
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // 退出时清理失败不影响测试结论
    }
  });
}
