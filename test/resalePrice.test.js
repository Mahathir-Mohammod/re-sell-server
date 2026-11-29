// Price Guide unit checks against an in-memory MongoDB, seeded inline so the
// quartile/median expectations are exact.
process.env.MONGODB_URI ??= "mongodb://127.0.0.1:27017/placeholder";
process.env.BETTER_AUTH_JWKS_URL ??= "http://localhost:3000/api/auth/jwks";

import test from "node:test";
import assert from "node:assert/strict";
import { MongoMemoryServer } from "mongodb-memory-server";
import { ObjectId } from "mongodb";

const mongo = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongo.getUri("resale_price_test");

const { connectDB, closeDB, getDb } = await import("../src/config/db.js");
const { priceMatchTerms, getResalePriceGuide } = await import("../src/services/resalePriceService.js");
const { default: app } = await import("../src/app.js");

await connectDB();

const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const get = (path) => fetch(base + path).then(async (r) => ({ status: r.status, body: await r.json() }));
const guideUrl = (params) => `/api/products/price-guide?${new URLSearchParams(params)}`;

const MINUTE = 60_000;
// One shared clock offset per listing keeps newest-first ordering deterministic.
let sequence = 0;
const nextCreatedAt = () => new Date(Date.UTC(2024, 0, 1) + sequence++ * MINUTE);

const camera = (over = {}) => ({
  title: "Mirrorless camera kit",
  slug: `camera-${sequence}`,
  category: "electronics",
  condition: "Like New",
  price: 245,
  stock: 1,
  images: [],
  description: "",
  sellerInfo: { userId: "s1", name: "S", email: "s@example.com" },
  location: "NY",
  status: "available",
  moderationStatus: "approved",
  isFeatured: false,
  views: 0,
  ratingAvg: 0,
  ratingCount: 0,
  createdAt: nextCreatedAt(),
  ...over,
});

const seed = async (docs) => getDb().collection("products").insertMany(docs);
const clear = async () => getDb().collection("products").deleteMany({});

test.after(async () => {
  server.close();
  await closeDB();
  await mongo.stop();
});

test("priceMatchTerms keeps two leading meaningful terms", () => {
  assert.deepEqual(priceMatchTerms("Used Mirrorless Camera kit"), ["mirrorless", "camera"]);
  assert.deepEqual(priceMatchTerms("  The LIKE-New Bike, with a rack "), ["bike", "rack"]);
  assert.deepEqual(priceMatchTerms("Camera"), ["camera"]);
  assert.deepEqual(priceMatchTerms("used a an"), []);
  assert.deepEqual(priceMatchTerms(undefined), []);
  assert.deepEqual(priceMatchTerms("Camera camera CAMERA lens"), ["camera", "lens"]);
});

test("five listings give the documented quartiles and median", async () => {
  await clear();
  await seed(
    [24000, 26000, 28000, 32000, 39000].map((cents, index) =>
      camera({ title: `Mirrorless camera ${index}`, price: cents / 100 })
    )
  );

  const guide = await getResalePriceGuide({
    title: "Mirrorless camera kit",
    category: "electronics",
    condition: "Like New",
  });
  assert.deepEqual(guide, {
    currency: "USD",
    sampleCount: 5,
    state: "ready",
    lowCents: 26000,
    highCents: 32000,
    suggestedCents: 28000,
  });
});

test("six odd-cent listings round the median to whole cents", async () => {
  await clear();
  await seed(
    [10001, 10002, 10003, 10004, 10005, 10006].map((cents, index) =>
      camera({ title: `Mirrorless camera ${index}`, price: cents / 100 })
    )
  );

  const guide = await getResalePriceGuide({
    title: "Mirrorless camera",
    category: "electronics",
    condition: "Like New",
  });
  assert.equal(guide.state, "ready");
  assert.equal(guide.sampleCount, 6);
  assert.equal(guide.suggestedCents, 10004);
  assert.equal(guide.lowCents, 10002);
  assert.equal(guide.highCents, 10005);
});

