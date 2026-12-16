import { readFileSync } from "node:fs";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createMigrateChildEnv,
  databaseHostname,
  shouldForceIpv4Resolution,
} from "../scripts/migrate-ipv4.mjs";
import {
  resolveMigrateDatabaseUrl,
  shouldRunProductionMigrate,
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

  it("fails the production build when migrate deploy cannot connect, without db push", () => {
    const env = { ...process.env };
    delete env.DIRECT_URL;
    delete env.DATABASE_URL_UNPOOLED;
    delete env.POSTGRES_URL_NON_POOLING;
    env.VERCEL_ENV = "production";
    env.DATABASE_URL = "postgresql://postgres:postgrespassword@127.0.0.1:59999/survey_db?connect_timeout=2";

    const result = spawnSync(process.execPath, [script], {
      cwd: path.resolve(__dirname, ".."),
      env,
      encoding: "utf8",
      timeout: 25000,
    });

    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    const source = readFileSync(script, "utf8");
    expect(result.status).not.toBe(0);
    expect(output).toContain("P1001");
    expect(output).toContain("prisma migrate deploy failed");
    expect(output).toContain("previous deployment");
    expect(output).toContain("does not run prisma db push");
    expect(output).not.toContain("Compiled successfully");
    expect(source.includes('["migrate", "deploy"]')).toBe(true);
    expect(source.includes('["db", "push"]')).toBe(false);
    expect(output).toContain("numeric address");
  }, 30000);

  it("parses the database host without treating a numeric address as a DNS name", () => {
    const url = "postgresql://app:p%40ssword@[::1]:5432/survey_db?sslmode=require";
    expect(databaseHostname("postgresql://app:p%40ssword@db.example:5432/survey_db?sslmode=require")).toBe(
      "db.example"
    );
    expect(databaseHostname("postgresql://app:secr@t@db.example/survey_db")).toBe("db.example");
    expect(databaseHostname(url)).toBe("::1");
    expect(shouldForceIpv4Resolution("postgresql://app:pw@db.example:5432/survey_db")).toBe(true);
    expect(shouldForceIpv4Resolution("postgresql://app:pw@127.0.0.1:5432/survey_db")).toBe(false);
    expect(shouldForceIpv4Resolution(url)).toBe(false);
    expect(shouldForceIpv4Resolution("postgresql://app:pw@/survey_db?host=/var/run/postgresql")).toBe(false);
  });

  it("keeps the database URL unchanged and does not put it in a compiler failure", () => {
    const url = "postgresql://app:sentinel-secret@db.example:5432/survey_db?sslmode=verify-full";
    const darwin = migrateChildEnv({ OTHER: "1" }, url, { platform: "darwin" });
    expect(darwin.ok).toBe(true);
    expect(darwin.mode).toBe("non-linux");
    expect(darwin.env?.DATABASE_URL).toBe(url);
    expect(darwin.env?.LD_PRELOAD).toBeUndefined();

    const missing = migrateChildEnv({}, url, { compilers: ["missing-cc-binary-xyz"] });
    expect(missing.ok).toBe(false);
    expect(JSON.stringify(missing)).not.toContain("sentinel-secret");
    expect(JSON.stringify(missing)).not.toContain("db.example");
    expect(JSON.stringify(missing)).not.toContain("verify-full");
  });

  it("builds an IPv4 preload and leaves the migrate URL byte-for-byte unchanged", () => {
    const url = "postgresql://app:sentinel-secret@db.example:5432/survey_db?sslmode=verify-full";
    const launch = migrateChildEnv({ PRESERVE: "yes" }, url);
    expect(launch.ok).toBe(true);
    expect(launch.mode).toBe("ipv4");
    expect(launch.env?.DATABASE_URL).toBe(url);
    expect(launch.env?.PRESERVE).toBe("yes");
    expect(launch.env?.LD_PRELOAD).toBeTruthy();
    expect(launch.env?.LD_PRELOAD).not.toContain("sentinel-secret");
    expect(launch.env?.LD_PRELOAD).not.toContain("db.example");
    expect(launch.env?.LD_PRELOAD).not.toContain("sslaccept");

    const preload = readFileSync(path.resolve(__dirname, "../scripts/migrate-ipv4-preload.c"), "utf8");
    const buildSource = readFileSync(script, "utf8");
    expect(preload).toContain("AF_INET");
    expect(preload).not.toContain("neon.tech");
    expect(buildSource).not.toContain("accept_invalid_certs");
    expect(buildSource).not.toContain("NODE_TLS_REJECT_UNAUTHORIZED");
    expect(buildSource).not.toContain("process.env.LD_PRELOAD");
    expect(buildSource).not.toContain('["db", "push"]');
  });

  it("connects the production migrate over IPv4 when the hostname has both address families", async () => {
    const password = "sentinel-secret";
    const families: string[] = [];
    const servers = await listenOnBothFamilies((family) => {
      families.push(family);
    });
    const port = (servers[0].address() as net.AddressInfo).port;
    try {
      const env = migrateEnv(
        `postgresql://postgres:${password}@localhost:${port}/survey_db?connect_timeout=2&sslmode=disable`
      );
      const result = await spawnCollected(process.execPath, [script], env);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.status).not.toBe(0);
      expect(families.length).toBeGreaterThan(0);
      expect(families.every((family) => family === "IPv4")).toBe(true);
      expect(output).toContain("IPv4 only");
      expect(output).toContain("database URL is unchanged");
      expect(output).toContain("P1001");
      expect(output).toContain("does not run prisma db push");
      expect(output).not.toContain(password);
      expect(output).not.toContain("Compiled successfully");
      expect(output).not.toContain("accept_invalid_certs");
    } finally {
      await closeAll(servers);
    }
  }, 30000);

  it("connects the schema engine to IPv6 first for localhost when no preload is set", async () => {
    const families: string[] = [];
    const servers = await listenOnBothFamilies((family) => {
      families.push(family);
    });
    const port = (servers[0].address() as net.AddressInfo).port;
    try {
      const result = await spawnCollected(
        path.resolve(__dirname, "../node_modules/.bin/prisma"),
        ["migrate", "deploy"],
        migrateEnv(
          `postgresql://postgres:sentinel-secret@localhost:${port}/survey_db?connect_timeout=2&sslmode=disable`
        )
      );
      expect(result.status).not.toBe(0);
      expect(families[0]).toBe("IPv6");
      expect(`${result.stdout}\n${result.stderr}`).not.toContain("sentinel-secret");
    } finally {
      await closeAll(servers);
    }
  }, 30000);
});

