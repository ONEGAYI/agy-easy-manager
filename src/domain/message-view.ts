import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { renderNextStep } from "../copy/agent-copy.js";
import { redactUnparsedLine, type Redactor } from "../security/redaction.js";
import type { Directory } from "./directory.js";
import { DomainError } from "./errors.js";
import { createTextFilter, createTextMatcher } from "./search.js";

const stepNumber = z.int().nonnegative();
const turnNumber = z.int().positive();
const charLimit = z.int().min(1).max(32_000);
const COMPACT = "transcript.jsonl";
const FULL = "transcript_full.jsonl";
const PREVIEW_CHARS = 160;
const MAX_TRANSCRIPT_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TRANSCRIPT_LINE_BYTES = 2 * 1024 * 1024;
const REGEX_BATCH_CHARS = 512 * 1024;
const REGEX_BATCH_TURNS = 512;

export const messageViewInput = z.strictObject({
  conversation: z.string().trim().min(1),
  mode: z.enum(["outline", "turns", "step"]).optional(),
  turnRange: z.tuple([turnNumber, turnNumber]).optional(),
  tail: turnNumber.optional(),
  query: z.string().optional(),
  matchMode: z.enum(["substring", "regex"]).optional(),
  maxChars: charLimit.optional(),
  stepIndex: stepNumber.optional(),
  offset: stepNumber.optional(),
  limit: charLimit.optional(),
}).refine(({ mode, stepIndex, turnRange }) => (mode !== "step" || stepIndex !== undefined)
  && (!turnRange || turnRange[0] <= turnRange[1]));

const turnLocation = z.object({
  turnIndex: turnNumber,
  stepRange: z.tuple([stepNumber, stepNumber]),
  startedAt: z.string().nullable(),
  model: z.string().nullable(),
  inputKind: z.enum(["user", "system"]),
  hasError: z.boolean(),
  errorSteps: z.array(stepNumber),
});
const dialogueTurn = turnLocation.extend({
  input: z.string(),
  toolNames: z.array(z.string()),
  finalReply: z.string().nullable(),
  finalReplyStepIndex: stepNumber.nullable(),
});
const identity = z.object({ conversationId: z.string(), projectId: z.string() });
const turnPage = identity.extend({ workspacePaths: z.array(z.string()), totalTurns: turnNumber, nextStep: z.string() });

export const messageViewResults = {
  outline: turnPage.extend({ turns: z.array(turnLocation.extend({
    endedAt: z.string().nullable(), inputPreview: z.string(), toolCallCount: stepNumber, finalReplyPreview: z.string().nullable(),
  })) }),
  turns: turnPage.extend({ turns: z.array(dialogueTurn), truncated: z.boolean() }),
  step: identity.extend({
    stepIndex: stepNumber, sourceFile: z.enum([FULL, COMPACT]), totalChars: stepNumber, offset: stepNumber, limit: charLimit,
    content: z.string(), hasMore: z.boolean(), nextOffset: stepNumber.optional(), nextStep: z.string().optional(),
  }),
};

export type MessageViewInput = z.infer<typeof messageViewInput>;
export type MessageView = z.infer<(typeof messageViewResults)[keyof typeof messageViewResults]>;
type DialogueTurn = z.infer<typeof dialogueTurn>;
export type TranscriptTurn = DialogueTurn & { endedAt: string | null; toolCallCount: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonLine(line: string): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    // 宿主仍在追加转录时，末行可能尚未写完。
    return;
  }
}

function parseStep(row: unknown) {
  if (!isRecord(row)) return;
  const { step_index: stepIndex, type } = row;
  if (typeof stepIndex === "number" && Number.isSafeInteger(stepIndex) && stepIndex >= 0 && typeof type === "string" && type) {
    return { stepIndex, type, row };
  }
}

function turnInputKind({ type, row }: NonNullable<ReturnType<typeof parseStep>>): TranscriptTurn["inputKind"] | undefined {
  if (type === "USER_INPUT" && row.source === "USER_EXPLICIT") return "user";
  if (type === "SYSTEM_MESSAGE" && row.source === "SYSTEM") return "system";
}

