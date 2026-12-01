import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Branch-scoped Ignored Build Step.
 *
 * Vercel docs (project-configuration/vercel-json, checked 2026-12-01):
 * ignoreCommand overrides the Project Settings Ignored Build Step.
 * Exit 0 ignores the build. Exit 1 continues it.
 * The canonical example is `git diff --quiet`, which exits 0 when there is
 * nothing to build.
 *
 * This skips only cursor/public-draft-capability-8aff. That branch's Preview
 * would otherwise run new code against the shared production DATABASE_URL
 * before the additive column exists. main and every other branch still build.
 * The script does not read or print database URLs.
 */
export const SKIPPED_PREVIEW_BRANCH = "cursor/public-draft-capability-8aff";

/**
 * @param {string | undefined} ref
 */
export function normalizeGitRef(ref) {
  if (typeof ref !== "string") return "";
  return ref.trim().replace(/^refs\/heads\//, "");
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {0 | 1} 0 skips the Vercel build, 1 continues it.
 */
export function vercelIgnoreExitCode(env = process.env) {
  const ref = normalizeGitRef(env.VERCEL_GIT_COMMIT_REF);
  if (ref === SKIPPED_PREVIEW_BRANCH) return 0;
  return 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  const code = vercelIgnoreExitCode(process.env);
  const ref = normalizeGitRef(process.env.VERCEL_GIT_COMMIT_REF);
  if (code === 0) {
    console.log(`Skipping Vercel build for branch ${ref}.`);
  } else {
    console.log(`Continuing Vercel build for ref=${ref || "unset"}.`);
  }
  process.exit(code);
}
