// Studio demo fixtures: idempotency, exact catalogue shape, and the read paths the
// showcase depends on (price guide, comparison, seller analytics).
process.env.MONGODB_URI ??= "mongodb://127.0.0.1:27017/placeholder";
process.env.BETTER_AUTH_JWKS_URL ??= "http://localhost:3000/api/auth/jwks";

import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";

const mongo = await MongoMemoryServer.create();
const DEMO_DB = "resell_studio_demo";
process.env.MONGODB_URI = mongo.getUri(DEMO_DB);

const { MongoClient } = await import("mongodb");
const client = new MongoClient(process.env.MONGODB_URI);
await client.connect();
const db = client.db(DEMO_DB);

// The app's own singletons point at the same URI, so the read endpoints work too.
const { connectDB, closeDB, getDb } = await import("../src/config/db.js");
const { default: app } = await import("../src/app.js");
const { seedStudioDemo } = await import("../scripts/studioDemoData.mjs");
const { sellerAnalytics } = await import("../src/services/analyticsService.js");

await connectDB();

// Fixed day-of-month, anchored to the current month: the fixtures must sit inside
// seller analytics' rolling six-month window (which uses the real clock).
const realNow = new Date();
const NOW = new Date(Date.UTC(realNow.getUTCFullYear(), realNow.getUTCMonth(), 15, 10, 0, 0));
const monthKey = (monthsBack) =>
  new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() - monthsBack, 1)).toISOString().slice(0, 7);
const bucketDay = (monthsBack) => [NOW.getUTCFullYear(), NOW.getUTCMonth() + 1 - monthsBack, 8];

const accounts = {
  ayesha: { _id: new ObjectId(), name: "Ayesha Rahman", email: "ayesha@studio.test" },
  marcus: { _id: new ObjectId(), name: "Marcus Lee", email: "marcus@studio.test" },
  buyer: { _id: new ObjectId(), name: "Studio Buyer", email: "buyer@studio.test" },
  admin: { _id: new ObjectId(), name: "Studio Admin", email: "admin@studio.test" },
};

await db.collection("user").insertMany(
  Object.values(accounts).map((user) => ({
    _id: user._id,
    name: user.name,
    email: user.email,
    role: "buyer",
    status: "active",
    createdAt: NOW,
  }))
);

const first = await seedStudioDemo(db, { accounts, now: NOW });
const second = await seedStudioDemo(db, { accounts, now: NOW });

const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const get = (path) => fetch(base + path).then(async (r) => ({ status: r.status, body: await r.json() }));

test.after(async () => {
  server.close();
  await closeDB();
  await client.close();
  await mongo.stop();
});

test("runs twice without duplicating anything", async () => {
  const counts = {
    products: await db.collection("products").countDocuments(),
    categories: await db.collection("categories").countDocuments(),
    orders: await db.collection("orders").countDocuments(),
    reviews: await db.collection("reviews").countDocuments(),
    payments: await db.collection("payments").countDocuments(),
  };
  assert.deepEqual(counts, { products: 10, categories: 8, orders: 4, reviews: 3, payments: 0 });

  const slugs = await db.collection("products").distinct("slug");
  assert.equal(new Set(slugs).size, 10);
  assert.ok(slugs.every((slug) => slug.startsWith("studio-")));

  assert.deepEqual(Object.keys(first.productIdsBySlug).sort(), Object.keys(second.productIdsBySlug).sort());
  assert.deepEqual(first.orderIdsByLabel, second.orderIdsByLabel);
});

