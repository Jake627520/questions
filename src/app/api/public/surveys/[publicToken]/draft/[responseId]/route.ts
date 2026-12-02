import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { SurveyStatus } from "@prisma/client";
import { classifyDraftAccess, draftNotFoundResponse, readDraftCapabilityCookie } from "@/lib/draft-capability";

export const dynamic = "force-dynamic";

/**
 * Read a public draft. publicToken scopes the survey and responseId locates the row.
 * Continuation requires that row's HttpOnly capability cookie.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ publicToken: string; responseId: string }> }
) {
  try {
    const { publicToken, responseId } = await params;

    const survey = await db.survey.findUnique({
      where: { publicToken },
    });

    if (!survey || survey.status !== SurveyStatus.PUBLISHED) {
      return NextResponse.json(
        { error: "找不到該公開問卷或問卷目前未開放填答" },
        { status: 404 }
      );
    }

    const response = await db.response.findUnique({
      where: { id: responseId },
      include: {
        answers: {
          include: {
            question: true,
          },
        },
      },
    });

    const access = classifyDraftAccess(
      response,
      survey.id,
      readDraftCapabilityCookie(req, publicToken)
    );
    if (access === "deny" || !response) {
      return draftNotFoundResponse();
    }
    if (access === "finalized") {
      return NextResponse.json(
        { error: "該作答已正式提交，無法作為草稿讀取" },
        { status: 400 }
      );
    }

    const formattedAnswers = response.answers.map((a) => {
      let parsedVal: any = null;
      try {
        parsedVal = JSON.parse(a.rawValue);
      } catch {
        parsedVal = a.rawValue;
      }
      return {
        questionCode: a.question.code,
        rawValue: parsedVal,
        otherText: a.otherText,
      };
    });

    return NextResponse.json({
      success: true,
      response: {
        id: response.id,
        status: response.status,
        version: response.version,
        createdAt: response.createdAt,
      },
      answers: formattedAnswers,
    });
  } catch (error: any) {
    console.error("[Public Survey Draft Get Error]:", error);
    return NextResponse.json(
      { error: "讀取草稿失敗" },
      { status: 500 }
    );
  }
}
