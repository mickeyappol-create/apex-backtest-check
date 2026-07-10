"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const API_ORIGIN = "https://api.smartapex.uk";
const OIDC_AUDIENCE = API_ORIGIN;
const MAX_INPUT_BYTES = 1_500_000;
const MAX_RETURNS = 100_000;

function input(name, required = false) {
  const envName = `INPUT_${name.toUpperCase()}`;
  const value = process.env[envName] ?? process.env[envName.replaceAll("-", "_")] ?? "";
  const trimmed = value.trim();
  if (required && !trimmed) throw new Error(`Missing required input: ${name.toLowerCase()}`);
  return trimmed;
}

function readJsonFile(fileName, label) {
  const absolute = path.resolve(process.env.GITHUB_WORKSPACE || process.cwd(), fileName);
  const stat = fs.statSync(absolute);
  if (!stat.isFile()) throw new Error(`${label} must point to a file.`);
  if (stat.size > MAX_INPUT_BYTES) throw new Error(`${label} exceeds ${MAX_INPUT_BYTES} bytes.`);
  try {
    return JSON.parse(fs.readFileSync(absolute, "utf8"));
  } catch {
    throw new Error(`${label} is not valid JSON.`);
  }
}

function loadReturns(fileName) {
  const parsed = readJsonFile(fileName, "returns-file");
  const values = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.returns) ? parsed.returns : null;
  if (!values || values.length < 2 || values.length > MAX_RETURNS) {
    throw new Error(`returns-file must contain 2-${MAX_RETURNS} returns.`);
  }
  if (!values.every((value) => typeof value === "number" && Number.isFinite(value))) {
    throw new Error("returns-file must contain only finite numbers.");
  }
  return values;
}

function loadGateEvidence(fileName) {
  if (!fileName) return null;
  const parsed = readJsonFile(fileName, "gate-evidence-file");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("gate-evidence-file must contain one JSON object.");
  }
  return parsed;
}

function nTrials(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1_000_000) {
    throw new Error("n-trials must be an integer from 1 to 1000000.");
  }
  return parsed;
}

async function getOidcToken() {
  const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) {
    throw new Error("GitHub OIDC is unavailable. Set workflow permissions: id-token: write.");
  }
  const separator = requestUrl.includes("?") ? "&" : "?";
  const response = await fetch(`${requestUrl}${separator}audience=${encodeURIComponent(OIDC_AUDIENCE)}`, {
    headers: { authorization: `Bearer ${requestToken}` }
  });
  if (!response.ok) throw new Error(`GitHub OIDC token request failed with HTTP ${response.status}.`);
  const body = await response.json();
  if (!body || typeof body.value !== "string" || body.value.split(".").length !== 3) {
    throw new Error("GitHub OIDC token response did not contain a compact JWT.");
  }
  return body.value;
}

function safeApiError(status, body) {
  const error = body && typeof body.error === "string" ? body.error : "apex_request_failed";
  const message = body && typeof body.message === "string" ? body.message : `Apex returned HTTP ${status}.`;
  const stage = body && body.teaching && typeof body.teaching.stage === "string" ? body.teaching.stage : null;
  return `${error}: ${message}${stage ? ` (stage: ${stage})` : ""}`;
}

async function runTool(toolId, payload, token) {
  const response = await fetch(`${API_ORIGIN}/v1/tools/${encodeURIComponent(toolId)}/run`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "apex-backtest-check/0.1.0",
      "x-apex-workflow-token": token
    },
    body: JSON.stringify(payload)
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(safeApiError(response.status, body));
  return body;
}

function finiteMetric(value) {
  return typeof value === "number" && Number.isFinite(value) ? String(Number(value.toPrecision(8))) : "n/a";
}

function receiptFields(response) {
  const receipt = response && response.verification_receipt;
  return {
    url: receipt && typeof receipt.verify_url === "string" ? receipt.verify_url : "",
    cite: response && typeof response.cite_as === "string"
      ? response.cite_as
      : receipt && typeof receipt.cite_as === "string" ? receipt.cite_as : ""
  };
}

