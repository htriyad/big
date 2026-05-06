import { Router, type IRouter } from "express";
import {
  db,
  decodeJobsTable,
  decodedQuestionsTable,
  type InsertDecodedQuestion,
} from "@workspace/db";
import { desc, eq, sql } from "drizzle-orm";
import { requireAuth } from "../lib/auth";

const router: IRouter = Router();

const API_HOSTS = ["mujib.chorcha.net", "tarek.chorcha.net"];

// Custom headers chorcha's own web client sends on every API call. Reverse-
// engineered from the production frontend bundle (chunk `0o.ggua3b2tcn.js`):
//
//   const tc = { "x-chorcha-mode": "api" };
//   ...{ ...tc, "x-chorcha-platform": "web", Authorization: `Bearer ${r}` }
//
// Sending these makes our requests look like the real web client and matches
// the headers chorcha's WAF/analytics expect. Without them the upstream may
// route to a slower path or return a slightly different shape.
const CHORCHA_CLIENT_HEADERS = {
  "x-chorcha-mode": "api",
  "x-chorcha-platform": "web",
} as const;

function chorchaHeaders(token: string): Record<string, string> {
  return {
    "User-Agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9,bn;q=0.8",
    Origin: "https://chorcha.net",
    Referer: "https://chorcha.net/",
    Authorization: `Bearer ${token}`,
    Cookie: `token=${token}`,
    ...CHORCHA_CLIENT_HEADERS,
  };
}

const MCQ_OPTION_LETTERS = ["A", "B", "C", "D", "E"] as const;
const CQ_PART_LETTERS = ["A", "B", "C", "D"] as const;
const CQ_PART_LABELS: Record<string, string> = {
  A: "ক",
  B: "খ",
  C: "গ",
  D: "ঘ",
};

const NOISE_FIELDS = new Set<string>([
  "_id",
  "id",
  "type",
  "qType",
  "answer",
  "answers",
  "meta",
  "createdAt",
  "updatedAt",
  "tags",
  "tag",
  "category",
  "subject",
  "chapter",
  "topic",
  "difficulty",
  "marks",
  "mark",
  "duration",
  "order",
  "index",
  "isActive",
  "active",
  "status",
  "board",
  "year",
  "examType",
  "questionType",
  "language",
  "qCount",
  "_v",
  "__v",
  "v",
  "short_name",
  "name",
  "title",
  "slug",
  "db",
  "teacher_id",
  "teacherId",
  "teacher_uid",
  "teacherUid",
  "user_id",
  "userId",
  "uploaded_by",
  "uploadedBy",
  "approved",
  "approved_by",
  "approvedBy",
  "approvedAt",
  "creator",
  "owner",
  "owner_id",
  "ownerId",
  "comments",
  "report",
  "reported",
  "votes",
  "score",
  "view",
  "views",
  "stats",
  "qid",
]);

interface RawQuestion {
  _id?: string;
  type?: string;
  qType?: string;
  questionType?: string;
  question?: string;
  answer?: string;
  solution?: string;
  meta?: {
    ai_explanation?: {
      explanation?: string;
      cq_solve?: Record<string, string>;
      mcq_solve?: Record<string, string> | string;
    };
  };
  [key: string]: unknown;
}

// Chorcha returns these literal strings in the `solution` field for content
// that is paywalled or otherwise not yet generated. Treat them as "no solution".
const SOLUTION_PLACEHOLDERS = new Set([
  "upgrade",
  "Upgrade",
  "UPGRADE",
  "premium",
  "locked",
  "",
]);

interface RawExam {
  _id?: string;
  name?: string;
  qCount?: number;
  duration?: number;
  short_name?: string;
}

interface ChorchaReadResponse {
  status?: string;
  data?: {
    questions?: RawQuestion[];
    exam?: { name?: string; type?: string; questionType?: string };
  };
}

interface ChorchaQuestionBankResponse {
  status?: string;
  data?: {
    page?: number;
    exams?: RawExam[];
  };
}

interface DecodedOption {
  letter: string;
  text: string;
}

interface DecodedPart {
  key: string;
  label: string;
  text: string;
  solution: string | null;
  aiSolution: string | null;
}

interface DecodedQuestion {
  id: string;
  index: number;
  type: "mcq" | "cq" | "unknown";
  question: string;
  /**
   * Image URLs harvested from any non-question field on the raw payload
   * (`stem`, `passage`, `image`, `images`, `imageUrl`, etc.) that aren't
   * already inlined inside `question`. Rendered above the question text.
   */
  stemImages: string[];
  options: DecodedOption[];
  parts: DecodedPart[];
  answer: string | null;
  solution: string | null;
  aiExplanation: string | null;
  extraFields: Record<string, string>;
  debug: Record<string, string>;
  /**
   * `true` when the question was filtered out by the typeOverride filter
   * (e.g. tagged CQ but the user picked Force MCQ). Kept in the response
   * so the frontend can offer a "Show hidden entries" toggle for full
   * transparency about what chorcha actually returned.
   */
  hidden?: boolean;
}

interface DecodedExamResult {
  id: string;
  name: string | null;
  host: string | null;
  total: number;
  rawTotal: number;
  droppedByType: number;
  questions: DecodedQuestion[];
  qCount: number | null;
  duration: number | null;
  examType: "mcq" | "cq" | "mixed" | "unknown";
  savedJobId: number | null;
  ok: true;
}

interface DecodedExamError {
  id: string;
  name: string | null;
  qCount: number | null;
  duration: number | null;
  ok: false;
  error: string;
}

function dcode(text: unknown, key: string): string {
  if (typeof text !== "string" || !key) return "";
  let out = "";
  for (let i = 0; i < text.length; i++) {
    out += String.fromCharCode(text.charCodeAt(i) - key.charCodeAt(i % 16));
  }
  return out;
}

// Resolve chorcha image URLs into absolute ones. Chorcha frequently embeds
// images with paths like `/uploads/abc.png`, `//cdn.chorcha.net/x.png` or even
// `_next/image?url=...` — none of which load when served from our own origin.
// Anything already absolute (http(s)://, data:) is returned untouched.
function absolutizeImageUrl(rawSrc: string): string {
  const src = rawSrc
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .trim();
  if (!src) return src;
  if (/^(?:data:|blob:|https?:\/\/)/i.test(src)) return src;
  if (src.startsWith("//")) return `https:${src}`;
  if (src.startsWith("/")) return `https://chorcha.net${src}`;
  // Bare relative path — assume chorcha origin.
  return `https://chorcha.net/${src.replace(/^\.?\/*/, "")}`;
}

// Pull every image URL out of an already-cleaned text (containing [IMG:url]
// markers) — used to dedupe between inline question images and stem images.
function extractImageUrls(cleanedText: string): string[] {
  const out: string[] = [];
  const re = /\[IMG:([^\]]+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleanedText)) !== null) {
    const url = m[1].trim();
    if (url) out.push(url);
  }
  return out;
}

// Regex to detect LaTeX math commands — used to identify "naked" math lines
const MATH_CMD_RE =
  /\\(?:frac|sqrt|int|oint|iint|iiint|sum|prod|lim|sup|inf|left|right|times|cdot|cdots|ldots|vdots|ddots|pm|mp|approx|equiv|neq|leq|geq|le|ge|ll|gg|subset|supset|subseteq|supseteq|in|notin|to|Rightarrow|Leftarrow|rightarrow|leftarrow|Leftrightarrow|leftrightarrow|alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|pi|varpi|rho|sigma|varsigma|tau|upsilon|phi|varphi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Phi|Psi|Omega|nabla|partial|infty|hbar|ell|vec|hat|bar|tilde|overline|underline|overbrace|underbrace|begin|end|binom|over|log|ln|sin|cos|tan|cot|sec|csc|exp|det|max|min|gcd|deg|dim|ker|forall|exists|nexists|mathbb|mathbf|mathrm|mathit|mathcal|mathfrak|text)\b/;

// Wrap lines that contain "naked" LaTeX commands (no $/$$ or \(...\) or \[...\] delimiters).
// This fixes AI bot responses that return plain-text LaTeX without delimiters.
function wrapNakedMathLines(text: string): string {
  const lines = text.split("\n");
  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      // Skip lines that are already math-delimited or special tokens
      if (
        trimmed.startsWith("$") ||
        trimmed.startsWith("\\[") ||
        trimmed.startsWith("\\(") ||
        trimmed.startsWith("[IMG:") ||
        trimmed.startsWith("[TABLE_HTML:")
      )
        return line;
      // Count LaTeX commands on this line
      const count = (
        trimmed.match(new RegExp(MATH_CMD_RE.source, "g")) ?? []
      ).length;
      // Wrap if: 2+ commands, or 1 command + brace/subscript/superscript indicators
      if (count >= 2 || (count >= 1 && /[{}^_]/.test(trimmed))) {
        return `$$${trimmed}$$`;
      }
      return line;
    })
    .join("\n");
}

function cleanHtml(html: string | null | undefined): string {
  if (!html) return "";

  let out = html;

  // 1. Extract <table> blocks FIRST (before tag-stripping) and encode as special tokens.
  //    This preserves table structure for proper rendering in the UI.
  out = out.replace(/<table[\s\S]*?<\/table>/gi, (match) => {
    // Sanitize the table: keep only safe structural elements, strip event handlers/styles.
    const safe = match
      .replace(
        /<img\b[^>]*?\bsrc=["']([^"']+)["'][^>]*?\/?>/gi,
        (_m, src: string) =>
          `<img src="${absolutizeImageUrl(src)}" style="max-width:100%;height:auto" loading="lazy" />`,
      )
      .replace(/\s+on\w+="[^"]*"/gi, "")
      .replace(/\s+style="[^"]*"/gi, "")
      .replace(/\s+class="[^"]*"/gi, "");
    const encoded = Buffer.from(safe, "utf-8").toString("base64");
    return `\n[TABLE_HTML:${encoded}]\n`;
  });

  // 2. Standard HTML → plain-text conversion
  out = out
    .replace(
      /<img\b[^>]*?\bsrc=["']([^"']+)["'][^>]*?\/?>/gi,
      (_match, src: string) => `\n[IMG:${absolutizeImageUrl(src)}]\n`,
    )
    .replace(
      /<source\b[^>]*?\bsrcset=["']([^,"']+)[^"']*["'][^>]*?\/?>/gi,
      (_match, src: string) => `\n[IMG:${absolutizeImageUrl(src)}]\n`,
    )
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  // 3. Wrap "naked" LaTeX math lines with $$...$$ delimiters so MathText renders them
  out = wrapNakedMathLines(out);

  return out;
}

function extractReadId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const urlMatch = trimmed.match(/\/read\/([A-Za-z0-9_-]+)/);
  if (urlMatch) return urlMatch[1];
  if (/^[A-Za-z0-9_-]+$/.test(trimmed)) return trimmed;
  return null;
}

