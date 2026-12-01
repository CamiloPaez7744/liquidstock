import type { UserRole } from "@liquistock/domain";

function resolveDefaultOrigin(protocol: "http" | "ws"): string {
  if (typeof window !== "undefined" && window.location.hostname) {
    return `${protocol}://${window.location.hostname}:3001`;
  }
  return `${protocol}://localhost:3001`;
}

function normalizeOrigin(url?: string): string {
  return (url ?? "").trim().replace(/\/+$/, "");
}

function deriveWsOriginFromHttp(httpUrl: string): string {
  if (httpUrl.startsWith("https://")) return `wss://${httpUrl.slice("https://".length)}`;
  if (httpUrl.startsWith("http://")) return `ws://${httpUrl.slice("http://".length)}`;
  return httpUrl;
}

const configuredApiUrl = normalizeOrigin(import.meta.env.VITE_API_URL);
const configuredWsUrl = normalizeOrigin(import.meta.env.VITE_WS_URL);

export const API_BASE_URL = configuredApiUrl || resolveDefaultOrigin("http");
export const WS_BASE_URL =
  configuredWsUrl || (configuredApiUrl ? deriveWsOriginFromHttp(configuredApiUrl) : resolveDefaultOrigin("ws"));

const SESSION_STORAGE_KEY = "liquistock_auth_session_v2";

export interface OrganizationSocialLinks {
  instagram?: string;
  facebook?: string;
  tiktok?: string;
  whatsapp?: string;
  website?: string;
}

export interface OrganizationProfile {
  id: string;
  name: string;
  currency: string;
  businessType: "bar" | "restaurant" | "brewery" | "pub" | "cafe" | "other";
  legalName: string | null;
  taxId: string | null;
  logoUrl: string | null;
  contactPhone: string | null;
  city: string | null;
  address: string | null;
  socialLinks: OrganizationSocialLinks;
  approvalStatus: "pending_approval" | "approved" | "rejected" | "suspended";
  approvalNotes: string | null;
}

export interface StoredBranchMembership {
  organizationId: string;
  organizationName: string;
  organizationLogoUrl: string | null;
  branchId: string;
  branchName: string;
  branchCode: string;
  role: UserRole;
}

export interface StoredAuthUser {
  userId: string;
  organizationId: string | null;
  email: string;
  fullName: string;
  isSuperAdmin: boolean;
  memberships: StoredBranchMembership[];
}

export interface StoredAuthSession {
  token: string;
  user: StoredAuthUser;
  activeBranchId: string | null;
}

export function getStoredSession(): StoredAuthSession | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredAuthSession;
    if (!parsed?.token || !parsed?.user?.userId) return null;
    if (!parsed.user.isSuperAdmin && !parsed.activeBranchId) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveStoredSession(session: StoredAuthSession): void {
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
  }
}

export function clearStoredSession(): void {
  if (typeof localStorage !== "undefined") {
    localStorage.removeItem(SESSION_STORAGE_KEY);
  }
}

export function getAuthToken(): string | null {
  return getStoredSession()?.token ?? null;
}

export function resolveImageUrl(imageUrl?: string | null): string | null {
  if (!imageUrl || imageUrl.startsWith("icon:")) return null;
  const trimmed = imageUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return trimmed;
  }
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,/i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith("/uploads/")) {
    return `${API_BASE_URL}${trimmed}`;
  }
  return null;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly details: Record<string, unknown> | null;

  constructor(
    message: string,
    status: number,
    code: string | null = null,
    details: Record<string, unknown> | null = null,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body !== undefined && !(init.body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
  }

  const token = getAuthToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    headers: {
      ...headers,
      ...(init?.headers as Record<string, string> | undefined),
    },
  });

  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    let code: string | null = null;
    let details: Record<string, unknown> | null = null;
    try {
      const data = (await res.json()) as Record<string, unknown>;
      details = data;
      code = typeof data.error === "string" ? data.error : null;
      message =
        (typeof data.message === "string" && data.message) ||
        (typeof data.error === "string" && data.error) ||
        message;
    } catch {
      const text = await res.text().catch(() => "");
      if (text) message = text;
    }

    // Do not force logout on password-confirmation endpoints (delete/reconcile/purge)
    const isPasswordConfirmationError =
      code === "INVALID_ADMIN_PASSWORD" || code === "INVALID_SUPERADMIN_PASSWORD";
    if (res.status === 401 && !path.startsWith("/api/v1/auth/") && !isPasswordConfirmationError) {
      clearStoredSession();
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("liquistock:unauthorized"));
      }
    }

    throw new ApiError(message, res.status, code, details);
  }
  return (await res.json()) as T;
}