// The accept callback has to run while Prisma is connecting.
type MigrateChildEnvResult = {
  ok: boolean;
  mode: string;
  detail?: string;
  env?: NodeJS.ProcessEnv;
};

function migrateChildEnv(
  baseEnv: Record<string, string | undefined>,
  databaseUrl: string,
  options?: { platform?: NodeJS.Platform; compilers?: string[] }
): MigrateChildEnvResult {
  return createMigrateChildEnv(baseEnv, databaseUrl, options) as MigrateChildEnvResult;
}

function spawnCollected(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: path.resolve(__dirname, ".."),
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

function migrateEnv(databaseUrl: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, VERCEL_ENV: "production", DATABASE_URL: databaseUrl };
  delete env.DIRECT_URL;
  delete env.DATABASE_URL_UNPOOLED;
  delete env.POSTGRES_URL_NON_POOLING;
  delete env.LD_PRELOAD;
  return env;
}

function listenOnBothFamilies(onConnection: (family: string) => void): Promise<net.Server[]> {
  const accept = (socket: net.Socket) => {
    onConnection(socket.remoteFamily ?? "");
    socket.destroy();
  };
  return new Promise((resolve, reject) => {
    const v4 = net.createServer(accept);
    v4.once("error", reject);
    v4.listen(0, "127.0.0.1", () => {
      const port = (v4.address() as net.AddressInfo).port;
      const v6 = net.createServer(accept);
      v6.once("error", (error) => {
        v4.close(() => reject(error));
      });
      v6.listen(port, "::1", () => resolve([v4, v6]));
    });
  });
}

function closeAll(servers: net.Server[]): Promise<void> {
  return Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        })
    )
  ).then(() => undefined);
}
