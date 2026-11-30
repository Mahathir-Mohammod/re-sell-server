// Public comparison endpoint: eligibility filters, caller order, seller ratings from
// real reviews, and strict id validation.
process.env.MONGODB_URI ??= "mongodb://127.0.0.1:27017/placeholder";
process.env.BETTER_AUTH_JWKS_URL ??= "http://localhost:3000/api/auth/jwks";

import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";

const mongo = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongo.getUri("comparison_test");

const { connectDB, closeDB, getDb } = await import("../src/config/db.js");
const { default: app } = await import("../src/app.js");

await connectDB();

const db = () => getDb();
const RATED = new ObjectId().toString();
const UNRATED = new ObjectId().toString();
const BLOCKED = new ObjectId().toString();

const A = new ObjectId().toString();
const B = new ObjectId().toString();
const C = new ObjectId().toString();
const D = new ObjectId().toString();

const product = (id, over = {}) => ({
  _id: new ObjectId(id),
  title: `Listing ${id.slice(-4)}`,
  slug: `listing-${id.slice(-4)}`,
  category: "electronics",
  condition: "Used",
  price: 100,
  stock: 1,
  images: ["https://example.com/a.jpg"],
  description: "desc",
  sellerInfo: { userId: RATED, name: "Rated Rita", email: "rita@example.com", phone: "555-0100" },
  location: "NY",
  status: "available",
  moderationStatus: "approved",
  views: 0,
  ratingAvg: 0,
  ratingCount: 0,
  createdAt: new Date(),
  ...over,
});

await db()
  .collection("user")
  .insertMany([
    { _id: new ObjectId(RATED), name: "Rated Rita", email: "rita@example.com", role: "seller", status: "active", isVerifiedSeller: true, phone: "555-0100" },
    { _id: new ObjectId(UNRATED), name: "Unrated Uma", email: "uma@example.com", role: "seller", status: "active", isVerifiedSeller: false },
    { _id: new ObjectId(BLOCKED), name: "Blocked Bob", email: "bob@example.com", role: "seller", status: "blocked" },
  ]);

await db()
  .collection("products")
  .insertMany([
    product(A, { title: "Camera A", slug: "camera-a", price: 240, sellerInfo: { userId: RATED, name: "Rated Rita", email: "rita@example.com" } }),
    product(B, { title: "Camera B", slug: "camera-b", price: 390, sellerInfo: { userId: UNRATED, name: "Unrated Uma", email: "uma@example.com" } }),
    product(C, { title: "Camera C", slug: "camera-c", price: 260, sellerInfo: { userId: BLOCKED, name: "Blocked Bob", email: "bob@example.com" } }),
    // product rating deliberately disagrees with the seller's reviews
    product(D, { title: "Camera D", slug: "camera-d", price: 300, ratingAvg: 1.5, ratingCount: 9 }),
  ]);

await db()
  .collection("reviews")
  .insertMany([
    { orderId: new ObjectId().toString(), productId: D, sellerId: RATED, reviewerId: new ObjectId().toString(), rating: 4, comment: "Good", createdAt: new Date() },
    { orderId: new ObjectId().toString(), productId: A, sellerId: RATED, reviewerId: new ObjectId().toString(), rating: 5, comment: "Great", createdAt: new Date() },
  ]);

const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const get = (path) => fetch(base + path).then(async (r) => ({ status: r.status, body: await r.json() }));
const compare = (ids) => get(`/api/products/compare?ids=${encodeURIComponent(ids)}`);
const idsParam = (list) => new URLSearchParams({ ids: list.join(",") }).toString();

test.after(async () => {
  server.close();
  await closeDB();
  await mongo.stop();
});

test("returns rows in the caller's order with the seller's own rating", async () => {
  const { status, body } = await compare([B, A].join(","));
  assert.equal(status, 200);
  assert.deepEqual(body.data.map((row) => row._id), [B, A]);

  const [second, first] = body.data;
  assert.equal(first.title, "Camera A");
  assert.equal(first.price, 240);
  assert.equal(first.slug, "camera-a");
  assert.equal(first.image, "https://example.com/a.jpg");
  // 4 and 5 star reviews -> 4.5, not the product's 1.5 aggregate
  assert.deepEqual(first.seller, { name: "Rated Rita", isVerified: true, ratingAvg: 4.5, ratingCount: 2 });
  // no reviews -> null rating, zero count
  assert.deepEqual(second.seller, { name: "Unrated Uma", isVerified: false, ratingAvg: null, ratingCount: 0 });
});

