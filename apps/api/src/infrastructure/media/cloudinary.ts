import crypto from "node:crypto";

export interface CloudinaryConfig {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
  folder: string;
}

function cleanEnvValue(raw?: string): string {
  if (!raw) return "";
  let v = raw.trim();
  if (
    (v.startsWith('"') && v.endsWith('"') && v.length >= 2) ||
    (v.startsWith("'") && v.endsWith("'") && v.length >= 2)
  ) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

function parseCloudinaryUrl(rawUrl?: string): Partial<CloudinaryConfig> | null {
  const cleaned = cleanEnvValue(rawUrl);
  if (!cleaned || !cleaned.startsWith("cloudinary://")) return null;
  try {
    const parsed = new URL(cleaned);
    const cloudName = decodeURIComponent(parsed.hostname || "").trim();
    const apiKey = decodeURIComponent(parsed.username || "").trim();
    const apiSecret = decodeURIComponent(parsed.password || "").trim();
    if (!cloudName || !apiKey || !apiSecret) return null;
    return { cloudName, apiKey, apiSecret };
  } catch {
    return null;
  }
}

export function getCloudinaryConfig(
  env: Record<string, string | undefined> = process.env,
): CloudinaryConfig | null {
  const fromUrl = parseCloudinaryUrl(env.CLOUDINARY_URL);
  const cloudName = cleanEnvValue(env.CLOUDINARY_CLOUD_NAME) || fromUrl?.cloudName || "";
  const apiKey = cleanEnvValue(env.CLOUDINARY_API_KEY) || fromUrl?.apiKey || "";
  const apiSecret = cleanEnvValue(env.CLOUDINARY_API_SECRET) || fromUrl?.apiSecret || "";
  if (!cloudName || !apiKey || !apiSecret) return null;

  const rawFolder = cleanEnvValue(env.CLOUDINARY_FOLDER) || "liquistock";
  const folder = rawFolder.replace(/^\/+|\/+$/g, "");
  return { cloudName, apiKey, apiSecret, folder };
}

export function isCloudinaryConfigured(): boolean {
  return getCloudinaryConfig() !== null;
}

export function buildCloudinarySignature(
  params: Record<string, string>,
  apiSecret: string,
): string {
  const serialized = Object.entries(params)
    .filter(([, val]) => val !== "")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, val]) => `${key}=${val}`)
    .join("&");
  return crypto.createHash("sha1").update(`${serialized}${apiSecret}`).digest("hex");
}

export class CloudinaryUploadError extends Error {
  readonly httpStatus: number;
  readonly cloudinaryReason: string;

  constructor(httpStatus: number, cloudinaryReason: string) {
    super(`CLOUDINARY_UPLOAD_FAILED (${httpStatus}): ${cloudinaryReason}`);
    this.name = "CloudinaryUploadError";
    this.httpStatus = httpStatus;
    this.cloudinaryReason = cloudinaryReason;
  }
}

function sanitizeCloudinaryReason(rawBody: string, apiSecret: string): string {
  let msg = rawBody;
  try {
    const parsed = JSON.parse(rawBody) as { error?: { message?: string } };
    if (typeof parsed?.error?.message === "string" && parsed.error.message.trim()) {
      msg = parsed.error.message.trim();
    }
  } catch {
    // Plain text response
  }
  // Never leak secrets or raw signature strings back to clients
  if (apiSecret) {
    msg = msg.split(apiSecret).join("[REDACTED]");
  }
  msg = msg.replace(/String to sign\s*-\s*'[^']*'/gi, "(firma no coincide con API_SECRET)");
  return msg.slice(0, 180) || "Error desconocido de Cloudinary";
}

export async function uploadImageToCloudinary(
  buffer: Buffer,
  mimetype: string,
  filename: string,
): Promise<string> {
  const cfg = getCloudinaryConfig();
  if (!cfg) {
    throw new Error("CLOUDINARY_NOT_CONFIGURED");
  }

  const timestamp = String(Math.floor(Date.now() / 1000));
  const basePublicId = filename.replace(/\.[^.]+$/, "");
  // Embed folder directly inside public_id (compatible with BOTH legacy Fixed Folder Mode
  // and post-2024 Dynamic Folder Mode without deprecated `folder` parameter conflicts)
  const publicId = cfg.folder ? `${cfg.folder}/${basePublicId}` : basePublicId;

  const signedParams: Record<string, string> = {
    public_id: publicId,
    timestamp,
  };
  const signature = buildCloudinarySignature(signedParams, cfg.apiSecret);

  const dataUri = `data:${mimetype};base64,${buffer.toString("base64")}`;
  const body = new URLSearchParams({
    file: dataUri,
    api_key: cfg.apiKey,
    public_id: publicId,
    timestamp,
    signature,
  });

  const response = await fetch(
    `https://api.cloudinary.com/v1_1/${encodeURIComponent(cfg.cloudName)}/image/upload`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
    },
  );

  if (!response.ok) {
    const rawDetail = await response.text().catch(() => "");
    const safeReason = sanitizeCloudinaryReason(rawDetail, cfg.apiSecret);
    throw new CloudinaryUploadError(response.status, safeReason);
  }

  const data = (await response.json()) as { secure_url?: string };
  if (!data.secure_url) {
    throw new Error("CLOUDINARY_MISSING_URL");
  }
  return data.secure_url;
}
