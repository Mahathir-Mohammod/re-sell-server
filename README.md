# ReSell Hub — Server

The Express API for ReSell Hub, a second-hand marketplace that makes it easier to buy affordable used goods and keep usable items in circulation. The API stores marketplace data in MongoDB and verifies Better Auth JWTs issued by the frontend.

**Live site:** [re-sell-client.vercel.app](https://re-sell-client.vercel.app/) · **API:** [Health check](https://re-sell-server.onrender.com/api/health) · **Frontend repo:** [re-sell-client](https://github.com/Mahathir-Mohammod/re-sell-client)

## What the API handles

- `/api/products` and `/api/categories` — catalogue, search, filters, pagination, product comparison, and the resale price guide.
- `/api/wishlist`, `/api/orders`, and `/api/payments` — saved listings, order tracking, Stripe test payments, and transaction history.
- `/api/seller` and `/api/admin` — seller orders and analytics; user management, listing moderation, reporting, and dispute resolution.
- `/api/stats` and `/api/reviews` — marketplace totals, seller profiles, ratings, and reviews.

Private endpoints check bearer tokens, account status, and role or ownership where applicable. Seller image uploads use Cloudinary or ImgBB.

## Run locally

Use Node.js 22 or newer. Copy `.env.example` to `.env`, use the same MongoDB database as the frontend, and set `CLIENT_URL` and `BETTER_AUTH_JWKS_URL` to point to the frontend. Use Stripe test keys for checkout and configure an image host for uploads.

```sh
npm ci
npm run dev
```

Check [localhost:5000/api/health](http://localhost:5000/api/health). Run `npm test` for the server tests. To seed sample data, run `npm run seed` against a **development database only**, with the frontend running and `SEED_PASSWORD` set. For local Stripe webhooks, run `stripe listen --forward-to localhost:5000/api/payments/webhook` and set `STRIPE_WEBHOOK_SECRET`.

## NPM packages

- `express`, `mongodb`, `dotenv`, `zod` — API, database, environment, and validation
- `jose`, `helmet`, `cors`, `express-rate-limit`, `morgan` — JWT verification, HTTP middleware, and logging
- `stripe`, `cloudinary` — payments and image hosting
- `nodemon`, `mongodb-memory-server` — development and isolated tests
