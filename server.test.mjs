import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer as createNetServer } from "node:net";
import { after, before, test } from "node:test";

let server;
let baseUrl;
let serverLogs = "";

before(async () => {
  const probe = createNetServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));

  server = spawn(process.execPath, ["server.mjs"], {
    cwd: new URL(".", import.meta.url),
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "ignore"],
  });
  server.stdout.setEncoding("utf8");
  server.stdout.on("data", (chunk) => {
    serverLogs += chunk;
  });
  baseUrl = `http://127.0.0.1:${port}`;

  const startupDeadline = Date.now() + 3_000;
  while (Date.now() < startupDeadline) {
    try {
      const response = await fetch(baseUrl);
      if (response.ok) return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error("Server did not start in time");
});

after(async () => {
  if (server && server.exitCode === null) {
    server.kill();
    await once(server, "exit");
  }
});

test("invalid and malformed input receives 400", async () => {
  for (const body of ['{"text":"  "}', "{}", '{"text":42}']) {
    const invalid = await fetch(`${baseUrl}/api/triage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { status: "invalid_input" });
  }

  const malformed = await fetch(`${baseUrl}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{",
  });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { status: "invalid_input" });
});

test("model timeout falls back to manual review within the deadline", async () => {
  const startedAt = Date.now();
  const response = await fetch(`${baseUrl}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "[timeout]" }),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    status: "manual_review",
    topic: null,
    draft: null,
  });
  assert.ok(Date.now() - startedAt < 750, "request should return near the 300 ms timeout, not the 1.2 s mock delay");
});

test("invalid model output falls back to manual review", async () => {
  for (const scenario of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
    const response = await fetch(`${baseUrl}/api/triage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: scenario }),
    });

    assert.equal(response.status, 200, scenario);
    assert.deepEqual(await response.json(), {
      status: "manual_review",
      topic: null,
      draft: null,
    }, scenario);
  }
});

test("valid model output returns topic and draft", async () => {
  const response = await fetch(`${baseUrl}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "Где моя доставка?" }),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    status: "ready",
    topic: "delivery",
    draft: "Спасибо за обращение. Уточним детали заявки.",
  });

  const logDeadline = Date.now() + 1_000;
  let log;
  while (!log && Date.now() < logDeadline) {
    log = serverLogs
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((entry) => entry.event === "http_request" && entry.path === "/api/triage" && entry.status === 200);
    if (log) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(log?.status, 200);
});