function renderSummary({ deflated, gate, failure }) {
  const lines = ["## Apex Backtest Check", "", "Mode: `report_only` (this action never blocks the workflow).", ""];
  if (failure) {
    lines.push("### Result: ERROR", "", `Apex check could not complete: ${failure}`, "", "No strategy source or returns array was printed.");
    return `${lines.join("\n")}\n`;
  }

  const result = deflated.result || {};
  const receipt = receiptFields(deflated);
  lines.push(
    `### Result: ${result.decision || "UNKNOWN"}`,
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Observations | ${finiteMetric(result.n)} |`,
    `| Sharpe (per period) | ${finiteMetric(result.sharpe)} |`,
    `| PSR > 0 | ${finiteMetric(result.psr_gt_0)} |`,
    `| Minimum track record length (95%) | ${finiteMetric(result.min_trl_95)} |`,
    ""
  );
  if (receipt.url) lines.push(`Primary receipt: [verify](${receipt.url})`, "");
  if (receipt.cite) lines.push(`Citation: ${receipt.cite}`, "");

  if (gate) {
    const gateResult = gate.result || {};
    const gateReceipt = receiptFields(gate);
    lines.push(
      `### Strategy gate: ${gateResult.decision || (gateResult.passed ? "PASS" : "REJECT")}`,
      "",
      `Reasons: ${Array.isArray(gateResult.reasons) ? gateResult.reasons.join(", ") : "n/a"}`,
      ""
    );
    if (gateReceipt.url) lines.push(`Gate receipt: [verify](${gateReceipt.url})`, "");
    if (gateReceipt.cite) lines.push(`Gate citation: ${gateReceipt.cite}`, "");
  }

  lines.push("The supplied returns and evidence files were not written to logs or this summary.");
  return `${lines.join("\n")}\n`;
}

function commandEscape(value) {
  return String(value).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

function annotation(level, title, message) {
  process.stdout.write(`::${level} title=${commandEscape(title)}::${commandEscape(message)}\n`);
}

function writeOutput(name, value) {
  if (!process.env.GITHUB_OUTPUT) return;
  const delimiter = `APEX_${crypto.randomBytes(8).toString("hex")}`;
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}<<${delimiter}\n${value}\n${delimiter}\n`, "utf8");
}

function writeSummary(content) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, content, "utf8");
}

async function main() {
  let deflated = null;
  let gate = null;
  try {
    const returns = loadReturns(input("RETURNS-FILE", true));
    const trials = nTrials(input("N-TRIALS") || "1");
    const gateEvidence = loadGateEvidence(input("GATE-EVIDENCE-FILE"));
    const token = await getOidcToken();

    deflated = await runTool("deflated-sharpe", { returns, n_trials: trials }, token);
    if (gateEvidence) gate = await runTool("strategy-gatekeeper", gateEvidence, token);

    const receipt = receiptFields(deflated);
    const decision = gate && gate.result ? gate.result.decision : deflated.result && deflated.result.decision;
    writeSummary(renderSummary({ deflated, gate }));
    writeOutput("decision", decision || "UNKNOWN");
    writeOutput("receipt-url", receipt.url);
    writeOutput("cite-as", receipt.cite);
    writeOutput("status", "completed_report_only");
    annotation("notice", "Apex Backtest Check", `${decision || "UNKNOWN"}; receipt: ${receipt.url || "unavailable"}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown Apex backtest check error.";
    try {
      writeSummary(renderSummary({ deflated, gate, failure: message }));
      writeOutput("decision", "ERROR");
      writeOutput("receipt-url", "");
      writeOutput("cite-as", "");
      writeOutput("status", "error_report_only");
      annotation("warning", "Apex Backtest Check", `${message} report_only kept this workflow successful.`);
    } catch {
      // report_only is the final boundary: even summary/output failures do not fail CI.
    }
  }
  process.exitCode = 0;
}

if (require.main === module) {
  main().catch(() => {
    process.exitCode = 0;
  });
}

module.exports = { loadReturns, loadGateEvidence, nTrials, safeApiError, renderSummary, receiptFields };
