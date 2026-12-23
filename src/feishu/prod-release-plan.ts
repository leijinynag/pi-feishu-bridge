/**
 * 「发版并关闭任务集」的**预检与编排蓝图**（2026-12-11 黄智样拍板口径）。
 *
 * 这个模块只做只读计算，不发任何命令、不改任何文件：
 * - 把任务集成员 `manifest.ends` 收敛成**要发的端清单**（与 `scripts/deploy/prod_release_lib.py`
 *   的 `END_TO_RELEASE_TARGETS` 保持同一张表，端名不一致会让「发完了却不记账」）；
 * - 把硬拦条件一次算全（阻塞阶段 / ends 缺失或未知 / 非 main / 工作区脏 / 空集），
 *   让确认卡一次把话说完，而不是发到一半才发现；
 * - 算出确认卡要展示的证据：HEAD、是否带迁移、是否在发版窗口、预估时长。
 *
 * **为什么发的是 main HEAD 而不是「任务集那些提交」**：六端 deploy 脚本都从当前工作区构建，
 * 只发某个子集只能走 cherry-pick 分支发版，风险面大得多（用户 2026-12-11 未选该路线）。
 * 所以本模块额外把 HEAD 与「最近一次生产 tag」之间的迁移文件列出来，让点确认的人看清在发什么。
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { findCollection } from "./collections.ts";
import { collectionBlockers, collectionTasks, type ReleaseTask } from "./release-tasks.ts";
import { poolRootOf } from "./requirement-pool.ts";
import { mainRepoRootForPool } from "./pool-workspace.ts";

/** 段名 → 要执行的发版目标（`END_TO_RELEASE_TARGETS` 的超集，改这里必须同时核 `prod_release_lib.py:24`） */
export const PROD_RELEASE_END_MAP: Record<string, string[]> = {
  Rust: ["rust_server"],
  Quasar: ["quasar"],
  // 外管后台是独立站点、独立脚本；历史上「Quasar（含外管）」被规整掉只剩 Quasar，
  // 结果外管一次都没发、需求照样判「已发生产」（2026-10-26 实测），所以必须单列
  外管: ["quasar-extmgr"],
  H5: ["quasar_h5"],
  "官网-quasar": ["quasar-offical-web"],
  "官网-senlan": ["senlan-official-web"],
  // 历史数据里只写「官网」= 两个官网都要发
  官网: ["quasar-offical-web", "senlan-official-web"],
  // Flutter 不在「记账映射」里（`END_TO_RELEASE_TARGETS` 给的是空元组，因为它按 APK 落盘记录单独判定），
  // 但**发版动作**必须跑：build_release_apk.py 落盘记录正是记账用的那份证据。
  Flutter: ["flutter"],
  // proto 不参与发版判定（生成物随各端一起上线）
  proto: [],
};

export type ReleaseTargetKey =
  | "rust_server"
  | "quasar"
  | "quasar-extmgr"
  | "quasar_h5"
  | "quasar-offical-web"
  | "senlan-official-web"
  | "flutter";

export type ReleaseTarget = {
  key: ReleaseTargetKey;
  /** 卡片上显示的名字（中文 + 目录名，避免同名歧义） */
  label: string;
  /** 命中的声明端名（多个需求可能重复命中，已去重） */
  ends: string[];
  /** 相对仓库根的工作目录 */
  cwdRel: string;
  /** 要依次执行的命令（相对工作目录） */
  commands: string[][];
  kind: "deploy" | "flutter";
};

/** 固定执行顺序：先服务端契约，再四个后台，最后客户端打包（打包会改 pubspec，必须放最后） */
const TARGET_ORDER: ReleaseTargetKey[] = [
  "rust_server",
  "quasar",
  "quasar-extmgr",
  "quasar_h5",
  "quasar-offical-web",
  "senlan-official-web",
  "flutter",
];

