import { Router } from "express";
import bcrypt from "bcryptjs";
import { db } from "@workspace/db";
import { users } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { requireAuth, requireRole } from "../lib/auth";

const router = Router();
const adminOnly = [requireAuth, requireRole("admin")];

router.get("/admin/users", ...adminOnly, async (_req, res) => {
  const rows = await db.select({
    id: users.id,
    username: users.username,
    role: users.role,
    createdAt: users.createdAt,
  }).from(users).orderBy(users.id);
  res.json(rows);
});

router.post("/admin/users", ...adminOnly, async (req, res) => {
  const { username, password, role } = req.body as { username: string; password: string; role: "admin" | "moderator" | "viewer" };
  if (!username || !password || !role) {
    res.status(400).json({ error: "username, password and role required" });
    return;
  }
  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.username, username.trim())).limit(1);
  if (existing) {
    res.status(409).json({ error: "Username already taken" });
    return;
  }
  const passwordHash = await bcrypt.hash(password, 10);
  const [row] = await db.insert(users).values({ username: username.trim(), passwordHash, role }).returning({
    id: users.id,
    username: users.username,
    role: users.role,
  });
  res.status(201).json(row);
});

router.patch("/admin/users/:userId", ...adminOnly, async (req, res) => {
  const id = Number(req.params.userId);
  const { role, password } = req.body as { role?: "admin" | "moderator" | "viewer"; password?: string };
  if (!role && !password) {
    res.status(400).json({ error: "Provide role or password to update" });
    return;
  }
  const updates: Partial<typeof users.$inferInsert> = {};
  if (role) updates.role = role;
  if (password) {
    if (password.length < 4) { res.status(400).json({ error: "Password must be at least 4 characters" }); return; }
    updates.passwordHash = await bcrypt.hash(password, 10);
  }
  const [row] = await db.update(users).set(updates).where(eq(users.id, id)).returning({
    id: users.id,
    username: users.username,
    role: users.role,
  });
  if (!row) { res.status(404).json({ error: "User not found" }); return; }
  res.json(row);
});

router.delete("/admin/users/:userId", ...adminOnly, async (req, res) => {
  const id = Number(req.params.userId);
  await db.delete(users).where(eq(users.id, id));
  res.status(204).end();
});

export default router;