const stringOrNull = (value: unknown) => typeof value === "string" ? value : null;
const failure = /(?:^|_)(?:FAILED|FAILURE|ERROR)$/i;

async function* parseTurns(lines: Iterable<string> | AsyncIterable<string>): AsyncGenerator<TranscriptTurn> {
  const toolNames = new Set<string>();
  let turnIndex = 0;
  let current: TranscriptTurn | undefined;
  for await (const line of lines) {
    const step = parseStep(parseJsonLine(line));
    if (!step) continue;
    const { stepIndex, type, row } = step;
    const at = stringOrNull(row.created_at);
    const inputKind = turnInputKind(step);
    if (inputKind) {
      if (current) yield current;
      toolNames.clear();
      current = {
        turnIndex: ++turnIndex, stepRange: [stepIndex, stepIndex], startedAt: at, endedAt: at, model: null,
        inputKind, input: stringOrNull(row.content) ?? "", toolNames: [], toolCallCount: 0,
        finalReply: null, finalReplyStepIndex: null, hasError: false, errorSteps: [],
      };
    }
    if (!current) continue;
    current.stepRange[1] = stepIndex;
    if (at !== null) current.endedAt = at;
    if (type === "ERROR_MESSAGE" || failure.test(stringOrNull(row.status) ?? "")) {
      current.hasError = true;
      current.errorSteps.push(stepIndex);
    }
    if (type !== "PLANNER_RESPONSE") continue;
    const model = stringOrNull(row.model);
    if (model?.trim()) current.model = model;

    const calls = row.tool_calls;
    // 只有该回合最后一条 planner 回复可以是最终正文。
    current.finalReply = null;
    current.finalReplyStepIndex = null;
    if (Array.isArray(calls) && calls.length > 0) {
      current.toolCallCount += calls.length;
      for (const call of calls) {
        if (isRecord(call) && typeof call.name === "string" && call.name && !toolNames.has(call.name)) {
          toolNames.add(call.name);
          current.toolNames.push(call.name);
        }
      }
    } else if (calls == null || Array.isArray(calls)) {
      current.finalReply = stringOrNull(row.content);
      current.finalReplyStepIndex = current.finalReply === null ? null : stepIndex;
    }
  }
  if (current) yield current;
}

/** 按 JSONL 记录顺序返回未裁剪的回合；不依赖 Gateway、时钟或持久化状态。 */
export async function parseTranscriptTurns(transcript: string | Iterable<string> | AsyncIterable<string>): Promise<TranscriptTurn[]> {
  return collectTurns(parseTurns(typeof transcript === "string" ? transcript.split(/\r?\n/) : transcript));
}

async function collectTurns(source: AsyncIterable<TranscriptTurn>): Promise<TranscriptTurn[]> {
  const turns: TranscriptTurn[] = [];
  for await (const turn of source) turns.push(turn);
  return turns;
}

function logsDirectory(appDataDir: string, conversationId: string) {
  if (!conversationId || /[^a-z0-9-]/i.test(conversationId)) {
    throw new DomainError("INVALID_ARGUMENT", "无效的 Conversation ID");
  }
  return join(appDataDir, "brain", conversationId, ".system_generated", "logs");
}

