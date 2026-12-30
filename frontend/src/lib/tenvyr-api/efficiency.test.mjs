import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

// Run the actual TSX with the project's compiler and the Node test runner.
const hook = registerHooks({
  load(url, context, next) {
    if (!url.endsWith("/UsageBreakdown.tsx")) return next(url, context);
    const source = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    return { source, format: "module", shortCircuit: true };
  },
});
const { UsageBreakdown } = await import("../../app/runs/[executionId]/UsageBreakdown.tsx");
hook.deregister();

const group = {
  provider: "codex", role: "worker", model: "m1", modelSource: "observed",
  inputSemantics: "inclusive", attemptCount: 2, inclusiveInputTokens: 100,
  cachedInputTokens: 25, cacheWriteTokens: null, uncachedInputTokens: 75,
  outputTokens: 5, cachedInputShare: 0.25, billedApiUsd: null, estimatedUsd: null,
  coverage: { inputTokens: 2, cachedInputTokens: 2, cacheWriteTokens: 1,
    outputTokens: 2, compatible: 2, billedApiUsd: 0, estimatedUsd: 0 },
};
function render(groups, extra = {}) {
  return renderToStaticMarkup(createElement(UsageBreakdown, {
    aggregate: { usageGroups: groups, ...extra },
  }));
}

test("mixed providers, rejected work and repeated snapshots keep the server's attempt counts", () => {
  const groups = [group, { ...group, role: "planner", model: "m2", modelSource: "requested",
    provider: "claude", inputSemantics: "separate", cachedInputShare: 0.3,
    cachedInputTokens: 30, uncachedInputTokens: 70 }];
  const html = render(groups);
  assert.equal(render(groups), html);
  for (const label of ["including failures", "worker", "planner", "codex", "claude", "observed", "requested", "25%", "30%", "1/2"]) {
    assert.ok(html.includes(label), label);
  }
  assert.equal(html.match(/<tr>/g).length, 3);
  assert.equal(render(undefined), "");
});

test("partial reporting, unknown semantics and zero denominators never yield a percentage", () => {
  for (const change of [{ coverage: { ...group.coverage, compatible: 1 } },
    { inputSemantics: "unknown" }, { inclusiveInputTokens: 0 }, { cachedInputShare: null }]) {
    const html = render([{ ...group, ...change }], { truncated: true, attemptCount: 2 });
    assert.match(html, /latest 2 attempts/);
    assert.match(html, /<td>Unknown<div[^>]*>[^<]+ input/);
    assert.doesNotMatch(html, /%|NaN|Infinity/);
  }
  assert.match(render([{ ...group, cachedInputTokens: 0, cachedInputShare: 0 }]), />0%</);
});

test("billed dollars, sourced estimates and subscription windows are independent", () => {
  const html = render([{ ...group, billedApiUsd: 0.15, estimatedUsd: 0.25, estimateSource: "usage.costUsd",
    coverage: { ...group.coverage, billedApiUsd: 2, estimatedUsd: 2 } }], {
    subscriptionQuotas: [{ alias: "Team", primaryUsed: 0, secondaryUsed: null, checkedAt: "2026-01-01T00:00:00Z" }],
  });
  assert.match(html, /API billed.*Estimated cost.*\$0\.15.*\$0\.25.*usage.costUsd/);
  assert.match(html, /Subscription quota.*Team.*Primary 0% used.*Secondary Unknown/);
  assert.doesNotMatch(html, /\$0\.40/);
});
