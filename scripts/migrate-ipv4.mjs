/**
 * Build-time IPv4 forcing for `prisma migrate deploy`.
 *
 * The schema engine is a separate binary. It resolves DATABASE_URL with
 * getaddrinfo and does not honor Node's DNS result order. On Linux we compile
 * scripts/migrate-ipv4-preload.c and load it only into the migrate process.
 * The connection string is copied through unchanged.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sourcePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "migrate-ipv4-preload.c");

/** @type {{ ok: true, soPath: string } | null} */
let cachedPreload = null;

/**
 * Host from a PostgreSQL URL, without printing or decoding secrets.
 * Returns null when no hostname can be found.
 * @param {string} databaseUrl
 * @returns {string | null}
 */
export function databaseHostname(databaseUrl) {
  if (typeof databaseUrl !== "string") return null;
  const schemeSep = databaseUrl.indexOf("://");
  if (schemeSep === -1) return null;
  let rest = databaseUrl.slice(schemeSep + 3);
  const at = rest.lastIndexOf("@");
  if (at !== -1) rest = rest.slice(at + 1);
  const slash = rest.indexOf("/");
  const question = rest.indexOf("?");
  let end = rest.length;
  if (slash !== -1) end = Math.min(end, slash);
  if (question !== -1) end = Math.min(end, question);
  let hostport = rest.slice(0, end);
  if (!hostport) return null;
  if (hostport.startsWith("[")) {
    const close = hostport.indexOf("]");
    if (close === -1) return null;
    return hostport.slice(1, close);
  }
  const colon = hostport.lastIndexOf(":");
  if (colon !== -1 && /^\d+$/.test(hostport.slice(colon + 1))) {
    hostport = hostport.slice(0, colon);
  }
  return hostport || null;
}

/**
 * DNS names need IPv4 forcing. Numeric hosts already selected a family.
 * @param {string} databaseUrl
 * @returns {boolean}
 */
export function shouldForceIpv4Resolution(databaseUrl) {
  const host = databaseHostname(databaseUrl);
  if (!host) return false;
  return net.isIP(host) === 0;
}

/**
 * @param {Record<string, string | undefined>} baseEnv
 * @param {string} databaseUrl
 * @param {string} soPath
 */
export function childEnvWithIpv4Preload(baseEnv, databaseUrl, soPath) {
  const previous = typeof baseEnv.LD_PRELOAD === "string" ? baseEnv.LD_PRELOAD.trim() : "";
  const ldPreload = previous ? `${soPath}:${previous}` : soPath;
  return { ...baseEnv, DATABASE_URL: databaseUrl, LD_PRELOAD: ldPreload };
}

/**
 * @param {Record<string, string | undefined>} baseEnv
 * @param {string} databaseUrl
 * @param {{ platform?: NodeJS.Platform, compilers?: string[] }} [options]
 * @returns
 *   | { ok: true, mode: "ipv4" | "numeric" | "unparsed" | "non-linux", env: NodeJS.ProcessEnv }
 *   | { ok: false, mode: "error", detail: string }
 */
export function createMigrateChildEnv(baseEnv, databaseUrl, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = { ...baseEnv, DATABASE_URL: databaseUrl };
  if (!shouldForceIpv4Resolution(databaseUrl)) {
    const host = databaseHostname(databaseUrl);
    return { ok: true, mode: host ? "numeric" : "unparsed", env };
  }
  if (platform !== "linux") {
    return { ok: true, mode: "non-linux", env };
  }
  const prepared = prepareIpv4Preload(options);
  if (!prepared.ok) {
    return { ok: false, mode: "error", detail: prepared.detail };
  }
  return {
    ok: true,
    mode: "ipv4",
    env: childEnvWithIpv4Preload(baseEnv, databaseUrl, prepared.soPath),
  };
}

/**
 * @param {{ compilers?: string[] }} [options]
 * @returns {{ ok: true, soPath: string } | { ok: false, detail: string }}
 */
