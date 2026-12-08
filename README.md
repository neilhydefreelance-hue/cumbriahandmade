# Cumbria Handmade

Marketplace for handmade crafts from Cumbria. Cloudflare Workers (Hono, server-rendered), D1 database, R2 for photos, Stripe for payments.

## Run locally

```
npm install
copy .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev
```

Open http://localhost:8787. With `DEMO_PAYMENTS=true` payments, memberships and payouts are simulated.
`node scripts/smoke.mjs` runs an end-to-end test against the running dev server and leaves demo data behind.

The account registered with the `ADMIN_EMAIL` address becomes the site admin (`/admin`).

## Going live

1. `npx wrangler login`
2. `npx wrangler d1 create cumbriahandmade` and put the returned id in `wrangler.jsonc`
3. `npx wrangler r2 bucket create cumbriahandmade-images`
4. `npm run db:migrate:remote`
5. Secrets: `npx wrangler secret put STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET`, `ADMIN_EMAIL` (do not set `DEMO_PAYMENTS`)
6. In Stripe: enable Connect (Express accounts), enable the customer billing portal, and add two webhook
   destinations to `https://cumbriahandmade.co.uk/webhooks/stripe`: one for your account
   (`checkout.session.completed`, `checkout.session.async_payment_succeeded`, `customer.subscription.*`)
   and one for connected accounts (`account.updated`)
7. `npm run deploy`, then attach the `cumbriahandmade.co.uk` custom domain to the Worker

## How money flows

- Sellers pay a monthly membership (`SHOP_FEE_PENCE`, free for `TRIAL_DAYS`) via Stripe Billing.
- Buyers pay the platform through Stripe Checkout; each seller's share is transferred to their Stripe
  Connect account, less their proportion of the card-processing fee. No commission is taken.
