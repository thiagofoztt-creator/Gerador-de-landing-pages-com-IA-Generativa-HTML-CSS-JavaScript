import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const wrangler = fileURLToPath(new URL("../../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const stateDirectory = process.env.PLAYWRIGHT_D1_DIR;
const password = "E2E-Local-Only-Password-2026!";

function runWrangler(args) {
  const result = spawnSync(
    process.execPath,
    [wrangler, ...args],
    { encoding: "utf8", env: process.env }
  );
  if (result.error || result.status !== 0) {
    throw new Error(`Wrangler D1 local falhou: ${result.error?.message || result.stderr}`);
  }
  return result.stdout;
}

function executeLocalSql(sql, json = false) {
  return runWrangler([
    "d1", "execute", "DB",
    "--config", "wrangler.e2e.jsonc",
    "--local",
    "--persist-to", stateDirectory,
    "--command", sql,
    ...(json ? ["--json"] : [])
  ]);
}

async function waitForTurnstile(page) {
  await page.waitForFunction(
    () => typeof window.turnstile?.getResponse === "function" &&
      Boolean(window.turnstile.getResponse()),
    { timeout: 45_000 }
  );
}

async function register(page, email, name) {
  await page.goto("/cadastro.html");
  await page.locator("#account-name").fill(name);
  await page.locator("#account-email").fill(email);
  await page.locator("#account-password").fill(password);
  await waitForTurnstile(page);
  const responsePromise = page.waitForResponse(response =>
    response.url().endsWith("/api/auth/register") && response.request().method() === "POST"
  );
  await page.locator("#account-submit").click();
  const response = await responsePromise;
  expect(response.status()).toBe(201);
  await expect(page.locator("#status")).toContainText("Conta conectada");
  return page.evaluate(async () => (await fetch("/api/auth/me")).json());
}

test("fluxos cliente/admin reais em Worker e D1 local nas cinco resoluções", async ({ browser }, testInfo) => {
  const browserErrors = [];
  const browserConsoleErrors = [];
  const adminEmail = `e2e-admin-${randomUUID()}@example.test`;
  const clientEmail = `e2e-client-${randomUUID()}@example.test`;
  const adminContext = await browser.newContext();
  const adminPage = await adminContext.newPage();
  adminPage.on("pageerror", error => browserErrors.push(error.message));
  adminPage.on("console", message => {
    if (message.type() === "error") browserConsoleErrors.push(message.text());
  });

  const clientContext = await browser.newContext();
  const clientPage = await clientContext.newPage();
  clientPage.on("pageerror", error => browserErrors.push(error.message));
  clientPage.on("console", message => {
    if (message.type() === "error") browserConsoleErrors.push(message.text());
  });

  try {
    const catalogResponse = await adminContext.request.get(`${testInfo.project.use.baseURL}/api/plans`);
    const catalog = await catalogResponse.json();
    expect(catalogResponse.status()).toBe(200);
    expect(catalog.checkoutDisponivel).toBe(false);
    expect(catalog.planos.map(plan => [plan.id, plan.priceCents, plan.credits])).toEqual([
      ["inicial", 3000, 10],
      ["profissional", 6000, 40],
      ["agencia", 16000, 100]
    ]);

    const adminIdentity = await register(adminPage, adminEmail, "Administrador E2E");
    const adminId = adminIdentity.usuario.id;
    expect(adminIdentity.autenticado).toBe(true);
    expect(adminId).toMatch(/^[0-9a-f-]{36}$/i);

    await adminPage.goto("/admin/");
    await expect(adminPage.locator("#admin-denied")).toBeVisible();
    executeLocalSql(`
      INSERT INTO admin_roles (user_id, role)
      SELECT '${adminId}', 'admin'
      FROM users
      WHERE id = '${adminId}' AND account_status = 'active'
    `);

    const clientIdentity = await register(clientPage, clientEmail, "Cliente E2E");
    const clientId = clientIdentity.usuario.id;
    expect(clientIdentity.autenticado).toBe(true);
    await clientPage.goto("/conta.html");
    await expect(clientPage.locator("#account-dashboard")).toBeVisible();
    await expect(clientPage.locator("#credit-balance")).toHaveText("0");
    await expect(clientPage.locator("#empty-orders")).toBeVisible();
    await expect(clientPage.locator("#empty-movements")).toBeVisible();
    await clientPage.goto("/admin/");
    await expect(clientPage.locator("#admin-denied")).toBeVisible();
    await expect(clientPage.locator("#admin-app")).toBeHidden();

    await adminPage.goto("/admin/");
    await expect(adminPage.locator("#admin-identity")).toContainText("perfil admin");
    await expect(adminPage.locator("#dashboard-cards")).toContainText("Total de usuários");

    await adminPage.locator('[data-view="users"]').click();
    const clientRow = adminPage.locator("#users-rows tr").filter({ hasText: clientEmail });
    await expect(clientRow).toBeVisible();
    await clientRow.locator("[data-user-detail]").click();
    await expect(adminPage.locator("#user-detail-body")).toContainText(clientId);

    await adminPage.locator('[data-view="roles"]').click();
    await adminPage.locator("#role-user-id").fill(clientId);
    await adminPage.locator("#role-value").selectOption("analyst");
    await adminPage.locator("#role-form button[type=submit]").click();
    await expect(adminPage.locator("#admin-status")).toContainText("Papel administrativo atualizado");
    await expect(adminPage.locator("#roles-rows")).toContainText(clientEmail);

    await clientPage.goto("/admin/");
    await expect(clientPage.locator("#admin-app")).toBeVisible();
    await expect(clientPage.locator("#admin-identity")).toContainText("perfil analyst");
    await expect(clientPage.locator('[data-view="users"]')).toBeVisible();
    await expect(clientPage.locator('[data-view="roles"]')).toBeHidden();
    await clientPage.locator('[data-view="users"]').click();
    const analystUsers = clientPage.locator("#users-rows tr");
    await expect(analystUsers.filter({ hasText: clientEmail })).toBeVisible();
    await expect(analystUsers.locator("[data-user-status]")).toHaveCount(0);
    await expect(analystUsers.locator("[data-role-user]")).toHaveCount(0);

    await adminPage.locator('[data-view="plans"]').click();
    await expect(adminPage.locator("#plans-list")).toContainText("Inicial");
    await expect(adminPage.locator('[data-plan="inicial"] input[name="priceCents"]')).toHaveValue("3000");
    await expect(adminPage.locator('[data-plan="profissional"] input[name="priceCents"]')).toHaveValue("6000");
    await expect(adminPage.locator('[data-plan="agencia"] input[name="priceCents"]')).toHaveValue("16000");

    await adminPage.locator('[data-view="orders"]').click();
    await expect(adminPage.locator("#orders-rows tr")).toHaveCount(0);
    await adminPage.locator("#orders-mode").click();
    await expect(adminPage.locator("#orders-mode")).toHaveText("Ver pedidos");
    await expect(adminPage.locator("#orders-rows tr")).toHaveCount(0);

    await adminPage.locator('[data-view="credits"]').click();
    await adminPage.locator("#credits-query").fill(clientEmail);
    await adminPage.locator("#credits-search button[type=submit]").click();
    await expect(adminPage.locator("#credits-rows")).toContainText(clientEmail);
    await adminPage.locator("#adjust-user-id").fill(clientId);
    await adminPage.locator("#adjust-delta").fill("1");
    await adminPage.locator("#adjust-reason").fill("Ajuste sintético E2E autorizado");
    await adminPage.locator("#credit-adjust-form button[type=submit]").click();
    await expect(adminPage.locator("#admin-status")).toContainText("Ajuste");
    await expect(adminPage.locator("#credits-rows tr").filter({ hasText: clientEmail }))
      .toContainText("1");

    await clientPage.goto("/conta.html");
    await expect(clientPage.locator("#credit-balance")).toHaveText("1");
    await expect(clientPage.locator("#credit-movements")).toContainText("Crédito concedido");

    await adminPage.locator('[data-view="reviews"]').click();
    await expect(adminPage.locator("#reviews-rows tr")).toHaveCount(0);
    await adminPage.locator('[data-view="webhooks"]').click();
    await expect(adminPage.locator("#webhook-failure-count")).toContainText("Falhas registradas");
    await adminPage.locator('[data-view="usage"]').click();
    await expect(adminPage.locator("#usage-cost-note")).toContainText("não representa");
    await adminPage.locator('[data-view="audit"]').click();
    await expect(adminPage.locator("#audit-rows")).toContainText("credits.adjust");

    await adminPage.locator('[data-view="users"]').click();
    const downloadPromise = adminPage.waitForEvent("download");
    await adminPage.locator('[data-export="users"]').click();
    const download = await downloadPromise;
    const csvPath = testInfo.outputPath("users.csv");
    await download.saveAs(csvPath);
    expect(await readFile(csvPath, "utf8")).toContain(clientEmail);
    await testInfo.attach("users-export-csv", { path: csvPath, contentType: "text/csv" });

    await adminPage.locator('[data-view="users"]').click();
    const rowForBlocking = adminPage.locator("#users-rows tr").filter({ hasText: clientEmail });
    adminPage.once("dialog", dialog => dialog.accept("Bloqueio sintético para teste E2E"));
    await rowForBlocking.locator("[data-user-status]").click();
    await expect(adminPage.locator("#users-rows tr").filter({ hasText: clientEmail }))
      .toContainText("blocked");
    const blockedSession = await clientPage.evaluate(async () => {
      const response = await fetch("/api/auth/me");
      return response.status;
    });
    expect(blockedSession).toBe(401);

    adminPage.once("dialog", dialog => dialog.accept("Desbloqueio sintético para teste E2E"));
    await adminPage.locator("#users-rows tr").filter({ hasText: clientEmail })
      .locator("[data-user-status]").click();
    await expect(adminPage.locator("#users-rows tr").filter({ hasText: clientEmail }))
      .toContainText("active");

    await clientPage.goto("/conta.html");
    await expect(clientPage.locator("#account-login")).toBeVisible();
    await clientPage.locator("#account-email").fill(clientEmail);
    await clientPage.locator("#account-password").fill(password);
    await waitForTurnstile(clientPage);
    const loginResponsePromise = clientPage.waitForResponse(response =>
      response.url().endsWith("/api/auth/login") && response.request().method() === "POST"
    );
    await clientPage.locator("#account-submit").click();
    expect((await loginResponsePromise).status()).toBe(200);
    await expect(clientPage.locator("#account-dashboard")).toBeVisible();
    await clientPage.locator("#account-logout").click();
    await expect(clientPage.locator("#account-login")).toBeVisible();

    for (const viewport of [
      { width: 1920, height: 1080 },
      { width: 1366, height: 768 },
      { width: 768, height: 1024 },
      { width: 390, height: 844 },
      { width: 360, height: 800 }
    ]) {
      await adminPage.setViewportSize(viewport);
      await adminPage.goto("/admin/");
      await expect(adminPage.locator("#admin-app")).toBeVisible();
      const dimensions = await adminPage.evaluate(() => ({
        clientWidth: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth
      }));
      expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.clientWidth + 1);
      const screenshot = await adminPage.screenshot({
        path: testInfo.outputPath(`admin-${viewport.width}x${viewport.height}.png`)
      });
      await testInfo.attach(`admin-${viewport.width}x${viewport.height}`, {
        body: screenshot,
        contentType: "image/png"
      });
    }

    await adminPage.setViewportSize({ width: 1920, height: 1080 });
    await adminPage.locator("#admin-logout").click();
    await expect(adminPage).toHaveURL(/\/conta(?:\.html)?$/);
    const adminSessionAfterLogout = await adminPage.evaluate(async () =>
      (await fetch("/api/admin/me")).status
    );
    expect(adminSessionAfterLogout).toBe(401);

    const integrity = executeLocalSql(`
      SELECT CASE WHEN
        (SELECT COUNT(*) FROM admin_roles r LEFT JOIN users u ON u.id = r.user_id WHERE u.id IS NULL) = 0
        AND (SELECT COUNT(*) FROM admin_credits c LEFT JOIN users u ON u.id = c.user_id WHERE u.id IS NULL) = 0
        AND (SELECT COUNT(*) FROM admin_credit_events e LEFT JOIN admin_credits c ON c.id = e.credit_id WHERE c.id IS NULL) = 0
        AND (SELECT COUNT(*) FROM admin_audit_log a LEFT JOIN users u ON u.id = a.actor_user_id WHERE u.id IS NULL) = 0
      THEN 1 ELSE 0 END AS integrity
    `, true);
    expect(JSON.stringify(JSON.parse(integrity))).toContain('"integrity":1');
    expect(browserErrors).toEqual([]);
    await testInfo.attach("browser-console-errors", {
      body: JSON.stringify(browserConsoleErrors, null, 2),
      contentType: "application/json"
    });
  } catch (error) {
    await testInfo.attach("browser-errors", {
      body: JSON.stringify(browserErrors, null, 2),
      contentType: "application/json"
    });
    throw error;
  } finally {
    await adminContext.close();
    await clientContext.close();
  }
});
