import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateUuidV7 } from "@liquistock/domain";

process.env.DATABASE_URL = "pglite://memory";

const { closeDb, db } = await import("../../../infrastructure/db/pool.js");
const { buildServer } = await import("../server.js");
const { verifyAuthToken } = await import("../../../infrastructure/auth/jwt.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, "../../../../migrations");

function authHeader(token: string) {
  return { authorization: `Bearer ${token}` };
}

describe("LiquiStock Security, Multi-Tenant Isolation & Financial Integrity Regression Suite", () => {
  let app: Awaited<ReturnType<typeof buildServer>>;

  let superAdminToken = "";
  let orgAId = "";
  let branchAId = "";
  let branchACode = "";
  let adminAToken = "";
  let adminAUserId = "";
  let waiterAToken = "";
  let waiterAUserId = "";

  let orgBId = "";
  let branchBId = "";
  let branchBCode = "";
  let adminBToken = "";
  let adminBUserId = "";

  let catAId = "";
  let invItemAId = "";
  let prodAId = "";
  let presAId = "";
  let allyAId = "";
  let custWhiteAId = "";
  let custStdAId = "";
  let cashMethodA = "";
  let nequiMethodA = "";
  let vaultMethodA = "";

  let cashMethodB = "";

  beforeAll(async () => {
    const files = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
    for (const f of files) {
      const sql = await fs.readFile(path.join(migrationsDir, f), "utf8");
      await db.exec(sql);
    }
    app = await buildServer();
  });

  afterAll(async () => {
    await app.close();
    await closeDb();
  });

  it("Level 1: enforces SuperAdmin race lock, CORS/security headers, JWT hygiene, PIN branch isolation, and pending-bar hiding", async () => {
    // 1. Concurrent SuperAdmin setup race -> exactly 1 succeeds (201) and 1 fails (403)
    const [sa1, sa2] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/api/v1/auth/superadmin-setup",
        payload: { fullName: "SA One", email: "sa1@sec.co", password: "Password123!" },
      }),
      app.inject({
        method: "POST",
        url: "/api/v1/auth/superadmin-setup",
        payload: { fullName: "SA Two", email: "sa2@sec.co", password: "Password123!" },
      }),
    ]);
    const saStatuses = [sa1.statusCode, sa2.statusCode].sort();
    expect(saStatuses).toEqual([201, 403]);
    superAdminToken = sa1.statusCode === 201 ? sa1.json().token : sa2.json().token;

    // 2. CORS does NOT reflect arbitrary origin with credentials & security headers exist
    const corsRes = await app.inject({
      method: "GET",
      url: "/health",
      headers: { origin: "https://evil-attacker.example" },
    });
    expect(corsRes.statusCode).toBe(200);
    expect(corsRes.headers["access-control-allow-origin"]).toBeUndefined();
    expect(corsRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(corsRes.headers["x-frame-options"]).toBe("DENY");

    // 3. JWT via ?token= query param is rejected on REST endpoints
    const qsAuthRes = await app.inject({
      method: "GET",
      url: `/api/v1/superadmin/bars?token=${encodeURIComponent(superAdminToken)}`,
    });
    expect(qsAuthRes.statusCode).toBe(401);

    // 4. Forged JWT alg=none and missing exp are rejected
    const forgedNone = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub: generateUuidV7(), email: "a@b.co", isSuperAdmin: true, exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.`;
    expect(verifyAuthToken(forgedNone)).toBeNull();

    // 5. Register Bar Alfa & Bar Beta requesting the SAME branchCode ("SEDE1") -> auto-deduplicated!
    const regA = await app.inject({
      method: "POST",
      url: "/api/v1/auth/register-bar",
      payload: {
        barName: "Bar Alfa Sec",
        legalName: "Bar Alfa Sec SAS",
        branchName: "Alfa Centro",
        branchCode: "SEDE1",
        adminFullName: "Admin Alfa",
        adminEmail: "admin@alfa-sec.co",
        adminPassword: "Password123!",
        adminPin: "4321",
        openingFloat: 100000,
      },
    });
    expect(regA.statusCode).toBe(201);
    orgAId = regA.json().organizationId;
    branchACode = regA.json().branchCode;
    expect(branchACode).toBe("SEDE1");

    const regB = await app.inject({
      method: "POST",
      url: "/api/v1/auth/register-bar",
      payload: {
        barName: "Bar Beta Sec",
        legalName: "Bar Beta Sec SAS",
        branchName: "Beta Norte",
        branchCode: "SEDE1",
        adminFullName: "Admin Beta",
        adminEmail: "admin@beta-sec.co",
        adminPassword: "Password123!",
        adminPin: "4321",
        openingFloat: 50000,
      },
    });
    expect(regB.statusCode).toBe(201);
    orgBId = regB.json().organizationId;
    branchBCode = regB.json().branchCode;
    expect(branchBCode).not.toBe(branchACode);

    // 6. GET /api/v1/branches requires auth AND hides unapproved bars
    const unauthBranches = await app.inject({ method: "GET", url: "/api/v1/branches" });
    expect(unauthBranches.statusCode).toBe(401);
    const pendingList = await app.inject({
      method: "GET",
      url: "/api/v1/branches",
      headers: authHeader(superAdminToken),
    });
    expect(pendingList.statusCode).toBe(200);
    expect(pendingList.json().branches).toHaveLength(0);

    // Approve both bars
    await app.inject({
      method: "PATCH",
      url: `/api/v1/superadmin/bars/${orgAId}/status`,
      headers: authHeader(superAdminToken),
      payload: { status: "approved" },
    });
    await app.inject({
      method: "PATCH",
      url: `/api/v1/superadmin/bars/${orgBId}/status`,
      headers: authHeader(superAdminToken),
      payload: { status: "approved" },
    });

    // Login both admins
    const loginA = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: "admin@alfa-sec.co", password: "Password123!" },
    });
    expect(loginA.statusCode).toBe(200);
    adminAToken = loginA.json().token;
    adminAUserId = loginA.json().user.userId;
    branchAId = loginA.json().defaultBranchId;

    const loginB = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: "admin@beta-sec.co", password: "Password123!" },
    });
    expect(loginB.statusCode).toBe(200);
    adminBToken = loginB.json().token;
    adminBUserId = loginB.json().user.userId;
    branchBId = loginB.json().defaultBranchId;

    // 7. PIN login lands strictly in the intended tenant
    const pinB = await app.inject({
      method: "POST",
      url: "/api/v1/auth/pin-login",
      payload: { branchCode: branchBCode, pin: "4321" },
    });
    expect(pinB.statusCode).toBe(200);
    expect(pinB.json().user.email).toBe("admin@beta-sec.co");
    expect(pinB.json().defaultBranchId).toBe(branchBId);

    // 8. Concurrent register-bar duplicate email returns 201 + 409 (no 500)
    const [dup1, dup2] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/api/v1/auth/register-bar",
        payload: {
          barName: "Bar Race 1",
          legalName: "Bar Race 1 SAS",
          branchName: "S1",
          branchCode: "RACE1",
          adminFullName: "Race",
          adminEmail: "race-dup@sec.co",
          adminPassword: "Password123!",
        },
      }),
      app.inject({
        method: "POST",
        url: "/api/v1/auth/register-bar",
        payload: {
          barName: "Bar Race 2",
          legalName: "Bar Race 2 SAS",
          branchName: "S2",
          branchCode: "RACE2",
          adminFullName: "Race",
          adminEmail: "race-dup@sec.co",
          adminPassword: "Password123!",
        },
      }),
    ]);
    expect([dup1.statusCode, dup2.statusCode].sort()).toEqual([201, 409]);

    // Create Waiter in Bar A
    const waiterCreate = await app.inject({
      method: "POST",
      url: "/api/v1/users",
      headers: authHeader(adminAToken),
      payload: {
        fullName: "Mesero Alfa",
        email: "mesero@alfa-sec.co",
        password: "Password123!",
        quickPin: "1111",
        assignments: [{ branchId: branchAId, role: "waiter" }],
      },
    });
    expect(waiterCreate.statusCode).toBe(201);
    const waiterLogin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: "mesero@alfa-sec.co", password: "Password123!" },
    });
    waiterAToken = waiterLogin.json().token;
    waiterAUserId = waiterLogin.json().user.userId;

    // 9. Admin cannot self-demote via PATCH /users/:id, and unknown user returns 404
    const selfDemote = await app.inject({
      method: "PATCH",
      url: `/api/v1/users/${adminAUserId}`,
      headers: authHeader(adminAToken),
      payload: { assignments: [{ branchId: branchAId, role: "waiter" }] },
    });
    expect(selfDemote.statusCode).toBe(400);

    const missingUser = await app.inject({
      method: "PATCH",
      url: `/api/v1/users/${generateUuidV7()}`,
      headers: authHeader(adminAToken),
      payload: { fullName: "Ghost" },
    });
    expect(missingUser.statusCode).toBe(404);

    // 10. Reject javascript: XSS URL in bar profile logoUrl
    const xssLogo = await app.inject({
      method: "PATCH",
      url: `/api/v1/organizations/${orgAId}/profile`,
      headers: authHeader(adminAToken),
      payload: { logoUrl: "javascript:alert(1)" },
    });
    expect(xssLogo.statusCode).toBe(400);
  });

  it("Level 2: enforces RBAC in sync commands, cross-tenant IDOR protection, and upload MIME signature checks", async () => {
    // Open shifts in both branches and fetch payment methods
    await app.inject({
      method: "POST",
      url: `/api/v1/branches/${branchAId}/shifts/open`,
      headers: authHeader(adminAToken),
      payload: { openingFloat: 100000 },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/branches/${branchBId}/shifts/open`,
      headers: authHeader(adminBToken),
      payload: { openingFloat: 50000 },
    });

    const bootA = (
      await app.inject({
        method: "GET",
        url: `/api/v1/branches/${branchAId}/bootstrap`,
        headers: authHeader(adminAToken),
      })
    ).json();
    cashMethodA = bootA.paymentMethods.find((m: { countsAsPhysicalCash: boolean }) => m.countsAsPhysicalCash).id;
    nequiMethodA = bootA.paymentMethods.find((m: { name: string }) => m.name === "Nequi").id;
    vaultMethodA = bootA.treasuryAccounts.find((m: { code: string }) => m.code === "VAULT").id;

    const bootB = (
      await app.inject({
        method: "GET",
        url: `/api/v1/branches/${branchBId}/bootstrap`,
        headers: authHeader(adminBToken),
      })
    ).json();
    cashMethodB = bootB.paymentMethods.find((m: { countsAsPhysicalCash: boolean }) => m.countsAsPhysicalCash).id;

    // Seed Bar A category, ally, inventory item, product, presentation, customers
    catAId = (
      await app.inject({
        method: "POST",
        url: `/api/v1/branches/${branchAId}/categories`,
        headers: authHeader(adminAToken),
        payload: { name: "Cervezas" },
      })
    ).json().id;

    allyAId = (
      await app.inject({
        method: "POST",
        url: `/api/v1/branches/${branchAId}/allies`,
        headers: authHeader(adminAToken),
        payload: { name: "Aliado A" },
      })
    ).json().id;

    const invRes = await app.inject({
      method: "POST",
      url: `/api/v1/branches/${branchAId}/inventory/items`,
      headers: authHeader(adminAToken),
      payload: {
        name: "Barril Sec IPA",
        baseUnit: "ml",
        initialStockBase: 30000,
        minStockBase: 5000,
        initialTotalCost: 300000,
        paymentStatus: "none",
        publishToMenu: {
          categoryId: catAId,
          productName: "Sec IPA",
          presentations: [
            {
              name: "Pinta 500ml",
              presentationGroup: "pinta",
              salePrice: 15000,
              displayUnit: "ml",
              displayQuantity: 500,
              pourLossPercent: 0,
              fixedLossBase: 0,
            },
          ],
        },
      },
    });
    expect(invRes.statusCode).toBe(201);
    invItemAId = invRes.json().id;
    prodAId = invRes.json().createdProductId;
    const bootA2 = (
      await app.inject({
        method: "GET",
        url: `/api/v1/branches/${branchAId}/bootstrap`,
        headers: authHeader(adminAToken),
      })
    ).json();
    presAId = bootA2.presentations.find((p: { menuProductId: string }) => p.menuProductId === prodAId).id;

    custWhiteAId = (
      await app.inject({
        method: "POST",
        url: `/api/v1/branches/${branchAId}/customers`,
        headers: authHeader(adminAToken),
        payload: { fullName: "Cliente Blanco", creditStatus: "whitelist_credit", creditLimit: 200000 },
      })
    ).json().id;

    custStdAId = (
      await app.inject({
        method: "POST",
        url: `/api/v1/branches/${branchAId}/customers`,
        headers: authHeader(adminAToken),
        payload: { fullName: "Cliente Estandar", creditStatus: "standard" },
      })
    ).json().id;

    // 1. Waiter spoofing adminOverride=true is REJECTED; Waiter calling ADJUST_ORDER_ITEM_PRICE is REJECTED
    const sess1 = generateUuidV7();
    const sub1 = generateUuidV7();
    const item1 = generateUuidV7();
    const waiterAttack = await app.inject({
      method: "POST",
      url: "/api/v1/sync/batch",
      headers: authHeader(waiterAToken),
      payload: {
        branchId: branchAId,
        deviceId: "waiter-dev",
        commands: [
          {
            idempotencyKey: generateUuidV7(Date.now() + 1),
            branchId: branchAId,
            deviceId: "waiter-dev",
            userId: waiterAUserId,
            commandType: "OPEN_TABLE_SESSION",
            clientHlc: new Date().toISOString(),
            payload: { tableSessionId: sess1, subAccountId: sub1, label: "Mesa W" },
          },
          {
            idempotencyKey: generateUuidV7(Date.now() + 2),
            branchId: branchAId,
            deviceId: "waiter-dev",
            userId: waiterAUserId,
            commandType: "ADD_ORDER_ITEM",
            clientHlc: new Date().toISOString(),
            payload: { orderItemId: item1, subAccountId: sub1, presentationId: presAId, quantity: 2 },
          },
          {
            idempotencyKey: generateUuidV7(Date.now() + 3),
            branchId: branchAId,
            deviceId: "waiter-dev",
            userId: waiterAUserId,
            commandType: "ADJUST_ORDER_ITEM_PRICE",
            clientHlc: new Date().toISOString(),
            payload: { orderItemId: item1, newLineTotal: 0, reason: "Free for buddy" },
          },
          {
            idempotencyKey: generateUuidV7(Date.now() + 4),
            branchId: branchAId,
            deviceId: "waiter-dev",
            userId: waiterAUserId,
            commandType: "CHARGE_SUB_ACCOUNT_CREDIT",
            clientHlc: new Date().toISOString(),
            payload: { subAccountId: sub1, customerId: custStdAId, amount: 30000, adminOverride: true },
          },
        ],
      },
    });
    expect(waiterAttack.statusCode).toBe(200);
    const wReceipts = waiterAttack.json().receipts;
    expect(wReceipts[0].status).toBe("applied");
    expect(wReceipts[1].status).toBe("applied");
    expect(wReceipts[2].status).toBe("rejected");
    expect(wReceipts[2].errorCode).toBe("INSUFFICIENT_ROLE_FOR_DISCOUNT");
    expect(wReceipts[3].status).toBe("rejected");
    expect(wReceipts[3].errorCode).toBe("NOT_AUTHORIZED_STANDARD");

    // 2. Cross-tenant PATCH /presentations/:id from Bar B cannot touch Bar A's recipes
    const crossPatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/branches/${branchBId}/presentations/${presAId}`,
      headers: authHeader(adminBToken),
      payload: { recipes: [] },
    });
    expect(crossPatch.statusCode).toBe(404);
    const recipesCount = Number(
      (await db.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM presentation_recipes WHERE presentation_id = $1`, [presAId])).rows[0]?.c,
    );
    expect(recipesCount).toBe(1);

    // 3. Cross-tenant VOID_ORDER_ITEM & CHARGE_SUB_ACCOUNT_CREDIT from Bar B are rejected
    const sessB = generateUuidV7();
    const subB = generateUuidV7();
    const crossSync = await app.inject({
      method: "POST",
      url: "/api/v1/sync/batch",
      headers: authHeader(adminBToken),
      payload: {
        branchId: branchBId,
        deviceId: "dev-b",
        commands: [
          {
            idempotencyKey: generateUuidV7(Date.now() + 10),
            branchId: branchBId,
            deviceId: "dev-b",
            userId: adminBUserId,
            commandType: "VOID_ORDER_ITEM",
            clientHlc: new Date().toISOString(),
            payload: { orderItemId: item1, reason: "Cross tenant attack" },
          },
          {
            idempotencyKey: generateUuidV7(Date.now() + 11),
            branchId: branchBId,
            deviceId: "dev-b",
            userId: adminBUserId,
            commandType: "OPEN_TABLE_SESSION",
            clientHlc: new Date().toISOString(),
            payload: { tableSessionId: sessB, subAccountId: subB, label: "B1" },
          },
          {
            idempotencyKey: generateUuidV7(Date.now() + 12),
            branchId: branchBId,
            deviceId: "dev-b",
            userId: adminBUserId,
            commandType: "CHARGE_SUB_ACCOUNT_CREDIT",
            clientHlc: new Date().toISOString(),
            payload: { subAccountId: subB, customerId: custWhiteAId, amount: 15000 },
          },
        ],
      },
    });
    expect(crossSync.statusCode).toBe(200);
    expect(crossSync.json().receipts[0].status).toBe("rejected");
    expect(crossSync.json().receipts[2].status).toBe("rejected");
    expect(crossSync.json().receipts[2].errorCode).toBe("CUSTOMER_NOT_FOUND");

    // 4. Cross-tenant FK injections rejected
    const crossProd = await app.inject({
      method: "POST",
      url: `/api/v1/branches/${branchBId}/products`,
      headers: authHeader(adminBToken),
      payload: { categoryId: catAId, name: "Injected", allyId: allyAId },
    });
    expect(crossProd.statusCode).toBe(400);

    const crossTransfer = await app.inject({
      method: "POST",
      url: `/api/v1/branches/${branchBId}/cash-transfers`,
      headers: authHeader(adminBToken),
      payload: { fromPaymentMethodId: cashMethodA, toPaymentMethodId: cashMethodB, amount: 5000 },
    });
    expect(crossTransfer.statusCode).toBe(400);

    // 5. Image upload RBAC + magic-bytes verification (real multipart/form-data)
    const boundary = "----LiquiStockTestBoundary";
    const buildMultipart = (filename: string, mime: string, content: Buffer) =>
      Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
        ),
        content,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);

    const spoofMultipart = buildMultipart("evil.png", "image/png", Buffer.from("<script>alert(1)</script>"));
    const waiterUpload = await app.inject({
      method: "POST",
      url: "/api/v1/uploads/image",
      headers: {
        ...authHeader(waiterAToken),
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload: spoofMultipart,
    });
    expect(waiterUpload.statusCode).toBe(403);

    const adminSpoofUpload = await app.inject({
      method: "POST",
      url: "/api/v1/uploads/image",
      headers: {
        ...authHeader(adminAToken),
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload: spoofMultipart,
    });
    expect(adminSpoofUpload.statusCode).toBe(400);
    expect(adminSpoofUpload.json().error).toBe("INVALID_IMAGE_CONTENT");

    // Real PNG magic bytes pass for Admin
    const validPngMultipart = buildMultipart(
      "ok.png",
      "image/png",
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
    );
    const adminGoodUpload = await app.inject({
      method: "POST",
      url: "/api/v1/uploads/image",
      headers: {
        ...authHeader(adminAToken),
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload: validPngMultipart,
    });
    expect(adminGoodUpload.statusCode).toBe(200);
    const uploadedUrl = adminGoodUpload.json().imageUrl as string | undefined;
    if (uploadedUrl?.startsWith("/uploads/")) {
      const uploadedFile = path.resolve(
        __dirname,
        "../../../../uploads",
        path.basename(uploadedUrl),
      );
      await fs.unlink(uploadedFile).catch(() => {});
    }
  });

  it("Level 3 & 4: enforces financial integrity, conflict table reopen, anti-clock-spoof, promo void re-eval, cash-flow parity, supplier sync, and clean 4xx errors", async () => {
    // 1. Pay sub-account, verify double-payment & negative payment & negative credit are rejected
    const sess2 = generateUuidV7();
    const sub2 = generateUuidV7();
    const item2 = generateUuidV7();
    const res1 = await app.inject({
      method: "POST",
      url: "/api/v1/sync/batch",
      headers: authHeader(adminAToken),
      payload: {
        branchId: branchAId,
        deviceId: "admin-dev",
        commands: [
          {
            idempotencyKey: generateUuidV7(Date.now() + 20),
            branchId: branchAId,
            deviceId: "admin-dev",
            userId: adminAUserId,
            commandType: "OPEN_TABLE_SESSION",
            clientHlc: new Date().toISOString(),
            payload: { tableSessionId: sess2, subAccountId: sub2, label: "Mesa Fin" },
          },
          {
            idempotencyKey: generateUuidV7(Date.now() + 21),
            branchId: branchAId,
            deviceId: "admin-dev",
            userId: adminAUserId,
            commandType: "ADD_ORDER_ITEM",
            clientHlc: new Date().toISOString(),
            payload: { orderItemId: item2, subAccountId: sub2, presentationId: presAId, quantity: 1 },
          },
          {
            idempotencyKey: generateUuidV7(Date.now() + 22),
            branchId: branchAId,
            deviceId: "admin-dev",
            userId: adminAUserId,
            commandType: "RECORD_PAYMENT",
            clientHlc: new Date().toISOString(),
            payload: { paymentId: generateUuidV7(), subAccountId: sub2, paymentMethodId: cashMethodA, paymentPurpose: "sale_payment", amount: -5000 },
          },
          {
            idempotencyKey: generateUuidV7(Date.now() + 23),
            branchId: branchAId,
            deviceId: "admin-dev",
            userId: adminAUserId,
            commandType: "RECORD_PAYMENT",
            clientHlc: new Date().toISOString(),
            payload: { paymentId: generateUuidV7(), subAccountId: sub2, paymentMethodId: cashMethodA, paymentPurpose: "sale_payment", amount: 25000 },
          },
          {
            idempotencyKey: generateUuidV7(Date.now() + 24),
            branchId: branchAId,
            deviceId: "admin-dev",
            userId: adminAUserId,
            commandType: "RECORD_PAYMENT",
            clientHlc: new Date().toISOString(),
            payload: { paymentId: generateUuidV7(), subAccountId: sub2, paymentMethodId: cashMethodA, paymentPurpose: "sale_payment", amount: 15000 },
          },
          {
            idempotencyKey: generateUuidV7(Date.now() + 25),
            branchId: branchAId,
            deviceId: "admin-dev",
            userId: adminAUserId,
            commandType: "RECORD_PAYMENT",
            clientHlc: new Date().toISOString(),
            payload: { paymentId: generateUuidV7(), subAccountId: sub2, paymentMethodId: cashMethodA, paymentPurpose: "sale_payment", amount: 15000 },
          },
          {
            idempotencyKey: generateUuidV7(Date.now() + 26),
            branchId: branchAId,
            deviceId: "admin-dev",
            userId: adminAUserId,
            commandType: "CHARGE_SUB_ACCOUNT_CREDIT",
            clientHlc: new Date().toISOString(),
            payload: { subAccountId: sub2, customerId: custWhiteAId, amount: -30000 },
          },
          {
            idempotencyKey: generateUuidV7(Date.now() + 27),
            branchId: branchAId,
            deviceId: "admin-dev",
            userId: adminAUserId,
            commandType: "ADD_ORDER_ITEM",
            clientHlc: new Date().toISOString(),
            payload: { orderItemId: generateUuidV7(), subAccountId: sub2, presentationId: presAId, quantity: "abc" },
          },
        ],
      },
    });
    expect(res1.statusCode).toBe(200);
    const r = res1.json().receipts;
    expect(r[2].status).toBe("rejected"); // negative payment
    expect(r[3].status).toBe("rejected"); // overpayment (25k > 15k)
    expect(r[3].errorCode).toBe("AMOUNT_EXCEEDS_BALANCE");
    expect(r[4].status).toBe("applied"); // exact 15k closes sub2 & sess2
    expect(r[5].status).toBe("rejected"); // double payment on closed sub2
    expect(r[5].errorCode).toBe("SUB_ACCOUNT_ALREADY_CLOSED");
    expect(r[6].status).toBe("rejected"); // negative credit
    expect(r[7].status).toBe("rejected"); // NaN quantity

    // 2. Offline conflict recovery reopens table_sessions so recovery sub-account is visible in POS
    const conflictRes = await app.inject({
      method: "POST",
      url: "/api/v1/sync/batch",
      headers: authHeader(adminAToken),
      payload: {
        branchId: branchAId,
        deviceId: "offline-tablet",
        commands: [
          {
            idempotencyKey: generateUuidV7(Date.now() + 30),
            branchId: branchAId,
            deviceId: "offline-tablet",
            userId: adminAUserId,
            commandType: "ADD_ORDER_ITEM",
            clientHlc: new Date().toISOString(),
            payload: { orderItemId: generateUuidV7(), subAccountId: sub2, presentationId: presAId, quantity: 1 },
          },
        ],
      },
    });
    expect(conflictRes.statusCode).toBe(200);
    expect(conflictRes.json().receipts[0].status).toBe("conflict_flagged");
    const reopenedSess = await db.query<{ status: string }>(`SELECT status FROM table_sessions WHERE id = $1`, [sess2]);
    expect(reopenedSess.rows[0]?.status).toBe("open");

    // 3. Anti-clock-spoofing + VOID_ORDER_ITEM 3x2 promo re-evaluation
    const expPromo = await app.inject({
      method: "POST",
      url: `/api/v1/branches/${branchAId}/promotions`,
      headers: authHeader(adminAToken),
      payload: {
        name: "Expired 2020 3x2",
        ruleType: "bxgy",
        scopeType: "category",
        targetId: catAId,
        validFrom: "2020-01-01",
        validUntil: "2020-01-31",
        config: { buyQty: 3, payQty: 2 },
      },
    });
    expect(expPromo.statusCode).toBe(201);

    const activePromo = await app.inject({
      method: "POST",
      url: `/api/v1/branches/${branchAId}/promotions`,
      headers: authHeader(adminAToken),
      payload: {
        name: "Active 3x2",
        ruleType: "bxgy",
        scopeType: "category",
        targetId: catAId,
        config: { buyQty: 3, payQty: 2 },
      },
    });
    expect(activePromo.statusCode).toBe(201);

    const sessPromo = generateUuidV7();
    const subPromo = generateUuidV7();
    const b1 = generateUuidV7();
    const b2 = generateUuidV7();
    const b3 = generateUuidV7();
    await app.inject({
      method: "POST",
      url: "/api/v1/sync/batch",
      headers: authHeader(adminAToken),
      payload: {
        branchId: branchAId,
        deviceId: "promo-dev",
        commands: [
          {
            idempotencyKey: generateUuidV7(Date.now() + 40),
            branchId: branchAId,
            deviceId: "promo-dev",
            userId: adminAUserId,
            commandType: "OPEN_TABLE_SESSION",
            clientHlc: "2020-01-15T18:00:00.000Z",
            payload: { tableSessionId: sessPromo, subAccountId: subPromo, label: "Mesa Promo" },
          },
          {
            idempotencyKey: generateUuidV7(Date.now() + 41),
            branchId: branchAId,
            deviceId: "promo-dev",
            userId: adminAUserId,
            commandType: "ADD_ORDER_ITEM",
            clientHlc: "2020-01-15T18:00:00.000Z",
            payload: { orderItemId: b1, subAccountId: subPromo, presentationId: presAId, quantity: 1 },
          },
          {
            idempotencyKey: generateUuidV7(Date.now() + 42),
            branchId: branchAId,
            deviceId: "promo-dev",
            userId: adminAUserId,
            commandType: "ADD_ORDER_ITEM",
            clientHlc: "2020-01-15T18:00:00.000Z",
            payload: { orderItemId: b2, subAccountId: subPromo, presentationId: presAId, quantity: 1 },
          },
          {
            idempotencyKey: generateUuidV7(Date.now() + 43),
            branchId: branchAId,
            deviceId: "promo-dev",
            userId: adminAUserId,
            commandType: "ADD_ORDER_ITEM",
            clientHlc: "2020-01-15T18:00:00.000Z",
            payload: { orderItemId: b3, subAccountId: subPromo, presentationId: presAId, quantity: 1 },
          },
        ],
      },
    });
    // Should apply the ACTIVE 3x2 promo (not the expired 2020 one)
    const appliedPromoRows = await db.query<{ promotion_rule_id: string | null }>(
      `SELECT promotion_rule_id FROM order_items WHERE sub_account_id = $1 AND promotion_rule_id IS NOT NULL`,
      [subPromo],
    );
    expect(appliedPromoRows.rows.every((row) => row.promotion_rule_id === activePromo.json().id)).toBe(true);

    // Void 3rd beer -> 3x2 discount MUST disappear from the remaining 2 beers!
    await app.inject({
      method: "POST",
      url: "/api/v1/sync/batch",
      headers: authHeader(adminAToken),
      payload: {
        branchId: branchAId,
        deviceId: "promo-dev",
        commands: [
          {
            idempotencyKey: generateUuidV7(Date.now() + 44),
            branchId: branchAId,
            deviceId: "promo-dev",
            userId: adminAUserId,
            commandType: "VOID_ORDER_ITEM",
            clientHlc: new Date().toISOString(),
            payload: { orderItemId: b3, reason: "Cancelado" },
          },
        ],
      },
    });
    const afterVoidSub = (
      await db.query<{ subtotal_amount: string; discount_amount: string; total_amount: string }>(
        `SELECT subtotal_amount::text, discount_amount::text, total_amount::text FROM sub_accounts WHERE id = $1`,
        [subPromo],
      )
    ).rows[0];
    expect(Number(afterVoidSub?.subtotal_amount)).toBe(30000);
    expect(Number(afterVoidSub?.discount_amount)).toBe(0);
    expect(Number(afterVoidSub?.total_amount)).toBe(30000);

    // 4. Cash transfer parity between /shifts/current and /cash-flow
    const trRes = await app.inject({
      method: "POST",
      url: `/api/v1/branches/${branchAId}/cash-transfers`,
      headers: authHeader(adminAToken),
      payload: { fromPaymentMethodId: cashMethodA, toPaymentMethodId: vaultMethodA, amount: 40000, notes: "A bodega" },
    });
    expect(trRes.statusCode).toBe(201);
    const shiftCurr = (
      await app.inject({
        method: "GET",
        url: `/api/v1/branches/${branchAId}/shifts/current`,
        headers: authHeader(adminAToken),
      })
    ).json();
    const cashFlow = (
      await app.inject({
        method: "GET",
        url: `/api/v1/branches/${branchAId}/cash-flow?period=daily`,
        headers: authHeader(adminAToken),
      })
    ).json();
    expect(cashFlow.balance.expectedPhysicalCash).toBe(shiftCurr.activeShift.report.expectedPhysicalCash);

    // 5. Deleting a cash_expense linked to supplier_payment atomically reverts supplier_payable
    const payableRes = await app.inject({
      method: "POST",
      url: `/api/v1/branches/${branchAId}/supplier-payables`,
      headers: authHeader(adminAToken),
      payload: { supplierName: "Prov Sec", description: "Fact 99", totalAmount: 60000 },
    });
    const payableId = payableRes.json().id as string;
    const paySupRes = await app.inject({
      method: "POST",
      url: `/api/v1/branches/${branchAId}/supplier-payables/${payableId}/payments`,
      headers: authHeader(adminAToken),
      payload: { paymentMethodId: nequiMethodA, amount: 60000 },
    });
    expect(paySupRes.statusCode).toBe(201);
    const linkedExpenseId = paySupRes.json().cashExpenseId as string;

    // Cannot delete supplier payable while paid_amount > 0
    const delPaidPayable = await app.inject({
      method: "DELETE",
      url: `/api/v1/branches/${branchAId}/supplier-payables/${payableId}`,
      headers: authHeader(adminAToken),
    });
    expect(delPaidPayable.statusCode).toBe(409);

    // Delete linked expense -> supplier_payable reverts to pending & paid_amount = 0
    const delExp = await app.inject({
      method: "DELETE",
      url: `/api/v1/branches/${branchAId}/cash-expenses/${linkedExpenseId}`,
      headers: authHeader(adminAToken),
    });
    expect(delExp.statusCode).toBe(200);
    const revertedPayable = (
      await db.query<{ status: string; paid_amount: string }>(
        `SELECT status, paid_amount::text FROM supplier_payables WHERE id = $1`,
        [payableId],
      )
    ).rows[0];
    expect(revertedPayable?.status).toBe("pending");
    expect(Number(revertedPayable?.paid_amount)).toBe(0);

    // 6. allowCloseShiftWithOpenTables=false blocks closing shift with open tables
    await app.inject({
      method: "PATCH",
      url: `/api/v1/branches/${branchAId}/settings`,
      headers: authHeader(adminAToken),
      payload: { allowCloseShiftWithOpenTables: false },
    });
    const blockedClose = await app.inject({
      method: "POST",
      url: `/api/v1/branches/${branchAId}/shifts/close`,
      headers: authHeader(adminAToken),
      payload: { declaredPhysicalCash: 50000 },
    });
    expect(blockedClose.statusCode).toBe(409);
    expect(blockedClose.json().error).toBe("OPEN_TABLES_EXIST");

    // 7. Closed shift immutability (cannot edit/delete expense of a closed shift)
    const expB = await app.inject({
      method: "POST",
      url: `/api/v1/branches/${branchBId}/cash-expenses`,
      headers: authHeader(adminBToken),
      payload: { paymentMethodId: cashMethodB, category: "insumos", description: "Hielo B", amount: 10000 },
    });
    expect(expB.statusCode).toBe(201);
    const expBId = expB.json().id as string;
    const closeB = await app.inject({
      method: "POST",
      url: `/api/v1/branches/${branchBId}/shifts/close`,
      headers: authHeader(adminBToken),
      payload: { declaredPhysicalCash: 40000 },
    });
    expect(closeB.statusCode).toBe(200);

    const patchClosedExp = await app.inject({
      method: "PATCH",
      url: `/api/v1/branches/${branchBId}/cash-expenses/${expBId}`,
      headers: authHeader(adminBToken),
      payload: { amount: 500 },
    });
    expect(patchClosedExp.statusCode).toBe(409);
    expect(patchClosedExp.json().error).toBe("SHIFT_ALREADY_CLOSED");

    const delClosedExp = await app.inject({
      method: "DELETE",
      url: `/api/v1/branches/${branchBId}/cash-expenses/${expBId}`,
      headers: authHeader(adminBToken),
    });
    expect(delClosedExp.statusCode).toBe(409);

    // 8. Concurrent POST /shifts/open on Bar B -> 201 + 409 (no 500)
    const [openB1, openB2] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/v1/branches/${branchBId}/shifts/open`,
        headers: authHeader(adminBToken),
        payload: { openingFloat: 40000 },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/branches/${branchBId}/shifts/open`,
        headers: authHeader(adminBToken),
        payload: { openingFloat: 40000 },
      }),
    ]);
    expect([openB1.statusCode, openB2.statusCode].sort()).toEqual([201, 409]);

    // 9. Inventory purchase validations & VAULT deletion guard & invalid UUID / overflow 4xx
    const negPurchase = await app.inject({
      method: "POST",
      url: `/api/v1/branches/${branchAId}/inventory/movements`,
      headers: authHeader(adminAToken),
      payload: { inventoryItemId: invItemAId, movementType: "purchase", quantityBase: -500, reason: "Neg" },
    });
    expect(negPurchase.statusCode).toBe(400);

    const paidNoMethod = await app.inject({
      method: "POST",
      url: `/api/v1/branches/${branchAId}/inventory/movements`,
      headers: authHeader(adminAToken),
      payload: {
        inventoryItemId: invItemAId,
        movementType: "purchase",
        quantityBase: 1000,
        totalCost: 10000,
        paymentStatus: "paid",
        reason: "Missing method",
      },
    });
    expect(paidNoMethod.statusCode).toBe(400);
    expect(paidNoMethod.json().error).toBe("PAYMENT_METHOD_REQUIRED");

    const delVault = await app.inject({
      method: "DELETE",
      url: `/api/v1/branches/${branchAId}/payment-methods/${vaultMethodA}`,
      headers: authHeader(adminAToken),
    });
    expect(delVault.statusCode).toBe(400);
    expect(delVault.json().error).toBe("CANNOT_DELETE_VAULT");

    const badUuidLedger = await app.inject({
      method: "GET",
      url: `/api/v1/branches/${branchAId}/inventory/ledger?itemId=not-a-uuid`,
      headers: authHeader(adminAToken),
    });
    expect(badUuidLedger.statusCode).toBe(400);

    const badPromoTime = await app.inject({
      method: "POST",
      url: `/api/v1/branches/${branchAId}/promotions`,
      headers: authHeader(adminAToken),
      payload: { name: "Bad Time", ruleType: "percentage_discount", scopeType: "order", startTime: "99:99", config: { percent: 10 } },
    });
    expect(badPromoTime.statusCode).toBe(400);

    const overflowExp = await app.inject({
      method: "POST",
      url: `/api/v1/branches/${branchAId}/cash-expenses`,
      headers: authHeader(adminAToken),
      payload: { paymentMethodId: cashMethodA, category: "otros", description: "Overflow", amount: 9e18 },
    });
    expect(overflowExp.statusCode).toBe(400);
  });
});
