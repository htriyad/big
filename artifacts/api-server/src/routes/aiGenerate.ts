import { Router } from "express";
import { db } from "@workspace/db";
import { questions, questionSets } from "@workspace/db/schema";
import { eq, asc } from "drizzle-orm";
import { requireAuth } from "../lib/auth";
import { logger } from "../lib/logger";
import OpenAI from "openai";

const router = Router();
const canEdit = [requireAuth];

function getOpenAI(): OpenAI {
  const baseURL = process.env.AI_INTEGRATIONS_OPENAI_BASE_URL;
  const apiKey = process.env.AI_INTEGRATIONS_OPENAI_API_KEY ?? "placeholder";
  if (baseURL) {
    return new OpenAI({ apiKey, baseURL });
  }
  return new OpenAI({ apiKey });
}

router.post("/questionsets/:questionSetId/ai-generate", ...canEdit, async (req, res) => {
  const qsId = Number(req.params.questionSetId);
  const [qs] = await db.select().from(questionSets).where(eq(questionSets.id, qsId)).limit(1);
  if (!qs) { res.status(404).json({ error: "Not found" }); return; }

  await db.update(questionSets).set({ aiStatus: "pending" }).where(eq(questionSets.id, qsId));
  res.status(202).json({ message: "AI generation started", questionSetId: qsId });

  runAiGeneration(qsId).catch((err) => logger.error({ err, qsId }, "AI generation failed"));
});

async function runAiGeneration(qsId: number) {
  const openai = getOpenAI();
  const qs_questions = await db.select().from(questions)
    .where(eq(questions.questionSetId, qsId))
    .orderBy(asc(questions.position));

  let allSucceeded = true;

  for (const q of qs_questions) {
    try {
      const data = q.data as Record<string, unknown>;
      let prompt = "";

      if (q.type === "sq") {
        prompt = `You are an expert Bengali/English exam assistant. Generate a clear, accurate answer for this short question. Use LaTeX for any math (inline: $...$, block: $$...$$). Keep it concise.

Question: ${data.question ?? ""}
${data.answer ? `Existing answer: ${data.answer}` : ""}

Provide a complete, well-structured answer in the same language as the question (Bengali or English). Use proper LaTeX for equations.`;

        const completion = await openai.chat.completions.create({
          model: "gpt-4o-mini",
          messages: [{ role: "user", content: prompt }],
          max_tokens: 1024,
        });
        const aiAnswer = completion.choices[0]?.message?.content ?? "";
        await db.update(questions).set({
          data: { ...data, answer: aiAnswer, aiGenerated: true },
          updatedAt: new Date(),
        }).where(eq(questions.id, q.id));

      } else if (q.type === "cq") {
        const stem = data.stem ?? data.passage ?? data.question ?? "";
        const parts = (data.parts as Array<{ label: string; question: string; marks?: number; answer?: string }>) ?? [];

        const updatedParts = await Promise.all(parts.map(async (part) => {
          if (part.answer) return part;
          const partPrompt = `You are an expert Bengali/English exam assistant. Generate a detailed answer for this creative question part. Use LaTeX for math (inline: $...$, block: $$...$$).

Passage/Stem: ${stem}
Question part ${part.label}: ${part.question}
${part.marks ? `Marks: ${part.marks}` : ""}

Write a complete, well-structured answer in the same language as the question. For math/science topics use proper LaTeX. Structure the answer clearly.`;

          const completion = await openai.chat.completions.create({
            model: "gpt-4o-mini",
            messages: [{ role: "user", content: partPrompt }],
            max_tokens: 2048,
          });
          return { ...part, answer: completion.choices[0]?.message?.content ?? "" };
        }));

        await db.update(questions).set({
          data: { ...data, parts: updatedParts, aiGenerated: true },
          updatedAt: new Date(),
        }).where(eq(questions.id, q.id));

      } else if (q.type === "mcq") {
        if (!data.solution && !data.explanation) {
          const options = (data.options as Array<{ text: string; isCorrect?: boolean }>) ?? [];
          const correctOption = options.find((o) => o.isCorrect)?.text ?? "";
          const solutionPrompt = `You are an expert Bengali/English exam assistant. Explain why the answer to this MCQ is correct. Use LaTeX for math (inline: $...$, block: $$...$$).

Question: ${data.question ?? ""}
Options: ${options.map((o) => `${o.text}${o.isCorrect ? " ✓" : ""}`).join(", ")}
Correct answer: ${correctOption}

Provide a brief explanation. Use proper LaTeX for any equations.`;

          const completion = await openai.chat.completions.create({
            model: "gpt-4o-mini",
            messages: [{ role: "user", content: solutionPrompt }],
            max_tokens: 512,
          });
          await db.update(questions).set({
            data: { ...data, solution: completion.choices[0]?.message?.content ?? "", aiGenerated: true },
            updatedAt: new Date(),
          }).where(eq(questions.id, q.id));
        }
      }
    } catch (err) {
      logger.error({ err, questionId: q.id }, "Failed to generate AI answer for question");
      allSucceeded = false;
    }
  }

  await db.update(questionSets).set({
    aiStatus: allSucceeded ? "done" : "failed",
  }).where(eq(questionSets.id, qsId));
}

export default router;
