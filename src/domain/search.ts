import { Worker } from "node:worker_threads";
import { DomainError } from "./errors.js";

export type MatchMode = "substring" | "regex";
type SearchRows = readonly (readonly string[])[];
export type RegexJob = { query: string; rows: SearchRows };

const REGEX_LIMIT = 256;
const REGEX_TIMEOUT_MS = 1_000;
const MAX_REGEX_WORKERS = 2;
const activeWorkers = new Set<{ owner?: AbortSignal; stop: () => Promise<number> }>();
// 把转义、字符类、分组前缀和惰性量词作为单个 token，不误判其中的括号或量词。
const REGEX_TOKENS = /\\[\s\S]|\[(?:\\[\s\S]|[^\]\\])*\]|\(\?(?:[:=!]|<[=!]|<[^>]+>)|(?:[+*?]|\{\d+(?:,\d*)?\})\??|[\s\S]/g;

function hasRiskyRepetition(query: string): boolean {
  const groups: boolean[] = [false];
  let repeatedOrAlternatingGroup = false;
  for (const [token] of query.matchAll(REGEX_TOKENS)) {
    if (token.startsWith("(")) {
      groups.push(false);
    } else if (token === ")") {
      repeatedOrAlternatingGroup = groups.pop() === true;
      if (repeatedOrAlternatingGroup) groups[groups.length - 1] = true;
      continue;
    } else if (/^(?:[+*?]|\{\d)/.test(token)) {
      if (repeatedOrAlternatingGroup) return true;
      groups[groups.length - 1] = true;
    } else if (token === "|") {
      groups[groups.length - 1] = true;
    }
    repeatedOrAlternatingGroup = false;
  }
  return false;
}

export function createTextMatcher(query: string, matchMode: MatchMode = "substring"): (text: string) => boolean {
  if (matchMode === "substring") {
    const needle = query.toLowerCase();
    return (text) => text.toLowerCase().includes(needle);
  }
  const invalid = () => new DomainError("INVALID_ARGUMENT", "无效或不安全的正则表达式");
  if (query.length > REGEX_LIMIT) throw invalid();
  let regex: RegExp;
  try {
    regex = new RegExp(query, "i");
  } catch {
    throw invalid();
  }
  if (hasRiskyRepetition(query)) throw invalid();
  return (text) => regex.test(text);
}

async function runRegex(job: RegexJob, signal?: AbortSignal, owner = signal): Promise<boolean[]> {
  signal?.throwIfAborted();
  if (activeWorkers.size >= MAX_REGEX_WORKERS) throw new DomainError("GATEWAY_UNAVAILABLE", "正则查询正在满负荷运行，请稍后重试");
  // 静态规则并不能覆盖所有回溯；实际匹配放在可终止的 worker，不占用 Gateway 事件循环。
  const worker = new Worker(new URL("./regex-worker.js", import.meta.url), { workerData: job, execArgv: [] });
  let terminating: Promise<number> | undefined;
  const entry = { owner, stop: () => terminating ??= worker.terminate() };
  activeWorkers.add(entry);
  const result = Promise.withResolvers<boolean[]>();
  const abort = () => result.reject(signal?.reason);
  const timeout = setTimeout(() => result.reject(new DomainError("INVALID_ARGUMENT", "正则匹配超时")), REGEX_TIMEOUT_MS);
  signal?.addEventListener("abort", abort, { once: true });
  worker.once("message", result.resolve);
  worker.once("error", result.reject);
  worker.once("exit", () => {
    activeWorkers.delete(entry);
    result.reject(new Error("Regex worker did not return a result"));
  });
  try {
    return await result.promise;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
    await entry.stop();
  }
}

export async function shutdownSearchWorkers(owner?: AbortSignal): Promise<void> {
  // 同进程的其他 Gateway 有各自的信号，关闭一个不能终止另一个的查询。
  await Promise.all([...activeWorkers].filter((entry) => !owner || entry.owner === owner).map((entry) => entry.stop()));
}

export function createTextFilter(query: string, matchMode: MatchMode = "substring", workerOwner?: AbortSignal) {
  const match = createTextMatcher(query, matchMode);
  return async function filter<T>(items: readonly T[], fields: (item: T) => readonly string[], signal?: AbortSignal): Promise<T[]> {
    signal?.throwIfAborted();
    if (matchMode === "substring") return items.filter((item) => fields(item).some(match));
    if (items.length === 0) return [];
    const hits = await runRegex({ query, rows: items.map(fields) }, signal, workerOwner);
    return items.filter((_item, index) => hits[index]);
  };
}
