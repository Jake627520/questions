import crypto from "crypto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import {
  createSession,
  generatePublicToken,
  hashPassword,
  SESSION_COOKIE_NAME,
} from "@/lib/auth";
import { ResponseStatus, Role, SurveyStatus } from "@prisma/client";
import { POST as memberDraftPOST } from "@/app/api/surveys/[id]/draft/route";
import { POST as memberSubmitPOST } from "@/app/api/surveys/[id]/submit/route";
import { POST as publicDraftPOST } from "@/app/api/public/surveys/[publicToken]/draft/route";
import { GET as publicDraftGET } from "@/app/api/public/surveys/[publicToken]/draft/[responseId]/route";
import { POST as publicSubmitPOST } from "@/app/api/public/surveys/[publicToken]/submit/route";

/**
 * 知道問卷連結與別人的 responseId 不得讀取、覆寫、認領或提交該草稿。
 * 匿名續答必須出示建立時核發、且資料庫只存雜湊的高熵能力。
 */
describe("public draft capability", () => {
  const orgId = "pdc-org";
  const emailPrefix = "pdc-";
  let survey: { id: string; publicToken: string };
  let otherSurvey: { id: string; publicToken: string };
  let closedSurvey: { id: string; publicToken: string };
  let questionId: string;
  const tokens: Record<string, string> = {};
  const userIds: Record<string, string> = {};

  async function cleanup() {
    await db.answerChoice.deleteMany({
      where: { answer: { response: { survey: { organizationId: orgId } } } },
    });
    await db.answer.deleteMany({ where: { response: { survey: { organizationId: orgId } } } });
    await db.response.deleteMany({ where: { survey: { organizationId: orgId } } });
    await db.choice.deleteMany({ where: { question: { survey: { organizationId: orgId } } } });
    await db.question.deleteMany({ where: { survey: { organizationId: orgId } } });
    await db.survey.deleteMany({ where: { organizationId: orgId } });
    await db.membership.deleteMany({ where: { organizationId: orgId } });
    await db.session.deleteMany({ where: { user: { email: { startsWith: emailPrefix } } } });
    await db.user.deleteMany({ where: { email: { startsWith: emailPrefix } } });
    await db.organization.deleteMany({ where: { id: orgId } });
  }

  beforeEach(async () => {
    await cleanup();
    await db.organization.create({ data: { id: orgId, name: "PDC Org", slug: "pdc-org" } });
    const passwordHash = await hashPassword("PdcTestOnly!");
    for (const [name, role] of [
      ["owner", Role.OWNER],
      ["editor", Role.EDITOR],
      ["viewer", Role.VIEWER],
    ] as const) {
      const user = await db.user.create({
        data: {
          email: `${emailPrefix}${name}@example.com`,
          name,
          passwordHash,
          memberships: { create: { organizationId: orgId, role } },
        },
      });
      userIds[name] = user.id;
      tokens[name] = (await createSession(user.id)).token;
    }

    const created = await db.survey.create({
      data: {
        title: "合成公開問卷",
        organizationId: orgId,
        createdById: userIds.owner,
        status: SurveyStatus.PUBLISHED,
        publicToken: generatePublicToken(),
        questions: {
          create: [{ code: "Q1", title: "意見", questionType: "text", orderNum: 1, required: false }],
        },
      },
      include: { questions: true },
    });
    survey = { id: created.id, publicToken: created.publicToken! };
    questionId = created.questions[0].id;

    const other = await db.survey.create({
      data: {
        title: "另一份合成問卷",
        organizationId: orgId,
        createdById: userIds.owner,
        status: SurveyStatus.PUBLISHED,
        publicToken: generatePublicToken(),
        questions: {
          create: [{ code: "Q1", title: "其他", questionType: "text", orderNum: 1, required: false }],
        },
      },
    });
    otherSurvey = { id: other.id, publicToken: other.publicToken! };

    const closed = await db.survey.create({
      data: {
        title: "已關閉問卷",
        organizationId: orgId,
        createdById: userIds.owner,
        status: SurveyStatus.CLOSED,
        publicToken: generatePublicToken(),
        questions: {
          create: [{ code: "Q1", title: "關閉", questionType: "text", orderNum: 1, required: false }],
        },
      },
    });
    closedSurvey = { id: closed.id, publicToken: closed.publicToken! };
  });

  afterEach(async () => {
    await cleanup();
  });

  function readSetCookies(res: Response): string[] {
    if (typeof res.headers.getSetCookie === "function") return res.headers.getSetCookie();
    const raw = res.headers.get("set-cookie");
    return raw ? [raw] : [];
  }

  function capabilityCookie(res: Response, publicToken: string): string | null {
    const path = `/api/public/surveys/${publicToken}`;
    const found = readSetCookies(res).find((cookie) => cookie.includes(`Path=${path}`));
    if (!found) return null;
    const pair = found.split(";")[0];
    const value = pair.slice(pair.indexOf("=") + 1);
    if (!value || value.length < 40) return null;
    return pair;
  }

  function cookieValue(pair: string): string {
    return pair.slice(pair.indexOf("=") + 1);
  }

  function jsonReq(url: string, body: unknown, cookie?: string, extra: Record<string, string> = {}) {
    return new NextRequest(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(cookie ? { Cookie: cookie } : {}),
        ...extra,
      },
      body: JSON.stringify(body),
    });
  }

  function getReq(url: string, cookie?: string, extra: Record<string, string> = {}) {
    return new NextRequest(url, {
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...extra,
      },
    });
  }

  function memberReq(url: string, body: unknown, sessionToken: string) {
    return jsonReq(url, body, `${SESSION_COOKIE_NAME}=${sessionToken}`);
  }

  async function rawValues(responseId: string): Promise<string[]> {
    const answers = await db.answer.findMany({ where: { responseId } });
    return answers.map((answer) => answer.rawValue);
  }

  async function seedDraft(options: {
    surveyId: string;
    status?: ResponseStatus;
    createdById?: string | null;
    rawValue?: string;
  }) {
    return db.response.create({
      data: {
        surveyId: options.surveyId,
        status: options.status ?? ResponseStatus.IN_PROGRESS,
        createdById: options.createdById ?? null,
        submittedAt: options.status && options.status !== ResponseStatus.IN_PROGRESS ? new Date() : null,
        excludedReason: options.status === ResponseStatus.EXCLUDED ? "合成排除" : null,
        answers: {
          create: {
            questionId,
            rawValue: JSON.stringify(options.rawValue ?? "respondent-a-answer"),
          },
        },
      },
    });
  }

  async function publicGet(publicToken: string, responseId: string, cookie?: string, extra?: Record<string, string>) {
    return publicDraftGET(
      getReq(`http://localhost/api/public/surveys/${publicToken}/draft/${responseId}`, cookie, extra),
      { params: Promise.resolve({ publicToken, responseId }) }
    );
  }

  async function publicSave(publicToken: string, body: unknown, cookie?: string, extra?: Record<string, string>) {
    return publicDraftPOST(
      jsonReq(`http://localhost/api/public/surveys/${publicToken}/draft`, body, cookie, extra),
      { params: Promise.resolve({ publicToken }) }
    );
  }

  async function publicSubmit(publicToken: string, body: unknown, cookie?: string, extra?: Record<string, string>) {
    return publicSubmitPOST(
      jsonReq(`http://localhost/api/public/surveys/${publicToken}/submit`, body, cookie, extra),
      { params: Promise.resolve({ publicToken }) }
    );
  }

  it("attacker B knowing A's responseId cannot read, replace, claim, or submit the draft", async () => {
    const draft = await seedDraft({ surveyId: survey.id, rawValue: "respondent-a-answer" });
    const stolenBody = {
      responseId: draft.id,
      answers: [{ questionCode: "Q1", rawValue: "attacker-b-overwrite" }],
    };

    const read = await publicGet(survey.publicToken, draft.id);
    expect(read.status).toBe(404);
    expect(JSON.stringify(await read.json())).not.toContain("respondent-a-answer");

    const replace = await publicSave(survey.publicToken, stolenBody);
    expect(replace.status).toBe(404);
    expect(await rawValues(draft.id)).toEqual([JSON.stringify("respondent-a-answer")]);

    const submit = await publicSubmit(survey.publicToken, stolenBody);
    expect(submit.status).toBe(404);
    const after = await db.response.findUnique({ where: { id: draft.id } });
    expect(after?.status).toBe(ResponseStatus.IN_PROGRESS);
    expect(await rawValues(draft.id)).toEqual([JSON.stringify("respondent-a-answer")]);
    expect(readSetCookies(read).join(" ")).not.toContain("sdc_");
    expect(readSetCookies(replace).join(" ")).not.toContain("sdc_");
    expect(readSetCookies(submit).join(" ")).not.toContain("sdc_");
  });

  it("does not mint a capability for a legacy draft when only the old responseId is known", async () => {
    const legacy = await seedDraft({ surveyId: survey.id, rawValue: "legacy-answer" });
    const beforeCount = await db.response.count({ where: { surveyId: survey.id } });

    const save = await publicSave(survey.publicToken, {
      responseId: legacy.id,
      answers: [{ questionCode: "Q1", rawValue: "minted-by-attacker" }],
    });

    expect(save.status).toBe(404);
    expect(capabilityCookie(save, survey.publicToken)).toBeNull();
    expect(await db.response.count({ where: { surveyId: survey.id } })).toBe(beforeCount);
    expect(await rawValues(legacy.id)).toEqual([JSON.stringify("legacy-answer")]);
    const rows = await db.$queryRaw<Array<{ draft_capability_hash: string | null }>>`
      SELECT draft_capability_hash FROM responses WHERE id = ${legacy.id}
    `;
    expect(rows[0]?.draft_capability_hash).toBeNull();
  });

  it("rejects a missing, wrong, query, header, or body token without writing", async () => {
    const draft = await seedDraft({ surveyId: survey.id, rawValue: "kept-answer" });
    const responses = await Promise.all([
      publicGet(survey.publicToken, draft.id),
      publicGet(survey.publicToken, draft.id, "sdc_wrong=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
      publicGet(survey.publicToken, draft.id, undefined, {
        "x-draft-token": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      }),
      publicDraftGET(
        new NextRequest(
          `http://localhost/api/public/surveys/${survey.publicToken}/draft/${draft.id}?draftToken=ccccccccccccccccccccccccccccccccccccccccccc`
        ),
        { params: Promise.resolve({ publicToken: survey.publicToken, responseId: draft.id }) }
      ),
      publicSave(survey.publicToken, {
        responseId: draft.id,
        draftToken: "ddddddddddddddddddddddddddddddddddddddddddd",
        answers: [{ questionCode: "Q1", rawValue: "nope" }],
      }),
    ]);
    for (const res of responses) expect(res.status).toBe(404);
    expect(await rawValues(draft.id)).toEqual([JSON.stringify("kept-answer")]);
  });

  it("keeps member-owned drafts on the member route for the owner and EDITOR only", async () => {
    const created = await memberDraftPOST(
      memberReq(
        `http://localhost/api/surveys/${survey.id}/draft`,
        { answers: [{ questionCode: "Q1", rawValue: "member-secret" }] },
        tokens.owner
      ),
      { params: Promise.resolve({ id: survey.id }) }
    );
    expect(created.status).toBe(200);
    const { responseId } = await created.json();

    const publicRead = await publicGet(survey.publicToken, responseId);
    const publicReplace = await publicSave(survey.publicToken, {
      responseId,
      answers: [{ questionCode: "Q1", rawValue: "public-overwrite" }],
    });
    const publicClaim = await publicSubmit(survey.publicToken, {
      responseId,
      answers: [{ questionCode: "Q1", rawValue: "public-submit" }],
    });
    const viewerBypass = await publicSave(
      survey.publicToken,
      { responseId, answers: [{ questionCode: "Q1", rawValue: "viewer-bypass" }] },
      `${SESSION_COOKIE_NAME}=${tokens.viewer}`
    );
    const ownerOnPublic = await publicSave(
      survey.publicToken,
      { responseId, answers: [{ questionCode: "Q1", rawValue: "owner-on-public" }] },
      `${SESSION_COOKIE_NAME}=${tokens.owner}`
    );

    for (const res of [publicRead, publicReplace, publicClaim, viewerBypass, ownerOnPublic]) {
      expect(res.status).toBe(404);
    }
    expect(await rawValues(responseId)).toEqual([JSON.stringify("member-secret")]);

    const viewer = await memberDraftPOST(
      memberReq(
        `http://localhost/api/surveys/${survey.id}/draft`,
        { responseId, answers: [{ questionCode: "Q1", rawValue: "viewer-edit" }] },
        tokens.viewer
      ),
      { params: Promise.resolve({ id: survey.id }) }
    );
    expect(viewer.status).toBe(403);
    expect(await rawValues(responseId)).toEqual([JSON.stringify("member-secret")]);

    const editor = await memberDraftPOST(
      memberReq(
        `http://localhost/api/surveys/${survey.id}/draft`,
        { responseId, answers: [{ questionCode: "Q1", rawValue: "editor-edit" }] },
        tokens.editor
      ),
      { params: Promise.resolve({ id: survey.id }) }
    );
    expect(editor.status).toBe(200);

    const ownerSubmit = await memberSubmitPOST(
      memberReq(
        `http://localhost/api/surveys/${survey.id}/submit`,
        { responseId, answers: [{ questionCode: "Q1", rawValue: "owner-submit" }] },
        tokens.owner
      ),
      { params: Promise.resolve({ id: survey.id }) }
    );
    expect(ownerSubmit.status).toBe(200);
    const finished = await db.response.findUnique({ where: { id: responseId } });
    expect(finished?.status).toBe(ResponseStatus.COMPLETED);
    expect(finished?.createdById).toBe(userIds.owner);
  });

  it("lets the anonymous holder continue with the issued cookie and nobody else", async () => {
    const created = await publicSave(survey.publicToken, {
      answers: [{ questionCode: "Q1", rawValue: "first-answer" }],
    });
    expect(created.status).toBe(200);
    const createdBody = await created.json();
    const responseId = createdBody.responseId as string;
    const pair = capabilityCookie(created, survey.publicToken);
    expect(pair).toBeTruthy();
    const rawToken = cookieValue(pair!);
    const setCookie = readSetCookies(created).find((cookie) => cookie.includes(rawToken))!;
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie.toLowerCase()).toContain("samesite=lax");
    expect(setCookie).toContain(`Path=/api/public/surveys/${survey.publicToken}`);
    expect(JSON.stringify(createdBody)).not.toContain(rawToken);
    expect(createdBody.draftToken).toBeUndefined();
    expect(createdBody.draftCapabilityHash).toBeUndefined();

    const requestUrl = `http://localhost/api/public/surveys/${survey.publicToken}/draft/${responseId}`;
    expect(requestUrl).not.toContain(rawToken);

    const wrongPair = `${pair!.slice(0, pair!.indexOf("="))}=${"x".repeat(43)}`;
    const wrongRead = await publicGet(survey.publicToken, responseId, wrongPair);
    const wrongSave = await publicSave(
      survey.publicToken,
      { responseId, answers: [{ questionCode: "Q1", rawValue: "wrong-token-write" }] },
      wrongPair
    );
    expect(wrongRead.status).toBe(404);
    expect(wrongSave.status).toBe(404);

    const holderRead = await publicGet(survey.publicToken, responseId, pair!);
    expect(holderRead.status).toBe(200);
    const holderBody = await holderRead.json();
    expect(holderBody.answers[0].rawValue).toBe("first-answer");
    expect(JSON.stringify(holderBody)).not.toContain(rawToken);
    expect(readSetCookies(holderRead)).toHaveLength(0);

    const holderSave = await publicSave(
      survey.publicToken,
      { responseId, answers: [{ questionCode: "Q1", rawValue: "second-answer" }] },
      pair!
    );
    expect(holderSave.status).toBe(200);
    expect(await rawValues(responseId)).toEqual([JSON.stringify("second-answer")]);

    const rows = await db.$queryRaw<Array<{ draft_capability_hash: string | null; created_by_id: string | null }>>`
      SELECT draft_capability_hash, created_by_id FROM responses WHERE id = ${responseId}
    `;
    const expectedHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    expect(rows[0]?.draft_capability_hash).toBe(expectedHash);
    expect(rows[0]?.draft_capability_hash).not.toBe(rawToken);
    expect(rows[0]?.created_by_id).toBeNull();

    const otherCreated = await publicSave(otherSurvey.publicToken, {
      answers: [{ questionCode: "Q1", rawValue: "other-draft" }],
    });
    const otherBody = await otherCreated.json();
    const otherCookie = capabilityCookie(otherCreated, otherSurvey.publicToken);
    expect(otherCookie).toBeTruthy();
    const transplanted = `${otherCookie!.slice(0, otherCookie!.indexOf("="))}=${rawToken}`;
    const transplantedRead = await publicGet(otherSurvey.publicToken, otherBody.responseId, transplanted);
    expect(transplantedRead.status).toBe(404);
    expect(await rawValues(otherBody.responseId)).toEqual([JSON.stringify("other-draft")]);

    const crossRead = await publicGet(survey.publicToken, responseId, otherCookie!);
    const crossSave = await publicSave(
      otherSurvey.publicToken,
      { responseId, answers: [{ questionCode: "Q1", rawValue: "cross-write" }] },
      pair!
    );
    expect(crossRead.status).toBe(404);
    expect(crossSave.status).toBe(404);
    expect(await rawValues(responseId)).toEqual([JSON.stringify("second-answer")]);

    const submitted = await publicSubmit(
      survey.publicToken,
      { responseId, answers: [{ questionCode: "Q1", rawValue: "final-answer" }] },
      pair!
    );
    expect(submitted.status).toBe(200);
    const done = await db.response.findUnique({ where: { id: responseId } });
    expect(done?.status).toBe(ResponseStatus.COMPLETED);
    expect(await rawValues(responseId)).toEqual([JSON.stringify("final-answer")]);

    const readAgain = await publicGet(survey.publicToken, responseId, pair!);
    expect(readAgain.status).toBe(400);
    const saveAgain = await publicSave(
      survey.publicToken,
      { responseId, answers: [{ questionCode: "Q1", rawValue: "reopen" }] },
      pair!
    );
    const submitAgain = await publicSubmit(
      survey.publicToken,
      { responseId, answers: [{ questionCode: "Q1", rawValue: "reopen" }] },
      pair!
    );
    expect(saveAgain.status).toBe(409);
    expect(submitAgain.status).toBe(409);
    expect(await rawValues(responseId)).toEqual([JSON.stringify("final-answer")]);
    expect((await db.response.findUnique({ where: { id: responseId } }))?.status).toBe(ResponseStatus.COMPLETED);
  });

  it("still rejects finalized and cross-survey rows, and still accepts a brand-new submission", async () => {
    const completed = await seedDraft({
      surveyId: survey.id,
      status: ResponseStatus.COMPLETED,
      rawValue: "completed-answer",
    });
    const excluded = await seedDraft({
      surveyId: survey.id,
      status: ResponseStatus.EXCLUDED,
      rawValue: "excluded-answer",
    });
    const foreign = await seedDraft({ surveyId: otherSurvey.id, rawValue: "foreign-answer" });

    const completedSave = await publicSave(survey.publicToken, {
      responseId: completed.id,
      answers: [],
    });
    const excludedSubmit = await publicSubmit(survey.publicToken, {
      responseId: excluded.id,
      answers: [],
    });
    const crossGet = await publicGet(survey.publicToken, foreign.id);
    const crossSubmit = await publicSubmit(survey.publicToken, {
      responseId: foreign.id,
      answers: [{ questionCode: "Q1", rawValue: "stolen" }],
    });

    expect(completedSave.status).toBe(404);
    expect(excludedSubmit.status).toBe(404);
    expect(crossGet.status).toBe(404);
    expect(crossSubmit.status).toBeGreaterThanOrEqual(400);
    expect(await rawValues(completed.id)).toEqual([JSON.stringify("completed-answer")]);
    expect(await rawValues(excluded.id)).toEqual([JSON.stringify("excluded-answer")]);
    expect((await db.response.findUnique({ where: { id: excluded.id } }))?.status).toBe(ResponseStatus.EXCLUDED);
    expect((await db.response.findUnique({ where: { id: foreign.id } }))?.status).toBe(ResponseStatus.IN_PROGRESS);

    const closed = await publicSave(closedSurvey.publicToken, {
      answers: [{ questionCode: "Q1", rawValue: "closed" }],
    });
    expect(closed.status).toBe(404);

    const fresh = await publicSubmit(survey.publicToken, {
      answers: [{ questionCode: "Q1", rawValue: "brand-new" }],
    });
    expect(fresh.status).toBe(200);
    const freshBody = await fresh.json();
    const saved = await db.response.findUnique({ where: { id: freshBody.responseId } });
    expect(saved?.status).toBe(ResponseStatus.COMPLETED);
    expect(saved?.surveyId).toBe(survey.id);
    expect(capabilityCookie(fresh, survey.publicToken)).toBeNull();
  });

  it("does not let an idempotency key claim another respondent's draft", async () => {
    const draft = await seedDraft({ surveyId: survey.id, rawValue: "idem-victim" });
    const res = await publicSubmit(survey.publicToken, {
      responseId: draft.id,
      idempotencyKey: "attacker-idem-key",
      answers: [{ questionCode: "Q1", rawValue: "idem-overwrite" }],
    });
    expect(res.status).toBe(404);
    const after = await db.response.findUnique({ where: { id: draft.id } });
    expect(after?.status).toBe(ResponseStatus.IN_PROGRESS);
    expect(after?.idempotencyKey).toBeNull();
    expect(await rawValues(draft.id)).toEqual([JSON.stringify("idem-victim")]);
  });

  it("lets an EDITOR resume a legacy anonymous draft only through the member route", async () => {
    const legacy = await seedDraft({ surveyId: survey.id, rawValue: "legacy-anon" });
    const viewer = await memberDraftPOST(
      memberReq(
        `http://localhost/api/surveys/${survey.id}/draft`,
        { responseId: legacy.id, answers: [{ questionCode: "Q1", rawValue: "viewer" }] },
        tokens.viewer
      ),
      { params: Promise.resolve({ id: survey.id }) }
    );
    expect(viewer.status).toBe(403);

    const editor = await memberDraftPOST(
      memberReq(
        `http://localhost/api/surveys/${survey.id}/draft`,
        { responseId: legacy.id, answers: [{ questionCode: "Q1", rawValue: "editor-legacy" }] },
        tokens.editor
      ),
      { params: Promise.resolve({ id: survey.id }) }
    );
    expect(editor.status).toBe(200);
    expect(await rawValues(legacy.id)).toEqual([JSON.stringify("editor-legacy")]);
  });
});
