// Studio demo runner: a self-contained showcase on the normal dev ports backed by a
// throwaway in-memory MongoDB. It never reads .env for its own settings and never
// touches the Atlas database.
//
// Usage (from re-sell-server):
//   read -rsp 'Local demo password: ' STUDIO_DEMO_PASSWORD; echo; export STUDIO_DEMO_PASSWORD
//   node scripts/run-studio-demo.mjs
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { seedStudioDemo } from "./studioDemoData.mjs";

const SERVER_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLIENT_DIR = path.resolve(SERVER_DIR, "..", "re-sell-client");
const DEMO_DB = "resell_studio_demo";
const CLIENT_PORT = 3000;
const API_PORT = 5000;
const CLIENT_URL = `http://localhost:${CLIENT_PORT}`;
const API_URL = `http://localhost:${API_PORT}`;
const SECRET = randomBytes(32).toString("hex");

const DEMO_ACCOUNTS = [
  { key: "ayesha", name: "Ayesha Rahman", email: "ayesha@studio.test", role: "seller" },
  { key: "marcus", name: "Marcus Lee", email: "marcus@studio.test", role: "seller" },
  { key: "buyer", name: "Studio Buyer", email: "buyer@studio.test", role: "buyer" },
  { key: "admin", name: "Studio Admin", email: "admin@studio.test", role: "buyer" },
];

const children = [];
let mongo;
let fixtureClient;
let shuttingDown = false;

function fail(message) {
  console.error(message);
  process.exitCode = 1;
  return false;
}

// --- pre-flight: settings and ports (nothing is started until these pass) -------

function readSettings() {
  const password = process.env.STUDIO_DEMO_PASSWORD;
  if (!password || password.length < 8) {
    return fail("STUDIO_DEMO_PASSWORD must be set and at least 8 characters (it is never logged).");
  }

  const secretKey = process.env.STUDIO_STRIPE_SECRET_KEY ?? "";
  const publishableKey = process.env.STUDIO_STRIPE_PUBLISHABLE_KEY ?? "";
  const provided = Boolean(secretKey || publishableKey);

  if (provided) {
    if (!secretKey || !publishableKey) {
      return fail("Set both STUDIO_STRIPE_SECRET_KEY and STUDIO_STRIPE_PUBLISHABLE_KEY, or neither.");
    }
    if (!secretKey.startsWith("sk_test_") || !publishableKey.startsWith("pk_test_")) {
      return fail("Studio demo only accepts Stripe test-mode keys (sk_test_ / pk_test_).");
    }
  }

  return { password, secretKey, publishableKey, stripeEnabled: provided };
}

// A port counts as busy if something answers on it, or if a bind is refused. The
// connect test matters on Windows, where a wildcard listener can still allow a
// loopback bind (SO_REUSEADDR), which would let two servers share a port.
function probeConnect(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "localhost" });
    const done = (busy) => {
      socket.destroy();
      resolve(busy);
    };
    socket.setTimeout(700);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

function probeBind(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", (err) => resolve(err.code === "EADDRINUSE"));
    probe.once("listening", () => probe.close(() => resolve(false)));
    probe.listen(port, "localhost");
  });
}

const portInUse = async (port) => (await probeConnect(port)) || (await probeBind(port));

async function assertPortsFree() {
  const busy = [];
  for (const port of [CLIENT_PORT, API_PORT]) {
    if (await portInUse(port)) busy.push(port);
  }
  if (busy.length) {
    // Never terminate anything we did not start.
    console.error(`Port${busy.length > 1 ? "s" : ""} ${busy.join(", ")} already in use. Stop those processes first.`);
    return false;
  }
  return true;
}

// --- child processes -----------------------------------------------------------

function startChild(args, { cwd, env }) {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (data) => process.env.STUDIO_DEMO_VERBOSE && process.stdout.write(data));
  child.stderr.on("data", (data) => process.env.STUDIO_DEMO_VERBOSE && process.stderr.write(data));
  child.on("exit", (code) => {
    if (shuttingDown) return;
    console.error(`A demo process exited unexpectedly (code ${code}).`);
    shutdown(1);
  });
  children.push(child);
  return child;
}

const EXPRESS_ENTRY = `
import { connectDB } from "./src/config/db.js";
import app from "./src/app.js";
await connectDB();
const server = app.listen(Number(process.env.PORT), "localhost", () => console.log("studio api ready"));
const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`;

