// Deterministic showcase fixtures for the isolated Studio demo database.
//
// Deliberately narrow: only `studio-` product slugs, plus fixed ObjectIds for the
// simulated orders and their reviews. Everything is an upsert with `$setOnInsert`, so
// running it twice on the same isolated database never overwrites a real edit and never
// deletes anything. No Stripe imports, calls, payment rows, transaction ids or refunds.

import { ObjectId } from "mongodb";

const DEMO_DB = "resell_studio_demo";

// 24 hex characters, so these are valid ObjectIds and stable across runs.
const oid = (n) => n.toString(16).padStart(24, "0");

const ORDER_IDS = {
  headphones: oid(0x101),
  stool: oid(0x102),
  bike: oid(0x103),
  sneakers: oid(0x104),
};

const REVIEW_IDS = {
  headphones: oid(0x201),
  stool: oid(0x202),
  bike: oid(0x203),
};

// The eight categories already used by the app, each pointed at a local demo photo.
const CATEGORIES = [
  { name: "Electronics", slug: "electronics", icon: "Laptop", image: "camera" },
  { name: "Furniture", slug: "furniture", icon: "Sofa", image: "stool" },
  { name: "Vehicles", slug: "vehicles", icon: "Car", image: "bike" },
  { name: "Fashion", slug: "fashion", icon: "Shirt", image: "sneakers" },
  { name: "Mobile Phones", slug: "mobile-phones", icon: "Smartphone", image: "camera" },
  { name: "Home & Living", slug: "home-living", icon: "House", image: "stool" },
  { name: "Sports", slug: "sports", icon: "Dumbbell", image: "bike" },
  { name: "Books", slug: "books", icon: "BookOpen", image: "stool" },
];

const local = (image) => `/studio/${image}.jpg`;
const disclosure = "Studio demo listing; illustrative photography.";

// Newest first, one minute apart from `now`. `seller` is a key into `accounts`.
const LISTINGS = [
  {
    slug: "wireless-headphones",
    title: "Wireless headphones",
    category: "electronics",
    condition: "Like New",
    price: 75,
    seller: "ayesha",
    image: "headphones",
    rating: 5,
    description: `Over-ear wireless headphones with lightly used ear pads and a charging cable. ${disclosure}`,
  },
  {
    slug: "birch-counter-stool",
    title: "Birch counter stool",
    category: "furniture",
    condition: "Used",
    price: 38,
    seller: "marcus",
    image: "stool",
    rating: 4,
    description: `Solid birch counter stool with a compact footprint and light wear on the seat. ${disclosure}`,
  },
  {
    slug: "suede-sneakers",
    title: "Suede low-top sneakers",
    category: "fashion",
    condition: "Like New",
    price: 62,
    seller: "marcus",
    image: "sneakers",
    description: `Suede low-top sneakers, US size 9, worn twice with the original box. ${disclosure}`,
  },
  {
    slug: "steel-city-bike",
    title: "Steel city bike",
    category: "vehicles",
    condition: "Used",
    price: 195,
    seller: "ayesha",
    image: "bike",
    rating: 4,
    description: `Steel city bike with front and rear brakes and cosmetic wear from city rides. ${disclosure}`,
  },
  {
    slug: "mirrorless-camera-kit",
    title: "Mirrorless camera kit",
    category: "electronics",
    condition: "Like New",
    price: 245,
    seller: "ayesha",
    image: "camera",
    featured: true,
    description: `Mirrorless camera body, standard zoom lens, battery and charger. ${disclosure}`,
  },
  {
    slug: "mirrorless-camera-240",
    title: "Mirrorless camera body and lens",
    category: "electronics",
    condition: "Like New",
    price: 240,
    seller: "marcus",
    image: "camera",
    description: `Mirrorless camera body with the kit lens; shutter count is low. ${disclosure}`,
  },
  {
    slug: "mirrorless-camera-260",
    title: "Mirrorless camera travel kit",
    category: "electronics",
    condition: "Like New",
    price: 260,
    seller: "marcus",
    image: "camera",
    description: `Mirrorless camera travel kit with a padded case and spare battery. ${disclosure}`,
  },
  {
    slug: "mirrorless-camera-280",
    title: "Mirrorless camera starter set",
    category: "electronics",
    condition: "Like New",
    price: 280,
    seller: "ayesha",
    image: "camera",
    description: `Mirrorless camera starter set: body, lens, strap and memory card. ${disclosure}`,
  },
  {
    slug: "mirrorless-camera-320",
    title: "Mirrorless camera with spare lens",
    category: "electronics",
    condition: "Like New",
    price: 320,
    seller: "marcus",
    image: "camera",
    description: `Mirrorless camera with a spare prime lens and both caps. ${disclosure}`,
  },
  {
    slug: "mirrorless-camera-390",
    title: "Mirrorless camera two-lens kit",
    category: "electronics",
    condition: "Like New",
    price: 390,
    seller: "marcus",
    image: "camera",
    description: `Mirrorless camera two-lens kit with a small shoulder bag. ${disclosure}`,
  },
];

