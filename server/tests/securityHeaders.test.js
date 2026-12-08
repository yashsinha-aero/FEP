const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const express = require("express");
const cors = require("cors");
const securityHeaders = require("../../functions/securityHeaders");
const { hosting } = require("../../firebase.json");

const expectedHeaders = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};
const hostingHeaders = Object.fromEntries(
  hosting.headers.find((rule) => rule.source === "**").headers.map(
    ({ key, value }) => [key, value]
  )
);
const serverRoot = path.resolve(__dirname, "..");
let temporaryRoot;
let backend;
let backendExit;
let baseUrl;
let functionServer;
let functionUrl;

function assertHeaders(response, { secure = false } = {}) {
  for (const [name, value] of Object.entries(expectedHeaders)) {
    assert.equal(response.headers.get(name), value, name);
  }
  assert.equal(
    response.headers.get("Strict-Transport-Security"),
    secure ? hostingHeaders["Strict-Transport-Security"] : null,
    "HSTS is sent on HTTPS responses only"
  );
  const csp = response.headers.get("Content-Security-Policy");
  assert.ok(csp, "An enforcing CSP must be present");
  assert.equal(response.headers.get("Content-Security-Policy-Report-Only"), null);
  assert.equal(response.headers.get("X-Powered-By"), null, "Express banner is not sent");
  // Express's default HTML 404 handler replaces CSP with default-src 'none'.
  // That policy is also restrictive; X-Frame-Options still prevents framing.
  if (response.status === 404 && csp === "default-src 'none'") return;
  assert.equal(csp, hostingHeaders["Content-Security-Policy"]);
}

before(async () => {
  // Run the real backend against disposable data and static build fixtures.
  temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fep-security-"));
  const isolatedServer = path.join(temporaryRoot, "server");
  fs.cpSync(serverRoot, isolatedServer, {
    recursive: true,
    filter: (source) => !["node_modules", "data", "uploads", ".env"].includes(
      path.relative(serverRoot, source).split(path.sep)[0]
    ),
  });
  fs.symlinkSync(path.join(serverRoot, "node_modules"), path.join(isolatedServer, "node_modules"), "dir");
  fs.mkdirSync(path.join(temporaryRoot, "functions"));
  fs.copyFileSync(
    path.resolve(serverRoot, "../functions/securityHeaders.js"),
    path.join(temporaryRoot, "functions/securityHeaders.js")
  );
  fs.mkdirSync(path.join(temporaryRoot, "build"));
  fs.writeFileSync(path.join(temporaryRoot, "build/index.html"), "<!doctype html><title>FEP</title>");
  fs.writeFileSync(path.join(temporaryRoot, "build/app.js"), "console.log('FEP');");

  backend = spawn(process.execPath, [path.join(isolatedServer, "index.js")], {
    env: {
      ...process.env,
      NODE_ENV: "test",
      TRUST_PROXY: "loopback",
      PORT: "0",
      JWT_SECRET: randomBytes(32).toString("hex"),
      INITIAL_ADMIN_EMAIL: "security-test@example.invalid",
      INITIAL_ADMIN_PASSWORD: randomBytes(24).toString("hex"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  backendExit = once(backend, "exit");
  await new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error(`Backend startup timed out: ${output}`)), 15000);
    backend.once("error", (error) => { clearTimeout(timeout); reject(error); });
    backend.once("exit", (code) => { clearTimeout(timeout); reject(new Error(`Backend exited (${code}): ${output}`)); });
    backend.stderr.on("data", (chunk) => { output += chunk; });
    backend.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/Server running on http:\/\/(?:localhost|0\.0\.0\.0):(\d+)/);
      if (match) {
        baseUrl = `http://127.0.0.1:${match[1]}`;
        clearTimeout(timeout);
        resolve();
      }
    });
  });

  // Exercise the deployable middleware with the Cloud Function's CORS options.
  const functionApp = express();
  functionApp.set("trust proxy", "loopback");
  functionApp.use(securityHeaders);
  functionApp.use(cors({
    origin: true,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
    credentials: true,
  }));
  functionApp.get("/", (req, res) => res.json({ status: "ok" }));
  functionServer = functionApp.listen(0, "127.0.0.1");
  await once(functionServer, "listening");
  functionUrl = `http://127.0.0.1:${functionServer.address().port}`;
});

