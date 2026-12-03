import { createReadStream } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { renderNextStep } from "../copy/agent-copy.js";
import type { Redactor } from "../security/redaction.js";
import type { Directory } from "./directory.js";
import { DomainError } from "./errors.js";
import { createTextFilter } from "./search.js";

const stepNumber = z.int().nonnegative();
const turnNumber = z.int().positive();
const charLimit = z.int().min(1).max(32_000);
const COMPACT = "transcript.jsonl";
const FULL = "transcript_full.jsonl";
const PREVIEW_CHARS = 160;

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

function parseStep(line: string) {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    // 宿主仍在追加转录时，末行可能尚未写完。
    return;
  }
  if (!isRecord(row)) return;
  const { step_index: stepIndex, type } = row;
  if (typeof stepIndex === "number" && Number.isSafeInteger(stepIndex) && stepIndex >= 0 && typeof type === "string" && type) {
    return { stepIndex, type, row };
  }
}

const stringOrNull = (value: unknown) => typeof value === "string" ? value : null;
const failure = /(?:^|_)(?:FAILED|FAILURE|ERROR)$/i;

/** 按 JSONL 记录顺序返回未裁剪的回合；不依赖 Gateway、时钟或持久化状态。 */
export async function parseTranscriptTurns(transcript: string | Iterable<string> | AsyncIterable<string>): Promise<TranscriptTurn[]> {
  const turns: TranscriptTurn[] = [];
  const toolNames = new Set<string>();
  let current: TranscriptTurn | undefined;
  for await (const line of typeof transcript === "string" ? transcript.split(/\r?\n/) : transcript) {
    const step = parseStep(line);
    if (!step) continue;
    const { stepIndex, type, row } = step;
    const at = stringOrNull(row.created_at);
    const inputKind = type === "USER_INPUT" && row.source === "USER_EXPLICIT" ? "user"
      : type === "SYSTEM_MESSAGE" && row.source === "SYSTEM" ? "system" : undefined;
    if (inputKind) {
      toolNames.clear();
      current = {
        turnIndex: turns.length + 1, stepRange: [stepIndex, stepIndex], startedAt: at, endedAt: at, model: null,
        inputKind, input: stringOrNull(row.content) ?? "", toolNames: [], toolCallCount: 0,
        finalReply: null, finalReplyStepIndex: null, hasError: false, errorSteps: [],
      };
      turns.push(current);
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
  return turns;
}

function logsDirectory(appDataDir: string, conversationId: string) {
  if (!conversationId || /[^a-z0-9-]/i.test(conversationId)) {
    throw new DomainError("INVALID_ARGUMENT", "无效的 Conversation ID");
  }
  return join(appDataDir, "brain", conversationId, ".system_generated", "logs");
}

async function* readLines(dir: string, file: typeof COMPACT | typeof FULL, signal?: AbortSignal) {
  const stream = createReadStream(join(dir, file), { encoding: "utf8", signal });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      signal?.throwIfAborted();
      yield line;
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  } finally {
    lines.close();
    stream.destroy();
  }
}

/** 供按信封匹配回合的调用方读取原始输入、最终回复及其步号；对外投影另行脱敏。 */
export async function readTranscriptTurns(appDataDir: string, conversationId: string, signal?: AbortSignal): Promise<TranscriptTurn[]> {
  const dir = logsDirectory(appDataDir, conversationId);
  const turns = await parseTranscriptTurns(readLines(dir, COMPACT, signal));
  return turns.length ? turns : parseTranscriptTurns(readLines(dir, FULL, signal));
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

function withinBudget(turns: DialogueTurn[], remaining: number) {
  const selected: DialogueTurn[] = [];
  for (const turn of turns) {
    if (remaining === 0 && (turn.input || turn.finalReply)) return { turns: selected, truncated: true };
    const input = takeChars(turn.input, remaining);
    const reply = takeChars(turn.finalReply ?? "", remaining - input.count);
    remaining -= input.count + reply.count;
    selected.push({ ...turn, input: input.text, finalReply: turn.finalReply === null ? null : reply.text });
    if (input.text !== turn.input || reply.text !== (turn.finalReply ?? "")) return { turns: selected, truncated: true };
  }
  return { turns: selected, truncated: false };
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
};

async function readStep(
  dir: string, stepIndex: number, offset: number, limit: number, redactText: Redactor["text"], signal?: AbortSignal,
) {
  let hasSteps = false;
  for (const sourceFile of [FULL, COMPACT] as const) {
    for await (const line of readLines(dir, sourceFile, signal)) {
      const step = parseStep(line);
      if (!step) continue;
      hasSteps = true;
      if (step.stepIndex !== stepIndex) continue;
      // 在计算长度和切片之前处理整行，分页无法拼回凭证。
      const { content, totalChars } = sliceStep(redactText(line), offset, limit);
      const nextOffset = offset + limit;
      const hasMore = nextOffset < totalChars;
      return { stepIndex, sourceFile, totalChars, offset, limit, content, hasMore,
        ...(hasMore && { nextOffset, nextStep: renderNextStep("read_conversation_messages_step_remaining", { nextOffset }) }),
      };
    }
  }
  throw hasSteps ? new DomainError("NOT_FOUND", "未找到所请求的转录步骤") : noTranscript();
}

export async function readMessageView(params: MessageViewInput, source: ViewSource): Promise<MessageView> {
  const { directory, appDataDir, redactText, signal } = source;
  const { conversation, mode = "outline", query, matchMode, turnRange, tail = 5, maxChars = 12_000,
    stepIndex, offset = 0, limit = 4_000 } = params;
  const filter = mode === "turns" && query !== undefined ? createTextFilter(query, matchMode) : undefined;
  const { id: conversationId, projectId, workspacePaths } = await directory.resolveConversation(conversation);
  const target = { conversationId, projectId };
  if (mode === "step") {
    if (stepIndex === undefined) throw new DomainError("INVALID_ARGUMENT", "参数无效");
    const dir = logsDirectory(appDataDir, conversationId);
    return { ...target, ...await readStep(dir, stepIndex, offset, limit, redactText, signal) };
  }

  const turns = await readTranscriptTurns(appDataDir, conversationId, signal);
  if (!turns.length) throw noTranscript();
  const page = { ...target, workspacePaths, totalTurns: turns.length };
  if (mode === "outline") return {
    ...page,
    turns: turns.map(({ input, finalReply, toolNames, finalReplyStepIndex, ...turn }) => ({
      ...turn, inputPreview: preview(redactText(input)), finalReplyPreview: finalReply === null ? null : preview(redactText(finalReply)),
    })),
    nextStep: renderNextStep("read_conversation_messages_outline", { id: conversationId }),
  };

  const selected = turnRange ? turns.slice(turnRange[0] - 1, turnRange[1]) : filter ? turns : turns.slice(-tail);
  const dialogue = selected.map(({ input, finalReply, endedAt, toolCallCount, ...turn }) => ({
    ...turn, input: redactText(input), finalReply: finalReply === null ? null : redactText(finalReply),
  }));
  // 在范围内查输入与最终回复；没有显式范围时，返回最近的 N 个命中回合。
  const matches = filter ? await filter(dialogue, ({ input, finalReply }) => [input, finalReply ?? ""], signal) : dialogue;
  const result = withinBudget(filter && !turnRange ? matches.slice(-tail) : matches, maxChars);
  return { ...page, ...result, nextStep: renderNextStep(result.truncated
    ? "read_conversation_messages_turns_truncated" : "read_conversation_messages_turns", { id: conversationId }) };
}
