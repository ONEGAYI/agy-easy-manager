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

function isStepIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseStep(row: unknown) {
  if (!isRecord(row)) return;
  const { step_index: stepIndex, type } = row;
  if (isStepIndex(stepIndex) && typeof type === "string" && type) {
    return { stepIndex, type, row };
  }
}

function turnInputKind(type: unknown, source: unknown): TranscriptTurn["inputKind"] | undefined {
  if (type === "USER_INPUT" && source === "USER_EXPLICIT") return "user";
  if (type === "SYSTEM_MESSAGE" && source === "SYSTEM") return "system";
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
    const inputKind = turnInputKind(type, row.source);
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

type JsonState = "root" | "done" | "objectFirst" | "key" | "colon" | "objectValue" | "objectNext"
  | "arrayFirst" | "arrayValue" | "arrayNext";
type NumberState = "minus" | "zero" | "integer" | "dot" | "fraction" | "e" | "sign" | "exponent";
type TurnTextField = "source" | "type";
type TurnField = TurnTextField | "step_index";
const MAX_TURN_FIELD_CHARS = 6 * "SYSTEM_MESSAGE".length; // 每个标记字符最多可写成六字符的 \u 转义。
// binary64 的舍入中点最多有 768 位十进制有效数字（54 位二进制有效数，最低指数为 -1075）。
const MAX_NUMBER_DIGITS = 768;

function nextNumberState(state: NumberState, char: string): NumberState | undefined {
  const digit = char >= "0" && char <= "9";
  switch (state) {
    case "minus": return char === "0" ? "zero" : digit ? "integer" : undefined;
    case "zero":
    case "integer":
      if (state === "integer" && digit) return "integer";
      if (char === ".") return "dot";
      if (char === "e" || char === "E") return "e";
      return;
    case "dot": return digit ? "fraction" : undefined;
    case "fraction": return digit ? "fraction" : char === "e" || char === "E" ? "e" : undefined;
    case "e": return char === "+" || char === "-" ? "sign" : digit ? "exponent" : undefined;
    case "sign":
    case "exponent": return digit ? "exponent" : undefined;
  }
}

const numberCanEnd = (state: NumberState) => state === "zero" || state === "integer" || state === "fraction" || state === "exponent";

class StepIndexLiteral {
  #negative = false;
  #digits = "";
  #decimalOrder = 0;
  #hasNonzeroTail = false;
  #exponent = 0;
  #negativeExponent = false;

  write(char: string, state: NumberState): void {
    if (state === "minus") { this.#negative = true; return; }
    if (state === "sign") { this.#negativeExponent = char === "-"; return; }
    if (state === "exponent") {
      // 抵消小数点的位置后仍远超 binary64 的范围，就不必继续增大指数。
      this.#exponent = Math.min(this.#exponent * 10 + Number(char), Math.abs(this.#decimalOrder) + 1_000);
      return;
    }
    if (state === "dot" || state === "e") return;
    if (this.#digits) {
      if (state === "integer") this.#decimalOrder++;
    } else {
      if (state === "fraction") this.#decimalOrder--;
      if (char === "0") return;
    }
    if (this.#digits.length < MAX_NUMBER_DIGITS) this.#digits += char;
    else if (char !== "0") this.#hasNonzeroTail = true;
  }

  toNumber(): number {
    if (!this.#digits) return this.#negative ? -0 : 0;
    // 截断后若还有非零位，用一位标记它，保留与舍入中点的相对位置。
    const coefficient = this.#hasNonzeroTail ? this.#digits + "1" : this.#digits;
    const order = this.#decimalOrder + (this.#negativeExponent ? -this.#exponent : this.#exponent);
    return Number(`${this.#negative ? "-" : ""}${coefficient}e${order - coefficient.length + 1}`);
  }
}

// 只保存嵌套状态和有界的顶层字段片段；完整校验一条记录后才把它作为起轮证据。
class OversizedTurnProbe {
  readonly #decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  readonly #states: JsonState[] = ["root"];
  readonly #fields: Partial<Record<TurnTextField, string>> = {};
  #field?: TurnField;
  #capture?: "key" | TurnTextField;
  #captured = "";
  #inString = false;
  #escaped = false;
  #hexRemaining = 0;
  #number?: NumberState;
  #stepIndexLiteral?: StepIndexLiteral;
  #hasStepIndex = false;
  #literal = "";
  #invalid = false;

  write(bytes: Buffer): void {
    if (this.#invalid) return;
    let text: string;
    try {
      text = this.#decoder.decode(bytes, { stream: true });
    } catch {
      this.#invalid = true;
      return;
    }
    for (let i = 0; i < text.length; i++) {
      if (!this.#read(text[i])) {
        this.#invalid = true;
        return;
      }
    }
  }

  finish(): boolean | undefined {
    if (this.#invalid || this.#inString || this.#literal || this.#states.length !== 1 || this.#states[0] !== "done"
      || (this.#number && !numberCanEnd(this.#number))) return;
    try { this.#decoder.decode(); } catch { return; }
    return this.#hasStepIndex && turnInputKind(this.#fields.type, this.#fields.source) !== undefined;
  }

  #read(char: string): boolean {
    if (this.#inString) return this.#readString(char);
    if (this.#literal) {
      if (char !== this.#literal[0]) return false;
      this.#literal = this.#literal.slice(1);
      return true;
    }
    if (this.#number) {
      const next = nextNumberState(this.#number, char);
      if (next) {
        this.#number = next;
        this.#stepIndexLiteral?.write(char, next);
        return true;
      }
      if (!numberCanEnd(this.#number)) return false;
      this.#number = undefined;
      if (this.#stepIndexLiteral) {
        this.#hasStepIndex = isStepIndex(this.#stepIndexLiteral.toNumber());
        this.#stepIndexLiteral = undefined;
      }
    }
    if (char === " " || char === "\t" || char === "\r") return true;
    const depth = this.#states.length - 1;
    switch (this.#states[depth]) {
      case "root":
        this.#states[depth] = "done";
        return this.#startValue(char);
      case "objectFirst":
        if (char === "}") { this.#states.pop(); return true; }
        // fall through
      case "key":
        if (char !== '"') return false;
        this.#states[depth] = "colon";
        if (depth === 1) this.#field = undefined;
        return this.#startString(depth === 1 ? "key" : undefined);
      case "colon":
        if (char !== ":") return false;
        this.#states[depth] = "objectValue";
        return true;
      case "objectValue":
        this.#states[depth] = "objectNext";
        return this.#startValue(char, depth === 1 ? this.#field : undefined);
      case "objectNext":
        if (char === "}") { this.#states.pop(); return true; }
        if (char !== ",") return false;
        this.#states[depth] = "key";
        return true;
      case "arrayFirst":
        if (char === "]") { this.#states.pop(); return true; }
        // fall through
      case "arrayValue":
        this.#states[depth] = "arrayNext";
        return this.#startValue(char);
      case "arrayNext":
        if (char === "]") { this.#states.pop(); return true; }
        if (char !== ",") return false;
        this.#states[depth] = "arrayValue";
        return true;
      case "done": return false;
    }
  }

  #startValue(char: string, field?: TurnField): boolean {
    if (field === "step_index") this.#hasStepIndex = false;
    else if (field) this.#fields[field] = undefined;
    switch (char) {
      case '"': return this.#startString(field === "step_index" ? undefined : field);
      case "{": this.#states.push("objectFirst"); return true;
      case "[": this.#states.push("arrayFirst"); return true;
      case "t": this.#literal = "rue"; return true;
      case "f": this.#literal = "alse"; return true;
      case "n": this.#literal = "ull"; return true;
      default: {
        const state = char === "-" ? "minus" : nextNumberState("minus", char);
        if (!state) return false;
        this.#number = state;
        if (field === "step_index") {
          this.#stepIndexLiteral = new StepIndexLiteral();
          this.#stepIndexLiteral.write(char, state);
        }
        return true;
      }
    }
  }

  #startString(capture?: "key" | TurnTextField): true {
    this.#inString = true;
    this.#capture = capture;
    this.#captured = "";
    return true;
  }

  #readString(char: string): boolean {
    if (this.#hexRemaining) {
      if (!/^[0-9a-f]$/i.test(char)) return false;
      this.#hexRemaining--;
    } else if (this.#escaped) {
      this.#escaped = false;
      if (char === "u") this.#hexRemaining = 4;
      else if (!'"\\/bfnrt'.includes(char)) return false;
    } else if (char === '"') {
      this.#inString = false;
      if (this.#capture) {
        const value = JSON.parse('"' + this.#captured + '"') as string;
        if (this.#capture === "key") {
          this.#field = value === "source" || value === "type" || value === "step_index" ? value : undefined;
        } else {
          this.#fields[this.#capture] = value;
        }
      }
      return true;
    } else {
      if (char.charCodeAt(0) < 0x20) return false;
      this.#escaped = char === "\\";
    }
    if (this.#capture) {
      if (this.#captured.length === MAX_TURN_FIELD_CHARS) this.#capture = undefined;
      else this.#captured += char;
    }
    return true;
  }
}

type TranscriptFile = typeof COMPACT | typeof FULL;
function readLines(dir: string, file: TranscriptFile, signal?: AbortSignal): AsyncGenerator<string>;
function readLines(dir: string, file: TranscriptFile, signal: AbortSignal | undefined, mode: "probe"):
  AsyncGenerator<string | boolean | undefined>;
async function* readLines(
  dir: string, file: TranscriptFile, signal?: AbortSignal, mode: "view" | "probe" = "view",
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
    let oversized: OversizedTurnProbe | undefined;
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
          const part = chunk.subarray(start, end);
          lineBytes += part.length;
          if (!oversized && lineBytes > MAX_TRANSCRIPT_LINE_BYTES) {
            if (mode === "view") throw lineLimit();
            oversized = new OversizedTurnProbe();
            for (const buffered of parts) oversized.write(buffered);
            parts = [];
          }
          if (oversized) oversized.write(part);
          else if (part.length) parts.push(part);
          if (newline === -1) break;
          if (oversized) {
            yield oversized.finish();
          } else {
            const line = parts.length === 1 ? parts[0] : Buffer.concat(parts, lineBytes);
            yield line.toString("utf8", 0, line.at(-1) === 0x0d ? line.length - 1 : line.length);
          }
          parts = [];
          lineBytes = 0;
          oversized = undefined;
          start = end + 1;
        }
      }
      signal?.throwIfAborted();
      if (oversized) yield oversized.finish();
      else if (lineBytes) {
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
  let indeterminate = false;
  try {
    for (const file of [COMPACT, FULL] as const) {
      for await (const line of readLines(dir, file, signal, "probe")) {
        if (typeof line === "string") {
          const step = parseStep(parseJsonLine(line));
          if (step && turnInputKind(step.type, step.row.source)) return true;
        } else if (line === true) {
          return true;
        } else if (line === undefined) {
          indeterminate = true;
        }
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
  if (indeterminate) throw new DomainError("GATEWAY_UNAVAILABLE", "转录包含无法判定的超长记录，请重试");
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
