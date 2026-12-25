/**
 * 把正文里的本地图片**内联**进卡片正文。
 *
 * 飞书卡片的 `markdown` 元件支持 `![hover_text](image_key)`（image_key 来自
 * `POST /open-apis/im/v1/images`，image_type=message），图直接渲染在正文里；
 * 而 `div` + `lark_md` 不支持 —— 所以静态卡（div 正文）仍走「单独发 image 消息」那条老路。
 *
 * 拆成三件事，因为卡片只有 30 秒一次的整体更新窗口：
 *   1. createImageUploader —— 真上传（原生 fetch + multipart），网络类错误重试 3 次，最终失败返回 undefined
 *   2. ensureInlineUploads —— 扫到新图就**立刻**起上传，不等结果（调用方 fire-and-forget）
 *   3. inlineLocalImages —— 纯同步改写，只读缓存；还没拿到 image_key 的图沿用旧降级文案
 * 上传就绪后的下一帧 safeText() 自然带图，不需要额外唤醒逻辑。
 */
import { readFileSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { MAX_LOCAL_IMAGES_PER_TURN, extractLocalImages } from "./image-send.ts";
import { debugLog } from "./debug.ts";

/** 上传一张本地图片，返回 image_key；失败返回 undefined，不抛。 */
export type InlineImageUpload = (filePath: string) => Promise<string | undefined>;

type InlineCacheEntry = { status: "pending" | "ok" | "failed"; key?: string };

/** 缓存条数上限：正文里的图是有限集合，留 200 条足够，超了先删最旧的。 */
const INLINE_CACHE_LIMIT = 200;

/**
 * 进程内缓存，key 带 mtimeMs + size —— 同一路径的图被重写后必须重传，
 * 否则卡片会一直引用旧 image_key 渲染出上一版图。
 */
const inlineCache = new Map<string, InlineCacheEntry>();

function cacheKeyOf(filePath: string): string | undefined {
  try {
    const stat = statSync(filePath);
    return `${filePath}|${stat.mtimeMs}|${stat.size}`;
  } catch {
    return undefined;
  }
}

function remember(cacheKey: string, entry: InlineCacheEntry) {
  // 先删再插：Map 的插入顺序就是淘汰顺序
  inlineCache.delete(cacheKey);
  inlineCache.set(cacheKey, entry);
  while (inlineCache.size > INLINE_CACHE_LIMIT) {
    const oldest = inlineCache.keys().next().value;
    if (oldest === undefined) break;
    inlineCache.delete(oldest);
  }
}

/** 上传失败时的重试次数与退避基数（只对网络类错误重试） */
const UPLOAD_MAX_ATTEMPTS = 3;
const UPLOAD_RETRY_DELAY_MS = 300;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 网络抖动才值得重试；权限不足 / 参数错这类重试也没用，直接放弃。 */
function isRetryableUploadError(message: string): boolean {
  return /EPIPE|ECONNRESET|ETIMEDOUT|socket hang up|timeout|other side closed|fetch failed/i.test(message);
}

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
};

/**
 * 造一个 `im/v1/images` 上传器（image_type=message → 可用于卡片 markdown 的 image_key）。
 *
 * 走原生 fetch 而不是 SDK：SDK 的流式上传在抖动时会写流失败、图被静默丢弃
 * （见 image-send.ts uploadImage 的 EPIPE 记录），这里整块读成 Buffer 再交 Blob。
 */