const TARGET_DEFS: Record<ReleaseTargetKey, Omit<ReleaseTarget, "ends">> = {
  rust_server: {
    key: "rust_server",
    label: "服务端 rust_server",
    cwdRel: "rust_server",
    commands: [["./scripts/deploy_prd.sh"]],
    kind: "deploy",
  },
  quasar: {
    key: "quasar",
    label: "总后台 quasar",
    cwdRel: "quasar",
    commands: [["./deploy_prd.sh"]],
    kind: "deploy",
  },
  "quasar-extmgr": {
    key: "quasar-extmgr",
    label: "外管后台 quasar-extmgr",
    cwdRel: "quasar-extmgr",
    commands: [["./deploy_prd.sh"]],
    kind: "deploy",
  },
  quasar_h5: {
    key: "quasar_h5",
    label: "H5 quasar_h5",
    cwdRel: "quasar_h5",
    commands: [["./deploy_prd.sh"]],
    kind: "deploy",
  },
  "quasar-offical-web": {
    key: "quasar-offical-web",
    label: "官网 quasar-offical-web",
    cwdRel: "quasar-offical-web",
    commands: [["./deploy_prd.sh"]],
    kind: "deploy",
  },
  "senlan-official-web": {
    key: "senlan-official-web",
    label: "官网 senlan-official-web",
    cwdRel: "senlan-official-web",
    commands: [["./deploy_prd.sh"]],
    kind: "deploy",
  },
  flutter: {
    key: "flutter",
    label: "客户端 Flutter（打 release 包）",
    cwdRel: "",
    // 顺序不能颠倒（2026-12-11 核过脚本行为）：
    // ① AAB 自己会「校验工作区干净 → bump → 打包 → 提交版本号 + 推送 + 打 prod/flutter-<版本> tag」；
    // ② APK 若先跑，会把 pubspec 写脏且不提交，AAB 的前置校验必被拒；
    // ③ APK 用 --no-bump 复用 AAB 刚提交的版本号，两边 versionCode 才一致，工作区也保持干净。
    commands: [
      ["python3", "vkk_client_flutter/scripts/build/build_release_aab.py"],
      ["python3", "vkk_client_flutter/scripts/build/build_release_apk.py", "--no-bump"],
    ],
    kind: "flutter",
  },
};

/** 单端预估耗时（分钟）：只看量级，不当承诺；实际以进度播报为准 */
const ESTIMATE_MINUTES: Record<ReleaseTargetKey, number> = {
  rust_server: 10,
  quasar: 6,
  "quasar-extmgr": 6,
  quasar_h5: 6,
  "quasar-offical-web": 6,
  "senlan-official-web": 6,
  flutter: 25,
};

export type ProdReleaseTaskRow = {
  id: string;
  name: string;
  stage: string;
  ends: string[];
};

export type ProdReleasePlan = {
  ok: boolean;
  collection: string;
  poolRoot: string;
  repoRoot: string;
  /** 集内成员（阶段 + 声明的端），确认卡逐条展示用 */
  tasks: ProdReleaseTaskRow[];
  /** 停在规划中 / 分析中 / 开发中：必须先推完阶段 */
  blockers: ReleaseTask[];
  /** 拦下的原因（人话，按顺序拼接）；ok=true 时为空 */
  reasons: string[];
  /** 要发的端（按 TARGET_ORDER 排好） */
  targets: ReleaseTarget[];
  head: string;
  branch: string;
  /** 工作区脏文件（最多 10 条） */
  dirty: string[];
  /** HEAD 与最近一次生产 tag 之间的迁移文件 */
  /** HEAD 与「最近一次 rust_server 生产 tag」之间的迁移文件（空数组有两种含义，看 `migrationsBase`） */
  migrations: string[];
  /** 迁移比对的基线 tag；空串 = 读不到生产 tag，此时「无迁移」不可信 */
  migrationsBase: string;
  /** 发版窗口：当地 12:00 前或周末；窗口外要补一句理由才能发 */
  inWindow: boolean;
  /** 预估总时长（分钟） */
  estimateMinutes: number;
};

export type GitRunner = (args: string[], cwd: string) => string;

function defaultGit(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** 安全版 git：失败返回空串（工作区没有 upstream、没有生产 tag 都是常态） */
function safeGit(git: GitRunner, args: string[], cwd: string): string {
  try {
    return git(args, cwd).trim();
  } catch {
    return "";
  }
}

function readManifestEnds(dir: string): string[] {
  try {
    const data = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
    const raw = data.ends;
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()) : [];
  } catch {
    return [];
  }
}

/** 未知端名（不在 PROD_RELEASE_END_MAP 里）：宁可拦住，也不发一半再报错 */
export function unknownEnds(ends: string[]): string[] {
  return ends.filter((end) => !(end in PROD_RELEASE_END_MAP));
}

/** 把若干需求声明的端收敛成有序的端清单；未知端不静默丢弃，由调用方拦截 */
export function resolveTargets(declaredEnds: string[]): ReleaseTarget[] {
  const hit = new Map<string, Set<string>>();
  for (const end of declaredEnds) {
    const keys = PROD_RELEASE_END_MAP[end] ?? [];
    for (const key of keys) {
      if (!hit.has(key)) hit.set(key, new Set());
      hit.get(key)!.add(end);
    }
  }
  const out: ReleaseTarget[] = [];
  for (const key of TARGET_ORDER) {
    const ends = hit.get(key);
    if (!ends) continue;
    out.push({ ...TARGET_DEFS[key], ends: [...ends] });
  }
  return out;
}

/** 发版窗口判定：当地 12:00 前或周末；12:00 之后要补理由（口径见 Skill deploy-test §1.2） */
export function isReleaseWindow(now: Date): boolean {
  const day = now.getDay(); // 0=周日 6=周六
  return day === 0 || day === 6 || now.getHours() < 12;
}