async function* readLines(
  dir: string, file: typeof COMPACT | typeof FULL, signal?: AbortSignal, mode: "view" | "probe" = "view",
) {
  const path = join(dir, file);
  const fileLimit = () => new DomainError("TRANSCRIPT_LIMIT_EXCEEDED", `转录文件 ${file} 超过 64 MiB 上限`);
  const lineLimit = () => new DomainError("TRANSCRIPT_LIMIT_EXCEEDED", `转录文件 ${file} 单行超过 2 MiB 上限`);
  let fileWasPresent = false;
  try {
    signal?.throwIfAborted();
    const info = await stat(path);
    fileWasPresent = true;
    signal?.throwIfAborted();
    if (!info.isFile()) throw new DomainError("INVALID_ARGUMENT", `转录路径不是普通文件：${file}`);
    if (mode === "view" && info.size > MAX_TRANSCRIPT_FILE_BYTES) throw fileLimit();
    const stream = createReadStream(path, { signal });
    let totalBytes = 0;
    let parts: Buffer[] = [];
    let lineBytes = 0;
    try {
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        signal?.throwIfAborted();
        totalBytes += chunk.length;
        // 也限制打开以后仍在追加的文件。
        if (mode === "view" && totalBytes > MAX_TRANSCRIPT_FILE_BYTES) throw fileLimit();
        for (let start = 0; start < chunk.length;) {
          signal?.throwIfAborted();
          const newline = chunk.indexOf(0x0a, start);
          const end = newline === -1 ? chunk.length : newline;
          if (lineBytes <= MAX_TRANSCRIPT_LINE_BYTES) {
            lineBytes += end - start;
            if (lineBytes > MAX_TRANSCRIPT_LINE_BYTES) {
              if (mode === "view") throw lineLimit();
              parts = []; // 起轮探测丢弃超长行，直到下一条记录开始。
            } else if (start < end) parts.push(chunk.subarray(start, end));
          }
          if (newline === -1) break;
          if (lineBytes <= MAX_TRANSCRIPT_LINE_BYTES) {
            const line = parts.length === 1 ? parts[0] : Buffer.concat(parts, lineBytes);
            yield line.toString("utf8", 0, line.at(-1) === 0x0d ? line.length - 1 : line.length);
          }
          parts = [];
          lineBytes = 0;
          start = end + 1;
        }
      }
      signal?.throwIfAborted();
      if (lineBytes && lineBytes <= MAX_TRANSCRIPT_LINE_BYTES) {
        yield Buffer.concat(parts, lineBytes).toString("utf8");
      }
    } finally {
      stream.destroy();
    }
  } catch (error) {
    // 起轮探测可以跳过原本不存在的投影，不能把中途轮替当作已读到 EOF。
    if (mode === "probe" && fileWasPresent) throw error;
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

export function readCompactTranscriptLines(appDataDir: string, conversationId: string, signal?: AbortSignal) {
  return readLines(logsDirectory(appDataDir, conversationId), COMPACT, signal);
}

/** Compact 和 Full 是同一转录的两种投影，只扫描第一个含有效回合的文件。 */
export async function* iterateTranscriptTurns(appDataDir: string, conversationId: string, signal?: AbortSignal) {
  const dir = logsDirectory(appDataDir, conversationId);
  for (const file of [COMPACT, FULL] as const) {
    let found = false;
    for await (const turn of parseTurns(readLines(dir, file, signal))) {
      found = true;
      yield turn;
    }
    if (found) return;
  }
}

export function readTranscriptTurns(appDataDir: string, conversationId: string, signal?: AbortSignal): Promise<TranscriptTurn[]> {
  return collectTurns(iterateTranscriptTurns(appDataDir, conversationId, signal));
}

/** 命中首个有效起轮步骤即停止，不受 Message View 的整文件上限限制。 */
export async function hasInitializedTurnPrefix(
  appDataDir: string, conversationId: string, { signal }: { signal?: AbortSignal } = {},
): Promise<boolean> {
  const dir = logsDirectory(appDataDir, conversationId);
  try {
    for (const file of [COMPACT, FULL] as const) {
      for await (const line of readLines(dir, file, signal, "probe")) {
        const step = parseStep(parseJsonLine(line));
        if (step && turnInputKind(step)) return true;
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (!(error instanceof DomainError) && error instanceof Error && "code" in error) {
      throw new DomainError("GATEWAY_UNAVAILABLE", "暂无法读取目标 Conversation 转录，请重试");
    }
    throw error;
  }
  signal?.throwIfAborted();
  return false;
}

function noTranscript() {
  return new DomainError("NOT_FOUND", "目标 Conversation 尚无有效转录记录，可能是 0 轮未初始化会话");
}

// 字符按 Unicode 码点计数，避免截断或分页拆开代理对。
function takeChars(text: string, max: number) {
  let count = 0;
  let end = 0;
  for (const char of text) {
    if (count === max) break;
    count++;
    end += char.length;
  }
  return { text: text.slice(0, end), count };
}

function preview(text: string): string {
  const source = text.trim();
  const head = takeChars(source, PREVIEW_CHARS).text;
  const stop = /[。！？!?]|\.(?=\s|$)|[\r\n]/u.exec(head);
  if (stop) return head.slice(0, stop.index + stop[0].trim().length).trimEnd();
  return head.length === source.length ? head : takeChars(head, PREVIEW_CHARS - 1).text.trimEnd() + "…";
}

function turnBudget(remaining: number) {
  const result = { turns: [] as DialogueTurn[], truncated: false };
  return {
    result,
    add(turn: DialogueTurn) {
      if (result.truncated) return;
      if (remaining === 0 && (turn.input || turn.finalReply)) { result.truncated = true; return; }
      const input = takeChars(turn.input, remaining);
      const reply = takeChars(turn.finalReply ?? "", remaining - input.count);
      remaining -= input.count + reply.count;
      result.turns.push({ ...turn, input: input.text, finalReply: turn.finalReply === null ? null : reply.text });
      result.truncated = input.text !== turn.input || reply.text !== (turn.finalReply ?? "");
    },
  };
}

function sliceStep(text: string, offset: number, limit: number) {
  let totalChars = 0;
  let index = 0;
  let start = text.length;
  let end = text.length;
  for (const char of text) {
    if (totalChars === offset) start = index;
    if (totalChars === offset + limit) end = index;
    index += char.length;
    totalChars++;
  }
  return { content: text.slice(start, end), totalChars };
}

type ViewSource = {
  directory: Pick<Directory, "resolveConversation">;
  appDataDir: string;
  redactText: Redactor["text"];
  signal?: AbortSignal;
  workerOwner?: AbortSignal;
};

export function redactJsonLinePreservingLiterals(rawLine: string, redactText: Redactor["text"]): string {
  if (parseJsonLine(rawLine) === undefined) return redactText(rawLine);
  return rawLine.replace(/"(?:\\.|[^"\\])*"/g, (rawToken) => {
    const decoded = JSON.parse(rawToken) as string;
    const redacted = redactText(decoded);
    return redacted === decoded ? rawToken : JSON.stringify(redacted);
  });
}

