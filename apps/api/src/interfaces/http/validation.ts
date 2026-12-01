import type { FastifyReply } from "fastify";
import { z } from "zod";

export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MAX_MONEY = 999_999_999; // Safely within PostgreSQL numeric(12,2) & numeric(14,2)
export const MAX_QUANTITY_BASE = 99_999_999; // Safely within PostgreSQL numeric(14,3)

export function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_REGEX.test(value);
}

export function requireValidUuid(
  reply: FastifyReply,
  value: string,
  fieldLabel = "ID",
): boolean {
  if (!isValidUuid(value)) {
    reply.status(400).send({
      error: "INVALID_UUID",
      message: `${fieldLabel} inválido.`,
    });
    return false;
  }
  return true;
}

/**
 * Validates that an image / logo URL is safe (local upload path, icon token, or http(s) URL).
 * Blocks javascript:, data:, vbscript:, file:, etc.
 */
export function isSafeMediaUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("/uploads/") && !trimmed.includes("..")) return true;
  if (/^icon:[a-z0-9_-]{1,40}$/i.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export const safeImageUrlSchema = z
  .string()
  .max(500)
  .refine(isSafeMediaUrl, "URL de imagen inválida o esquema no permitido.");

export const hhmmTimeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Hora inválida (formato requerido HH:MM entre 00:00 y 23:59).");

export const isoDateOnlySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Fecha inválida (formato requerido YYYY-MM-DD).")
  .refine((val) => {
    const [y, m, d] = val.split("-").map(Number);
    if (!y || !m || !d) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return (
      dt.getUTCFullYear() === y &&
      dt.getUTCMonth() + 1 === m &&
      dt.getUTCDate() === d
    );
  }, "Fecha de calendario inexistente.");

export const boundedMoneyNonNegSchema = z.number().finite().min(0).max(MAX_MONEY);
export const boundedMoneyPositiveSchema = z.number().finite().positive().max(MAX_MONEY);
export const boundedQtyNonNegSchema = z.number().finite().min(0).max(MAX_QUANTITY_BASE);
export const boundedQtyPositiveSchema = z.number().finite().positive().max(MAX_QUANTITY_BASE);

/**
 * Verifies real binary magic bytes match the declared image MIME type.
 * Prevents MIME-spoofed HTML/JS/polyglot files from being stored and served.
 */
export function matchesImageMagicBytes(buffer: Buffer, mimetype: string): boolean {
  if (buffer.length < 12) return false;
  switch (mimetype) {
    case "image/png":
      return (
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
      );
    case "image/jpeg":
      return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case "image/gif": {
      const sig = buffer.subarray(0, 6).toString("ascii");
      return sig === "GIF87a" || sig === "GIF89a";
    }
    case "image/webp": {
      const riff = buffer.subarray(0, 4).toString("ascii");
      const webp = buffer.subarray(8, 12).toString("ascii");
      return riff === "RIFF" && webp === "WEBP";
    }
    default:
      return false;
  }
}

/**
 * Computes branch-local date boundaries (in UTC ISO timestamps) for a given IANA timezone
 * so daily/weekly/monthly reports and KPIs align with the bar's real local calendar (e.g. America/Bogota).
 */
export function getLocalDateParts(date: Date, timeZone = "America/Bogota"): {
  year: number;
  month: number;
  day: number;
  hour: number;
  isoDate: string;
} {
  const tz = timeZone && timeZone.trim() ? timeZone.trim() : "America/Bogota";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hour12: false,
    }).formatToParts(date);
    const get = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value ?? "0";
    const year = Number(get("year"));
    const month = Number(get("month"));
    const day = Number(get("day"));
    const rawHour = Number(get("hour"));
    const hour = rawHour === 24 ? 0 : rawHour;
    const isoDate = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return { year, month, day, hour, isoDate };
  } catch {
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    const hour = date.getUTCHours();
    const isoDate = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return { year, month, day, hour, isoDate };
  }
}

/**
 * Converts a local calendar wall-clock (year, month 1..12, day, hh, mm, ss, ms) in `timeZone`
 * into an exact UTC Date instance (handles DST/standard offset accurately).
 */
export function zonedWallClockToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  timeZone = "America/Bogota",
): Date {
  const tz = timeZone && timeZone.trim() ? timeZone.trim() : "America/Bogota";
  const naiveUtcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  try {
    const guess = new Date(naiveUtcMs);
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(guess);
    const get = (t: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === t)?.value ?? "0");
    const h = get("hour") === 24 ? 0 : get("hour");
    const renderedAsUtcMs = Date.UTC(get("year"), get("month") - 1, get("day"), h, get("minute"), get("second"), ms);
    const offsetMs = renderedAsUtcMs - naiveUtcMs;
    return new Date(naiveUtcMs - offsetMs);
  } catch {
    return new Date(naiveUtcMs);
  }
}