function extractQuestionBankSlug(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const urlMatch = trimmed.match(
    /\/question-bank\/([A-Za-z0-9_-][A-Za-z0-9_.-]*)/,
  );
  if (urlMatch) return urlMatch[1];
  return null;
}

// Pull a "this is an MCQ bank" / "this is a CQ bank" hint out of the URL or
// slug. Chorcha consistently names banks with `-mcq` or `-cq` segments
// (e.g. `hsc-chemistry-2nd-paper-mcq`). When present this is the strongest
// possible signal of question type, since chorcha sometimes ships per-option
// AI commentary in `cq_solve` for MCQs which would otherwise misclassify.
function extractBankTypeHint(input: string): "mcq" | "cq" | null {
  const lower = input.toLowerCase();
  // Look for whole `mcq` / `cq` tokens delimited by - / _ / / or end of string.
  if (/(?:^|[/\-_])mcq(?:[/\-_]|$)/.test(lower)) return "mcq";
  if (/(?:^|[/\-_])cq(?:[/\-_]|$)/.test(lower)) return "cq";
  return null;
}

function extractToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      const cookies: Array<{ name?: string; value?: string }> = Array.isArray(
        parsed,
      )
        ? parsed
        : Array.isArray((parsed as { cookies?: unknown[] })?.cookies)
          ? (parsed as { cookies: Array<{ name?: string; value?: string }> })
              .cookies
          : [parsed as { name?: string; value?: string }];
      const tokenCookie = cookies.find(
        (c) => typeof c?.name === "string" && c.name === "token",
      );
      if (tokenCookie?.value) return String(tokenCookie.value).trim();
    } catch {
      // fall through
    }
  }

  if (trimmed.includes("token=")) {
    const match = trimmed.match(/(?:^|;\s*)token=([^;\s]+)/);
    if (match) return decodeURIComponent(match[1]);
  }

  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(trimmed)) {
    return trimmed;
  }

  return trimmed;
}

const BOT_HOST = "bot.chorcha.net";

async function fetchGeneratedSolution(
  token: string,
  qId: string,
  cqType: string | null,
  regenerate: boolean,
): Promise<string> {
  const body: Record<string, unknown> = { q_id: qId, regenerate };
  if (cqType) body.cq_type = cqType;
  const res = await fetch(`https://${BOT_HOST}/ragger/ques-solve`, {
    method: "POST",
    headers: {
      ...chorchaHeaders(token),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `Bot returned ${res.status}: ${text.slice(0, 200)}`,
    );
  }
  let parsed: { status?: string; data?: { result?: string }; message?: string };
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Bot returned non-JSON body");
  }
  if (parsed.status !== "success") {
    throw new Error(
      parsed.message ??
        `Bot returned status='${parsed.status}' (free quota may be exhausted)`,
    );
  }
  const result = parsed.data?.result;
  if (typeof result !== "string" || result.trim().length === 0) {
    throw new Error("Bot returned empty result");
  }
  return result;
}

async function fetchReadFromHost(
  host: string,
  id: string,
  token: string,
): Promise<{ json: ChorchaReadResponse; decodeKey: string }> {
  const res = await fetch(`https://${host}/read/${id}`, {
    headers: chorchaHeaders(token),
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(
      `Upstream ${host} returned ${res.status}: ${body.slice(0, 200)}`,
    );
  }
  const decodeKey = res.headers.get("x-chorcha-id") ?? "";
  if (!decodeKey) {
    throw new Error(`Upstream ${host} did not return x-chorcha-id header`);
  }
  let json: ChorchaReadResponse;
  try {
    json = JSON.parse(body);
  } catch {
    throw new Error(`Upstream ${host} returned non-JSON body`);
  }
  if (json.status && json.status !== "success") {
    throw new Error(
      `Upstream ${host} returned status='${json.status}' (token may be invalid or expired)`,
    );
  }
  return { json, decodeKey };
}

async function fetchQuestionBankFromHost(
  host: string,
  slug: string,
  token: string,
): Promise<ChorchaQuestionBankResponse> {
  const res = await fetch(`https://${host}/question-bank/${slug}`, {
    headers: chorchaHeaders(token),
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(
      `Upstream ${host} returned ${res.status}: ${body.slice(0, 200)}`,
    );
  }
  try {
    return JSON.parse(body) as ChorchaQuestionBankResponse;
  } catch {
    throw new Error(`Upstream ${host} returned non-JSON body`);
  }
}

// Split a combined CQ explanation like "(ক) answer A text (খ) answer B text..."
// into per-part entries {A: "...", B: "...", ...}. Returns null if no markers found.
function splitCqExplanation(text: string): Record<string, string> | null {
  if (!text) return null;
  const BANG_TO_LETTER: Record<string, string> = {
    ক: "A",
    খ: "B",
    গ: "C",
    ঘ: "D",
  };
  // Try Bengali markers "(ক)" first, then English "(A)"
  const attempts: Array<{ pattern: RegExp; map: Record<string, string> | null }> = [
    { pattern: /\(([কখগঘ])\)\s*:?\s*/g, map: BANG_TO_LETTER },
    { pattern: /\(([A-D])\)\s*:?\s*/g, map: null },
  ];
  for (const { pattern, map } of attempts) {
    const markerPositions: Array<{ key: string; markerStart: number; contentStart: number }> = [];
    let m: RegExpExecArray | null;
    const re = new RegExp(pattern.source, pattern.flags);
    while ((m = re.exec(text)) !== null) {
      const raw = m[1];
      const key = map ? map[raw] : raw;
      if (!key) continue;
      markerPositions.push({ key, markerStart: m.index, contentStart: re.lastIndex });
    }
    if (markerPositions.length < 2) continue;
    const result: Record<string, string> = {};
    for (let i = 0; i < markerPositions.length; i++) {
      const start = markerPositions[i].contentStart;
      const end = i + 1 < markerPositions.length ? markerPositions[i + 1].markerStart : text.length;
      const content = text.slice(start, end).trim();
      if (content) result[markerPositions[i].key] = content;
    }
    if (Object.keys(result).length > 0) return result;
  }
  return null;
}

function tryParseSolutionMap(rawDecoded: string): Record<string, string> | null {
  if (!rawDecoded) return null;
  let trimmed = rawDecoded.trim();
  if (trimmed.charCodeAt(0) === 0xfeff) trimmed = trimmed.slice(1);

  const startIdx = trimmed.indexOf("{");
  const endIdx = trimmed.lastIndexOf("}");
  if (startIdx < 0 || endIdx <= startIdx) return null;

  let candidate = trimmed.slice(startIdx, endIdx + 1);
  // Decode common HTML entities in case the JSON was HTML-encoded upstream.
  candidate = candidate
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

  const collect = (parsed: unknown): Record<string, string> | null => {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
      else if (v && typeof v === "object" && "text" in (v as object)) {
        const t = (v as { text?: unknown }).text;
        if (typeof t === "string") out[k] = t;
      }
    }
    return Object.keys(out).length > 0 ? out : null;
  };

  const tryParse = (s: string): Record<string, string> | null => {
    try {
      return collect(JSON.parse(s));
    } catch {
      return null;
    }
  };

  // 1. Direct parse.
  const direct = tryParse(candidate);
  if (direct) return direct;

  // 2. Some sources include literal newlines / control chars inside string
  //    values, which JSON.parse rejects. Walk the string and escape any raw
  //    newline / carriage return / tab that occurs *inside a JSON string*.
  const escapeRawControlChars = (s: string): string => {
    let out = "";
    let inString = false;
    let escaped = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        out += ch;
        continue;
      }
      if (inString) {
        if (ch === "\n") {
          out += "\\n";
          continue;
        }
        if (ch === "\r") {
          out += "\\r";
          continue;
        }
        if (ch === "\t") {
          out += "\\t";
          continue;
        }
        const code = ch.charCodeAt(0);
        if (code < 0x20) {
          out += "\\u" + code.toString(16).padStart(4, "0");
          continue;
        }
      }
      out += ch;
    }
    return out;
  };
  const escapedAttempt = tryParse(escapeRawControlChars(candidate));
  if (escapedAttempt) return escapedAttempt;

  // 3. Last resort: regex extraction of "<KEY>": "<VALUE>" pairs. Tolerates
  //    embedded raw newlines, since we capture lazily until the next
  //    `","<KEY>":` boundary or the closing brace.
  const regexMap: Record<string, string> = {};
  const inner = candidate.slice(1, -1); // strip outer { }
  const pairRegex =
    /"([A-Za-z0-9_\u0980-\u09FF]{1,8})"\s*:\s*"([\s\S]*?)"\s*(?=,\s*"[A-Za-z0-9_\u0980-\u09FF]{1,8}"\s*:|$)/g;
  for (const m of inner.matchAll(pairRegex)) {
    const key = m[1];
    const value = m[2].replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    if (key && value) regexMap[key] = value;
  }
  return Object.keys(regexMap).length > 0 ? regexMap : null;
}

