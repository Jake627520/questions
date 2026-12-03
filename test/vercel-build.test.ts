import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  MIGRATE_CONNECT_TIMEOUT_SECONDS,
  MIGRATE_MAX_ATTEMPTS,
  MIGRATE_RETRY_BACKOFF_MS,
  PRISMA_DEFAULT_CONNECT_TIMEOUT_SECONDS,
  isRetryableMigrateFailure,
  resolveMigrateDatabaseUrl,
  runMigrateDeploy,
  shouldRunProductionMigrate,
  withMigrateConnectTimeout,
} from "../scripts/vercel-build.mjs";

const script = path.resolve(__dirname, "../scripts/vercel-build.mjs");

describe("vercel production migrate gate", () => {
  it("migrates only when VERCEL_ENV is exactly production", () => {
    expect(shouldRunProductionMigrate({ VERCEL_ENV: "production" })).toBe(true);
    expect(shouldRunProductionMigrate({ VERCEL_ENV: "preview" })).toBe(false);
    expect(shouldRunProductionMigrate({ VERCEL_ENV: "development" })).toBe(false);
    expect(shouldRunProductionMigrate({})).toBe(false);
    expect(shouldRunProductionMigrate({ VERCEL_ENV: "Production" })).toBe(false);
    expect(shouldRunProductionMigrate({ NODE_ENV: "production" })).toBe(false);
  });

  it("uses an existing non-pooled URL for migrate deploy and otherwise DATABASE_URL", () => {
    expect(resolveMigrateDatabaseUrl({ DATABASE_URL: "postgres://app" })).toEqual({
      source: "DATABASE_URL",
      url: "postgres://app",
    });
    expect(
      resolveMigrateDatabaseUrl({
        DATABASE_URL: "postgres://pooled",
        DIRECT_URL: "postgres://direct",
      }).source
    ).toBe("DIRECT_URL");
    expect(
      resolveMigrateDatabaseUrl({
        DATABASE_URL: "postgres://pooled",
        DIRECT_URL: "   ",
        DATABASE_URL_UNPOOLED: "postgres://unpooled",
      })
    ).toEqual({ source: "DATABASE_URL_UNPOOLED", url: "postgres://unpooled" });
    expect(
      resolveMigrateDatabaseUrl({
        POSTGRES_URL_NON_POOLING: "postgres://nonpooling",
      }).source
    ).toBe("POSTGRES_URL_NON_POOLING");
  });

  it("waits longer than Prisma's default and keeps a timeout that is already long enough", () => {
    expect(PRISMA_DEFAULT_CONNECT_TIMEOUT_SECONDS).toBe(5);
    expect(MIGRATE_CONNECT_TIMEOUT_SECONDS).toBe(30);
    expect(MIGRATE_MAX_ATTEMPTS).toBe(3);
    expect(MIGRATE_RETRY_BACKOFF_MS).toBe(2000);

    const direct = resolveMigrateDatabaseUrl({
      DATABASE_URL: "postgresql://pooled.example/app",
      DIRECT_URL: "postgresql://direct.example/app?sslmode=require",
    });
    expect(withMigrateConnectTimeout(direct.url)).toBe(
      "postgresql://direct.example/app?sslmode=require&connect_timeout=30"
    );
    expect(withMigrateConnectTimeout("postgresql://db.example/app")).toBe(
      "postgresql://db.example/app?connect_timeout=30"
    );
    expect(
      withMigrateConnectTimeout("postgresql://db.example/app?connect_timeout=2&schema=public")
    ).toBe("postgresql://db.example/app?connect_timeout=30&schema=public");
    expect(withMigrateConnectTimeout("postgresql://db.example/app?connect_timeout=60")).toBe(
      "postgresql://db.example/app?connect_timeout=60"
    );
    expect(withMigrateConnectTimeout("postgresql://db.example/app?connect_timeout=0")).toBe(
      "postgresql://db.example/app?connect_timeout=0"
    );
    expect(withMigrateConnectTimeout("postgresql://db.example/app?connect_timeout=abc")).toBe(
      "postgresql://db.example/app?connect_timeout=30"
    );
  });

  it("retries only unreachable-database migrate failures", () => {
    expect(isRetryableMigrateFailure("Error: P1001: Can't reach database server at `h`:`5432`")).toBe(
      true
    );
    expect(
      isRetryableMigrateFailure("Error: P1002\n\nThe database server was reached but timed out.")
    ).toBe(true);
    expect(isRetryableMigrateFailure("Can't reach database server at `h`:`5432`")).toBe(true);
    expect(isRetryableMigrateFailure("Error: P3005\n\nThe database schema is not empty.")).toBe(false);
    expect(isRetryableMigrateFailure("Error: P3018\n\nA migration failed to apply.")).toBe(false);
    expect(isRetryableMigrateFailure("Error: P3009\n\nmigrate found failed migrations")).toBe(false);
    expect(isRetryableMigrateFailure("Error: P1000: Authentication failed against database server")).toBe(
      false
    );
    expect(isRetryableMigrateFailure("Error: P1008 Operations timed out")).toBe(false);
    expect(isRetryableMigrateFailure("Error: P1012\n\nerror validating datasource `db`")).toBe(false);
    expect(isRetryableMigrateFailure("Error: P1017 Server has closed the connection.")).toBe(false);
    expect(isRetryableMigrateFailure("Error: P10010 something else")).toBe(false);
    expect(isRetryableMigrateFailure("")).toBe(false);
  });

  it("retries P1001 a limited number of times and fails other migrate errors immediately", () => {
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    const secretUrl = "postgresql://user:s3cret-password@db.example/survey_db?schema=public";
    const env = { DATABASE_URL: "postgresql://pooled.example/app", VERCEL_ENV: "production" };
    try {
      const unreachable: Array<{ args: string[]; databaseUrl: string | undefined }> = [];
      const sleeps: number[] = [];
      const failed = runMigrateDeploy({
        prismaBin: "prisma",
        env,
        url: secretUrl,
        sleep: (ms) => sleeps.push(ms),
        runCommand: (_bin, args, childEnv) => {
          unreachable.push({ args, databaseUrl: childEnv.DATABASE_URL });
          return {
            status: 1,
            output: "Error: P1001: Can't reach database server at `db.example`:`5432`",
          };
        },
      });
      expect(failed.status).toBe(1);
      expect(unreachable).toHaveLength(3);
      expect(sleeps).toEqual([2000, 2000]);
      expect(unreachable[0].args).toEqual(["migrate", "deploy"]);
      expect(unreachable[0].databaseUrl).toBe(`${secretUrl}&connect_timeout=30`);
      expect(env.DATABASE_URL).toBe("postgresql://pooled.example/app");

      const otherCalls: string[] = [];
      const schemaFailed = runMigrateDeploy({
        prismaBin: "prisma",
        env,
        url: secretUrl,
        sleep: () => {
          throw new Error("schema errors must not wait to retry");
        },
        runCommand: () => {
          otherCalls.push("ran");
          return { status: 1, output: "Error: P3005\n\nThe database schema is not empty." };
        },
      });
      expect(schemaFailed.status).toBe(1);
      expect(otherCalls).toEqual(["ran"]);

      otherCalls.length = 0;
      const migrationFailed = runMigrateDeploy({
        prismaBin: "prisma",
        env,
        url: secretUrl,
        sleep: () => {
          throw new Error("failed migrations must not wait to retry");
        },
        runCommand: () => {
          otherCalls.push("ran");
          return { status: 1, output: "Error: P3018\n\nA migration failed to apply." };
        },
      });
      expect(migrationFailed.status).toBe(1);
      expect(otherCalls).toEqual(["ran"]);

      const attempts: string[] = [];
      const recovered = runMigrateDeploy({
        prismaBin: "prisma",
        env,
        url: "postgresql://db.example/app?connect_timeout=0",
        sleep: () => attempts.push("slept"),
        runCommand: (_bin, _args, childEnv) => {
          attempts.push(childEnv.DATABASE_URL ?? "");
          if (attempts.filter((item) => item.startsWith("postgresql://")).length === 1) {
            return { status: 1, output: "P1002: The database server was reached but timed out." };
          }
          return { status: 0, output: "All migrations have been successfully applied." };
        },
      });
      expect(recovered.status).toBe(0);
      expect(attempts.filter((item) => item === "slept")).toHaveLength(1);
      expect(attempts.filter((item) => item.startsWith("postgresql://"))).toEqual([
        "postgresql://db.example/app?connect_timeout=0",
        "postgresql://db.example/app?connect_timeout=0",
      ]);
    } finally {
      console.log = originalLog;
    }

    const logged = logs.join("\n");
    expect(logged).not.toContain("s3cret-password");
    expect(logged).not.toContain("postgresql://");
    expect(logged).toContain("migrate deploy connect_timeout=30s (Prisma PostgreSQL default is 5s).");
    expect(logged).toContain("connect_timeout=0 (no timeout)");
    expect(logged).toContain("prisma migrate deploy attempt 1/3.");
    expect(logged).toContain("prisma migrate deploy attempt 3/3.");
    expect(logged).toContain("Retrying in 2000ms.");
  });

  it("fails the production build when migrate deploy cannot connect, without db push", () => {
    const env = { ...process.env };
    delete env.DIRECT_URL;
    delete env.DATABASE_URL_UNPOOLED;
    delete env.POSTGRES_URL_NON_POOLING;
    env.VERCEL_ENV = "production";
    env.DATABASE_URL =
      "postgresql://postgres:postgrespassword@127.0.0.1:59999/survey_db?connect_timeout=2";

    const result = spawnSync(process.execPath, [script], {
      cwd: path.resolve(__dirname, ".."),
      env,
      encoding: "utf8",
      timeout: 45000,
    });

    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    const source = readFileSync(script, "utf8");
    expect(result.status).not.toBe(0);
    expect(output).toContain("P1001");
    expect(output).toContain("migrate deploy connect_timeout=30s (Prisma PostgreSQL default is 5s).");
    expect(output.match(/prisma migrate deploy attempt \d+\/3\./g)).toEqual([
      "prisma migrate deploy attempt 1/3.",
      "prisma migrate deploy attempt 2/3.",
      "prisma migrate deploy attempt 3/3.",
    ]);
    expect(output.match(/Retrying in 2000ms\./g)).toHaveLength(2);
    expect(output).toContain("prisma migrate deploy failed");
    expect(output).toContain("previous deployment");
    expect(output).toContain("does not run prisma db push");
    expect(output).not.toContain("Compiled successfully");
    expect(output).not.toContain("Generated Prisma Client");
    expect(output).not.toContain("postgrespassword");
    expect(output).not.toContain("connect_timeout=2");
    expect(source.includes('["migrate", "deploy"]')).toBe(true);
    expect(source.includes('["db", "push"]')).toBe(false);
    expect(source.includes("--accept-data-loss")).toBe(true);
    expect(source.includes('"--accept-data-loss"')).toBe(false);
  }, 60000);

  it("fails a non-connection migrate error on the first attempt", () => {
    const env = { ...process.env };
    delete env.DIRECT_URL;
    delete env.DATABASE_URL_UNPOOLED;
    delete env.POSTGRES_URL_NON_POOLING;
    env.VERCEL_ENV = "production";
    env.DATABASE_URL = "not-a-url";

    const started = Date.now();
    const result = spawnSync(process.execPath, [script], {
      cwd: path.resolve(__dirname, ".."),
      env,
      encoding: "utf8",
      timeout: 20000,
    });
    const elapsed = Date.now() - started;

    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    expect(result.status).not.toBe(0);
    expect(output).toContain("P1012");
    expect(output).not.toContain("P1001");
    expect(output).toContain("prisma migrate deploy attempt 1/3.");
    expect(output).not.toContain("prisma migrate deploy attempt 2/3.");
    expect(output).not.toContain("Retrying in");
    expect(output).toContain("prisma migrate deploy failed");
    expect(output).not.toContain("Compiled successfully");
    expect(output).not.toContain("not-a-url");
    expect(elapsed).toBeLessThan(10000);
  }, 20000);
});