test("the response has only the documented keys and no contact details", async () => {
  const { body } = await compare(A);
  assert.equal(body.data.length, 1);
  assert.deepEqual(
    Object.keys(body.data[0]).sort(),
    ["_id", "category", "condition", "image", "location", "price", "seller", "slug", "title"].sort()
  );
  assert.deepEqual(Object.keys(body.data[0].seller).sort(), ["isVerified", "name", "ratingAvg", "ratingCount"]);
  const raw = JSON.stringify(body);
  assert.equal(raw.includes("rita@example.com"), false);
  assert.equal(raw.includes("555-0100"), false);
  assert.equal(raw.includes("description"), false);
  assert.equal(raw.includes("stock"), false);
});

test("a blocked seller is reported as null seller", async () => {
  const { status, body } = await compare(C);
  assert.equal(status, 200);
  assert.equal(body.data.length, 1);
  assert.equal(body.data[0].seller, null);
});

test("ineligible listings are silently dropped", async () => {
  const now = new Date();
  const cases = {
    pending: product(new ObjectId().toString(), { moderationStatus: "pending" }),
    rejected: product(new ObjectId().toString(), { moderationStatus: "rejected" }),
    sold: product(new ObjectId().toString(), { status: "sold" }),
    outOfStock: product(new ObjectId().toString(), { stock: 0 }),
  };
  await db().collection("products").insertMany(Object.values(cases));
  // keep createdAt distinct so nothing else depends on insertion time
  await db().collection("products").updateMany({}, { $set: { createdAt: now } });

  for (const [label, row] of Object.entries(cases)) {
    const { status, body } = await compare(`${A},${row._id.toString()}`);
    assert.equal(status, 200, label);
    assert.deepEqual(body.data.map((r) => r._id), [A], `${label} should be dropped`);
  }

  const missing = new ObjectId().toString();
  const { body } = await compare(`${A},${missing}`);
  assert.deepEqual(body.data.map((r) => r._id), [A]);
});

test("invalid id lists are rejected", async () => {
  const tooMany = [A, B, C, D].join(",");
  const bad = {
    "invalid hex": "zzzzzzzzzzzzzzzzzzzzzzzz",
    empty: "",
    "four ids": tooMany,
    duplicate: `${A},${A}`,
    "with space": `${A}, ${B}`,
    "empty segment": `${A},,${B}`,
    "trailing comma": `${A},`,
    "short id": A.slice(0, 23),
    "repeated ids param": "ids=a&ids=b",
  };

  for (const [label, value] of Object.entries(bad)) {
    const path = label === "repeated ids param" ? "/api/products/compare?ids=a&ids=b" : `/api/products/compare?ids=${encodeURIComponent(value)}`;
    const { status, body } = await get(path);
    assert.equal(status, 400, `${label} should be 400, got ${status}`);
    assert.equal(body.success, false);
  }

  // missing param entirely
  assert.equal((await get("/api/products/compare")).status, 400);
});

test("a single id is allowed so the tray can show the first thumbnail", async () => {
  const { status, body } = await compare(A);
  assert.equal(status, 200);
  assert.equal(body.data.length, 1);
  assert.equal(body.data[0]._id, A);
});

test("compare never increments views and the slug detail route still works", async () => {
  const before = await db().collection("products").find({}, { projection: { views: 1 } }).toArray();
  await compare([A, B].join(","));
  const after = await db().collection("products").find({}, { projection: { views: 1 } }).toArray();
  assert.deepEqual(after, before);

  const detail = await get("/api/products/camera-a");
  assert.equal(detail.status, 200);
  assert.equal(detail.body.data.slug, "camera-a");
});

test("no writes are performed by a comparison request", async () => {
  const counts = async () => ({
    products: await db().collection("products").countDocuments(),
    reviews: await db().collection("reviews").countDocuments(),
    users: await db().collection("user").countDocuments(),
  });
  const before = await counts();
  await compare(idsParam([A, B, C]));
  assert.deepEqual(await counts(), before);
});