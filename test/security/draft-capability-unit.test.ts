import { describe, expect, it } from "vitest";
import { ResponseStatus } from "@prisma/client";
import {
  classifyDraftAccess,
  draftCapabilityCookieName,
  generateDraftCapabilityToken,
  hashDraftCapability,
  isDraftCapabilityToken,
} from "@/lib/draft-capability";

describe("draft capability rules", () => {
  const token = generateDraftCapabilityToken();
  const row = {
    surveyId: "survey-a",
    status: ResponseStatus.IN_PROGRESS,
    createdById: null,
    draftCapabilityHash: hashDraftCapability(token),
  };

  it("issues a 256-bit token and stores only its hash", () => {
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(isDraftCapabilityToken(token)).toBe(true);
    expect(hashDraftCapability(token)).toMatch(/^[a-f0-9]{64}$/);
    expect(hashDraftCapability(token)).not.toBe(token);
    expect(draftCapabilityCookieName("public-token")).not.toContain(token);
  });

  it("continues only an anonymous in-progress row with the matching token", () => {
    expect(classifyDraftAccess(row, "survey-a", token)).toBe("continue");
  });

  it("denies a missing token, a wrong token, another survey, a member owner, and a legacy hash", () => {
    expect(classifyDraftAccess(row, "survey-a", null)).toBe("deny");
    expect(classifyDraftAccess(row, "survey-a", "x".repeat(43))).toBe("deny");
    expect(classifyDraftAccess(row, "survey-b", token)).toBe("deny");
    expect(classifyDraftAccess({ ...row, createdById: "member-1" }, "survey-a", token)).toBe("deny");
    expect(classifyDraftAccess({ ...row, draftCapabilityHash: null }, "survey-a", token)).toBe("deny");
    expect(classifyDraftAccess(null, "survey-a", token)).toBe("deny");
  });

  it("does not treat a known response id as a reason to continue", () => {
    expect(classifyDraftAccess({ ...row, draftCapabilityHash: null }, "survey-a", null)).toBe("deny");
  });

  it("marks a matching finalized row as finalized instead of continuable", () => {
    expect(classifyDraftAccess({ ...row, status: ResponseStatus.COMPLETED }, "survey-a", token)).toBe("finalized");
    expect(classifyDraftAccess({ ...row, status: ResponseStatus.EXCLUDED }, "survey-a", token)).toBe("finalized");
  });

  it("still denies a finalized member-owned row on the public classifier", () => {
    expect(
      classifyDraftAccess(
        { ...row, createdById: "member-1", status: ResponseStatus.COMPLETED },
        "survey-a",
        token
      )
    ).toBe("deny");
  });
});
