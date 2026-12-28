const SESSION_COOKIE = "__Host-vx_session";
const OAUTH_STATE_COOKIE = "__Host-vx_oauth_state";
const OAUTH_STATE_TTL = 600;
const MAX_STRIPE_PAGES = 20;
const STRIPE_PAGE_SIZE = 100;
const BALANCE_TRANSACTION_TYPES = [
  "charge",
  "payment",
  "refund",
  "payment_refund",
  "dispute",
  "dispute_reversal"
];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function secureHeaders(headers = {}) {
  const result = new Headers(headers);
  result.set("X-Content-Type-Options", "nosniff");
  result.set("X-Frame-Options", "DENY");
  result.set("Referrer-Policy", "no-referrer");
  result.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  result.set(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'"
  );
  return result;
}

function response(body, status = 200, headers = {}) {
  const resultHeaders = secureHeaders(headers);
  if (!resultHeaders.has("Cache-Control")) resultHeaders.set("Cache-Control", "no-store");
  return new Response(body, { status, headers: resultHeaders });
}

function json(data, status = 200, headers = {}) {
  return response(JSON.stringify(data), status, {
    "Content-Type": "application/json; charset=utf-8",
    ...headers
  });
}

function redirect(url, headers = {}) {
  return response(null, 302, { Location: url, ...headers });
}

function cookieValue(request, name) {
  const cookie = request.headers.get("Cookie");
  if (!cookie) return null;
  for (const part of cookie.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim();
    }
  }
  return null;
}

function cookie(name, value, maxAge) {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;
}

function clearCookie(name) {
  return `${name}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
}

function randomToken(byteLength = 32) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function sha256(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function pkceChallenge(verifier) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function requireGitHubOAuth(env) {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.OWNER_GITHUB_EMAIL) {
    throw new HttpError(503, "GitHub sign-in is not configured.");
  }
}

async function beginLogin(request, env) {
  requireGitHubOAuth(env);
  const state = randomToken();
  const verifier = randomToken();
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("DELETE FROM oauth_states WHERE expires_at <= ?").bind(now).run();
  await env.DB.prepare(
    "INSERT INTO oauth_states (state, verifier, expires_at) VALUES (?, ?, ?)"
  ).bind(state, verifier, now + OAUTH_STATE_TTL).run();

  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
  url.searchParams.set("redirect_uri", new URL("/auth/callback", request.url).href);
  url.searchParams.set("scope", "user:email");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", await pkceChallenge(verifier));
  url.searchParams.set("code_challenge_method", "S256");

  return redirect(url.href, {
    "Set-Cookie": cookie(OAUTH_STATE_COOKIE, state, OAUTH_STATE_TTL)
  });
}

async function finishLogin(request, env) {
  requireGitHubOAuth(env);
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const stateCookie = cookieValue(request, OAUTH_STATE_COOKIE);
  const clearState = clearCookie(OAUTH_STATE_COOKIE);

  if (!state || !code || !stateCookie || state !== stateCookie) {
    return json({ error: "The sign-in request expired or could not be verified. Try again." }, 400, {
      "Set-Cookie": clearState
    });
  }

  const now = Math.floor(Date.now() / 1000);
  const savedState = await env.DB.prepare(
    "SELECT verifier, expires_at FROM oauth_states WHERE state = ?"
  ).bind(state).first();
  await env.DB.prepare("DELETE FROM oauth_states WHERE state = ?").bind(state).run();
  if (!savedState || savedState.expires_at <= now) {
    return json({ error: "The sign-in request expired. Try again." }, 400, {
      "Set-Cookie": clearState
    });
  }

  const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: new URL("/auth/callback", request.url).href,
      code_verifier: savedState.verifier
    })
  });
  if (!tokenResponse.ok) throw new HttpError(502, "GitHub sign-in could not be completed.");
  const tokenData = await tokenResponse.json();
  if (!tokenData.access_token) throw new HttpError(502, "GitHub sign-in did not return an access token.");

  const emailResponse = await fetch("https://api.github.com/user/emails", {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${tokenData.access_token}`,
      "User-Agent": "Vulnart-X-Owner-Dashboard",
      "X-GitHub-Api-Version": "2022-11-28"
    }
  });
  if (!emailResponse.ok) throw new HttpError(502, "Your verified GitHub email could not be checked.");
  const emails = await emailResponse.json();
  const ownerEmail = env.OWNER_GITHUB_EMAIL.trim().toLowerCase();
  const verifiedOwnerEmail = Array.isArray(emails) && emails.some(
    (email) => email.verified === true && email.email?.toLowerCase() === ownerEmail
  );
  if (!verifiedOwnerEmail) {
    return response("This GitHub account is not authorized to view the owner dashboard.", 403, {
      "Content-Type": "text/plain; charset=utf-8",
      "Set-Cookie": clearState
    });
  }

  const sessionToken = randomToken();
  const ttl = Number.parseInt(env.SESSION_TTL_SECONDS || "43200", 10);
  if (!Number.isInteger(ttl) || ttl < 300 || ttl > 604800) {
    throw new HttpError(500, "The dashboard session lifetime is misconfigured.");
  }
  const expiresAt = now + ttl;
  await env.DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now).run();
  await env.DB.prepare(
    "INSERT INTO sessions (token_hash, github_email, expires_at) VALUES (?, ?, ?)"
  ).bind(await sha256(sessionToken), ownerEmail, expiresAt).run();

  const headers = new Headers({ Location: new URL("/", request.url).href });
  headers.append("Set-Cookie", clearState);
  headers.append("Set-Cookie", cookie(SESSION_COOKIE, sessionToken, ttl));
  return response(null, 302, headers);
}