export function createImageUploader(deps: {
  baseUrl: () => string;
  getToken: () => Promise<string>;
}): InlineImageUpload {
  return async (filePath: string) => {
    let bytes: Buffer;
    try {
      bytes = readFileSync(filePath);
    } catch (error) {
      debugLog("feishu.image_inline.read_error", {
        filePath,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
    // Blob 只收 ArrayBuffer 视图，Buffer 的 ArrayBufferLike 泛型过不了 tsc
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    const mime = IMAGE_MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream";

    for (let attempt = 1; attempt <= UPLOAD_MAX_ATTEMPTS; attempt += 1) {
      try {
        const token = await deps.getToken();
        const form = new FormData();
        form.append("image_type", "message");
        form.append("image", new Blob([copy], { type: mime }), basename(filePath));
        const res = await fetch(`${deps.baseUrl()}/open-apis/im/v1/images`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: form,
        });
        const json = (await res.json().catch(() => ({}))) as { code?: number; msg?: string; data?: { image_key?: string } };
        const imageKey = json?.data?.image_key;
        if (json?.code !== 0 || !imageKey) {
          debugLog("feishu.image_inline.upload_rejected", {
            filePath,
            attempt,
            status: res.status,
            code: json?.code,
            msg: json?.msg,
          });
          return undefined;
        }
        return String(imageKey);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        debugLog("feishu.image_inline.upload_error", { filePath, attempt, error: message });
        if (attempt >= UPLOAD_MAX_ATTEMPTS || !isRetryableUploadError(message)) return undefined;
        await sleep(UPLOAD_RETRY_DELAY_MS * attempt);
      }
    }
    return undefined;
  };
}

/**
 * 扫正文里的本地图片，未缓存且在本轮张数上限内的立刻并发起上传。
 *
 * **不 await、不返回 Promise**：调用方是流式 append，等上传会卡住正文推送。
 * 上传就绪后下一帧读缓存就能带图。
 */
export function ensureInlineUploads(
  text: string,
  cwd: string,
  upload: InlineImageUpload,
): void {
  // 流式 append 每个 delta 都调这里：没有图片语法时先做一次廉价的子串检查，别白扫正则
  if (!text || !text.includes("![")) return;
  const refs = extractLocalImages(text, cwd).slice(0, MAX_LOCAL_IMAGES_PER_TURN);
  for (const ref of refs) {
    const cacheKey = cacheKeyOf(ref.path);
    if (!cacheKey || inlineCache.has(cacheKey)) continue;
    // 先占位 pending：同一路径在同一轮里被多次扫到也只上传一次
    remember(cacheKey, { status: "pending" });
    void upload(ref.path)
      .then((key) => {
        remember(cacheKey, key ? { status: "ok", key } : { status: "failed" });
        debugLog("feishu.image_inline.uploaded", { path: ref.path, inlined: Boolean(key) });
      })
      .catch((error) => {
        remember(cacheKey, { status: "failed" });
        debugLog("feishu.image_inline.upload_throw", {
          path: ref.path,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }
}

/**
 * 把正文里的本地图片语法改写成 `![hover_text](image_key)`。
 *
 * 纯同步、只读缓存：没拿到 image_key 的（pending / failed / 超出本轮上限）沿用
 * `stripLocalImageMarkdown()` 的「（图片见下）」降级文案，由 flushLocalImages 单独发图。
 * http(s) / data: 链接原样保留，交回飞书自己渲染。
 *
 * 返回的 `inlined` 是本次真正写进正文的绝对路径，调用方用它跳过重复的单发图片消息。
 */
export function inlineLocalImages(
  text: string,
  cwd: string,
): { text: string; inlined: string[] } {
  if (!text) return { text: "", inlined: [] };
  const inlined: string[] = [];
  const rewritten = text.replace(
    /!\[([^\]]*)\]\(\s*([^)\s]+?)(?:\s+"[^"]*")?\s*\)/g,
    (all: string, alt: string, rawPath: string) => {
      const p = String(rawPath ?? "").trim();
      if (!p) return all;
      if (/^[a-z][a-z0-9+.-]*:/i.test(p)) return all;
      const caption = String(alt ?? "").trim();
      const abs = isAbsolute(p) ? p : resolve(cwd, p);
      const cacheKey = cacheKeyOf(abs);
      const entry = cacheKey ? inlineCache.get(cacheKey) : undefined;
      if (entry?.status === "ok" && entry.key) {
        inlined.push(abs);
        // hover_text 是卡片图片的必备文案，alt 为空时退回文件名
        return `![${caption || basename(abs)}](${entry.key})`;
      }
      return caption ? `（图片见下：${caption}）` : "（图片见下）";
    },
  );
  return { text: rewritten, inlined };
}