export function prepareIpv4Preload(options = {}) {
  const customCompilers = options.compilers != null;
  if (!customCompilers && cachedPreload) return cachedPreload;
  if (process.platform !== "linux" && !customCompilers) {
    return { ok: false, detail: "IPv4 preload is built on Linux." };
  }
  const compiled = compilePreload(customCompilers ? options.compilers : defaultCompilers());
  if (!compiled.ok) return compiled;
  const probed = probePreload(compiled.soPath);
  if (!probed.ok) return probed;
  const ready = { ok: true, soPath: compiled.soPath };
  if (!customCompilers) cachedPreload = ready;
  return ready;
}

function defaultCompilers() {
  const compilers = [];
  if (typeof process.env.CC === "string" && process.env.CC.trim()) compilers.push(process.env.CC.trim());
  compilers.push("gcc", "cc");
  return [...new Set(compilers)];
}

/**
 * @param {string[] | undefined} compilers
 * @returns {{ ok: true, soPath: string } | { ok: false, detail: string }}
 */
function compilePreload(compilers) {
  if (!fs.existsSync(sourcePath)) {
    return { ok: false, detail: "IPv4 preload source is missing." };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "migrate-ipv4-"));
  const outPath = path.join(dir, "preload.so");
  const failures = [];
  for (const compiler of compilers ?? []) {
    const result = spawnSync(
      compiler,
      ["-shared", "-fPIC", "-O2", "-Wall", "-Wextra", "-o", outPath, sourcePath, "-ldl"],
      { encoding: "utf8" }
    );
    if (result.error) {
      failures.push(result.error.code === "ENOENT" ? `${compiler} not found` : result.error.message);
      continue;
    }
    if (result.status === 0 && fs.existsSync(outPath)) {
      return { ok: true, soPath: outPath };
    }
    const output = `${result.stderr ?? ""}${result.stdout ?? ""}`.trim();
    failures.push(output ? output.slice(0, 500) : `${compiler} exited ${result.status ?? 1}`);
  }
  return {
    ok: false,
    detail: failures.length ? failures.join("\n") : "No C compiler available to build the IPv4 preload library.",
  };
}

/**
 * @param {string} soPath
 * @returns {{ ok: true } | { ok: false, detail: string }}
 */
function probePreload(soPath) {
  const script = `
    const dns = require("node:dns");
    dns.lookup("localhost", { all: true, verbatim: true }, (err, addrs) => {
      if (err || !Array.isArray(addrs) || addrs.length === 0) {
        process.stderr.write("lookup-failed\\n");
        process.exit(2);
      }
      process.stdout.write(addrs.map((addr) => String(addr.family)).join(","));
    });
  `;
  const plain = lookupFamilies(script, undefined);
  const forced = lookupFamilies(script, soPath);
  if (!forced.ok) return forced;
  if (!forced.families.includes("4") || forced.families.some((family) => family !== "4")) {
    return { ok: false, detail: "IPv4 preload did not limit localhost lookups to IPv4." };
  }
  if (plain.ok && plain.families.includes("6") && forced.families.includes("6")) {
    return { ok: false, detail: "IPv4 preload left IPv6 results in place." };
  }
  return { ok: true };
}

/**
 * @param {string} script
 * @param {string | undefined} soPath
 * @returns {{ ok: true, families: string[] } | { ok: false, detail: string }}
 */
function lookupFamilies(script, soPath) {
  const env = { ...process.env };
  // The probe is a tiny DNS lookup. Drop Node's own loader flags so they cannot
  // make the probe fail for a reason unrelated to the preload library.
  delete env.NODE_OPTIONS;
  if (soPath) env.LD_PRELOAD = soPath;
  else delete env.LD_PRELOAD;
  const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", env, timeout: 10000 });
  const stderr = `${result.stderr ?? ""}`;
  if (result.error) {
    return { ok: false, detail: result.error.message };
  }
  if (/cannot be preloaded|GLIBC_|lookup-failed/i.test(stderr) || result.status !== 0) {
    const detail = stderr.trim().slice(0, 500) || `preload probe exited ${result.status ?? 1}`;
    return { ok: false, detail };
  }
  const families = `${result.stdout ?? ""}`.split(",").map((family) => family.trim()).filter(Boolean);
  return { ok: true, families };
}