async function authenticatedOwner(request, env) {
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token) return null;
  const session = await env.DB.prepare(
    "SELECT github_email, expires_at FROM sessions WHERE token_hash = ?"
  ).bind(await sha256(token)).first();
  if (!session) return null;

  const now = Math.floor(Date.now() / 1000);
  if (session.expires_at <= now) {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
    return null;
  }
  if (session.github_email.toLowerCase() !== env.OWNER_GITHUB_EMAIL.toLowerCase()) return null;
  return session.github_email;
}

async function logout(request, env) {
  if (request.headers.get("Origin") !== new URL(request.url).origin) {
    return json({ error: "Invalid request origin." }, 403);
  }
  const token = cookieValue(request, SESSION_COOKIE);
  if (token) {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?")
      .bind(await sha256(token))
      .run();
  }
  return json({ ok: true }, 200, { "Set-Cookie": clearCookie(SESSION_COOKIE) });
}

async function stripeGet(path, env) {
  if (!env.STRIPE_SECRET_KEY) throw new HttpError(503, "Stripe is not configured.");
  const result = await fetch(`https://api.stripe.com/v1/${path}`, {
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      "User-Agent": "Vulnart-X-Owner-Dashboard"
    }
  });
  const payload = await result.json();
  if (!result.ok) {
    const message = payload?.error?.message;
    console.error("Stripe API request failed", result.status, message || "No error message returned.");
    throw new HttpError(502, `Stripe request failed (${result.status}). Check the Worker logs and Stripe key permissions.`);
  }
  return payload;
}

async function listStripePages(path, env, startSeconds, maxPages = MAX_STRIPE_PAGES) {
  const items = [];
  let startingAfter = null;
  const [pathname, initialQuery = ""] = path.split("?", 2);

  for (let page = 0; page < maxPages; page += 1) {
    const params = new URLSearchParams(initialQuery);
    params.set("limit", String(STRIPE_PAGE_SIZE));
    params.set("created[gte]", String(startSeconds));
    if (startingAfter) params.set("starting_after", startingAfter);
    const result = await stripeGet(`${pathname}?${params}`, env);
    if (!Array.isArray(result.data)) throw new HttpError(502, "Stripe returned an unexpected data response.");
    items.push(...result.data);
    if (!result.has_more || result.data.length === 0) return items;
    startingAfter = result.data.at(-1).id;
  }

  throw new HttpError(422, "This date range has too many Stripe records to load at once. Select a shorter range.");
}

function startOfWeekSeconds(timestamp) {
  const date = new Date(timestamp * 1000);
  const day = date.getUTCDay();
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() - day);
  return Math.floor(date.getTime() / 1000);
}

function buildWeeklyCandles(transactions, startSeconds, endSeconds) {
  const firstWeek = startOfWeekSeconds(startSeconds);
  const weekCount = Math.max(1, Math.ceil((endSeconds - firstWeek) / (7 * 86400)));
  const weeks = Array.from({ length: weekCount }, (_, index) => ({
    startsAt: new Date((firstWeek + index * 7 * 86400) * 1000).toISOString().slice(0, 10),
    open: 0,
    high: 0,
    low: 0,
    close: 0
  }));
  let balance = 0;
  for (const item of transactions) {
    const timestamp = item.created;
    if (timestamp < startSeconds || timestamp > endSeconds) continue;
    const index = Math.min(
      weeks.length - 1,
      Math.max(0, Math.floor((timestamp - firstWeek) / (7 * 86400)))
    );
    const week = weeks[index];
    if (week.open === 0 && week.close === 0 && week.high === 0 && week.low === 0) {
      week.open = balance;
      week.high = balance;
      week.low = balance;
    }
    balance += item.net;
    week.high = Math.max(week.high, balance);
    week.low = Math.min(week.low, balance);
    week.close = balance;
  }

  for (let index = 1; index < weeks.length; index += 1) {
    if (weeks[index].open === 0 && weeks[index].close === 0 && weeks[index].high === 0 && weeks[index].low === 0) {
      const previousClose = weeks[index - 1].close;
      weeks[index] = {
        ...weeks[index],
        open: previousClose,
        high: previousClose,
        low: previousClose,
        close: previousClose
      };
    }
  }
  return weeks;
}

