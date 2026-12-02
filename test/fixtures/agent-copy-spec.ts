import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

function fencedText(section: string, language: string): string {
  const parts = section.split("```");
  assert.ok(parts[1]?.startsWith(language + "\n"), `Missing ${language} block`);
  return parts[1].slice(language.length + 1, -1);
}

export function readAgentCopySpec() {
  const doc = readFileSync(new URL("../../../docs/agent-copy.md", import.meta.url), "utf8")
    .replaceAll("\r\n", "\n");
  const [, tools, help, nextSteps, rules] = doc.split(/^## [一二三四]、.*$/m);
  assert.ok(tools && help && nextSteps && rules);

  const descriptions = Object.fromEntries(
    Array.from(tools.matchAll(/^\| `(\w+)` \| `(.+)` \|$/gm), ([, key, value]) => [key, value]),
  );
  const parameters: Record<string, string> = {};
  for (const [, label, value] of tools.matchAll(/^- (.+?)：`(.+)`$/gm)) {
    const names = Array.from(label.matchAll(/`([^`]+)`/g), ([, name]) => name);
    if (names[0] === "mode") {
      parameters[`${names[1]}.mode`] = value;
    } else {
      for (const name of names) parameters[name] = value;
    }
  }
  const index = fencedText(help, "text");
  const manuals = Object.fromEntries(
    Array.from(help.matchAll(/^#### `(\w+)`\n```text\n([\s\S]*?)\n```$/gm), ([, key, value]) => [key, value]),
  );
  const templates = Object.fromEntries(
    Array.from(nextSteps.matchAll(/^\| (.+) \| `(.+)` \|$/gm), ([, key, value]) => [key, value]),
  );
  return { descriptions, parameters, index, manuals, templates, rules: fencedText(rules, "markdown") };
}