async function waitForOk(url, { timeoutMs = 90_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (shuttingDown) throw new Error("shutdown requested");
    try {
      const res = await fetch(url);
      if (res.status === 200) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

// --- shutdown ------------------------------------------------------------------

async function killChild(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32") {
    await new Promise((resolve) => {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      killer.on("exit", resolve);
      killer.on("error", resolve);
    });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) await killChild(child);
  await fixtureClient?.close().catch(() => {});
  await mongo?.stop().catch(() => {});
  process.exit(code);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

// --- sign-up -------------------------------------------------------------------

async function signUp({ name, email, role }, password) {
  const res = await fetch(`${CLIENT_URL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: CLIENT_URL },
    body: JSON.stringify({ name, email, password, role }),
  });
  if (!res.ok) throw new Error(`sign-up failed for ${email} (${res.status})`);
}

// --- main ----------------------------------------------------------------------

async function main() {
  const settings = readSettings();
  if (!settings) return;
  if (!(await assertPortsFree())) {
    process.exitCode = 1;
    return;
  }

  if (!settings.stripeEnabled) {
    console.log("Stripe checkout disabled; use matching Stripe test-mode keys to enable it.");
  }

  mongo = await MongoMemoryServer.create();
  const uri = mongo.getUri(DEMO_DB);

  // Explicit values win over any gitignored env file the apps might load.
  const shared = {
    MONGODB_URI: uri,
    BETTER_AUTH_SECRET: SECRET,
    BETTER_AUTH_URL: CLIENT_URL,
    NEXT_PUBLIC_APP_URL: CLIENT_URL,
    CLIENT_URL,
    NEXT_PUBLIC_API_URL: API_URL,
    BETTER_AUTH_JWKS_URL: `${CLIENT_URL}/api/auth/jwks`,
    AUTH_RATE_LIMIT: "off",
    DELIVERY_FEE: "0.99",
    GOOGLE_CLIENT_ID: "",
    GOOGLE_CLIENT_SECRET: "",
    STRIPE_WEBHOOK_SECRET: "",
    BETTER_AUTH_ISSUER: "",
    BETTER_AUTH_AUDIENCE: "",
    STRIPE_SECRET_KEY: settings.secretKey,
    NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: settings.publishableKey,
  };

  const nextBin = path.join(CLIENT_DIR, "node_modules", "next", "dist", "bin", "next");
  startChild([nextBin, "dev", "--hostname", "localhost", "--port", String(CLIENT_PORT)], {
    cwd: CLIENT_DIR,
    env: { ...shared, STUDIO_DEMO: "1" },
  });

  startChild(["--input-type=module", "-e", EXPRESS_ENTRY], {
    cwd: SERVER_DIR,
    env: { ...shared, PORT: String(API_PORT), NODE_ENV: "development" },
  });

  await waitForOk(`${CLIENT_URL}/api/auth/ok`);
  await waitForOk(`${API_URL}/api/health`);

  for (const account of DEMO_ACCOUNTS) await signUp(account, settings.password);

  fixtureClient = new MongoClient(uri);
  await fixtureClient.connect();
  const db = fixtureClient.db(DEMO_DB);
  if (db.databaseName !== DEMO_DB) throw new Error("Refusing to write outside the demo database");

  // Demo profiles, scoped by email.
  await db.collection("user").updateOne(
    { email: "ayesha@studio.test" },
    { $set: { location: "Brooklyn, NY", bio: "Second-hand gear, camera kits and city bikes.", isVerifiedSeller: true } }
  );
  await db.collection("user").updateOne(
    { email: "marcus@studio.test" },
    { $set: { location: "Queens, NY", bio: "Furniture and camera gear, collected in Queens.", isVerifiedSeller: false } }
  );
  // Only the demo admin is escalated, exactly like the legacy seed does.
  await db.collection("user").updateOne({ email: "admin@studio.test" }, { $set: { role: "admin" } });

  const users = await db
    .collection("user")
    .find({ email: { $in: DEMO_ACCOUNTS.map((account) => account.email) } })
    .toArray();
  const byEmail = new Map(users.map((user) => [user.email, user]));
  const accounts = Object.fromEntries(
    DEMO_ACCOUNTS.map((account) => {
      const user = byEmail.get(account.email);
      if (!user?._id) throw new Error(`Missing demo account ${account.email}`);
      return [account.key, user];
    })
  );

  await seedStudioDemo(db, { accounts });

  console.log(`\nStudio demo ready at ${CLIENT_URL}`);
  console.log(`  ${DEMO_ACCOUNTS.map((account) => account.email).join("\n  ")}`);
  console.log("Catalogue, reviews and historical orders are simulated; photos from Unsplash.");
  console.log("Press Ctrl+C to stop and discard the fixtures.\n");

  // Stay alive until interrupted; shutdown() owns the teardown.
  await new Promise(() => {});
}

main().catch(async (error) => {
  console.error(error.message);
  process.exitCode = 1;
  await shutdown(1);
});