test("catalogue matches the plan's table", async () => {
  const rows = await db
    .collection("products")
    .find({ slug: { $regex: "^studio-" } })
    .sort({ createdAt: -1 })
    .toArray();

  assert.deepEqual(
    rows.map((p) => [p.slug.replace(/^studio-/, ""), p.title, p.category, p.condition, p.price]),
    [
      ["wireless-headphones", "Wireless headphones", "electronics", "Like New", 75],
      ["birch-counter-stool", "Birch counter stool", "furniture", "Used", 38],
      ["suede-sneakers", "Suede low-top sneakers", "fashion", "Like New", 62],
      ["steel-city-bike", "Steel city bike", "vehicles", "Used", 195],
      ["mirrorless-camera-kit", "Mirrorless camera kit", "electronics", "Like New", 245],
      ["mirrorless-camera-240", "Mirrorless camera body and lens", "electronics", "Like New", 240],
      ["mirrorless-camera-260", "Mirrorless camera travel kit", "electronics", "Like New", 260],
      ["mirrorless-camera-280", "Mirrorless camera starter set", "electronics", "Like New", 280],
      ["mirrorless-camera-320", "Mirrorless camera with spare lens", "electronics", "Like New", 320],
      ["mirrorless-camera-390", "Mirrorless camera two-lens kit", "electronics", "Like New", 390],
    ]
  );

  for (const row of rows) {
    assert.equal(row.stock, 3);
    assert.equal(row.status, "available");
    assert.equal(row.moderationStatus, "approved");
    assert.match(row.description, /Studio demo listing; illustrative photography\./);
    assert.match(row.images[0], /^\/studio\/(camera|headphones|stool|sneakers|bike)\.jpg$/);
    assert.equal(typeof row.sellerInfo.userId, "string");
    assert.ok(["Brooklyn, NY", "Queens, NY"].includes(row.location));
  }

  // hero only
  assert.deepEqual(
    rows.filter((p) => p.isFeatured).map((p) => p.slug),
    ["studio-mirrorless-camera-kit"]
  );

  // aggregates: only the reviewed fixtures are rated
  const rated = Object.fromEntries(rows.map((p) => [p.slug, [p.ratingAvg, p.ratingCount]]));
  assert.deepEqual(rated["studio-wireless-headphones"], [5, 1]);
  assert.deepEqual(rated["studio-birch-counter-stool"], [4, 1]);
  assert.deepEqual(rated["studio-steel-city-bike"], [4, 1]);
  assert.deepEqual(rated["studio-mirrorless-camera-kit"], [0, 0]);
});

test("orders are simulated, paid only when delivered, with ordered history", async () => {
  const orders = await db.collection("orders").find({}).sort({ createdAt: -1 }).toArray();
  const byLabel = Object.fromEntries(
    Object.entries(first.orderIdsByLabel).map(([label, id]) => [
      label,
      orders.find((o) => o._id.toString() === id),
    ])
  );

  for (const order of orders) {
    assert.equal(order.isStudioSimulation, true);
    assert.equal(order.transactionId, null);
    assert.equal(order.shipping, undefined);
    assert.equal(order.paymentIntentId, undefined);
    assert.equal(order.items.length, 1);
    assert.equal(order.items[0].quantity, 1);
    assert.equal(order.deliveryAddress, "100 Example Ave, Demo City");
    assert.ok(order.createdAt instanceof Date);
    assert.ok(order.updatedAt instanceof Date);
    // cents-exact total
    assert.equal(order.total, Number((Math.round(order.subtotal * 100) + 99) / 100));
    assert.equal(order.deliveryFee, 0.99);
  }

  const delivered = ["headphones", "stool", "bike"];
  for (const label of delivered) {
    const order = byLabel[label];
    assert.equal(order.orderStatus, "delivered");
    assert.equal(order.paymentStatus, "paid");
    assert.deepEqual(
      order.statusHistory.map((h) => h.status),
      ["pending", "paid", "accepted", "processing", "shipped", "delivered"]
    );
    // one-hour increments
    const gaps = order.statusHistory.slice(1).map((h, i) => h.at - order.statusHistory[i].at);
    assert.ok(gaps.every((gap) => gap === 36e5));
    assert.equal(order.statusHistory[0].by, String(accounts.buyer._id));
    assert.equal(order.statusHistory[1].by, String(accounts.buyer._id));
    assert.equal(order.statusHistory[5].by, order.sellerInfo.userId);
  }

  const pending = byLabel.sneakers;
  assert.equal(pending.orderStatus, "pending");
  assert.equal(pending.paymentStatus, "pending");
  assert.deepEqual(pending.statusHistory.map((h) => h.status), ["pending"]);
  assert.equal(pending.createdAt.getTime(), NOW.getTime());

  // three distinct arrival months on the 8th
  const days = delivered.map((label) => byLabel[label].createdAt);
  assert.deepEqual(
    days.map((d) => [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]),
    [bucketDay(1), bucketDay(2), bucketDay(3)]
  );
});

test("reviews are truthful samples tied to the delivered orders", async () => {
  const reviews = await db.collection("reviews").find({}).toArray();
  assert.equal(reviews.length, 3);
  assert.deepEqual(
    Object.entries(first.orderIdsByLabel)
      .slice(0, 3)
      .map(([, id]) => reviews.some((r) => r.orderId === id)),
    [true, true, true]
  );
  for (const review of reviews) {
    assert.match(review.comment, /^Sample review: /);
    assert.equal(review.reviewerInfo.userId, String(accounts.buyer._id));
    assert.equal(typeof review.sellerId, "string");
    assert.equal(typeof review.productId, "string");
    assert.ok([4, 5].includes(review.rating));
  }

  const bySeller = reviews.reduce((acc, r) => {
    acc[r.sellerId] ??= [];
    acc[r.sellerId].push(r.rating);
    return acc;
  }, {});
  const ayesha = bySeller[String(accounts.ayesha._id)];
  const marcus = bySeller[String(accounts.marcus._id)];
  assert.deepEqual([ayesha.length, ayesha.reduce((a, b) => a + b, 0) / ayesha.length], [2, 4.5]);
  assert.deepEqual([marcus.length, marcus.reduce((a, b) => a + b, 0) / marcus.length], [1, 4]);
});

