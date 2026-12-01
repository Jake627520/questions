import { describe, expect, it } from "vitest";
import { vercelIgnoreExitCode } from "../scripts/vercel-ignore-build.mjs";

describe("branch-scoped Vercel ignore command", () => {
  it("skips only this feature branch, with exit 0 meaning ignore", () => {
    expect(vercelIgnoreExitCode({ VERCEL_GIT_COMMIT_REF: "cursor/public-draft-capability-8aff" })).toBe(0);
    expect(
      vercelIgnoreExitCode({
        VERCEL_GIT_COMMIT_REF: "refs/heads/cursor/public-draft-capability-8aff",
        VERCEL_ENV: "preview",
      })
    ).toBe(0);
  });

  it("still builds main, other previews, and an unknown ref", () => {
    expect(vercelIgnoreExitCode({ VERCEL_GIT_COMMIT_REF: "main", VERCEL_ENV: "production" })).toBe(1);
    expect(vercelIgnoreExitCode({ VERCEL_GIT_COMMIT_REF: "main", VERCEL_ENV: "preview" })).toBe(1);
    expect(vercelIgnoreExitCode({ VERCEL_GIT_COMMIT_REF: "cursor/some-other-branch-8aff", VERCEL_ENV: "preview" })).toBe(1);
    expect(vercelIgnoreExitCode({})).toBe(1);
    expect(vercelIgnoreExitCode({ VERCEL_ENV: "preview" })).toBe(1);
  });
});
