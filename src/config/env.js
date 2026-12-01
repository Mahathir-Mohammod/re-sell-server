import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(5000),
  CLIENT_URL: z.url().default("http://localhost:3000"),
  MONGODB_URI: z.string().min(1, "MONGODB_URI is required"),
  BETTER_AUTH_JWKS_URL: z.url().default("http://localhost:3000/api/auth/jwks"),
  BETTER_AUTH_ISSUER: z.string().optional(),
  BETTER_AUTH_AUDIENCE: z.string().optional(),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  DELIVERY_FEE: z.coerce.number().min(0).default(0.99),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((i) => `  ${i.path.join(".")}: ${i.message}`)
    .join("\n");
  console.error(`Invalid environment variables:\n${issues}`);
  process.exit(1);
}

// The localhost defaults above are right for dev and tests but never for production.
// Left unset there, the server would start looking healthy and then fail confusingly:
// CORS blocks every browser request and JWKS verification 401s every authed one.
if (parsed.data.NODE_ENV === "production") {
  const problems = [];
  for (const key of ["CLIENT_URL", "BETTER_AUTH_JWKS_URL"]) {
    const value = parsed.data[key];
    if (!process.env[key]) {
      problems.push(`${key} must be set explicitly in production (it silently defaults to localhost)`);
    } else if (/localhost|127\.0\.0\.1/.test(value)) {
      problems.push(`${key} still points at localhost: ${value}`);
    } else if (!value.startsWith("https://")) {
      problems.push(`${key} must be an https URL in production: ${value}`);
    }
  }
  if (problems.length) {
    console.error(`Invalid production configuration:\n${problems.map((p) => `  ${p}`).join("\n")}`);
    process.exit(1);
  }
}

export const env = parsed.data;
export const isProd = env.NODE_ENV === "production";