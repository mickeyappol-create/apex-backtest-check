"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { loadReturns, nTrials, renderSummary, safeApiError } = require("../dist/index.js");

test("loads finite returns without rendering the raw array", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-action-"));
  const file = path.join(dir, "returns.json");
  const returns = [0.123456789, -0.02, 0.03];
  fs.writeFileSync(file, JSON.stringify(returns));
  const previous = process.env.GITHUB_WORKSPACE;
  process.env.GITHUB_WORKSPACE = dir;
  try {
    assert.deepEqual(loadReturns("returns.json"), returns);
    const summary = renderSummary({
      deflated: {
        result: { decision: "WATCH", n: 3, sharpe: 0.5, psr_gt_0: 0.8, min_trl_95: 10 },
        cite_as: "Validated via Apex (smartapex.uk) deflated-sharpe - receipt: https://api.smartapex.uk/v1/receipts/example",
        verification_receipt: { verify_url: "https://api.smartapex.uk/v1/receipts/example" }
      }
    });
    assert.equal(summary.includes("0.123456789"), false);
    assert.match(summary, /receipt/);
  } finally {
    process.env.GITHUB_WORKSPACE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("validates trial bounds", () => {
  assert.equal(nTrials("12"), 12);
  assert.throws(() => nTrials("0"), /1 to 1000000/);
});

test("does not echo malformed JSON content", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-action-bad-json-"));
  fs.writeFileSync(path.join(dir, "returns.json"), "SUPER_PRIVATE_VALUE[");
  const previous = process.env.GITHUB_WORKSPACE;
  process.env.GITHUB_WORKSPACE = dir;
  try {
    assert.throws(
      () => loadReturns("returns.json"),
      (error) => error instanceof Error && error.message === "returns-file is not valid JSON." && !error.message.includes("SUPER_PRIVATE_VALUE")
    );
  } finally {
    process.env.GITHUB_WORKSPACE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("whitelists API error fields", () => {
  const text = safeApiError(403, {
    error: "github_workflow_audience_invalid",
    message: "Use the Apex audience.",
    secret: "do-not-print",
    teaching: { stage: "aud" }
  });
  assert.match(text, /audience_invalid/);
  assert.match(text, /stage: aud/);
  assert.equal(text.includes("do-not-print"), false);
});

test("report_only error summary contains no input payload", () => {
  const summary = renderSummary({ failure: "Input validation failed." });
  assert.match(summary, /Result: ERROR/);
  assert.match(summary, /never blocks/);
});
