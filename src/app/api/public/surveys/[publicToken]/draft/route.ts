import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { AnswerSubmission } from "@/lib/types";
import { ResponseStatus, SurveyStatus } from "@prisma/client";
import { enforceRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { extractClientIp } from "@/lib/submission-integrity";
import { claimInProgressResponse, ResponseNotEditableError } from "@/lib/response-claim";
import {
  classifyDraftAccess,
  draftNotFoundResponse,
  DraftContinuationDeniedError,
  generateDraftCapabilityToken,
  hashDraftCapability,
  readDraftCapabilityCookie,
  setDraftCapabilityCookie,
} from "@/lib/draft-capability";

export const dynamic = "force-dynamic";

function notEditableResponse(message: string) {
  return NextResponse.json(
    { error: "RESPONSE_NOT_EDITABLE", message },
    { status: 409 }
  );
}

/**
 * Save a public draft.
 * Omitting responseId creates a draft and issues the capability cookie.
 * A provided responseId only continues that row, and only with its capability.
 * Failure does not open a replacement row or mint a new secret.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ publicToken: string }> }
) {
  try {
    const { publicToken } = await params;

    const limited = await enforceRateLimit({
      key: `draft:${publicToken}:${extractClientIp(req)}`,
      ...RATE_LIMITS.publicDraft,
    });
    if (limited) return limited;

    if (!publicToken || publicToken.trim().length === 0) {
      return NextResponse.json(
        { error: "無效的公開問卷標識" },
        { status: 400 }
      );
    }

    const body = await req.json();
    if (
      body.responseId !== undefined &&
      body.responseId !== null &&
      body.responseId !== "" &&
      typeof body.responseId !== "string"
    ) {
      return draftNotFoundResponse();
    }
    const responseId =
      typeof body.responseId === "string" && body.responseId.length > 0 ? body.responseId : undefined;
    const answersInput = (body.answers || []) as AnswerSubmission[];

    const survey = await db.survey.findUnique({
      where: { publicToken },
      include: {
        questions: {
          include: { choices: true },
        },
      },
    });

    if (!survey || survey.status !== SurveyStatus.PUBLISHED) {
      return NextResponse.json(
        { error: "找不到該公開問卷或問卷目前未開放填答" },
        { status: 404 }
      );
    }

    const presented = readDraftCapabilityCookie(req, publicToken);
    if (responseId) {
      const existing = await db.response.findUnique({ where: { id: responseId } });
      const access = classifyDraftAccess(existing, survey.id, presented);
      if (access === "deny") return draftNotFoundResponse();
      if (access === "finalized") return notEditableResponse("此作答已提交或已排除，不可再暫存");
    }

    const savedDraft = await db.$transaction(async (tx) => {
      let resp;
      let issuedToken: string | null = null;

      if (responseId) {
        const existing = await tx.response.findUnique({ where: { id: responseId } });
        const access = classifyDraftAccess(existing, survey.id, presented);
        if (access === "deny") throw new DraftContinuationDeniedError();
        if (access === "finalized") {
          throw new ResponseNotEditableError("此作答已提交或已排除，不可再暫存");
        }
        await claimInProgressResponse(
          tx,
          { id: responseId, surveyId: survey.id },
          { status: ResponseStatus.IN_PROGRESS },
          "此作答已提交或已排除，不可再暫存"
        );
        resp = await tx.response.findUnique({ where: { id: responseId } });
        if (!resp) throw new DraftContinuationDeniedError();
        await tx.answer.deleteMany({ where: { responseId: resp.id } });
      } else {
        issuedToken = generateDraftCapabilityToken();
        resp = await tx.response.create({
          data: {
            surveyId: survey.id,
            version: survey.version,
            status: ResponseStatus.IN_PROGRESS,
            draftCapabilityHash: hashDraftCapability(issuedToken),
          },
        });
      }

      for (const ans of answersInput) {
        const q = survey.questions.find((item) => item.code === ans.questionCode);
        if (!q) continue;

        const createdAnswer = await tx.answer.create({
          data: {
            responseId: resp.id,
            questionId: q.id,
            rawValue: JSON.stringify(ans.rawValue),
            otherText: ans.otherText,
          },
        });

        if (["single_choice", "multiple_choice"].includes(q.questionType)) {
          const selectedVals = Array.isArray(ans.rawValue) ? ans.rawValue : [ans.rawValue];
          const matchedChoices = q.choices.filter((c) => selectedVals.includes(c.value));
          if (matchedChoices.length > 0) {
            await tx.answerChoice.createMany({
              data: matchedChoices.map((c) => ({
                answerId: createdAnswer.id,
                choiceId: c.id,
              })),
            });
          }
        }
      }

      return { resp, issuedToken };
    });

    const res = NextResponse.json({
      success: true,
      message: "草稿已儲存",
      responseId: savedDraft.resp.id,
    });
    if (savedDraft.issuedToken) {
      setDraftCapabilityCookie(res, publicToken, savedDraft.issuedToken);
    }
    return res;
  } catch (error: any) {
    if (error instanceof DraftContinuationDeniedError) {
      return draftNotFoundResponse();
    }
    if (error instanceof ResponseNotEditableError) {
      return notEditableResponse(error.message);
    }
    console.error("[Public Survey Draft Error]:", error);
    return NextResponse.json(
      { error: "草稿儲存失敗" },
      { status: 500 }
    );
  }
}
