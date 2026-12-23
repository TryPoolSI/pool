import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { account, authMail, family, submitSignIn } from "./helpers.mjs";
import { authenticatedRpc } from "./rpc.mjs";

const idFromUrl = (url) => new URL(url).pathname.split("/").at(-1);

async function rpc(page, name, args = {}) {
  const response = await authenticatedRpc(page, name, args);
  const body = await response.text();
  const result = body.length ? JSON.parse(body) : null;
  expect(response.ok(), `${name}: ${response.status()} ${result?.code ?? ""}`).toBe(
    true,
  );
  return result;
}

function pkceS256(verifier) {
  return createHash("sha256").update(verifier).digest("base64url");
}

function startCallbackServer() {
  let resolveCallback;
  let callbackPromise = new Promise((resolve) => {
    resolveCallback = resolve;
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<html><body>Callback received</body></html>");
    resolveCallback({
      code: url.searchParams.get("code"),
      state: url.searchParams.get("state"),
      error: url.searchParams.get("error"),
    });
  });
  return {
    server,
    reset() {
      callbackPromise = new Promise((resolve) => {
        resolveCallback = resolve;
      });
    },
    waitForCallback() {
      return callbackPromise;
    },
    async listen() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      return `http://127.0.0.1:${port}/callback`;
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

test("end-to-end OAuth discovery, sign-in, consent, callback redirect, token exchange, MCP schedule read, and disconnect", async ({
  browser,
}) => {
  const mcpOrigin = process.env.MCP_TEST_ORIGIN;
  expect(mcpOrigin, "MCP_TEST_ORIGIN must be set by auth-browser harness").toBeTruthy();

  const owner = await account(browser, "mcp-owner");
  const fresh = await browser.newContext();
  const callbackServer = startCallbackServer();
  const redirectUri = await callbackServer.listen();
  try {
    const familyId = idFromUrl(
      await family(owner.page, "Cedar Family", "Cedar Parent"),
    );
    const circleId = await rpc(owner.page, "create_circle", {
      p_family_id: familyId,
      p_name: "U12 Track Circle",
    });
    const secretChildName = "E2E Secret Child";
    const secretAddress = "742 E2E Secret Lane";
    const childId = await rpc(owner.page, "save_own_child", {
      p_id: crypto.randomUUID(),
      p_family_id: familyId,
      p_display_name: secretChildName,
      p_seat_requirement: "standard",
      p_revision: 0,
    });
    const start = new Date(Date.now() + 2 * 3600_000).toISOString();
    const end = new Date(Date.now() + 3 * 3600_000).toISOString();
    const rideId = await rpc(owner.page, "create_ride", {
      p_id: crypto.randomUUID(),
      p_family_id: familyId,
      p_circle_id: circleId,
      p_pickup_summary: "E2E Secret Corner",
      p_destination_summary: "E2E Secret Track",
      p_pickup: secretAddress,
      p_destination: "901 E2E Secret Park",
      p_direction: "outbound",
      p_timezone: "UTC",
      p_starts_at: start,
      p_ends_at: end,
      p_child_ids: [childId],
      p_invited_family_ids: [],
    });

    // 1. Fetch discovery metadata.
    const prm = await (
      await fetch(`${mcpOrigin}/.well-known/oauth-protected-resource`)
    ).json();
    const asMeta = await (
      await fetch(`${mcpOrigin}/.well-known/oauth-authorization-server`)
    ).json();
    expect(prm.resource).toBe(`${mcpOrigin}/mcp`);

    // 2. Register client via DCR.
    const dcrRes = await fetch(asMeta.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Parent Demo Assistant",
        redirect_uris: [redirectUri],
      }),
    });
    expect(dcrRes.status).toBe(201);
    const client = await dcrRes.json();

    // 3. Real /authorize -> signed-out Pool sign-in -> consent -> automatic callback redirect.
    const verifier = "browser-test-pkce-verifier-0123456789-abcdef";
    const challenge = pkceS256(verifier);
    const state = "state-browser-e2e-1";
    const authorizeUrl = new URL(asMeta.authorization_endpoint);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", client.client_id);
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set("code_challenge", challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("scope", "schedule:read");
    authorizeUrl.searchParams.set("resource", prm.resource);
    authorizeUrl.searchParams.set("state", state);

    const page = await fresh.newPage();
    await page.goto(authorizeUrl.toString());
    await expect(page).toHaveURL(/\/sign-in\?next=/);
    const signInUrl = new URL(page.url());
    expect(signInUrl.searchParams.get("next")).toMatch(
      /^\/app\/account\/connected-agents\/authorize\?req=[a-f0-9]{64}$/,
    );
    await submitSignIn(page, owner.email);
    await expect(page).toHaveURL(
      /\/app\/account\/connected-agents\/authorize\?req=[a-f0-9]{64}$/,
    );
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: `Connect ${new URL(redirectUri).origin}`,
      }),
    ).toBeVisible();
    await expect(page.getByText(/Registered callback origin:/)).toBeVisible();
    await expect(
      page.getByText(/Pool has not verified this client’s identity or domain ownership/),
    ).toBeVisible();
    await expect(page.getByText(/Verified callback/)).toHaveCount(0);
    await expect(page.getByText(/Unverified self-reported name:/)).toBeVisible();
    await expect(page.getByText(`Client ID: ${client.client_id}`)).toBeVisible();

    const axeConsent = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    expect(axeConsent.violations.map(({ id }) => id)).toEqual([]);

    await page.getByRole("checkbox", { name: "U12 Track Circle" }).click();
    await page
      .getByRole("checkbox", {
        name: "I confirm I am an adult member of this family approving this read-only connection.",
      })
      .click();
    const callbackPromise = callbackServer.waitForCallback();
    await page.getByRole("button", { name: "Approve connection" }).click();
    const callback = await callbackPromise;
    expect(callback.state).toBe(state);
    expect(callback.code).toMatch(/^[a-f0-9]{64}$/);
    await expect(page).toHaveURL(new RegExp(`^${redirectUri.replaceAll(".", "\\.")}`));

    // 4. Token exchange with PKCE S256 verifier + canonical resource.
    const tokenRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: callback.code,
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        resource: prm.resource,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const tokens = await tokenRes.json();
    expect(tokens.refresh_token).toBeUndefined();

    // 5. Call /mcp: initialize, tools/list, tools/call get_upcoming_schedule.
    const mcpPost = (body, accessToken = tokens.access_token) =>
      fetch(prm.resource, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(body),
      });

    expect(
      (await mcpPost({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).status,
    ).toBe(200);
    const toolsJson = await (await mcpPost({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
    expect(toolsJson.result.tools.map((t) => t.name)).toEqual(["get_upcoming_schedule"]);

    const schedJson = await (
      await mcpPost({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_upcoming_schedule", arguments: { days: 7 } },
      })
    ).json();
    const content = schedJson.result.structuredContent;
    expect(content.rides).toHaveLength(1);
    expect(Object.keys(content.rides[0]).sort()).toEqual([
      "circle_label",
      "direction",
      "ends_at",
      "role",
      "starts_at",
      "status",
      "timezone",
    ]);
    expect(content.attention.pool_url).toBe("http://localhost:3100/app/attention");
    const serialized = JSON.stringify(content);
    for (const secret of [secretChildName, secretAddress, rideId, "U12 Track Circle"]) {
      expect(serialized).not.toContain(secret);
    }

    // 6. Visit Account -> Connected agents, verify status & audit log, disconnect in UI.
    await page.goto("http://localhost:3100/app/account");
    await page.getByRole("link", { name: "Connected agents" }).click();
    await expect(
      page.getByRole("heading", { level: 1, name: "Connected agents" }),
    ).toBeVisible();
    await expect(
      page.getByText(`Registered callback origin: ${new URL(redirectUri).origin}`),
    ).toBeVisible();
    await expect(
      page.getByText(
        `Unverified self-reported name: Parent Demo Assistant · Pool has not verified this client’s identity or domain ownership · Client ID: ${client.client_id}`,
      ),
    ).toBeVisible();
    await expect(page.getByText("Active")).toBeVisible();
    await expect(page.getByText("Circle 1 — U12 Track Circle")).toBeVisible();
    await expect(page.getByText("Approved connection for 1 circle")).toBeVisible();

    const axeManage = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    expect(axeManage.violations.map(({ id }) => id)).toEqual([]);

    await page.getByRole("button", { name: "Disconnect" }).click();
    await expect(page.getByText("Disconnected", { exact: true })).toBeVisible();

    // Disconnected token must fail immediately on /mcp.
    expect((await mcpPost({ jsonrpc: "2.0", id: 4, method: "ping" })).status).toBe(401);

    // 7. Second connection disconnected via POST /revoke round trip.
    callbackServer.reset();
    const verifier2 = "browser-test-pkce-verifier-second-round-trip-1234";
    const authUrl2 = new URL(asMeta.authorization_endpoint);
    authUrl2.searchParams.set("response_type", "code");
    authUrl2.searchParams.set("client_id", client.client_id);
    authUrl2.searchParams.set("redirect_uri", redirectUri);
    authUrl2.searchParams.set("code_challenge", pkceS256(verifier2));
    authUrl2.searchParams.set("code_challenge_method", "S256");
    authUrl2.searchParams.set("scope", "schedule:read");
    authUrl2.searchParams.set("resource", prm.resource);
    authUrl2.searchParams.set("state", "state-browser-e2e-2");

    await page.goto(authUrl2.toString());
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: `Connect ${new URL(redirectUri).origin}`,
      }),
    ).toBeVisible();
    await page.getByRole("checkbox", { name: "U12 Track Circle" }).click();
    await page
      .getByRole("checkbox", {
        name: "I confirm I am an adult member of this family approving this read-only connection.",
      })
      .click();
    const cb2Promise = callbackServer.waitForCallback();
    await page.getByRole("button", { name: "Approve connection" }).click();
    const cb2 = await cb2Promise;
    const tokenRes2 = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: cb2.code,
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code_verifier: verifier2,
        resource: prm.resource,
      }),
    });
    const tokens2 = await tokenRes2.json();
    expect((await mcpPost({ jsonrpc: "2.0", id: 5, method: "ping" }, tokens2.access_token)).status).toBe(200);
    const revokeRes = await fetch(asMeta.revocation_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokens2.access_token }),
    });
    expect(revokeRes.status).toBe(200);
    expect((await mcpPost({ jsonrpc: "2.0", id: 6, method: "ping" }, tokens2.access_token)).status).toBe(401);
  } finally {
    await callbackServer.close();
    await Promise.all([owner.context.close(), fresh.close()]);
  }
});

