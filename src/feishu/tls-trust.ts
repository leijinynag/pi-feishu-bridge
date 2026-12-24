/**
 * 飞书域名 TLS 信任自检与临时修补（企业自签根证书 / `SELF_SIGNED_CERT_IN_CHAIN`）。
 *
 * 背景：企业内网里飞书客户端 LSA 会把 `accounts.feishu.cn` 劫持到内网，用自签企业根证书
 * （如 ByteDance LSA Root CA）现场签发证书。系统钥匙串信任它，Node 内置 CA 不信任它 ——
 * 于是只有扫码注册/登录换票（走 `accounts.feishu.cn`）失败，日常收发消息走
 * `open.feishu.cn`（公网 DigiCert）不受影响。**补 `NO_PROXY` 无效**，那不是代理问题。
 *
 * 修补方式等价于 `node --use-system-ca`，但不需要改启动脚本、不需要重启进程：
 * 把 `bundled + system + NODE_EXTRA_CA_CERTS` 合并后交给 `tls.setDefaultCACertificates`。
 * 只在扫码注册入口调用（见 app-register.ts），不要加到 daemon 启动路径 —— 普通环境不能因此变慢。
 */
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import tls from "node:tls";

export type TlsTrustStatus = "ok" | "untrusted-ca" | "network";

/** 归为「证书不被 Node 信任」的错误码；其余一律当网络问题（DNS 不通、端口拒绝、超时等） */
const UNTRUSTED_CA_CODES = new Set<string>([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/** 探测超时：5 秒（内网握手很快，超时基本等于网络不通） */
export const TLS_PROBE_TIMEOUT_MS = 5000;

/**
 * 只做一次 TLS 握手，判断目标域名的证书 Node 认不认。
 * 不 follow 跳转、不发 HTTP 请求 —— accounts.feishu.cn 是 302，看证书就够。
 */
export async function probeTlsTrust(
  host = "accounts.feishu.cn",
  options: { port?: number; timeoutMs?: number } = {},
): Promise<TlsTrustStatus> {
  const port = options.port ?? 443;
  const timeoutMs = options.timeoutMs ?? TLS_PROBE_TIMEOUT_MS;
  return new Promise<TlsTrustStatus>((resolve) => {
    let settled = false;
    let socket: tls.TLSSocket | undefined;
    const finish = (status: TlsTrustStatus) => {
      if (settled) return;
      settled = true;
      socket?.destroy();
      resolve(status);
    };
    try {
      socket = tls.connect({
        host,
        port,
        // IP 不能当 SNI（Node 会按非法 servername 处理），只有域名才带
        servername: isIP(host) ? undefined : host,
        timeout: timeoutMs,
      });
    } catch {
      resolve("network");
      return;
    }
    socket.once("secureConnect", () => finish("ok"));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      finish(UNTRUSTED_CA_CODES.has(String(error?.code)) ? "untrusted-ca" : "network");
    });
    // timeout 走 timeout 事件而不是 error：必须自己 destroy，否则 socket 一直挂着
    socket.once("timeout", () => finish("network"));
  });
}

/** 可注入的 node:tls CA 接口（老 Node 上没有这两个函数） */
export type TlsCaApi = {
  getCACertificates?: (kind: "system" | "bundled") => string[];
  setDefaultCACertificates?: (certificates: string[]) => void;
};

export type CaPatchResult = {
  patched: boolean;
  /** 合并去重后交给 Node 的 CA 数量 */
  count: number;
  /** 无法修补/修补后仍不被信任的原因，供提示文案使用 */
  error?: string;
};

function defaultTlsCaApi(): TlsCaApi {
  const mod = tls as unknown as TlsCaApi;
  return {
    getCACertificates:
      typeof mod.getCACertificates === "function" ? mod.getCACertificates.bind(tls) : undefined,
    setDefaultCACertificates:
      typeof mod.setDefaultCACertificates === "function"
        ? mod.setDefaultCACertificates.bind(tls)
        : undefined,
  };
}

/** 读某个来源的 CA；`getCACertificates` 抛错（如系统钥匙串不可读）时当空列表 */
function safeGetCACertificates(api: TlsCaApi, kind: "system" | "bundled"): string[] {
  try {
    return api.getCACertificates?.(kind) ?? [];
  } catch {
    return [];
  }
}

/** 从 PEM 文件里切出所有证书块（NODE_EXTRA_CA_CERTS 允许一个文件多张证书） */
function readCaFile(path: string | undefined): string[] {
  if (!path) return [];
  try {
    const text = readFileSync(path, "utf8");
    return text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  } catch {
    // 文件不存在/无权限：降级，不要因为可选的额外 CA 文件让整个修补失败
    return [];
  }
}

