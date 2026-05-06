import bcrypt from "bcryptjs";
import { db } from "@workspace/db";
import { users } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { logger } from "./logger";

export async function seedAdminUsers() {
  const defaultUsers = [
    { username: "htr", password: "htr0", role: "admin" as const },
    { username: "admin", password: "admin123", role: "admin" as const },
  ];

  for (const u of defaultUsers) {
    const existing = await db.select().from(users).where(eq(users.username, u.username)).limit(1);
    if (existing.length === 0) {
      const passwordHash = await bcrypt.hash(u.password, 10);
      await db.insert(users).values({ username: u.username, passwordHash, role: u.role });
      logger.info({ username: u.username }, "Seeded default user");
    }
  }
}