test("four matches are insufficient with their count", async () => {
  await clear();
  await seed([24000, 26000, 28000, 39000].map((cents, i) => camera({ title: `Mirrorless camera ${i}`, price: cents / 100 })));

  const guide = await getResalePriceGuide({
    title: "Mirrorless camera",
    category: "electronics",
    condition: "Like New",
  });
  assert.deepEqual(guide, {
    currency: "USD",
    sampleCount: 4,
    state: "insufficient",
    lowCents: null,
    highCents: null,
    suggestedCents: null,
  });
});

test("a single repeated term never reaches the database", async () => {
  await clear();
  await seed([1, 2, 3, 4, 5].map((i) => camera({ title: "Camera", price: 100 + i })));

  const guide = await getResalePriceGuide({ title: "Camera camera", category: "electronics", condition: "Like New" });
  assert.equal(guide.state, "insufficient");
  assert.equal(guide.sampleCount, 0);
  assert.equal(await getDb().collection("products").countDocuments(), 5);
});

test("only exact category/condition and eligible rows count", async () => {
  await clear();
  await seed([
    camera({ title: "Mirrorless camera a", price: 250 }),
    camera({ title: "Mirrorless camera b", price: 260, condition: "Used" }),
    camera({ title: "Mirrorless camera c", price: 270, category: "furniture" }),
    camera({ title: "Mirrorless camera d", price: 280, stock: 0 }),
    camera({ title: "Mirrorless camera e", price: 290, moderationStatus: "pending" }),
    camera({ title: "Mirrorless camera f", price: 300, moderationStatus: "rejected" }),
    camera({ title: "Mirrorless camera g", price: 310, status: "sold" }),
    camera({ title: "microcamera holder", price: 320 }),
  ]);

  const guide = await getResalePriceGuide({ title: "Mirrorless camera", category: "electronics", condition: "Like New" });
  assert.equal(guide.sampleCount, 1);
  assert.equal(guide.state, "insufficient");
});

test("a valid excludeId removes exactly one row", async () => {
  await clear();
  const owned = new ObjectId();
  await seed([
    camera({ _id: owned, title: "Mirrorless camera kit", price: 245 }),
    ...[250, 260, 270, 280].map((price, i) => camera({ title: `Mirrorless camera ${i}`, price })),
  ]);

  const withSelf = await getResalePriceGuide({
    title: "Mirrorless camera kit",
    category: "electronics",
    condition: "Like New",
    excludeId: owned.toString(),
  });
  assert.equal(withSelf.sampleCount, 4);
  assert.equal(withSelf.state, "insufficient");

  const withoutExclusion = await getResalePriceGuide({
    title: "Mirrorless camera kit",
    category: "electronics",
    condition: "Like New",
  });
  assert.equal(withoutExclusion.sampleCount, 5);
  assert.equal(withoutExclusion.state, "ready");
});

test("only the 60 most recent candidates are used", async () => {
  await clear();
  // Oldest first gets the cheapest price, so dropping it is observable.
  await seed(
    Array.from({ length: 61 }, (_, index) =>
      camera({ title: `Mirrorless camera ${index}`, price: 100 + index, slug: `bulk-${index}` })
    )
  );

  const guide = await getResalePriceGuide({ title: "Mirrorless camera", category: "electronics", condition: "Like New" });
  assert.equal(guide.sampleCount, 60);
  // 61 rows at 100..160 dollars; the oldest ($100) falls outside the 60-row window.
  assert.equal(guide.lowCents, 11500);
  assert.equal(guide.suggestedCents, 13050);
  assert.equal(guide.highCents, 14600);
  assert.notEqual(guide.lowCents, 10000);
});

// --- the public endpoint ---------------------------------------------------

const guideKeys = ["currency", "sampleCount", "state", "lowCents", "highCents", "suggestedCents"];

