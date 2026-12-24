/**
 * TLS 信任自检与临时修补（企业自签根证书 / SELF_SIGNED_CERT_IN_CHAIN）。
 *
 * 用本机自签证书起一个 HTTPS server 当靶子：
 * - 修补前请求必失败、`setDefaultCACertificates` 加入该自签 CA 后必成功 → 证明修补真的生效（不是空调用）；
 * - `probeTlsTrust` 要能把「证书不被信任」和「端口不通」分开报。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import {
  RUNTIME_CONFIG_KEYS,
  formatRuntimeConfig,
  parseRuntimeConfigValue,
} from "../src/feishu/runtime-config.ts";
import {
  ensureTlsTrust,
  patchDefaultCACertificates,
  probeTlsTrust,
  tlsFixHint,
  tlsTrustNotice,
} from "../src/feishu/tls-trust.ts";

type SelfSignedFixture = {
  key: Buffer;
  cert: Buffer;
  /** PEM 文件路径：模拟用户导出的 corp-root-ca.pem（NODE_EXTRA_CA_CERTS） */
  certPath: string;
  cleanup: () => void;
};

/** 现场签一对自签证书（SAN 含 127.0.0.1，避免 altname 校验掩盖证书链问题） */
function makeSelfSignedCert(): SelfSignedFixture {
  const dir = mkdtempSync(join(tmpdir(), "feishu-tls-test-"));
  const certPath = join(dir, "cert.pem");
  const keyPath = join(dir, "key.pem");
  execFileSync(
    "openssl",
    [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyPath, "-out", certPath, "-days", "2",
      "-subj", "/CN=localhost",
      "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ],
    { stdio: "ignore" },
  );
  return {
    key: readFileSync(keyPath),
    cert: readFileSync(certPath),
    certPath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** 起一个只回 200 的 HTTPS server，返回端口与关闭函数 */
async function startSelfSignedServer(fx: SelfSignedFixture): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createHttpsServer({ key: fx.key, cert: fx.cert }, (_req, res) => {
    res.writeHead(200);
    res.end("ok");
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** 对一个 https URL 发 GET：只关心能不能握手成功 */
function getStatus(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, { timeout: 5000 }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.end();
  });
}

/** 关闭的端口：先起再立刻关，拿到一个确定没人监听的端口号 */
async function closedPort(): Promise<number> {
  const server = createTcpServer();
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("probeTlsTrust：本机自签证书 → untrusted-ca", async () => {
  const fx = makeSelfSignedCert();
  const server = await startSelfSignedServer(fx);
  try {
    assert.equal(await probeTlsTrust("127.0.0.1", { port: server.port, timeoutMs: 3000 }), "untrusted-ca");
  } finally {
    await server.close();
    fx.cleanup();
  }
});

test("probeTlsTrust：端口没人监听 → network（不能误判成证书问题）", async () => {
  const port = await closedPort();
  assert.equal(await probeTlsTrust("127.0.0.1", { port, timeoutMs: 3000 }), "network");
});

test("补丁前请求失败，setDefaultCACertificates 加入该自签 CA 后成功", async () => {
  const fx = makeSelfSignedCert();
  const server = await startSelfSignedServer(fx);
  const url = `https://127.0.0.1:${server.port}/`;
  try {
    // 1) 改前必失败：Node 内置 CA 里没有这张自签证书
    await assert.rejects(() => getStatus(url), /self[- ]signed|unable to verify/i);

    // 2) 走生产代码的修补路径（把自签 CA 当 NODE_EXTRA_CA_CERTS 的 PEM 文件喂进去）
    const patch = patchDefaultCACertificates(undefined, fx.certPath);
    assert.equal(patch.patched, true, `修补应成功：${patch.error ?? ""}`);
    assert.ok(patch.count > 0);

    // 3) 改后必成功：修补真的改了 Node 的默认 CA
    assert.equal(await getStatus(url), 200);
    assert.equal(await probeTlsTrust("127.0.0.1", { port: server.port, timeoutMs: 3000 }), "ok");
  } finally {
    await server.close();
    fx.cleanup();
  }
});

test("patchDefaultCACertificates：老 Node 没有 tls API 时不抛错，只降级", () => {
  const result = patchDefaultCACertificates({}, "/nonexistent/ca.pem");
  assert.equal(result.patched, false);
  assert.match(String(result.error), /22\.15|24/);
});

test("patchDefaultCACertificates：合并 bundled + system + PEM 并去重", () => {
  const bundled = ["-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----"];
  const system = [
    "-----BEGIN CERTIFICATE-----\nBBB\n-----END CERTIFICATE-----",
    // 与 bundled 重复（带空白差异）只留一份
    `${bundled[0]}\n`,
  ];
  let applied: string[] = [];
  const result = patchDefaultCACertificates(
    {
      getCACertificates: (kind) => (kind === "system" ? system : bundled),
      setDefaultCACertificates: (certs) => {
        applied = certs;
      },
    },
    "/nonexistent/ca.pem", // 读不到也不能让修补整体失败
  );
  assert.equal(result.patched, true);
  assert.equal(result.count, 2);
  assert.equal(applied.length, 2);
});

test("patchDefaultCACertificates：system CA 读取抛错时退回 bundled", () => {
  const result = patchDefaultCACertificates({
    getCACertificates: (kind) => {
      if (kind === "system") throw new Error("keychain locked");
      return ["-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----"];
    },
    setDefaultCACertificates: () => {},
  });
  assert.equal(result.patched, true);
  assert.equal(result.count, 1);
});

test("ensureTlsTrust：network / ok 不修补，untrusted-ca 修补成功才算 patched", async () => {
  const noPatch = () => {
    throw new Error("不该走到修补");
  };

  const network = await ensureTlsTrust("example.test", { probe: async () => "network", patch: noPatch });
  assert.deepEqual(network, { before: "network", after: "network", patched: false });

  const ok = await ensureTlsTrust("example.test", { probe: async () => "ok", patch: noPatch });
  assert.deepEqual(ok, { before: "ok", after: "ok", patched: false });

  const statuses = ["untrusted-ca", "ok"];
  const patched = await ensureTlsTrust("example.test", {
    probe: async () => statuses.shift() ?? "ok",
    patch: () => ({ patched: true, count: 120 }),
  });
  assert.deepEqual(patched, { before: "untrusted-ca", after: "ok", patched: true });

  // 修补了但证书链仍不被信任：不算成功，要落到提示文案
  const stillBad = await ensureTlsTrust("example.test", {
    probe: async () => "untrusted-ca",
    patch: () => ({ patched: true, count: 120 }),
  });
  assert.equal(stillBad.patched, false);
  assert.equal(stillBad.after, "untrusted-ca");
});

test("tlsTrustNotice：三种情况各给一句话，ok 不说话", () => {
  const network = tlsTrustNotice({ before: "network", after: "network", patched: false });
  assert.match(String(network), /网络不通/);
  assert.match(String(network), /与证书无关/);

  const patched = tlsTrustNotice({ before: "untrusted-ca", after: "ok", patched: true });
  assert.match(String(patched), /已临时信任系统 CA/);

  const unfixable = tlsTrustNotice({
    before: "untrusted-ca",
    after: "untrusted-ca",
    patched: false,
    error: "老 Node",
  });
  assert.match(String(unfixable), /--use-system-ca/);
  assert.match(String(unfixable), /NODE_EXTRA_CA_CERTS/);
  assert.match(String(unfixable), /原因 \/ Reason: 老 Node/);

  assert.equal(tlsTrustNotice({ before: "ok", after: "ok", patched: false }), undefined);
});

test("tlsFixHint：给两条正解 + 明确不要用 NODE_TLS_REJECT_UNAUTHORIZED / NO_PROXY", () => {
  const text = tlsFixHint();
  assert.match(text, /NODE_OPTIONS=--use-system-ca/);
  assert.match(text, /NODE_EXTRA_CA_CERTS=\/path\/to\/corp-root-ca\.pem/);
  assert.match(text, /security find-certificate -a -c "LSA Root CA"/);
  assert.match(text, /不要用 NODE_TLS_REJECT_UNAUTHORIZED=0/);
  assert.match(text, /NO_PROXY/);
  assert.ok(text.split("\n").length >= 4, "应是可以整段复制的多行文本");
  // 修补只做加法：Node 内置 CA 列表必须还在，公网域名（open.feishu.cn）不能因此挂掉
  assert.ok(tls.getCACertificates("bundled").length > 0);
});

test("tlsSystemCa：白名单里有、/config 能改、format 能显示（默认开）", () => {
  assert.ok(RUNTIME_CONFIG_KEYS.includes("tlsSystemCa"), "不在白名单就 /config 改不动");
  assert.deepEqual(parseRuntimeConfigValue("tlsSystemCa", "false"), { ok: true, value: false });
  assert.deepEqual(parseRuntimeConfigValue("tlsSystemCa", "true"), { ok: true, value: true });
  assert.equal(parseRuntimeConfigValue("tlsSystemCa", "maybe").ok, false);
  assert.match(formatRuntimeConfig({}), /tlsSystemCa:\s*true/);
  assert.match(formatRuntimeConfig({ tlsSystemCa: false }), /tlsSystemCa:\s*false/);
  assert.match(
    formatRuntimeConfig({ tlsSystemCa: false }, { tlsSystemCa: false }),
    /tlsSystemCa:\s*false \(override\)/,
  );
});
