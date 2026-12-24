import { Hono } from "hono";
import {
  ensureAdminBootstrapped,
  getUserByQrSlug,
  type UserProfile,
} from "../db/users";
import type { Env } from "../env";

export function getUserStaticQrPageUrl(
  env: Env,
  user: UserProfile,
): string | null {
  const baseUrl = env.WORKER_URL?.trim().replace(/\/+$/, "");
  if (!baseUrl || !baseUrl.startsWith("https://")) return null;
  if (!user.static_qr_file_id) return null;
  if (user.qr_slug) {
    return `${baseUrl}/qr/${encodeURIComponent(user.qr_slug)}`;
  }
  return `${baseUrl}/qr`;
}

async function fetchTelegramPhotoBytes(
  env: Env,
  fileId: string | null | undefined,
  fetchImpl: typeof fetch,
): Promise<
  | { ok: true; bytes: ArrayBuffer; contentType: string }
  | { ok: false; status: number; error: string }
> {
  const cleanId = fileId?.trim();
  if (!cleanId) {
    return { ok: false, status: 404, error: "Chưa cấu hình ảnh QR tĩnh." };
  }

  const getFileRes = await fetchImpl(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${encodeURIComponent(cleanId)}`,
  );
  const getFileJson = (await getFileRes.json().catch(() => ({}))) as {
    ok?: boolean;
    result?: { file_path?: string };
    description?: string;
  };
  const filePath = getFileJson.result?.file_path;
  if (!getFileRes.ok || !getFileJson.ok || !filePath) {
    return {
      ok: false,
      status: 502,
      error: getFileJson.description ?? "Không lấy được ảnh QR từ Telegram.",
    };
  }

  const fileRes = await fetchImpl(
    `https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${filePath}`,
  );
  if (!fileRes.ok) {
    return { ok: false, status: 502, error: "Không tải được ảnh QR." };
  }

  const ext = filePath.split(".").pop()?.toLowerCase();
  const contentType =
    ext === "png"
      ? "image/png"
      : ext === "webp"
        ? "image/webp"
        : "image/jpeg";

  return {
    ok: true,
    bytes: await fileRes.arrayBuffer(),
    contentType,
  };
}

function renderStaticQrHtml(imagePath: string, downloadPath: string): string {
  return `<!doctype html>
<html lang="vi">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Mã QR Chuyển Khoản</title>
    <style>
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        background: #f1f5f9;
        color: #0f172a;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
      }
      .wrap {
        width: 100%;
        max-width: 420px;
        background: #ffffff;
        border-radius: 20px;
        padding: 18px;
        box-shadow: 0 8px 30px rgba(15, 23, 42, 0.08);
        text-align: center;
      }
      h1 { margin: 0 0 6px; font-size: 18px; }
      p.sub { margin: 0 0 14px; font-size: 13.5px; color: #475569; }
      .qr-img {
        width: 100%;
        height: auto;
        border-radius: 14px;
        display: block;
        margin: 0 auto 16px;
        border: 1px solid #e2e8f0;
      }
      .dl-btn {
        display: block;
        width: 100%;
        text-decoration: none;
        background: #15803d;
        color: #ffffff;
        font-weight: 700;
        font-size: 16px;
        padding: 14px 16px;
        border-radius: 12px;
      }
      .tip {
        margin-top: 12px;
        font-size: 12px;
        color: #64748b;
        line-height: 1.45;
      }
    </style>
  </head>
  <body>
    <main class="wrap">
      <h1>Mã QR chuyển khoản (tự nhập số tiền)</h1>
      <p class="sub">Tải ảnh về rồi quét trong app ngân hàng để tự nhập số tiền bất kỳ.</p>
      <img class="qr-img" src="${imagePath}" alt="Mã QR chuyển khoản" />
      <a class="dl-btn" href="${downloadPath}" download="QR-Chuyen-Khoan.jpg">📥 Tải ảnh QR về máy</a>
      <p class="tip">Mẹo trên iPhone: nếu ảnh không tự lưu, hãy nhấn giữ trực tiếp vào ảnh ở trên rồi chọn <b>Lưu vào Ảnh</b>.</p>
    </main>
  </body>
</html>`;
}

async function resolveDefaultAdminQrFileId(env: Env): Promise<string | null> {
  const admin = await ensureAdminBootstrapped(env.DB, env);
  return admin?.static_qr_file_id || env.STATIC_QR_FILE_ID?.trim() || null;
}

export function createStaticQrRouter(options: { fetchImpl?: typeof fetch } = {}) {
  const router = new Hono<{ Bindings: Env }>();
  const fetchImpl = options.fetchImpl ?? fetch;

  // Backwards-compatible default /qr (Admin's static QR)
  router.get("/", async (c) => {
    const fileId = await resolveDefaultAdminQrFileId(c.env);
    if (!fileId) return c.text("Chưa cấu hình ảnh QR tĩnh.", 404);
    return c.html(renderStaticQrHtml("/qr/image", "/qr/download"), 200, {
      "Cache-Control": "public, max-age=300",
    });
  });

  router.get("/image", async (c) => {
    const fileId = await resolveDefaultAdminQrFileId(c.env);
    const res = await fetchTelegramPhotoBytes(c.env, fileId, fetchImpl);
    if (!res.ok) return c.text(res.error, res.status as 404 | 502);
    return new Response(res.bytes, {
      status: 200,
      headers: {
        "Content-Type": res.contentType,
        "Cache-Control": "public, max-age=3600",
      },
    });
  });

  router.get("/download", async (c) => {
    const fileId = await resolveDefaultAdminQrFileId(c.env);
    const res = await fetchTelegramPhotoBytes(c.env, fileId, fetchImpl);
    if (!res.ok) return c.text(res.error, res.status as 404 | 502);
    const ext = res.contentType === "image/png" ? "png" : "jpg";
    return new Response(res.bytes, {
      status: 200,
      headers: {
        "Content-Type": res.contentType,
        "Content-Disposition": `attachment; filename="QR-Chuyen-Khoan.${ext}"`,
        "Cache-Control": "public, max-age=3600",
      },
    });
  });

  // Per-user static QR routes: /qr/:slug, /qr/:slug/image, /qr/:slug/download
  router.get("/:slug", async (c) => {
    const slug = c.req.param("slug");
    const user = await getUserByQrSlug(c.env.DB, slug);
    if (!user?.static_qr_file_id) {
      return c.text("Không tìm thấy mã QR này.", 404);
    }
    const safeSlug = encodeURIComponent(slug);
    return c.html(
      renderStaticQrHtml(`/qr/${safeSlug}/image`, `/qr/${safeSlug}/download`),
      200,
      { "Cache-Control": "public, max-age=300" },
    );
  });

  router.get("/:slug/image", async (c) => {
    const user = await getUserByQrSlug(c.env.DB, c.req.param("slug"));
    const res = await fetchTelegramPhotoBytes(
      c.env,
      user?.static_qr_file_id,
      fetchImpl,
    );
    if (!res.ok) return c.text(res.error, res.status as 404 | 502);
    return new Response(res.bytes, {
      status: 200,
      headers: {
        "Content-Type": res.contentType,
        "Cache-Control": "public, max-age=3600",
      },
    });
  });

  router.get("/:slug/download", async (c) => {
    const user = await getUserByQrSlug(c.env.DB, c.req.param("slug"));
    const res = await fetchTelegramPhotoBytes(
      c.env,
      user?.static_qr_file_id,
      fetchImpl,
    );
    if (!res.ok) return c.text(res.error, res.status as 404 | 502);
    const ext = res.contentType === "image/png" ? "png" : "jpg";
    return new Response(res.bytes, {
      status: 200,
      headers: {
        "Content-Type": res.contentType,
        "Content-Disposition": `attachment; filename="QR-Chuyen-Khoan.${ext}"`,
        "Cache-Control": "public, max-age=3600",
      },
    });
  });

  return router;
}