async function seedGuideFixture() {
  await clear();
  const { insertedIds } = await getDb()
    .collection("products")
    .insertMany(
      [24000, 26000, 28000, 32000, 39000].map((cents, index) =>
        camera({
          title: "Used Mirrorless Camera kit",
          slug: `guide-camera-${index}`,
          condition: "Used",
          price: cents / 100,
          views: 7,
        })
      )
    );
  return insertedIds[0];
}

test("GET price-guide returns the six documented keys and exact cents", async () => {
  await seedGuideFixture();

  const { status, body } = await get(
    guideUrl({ title: "Mirrorless Camera", category: "electronics", condition: "Used" })
  );
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body.data).sort(), [...guideKeys].sort());
  assert.deepEqual(body.data, {
    currency: "USD",
    sampleCount: 5,
    state: "ready",
    lowCents: 26000,
    highCents: 32000,
    suggestedCents: 28000,
  });
});

test("GET price-guide with no matching title is insufficient, not an error", async () => {
  await seedGuideFixture();

  const { status, body } = await get(
    guideUrl({ title: "Trombone mouthpiece", category: "electronics", condition: "Used" })
  );
  assert.equal(status, 200);
  assert.equal(body.data.state, "insufficient");
  assert.equal(body.data.sampleCount, 0);
  assert.equal(body.data.suggestedCents, null);
});

test("GET price-guide rejects missing or malformed input", async () => {
  await seedGuideFixture();

  const cases = {
    "missing title": guideUrl({ category: "electronics", condition: "Used" }),
    "invalid condition": guideUrl({ title: "Mirrorless Camera", category: "electronics", condition: "Mint" }),
    "121-character title": guideUrl({ title: "camera ".repeat(18), category: "electronics", condition: "Used" }),
    "repeated title": `/api/products/price-guide?title=a&title=b&category=electronics&condition=Used`,
    // URLSearchParams stringifies arrays with commas, so a real wire-level array is
    // the repeated form; both are asserted above and here deliberately.
    "array title": `/api/products/price-guide?title=${encodeURIComponent("Mirrorless Camera")}&title=Kit&category=electronics&condition=Used`,
    "invalid excludeId": guideUrl({
      title: "Mirrorless Camera",
      category: "electronics",
      condition: "Used",
      excludeId: "not-an-object-id",
    }),
    "empty excludeId": guideUrl({ title: "Mirrorless Camera", category: "electronics", condition: "Used", excludeId: "" }),
    "missing category": guideUrl({ title: "Mirrorless Camera", condition: "Used" }),
  };

  for (const [label, path] of Object.entries(cases)) {
    const { status, body } = await get(path);
    assert.equal(status, 400, `${label} should be 400, got ${status}`);
    assert.equal(body.success, false);
  }
});

test("GET price-guide with a valid excludeId drops that row", async () => {
  const cheapest = await seedGuideFixture();

  const { status, body } = await get(
    guideUrl({
      title: "Mirrorless Camera",
      category: "electronics",
      condition: "Used",
      excludeId: cheapest.toString(),
    })
  );
  assert.equal(status, 200);
  assert.equal(body.data.state, "insufficient");
  assert.equal(body.data.sampleCount, 4);
  assert.equal(body.data.lowCents, null);
});

test("the guide never records a product view", async () => {
  await seedGuideFixture();
  const products = getDb().collection("products");
  const before = await products.find({}, { projection: { views: 1 } }).toArray();

  await get(guideUrl({ title: "Mirrorless Camera", category: "electronics", condition: "Used" }));

  const after = await products.find({}, { projection: { views: 1 } }).toArray();
  assert.deepEqual(after, before);
});

test("the public slug detail route still works", async () => {
  await seedGuideFixture();

  const { status, body } = await get("/api/products/guide-camera-0");
  assert.equal(status, 200);
  assert.equal(body.data.slug, "guide-camera-0");
});