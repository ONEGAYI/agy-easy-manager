import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HELP_INDEX,
  HELP_MANUALS,
  NEXT_STEP_TEMPLATES,
  PARAM_DESCRIPTIONS,
  PLUGIN_RULES_MD,
  TOOL_DESCRIPTIONS,
  renderNextStep,
} from "#app/copy/agent-copy";
import { readAgentCopySpec } from "./fixtures/agent-copy-spec.js";

type TemplateKey = keyof typeof NEXT_STEP_TEMPLATES;
const branches = {
  read_conversation_messages_outline: '`read_conversation_messages` (`outline`)',
  read_conversation_messages_turns: '`read_conversation_messages` (`turns`, 未截断)',
  read_conversation_messages_turns_truncated: '`read_conversation_messages` (`turns`, 已截断)',
  read_conversation_messages_step_remaining: '`read_conversation_messages` (`step`, 有剩余分片)',
  list_projects: '`list_projects`',
  list_conversations_next_page: '`list_conversations` (有 `nextPageToken`)',
  list_conversations_last_page: '`list_conversations` (末页)',
  delete_conversation_dry_run: '`delete_conversation` (Dry-Run 预演)',
  send_message_dispatched: '`send_message` (`dispatched`)',
  send_message_queued: '`send_message` (`queued`)',
  send_message_replaced: '`send_message` (`replaced`)',
  wait_reply_timed_out: '`wait_reply` (`timed_out`)',
  manage_queue_threads: '`manage_queue` (`threads`)',
  invalid_argument: "参数校验错误兜底",
} as const satisfies Record<TemplateKey, string>;

test("Progressive Guidance 与文案事实源逐字一致", () => {
  const spec = readAgentCopySpec();
  assert.equal(Object.keys(spec.descriptions).length, 12);
  assert.equal(Object.keys(spec.parameters).length, 11); // query / pattern 共用一条短注
  assert.equal(Object.keys(spec.manuals).length, 12);
  assert.equal(Object.keys(spec.templates).length, 14);
  assert.deepEqual(TOOL_DESCRIPTIONS, spec.descriptions);
  assert.deepEqual(PARAM_DESCRIPTIONS, spec.parameters);
  assert.equal(HELP_INDEX, spec.index);
  assert.deepEqual(HELP_MANUALS, spec.manuals);
  assert.deepEqual(
    Object.fromEntries(Object.entries(branches).map(([key, label]) => [key, spec.templates[label]])),
    NEXT_STEP_TEMPLATES,
  );
  assert.equal(PLUGIN_RULES_MD, spec.rules);
});

test("常驻文案、按需手册与 nextStep 满足长度护栏", () => {
  const lines = (text: string) => text.split("\n").length;
  function singleLine(text: string, limit: number) {
    assert.doesNotMatch(text, /[\r\n]/);
    assert.ok([...text].length <= limit, `超过 ${limit} 字符：${text}`);
  }
  for (const description of Object.values(TOOL_DESCRIPTIONS)) singleLine(description, 80);
  for (const description of Object.values(PARAM_DESCRIPTIONS)) singleLine(description, 45);
  assert.ok(lines(HELP_INDEX) <= 20);
  for (const manual of Object.values(HELP_MANUALS)) assert.ok(lines(manual) <= 25);
  assert.ok(lines(PLUGIN_RULES_MD) <= 10);

  // 按完整 Conversation UUID 和常见分页、队列值计算渲染长度。
  const values = {
    id: "5ff1d54f-1234-4567-89ab-cdef01234567",
    nextOffset: 4000,
    nextPageToken: "page-2",
    ttlSeconds: 120,
    threadId: "thr_01HZ6JKGP7PG4B8908A0721WEE",
    position: 3,
    toolName: "read_conversation_messages",
  };
  for (const key of Object.keys(branches) as TemplateKey[]) {
    const source = NEXT_STEP_TEMPLATES[key];
    const rendered = renderNextStep(key, values);
    singleLine(source, 120);
    singleLine(rendered, 120);
    assert.equal(
      rendered,
      Object.entries(values).reduce((text, [name, value]) => text.replaceAll(`{{${name}}}`, String(value)), String(source)),
    );
    assert.doesNotMatch(rendered, /\{\{\w+\}\}/);
  }
});

test("nextStep 仅替换占位符，不解释变量中的替换符号", () => {
  assert.equal(
    renderNextStep("invalid_argument", { toolName: "$&" }),
    NEXT_STEP_TEMPLATES.invalid_argument.split("{{toolName}}").join("$&"),
  );
});
