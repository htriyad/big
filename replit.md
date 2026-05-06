# Chorcha Decoder (Chorcha·X)

A full-stack tool to decode & extract protected MCQ, CQ, and SQ questions from Chorcha.net exam banks, with a question library and AI explanation features.

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run API server (port 8080)
- `pnpm --filter @workspace/chorcha-decoder run dev` — run frontend (port 24554)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- Required env: `DATABASE_URL`, `SESSION_SECRET`, `GEMINI_API_KEY` (optional), `OPENAI_API_KEY` (optional)

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- API: Express 5 + JWT auth (jsonwebtoken) + bcryptjs
- Frontend: React + Vite, Wouter, TanStack Query, next-themes, KaTeX, html2canvas-pro, jspdf
- DB: PostgreSQL + Drizzle ORM
- AI: @google/genai (Gemini) + openai
- Validation: Zod (`zod/v4`), `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (CJS bundle)

## Where things live

- `artifacts/api-server/src/routes/chorcha.ts` — core Chorcha decode logic (2324 lines)
- `artifacts/api-server/src/routes/{auth,library,questions,aiGenerate,admin}.ts` — REST routes
- `artifacts/api-server/src/lib/{auth,seed}.ts` — JWT helpers and default user seeding
- `lib/db/src/schema/` — all 6 Drizzle schema files (users, conversations, messages, decode_jobs, decoded_questions, library)
- `artifacts/chorcha-decoder/src/pages/home.tsx` — main decode UI (2028 lines)
- `artifacts/chorcha-decoder/src/pages/{LibraryPage,LoginPage}.tsx` — library and auth pages
- `artifacts/chorcha-decoder/src/contexts/AuthContext.tsx` — JWT auth context

## Architecture decisions

- JWT tokens stored in localStorage; Bearer auth header on all API calls
- Force CQ bug fix: `strongMcq` now guards `hasMcqAnswer` with `typeHint !== "cq"` so the CQ mode toggle properly overrides MCQ detection from answer-letter fields
- Cookie-parser enabled for potential session fallback; primary auth is Bearer JWT
- `SESSION_SECRET` env var used for JWT signing (already provisioned in Replit secrets)
- Admin users are seeded on startup if they don't exist: `htr` / `htr0`, `admin` / `admin123`

## Product

- Paste a Chorcha.net question URL or bank URL → decodes all MCQ, CQ, SQ questions in parallel
- Auto or forced type mode (Auto / MCQ / CQ / SQ)
- AI explanations auto-filled as questions decode
- Conversational Chorcha AI chat assistant
- Question library: save, browse, export decoded questions as PDF
- Login for admin features

## User preferences

- Force CQ bug was the primary migration goal — fixed in `strongMcq` condition in `chorcha.ts` line ~833

## Gotchas

- Do not change `info.title` in `lib/api-spec/openapi.yaml` — controls generated filenames
- Run `pnpm --filter @workspace/db run push` after any schema change before restarting API
- chorcha.ts is very large (2324 lines) — use grep/offset when reading

## Pointers

- See `pnpm-workspace` skill for workspace structure and TypeScript setup
- See `lib/db/src/schema/` for the source-of-truth DB schema
