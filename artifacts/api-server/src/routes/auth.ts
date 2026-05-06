import { Router } from "express";
import bcrypt from "bcryptjs";
import { db } from "@workspace/db";
import { users } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { signToken, requireAuth, getUser } from "../lib/auth";

const router = Router();

router.post("/auth/login", async (req, res) => {
  const { username, password } = req.body as { username?: string; password?: string };
  if (!username || !password) { res.status(400).json({ error: "Username and password required" }); return; }
  const [user] = await db.select().from(users).where(eq(users.username, username.trim())).limit(1);
  if (!user) { res.status(401).json({ error: "Invalid credentials" }); return; }
  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) { res.status(401).json({ error: "Invalid credentials" }); return; }
  const token = signToken({ userId: user.id, username: user.username, role: user.role });
  res.json({ token, user: { id: user.id, username: user.username, role: user.role } });
});

router.post("/auth/register", async (req, res) => {
  const { username, password } = req.body as { username?: string; password?: string };
  if (!username?.trim() || !password) { res.status(400).json({ error: "Username and password required" }); return; }
  if (username.trim().length < 3) { res.status(400).json({ error: "Username must be at least 3 characters" }); return; }
  if (password.length < 4) { res.status(400).json({ error: "Password must be at least 4 characters" }); return; }
  const [existing] = await db.select().from(users).where(eq(users.username, username.trim())).limit(1);
  if (existing) { res.status(409).json({ error: "Username already taken" }); return; }
  const passwordHash = await bcrypt.hash(password, 10);
  const [newUser] = await db.insert(users).values({ username: username.trim(), passwordHash, role: "viewer" }).returning();
  const token = signToken({ userId: newUser.id, username: newUser.username, role: newUser.role });
  res.status(201).json({ token, user: { id: newUser.id, username: newUser.username, role: newUser.role } });
});

router.get("/auth/me", requireAuth, (req, res) => {
  const user = getUser(req);
  res.json(user);
});

export default router;