after(async () => {
  if (backend && backend.exitCode === null && backend.signalCode === null) backend.kill();
  if (backendExit) await backendExit;
  if (functionServer) await new Promise((resolve) => functionServer.close(resolve));
  if (temporaryRoot) fs.rmSync(temporaryRoot, { recursive: true, force: true });
});

test("Firebase Hosting and backend policies protect scripts, forms and framing", () => {
  for (const [name, value] of Object.entries(expectedHeaders)) {
    assert.equal(hostingHeaders[name], value);
  }
  assert.equal(hostingHeaders["Strict-Transport-Security"], "max-age=31536000; includeSubDomains; preload");
  const directives = Object.fromEntries(
    hostingHeaders["Content-Security-Policy"].split(";").filter((item) => item.trim()).map((item) => {
      const [name, ...sources] = item.trim().split(/\s+/);
      return [name, sources];
    })
  );
  for (const name of ["default-src", "frame-ancestors", "base-uri", "form-action"]) {
    assert.deepEqual(directives[name], ["'self'"]);
  }
  assert.deepEqual(directives["object-src"], ["'none'"]);
  assert.deepEqual(directives["script-src"], ["'self'"]);
  assert.deepEqual(directives["style-src"], ["'self'"]);
  assert.deepEqual(directives["font-src"], ["'self'"]);
  assert.ok(directives["img-src"].includes("blob:"));
  assert.ok(!directives["connect-src"].some((source) => /localhost/.test(source)));
});