function findPartSolutionsByField(
  q: RawQuestion,
  decodeKey: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  const candidatesFor = (letter: string): string[] => {
    const lower = letter.toLowerCase();
    return [
      `sol${letter}`,
      `sol_${letter}`,
      `sol${lower}`,
      `sol_${lower}`,
      `solution${letter}`,
      `solution_${letter}`,
      `solution${lower}`,
      `solution_${lower}`,
      `${letter}_sol`,
      `${lower}_sol`,
      `${letter}_solution`,
      `${lower}_solution`,
      `${letter}sol`,
      `${lower}sol`,
      `${letter}_answer`,
      `${lower}_answer`,
      `${letter}_ans`,
      `${lower}_ans`,
      `ans${letter}`,
      `ans_${letter}`,
      `ans${lower}`,
      `ans_${lower}`,
      `answer${letter}`,
      `answer_${letter}`,
    ];
  };
  for (const letter of CQ_PART_LETTERS) {
    for (const cand of candidatesFor(letter)) {
      const v = q[cand];
      if (typeof v === "string" && v.length > 0) {
        const decoded = cleanHtml(dcode(v, decodeKey));
        if (decoded) {
          out[letter] = decoded;
          break;
        }
      }
    }
  }
  return out;
}

const SOLUTION_FIELD_NAMES = [
  "solution",
  "solutions",
  "sol",
  "explanation",
  "explain",
  "description",
  "desc",
  "answer_description",
  "answerDescription",
];

function findRawSolutionField(q: RawQuestion): {
  fieldName: string;
  raw: string;
} {
  for (const key of SOLUTION_FIELD_NAMES) {
    const v = q[key];
    if (typeof v === "string" && v.length > 0 && !SOLUTION_PLACEHOLDERS.has(v.trim())) {
      return { fieldName: key, raw: v };
    }
  }
  return { fieldName: "", raw: "" };
}

function detectExplicitType(q: RawQuestion): "mcq" | "cq" | null {
  const explicit = (q.type ?? q.qType ?? q.questionType ?? "")
    .toString()
    .toLowerCase();
  if (
    explicit === "cq" ||
    explicit === "creative" ||
    explicit === "creative-question" ||
    explicit.includes("cq")
  ) {
    return "cq";
  }
  if (
    explicit === "mcq" ||
    explicit === "multiple-choice" ||
    explicit.includes("mcq")
  ) {
    return "mcq";
  }
  return null;
}