function dedupeCertificates(certificates: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of certificates) {
    const cert = raw.trim();
    if (!cert || seen.has(cert)) continue;
    seen.add(cert);
    out.push(cert);
  }
  return out;
}

/**
 * 把系统 CA（+ `NODE_EXTRA_CA_CERTS` 指向的 PEM）并进 Node 默认 CA 列表，等价 `--use-system-ca`。
 * 任何失败都只返回 `patched: false` + 原因，绝不抛错 —— 调用方拿它决定提示什么。
 */
export function patchDefaultCACertificates(
  api: TlsCaApi = defaultTlsCaApi(),
  extraCaFilePath: string | undefined = process.env.NODE_EXTRA_CA_CERTS,
): CaPatchResult {
  if (typeof api.setDefaultCACertificates !== "function" || typeof api.getCACertificates !== "function") {
    return {
      patched: false,
      count: 0,
      error: "当前 Node 没有 tls.setDefaultCACertificates（需要 Node >= 22.15 / 24），无法自动修补",
    };
  }
  const merged = dedupeCertificates([
    ...safeGetCACertificates(api, "bundled"),
    ...safeGetCACertificates(api, "system"),
    ...readCaFile(extraCaFilePath),
  ]);
  if (!merged.length) {
    return { patched: false, count: 0, error: "读不到任何 CA 证书（bundled / system 都是空的）" };
  }
  try {
    api.setDefaultCACertificates(merged);
  } catch (error) {
    return { patched: false, count: 0, error: `设置默认 CA 失败：${errorMessage(error)}` };
  }
  return { patched: true, count: merged.length };
}

export type EnsureTlsTrustResult = {
  before: TlsTrustStatus;
  after: TlsTrustStatus;
  /** 修补后确实通过了握手才算 true（合并了 CA 但仍不信任时为 false） */
  patched: boolean;
  error?: string;
};

/**
 * 探测 → 必要时修补 → 再探测。
 * 返回的 `before`/`patched` 决定用户看到哪句提示（见 tlsTrustNotice）。
 */
export async function ensureTlsTrust(
  host = "accounts.feishu.cn",
  deps: { probe?: typeof probeTlsTrust; patch?: () => CaPatchResult } = {},
): Promise<EnsureTlsTrustResult> {
  const probe = deps.probe ?? probeTlsTrust;
  const patch = deps.patch ?? (() => patchDefaultCACertificates());
  const before = await probe(host);
  if (before !== "untrusted-ca") return { before, after: before, patched: false };

  let result: CaPatchResult;
  try {
    result = patch();
  } catch (error) {
    return { before, after: before, patched: false, error: errorMessage(error) };
  }
  if (!result.patched) return { before, after: before, patched: false, error: result.error };

  const after = await probe(host);
  if (after === "untrusted-ca") {
    return {
      before,
      after,
      patched: false,
      error: "已并入系统 CA，但证书链仍不被信任（根证书可能不在系统钥匙串里）",
    };
  }
  return { before, after, patched: true };
}

/**
 * 扫码注册入口要发的提示；不需要提示时返回 undefined。
 * 分开成纯函数：三个分支的文案可以单独测，不用真去连飞书。
 */
export function tlsTrustNotice(result: EnsureTlsTrustResult, host = "accounts.feishu.cn"): string | undefined {
  if (result.before === "network") {
    return `连不上 ${host}（网络不通，与证书无关），继续尝试扫码注册。 / Cannot reach ${host} (network, not certificate).`;
  }
  if (result.before !== "untrusted-ca") return undefined;
  if (result.patched) {
    return `检测到企业自签根证书（${host} 的证书 Node 默认不信任），已临时信任系统 CA 重试。 / Corporate self-signed root detected; system CA temporarily trusted.`;
  }
  const reason = result.error ? `\n原因 / Reason: ${result.error}` : "";
  return `${tlsFixHint(host)}${reason}`;
}

/** 可复制的修法文本：两条正解 + 明确不要用的两个错解 */
export function tlsFixHint(host = "accounts.feishu.cn"): string {
  return [
    `TLS 证书不被 Node 信任：${host} 用的是企业自签根证书（如 LSA Root CA），只有扫码注册这条路会失败。`,
    "修法一（Node >= 22.15 / 24，推荐）：启动桥接前 export NODE_OPTIONS=--use-system-ca",
    "修法二（任意版本）：export NODE_EXTRA_CA_CERTS=/path/to/corp-root-ca.pem",
    '  macOS 导出根证书：security find-certificate -a -c "LSA Root CA" -p /Library/Keychains/System.keychain > corp-root-ca.pem',
    "不要用 NODE_TLS_REJECT_UNAUTHORIZED=0：那是关掉全局证书校验，client_secret / tenant_access_token 会裸奔。",
    "也不要补 NO_PROXY：劫持和自签证书发生在代理之外，补了照样失败。",
  ].join("\n");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
