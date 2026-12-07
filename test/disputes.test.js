// Buyer dispute reports on paid orders — in-memory Mongo, no network to Stripe.
process.env.MONGODB_URI ??= "mongodb://127.0.0.1:27017/placeholder";
process.env.BETTER_AUTH_JWKS_URL ??= "http://localhost:3000/api/auth/jwks";

import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";

const mongo = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongo.getUri("disputes_test");

const { connectDB, closeDB, getDb } = await import("../src/config/db.js");
const { default: app } = await import("../src/app.js");
const { canBuyerDispute, openDispute, resolveDispute } = await import("../src/services/orderService.js");
const { listAdminOrders } = await import("../src/services/adminService.js");

await connectDB();

const db = () => getDb();
const oid = (n) => new ObjectId(String(n).padStart(24, "0"));
const SELLER = oid(1).toString();
const BUYER = oid(3).toString();
const OTHER_BUYER = oid(5).toString();
const ADMIN_ID = oid(4).toString();

const order = (over = {}) => ({
  buyerInfo: { userId: BUYER, name: "Buyer", email: "b@example.com", phone: "555", address: "1 St" },
  sellerInfo: { userId: SELLER, name: "Seller", email: "s@example.com" },
  items: [{ productId: oid(9).toString(), title: "Thing", price: 50, quantity: 1, image: null }],
  subtotal: 50,
  deliveryFee: 0.99,
  total: 50.99,
  paymentStatus: "paid",
  orderStatus: "shipped",
  transactionId: `pi_${Math.random().toString(36).slice(2, 8)}`,
  statusHistory: [],
  createdAt: new Date(),
  updatedAt: new Date(),
  ...over,
});

const insert = async (over) => (await db().collection("orders").insertOne(order(over))).insertedId;

const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const call = (path, init) => fetch(base + path, init).then(async (r) => ({ status: r.status, body: await r.json() }));

test.after(async () => {
  server.close();
  await closeDB();
  await mongo.stop();
});

// ------------------------------------------------------------------ eligibility

test("only a paid, non-terminal order can be disputed", () => {
  assert.equal(canBuyerDispute({ paymentStatus: "paid", orderStatus: "shipped" }), true);
  assert.equal(canBuyerDispute({ paymentStatus: "paid", orderStatus: "delivered" }), true);
  assert.equal(canBuyerDispute({ paymentStatus: "pending", orderStatus: "pending" }), false);
  assert.equal(canBuyerDispute({ paymentStatus: "failed", orderStatus: "cancelled" }), false);
  assert.equal(canBuyerDispute({ paymentStatus: "refunded", orderStatus: "cancelled" }), false);
  assert.equal(canBuyerDispute({ paymentStatus: "paid", orderStatus: "cancelled" }), false);
  assert.equal(canBuyerDispute({ paymentStatus: "paid", orderStatus: "rejected" }), false);
  assert.equal(
    canBuyerDispute({ paymentStatus: "paid", orderStatus: "shipped", dispute: { status: "open" } }),
    false,
    "an open dispute is not reported twice"
  );
  assert.equal(
    canBuyerDispute({ paymentStatus: "paid", orderStatus: "shipped", dispute: { status: "resolved" } }),
    true,
    "a closed dispute can be reopened"
  );
});

test("a buyer reports a problem on their own paid order", async () => {
  const id = await insert({});
  const result = await openDispute(id.toString(), BUYER, {
    reason: "not-as-described",
    details: "Arrived with a cracked lens.",
  });

  assert.equal(result.dispute.status, "open");
  assert.equal(result.dispute.reason, "not-as-described");
  assert.equal(result.dispute.details, "Arrived with a cracked lens.");
  assert.equal(result.dispute.openedBy, BUYER);
  assert.ok(result.dispute.openedAt instanceof Date);
  assert.equal(result.dispute.resolvedAt, null);

  const saved = await db().collection("orders").findOne({ _id: id });
  assert.equal(saved.dispute.status, "open");
  // the dispute never moves the order itself
  assert.equal(saved.orderStatus, "shipped");
  assert.equal(saved.paymentStatus, "paid");
});

test("unpaid, cancelled and other people's orders are refused", async () => {
  const unpaid = await insert({ paymentStatus: "pending", orderStatus: "pending", transactionId: null });
  await assert.rejects(
    () => openDispute(unpaid.toString(), BUYER, { reason: "other" }),
    /paid order/
  );

  const cancelled = await insert({ orderStatus: "cancelled", paymentStatus: "refunded" });
  await assert.rejects(
    () => openDispute(cancelled.toString(), BUYER, { reason: "other" }),
    /paid order/
  );

  const paidCancelled = await insert({ orderStatus: "cancelled" });
  await assert.rejects(
    () => openDispute(paidCancelled.toString(), BUYER, { reason: "other" }),
    /no longer be disputed/
  );

  const mine = await insert({});
  await assert.rejects(
    () => openDispute(mine.toString(), OTHER_BUYER, { reason: "other" }),
    /not yours/
  );
  assert.equal((await db().collection("orders").findOne({ _id: mine })).dispute, undefined);
});