test("frontend template loads no third-party scripts or stylesheets", () => {
  const template = fs.readFileSync(path.resolve(serverRoot, "../public/index.html"), "utf8");
  assert.doesNotMatch(template, /<script[^>]+src=["']https?:/i);
  assert.doesNotMatch(template, /<link[^>]+href=["']https?:/i);
  assert.doesNotMatch(template, /<style/i);
});

for (const [route, expectedStatus, method] of [
  ["/api/health", 200, "GET"],
  ["/fep/dashboard", 200, "GET"],
  ["/app.js", 200, "GET"],
  ["/app.js", 200, "HEAD"],
  ["/api/auth/me", 401, "GET"],
  ["/api/not-a-route", 404, "GET"],
]) {
  test(`backend sends security headers on ${method} ${route} (${expectedStatus})`, async () => {
    const response = await fetch(`${baseUrl}${route}`, { method });
    assert.equal(response.status, expectedStatus);
    assertHeaders(response);
    await response.arrayBuffer();
  });
}

test("backend retains headers when JSON parsing fails before routing", async () => {
  const response = await fetch(`${baseUrl}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{",
  });
  assert.ok(response.status >= 400);
  assertHeaders(response);
  await response.arrayBuffer();
});

for (const target of ["backend", "function middleware"]) {
  test(`${target} includes headers on CORS preflight responses`, async () => {
    const url = target === "backend" ? `${baseUrl}/api/login` : functionUrl;
    const response = await fetch(url, {
      method: "OPTIONS",
      headers: {
        Origin: "https://iriitk.com",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type",
      },
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://iriitk.com");
    assertHeaders(response);
  });
}

test("deployable function middleware sends the same enforcing headers", async () => {
  const response = await fetch(functionUrl);
  assert.equal(response.status, 200);
  assertHeaders(response);
  await response.arrayBuffer();
});

test("backend sends HSTS through a trusted HTTPS proxy on pages, assets and errors", async () => {
  for (const [route, status] of [
    ["/api/health", 200],
    ["/fep/dashboard", 200],
    ["/app.js", 200],
    ["/api/auth/me", 401],
    ["/api/not-a-route", 404],
  ]) {
    const response = await fetch(`${baseUrl}${route}`, {
      headers: { "X-Forwarded-Proto": "https" },
    });
    assert.equal(response.status, status);
    assertHeaders(response, { secure: true });
    await response.arrayBuffer();
  }
});

for (const target of ["backend", "function middleware"]) {
  test(`${target} retains HSTS on HTTPS CORS preflights`, async () => {
    const url = target === "backend" ? `${baseUrl}/api/login` : functionUrl;
    const response = await fetch(url, {
      method: "OPTIONS",
      headers: {
        Origin: "https://iriitk.com",
        "X-Forwarded-Proto": "https",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type",
      },
    });
    assert.equal(response.status, 204);
    assertHeaders(response, { secure: true });
  });
}

test("backend retains HSTS when HTTPS JSON parsing fails", async () => {
  const response = await fetch(`${baseUrl}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-Proto": "https" },
    body: "{",
  });
  assert.ok(response.status >= 400);
  assertHeaders(response, { secure: true });
  await response.arrayBuffer();
});

test("deployable function middleware sends HSTS on trusted HTTPS requests", async () => {
  const response = await fetch(functionUrl, {
    headers: { "X-Forwarded-Proto": "https" },
  });
  assert.equal(response.status, 200);
  assertHeaders(response, { secure: true });
  await response.arrayBuffer();
});

test("an untrusted client cannot enable HSTS by spoofing the forwarded protocol", async (t) => {
  const untrustedApp = express();
  untrustedApp.set("trust proxy", false);
  untrustedApp.use(securityHeaders);
  untrustedApp.get("/", (req, res) => res.json({ status: "ok" }));
  const untrustedServer = untrustedApp.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => untrustedServer.close(resolve)));
  await once(untrustedServer, "listening");
  const response = await fetch(`http://127.0.0.1:${untrustedServer.address().port}`, {
    headers: { "X-Forwarded-Proto": "https" },
  });
  assert.equal(response.status, 200);
  assertHeaders(response);
  await response.arrayBuffer();
});

test("backend returns client JSON errors as 400 instead of a 500", async () => {
  const response = await fetch(`${baseUrl}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{",
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(typeof body.error, "string");
});

test("server errors are logged but not disclosed to clients", async (t) => {
  const { sendServerError } = require("../httpErrors");
  const errorApp = express();
  errorApp.get("/", (req, res) => {
    sendServerError(res, new Error("SQLITE_ERROR: no such table: secret_internal_table"));
  });
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args));
  const errorServer = errorApp.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => errorServer.close(resolve)));
  await once(errorServer, "listening");
  const response = await fetch(`http://127.0.0.1:${errorServer.address().port}/`);
  assert.equal(response.status, 500);
  const text = await response.text();
  assert.doesNotMatch(text, /SQLITE|secret_internal_table/);
  assert.deepEqual(JSON.parse(text), { error: "Internal server error" });
  assert.ok(logged.some((args) => args.some((arg) => arg instanceof Error)));
});

test("CORS rejects untrusted third-party origins", async () => {
  const response = await fetch(`${baseUrl}/api/health`, {
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
});

test("signup rejects admin role escalation", async () => {
  const response = await fetch(`${baseUrl}/api/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: "attacker@iitk.ac.in",
      role: "admin",
      fullName: "Attacker",
      password: "Password123!",
    }),
  });
  assert.equal(response.status, 400);
});

test("send-professor-digest requires authentication or digest secret", async () => {
  const response = await fetch(`${baseUrl}/api/send-professor-digest`, {
    method: "POST",
  });
  assert.equal(response.status, 401);
});

test("uploaded file downloads require authentication", async () => {
  const response = await fetch(`${baseUrl}/api/files/resumes/sample.pdf`);
  assert.equal(response.status, 401);
});