test("sign-in and consent routes send anti-clickjacking headers and refuse iframe embedding", async ({
  browser,
}) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    for (const path of [
      "/sign-in",
      "/app/account/connected-agents/authorize",
    ]) {
      const response = await context.request.get(`http://localhost:3100${path}`);
      expect(response.status()).toBe(200);
      expect(response.headers()["x-frame-options"]).toBe("DENY");
      expect(response.headers()["content-security-policy"]).toBe(
        "frame-ancestors 'none'",
      );

      await page.setContent(
        `<!doctype html><html><body><iframe id="victim" src="http://localhost:3100${path}"></iframe></body></html>`,
      );
      await page.waitForTimeout(800);
      const frame = page.frame({ url: new RegExp(path.replaceAll("/", "\\/")) });
      if (frame) {
        const text = await frame.locator("body").innerText().catch(() => "");
        expect(text).not.toContain("Sign in to Pool");
        expect(text).not.toContain("Approve connection");
      }
    }
  } finally {
    await context.close();
  }
});

test("password recovery keeps agent-revocation warning visible on sign-in after successful global sign-out", async ({
  browser,
}) => {
  const person = await account(browser, "recovery-warning");
  try {
    await person.page.goto("/forgot-password");
    await person.page.getByLabel("Email address").fill(person.email);
    await person.page.getByRole("button", { name: "Send reset link" }).click();
    await expect(person.page.getByRole("status")).toContainText(
      "If an account matches",
    );
    const { link } = await authMail(person.email, "recovery");
    await person.page.goto(link);
    await person.page
      .getByRole("button", { name: "Choose a new password" })
      .click();
    await expect(person.page).toHaveURL(/\/reset-password$/);

    let revokeAttempts = 0;
    await person.page.route("**/rest/v1/rpc/mcp_revoke_all_connections", async (route) => {
      revokeAttempts += 1;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ message: "simulated_outage" }),
      });
    });

    await person.page
      .getByLabel("New password", { exact: true })
      .fill("Rotated-pool-password-2026!");
    await person.page
      .getByLabel("Confirm new password")
      .fill("Rotated-pool-password-2026!");
    await person.page
      .getByRole("button", { name: "Save new password" })
      .click();

    await expect(person.page).toHaveURL(
      /\/sign-in\?message=password-updated-agents-unconfirmed$/,
    );
    await expect(person.page.getByRole("alert")).toContainText(
      "couldn’t confirm that connected agents were disconnected",
    );
    expect(revokeAttempts).toBe(2);
    expect(
      await person.page.evaluate(() =>
        JSON.parse(localStorage.getItem("pool-auth-v2")),
      ),
    ).toBeNull();
  } finally {
    await person.context.close();
  }
});

