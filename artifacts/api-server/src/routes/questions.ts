import { Router } from "express";
import { db } from "@workspace/db";
import { questions, questionSets } from "@workspace/db/schema";
import { eq, max } from "drizzle-orm";
import { requireAuth } from "../lib/auth";

const router = Router();
const canEdit = [requireAuth];

router.put("/questions/:questionId", ...canEdit, async (req, res) => {
  const id = Number(req.params.questionId);
  const { data, type } = req.body as { data: Record<string, unknown>; type?: "mcq" | "cq" | "sq" };
  const updates: Partial<typeof questions.$inferInsert> = { data, updatedAt: new Date() };
  if (type) updates.type = type;
  const [row] = await db.update(questions).set(updates).where(eq(questions.id, id)).returning();
  res.json(row);
});

router.delete("/questions/:questionId", ...canEdit, async (req, res) => {
  await db.delete(questions).where(eq(questions.id, Number(req.params.questionId)));
  res.status(204).end();
});

router.post("/questionsets/:questionSetId/questions", ...canEdit, async (req, res) => {
  const qsId = Number(req.params.questionSetId);
  const { type, data, position } = req.body as {
    type: "mcq" | "cq" | "sq";
    data: Record<string, unknown>;
    position?: number;
  };

  let pos = position;
  if (pos === undefined) {
    const [{ maxPos }] = await db
      .select({ maxPos: max(questions.position) })
      .from(questions)
      .where(eq(questions.questionSetId, qsId));
    pos = (maxPos ?? -1) + 1;
  }

  const [row] = await db.insert(questions).values({
    questionSetId: qsId,
    type,
    data,
    position: pos,
  }).returning();
  res.status(201).json(row);
});

export default router;
