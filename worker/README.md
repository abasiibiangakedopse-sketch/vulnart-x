# Private Vulnart X owner dashboard

This Cloudflare Worker hosts the real dashboard on a `workers.dev` URL. It keeps Stripe credentials server-side, requires GitHub sign-in for the configured owner account, and stores only short-lived OAuth state and hashed sessions in D1. GitHub Pages remains the public marketing site and sample preview; never put real earnings or client data in its static files.

The earnings chart uses Stripe balance transactions for charges, refunds, and disputes. Net earnings are grouped by currency and shown in weekly candlesticks. The client chart shows successful customer-linked payments after refunds and before Stripe fees. Client names and figures are returned only to the authenticated owner.

## Prerequisites

- A Cloudflare account with Workers and D1 enabled.
- Node.js and npm.
- A GitHub OAuth App. Its callback URL must be the Worker URL followed by `/auth/callback`.
- A Stripe **restricted read-only key** with read access to balance transactions, charges, and customers. Use a live key only after testing with a Stripe test key.

Never commit API keys or paste them into chat. Store secrets using `wrangler secret put`.

## First deployment

From the `worker` directory:

1. Create the D1 database: `npx wrangler d1 create vulnart-x-owner-dashboard`.
2. Copy the returned database ID into `wrangler.jsonc`, replacing `REPLACE_WITH_D1_DATABASE_ID`.
3. Apply the schema: `npx wrangler d1 migrations apply vulnart-x-owner-dashboard --remote`.
4. Deploy once to get the `workers.dev` hostname: `npx wrangler deploy`.
5. Set the GitHub OAuth App callback URL to `https://<worker-hostname>/auth/callback`.
6. Add the OAuth client ID: `npx wrangler secret put GITHUB_CLIENT_ID`.
7. Add the OAuth client secret: `npx wrangler secret put GITHUB_CLIENT_SECRET`.
8. Add the Stripe restricted key: `npx wrangler secret put STRIPE_SECRET_KEY`.
9. Deploy again: `npx wrangler deploy`.

The allowed account email is `abasiibiangakedopse@gmail.com` in `wrangler.jsonc`. GitHub OAuth usernames are not email addresses, so the Worker requests the `user:email` scope and only accepts this exact email when GitHub marks it as verified. Change `OWNER_GITHUB_EMAIL` before deployment if a different verified account email should be the sole owner. The Worker uses GitHub OAuth PKCE, a short-lived one-time state value, an HttpOnly/Secure/SameSite session cookie, and stores only the session-token hash in D1.

Once deployed, open the Worker URL directly to sign in and view the dashboard. To link it from the marketing site, use that exact URL in the owner link; the hostname is assigned by Cloudflare and cannot be guessed ahead of the first deployment.

## Local preview

Run `npx wrangler dev` from this directory after setting the same bindings and secrets in a local `.dev.vars` file. Do not commit `.dev.vars`. Use Stripe test-mode credentials for local testing.
