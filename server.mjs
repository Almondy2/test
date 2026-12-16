import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { classify } from "./mock-ai.mjs";

const html = await readFile(new URL("./index.html", import.meta.url));

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function manualReview(response, reason) {
  console.warn(JSON.stringify({ level: "warn", event: "triage_manual_review", reason }));
  return json(response, 200, { status: "manual_review", topic: null, draft: null });
}

async function handleTriage(request, response) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return json(response, 400, { status: "invalid_input" });
  }

  if (typeof input?.text !== "string" || input.text.trim() === "") {
    return json(response, 400, { status: "invalid_input" });
  }

  const controller = new AbortController();
  let timeout;
  try {
    const timeoutPromise = new Promise((_, reject) => {
      timeout = setTimeout(() => {
        controller.abort();
        reject(new Error("Model request timed out"));
      }, 300);
    });
    const output = await Promise.race([
      classify(input.text, { signal: controller.signal }),
      timeoutPromise,
    ]);
    const result = JSON.parse(output);
    if (
      !result ||
      !["delivery", "pricing", "other"].includes(result.topic) ||
      typeof result.draft !== "string" ||
      result.draft.trim() === ""
    ) {
      return manualReview(response, "invalid_model_output");
    }
    return json(response, 200, { status: "ready", topic: result.topic, draft: result.draft });
  } catch (error) {
    const reason = error instanceof SyntaxError
      ? "invalid_model_json"
      : error instanceof Error && error.message === "Model request timed out"
        ? "timeout"
        : "model_error";
    return manualReview(response, reason);
  } finally {
    clearTimeout(timeout);
  }
}

createServer(async (request, response) => {
  const startedAt = Date.now();
  const path = new URL(request.url, "http://localhost").pathname;
  response.on("finish", () => {
    console.log(JSON.stringify({
      level: "info",
      event: "http_request",
      method: request.method,
      path,
      status: response.statusCode,
      duration_ms: Date.now() - startedAt,
    }));
  });

  if (request.method === "GET" && request.url === "/") {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(html);
    return;
  }
  if (request.method !== "POST" || request.url !== "/api/triage") {
    return json(response, 404, { status: "not_found" });
  }
  try {
    await handleTriage(request, response);
  } catch (error) {
    console.error(JSON.stringify({
      level: "error",
      event: "request_failed",
      message: error instanceof Error ? error.message : String(error),
    }));
    json(response, 500, { status: "server_error" });
  }
}).listen(Number(process.env.PORT || 3000), "127.0.0.1");