test("a second open report is rejected, but a closed one can be reopened", async () => {
  const id = await insert({});
  await openDispute(id.toString(), BUYER, { reason: "damaged" });
  await assert.rejects(
    () => openDispute(id.toString(), BUYER, { reason: "other" }),
    /already reported/
  );

  await resolveDispute(id.toString(), { status: "resolved", resolution: "Refunded" }, ADMIN_ID);
  const reopened = await openDispute(id.toString(), BUYER, { reason: "not-received" });
  assert.equal(reopened.dispute.status, "open");
  assert.equal(reopened.dispute.reason, "not-received");
  assert.equal(reopened.dispute.resolution, null, "a reopened dispute starts clean");
});

// ------------------------------------------------------------------ resolution

test("an admin resolves or dismisses an open dispute", async () => {
  const resolvedId = await insert({});
  await openDispute(resolvedId.toString(), BUYER, { reason: "damaged" });
  const resolved = await resolveDispute(
    resolvedId.toString(),
    { status: "resolved", resolution: "Refund issued via cancel" },
    ADMIN_ID
  );
  assert.equal(resolved.dispute.status, "resolved");
  assert.equal(resolved.dispute.resolution, "Refund issued via cancel");
  assert.equal(resolved.dispute.resolvedBy, ADMIN_ID);
  assert.ok(resolved.dispute.resolvedAt instanceof Date);
  assert.equal(resolved.orderStatus, "shipped", "resolving does not touch the order");

  const dismissedId = await insert({});
  await openDispute(dismissedId.toString(), BUYER, { reason: "other" });
  const dismissed = await resolveDispute(dismissedId.toString(), { status: "dismissed" }, ADMIN_ID);
  assert.equal(dismissed.dispute.status, "dismissed");
  assert.equal(dismissed.dispute.resolution, null);
});

test("resolving needs an open dispute and cannot be repeated", async () => {
  const noDispute = await insert({});
  await assert.rejects(
    () => resolveDispute(noDispute.toString(), { status: "resolved" }, ADMIN_ID),
    /no open dispute/
  );

  const id = await insert({});
  await openDispute(id.toString(), BUYER, { reason: "damaged" });
  await resolveDispute(id.toString(), { status: "resolved" }, ADMIN_ID);
  await assert.rejects(
    () => resolveDispute(id.toString(), { status: "dismissed" }, ADMIN_ID),
    /no open dispute/
  );
});

test("the admin order list filters by dispute status", async () => {
  const openId = await insert({});
  await openDispute(openId.toString(), BUYER, { reason: "damaged" });
  const closedId = await insert({});
  await openDispute(closedId.toString(), BUYER, { reason: "other" });
  await resolveDispute(closedId.toString(), { status: "resolved" }, ADMIN_ID);

  const open = await listAdminOrders({ dispute: "open", limit: 50 });
  const openIds = open.items.map((o) => o._id.toString());
  assert.ok(openIds.includes(openId.toString()));
  assert.equal(openIds.includes(closedId.toString()), false);

  const resolved = await listAdminOrders({ dispute: "resolved", limit: 50 });
  const resolvedIds = resolved.items.map((o) => o._id.toString());
  assert.ok(resolvedIds.includes(closedId.toString()));
  assert.equal(resolvedIds.includes(openId.toString()), false);
});

// ------------------------------------------------------------------ HTTP surface

test("the dispute routes are closed without a token", async () => {
  const id = (await insert({})).toString();
  const open = await call(`/api/orders/${id}/dispute`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reason: "other" }),
  });
  assert.equal(open.status, 401);

  const resolve = await call(`/api/admin/orders/${id}/dispute`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "resolved" }),
  });
  assert.equal(resolve.status, 401);
});

test("dispute input is validated before anything is written", async () => {
  // Auth has no server here, so exercise the schemas the routes mount directly.
  const { openDisputeSchema, DISPUTE_REASONS } = await import("../src/validators/orderValidator.js");
  const { adminDisputeSchema, adminOrdersSchema } = await import("../src/validators/adminValidator.js");

  assert.deepEqual(openDisputeSchema.body.parse({ reason: "damaged" }), { reason: "damaged" });
  assert.equal(openDisputeSchema.body.parse({ reason: "other", details: "  hi  " }).details, "hi");
  assert.throws(() => openDisputeSchema.body.parse({ reason: "bogus" }));
  assert.throws(() => openDisputeSchema.body.parse({}));
  assert.throws(() => openDisputeSchema.body.parse({ reason: "other", details: "x".repeat(501) }));
  assert.deepEqual([...DISPUTE_REASONS], ["not-received", "not-as-described", "damaged", "wrong-item", "other"]);

  assert.deepEqual(adminDisputeSchema.body.parse({ status: "resolved" }), { status: "resolved" });
  assert.throws(() => adminDisputeSchema.body.parse({ status: "open" }), "admins close disputes, they never open them");
  assert.equal(adminOrdersSchema.query.parse({ dispute: "open" }).dispute, "open");
  assert.throws(() => adminOrdersSchema.query.parse({ dispute: "bogus" }));

  // and the mounted route still refuses an anonymous caller
  const id = (await insert({})).toString();
  const anon = await call(`/api/orders/${id}/dispute`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reason: "damaged" }),
  });
  assert.equal(anon.status, 401);
  assert.equal((await db().collection("orders").findOne({ _id: new ObjectId(id) })).dispute, undefined);
});
