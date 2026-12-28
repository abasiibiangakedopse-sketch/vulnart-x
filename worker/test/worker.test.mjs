import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.mjs";

test("health endpoint is public and returns no account data", async () => {
  const response = await worker.fetch(new Request("https://dashboard.example/health"), {});

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("private API requires an owner session", async () => {
  const response = await worker.fetch(new Request("https://dashboard.example/api/summary"), {});

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "Sign in to view the owner dashboard." });
});

test("dashboard assets redirect to sign-in without a session", async () => {
  const response = await worker.fetch(new Request("https://dashboard.example/"), {});

  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "https://dashboard.example/auth/login");
});

test("sign-in reports missing OAuth configuration", async () => {
  const response = await worker.fetch(new Request("https://dashboard.example/auth/login"), {});

  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "GitHub sign-in is not configured." });
});

test("GitHub OAuth grants a session only for the configured verified email", async () => {
  const originalFetch = globalThis.fetch;
  const email = "abasiibiangakedopse@gmail.com";
  let oauthState = null;
  let session = null;
  const env = {
    GITHUB_CLIENT_ID: "test-client-id",
    GITHUB_CLIENT_SECRET: "test-client-secret",
    OWNER_GITHUB_EMAIL: email,
    SESSION_TTL_SECONDS: "43200",
    DB: {
      prepare(sql) {
        return {
          bind(...values) {
            return {
              first: async () => {
                if (sql.includes("FROM oauth_states")) return oauthState;
                if (sql.includes("FROM sessions")) {
                  return session?.token_hash === values[0] ? session : null;
                }
                return null;
              },
              run: async () => {
                if (sql.startsWith("INSERT INTO oauth_states")) {
                  oauthState = { state: values[0], verifier: values[1], expires_at: values[2] };
                } else if (sql.startsWith("DELETE FROM oauth_states")) {
                  oauthState = null;
                } else if (sql.startsWith("INSERT INTO sessions")) {
                  session = { token_hash: values[0], github_email: values[1], expires_at: values[2] };
                }
                return { success: true };
              }
            };
          }
        };
      }
    }
  };
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.hostname === "github.com") return Response.json({ access_token: "temporary-test-token" });
    if (url.pathname === "/user/emails") {
      return Response.json([{ email: email.toUpperCase(), verified: true, primary: true }]);
    }
    throw new Error(`Unexpected request to ${url.href}`);
  };

  try {
    const login = await worker.fetch(new Request("https://dashboard.example/auth/login"), env);
    const authorization = new URL(login.headers.get("location"));
    assert.equal(authorization.searchParams.get("scope"), "user:email");
    assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");

    const state = authorization.searchParams.get("state");
    const stateCookie = login.headers.get("set-cookie").split(";", 1)[0];
    const callback = new Request(
      `https://dashboard.example/auth/callback?state=${encodeURIComponent(state)}&code=test-code`,
      { headers: { Cookie: stateCookie } }
    );
    const signedIn = await worker.fetch(callback, env);
    assert.equal(signedIn.status, 302);
    assert.equal(signedIn.headers.get("location"), "https://dashboard.example/");
    assert.equal(signedIn.headers.getSetCookie().length, 2);

    const sessionCookie = signedIn.headers.getSetCookie()
      .find((value) => value.startsWith("__Host-vx_session="))
      .split(";", 1)[0];
    const protectedResponse = await worker.fetch(new Request("https://dashboard.example/api/summary", {
      headers: { Cookie: sessionCookie }
    }), env);
    assert.equal(protectedResponse.status, 503);
    assert.deepEqual(await protectedResponse.json(), { error: "Stripe is not configured." });
    assert.equal(session.github_email, email);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GitHub OAuth rejects accounts without the configured verified email", async () => {
  const originalFetch = globalThis.fetch;
  const state = "stored-oauth-state";
  let sessionCreated = false;
  const now = Math.floor(Date.now() / 1000);
  const env = {
    GITHUB_CLIENT_ID: "test-client-id",
    GITHUB_CLIENT_SECRET: "test-client-secret",
    OWNER_GITHUB_EMAIL: "abasiibiangakedopse@gmail.com",
    DB: {
      prepare(sql) {
        return {
          bind(...values) {
            return {
              first: async () => sql.includes("FROM oauth_states")
                ? { verifier: "stored-verifier", expires_at: now + 600 }
                : null,
              run: async () => {
                if (sql.startsWith("INSERT INTO sessions")) sessionCreated = true;
                return { success: true };
              }
            };
          }
        };
      }
    }
  };
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.hostname === "github.com") return Response.json({ access_token: "temporary-test-token" });
    if (url.pathname === "/user/emails") {
      return Response.json([{ email: "someone-else@example.com", verified: true, primary: true }]);
    }
    throw new Error(`Unexpected request to ${url.href}`);
  };

  try {
    const callback = new Request(
      `https://dashboard.example/auth/callback?state=${state}&code=test-code`,
      { headers: { Cookie: `__Host-vx_oauth_state=${state}` } }
    );
    const response = await worker.fetch(callback, env);

    assert.equal(response.status, 403);
    assert.equal(sessionCreated, false);
    assert.equal(response.headers.getSetCookie()[0].startsWith("__Host-vx_oauth_state="), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("authenticated summary uses Stripe net balance transactions and client charges", async () => {
  const originalFetch = globalThis.fetch;
  const stripeRequests = [];
  const now = Math.floor(Date.now() / 1000);
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    stripeRequests.push(url);
    if (url.pathname.endsWith("/balance_transactions")) {
      const type = url.searchParams.get("type");
      const rows = type === "charge"
        ? [{ id: "txn_charge", created: now - 1000, currency: "usd", net: 9700 }]
        : type === "refund"
          ? [{ id: "txn_refund", created: now - 500, currency: "usd", net: -500 }]
          : [];
      return Response.json({ data: rows, has_more: false });
    }
    if (url.pathname.endsWith("/charges")) {
      return Response.json({
        data: [{
          id: "ch_sample",
          paid: true,
          status: "succeeded",
          customer: { id: "cus_sample", name: "Sample Client" },
          currency: "usd",
          amount: 10000,
          amount_refunded: 500
        }],
        has_more: false
      });
    }
    throw new Error(`Unexpected request to ${url.pathname}`);
  };

  try {
    const env = {
      STRIPE_SECRET_KEY: "test-secret-not-a-real-key",
      OWNER_GITHUB_EMAIL: "abasiibiangakedopse@gmail.com",
      DB: {
        prepare() {
          return {
            bind() {
              return {
                first: async () => ({
                  github_email: "abasiibiangakedopse@gmail.com",
                  expires_at: now + 3600
                }),
                run: async () => ({ success: true })
              };
            }
          };
        }
      }
    };
    const request = new Request("https://dashboard.example/api/summary?days=30", {
      headers: { Cookie: "__Host-vx_session=demo-session" }
    });
    const result = await worker.fetch(request, env);
    const payload = await result.json();

    assert.equal(result.status, 200);
    assert.equal(payload.currencies[0].net, 9200);
    assert.equal(payload.currencies[0].exponent, 2);
    assert.equal(payload.currencies[0].candles.at(-1).close, 9200);
    assert.deepEqual(payload.currencies[0].clients, [{ label: "Sample Client", amount: 9500 }]);
    assert.ok(stripeRequests.every((url) => url.searchParams.has("created[gte]")));
    assert.ok(stripeRequests.every((url) => url.searchParams.get("limit") === "100"));
    assert.ok(stripeRequests.some((url) => url.pathname.endsWith("/charges")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
