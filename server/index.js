const express = require("express");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const multer = require("multer");
const securityHeaders = require("../functions/securityHeaders");
require("dotenv").config({ path: path.join(__dirname, ".env") });

const { db } = require("./db");
const { hashPassword } = require("./auth");
const { sendServerError } = require("./httpErrors");

const authRoutes = require("./routes/auth");
const projectRoutes = require("./routes/projects");
const applicationRoutes = require("./routes/applications");
const userRoutes = require("./routes/users");
const uploadRoutes = require("./routes/uploads");
const adminRoutes = require("./routes/admin");

const app = express();
app.disable("x-powered-by");
// Cloud Run terminates TLS before the container. Elsewhere, trust only loopback
// proxies by default; TRUST_PROXY can name the deployment's proxy IPs/CIDRs.
app.set("trust proxy", process.env.TRUST_PROXY || (process.env.K_SERVICE ? 1 : "loopback"));
const PORT = process.env.PORT || 5001;

// Apply before CORS, body parsing and routes, including early/error responses.
app.use(securityHeaders);

// CORS setup: allow same-host origin, production domain, local dev, and configured origins
const configuredOrigins = new Set(
  [
    "https://iriitk.com",
    "https://www.iriitk.com",
    ...(process.env.NODE_ENV !== "production"
      ? ["http://localhost:3000", "http://localhost:3001", "http://127.0.0.1:3000", "http://127.0.0.1:3001"]
      : []),
    ...(process.env.CORS_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean),
  ]
);

app.use((req, res, next) => {
  const host = req.get("host");
  const sameHostOrigin = host ? `${req.protocol}://${host}` : null;
  return cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (configuredOrigins.has(origin) || (sameHostOrigin && origin === sameHostOrigin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
  })(req, res, next);
});

app.use(express.json({ limit: "1mb" }));

// Lightweight in-memory rate limiter for authentication & OTP endpoints
const authRateWindows = new Map();
const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000;
const AUTH_RATE_MAX = parseInt(process.env.AUTH_RATE_LIMIT_MAX || "60", 10);
const authRateLimiter = (req, res, next) => {
  if (process.env.NODE_ENV === "test") return next();
  const key = req.ip || req.socket?.remoteAddress || "unknown";
  const now = Date.now();
  let entry = authRateWindows.get(key);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + AUTH_RATE_WINDOW_MS };
    authRateWindows.set(key, entry);
  }
  entry.count += 1;
  if (entry.count > AUTH_RATE_MAX) {
    const retryAfterSec = Math.ceil((entry.resetAt - now) / 1000);
    res.set("Retry-After", String(retryAfterSec));
    return res.status(429).json({ error: "Too many authentication requests. Please try again later." });
  }
  if (authRateWindows.size > 5000) {
    for (const [k, v] of authRateWindows.entries()) {
      if (now > v.resetAt) authRateWindows.delete(k);
    }
  }
  return next();
};

const AUTH_LIMITED_PATHS = new Set([
  "/api/login",
  "/api/admin-login",
  "/api/login-check-email",
  "/api/signup",
  "/api/verify-otp",
  "/api/resend-otp",
  "/api/request-reset-otp",
  "/api/verify-reset-otp",
  "/api/execute-reset-password",
  "/api/auth/login",
  "/api/auth/admin-login",
  "/api/auth/signup",
  "/api/auth/verify-otp",
  "/api/auth/resend-otp",
  "/api/auth/request-reset-otp",
  "/api/auth/verify-reset-otp",
  "/api/auth/execute-reset-password",
]);
app.use((req, res, next) => {
  if (req.method === "POST" && AUTH_LIMITED_PATHS.has(req.path)) {
    return authRateLimiter(req, res, next);
  }
  return next();
});

// Request logger for local dev visibility
app.use((req, res, next) => {
  if (process.env.NODE_ENV !== "test") {
    console.log(`[${new Date().toLocaleTimeString()}] ${req.method} ${req.url}`);
  }
  next();
});

// Seed Initial Admin User if none exists
const seedInitialAdmin = async () => {
  try {
    const adminExists = db.prepare("SELECT id FROM users WHERE is_admin = 1 OR role = 'admin' LIMIT 1").get();
    if (!adminExists) {
      const adminEmail = String(process.env.INITIAL_ADMIN_EMAIL || "").trim().toLowerCase();
      const adminPassword = process.env.INITIAL_ADMIN_PASSWORD;
      if (!adminEmail || !adminPassword || adminPassword.length < 12) {
        throw new Error(
          "INITIAL_ADMIN_EMAIL and INITIAL_ADMIN_PASSWORD (minimum 12 characters) are required to seed the first admin."
        );
      }
      const passwordHash = await hashPassword(adminPassword);
      const now = new Date().toISOString();

      db.prepare(`
        INSERT INTO users (
          id, email, password_hash, full_name, role, is_admin, email_verified,
          institute, created_at, updated_at
        ) VALUES ('admin_root', ?, ?, 'FEP Administrator', 'admin', 1, 1, 'IIT Kanpur', ?, ?)
      `).run(adminEmail, passwordHash, now, now);

      console.log(`[SEED] Created initial admin account: ${adminEmail}`);
    }
  } catch (err) {
    console.error("[SEED] Admin initialization failed:", err.message);
    process.exitCode = 1;
    throw err;
  }
};

// Route Mounts
app.use("/api/auth", authRoutes);
app.use("/api", authRoutes); // Aliases for backwards compatibility with functions/index.js routes
app.use("/api/projects", projectRoutes);
app.use("/api/applications", applicationRoutes);
app.use("/api/users", userRoutes);
app.use("/api/upload", uploadRoutes);
app.use("/api", uploadRoutes); // For /api/files/:type/:filename
app.use("/api", adminRoutes);

// Health check endpoint
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    database: "sqlite",
    time: new Date().toISOString(),
  });
});

// Serve frontend static build if running in production mode
const buildPath = path.join(__dirname, "..", "build");
if (fs.existsSync(buildPath)) {
  // Support serving from /fep subpath (matching CRA homepage: "/fep") as well as root
  app.use("/fep", express.static(buildPath));
  app.use(express.static(buildPath));

  // Redirect root / to /fep
  app.get("/", (req, res) => res.redirect("/fep"));

  // SPA fallback for all frontend routes
  app.get("*", (req, res, next) => {
    if (req.url.startsWith("/api/")) return next();
    res.sendFile(path.join(buildPath, "index.html"));
  });
}

// Global error handler
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: err.message });
  }
  const status = err.status || err.statusCode;
  if (Number.isInteger(status) && status >= 400 && status < 500 && err.expose) {
    return res.status(status).json({ error: err.message });
  }
  return sendServerError(res, err);
});

seedInitialAdmin().then(() => {
  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`=======================================================`);
    console.log(`  FEP IITK Server running on http://0.0.0.0:${server.address().port}`);
    console.log(`  Database: SQLite (server/data/fep.db)`);
    console.log(`  Uploads: server/uploads/`);
    console.log(`=======================================================`);
  });
});

module.exports = app;