async function dashboardSummary(request, env) {
  if (!env.STRIPE_SECRET_KEY) throw new HttpError(503, "Stripe is not configured.");
  const url = new URL(request.url);
  const days = url.searchParams.get("days") === "30" ? 30 : 90;
  const now = Math.floor(Date.now() / 1000);
  const startSeconds = now - days * 86400;
  const transactionLists = await Promise.all(
    BALANCE_TRANSACTION_TYPES.map((type) =>
      listStripePages(
        `balance_transactions?type=${encodeURIComponent(type)}`,
        env,
        startSeconds
      )
    )
  );
  const transactions = transactionLists.flat().sort((left, right) => left.created - right.created);
  const chargeRows = await listStripePages(
    "charges?expand%5B%5D=data.customer",
    env,
    startSeconds
  );

  const currencyData = new Map();
  const getCurrency = (currency) => {
    if (!currencyData.has(currency)) {
      currencyData.set(currency, { currency, net: 0, transactions: [], clients: new Map() });
    }
    return currencyData.get(currency);
  };

  for (const transaction of transactions) {
    if (!Number.isSafeInteger(transaction.net) || typeof transaction.currency !== "string") continue;
    const entry = getCurrency(transaction.currency.toUpperCase());
    entry.net += transaction.net;
    entry.transactions.push(transaction);
  }

  for (const charge of chargeRows) {
    if (!charge.paid || charge.status !== "succeeded" || !charge.customer || !charge.currency) continue;
    const customer = typeof charge.customer === "object" ? charge.customer : null;
    const customerId = customer?.id || charge.customer;
    if (typeof customerId !== "string" || !Number.isSafeInteger(charge.amount)) continue;
    const label = typeof customer?.name === "string" && customer.name.trim()
      ? customer.name.trim()
      : `Client ${customerId.slice(-6)}`;
    const entry = getCurrency(charge.currency.toUpperCase());
    const amount = Math.max(0, charge.amount - (charge.amount_refunded || 0));
    entry.clients.set(customerId, {
      label,
      amount: (entry.clients.get(customerId)?.amount || 0) + amount
    });
  }

  const currencies = Array.from(currencyData.values())
    .map((entry) => ({
      currency: entry.currency,
      exponent: currencyExponent(entry.currency),
      net: entry.net,
      candles: buildWeeklyCandles(entry.transactions, startSeconds, now),
      clients: Array.from(entry.clients.values())
        .sort((left, right) => right.amount - left.amount)
        .slice(0, 10)
    }))
    .sort((left, right) => left.currency.localeCompare(right.currency));

  return json({ days, asOf: new Date(now * 1000).toISOString(), currencies });
}

function currencyExponent(currency) {
  if (currency === "ISK" || currency === "UGX") return 2;
  if (["BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "VND", "VUV", "XAF", "XOF", "XPF"].includes(currency)) return 0;
  if (["BHD", "JOD", "KWD", "OMR", "TND"].includes(currency)) return 3;
  return 2;
}

async function handleRequest(request, env) {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/health") {
    return json({ status: "ok" });
  }
  if (request.method === "GET" && url.pathname === "/auth/login") {
    return beginLogin(request, env);
  }
  if (request.method === "GET" && url.pathname === "/auth/callback") {
    return finishLogin(request, env);
  }

  const owner = await authenticatedOwner(request, env);
  if (!owner) {
    if (url.pathname.startsWith("/api/")) {
      return json({ error: "Sign in to view the owner dashboard." }, 401);
    }
    return redirect(new URL("/auth/login", request.url).href);
  }

  if (request.method === "POST" && url.pathname === "/auth/logout") {
    return logout(request, env);
  }
  if (request.method === "GET" && url.pathname === "/api/summary") {
    return dashboardSummary(request, env);
  }
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/")) {
    return json({ error: "Not found." }, 404);
  }
  const asset = await env.ASSETS.fetch(request);
  const headers = secureHeaders(asset.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers });
}

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : "An unexpected dashboard error occurred.";
      if (!(error instanceof HttpError)) console.error("Owner dashboard request failed", error);
      return json({ error: message }, status);
    }
  }
};
