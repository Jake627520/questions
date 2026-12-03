/**
 * Vercel build entry.
 *
 * `prisma migrate deploy` runs only when VERCEL_ENV is exactly "production",
 * and it runs before `next build`. Preview builds often share the production
 * DATABASE_URL; migrating from a preview would rename sessions.token while
 * the live deployment still expects that column.
 *
 * Local `npm run build`, CI, and Docker leave VERCEL_ENV unset, so they do
 * not migrate. Opt in with VERCEL_ENV=production.
 *
 * Production migrate raises Prisma's 5 second PostgreSQL connect_timeout.
 * The Vercel build region is not the Neon region, and that default has
 * failed with P1001 while the database was already active. P1001 and P1002
 * are retried a few times. Other migrate errors fail on the first attempt.
 *
 * A failed migrate deploy exits non-zero. There is no `db push` fallback and
 * no `--accept-data-loss`. Vercel then keeps the previous deployment.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Non-pooled URLs already present in the environment. Schema has no directUrl. */
export const DIRECT_URL_KEYS = [
  "DIRECT_URL",
  "DATABASE_URL_UNPOOLED",
  "POSTGRES_URL_NON_POOLING",
];

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function shouldRunProductionMigrate(env = process.env) {
  return env.VERCEL_ENV === "production";
}

/**
 * Prisma reads DATABASE_URL only (no directUrl in schema.prisma).
 * When a non-pooled URL is already set, migrate deploy uses that and the
 * Next build keeps the original DATABASE_URL.
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ source: string, url: string }}
 */
export function resolveMigrateDatabaseUrl(env = process.env) {
  for (const key of DIRECT_URL_KEYS) {
    const value = env[key];
    if (typeof value === "string" && value.trim() !== "") {
      return { source: key, url: value };
    }
  }
  const url = env.DATABASE_URL;
  return { source: "DATABASE_URL", url: typeof url === "string" ? url : "" };
}

/** Prisma's PostgreSQL connector default, in seconds. */
export const PRISMA_DEFAULT_CONNECT_TIMEOUT_SECONDS = 5;

/**
 * Seconds production migrate waits for a new connection.
 * Longer than Prisma's default: builds have failed at that default with P1001.
 */
export const MIGRATE_CONNECT_TIMEOUT_SECONDS = 30;

/** Total attempts: the first try plus two retries. */
export const MIGRATE_MAX_ATTEMPTS = 3;

/** Pause between unreachable-database retries. */
export const MIGRATE_RETRY_BACKOFF_MS = 2000;

const CONNECT_TIMEOUT_PARAM = /[?&]connect_timeout=([^&]*)/;

/**
 * @param {string} raw
 * @returns {number | null}
 */