export type BuildPlanInput = {
  cwd: string;
  collection: string;
  now?: Date;
  /** 单测注入：替掉真实 git 子进程 */
  git?: GitRunner;
};

/**
 * 算一份发版计划。纯只读，可随时重算（确认卡挂了几分钟、期间别人推了代码，都要重新算一遍）。
 */
export function buildProdReleasePlan(input: BuildPlanInput): ProdReleasePlan {
  const now = input.now ?? new Date();
  const git = input.git ?? defaultGit;
  const poolRoot = poolRootOf(input.cwd) ?? "";
  const repoRoot = poolRoot ? (mainRepoRootForPool(poolRoot) ?? resolve(poolRoot, "..", "..")) : "";
  const base: ProdReleasePlan = {
    ok: false,
    collection: input.collection,
    poolRoot,
    repoRoot,
    tasks: [],
    blockers: [],
    reasons: [],
    targets: [],
    head: "",
    branch: "",
    dirty: [],
    migrations: [],
    migrationsBase: "",
    inWindow: isReleaseWindow(now),
    estimateMinutes: 0,
  };
  const reasons: string[] = [];

  if (!poolRoot) {
    reasons.push("当前工作区下没有 知识库/需求池，无法定位需求。");
    return { ...base, reasons };
  }
  if (!findCollection(poolRoot, input.collection)) {
    reasons.push(`没有登记过任务集「${input.collection}」；先在任务面板里建一个集。`);
    return { ...base, reasons };
  }

  const detail = collectionTasks(poolRoot, input.collection);
  const tasks: ProdReleaseTaskRow[] = detail.tasks.map((task) => ({
    id: task.id,
    name: task.name,
    stage: task.stage,
    ends: readManifestEnds(task.dir),
  }));
  const blockers = collectionBlockers(poolRoot, input.collection);

  const declared: string[] = [];
  const missingEnds: string[] = [];
  const unknown: { id: string; ends: string[] }[] = [];
  for (const task of tasks) {
    if (task.ends.length === 0) {
      missingEnds.push(`${task.name}（${task.id}）`);
      continue;
    }
    const bad = unknownEnds(task.ends);
    if (bad.length > 0) unknown.push({ id: task.id, ends: bad });
    declared.push(...task.ends);
  }

  const head = safeGit(git, ["rev-parse", "HEAD"], repoRoot);
  const branch = safeGit(git, ["rev-parse", "--abbrev-ref", "HEAD"], repoRoot);
  const dirtyRaw = safeGit(git, ["status", "--porcelain"], repoRoot);
  const dirty = dirtyRaw ? dirtyRaw.split("\n").filter(Boolean).slice(0, 10) : [];
  // 基线只看 rust_server 自己的生产 tag：拿别的端的 tag 当基线会把已上线的迁移重复列出来
  const lastTag = safeGit(git, ["describe", "--tags", "--match", "prod/rust_server-*", "--abbrev=0"], repoRoot);
  const migrations = lastTag
    ? safeGit(git, ["diff", "--name-only", `${lastTag}..HEAD`, "--", "rust_server/migrations"], repoRoot)
        .split("\n")
        .filter(Boolean)
    : [];

  const targets = resolveTargets(declared);

  // —— 硬拦条件，一次算全，别让用户点两次才发现下一个问题 ——
  if (blockers.length > 0) {
    reasons.push(
      `还有 ${blockers.length} 个成员停在 ${[...new Set(blockers.map((t) => t.stage))].join(" / ")}，先把它们推到「测试中」再发版。`,
    );
  }
  if (tasks.length === 0) reasons.push("任务集里没有任务。");
  if (missingEnds.length > 0) {
    reasons.push(`这些需求没有声明涉及端（manifest.ends 为空），无法判定发哪几端，也没法记账：${missingEnds.join("、")}。`);
  }
  if (unknown.length > 0) {
    reasons.push(`这些需求的涉及端名无法识别：${unknown.map((u) => `${u.id}=${u.ends.join("/")}`).join("、")}。`);
  }
  if (!branch) reasons.push("读不到当前 git 分支（工作区不是 git 仓库？）。");
  else if (branch !== "main") reasons.push(`当前分支是 ${branch}，生产发版只允许在 main 上执行。`);
  if (dirty.length > 0) reasons.push(`工作区有未提交改动（${dirty.length} 处），六端 deploy 的前置校验会直接终止发版。`);
  if (tasks.length > 0 && targets.length === 0 && missingEnds.length === 0 && unknown.length === 0) {
    reasons.push("集内需求的涉及端只有 proto，没有任何需要上线的端。");
  }

  const estimateMinutes = targets.reduce((sum, t) => sum + ESTIMATE_MINUTES[t.key], 0);

  return {
    ...base,
    ok: reasons.length === 0,
    tasks,
    blockers,
    reasons,
    targets,
    head,
    branch,
    dirty,
    migrations,
    migrationsBase: lastTag,
    estimateMinutes,
  };
}