function decodeQuestion(
  q: RawQuestion,
  index: number,
  decodeKey: string,
  typeHint: "mcq" | "cq" | null = null,
): DecodedQuestion {
  const explicit = detectExplicitType(q);

  // Find the actual solution field (may be named solution, sol, explanation, …).
  // Skips the literal "upgrade" placeholder chorcha returns for paywalled content.
  const { fieldName: solutionFieldName, raw: rawSolution } =
    findRawSolutionField(q);
  const decodedSolutionRaw = rawSolution ? dcode(rawSolution, decodeKey) : "";
  const solutionMap = tryParseSolutionMap(decodedSolutionRaw);

  // Per-part solutions sometimes live in their own fields (solA, sol_a, etc.).
  const partSolutionsByField = findPartSolutionsByField(q, decodeKey);

  // PRIMARY source for CQ part solutions: meta.ai_explanation.cq_solve.{A,B,C,D}
  // These are PLAIN HTML (not encrypted with the cipher). Each part may or may
  // not be present. This is how chorcha actually delivers free-tier CQ answers.
  const cqSolveMeta = q.meta?.ai_explanation?.cq_solve ?? null;
  const cqSolveByLetter: Record<string, string> = {};
  if (cqSolveMeta && typeof cqSolveMeta === "object") {
    for (const [k, v] of Object.entries(cqSolveMeta)) {
      if (typeof v === "string" && v.trim().length > 0) {
        const letter = k.toUpperCase();
        const cleaned = cleanHtml(v);
        if (cleaned) cqSolveByLetter[letter] = cleaned;
      }
    }
  }

  // FALLBACK: if cq_solve is empty but the consolidated explanation contains
  // Bengali part markers "(ক)/(খ)/(গ)/(ঘ)" or Latin "(A)/(B)/(C)/(D)", split
  // it into per-part AI solutions. Chorcha often bundles all part answers in a
  // single `explanation` string instead of populating cq_solve individually.
  if (Object.keys(cqSolveByLetter).length === 0) {
    const rawExplanation = q.meta?.ai_explanation?.explanation;
    if (typeof rawExplanation === "string" && rawExplanation.trim().length > 0) {
      const split = splitCqExplanation(cleanHtml(rawExplanation));
      if (split) {
        for (const [k, v] of Object.entries(split)) {
          if (v.trim()) cqSolveByLetter[k] = v;
        }
      }
    }
  }

  // Determine if any part-letter has a usable text or solution attached.
  const hasPartText = CQ_PART_LETTERS.some((l) => {
    const v = q[l];
    return typeof v === "string" && v.length > 0;
  });
  const mapHasLetterKey =
    solutionMap !== null &&
    Object.keys(solutionMap).some((k) =>
      (CQ_PART_LETTERS as readonly string[]).includes(k.toUpperCase()),
    );
  const hasFieldPartSolutions = Object.keys(partSolutionsByField).length > 0;
  const hasCqSolveMeta = Object.keys(cqSolveByLetter).length > 0;

  // CQ if explicit (type starts with "CQ" or contains "cq"), or solution decodes
  // to a {A,B,C,D…} map, or per-part solution fields exist, or cq_solve meta is
  // present, or the question has part text but no MCQ answer.
  //
  // IMPORTANT: a single A/B/C/D/E `answer` field is the strongest signal of an
  // MCQ. If that's present (and the type isn't explicitly "cq"), do NOT let
  // sibling per-letter solution maps / cq_solve meta / per-letter solution
  // fields drag the question into CQ mode — chorcha sometimes ships per-option
  // AI commentary in `cq_solve`, which would otherwise render as 4 stacked
  // "AI সল্যুশন (ক/খ/গ/ঘ)" blocks under the options.
  const hasMcqAnswer =
    typeof q.answer === "string" && /^[A-E]$/i.test(q.answer.trim());

  // Content-shape MCQ check: a question whose A/B/C/D(/E) fields all decode to
  // SHORT, single-line content (chemical formulas, "i ও ii", short phrases) is
  // overwhelmingly likely an MCQ — even if chorcha tagged it `type: "CQ"` or
  // attached `cq_solve` per-option commentary. Real CQs have long, paragraph-
  // style part texts.
  const populatedLetterFields = MCQ_OPTION_LETTERS.flatMap((l) => {
    const raw = q[l];
    if (typeof raw !== "string" || raw.length === 0) return [];
    const decoded = cleanHtml(dcode(raw, decodeKey));
    return decoded ? [decoded] : [];
  });
  const looksLikeMcqOptionShape =
    populatedLetterFields.length >= 2 &&
    populatedLetterFields.every(
      (text) => text.length <= 250 && !/\n/.test(text),
    );

  // If the decoded solution map has per-part keys (A/B/C/D) with substantial
  // content AND there is no single-letter MCQ answer, the looksLikeMcqOptionShape
  // heuristic is misleading — these are CQ sub-question prompts (e.g. "কাকে বলে?")
  // not MCQ option texts. A short-text CQ like "সংকট তাপমাত্রা কাকে বলে?" should
  // NOT be misclassified as an MCQ option just because it is single-line.
  const solutionMapHasCqParts =
    !hasMcqAnswer &&
    solutionMap !== null &&
    CQ_PART_LETTERS.some(
      (l) => typeof solutionMap[l] === "string" && solutionMap[l].length > 20,
    );

  // Strong MCQ signals (any one is enough to override "looksCq"):
  //   1. A genuine single-letter `answer` field (e.g. "A") — unambiguous MCQ
  //      even inside a CQ bank.
  //   2. The chorcha `type` field is explicitly `mcq` AND the bank/user has
  //      NOT said this is a CQ context (typeHint !== "cq").
  //   3. The A..E fields look like MCQ options (short, single-line) AND there
  //      is no per-part solution map AND neither the question type nor the
  //      bank context says CQ.
  //
  // When typeHint === "cq" (URL slug contains "-cq" OR user selected Force CQ),
  // we trust the bank classification over per-question shape heuristics.
  // Chorcha routinely tags CQ-bank questions as type:"MCQ" or leaves their
  // A/B/C/D fields looking like short options — the bank slug is the
  // authoritative signal.  Only a genuine answer letter overrides this.
  const strongMcq =
    (hasMcqAnswer && typeHint !== "cq") ||
    (explicit === "mcq" && typeHint !== "cq") ||
    (looksLikeMcqOptionShape && !solutionMapHasCqParts && explicit !== "cq" && typeHint !== "cq");

  const looksCq =
    !strongMcq &&
    (explicit === "cq" ||
      typeHint === "cq" ||
      mapHasLetterKey ||
      hasFieldPartSolutions ||
      hasCqSolveMeta ||
      hasPartText);

  const type: "mcq" | "cq" | "unknown" = looksCq
    ? "cq"
    : strongMcq
      ? "mcq"
      : (() => {
          const hasOption = MCQ_OPTION_LETTERS.some((l) => {
            const v = q[l];
            return typeof v === "string" && v.length > 0;
          });
          return hasOption ? "mcq" : "unknown";
        })();

  const options: DecodedOption[] = [];
  const parts: DecodedPart[] = [];

  // Per-part REAL solution: from decrypted JSON map (chorcha-curated) or from
  // sibling per-part fields (forward-compat).
  const resolveActualPartSolution = (letter: string): string | null => {
    if (partSolutionsByField[letter]) return partSolutionsByField[letter];
    if (solutionMap) {
      const candidate =
        solutionMap[letter] ??
        solutionMap[letter.toLowerCase()] ??
        solutionMap[CQ_PART_LABELS[letter] ?? ""] ??
        null;
      if (typeof candidate === "string") return cleanHtml(candidate) || null;
    }
    return null;
  };

  // Per-part AI solution: from `meta.ai_explanation.cq_solve.{LETTER}`.
  const resolveAiPartSolution = (letter: string): string | null => {
    return cqSolveByLetter[letter] ?? null;
  };

  if (type === "cq") {
    for (const letter of CQ_PART_LETTERS) {
      const raw = q[letter];
      const hasText = typeof raw === "string" && raw.length > 0;
      const actualSol = resolveActualPartSolution(letter);
      const aiSol = resolveAiPartSolution(letter);
      if (!hasText && !actualSol && !aiSol) continue;
      parts.push({
        key: letter,
        label: CQ_PART_LABELS[letter] ?? letter,
        text: hasText ? cleanHtml(dcode(raw, decodeKey)) : "",
        solution: actualSol,
        aiSolution: aiSol,
      });
    }
  } else {
    for (const letter of MCQ_OPTION_LETTERS) {
      const raw = q[letter];
      if (typeof raw !== "string" || raw.length === 0) continue;
      options.push({ letter, text: cleanHtml(dcode(raw, decodeKey)) });
    }
  }

  // Full residual solution: always show if non-empty AND not a pure JSON dump.
  // For CQ with a successful map, the raw solution IS the JSON map, so suppress
  // it to avoid showing braces. Otherwise, surface the cleaned full solution.
  let residualSolution: string | null = null;
  if (decodedSolutionRaw) {
    if (type === "cq" && solutionMap) {
      residualSolution = null;
    } else {
      const cleaned = cleanHtml(decodedSolutionRaw);
      // Avoid showing strings that are just `{`, `[`, etc.
      if (cleaned && /[\p{L}\p{N}]/u.test(cleaned)) {
        residualSolution = cleaned;
      }
    }
  }

  // Extra fields: only include strings that aren't noise/known and decode to
  // readable text. Kept in JSON export.
  const consumedKeys = new Set<string>([
    "question",
    solutionFieldName,
    ...MCQ_OPTION_LETTERS,
    ...(type === "cq" ? CQ_PART_LETTERS : []),
  ]);
  const extraFields: Record<string, string> = {};
  const debug: Record<string, string> = {};
  for (const [key, value] of Object.entries(q)) {
    if (typeof value !== "string" || value.length === 0) continue;
    const decoded = cleanHtml(dcode(value, decodeKey));
    if (decoded.length === 0) continue;
    if (!/[\p{L}\p{N}]/u.test(decoded)) continue;
    debug[key] = decoded;
    if (NOISE_FIELDS.has(key)) continue;
    if (consumedKeys.has(key)) continue;
    extraFields[key] = decoded;
  }

  // Stem / passage images: chorcha sometimes ships the question diagram in a
  // separate field (`stem`, `passage`, `image`, `images`, `image_url`, etc.)
  // rather than inline in `q.question`. Harvest images from EVERY string field
  // we haven't already consumed — and merge any not already present in the
  // question text into a stem-images list rendered above the question.
  const questionDecoded = cleanHtml(dcode(q.question, decodeKey));
  const inlineImages = extractImageUrls(questionDecoded);
  const stemImages: string[] = [];
  const seenImages = new Set(inlineImages);
  const STEM_IMAGE_FIELDS = [
    "stem",
    "passage",
    "context",
    "intro",
    "preamble",
    "image",
    "images",
    "image_url",
    "imageUrl",
    "imageURL",
    "img",
    "imgSrc",
    "img_src",
    "diagram",
    "figure",
    "media",
    "attachment",
    "attachments",
    "thumbnail",
    "cover",
  ];
  for (const key of STEM_IMAGE_FIELDS) {
    const v = q[key];
    if (typeof v !== "string" || v.length === 0) continue;
    const decoded = cleanHtml(dcode(v, decodeKey));
    for (const url of extractImageUrls(decoded)) {
      if (seenImages.has(url)) continue;
      seenImages.add(url);
      stemImages.push(url);
    }
    // Also accept fields that hold a bare URL with no <img> wrapping.
    const trimmed = decoded.trim();
    if (
      trimmed &&
      /^(?:https?:|\/)/i.test(trimmed) &&
      /\.(?:png|jpe?g|gif|webp|svg|bmp)(?:[?#]|$)/i.test(trimmed) &&
      !seenImages.has(trimmed)
    ) {
      const abs = absolutizeImageUrl(trimmed);
      seenImages.add(abs);
      stemImages.push(abs);
    }
  }

  return {
    id: q._id ?? String(index),
    index: index + 1,
    type,
    question: questionDecoded,
    stemImages,
    options,
    parts,
    answer:
      type === "mcq" && typeof q.answer === "string" && q.answer.length > 0
        ? q.answer
        : null,
    solution: residualSolution,
    aiExplanation: buildMcqAiExplanation(type, q, cqSolveByLetter),
    extraFields,
    debug,
  };
}

// Build a single AI explanation block for MCQ questions.
// Priority:
//   1. meta.ai_explanation.explanation       (one consolidated text)
//   2. meta.ai_explanation.mcq_solve         (per-option commentary, joined)
//   3. meta.ai_explanation.cq_solve          (legacy/per-option fallback, joined)
// For CQ, only the consolidated `explanation` is used (per-part lives in `parts`).
function buildMcqAiExplanation(
  type: "mcq" | "cq" | "unknown",
  q: RawQuestion,
  cqSolveByLetter: Record<string, string>,
): string | null {
  const explanation = q.meta?.ai_explanation?.explanation;
  if (typeof explanation === "string" && explanation.trim().length > 0) {
    return cleanHtml(explanation) || null;
  }
  if (type !== "mcq") return null;

  const mcqSolve = q.meta?.ai_explanation?.mcq_solve;
  if (typeof mcqSolve === "string" && mcqSolve.trim().length > 0) {
    return cleanHtml(mcqSolve) || null;
  }
  if (mcqSolve && typeof mcqSolve === "object") {
    const joined = joinPerLetterCommentary(mcqSolve as Record<string, unknown>);
    if (joined) return joined;
  }
  if (Object.keys(cqSolveByLetter).length > 0) {
    return joinPerLetterCommentary(cqSolveByLetter);
  }
  return null;
}

function joinPerLetterCommentary(
  byKey: Record<string, unknown>,
): string | null {
  const order = ["A", "B", "C", "D", "E"];
  const entries = Object.entries(byKey)
    .map(([k, v]) => [k.toUpperCase(), v] as const)
    .filter(([, v]) => typeof v === "string" && (v as string).trim().length > 0)
    .sort(
      ([a], [b]) =>
        (order.indexOf(a) === -1 ? 99 : order.indexOf(a)) -
        (order.indexOf(b) === -1 ? 99 : order.indexOf(b)),
    );
  if (entries.length === 0) return null;
  const parts = entries.map(([letter, value]) => {
    const label = CQ_PART_LABELS[letter] ?? letter;
    const cleaned = cleanHtml(value as string);
    return cleaned ? `(${label}) ${cleaned}` : "";
  });
  const joined = parts.filter(Boolean).join("\n\n");
  return joined || null;
}

// Field names chorcha (and other Bengali-board-style banks) use to nest
// sub-questions under a passage / stimulus parent. We sniff every common
// variant so we don't miss a payload shape change.
const SUB_QUESTION_ARRAY_FIELDS = [
  "subQuestions",
  "sub_questions",
  "subquestions",
  "subQs",
  "sub_qs",
  "subqs",
  "subQ",
  "sub_q",
  "children",
  "childQuestions",
  "child_questions",
  "innerQuestions",
  "inner_questions",
  "items",
  "questions",
  "mcqs",
  "cqs",
  "parts_questions",
  "passageQuestions",
  "stimulusQuestions",
];

function findSubQuestionArray(q: RawQuestion): RawQuestion[] | null {
  for (const key of SUB_QUESTION_ARRAY_FIELDS) {
    const v = q[key];
    if (
      Array.isArray(v) &&
      v.length > 0 &&
      v.every(
        (entry) =>
          entry &&
          typeof entry === "object" &&
          // A sub-question must look like a question — i.e. have a `question`,
          // `q`, or any A..E option/part field. Otherwise it's some unrelated
          // metadata array.
          (typeof (entry as RawQuestion).question === "string" ||
            typeof (entry as Record<string, unknown>).q === "string" ||
            MCQ_OPTION_LETTERS.some(
              (l) => typeof (entry as RawQuestion)[l] === "string",
            )),
      )
    ) {
      return v as RawQuestion[];
    }
  }
  return null;
}

/**
 * MCQ_N is chorcha's "creative MCQ" / grouped-MCQ container type. The
 * top-level `question` / A / B / C / D fields are encrypted garbage (or
 * empty strings) — the REAL content lives in `meta.question[]` as an
 * array of plain-HTML sub-MCQs. Each sub-MCQ has its own question text,
 * its own A/B/C/D options, and its own answer letter.
 *
 * Per-sub AI explanations live in `meta.ai_explanation.explanation_n["i-N"]`
 * keyed by zero-based sub index (`i-0`, `i-1`, ...).
 *
 * This function turns one MCQ_N raw entry into N fully-decoded entries,
 * one per sub-question, completely bypassing the normal decryption pass.
 * Returns null for non-MCQ_N entries (let the standard pipeline handle them).
 */
function expandMcqN(
  q: RawQuestion,
  decodeKey: string = "",
): DecodedQuestion[] | null {
  const typeStr = typeof q.type === "string" ? q.type.toUpperCase() : "";
  if (typeStr !== "MCQ_N") return null;
  const meta = q.meta;
  if (!meta || typeof meta !== "object") return null;
  const subList = (meta as Record<string, unknown>).question;
  if (!Array.isArray(subList) || subList.length === 0) return null;

  const aiExp = (meta as Record<string, unknown>).ai_explanation;
  const aiByIdx: Record<number, string> = {};
  if (aiExp && typeof aiExp === "object") {
    const expN = (aiExp as Record<string, unknown>).explanation_n;
    if (expN && typeof expN === "object") {
      for (const [k, v] of Object.entries(expN as Record<string, unknown>)) {
        if (typeof v !== "string" || v.trim().length === 0) continue;
        const m = k.match(/^i-(\d+)$/);
        if (m) {
          aiByIdx[Number(m[1])] = cleanHtml(v);
        } else if (k === "i-null" || k === "i--1") {
          // Stash the generic fallback under -1 so subs without their own
          // entry can still surface SOMETHING.
          aiByIdx[-1] = cleanHtml(v);
        }
      }
    }
  }

  const parentId =
    typeof q._id === "string" && q._id.length > 0
      ? q._id
      : `mcqn-${Math.random().toString(36).slice(2, 10)}`;
  const topic = typeof q.topic === "string" ? q.topic : "";

  // First pass: clean each sub's question text and collect every embedded
  // image URL. Chorcha emits the SHARED stimulus image (the উদ্দীপক figure)
  // inline inside one of the sub-questions' question HTML — usually the
  // first sub. We promote those images so that EVERY sub in the group shows
  // the same stem image above its question text.
  const subRecords: Array<{
    obj: Record<string, unknown>;
    rawText: string;
    images: string[];
  }> = [];
  const sharedImages: string[] = [];
  const sharedImageSet = new Set<string>();
  // The MCQ_N parent itself often carries a separate উদ্দীপক (stimulus)
  // image inside its OWN encrypted `question` field — distinct from any
  // diagrams embedded in `meta.question[i]`. Decrypt and harvest those
  // first so they appear above every sub-question, just like chorcha's UI.
  if (decodeKey && typeof q.question === "string" && q.question.length > 0) {
    const parentText = cleanHtml(dcode(q.question, decodeKey));
    for (const u of extractImageUrls(parentText)) {
      if (!sharedImageSet.has(u)) {
        sharedImageSet.add(u);
        sharedImages.push(u);
      }
    }
  }
  // Also scan parent-level image-bearing fields that occasionally hold the
  // stimulus on legacy questions (image, stem, passage, imageUrl, images).
  const parentImageFields = ["image", "imageUrl", "stem", "passage"] as const;
  for (const f of parentImageFields) {
    const v = (q as Record<string, unknown>)[f];
    if (typeof v !== "string" || v.length === 0) continue;
    const decoded = decodeKey ? cleanHtml(dcode(v, decodeKey)) : cleanHtml(v);
    for (const u of extractImageUrls(decoded)) {
      if (!sharedImageSet.has(u)) {
        sharedImageSet.add(u);
        sharedImages.push(u);
      }
    }
    // Plain absolute URL (no HTML wrapping) — accept as-is.
    if (/^https?:\/\//i.test(decoded.trim()) && !sharedImageSet.has(decoded.trim())) {
      sharedImageSet.add(decoded.trim());
      sharedImages.push(decoded.trim());
    }
  }
  for (const sub of subList) {
    if (!sub || typeof sub !== "object") {
      subRecords.push({ obj: {}, rawText: "", images: [] });
      continue;
    }
    const subObj = sub as Record<string, unknown>;
    const rawText =
      typeof subObj.question === "string" ? cleanHtml(subObj.question) : "";
    const imgs = extractImageUrls(rawText);
    for (const u of imgs) {
      if (!sharedImageSet.has(u)) {
        sharedImageSet.add(u);
        sharedImages.push(u);
      }
    }
    subRecords.push({ obj: subObj, rawText, images: imgs });
  }

  const out: DecodedQuestion[] = [];
  for (let subIdx = 0; subIdx < subRecords.length; subIdx++) {
    const { obj: subObj, rawText } = subRecords[subIdx];
    if (!subObj || Object.keys(subObj).length === 0) continue;

    // Strip the shared stem images out of the inline question text — they're
    // hoisted into stemImages and rendered above, so leaving them inline
    // would show the diagram twice.
    const subQuestionText = rawText
      .replace(/\[IMG:[^\]]+\]/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    const options: DecodedOption[] = [];
    for (const letter of MCQ_OPTION_LETTERS) {
      const v = subObj[letter];
      if (typeof v === "string" && v.trim().length > 0) {
        options.push({ letter, text: cleanHtml(v) });
      }
    }

    const ans =
      typeof subObj.answer === "string" && subObj.answer.length > 0
        ? (subObj.answer as string)
        : null;

    const subSolution =
      typeof subObj.solution === "string" &&
      (subObj.solution as string).trim().length > 0
        ? cleanHtml(subObj.solution as string)
        : null;

    // AI explanation lookup: chorcha keys are usually `i-N` (zero-based),
    // but some entries also carry an `i-null` fallback. Use the indexed
    // entry first, then fall back to `i-null` as a last resort.
    const aiText =
      aiByIdx[subIdx] ??
      (typeof aiByIdx[-1] === "string" ? aiByIdx[-1] : null);

    out.push({
      id: `${parentId}-${subIdx + 1}`,
      index: 0, // assigned later in the renumber pass
      type: "mcq",
      question: subQuestionText,
      stemImages: [...sharedImages],
      options,
      parts: [],
      answer: ans,
      solution: subSolution,
      aiExplanation: aiText,
      extraFields: {
        topic,
        parent_id: parentId,
        sub_index: String(subIdx + 1),
        sub_total: String(subList.length),
        parent_type: "MCQ_N",
      },
      debug: {},
    });
  }
  return out.length > 0 ? out : null;
}

// Returns true if a decoded question is "stem-only" — no real text content,
// no options, no parts, no answer. These are passage stems whose sub-questions
// were emitted as separate top-level entries by chorcha; we merge their stem
// images into the next real question.
function isStemOnly(q: DecodedQuestion): boolean {
  const textLeft = q.question.replace(/\[IMG:[^\]]+\]/g, "").trim();
  const hasText = textLeft.length > 0;
  const hasOptions = q.options.length > 0;
  const hasParts = q.parts.length > 0;
  const hasAnswer = !!q.answer;
  const hasImages =
    q.stemImages.length > 0 || extractImageUrls(q.question).length > 0;
  return !hasText && !hasOptions && !hasParts && !hasAnswer && hasImages;
}

function collectStemImagesFromDecoded(q: DecodedQuestion): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const url of extractImageUrls(q.question)) {
    if (seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  for (const url of q.stemImages) {
    if (seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

function decodeQuestions(
  json: ChorchaReadResponse,
  decodeKey: string,
  typeHint: "mcq" | "cq" | null = null,
): { questions: DecodedQuestion[]; rawTotal: number; droppedByType: number } {
  const rawQuestions = json.data?.questions ?? [];
  const rawTotal = rawQuestions.length;

  // PASS 0 (MCQ_N expansion): chorcha's "creative MCQ" container type stores
  // its real content in `meta.question[]` as an array of plain-HTML sub-MCQs.
  // The top-level question/A/B/C/D fields on these entries are encrypted
  // garbage. Expand them into pre-decoded entries here, BEFORE the standard
  // decryption pipeline runs (which would otherwise produce empty rows).
  //
  // We tag each pre-decoded entry with its ORIGINAL position in the chorcha
  // payload so we can splice it back into the right slot later — preserving
  // chorcha's UI ordering (e.g. sub-questions appear at parent's slot, not
  // dumped at the end).
  type SlottedSub = { rawIndex: number; entries: DecodedQuestion[] };
  const slottedMcqN: SlottedSub[] = [];
  const carryRaw: RawQuestion[] = [];
  for (let rawIdx = 0; rawIdx < rawQuestions.length; rawIdx++) {
    const q = rawQuestions[rawIdx];
    const expanded = expandMcqN(q, decodeKey);
    if (expanded) {
      slottedMcqN.push({ rawIndex: rawIdx, entries: expanded });
    } else {
      carryRaw.push(q);
    }
  }

  // PASS 1: expand any parent that contains a nested sub-question array. Each
  // sub-question becomes its own top-level entry, with the parent's stem text
  // (and any stem images) carried forward.
  const expanded: RawQuestion[] = [];
  for (const q of carryRaw) {
    const subs = findSubQuestionArray(q);
    if (!subs) {
      expanded.push(q);
      continue;
    }
    // Build a "stem carrier": a shallow copy of the parent stripped of the
    // sub-question array, used to inherit stem text + images onto each child.
    const stemCarrier: RawQuestion = { ...q };
    for (const f of SUB_QUESTION_ARRAY_FIELDS) delete stemCarrier[f];
    // Inherit the parent's `question` (stem) onto each child if the child
    // doesn't carry its own. Preserve parent's image-bearing fields too.
    for (const sub of subs) {
      const merged: RawQuestion = { ...stemCarrier, ...sub };
      // If the child has its own `question` text but the parent's stem also
      // had content, glue them together so users see the passage above the
      // sub-question prompt.
      if (
        typeof q.question === "string" &&
        q.question.length > 0 &&
        typeof sub.question === "string" &&
        sub.question.length > 0 &&
        sub.question !== q.question
      ) {
        // We can't easily glue encrypted strings together — the dcode key is
        // applied per-field. So instead, drop the stem text and rely on
        // stemImages + the child's own question text. Any parent-only image
        // fields (image, stem, passage, etc.) are preserved by the spread.
      } else if (
        typeof sub.question !== "string" ||
        sub.question.length === 0
      ) {
        merged.question = q.question;
      }
      expanded.push(merged);
    }
  }

  // PASS 2: decode each entry.
  const decoded = expanded.map((q, i) =>
    decodeQuestion(q, i, decodeKey, typeHint),
  );

  // PASS 3: merge consecutive stem-only entries forward into the next real
  // question. This catches the case where chorcha emits the stem image as a
  // standalone top-level entry followed by the actual MCQs.
  const merged: DecodedQuestion[] = [];
  let pendingStemImages: string[] = [];
  for (const q of decoded) {
    if (isStemOnly(q)) {
      for (const url of collectStemImagesFromDecoded(q)) {
        if (!pendingStemImages.includes(url)) pendingStemImages.push(url);
      }
      continue;
    }
    if (pendingStemImages.length > 0) {
      const seen = new Set<string>([
        ...extractImageUrls(q.question),
        ...q.stemImages,
      ]);
      const fresh = pendingStemImages.filter((u) => !seen.has(u));
      q.stemImages = [...fresh, ...q.stemImages];
      pendingStemImages = [];
    }
    merged.push(q);
  }
  // Any trailing stem-only images at the very end have nowhere to attach —
  // surface them as their own entry so the user can still see them.
  if (pendingStemImages.length > 0) {
    merged.push({
      id: `stem-trailing-${merged.length}`,
      index: merged.length + 1,
      type: "unknown",
      question: "",
      stemImages: pendingStemImages,
      options: [],
      parts: [],
      answer: null,
      solution: null,
      aiExplanation: null,
      extraFields: {},
      debug: {},
    });
  }

  // Splice the pre-decoded MCQ_N sub-questions back into the stream at the
  // ORIGINAL chorcha-payload position. Sub-questions of an MCQ_N parent stay
  // adjacent and appear in the same slot the parent occupied — matching how
  // chorcha's UI numbers them (e.g. 18.1, 18.2 next to each other after #17).
  // We compute insertion points by counting how many non-MCQ_N raw entries
  // came before each parent, which is also the index into `merged`.
  const sortedSlots = [...slottedMcqN].sort(
    (a, b) => b.rawIndex - a.rawIndex,
  );
  const mergedAll: DecodedQuestion[] = [...merged];
  for (const slot of sortedSlots) {
    const insertAt = rawQuestions
      .slice(0, slot.rawIndex)
      .filter((rq) => !expandMcqN(rq)).length;
    const clampedAt = Math.min(insertAt, mergedAll.length);
    mergedAll.splice(clampedAt, 0, ...slot.entries);
  }

  // PASS 3.5 (image hoist): for EVERY entry — plain MCQ, CQ, MCQ_N — pull
  // any inline `[IMG:url]` markers out of the question text and prepend them
  // to `stemImages`. Chorcha authors sometimes drop the diagram BEFORE the
  // text and sometimes AFTER; hoisting normalizes the layout so the image
  // always renders above the question, matching the live chorcha UI's
  // expected reading order (stimulus → question → options).
  for (const q of mergedAll) {
    const inlineUrls = extractImageUrls(q.question);
    if (inlineUrls.length === 0) continue;
    const seen = new Set<string>(q.stemImages);
    const fresh: string[] = [];
    for (const u of inlineUrls) {
      if (!seen.has(u)) {
        seen.add(u);
        fresh.push(u);
      }
    }
    q.stemImages = [...q.stemImages, ...fresh];
    q.question = q.question
      .replace(/\[IMG:[^\]]+\]/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/^[\s\n]+|[\s\n]+$/g, "");
  }

  // PASS 4 (typeHint filter): when the user (or the URL slug) explicitly says
  // "this is an MCQ bank" or "this is a CQ bank", drop every entry whose
  // detected type is the OPPOSITE. This is what hides the empty CQ ghost
  // shells from an MCQ link, and vice-versa. "unknown"-typed entries are kept
  // either way (they may still carry useful images or text).
  // Don't physically drop the wrong-type entries — instead, tag them with
  // `hidden: true` so the frontend can render them behind a "Show hidden"
  // toggle. This preserves transparency: the user can always see what
  // chorcha sent, even when their typeOverride filter rejected it.
  const annotatedRaw = mergedAll.map((q) => {
    const wrongType =
      (typeHint === "mcq" && q.type === "cq") ||
      (typeHint === "cq" && q.type === "mcq");
    return { ...q, hidden: wrongType };
  });
  // SOFT HINT: if the typeHint filter would hide every single decoded
  // question (a chorcha taxonomy mismatch — e.g. a "-cq" bank URL whose
  // exams actually contain MCQ-typed questions), discard the filter and
  // show them all. Otherwise the user sees an empty exam and assumes the
  // decoder is broken.
  const allHidden =
    annotatedRaw.length > 0 && annotatedRaw.every((q) => q.hidden);
  const annotated = allHidden
    ? annotatedRaw.map((q) => ({ ...q, hidden: false }))
    : annotatedRaw;
  const droppedByType = annotated.filter((q) => q.hidden).length;

  // Re-number visible entries 1..N. Hidden entries keep a separate negative
  // index so the frontend can visually distinguish them in the show-all view.
  let visibleCounter = 0;
  const renumbered = annotated.map((q) => {
    if (q.hidden) return { ...q, index: -1 };
    visibleCounter += 1;
    return { ...q, index: visibleCounter };
  });
  return { questions: renumbered, rawTotal, droppedByType };
}

function summarizeExamType(
  questions: DecodedQuestion[],
): "mcq" | "cq" | "mixed" | "unknown" {
  if (questions.length === 0) return "unknown";
  const types = new Set(questions.map((q) => q.type));
  if (types.size === 1) {
    const only = Array.from(types)[0];
    if (only === "mcq" || only === "cq") return only;
    return "unknown";
  }
  if (types.has("mcq") && types.has("cq")) return "mixed";
  if (types.has("mcq")) return "mcq";
  if (types.has("cq")) return "cq";
  return "unknown";
}

async function decodeReadId(
  id: string,
  token: string,
  typeHint: "mcq" | "cq" | null = null,
  includeRaw = false,
): Promise<{
  host: string;
  questions: DecodedQuestion[];
  rawTotal: number;
  droppedByType: number;
  raw?: ChorchaReadResponse;
}> {
  let lastErr: unknown = null;
  for (const host of API_HOSTS) {
    try {
      const { json, decodeKey } = await fetchReadFromHost(host, id, token);
      const decoded = decodeQuestions(json, decodeKey, typeHint);
      return {
        host,
        ...decoded,
        ...(includeRaw ? { raw: json } : {}),
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error("All upstream hosts failed");
}

async function persistDecodeJob(args: {
  sourceKind: "read" | "question-bank";
  sourceInput: string;
  examId: string | null;
  examName: string | null;
  bankSlug: string | null;
  host: string | null;
  rawTotal: number;
  visibleTotal: number;
  examType: string | null;
  questions: DecodedQuestion[];
}): Promise<number | null> {
  try {
    const [job] = await db
      .insert(decodeJobsTable)
      .values({
        sourceKind: args.sourceKind,
        sourceInput: args.sourceInput,
        examId: args.examId,
        examName: args.examName,
        bankSlug: args.bankSlug,
        host: args.host,
        rawTotal: args.rawTotal,
        visibleTotal: args.visibleTotal,
        examType: args.examType,
      })
      .returning({ id: decodeJobsTable.id });
    if (!job) return null;
    if (args.questions.length === 0) return job.id;

    const rows: InsertDecodedQuestion[] = args.questions.map((q) => {
      const parentId =
        typeof q.extraFields?.["__mcqn_parent_id"] === "string"
          ? q.extraFields["__mcqn_parent_id"]
          : null;
      const subIndexRaw = q.extraFields?.["__mcqn_sub_index"];
      const subIndex =
        typeof subIndexRaw === "string" && /^\d+$/.test(subIndexRaw)
          ? Number(subIndexRaw)
          : null;
      return {
        jobId: job.id,
        chorchaId: q.id,
        questionIndex: q.index,
        type: q.type,
        questionText: q.question,
        options: q.options,
        parts: q.parts,
        answer: q.answer,
        solution: q.solution,
        aiExplanation: q.aiExplanation,
        stemImages: q.stemImages,
        parentId,
        subIndex,
        extraFields: q.extraFields,
        hidden: q.hidden ?? false,
      };
    });
    // Sequential per-row insert. Slower than batched chunks, but each row's
    // success is independent — a single bad row can't poison a chunk, and we
    // get clean per-row conflict handling against the (jobId, chorchaId)
    // unique index. Order is preserved in the DB by createdAt + id.
    for (const row of rows) {
      try {
        await db
          .insert(decodedQuestionsTable)
          .values(row)
          .onConflictDoNothing();
      } catch {
        // Skip individual row failures (oversized text, malformed jsonb, ...)
        // so one row never tanks the whole save.
      }
    }
    return job.id;
  } catch {
    return null;
  }
}

router.get("/jobs", async (_req, res) => {
  try {
    const rows = await db
      .select({
        id: decodeJobsTable.id,
        sourceKind: decodeJobsTable.sourceKind,
        sourceInput: decodeJobsTable.sourceInput,
        examId: decodeJobsTable.examId,
        examName: decodeJobsTable.examName,
        bankSlug: decodeJobsTable.bankSlug,
        rawTotal: decodeJobsTable.rawTotal,
        visibleTotal: decodeJobsTable.visibleTotal,
        examType: decodeJobsTable.examType,
        decodedAt: decodeJobsTable.decodedAt,
        questionCount: sql<number>`count(${decodedQuestionsTable.id})::int`,
      })
      .from(decodeJobsTable)
      .leftJoin(
        decodedQuestionsTable,
        eq(decodedQuestionsTable.jobId, decodeJobsTable.id),
      )
      .groupBy(decodeJobsTable.id)
      .orderBy(desc(decodeJobsTable.decodedAt))
      .limit(100);
    return res.json({ jobs: rows });
  } catch (err) {
    const message = err instanceof Error ? err.message : "List failed";
    return res.status(500).json({ error: message });
  }
});

router.get("/jobs/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    return res.status(400).json({ error: "Invalid job id" });
  }
  try {
    const [job] = await db
      .select()
      .from(decodeJobsTable)
      .where(eq(decodeJobsTable.id, id));
    if (!job) return res.status(404).json({ error: "Job not found" });
    const questions = await db
      .select()
      .from(decodedQuestionsTable)
      .where(eq(decodedQuestionsTable.jobId, id))
      .orderBy(decodedQuestionsTable.questionIndex);
    return res.json({ job, questions });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Fetch failed";
    return res.status(500).json({ error: message });
  }
});

router.post("/decode", async (req, res) => {
  const rawInput =
    typeof req.body?.input === "string"
      ? req.body.input
      : typeof req.body?.id === "string"
        ? req.body.id
        : "";
  const rawToken =
    typeof req.body?.token === "string" ? req.body.token : "";
  const token = extractToken(rawToken) ?? "";

  if (!token) {
    return res.status(400).json({
      error:
        "Missing token. Paste your 'token' cookie value, a Cookie-Editor JSON export, or a 'token=...' header.",
    });
  }

  const qbSlug = extractQuestionBankSlug(rawInput);
  // Manual type override from the form takes priority over URL slug detection.
  // Accepts "mcq" / "cq" / "auto" (or absent) — anything else is ignored.
  const rawTypeOverride =
    typeof req.body?.typeOverride === "string"
      ? req.body.typeOverride.trim().toLowerCase()
      : "";
  const manualTypeHint: "mcq" | "cq" | null =
    rawTypeOverride === "mcq" || rawTypeOverride === "cq"
      ? rawTypeOverride
      : null;
  // URL-derived hint: an `-mcq` / `-cq` token in the URL or slug pins the
  // question type for the entire bank/exam, beating chorcha's own `type` field
  // when they disagree (the `-mcq` bank we're loading really IS all MCQs even
  // if a question carries `type: "CQ"` for legacy reasons).
  const urlTypeHint =
    manualTypeHint ??
    extractBankTypeHint(rawInput) ??
    (qbSlug ? extractBankTypeHint(qbSlug) : null);
  if (qbSlug) {
    let bankJson: ChorchaQuestionBankResponse | null = null;
    let bankErr: unknown = null;
    for (const host of API_HOSTS) {
      try {
        bankJson = await fetchQuestionBankFromHost(host, qbSlug, token);
        break;
      } catch (err) {
        bankErr = err;
        req.log.warn({ err, host }, "Question bank host failed, trying next");
      }
    }
    if (!bankJson) {
      const message =
        bankErr instanceof Error ? bankErr.message : "Question bank fetch failed";
      return res.status(502).json({ error: message });
    }

    const exams = bankJson.data?.exams ?? [];
    if (exams.length === 0) {
      return res.status(404).json({
        error: `No exams found in question bank '${qbSlug}'.`,
      });
    }

    // Decode each exam in parallel (HTTP only — DB save is queued separately
    // below so writes happen sequentially in the background and don't slow
    // down the response). For MCQ-only banks (`-mcq` slug), `urlTypeHint`
    // hides CQ entries inside each exam so the user never has to wait on
    // CQ-specific work they didn't ask for.
    type DecodedOk = {
      kind: "ok";
      id: string;
      name: string | null;
      host: string;
      total: number;
      rawTotal: number;
      droppedByType: number;
      questions: DecodedQuestion[];
      qCount: number | null;
      duration: number | null;
      examType: "mcq" | "cq" | "mixed" | "unknown";
    };
    type DecodedErr = {
      kind: "err";
      id: string;
      name: string | null;
      qCount: number | null;
      duration: number | null;
      error: string;
    };

    const settled = await Promise.allSettled(
      exams.map(async (exam): Promise<DecodedOk | DecodedErr> => {
        const id = exam._id ?? exam.short_name ?? "";
        const qCount = typeof exam.qCount === "number" ? exam.qCount : null;
        const duration =
          typeof exam.duration === "number" ? exam.duration : null;
        if (!id) {
          return {
            kind: "err",
            id: "",
            name: exam.name ?? null,
            qCount,
            duration,
            error: "Exam is missing an id",
          };
        }
        try {
          const { host, questions, rawTotal, droppedByType } =
            await decodeReadId(id, token, urlTypeHint);
          const visible = questions.filter((q) => !q.hidden);
          const examType = summarizeExamType(visible);
          return {
            kind: "ok",
            id,
            name: exam.name ?? null,
            host,
            total: visible.length,
            rawTotal,
            droppedByType,
            questions,
            qCount,
            duration,
            examType,
          };
        } catch (err) {
          const message =
            err instanceof Error ? err.message : "Decode failed";
          return {
            kind: "err",
            id,
            name: exam.name ?? null,
            qCount,
            duration,
            error: message,
          };
        }
      }),
    );

    const decodedExams: Array<DecodedOk | DecodedErr> = settled.map((s) =>
      s.status === "fulfilled"
        ? s.value
        : {
            kind: "err" as const,
            id: "",
            name: null,
            qCount: null,
            duration: null,
            error:
              s.reason instanceof Error ? s.reason.message : String(s.reason),
          },
    );

    // Persist each successful exam to the DB SEQUENTIALLY, in the background,
    // after we've already returned the decoded results to the user. The
    // user-facing response is not blocked on DB writes.
    setImmediate(async () => {
      for (const ex of decodedExams) {
        if (ex.kind !== "ok") continue;
        try {
          await persistDecodeJob({
            sourceKind: "question-bank",
            sourceInput: rawInput,
            examId: ex.id,
            examName: ex.name,
            bankSlug: qbSlug,
            host: ex.host,
            rawTotal: ex.rawTotal,
            visibleTotal: ex.total,
            examType: ex.examType,
            questions: ex.questions,
          });
        } catch (err) {
          req.log.warn(
            { err, examId: ex.id },
            "Background persistDecodeJob failed",
          );
        }
      }
    });

    const results: Array<DecodedExamResult | DecodedExamError> =
      decodedExams.map((ex) =>
        ex.kind === "ok"
          ? {
              id: ex.id,
              name: ex.name,
              host: ex.host,
              total: ex.total,
              rawTotal: ex.rawTotal,
              droppedByType: ex.droppedByType,
              questions: ex.questions,
              qCount: ex.qCount,
              duration: ex.duration,
              examType: ex.examType,
              // savedJobId is not yet known (DB write happens in background).
              // Frontend uses chorcha question id for save-ai routing instead.
              savedJobId: null,
              ok: true,
            }
          : {
              id: ex.id,
              name: ex.name,
              qCount: ex.qCount,
              duration: ex.duration,
              ok: false,
              error: ex.error,
            },
      );

    return res.json({
      kind: "question-bank" as const,
      slug: qbSlug,
      totalExams: exams.length,
      exams: results,
    });
  }

  const id = extractReadId(rawInput);
  if (!id) {
    return res.status(400).json({
      error:
        "Provide a Chorcha read URL (chorcha.net/read/<id>), a question-bank URL (chorcha.net/question-bank/<slug>), or just an id.",
    });
  }

  try {
    const { host, questions, rawTotal, droppedByType } = await decodeReadId(
      id,
      token,
      urlTypeHint,
    );
    const visible = questions.filter((q) => !q.hidden);
    const examType = summarizeExamType(visible);
    const savedJobId = await persistDecodeJob({
      sourceKind: "read",
      sourceInput: rawInput,
      examId: id,
      examName: null,
      bankSlug: null,
      host,
      rawTotal,
      visibleTotal: visible.length,
      examType,
      questions,
    });
    return res.json({
      kind: "read" as const,
      id,
      host,
      total: visible.length,
      rawTotal,
      droppedByType,
      examType,
      questions,
      savedJobId,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Decode failed";
    return res.status(502).json({ error: message });
  }
});

router.post("/generate-solution", async (req, res) => {
  const rawToken =
    typeof req.body?.token === "string" ? req.body.token : "";
  const token = extractToken(rawToken) ?? "";
  const qId = typeof req.body?.qId === "string" ? req.body.qId.trim() : "";
  const cqTypeRaw =
    typeof req.body?.cqType === "string" ? req.body.cqType.trim() : "";
  // Pass cq_type through for CQ parts (A/B/C/D/E). For MCQ, omit it — chorcha
  // errors out ('Error solving question') when given cq_type='MCQ', but works
  // fine when cq_type is absent.
  const cqType =
    cqTypeRaw && /^[A-E]$/i.test(cqTypeRaw) ? cqTypeRaw.toUpperCase() : null;
  const regenerate = req.body?.regenerate === true;

  if (!token) {
    return res
      .status(400)
      .json({ error: "Missing token. Paste your chorcha session token." });
  }
  if (!qId) {
    return res.status(400).json({ error: "Missing qId." });
  }

  // MCQ_N sub-questions can't be re-generated by the bot (no per-sub endpoint
  // exists upstream). The frontend already gates this — both the manual
  // "Generate" button and the bulk auto-fill collector skip MCQ_N subs. To
  // catch the rare case where the call still leaks through (stale UI, direct
  // curl, etc.), the caller may pass `isMcqNSub: true` for an immediate
  // friendly error instead of a generic upstream failure. We deliberately do
  // NOT pattern-match on the id shape because real chorcha ids regularly
  // contain `-<digits>` suffixes that look identical to our synthetic subs.
  if (req.body?.isMcqNSub === true) {
    return res.status(422).json({
      error:
        "Grouped MCQ explanations can't be re-generated individually — chorcha only ships them as a bundle with the original decode.",
    });
  }

  try {
    const html = await fetchGeneratedSolution(token, qId, cqType, regenerate);
    return res.json({
      qId,
      cqType,
      solution: cleanHtml(html),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Generate failed";
    req.log.warn({ err, qId, cqType }, "generate-solution failed");
    return res.status(502).json({ error: message });
  }
});

// Persist an AI explanation back to every saved decoded_questions row that
// matches the chorcha id. Called by the frontend in the background after each
// successful auto-fill / generate, so users see explanations not only in the
// current session but also when they re-decode the same exam later.
router.post("/save-ai", async (req, res) => {
  const chorchaId =
    typeof req.body?.chorchaId === "string" ? req.body.chorchaId.trim() : "";
  const aiText =
    typeof req.body?.aiText === "string" ? req.body.aiText : "";
  const cqTypeRaw =
    typeof req.body?.cqType === "string" ? req.body.cqType.trim() : "";
  const cqType =
    cqTypeRaw && /^[A-E]$/i.test(cqTypeRaw) ? cqTypeRaw.toUpperCase() : null;

  if (!chorchaId) {
    return res.status(400).json({ error: "Missing chorchaId." });
  }
  if (!aiText) {
    return res.status(400).json({ error: "Missing aiText." });
  }

  try {
    if (cqType === null) {
      // MCQ explanation: write straight into the ai_explanation column.
      const updated = await db
        .update(decodedQuestionsTable)
        .set({ aiExplanation: aiText })
        .where(eq(decodedQuestionsTable.chorchaId, chorchaId))
        .returning({ id: decodedQuestionsTable.id });
      return res.json({ updated: updated.length, kind: "mcq" as const });
    }

    // CQ part explanation: parts is a JSONB array. Update the matching part's
    // `aiSolution` field via jsonb_set on every matching row. Done one row at
    // a time so failures stay isolated.
    const targets = await db
      .select({
        id: decodedQuestionsTable.id,
        parts: decodedQuestionsTable.parts,
      })
      .from(decodedQuestionsTable)
      .where(eq(decodedQuestionsTable.chorchaId, chorchaId));

    let updated = 0;
    for (const row of targets) {
      const parts = Array.isArray(row.parts)
        ? (row.parts as Array<Record<string, unknown>>)
        : [];
      const idx = parts.findIndex(
        (p) => typeof p?.key === "string" && p.key === cqType,
      );
      if (idx === -1) continue;
      const newParts = parts.map((p, i) =>
        i === idx ? { ...p, aiSolution: aiText } : p,
      );
      try {
        await db
          .update(decodedQuestionsTable)
          .set({ parts: newParts })
          .where(eq(decodedQuestionsTable.id, row.id));
        updated += 1;
      } catch {
        // Skip individual row failures.
      }
    }
    return res.json({ updated, kind: "cq" as const });
  } catch (err) {
    req.log.warn({ err, chorchaId, cqType }, "save-ai failed");
    const message = err instanceof Error ? err.message : "Save failed";
    return res.status(500).json({ error: message });
  }
});

// PATCH /questions/:chorchaId — update question text, options, solution or parts.
// Called whenever the user edits a decoded question inline on the frontend.
router.patch("/questions/:chorchaId", requireAuth, async (req, res) => {
  const { chorchaId } = req.params;
  const { question, options, solution, parts } = req.body as {
    question?: string;
    options?: Array<{ letter: string; text: string }>;
    solution?: string | null;
    parts?: Array<{ key: string; label: string; text: string; solution: string | null; aiSolution: string | null }>;
  };

  if (!chorchaId) return res.status(400).json({ error: "Missing chorchaId" });

  try {
    const rows = await db
      .select({ id: decodedQuestionsTable.id })
      .from(decodedQuestionsTable)
      .where(eq(decodedQuestionsTable.chorchaId, String(chorchaId)));

    if (rows.length === 0) return res.status(404).json({ error: "Question not found" });

    const patch: Record<string, unknown> = {};
    if (question !== undefined) patch.questionText = question;
    if (solution !== undefined) patch.solution = solution;
    if (options !== undefined) patch.options = options;
    if (parts !== undefined) patch.parts = parts;

    if (Object.keys(patch).length > 0) {
      for (const row of rows) {
        await db
          .update(decodedQuestionsTable)
          .set(patch)
          .where(eq(decodedQuestionsTable.id, row.id));
      }
    }

    return res.json({ ok: true, updated: rows.length });
  } catch (err) {
    req.log.warn({ err, chorchaId }, "patch-question failed");
    const message = err instanceof Error ? err.message : "Update failed";
    return res.status(500).json({ error: message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Image proxy.
//
// Why: chorcha images live on a few CDN-style hosts (assets.chorcha.net,
// chorcha.net, etc.). Some of those hosts occasionally hot-link-block, and
// some images require the user's session cookie to resolve. By proxying every
// image through our backend with the same Cookie/Authorization headers we
// use for the JSON API, we get reliable rendering everywhere.
//
// The frontend rewrites every image src to /api/chorcha/image?url=<encoded>
// and the user's token is appended. We restrict the proxy to known chorcha
// hosts so this can't be turned into an open-relay image fetcher.
// ─────────────────────────────────────────────────────────────────────────────
const ALLOWED_IMAGE_HOST_SUFFIXES = [
  "chorcha.net",
  "testmozusercontent.com",
];

function isAllowedImageHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return ALLOWED_IMAGE_HOST_SUFFIXES.some(
    (suffix) => h === suffix || h.endsWith(`.${suffix}`),
  );
}

router.get("/image", async (req, res) => {
  const url = typeof req.query.url === "string" ? req.query.url : "";
  const rawToken = typeof req.query.token === "string" ? req.query.token : "";
  const token = extractToken(rawToken) ?? "";

  if (!url) {
    return res.status(400).json({ error: "Missing url query parameter." });
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return res.status(400).json({ error: "url is not a valid URL." });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return res.status(400).json({ error: "url must be http or https." });
  }
  if (!isAllowedImageHost(parsed.hostname)) {
    return res
      .status(403)
      .json({ error: `Host '${parsed.hostname}' not allowed.` });
  }

  // Try the requested URL first, then walk through known chorcha image hosts
  // as fallbacks (preserving path + search). This covers the case where an
  // upstream image was relocated between assets.chorcha.net and a sibling.
  const fallbackHosts = [
    parsed.hostname,
    "assets.chorcha.net",
    "chorcha.net",
    "cdn.chorcha.net",
    "media.chorcha.net",
    "api.chorcha.net",
  ];
  const tried = new Set<string>();
  let lastErr: unknown = null;
  for (const host of fallbackHosts) {
    if (tried.has(host)) continue;
    tried.add(host);
    const target = `${parsed.protocol}//${host}${parsed.pathname}${parsed.search}`;
    try {
      const headers: Record<string, string> = {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        Referer: "https://chorcha.net/",
      };
      if (token) {
        headers["Cookie"] = `token=${token}`;
        headers["Authorization"] = `Bearer ${token}`;
      }
      const upstream = await fetch(target, { headers });
      if (!upstream.ok || !upstream.body) {
        lastErr = new Error(`${host} returned ${upstream.status}`);
        continue;
      }
      const ct = upstream.headers.get("content-type") ?? "";
      if (!ct.startsWith("image/") && ct !== "application/octet-stream") {
        // Refuse to serve HTML/JSON masquerading as the image (e.g. a 200 OK
        // login page). Try the next fallback host instead.
        lastErr = new Error(
          `${host} returned non-image content-type '${ct}'`,
        );
        continue;
      }
      res.setHeader("Content-Type", ct);
      const cl = upstream.headers.get("content-length");
      if (cl) res.setHeader("Content-Length", cl);
      // Cache aggressively — image URLs are content-addressed by chorcha so
      // the bytes for a given URL never change.
      res.setHeader("Cache-Control", "public, max-age=86400, immutable");
      const buf = Buffer.from(await upstream.arrayBuffer());
      return res.status(200).send(buf);
    } catch (err) {
      lastErr = err;
    }
  }

  const message = lastErr instanceof Error ? lastErr.message : "Image fetch failed";
  req.log.warn({ url, message }, "image proxy failed across all hosts");
  return res.status(502).json({ error: message });
});

// ============================================================================
// AI Chat — free-form study tutor backed by Gemini.
// chorcha's own bot endpoint (`/ragger/ques-solve`) only accepts a question
// ID, not free-form prompts, so this route uses Gemini via Replit AI
// Integrations to power a Bengali-friendly study chat.
// ============================================================================
type ChatMessage = { role: "user" | "assistant"; content: string };

const AI_CHAT_SYSTEM_PROMPT = `তুমি "Chorcha AI" — Bangladeshi HSC, SSC, ভর্তি ও মেডিকেল প্রস্তুতির জন্য একজন সাহায্যকারী টিউটর।
- ছাত্রছাত্রীরা যে প্রশ্ন করে তার সঠিক, সংক্ষিপ্ত ও পরিষ্কার উত্তর দাও।
- যদি ছাত্র Bangla তে জিজ্ঞাসা করে, Bangla তে উত্তর দাও। যদি ইংরেজিতে করে, ইংরেজিতে দাও।
- পদার্থ, রসায়ন, জীববিজ্ঞান, গণিত, বাংলা, ইংরেজি — সব বিষয়ে সাহায্য করো।
- যদি প্রশ্ন একটি MCQ হয়, প্রথমে সঠিক option বলো, তারপর সংক্ষেপে কেন।
- যদি CQ / সৃজনশীল হয়, ক/খ/গ/ঘ — প্রতিটির জন্য structured answer দাও।
- কোনো গণিত থাকলে \\( ... \\) বা \\[ ... \\] LaTeX format ব্যবহার করো।
- উত্তর সবসময় ছাত্রবান্ধব, encouraging tone-এ দাও।`;

router.post("/ai-chat", async (req, res) => {
  try {
    const { messages } = (req.body ?? {}) as { messages?: ChatMessage[] };
    if (!Array.isArray(messages) || messages.length === 0) {
      return res
        .status(400)
        .json({ error: "messages array is required (and non-empty)" });
    }
    const cleaned: ChatMessage[] = messages
      .filter(
        (m) =>
          m &&
          (m.role === "user" || m.role === "assistant") &&
          typeof m.content === "string" &&
          m.content.trim().length > 0,
      )
      .slice(-20); // last 20 turns max
    if (cleaned.length === 0 || cleaned[cleaned.length - 1].role !== "user") {
      return res
        .status(400)
        .json({ error: "last message must be a non-empty user turn" });
    }

    const baseUrl = process.env.AI_INTEGRATIONS_GEMINI_BASE_URL;
    const apiKey = process.env.AI_INTEGRATIONS_GEMINI_API_KEY;
    if (!baseUrl || !apiKey) {
      return res.status(503).json({
        error:
          "AI chat is not configured. Missing AI_INTEGRATIONS_GEMINI_* env vars.",
      });
    }

    const { GoogleGenAI } = await import("@google/genai");
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { apiVersion: "", baseUrl },
    });

    const contents = cleaned.map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));

    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents,
      config: {
        systemInstruction: AI_CHAT_SYSTEM_PROMPT,
        maxOutputTokens: 8192,
      },
    });

    const reply =
      response.text?.trim() ||
      "দুঃখিত, এখন উত্তর তৈরি করতে পারিনি। আবার চেষ্টা করো।";
    return res.json({ reply });
  } catch (err) {
    req.log.warn({ err }, "ai-chat failed");
    const message =
      err instanceof Error ? err.message : "Unknown AI chat error";
    return res.status(502).json({ error: message });
  }
});

export default router;