test("price guide: hero excludes itself, the unsaved listing does not", async () => {
  const kit = await get(
    `/api/products/price-guide?title=${encodeURIComponent("Mirrorless camera kit")}` +
      `&category=electronics&condition=Like%20New&excludeId=${first.productIdsBySlug["mirrorless-camera-kit"]}`
  );
  assert.equal(kit.status, 200);
  assert.equal(kit.body.data.state, "ready");
  assert.equal(kit.body.data.sampleCount, 5);
  assert.equal(kit.body.data.lowCents, 26000);
  assert.equal(kit.body.data.highCents, 32000);
  assert.equal(kit.body.data.suggestedCents, 28000);

  const unsaved = await get(
    `/api/products/price-guide?title=${encodeURIComponent("Mirrorless camera kit")}&category=electronics&condition=Like%20New`
  );
  assert.equal(unsaved.status, 200);
  assert.equal(unsaved.body.data.sampleCount, 6);
  assert.equal(unsaved.body.data.lowCents, 24500);
  assert.equal(unsaved.body.data.highCents, 32000);
  assert.equal(unsaved.body.data.suggestedCents, 27000);
});

test("compare reports each seller's own review average", async () => {
  const ids = [first.productIdsBySlug["mirrorless-camera-240"], first.productIdsBySlug["mirrorless-camera-260"]];
  const { status, body } = await get(`/api/products/compare?ids=${ids.join(",")}`);
  assert.equal(status, 200);
  assert.deepEqual(body.data.map((row) => row.slug), ["studio-mirrorless-camera-240", "studio-mirrorless-camera-260"]);

  const marcusRow = body.data[0];
  assert.deepEqual(marcusRow.seller, { name: "Marcus Lee", isVerified: false, ratingAvg: 4, ratingCount: 1 });

  const ayeshaRow = (
    await get(`/api/products/compare?ids=${first.productIdsBySlug["mirrorless-camera-280"]}`)
  ).body.data[0];
  assert.deepEqual(ayeshaRow.seller, { name: "Ayesha Rahman", isVerified: false, ratingAvg: 4.5, ratingCount: 2 });

  // neither camera has product reviews, so the numbers must come from review rows
  const products = await db
    .collection("products")
    .find({ slug: { $in: ["studio-mirrorless-camera-240", "studio-mirrorless-camera-280"] } }, { projection: { ratingCount: 1 } })
    .toArray();
  assert.ok(products.every((p) => p.ratingCount === 0));
});

test("seller analytics sees two non-zero delivered buckets for Ayesha", async () => {
  const analytics = await sellerAnalytics(String(accounts.ayesha._id));
  const nonZero = analytics.monthly.filter((row) => row.orders > 0);
  assert.equal(nonZero.length, 2);
  assert.deepEqual(nonZero.map((row) => row.month), [monthKey(3), monthKey(1)]);
  assert.ok(nonZero.every((row) => row.revenue > 0));
});

test("the pending simulation has no paid event anywhere", async () => {
  const pending = await db.collection("orders").findOne({ _id: new ObjectId(first.orderIdsByLabel.sneakers) });
  assert.equal(pending.statusHistory.some((h) => h.status === "paid"), false);
  assert.equal(pending.paymentStatus, "pending");
  assert.equal(await db.collection("payments").countDocuments(), 0);
});

test("another database name is refused before any write", async () => {
  const other = client.db("resell_studio_other");
  const before = await other.collection("products").countDocuments();
  await assert.rejects(
    () => seedStudioDemo(other, { accounts, now: NOW }),
    /resell_studio_demo/
  );
  assert.equal(await other.collection("products").countDocuments(), before);
  // and missing account ids are refused too
  await assert.rejects(() => seedStudioDemo(db, { accounts: { ...accounts, buyer: {} }, now: NOW }), /buyer/);
});

test("the fixtures stay in the demo database only", async () => {
  assert.equal(getDb().databaseName, DEMO_DB);
  assert.equal(await db.collection("payments").countDocuments(), 0);
});