test("password recovery shows sign-out failure warning when logout returns HTTP 500", async ({
  browser,
}) => {
  const person = await account(browser, "recovery-signout-500");
  try {
    await person.page.goto("/forgot-password");
    await person.page.getByLabel("Email address").fill(person.email);
    await person.page.getByRole("button", { name: "Send reset link" }).click();
    await expect(person.page.getByRole("status")).toContainText(
      "If an account matches",
    );
    const { link } = await authMail(person.email, "recovery");
    await person.page.goto(link);
    await person.page
      .getByRole("button", { name: "Choose a new password" })
      .click();
    await expect(person.page).toHaveURL(/\/reset-password$/);

    let logoutCalls = 0;
    await person.page.route("**/auth/v1/logout**", async (route) => {
      logoutCalls += 1;
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ message: "simulated_logout_500" }),
      });
    });

    await person.page
      .getByLabel("New password", { exact: true })
      .fill("Rotated-pool-password-500!");
    await person.page
      .getByLabel("Confirm new password")
      .fill("Rotated-pool-password-500!");
    await person.page
      .getByRole("button", { name: "Save new password" })
      .click();

    await expect(person.page).toHaveURL(
      /\/sign-in\?message=password-updated-signout-unconfirmed$/,
    );
    await expect(person.page.getByRole("alert")).toContainText(
      "couldn’t confirm that other sessions or connected agents were signed out",
    );
    await expect(
      person.page.getByText("Password saved. Sign in with your new password."),
    ).toHaveCount(0);
    expect(logoutCalls).toBeGreaterThanOrEqual(1);
    expect(
      await person.page.evaluate(() =>
        JSON.parse(localStorage.getItem("pool-auth-v2")),
      ),
    ).toBeNull();
  } finally {
    await person.context.close();
  }
});