async function readStep(
  dir: string, stepIndex: number, offset: number, limit: number, redactText: Redactor["text"], signal?: AbortSignal,
) {
  let hasSteps = false;
  let malformed: { line: string; sourceFile: typeof FULL | typeof COMPACT } | undefined;
  const page = (text: string, sourceFile: typeof FULL | typeof COMPACT) => {
    const { content, totalChars } = sliceStep(text, offset, limit);
    const nextOffset = offset + limit;
    const hasMore = nextOffset < totalChars;
    return { stepIndex, sourceFile, totalChars, offset, limit, content, hasMore,
      ...(hasMore && { nextOffset, nextStep: renderNextStep("read_conversation_messages_step_remaining", { nextOffset }) }),
    };
  };
  for (const sourceFile of [FULL, COMPACT] as const) {
    for await (const line of readLines(dir, sourceFile, signal)) {
      const row = parseJsonLine(line);
      const step = parseStep(row);
      // 异常行只有在开头已写下完整步号时才可定位，且优先使用另一份投影中的合法记录。
      if (!malformed && row === undefined && Number(/^\s*\{\s*"step_index"\s*:\s*(\d+)\s*,/.exec(line)?.[1]) === stepIndex) {
        malformed = { line, sourceFile };
      }
      if (!step) continue;
      hasSteps = true;
      if (step.stepIndex !== stepIndex) continue;
      // 仅重写命中凭证的字符串 token，分页始终使用脱敏后的原文。
      return page(redactJsonLinePreservingLiterals(line, redactText), sourceFile);
    }
  }
  if (malformed) return page(redactUnparsedLine(malformed.line, redactText), malformed.sourceFile);
  throw hasSteps ? new DomainError("NOT_FOUND", "未找到所请求的转录步骤") : noTranscript();
}

export async function readMessageView(params: MessageViewInput, source: ViewSource): Promise<MessageView> {
  const { directory, appDataDir, redactText, signal, workerOwner } = source;
  const { conversation, mode = "outline", query, matchMode, turnRange, tail = 5, maxChars = 12_000,
    stepIndex, offset = 0, limit = 4_000 } = params;
  const regex = mode === "turns" && query !== undefined && matchMode === "regex" ? createTextFilter(query, "regex", workerOwner) : undefined;
  const substring = mode === "turns" && query !== undefined && !regex ? createTextMatcher(query) : undefined;
  const { id: conversationId, projectId, workspacePaths } = await directory.resolveConversation(conversation, signal);
  const target = { conversationId, projectId };
  if (mode === "step") {
    if (stepIndex === undefined) throw new DomainError("INVALID_ARGUMENT", "参数无效");
    const dir = logsDirectory(appDataDir, conversationId);
    return { ...target, ...await readStep(dir, stepIndex, offset, limit, redactText, signal) };
  }

  const turns = iterateTranscriptTurns(appDataDir, conversationId, signal);
  if (mode === "outline") {
    const outline = [];
    for await (const { input, finalReply, toolNames, finalReplyStepIndex, ...turn } of turns) {
      outline.push({
        ...turn, inputPreview: preview(redactText(input)), finalReplyPreview: finalReply === null ? null : preview(redactText(finalReply)),
      });
    }
    if (!outline.length) throw noTranscript();
    return {
      ...target, workspacePaths, totalTurns: outline.length, turns: outline,
      nextStep: renderNextStep("read_conversation_messages_outline", { id: conversationId }),
    };
  }

  const budget = turnBudget(maxChars);
  const lastMatches = new Map<number, DialogueTurn>();
  const fields = ({ input, finalReply }: DialogueTurn) => [input, finalReply ?? ""];
  const accept = (turn: DialogueTurn) => {
    if (turnRange) budget.add(turn);
    else {
      lastMatches.set(turn.turnIndex, turn);
      if (lastMatches.size > tail) lastMatches.delete(lastMatches.keys().next().value!);
    }
  };
  const regexBatch: DialogueTurn[] = [];
  let batchChars = 0;
  const flushRegex = async () => {
    if (!regex || !regexBatch.length) return;
    for (const turn of await regex(regexBatch, fields, signal)) accept(turn);
    regexBatch.length = 0;
    batchChars = 0;
  };
  let totalTurns = 0;
  for await (const { input, finalReply, endedAt, toolCallCount, ...turn } of turns) {
    totalTurns++;
    if (turnRange && (totalTurns < turnRange[0] || totalTurns > turnRange[1] || budget.result.truncated)) continue;
    const dialogue = { ...turn, input: redactText(input), finalReply: finalReply === null ? null : redactText(finalReply) };
    if (regex) {
      regexBatch.push(dialogue);
      batchChars += dialogue.input.length + (dialogue.finalReply?.length ?? 0);
      if (batchChars >= REGEX_BATCH_CHARS || regexBatch.length >= REGEX_BATCH_TURNS) await flushRegex();
    } else if (!substring || fields(dialogue).some(substring)) {
      accept(dialogue);
    }
  }
  if (!totalTurns) throw noTranscript();
  await flushRegex();
  for (const turn of lastMatches.values()) budget.add(turn);
  const { result } = budget;
  return { ...target, workspacePaths, totalTurns, ...result, nextStep: renderNextStep(result.truncated
    ? "read_conversation_messages_turns_truncated" : "read_conversation_messages_turns", { id: conversationId }) };
}