function parseConnectTimeoutSeconds(raw) {
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * Prisma reads `connect_timeout` (seconds) from the connection URL.
 * `0` means no timeout. A value already at least as long as `seconds` is kept.
 * The rest of the URL, including userinfo, is left unchanged and is not logged.
 * @param {string} url
 * @param {number} [seconds]
 * @returns {string}
 */
export function withMigrateConnectTimeout(url, seconds = MIGRATE_CONNECT_TIMEOUT_SECONDS) {
  if (typeof url !== "string" || url === "") return url;
  const match = url.match(CONNECT_TIMEOUT_PARAM);
  if (match) {
    const current = parseConnectTimeoutSeconds(match[1]);
    if (current === 0 || (current !== null && current >= seconds)) return url;
    return url.replace(/([?&]connect_timeout=)[^&]*/g, `$1${seconds}`);
  }
  const separator = url.endsWith("?") || url.endsWith("&") ? "" : url.includes("?") ? "&" : "?";
  return `${url}${separator}connect_timeout=${seconds}`;
}

/**
 * @param {string} url
 * @param {number} fallbackSeconds
 * @returns {string}
 */
function describeConnectTimeout(url, fallbackSeconds) {
  const match = url.match(CONNECT_TIMEOUT_PARAM);
  const seconds = match ? parseConnectTimeoutSeconds(match[1]) : null;
  if (seconds === 0) return "0 (no timeout)";
  if (seconds === null) return `${fallbackSeconds}s`;
  return `${seconds}s`;
}

/**
 * P1001 is "can't reach database server". P1002 is the sibling timeout
 * after the server is reached. Other Prisma errors (auth, schema, failed
 * migrations) are not retried.
 * @param {string} output
 * @returns {boolean}
 */
export function isRetryableMigrateFailure(output) {
  const text = String(output ?? "");
  if (/\bP1001\b/.test(text) || /\bP1002\b/.test(text)) return true;
  return text.includes("Can't reach database server");
}

/**
 * @param {number} ms
 */
function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * @param {{
 *   runCommand: (bin: string, args: string[], env: Record<string, string | undefined>, capture: boolean) => { status: number, output: string },
 *   prismaBin: string,
 *   env: Record<string, string | undefined>,
 *   url: string,
 *   sleep?: (ms: number) => void,
 * }} options
 * @returns {{ status: number, output: string }}
 */
export function runMigrateDeploy(options) {
  const { runCommand, prismaBin, env, url, sleep = sleepMs } = options;
  const migrateUrl = withMigrateConnectTimeout(url);
  const migrateEnv = { ...env, DATABASE_URL: migrateUrl };
  console.log(
    `migrate deploy connect_timeout=${describeConnectTimeout(migrateUrl, MIGRATE_CONNECT_TIMEOUT_SECONDS)} (Prisma PostgreSQL default is ${PRISMA_DEFAULT_CONNECT_TIMEOUT_SECONDS}s).`
  );

  let last = { status: 1, output: "" };
  for (let attempt = 1; attempt <= MIGRATE_MAX_ATTEMPTS; attempt++) {
    console.log(`prisma migrate deploy attempt ${attempt}/${MIGRATE_MAX_ATTEMPTS}.`);
    last = runCommand(prismaBin, ["migrate", "deploy"], migrateEnv, true);
    if (last.status === 0) return last;
    if (attempt === MIGRATE_MAX_ATTEMPTS || !isRetryableMigrateFailure(last.output)) return last;
    console.log(
      `Database unreachable during prisma migrate deploy. Retrying in ${MIGRATE_RETRY_BACKOFF_MS}ms.`
    );
    sleep(MIGRATE_RETRY_BACKOFF_MS);
  }
  return last;
}

function run(bin, args, env, capture) {
  const result = spawnSync(bin, args, {
    cwd: root,
    env,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  if (capture) {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
  }
  if (result.error) {
    console.error(result.error.message);
    return { status: 1, output: `${result.error.message}` };
  }
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  return { status: result.status === 0 ? 0 : result.status ?? 1, output };
}

function main() {
  const env = process.env;

  if (shouldRunProductionMigrate(env)) {
    const { source, url } = resolveMigrateDatabaseUrl(env);
    console.log("VERCEL_ENV=production: running prisma migrate deploy before next build.");
    console.log(
      "If 20261110120000_hash_session_tokens is pending, it deletes every session. Users must sign in again."
    );
    console.log(`migrate deploy connection source: ${source} (value not printed).`);
    if (source === "DATABASE_URL") {
      console.log(
        "schema.prisma has no directUrl, so Prisma does not read DIRECT_URL unless this script finds DIRECT_URL, DATABASE_URL_UNPOOLED, or POSTGRES_URL_NON_POOLING."
      );
      console.log(
        "A Neon pooler URL cannot take Prisma's advisory lock. If migrate deploy fails for that reason, point one of those variables at the direct Neon host. This build will not fall back to db push."
      );
    } else {
      console.log(
        "Next build still uses DATABASE_URL. Only the migrate deploy process uses the non-pooled URL."
      );
    }

    if (!url.trim()) {
      console.error("Refusing to migrate: database URL is empty. Build failed.");
      process.exit(1);
    }

    const prismaBin = path.join(root, "node_modules", ".bin", "prisma");
    const migrated = runMigrateDeploy({
      runCommand: run,
      prismaBin,
      env,
      url,
    });
    if (migrated.status !== 0) {
      console.error(
        "prisma migrate deploy failed. Stopping the build so Vercel keeps the previous deployment."
      );
      console.error("This script does not run prisma db push and does not pass --accept-data-loss.");
      if (migrated.output.includes("P3005")) {
        console.error(
          "P3005: the database is not empty and has no Prisma migration history (typical of prisma db push)."
        );
        console.error(
          "Do not mark 20261110120000_hash_session_tokens as applied. Baseline only migrations already present in the live schema, then redeploy. See the README deploy section."
        );
      }
      process.exit(migrated.status || 1);
    }
  } else {
    console.log(
      `Skipping prisma migrate deploy (VERCEL_ENV=${env.VERCEL_ENV ?? "unset"}). Migrations run only when VERCEL_ENV is exactly "production".`
    );
  }

  const prismaBin = path.join(root, "node_modules", ".bin", "prisma");
  const nextBin = path.join(root, "node_modules", ".bin", "next");
  const generated = run(prismaBin, ["generate"], env);
  if (generated.status !== 0) process.exit(generated.status || 1);
  const built = run(nextBin, ["build"], env);
  if (built.status !== 0) process.exit(built.status || 1);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main();
}