const LOCATIONS = { ayesha: "Brooklyn, NY", marcus: "Queens, NY" };

// Delivered orders arrive on the 8th (UTC) of an earlier month; the pending one is "now".
function bucketDate(now, monthsBack) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsBack, 8, 12, 0, 0));
}

const HOUR = 36e5;
const round2 = (n) => Number(n.toFixed(2));

function totalsFor(price) {
  const subtotalCents = Math.round(price * 100);
  const deliveryCents = 99;
  return {
    subtotal: subtotalCents / 100,
    deliveryFee: deliveryCents / 100,
    total: (subtotalCents + deliveryCents) / 100,
  };
}

const DELIVERED_FLOW = ["pending", "paid", "accepted", "processing", "shipped", "delivered"];

function deliveredHistory(createdAt, buyerId, sellerId) {
  return DELIVERED_FLOW.map((status, i) => ({
    status,
    at: new Date(createdAt.getTime() + i * HOUR),
    by: status === "pending" || status === "paid" ? buyerId : sellerId,
  }));
}

/**
 * @param {import('mongodb').Db} db must be the isolated demo database
 * @param {{ accounts: { ayesha: object, marcus: object, buyer: object, admin: object }, now?: Date }} options
 */
export async function seedStudioDemo(db, { accounts, now = new Date() } = {}) {
  if (!db || db.databaseName !== DEMO_DB) {
    throw new Error(`seedStudioDemo refuses to run outside the "${DEMO_DB}" database`);
  }
  for (const key of ["ayesha", "marcus", "buyer", "admin"]) {
    if (!accounts?.[key]?._id) throw new Error(`seedStudioDemo needs a real "${key}" account with an _id`);
  }

  const users = Object.fromEntries(
    Object.entries(accounts).map(([key, user]) => [
      key,
      {
        id: String(user._id),
        name: user.name ?? key,
        email: user.email ?? `${key}@studio.test`,
      },
    ])
  );

  const products = db.collection("products");
  const categories = db.collection("categories");
  const orders = db.collection("orders");
  const reviews = db.collection("reviews");

  // --- categories: existing slugs, local demo photos
  for (const category of CATEGORIES) {
    await categories.updateOne(
      { slug: category.slug },
      {
        $setOnInsert: {
          name: category.name,
          slug: category.slug,
          icon: category.icon,
          image: local(category.image),
          productCount: 0,
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true }
    );
  }

  // --- listings
  for (const [index, listing] of LISTINGS.entries()) {
    const seller = users[listing.seller];
    const createdAt = new Date(now.getTime() - index * 60_000);
    await products.updateOne(
      { slug: `studio-${listing.slug}` },
      {
        $setOnInsert: {
          title: listing.title,
          slug: `studio-${listing.slug}`,
          category: listing.category,
          condition: listing.condition,
          price: listing.price,
          stock: 3,
          images: [local(listing.image)],
          description: listing.description,
          sellerInfo: { userId: seller.id, name: seller.name, email: seller.email },
          location: LOCATIONS[listing.seller],
          status: "available",
          moderationStatus: "approved",
          isFeatured: listing.featured === true,
          views: 0,
          ratingAvg: listing.rating ?? 0,
          ratingCount: listing.rating ? 1 : 0,
          createdAt,
          updatedAt: createdAt,
        },
      },
      { upsert: true }
    );
  }

  const seeded = await products.find({ slug: { $regex: "^studio-" } }, { projection: { slug: 1 } }).toArray();
  const productIdsBySlug = Object.fromEntries(seeded.map((doc) => [doc.slug.replace(/^studio-/, ""), doc._id.toString()]));

  // --- simulated orders
  const orderPlans = [
    { label: "headphones", slug: "wireless-headphones", seller: "ayesha", delivered: 1 },
    { label: "stool", slug: "birch-counter-stool", seller: "marcus", delivered: 2 },
    { label: "bike", slug: "steel-city-bike", seller: "ayesha", delivered: 3 },
    { label: "sneakers", slug: "suede-sneakers", seller: "marcus", delivered: null },
  ];

  for (const plan of orderPlans) {
    const listing = LISTINGS.find((item) => item.slug === plan.slug);
    const seller = users[plan.seller];
    const buyer = users.buyer;
    const createdAt = plan.delivered ? bucketDate(now, plan.delivered) : now;
    const totals = totalsFor(listing.price);
    const isDelivered = plan.delivered !== null;

    await orders.updateOne(
      { _id: new ObjectId(ORDER_IDS[plan.label]) },
      {
        $setOnInsert: {
          buyerInfo: { userId: buyer.id, name: buyer.name, email: buyer.email, phone: "", address: "100 Example Ave, Demo City" },
          sellerInfo: { userId: seller.id, name: seller.name, email: seller.email },
          items: [
            {
              productId: productIdsBySlug[plan.slug],
              title: listing.title,
              price: listing.price,
              quantity: 1,
              image: local(listing.image),
            },
          ],
          subtotal: totals.subtotal,
          deliveryFee: totals.deliveryFee,
          total: round2(totals.total),
          paymentStatus: isDelivered ? "paid" : "pending",
          orderStatus: isDelivered ? "delivered" : "pending",
          transactionId: null,
          deliveryAddress: "100 Example Ave, Demo City",
          statusHistory: isDelivered
            ? deliveredHistory(createdAt, buyer.id, seller.id)
            : [{ status: "pending", at: createdAt, by: buyer.id }],
          isStudioSimulation: true,
          createdAt,
          updatedAt: new Date(createdAt.getTime() + (isDelivered ? 5 * HOUR : 0)),
        },
      },
      { upsert: true }
    );
  }

  // --- reviews for the delivered orders (rating 5, 4, 4)
  const reviewPlans = [
    { label: "headphones", slug: "wireless-headphones", seller: "ayesha", rating: 5, comment: "Sample review: packed carefully and arrived exactly as described." },
    { label: "stool", slug: "birch-counter-stool", seller: "marcus", rating: 4, comment: "Sample review: solid little stool, minor scuffs as shown in the photos." },
    { label: "bike", slug: "steel-city-bike", seller: "ayesha", rating: 4, comment: "Sample review: rides well after a quick tune-up." },
  ];

  for (const plan of reviewPlans) {
    const listing = LISTINGS.find((item) => item.slug === plan.slug);
    const seller = users[plan.seller];
    await reviews.updateOne(
      { _id: new ObjectId(REVIEW_IDS[plan.label]) },
      {
        $setOnInsert: {
          reviewerInfo: { userId: users.buyer.id, name: users.buyer.name },
          sellerId: seller.id,
          productId: productIdsBySlug[plan.slug],
          orderId: ORDER_IDS[plan.label],
          rating: plan.rating,
          comment: plan.comment,
          createdAt: bucketDate(now, orderPlans.find((o) => o.label === plan.label).delivered),
        },
      },
      { upsert: true }
    );
  }

  return {
    productIdsBySlug,
    orderIdsByLabel: { ...ORDER_IDS },
  };
}