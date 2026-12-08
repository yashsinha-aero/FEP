const express = require("express");
const { db, formatUser } = require("../db");
const { authMiddleware } = require("../auth");
const { sendServerError } = require("../httpErrors");

const router = express.Router();

// ─── LIST ALL USERS (Admin Only) ─────────────────────────────────────────────
router.get("/", authMiddleware, (req, res) => {
  try {
    const user = req.user;
    if (!user.isAdmin && user.role !== "admin") {
      return res.status(403).json({ error: "Administrator privileges required." });
    }

    const { role } = req.query;
    let sql = "SELECT * FROM users WHERE 1=1";
    const params = [];

    if (role) {
      sql += " AND role = ?";
      params.push(role);
    }

    sql += " ORDER BY created_at DESC";
    const rows = db.prepare(sql).all(...params);

    return res.json(rows.map(formatUser));
  } catch (error) {
    return sendServerError(res, error);
  }
});

// ─── GET USER BY ID ──────────────────────────────────────────────────────────
router.get("/:id", authMiddleware, (req, res) => {
  try {
    const { id } = req.params;
    const requester = req.user;
    const isSelf = requester.id === id;
    const isAdmin = Boolean(requester.isAdmin || requester.role === "admin");

    const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    if (!row) {
      return res.status(404).json({ error: "User not found." });
    }

    if (isSelf || isAdmin) {
      return res.json(formatUser(row));
    }

    // Authenticated users may view non-sensitive faculty metadata for project cards
    if (row.role === "professor") {
      return res.json({
        id: row.id,
        uid: row.id,
        fullName: row.full_name,
        displayName: row.full_name,
        role: row.role,
        institute: row.institute || null,
        department1: row.department1 || null,
        department2: row.department2 || null,
        designation: row.designation || null,
        interest: row.interest || null,
        bio: row.bio || null,
        website: row.website || null,
      });
    }

    // Professors may view a student profile only if that student has an approved application to them
    if (requester.role === "professor") {
      const hasApprovedApp = db
        .prepare(
          "SELECT 1 FROM applications WHERE professor_id = ? AND student_id = ? AND admin_approval_status = 'approved' LIMIT 1"
        )
        .get(requester.id, id);
      if (hasApprovedApp) {
        return res.json(formatUser(row));
      }
    }

    return res.status(403).json({ error: "Forbidden: Access denied to this user profile." });
  } catch (error) {
    return sendServerError(res, error);
  }
});

// ─── UPDATE USER PROFILE ─────────────────────────────────────────────────────
router.put("/:id", authMiddleware, (req, res) => {
  try {
    const { id } = req.params;
    const user = req.user;
    const isSelf = user.id === id;
    const isAdmin = user.isAdmin || user.role === "admin";

    if (!isSelf && !isAdmin) {
      return res.status(403).json({ error: "Forbidden: You cannot update another user's profile." });
    }

    const updates = req.body;
    const existing = db.prepare("SELECT * FROM users WHERE id = ?").get(id);

    if (!existing) {
      return res.status(404).json({ error: "User not found." });
    }

    const now = new Date().toISOString();

    db.prepare(`
      UPDATE users SET
        full_name = coalesce(?, full_name),
        phone = coalesce(?, phone),
        institute = coalesce(?, institute),
        roll = coalesce(?, roll),
        programme = coalesce(?, programme),
        department1 = coalesce(?, department1),
        department2 = coalesce(?, department2),
        interest = coalesce(?, interest),
        designation = coalesce(?, designation),
        bio = coalesce(?, bio),
        website = coalesce(?, website),
        updated_at = ?
      WHERE id = ?
    `).run(
      updates.fullName !== undefined ? updates.fullName.trim() : null,
      updates.phone !== undefined ? updates.phone : null,
      updates.institute !== undefined ? updates.institute : null,
      updates.roll !== undefined ? updates.roll : null,
      updates.programme !== undefined ? updates.programme : null,
      updates.department1 !== undefined ? updates.department1 : null,
      updates.department2 !== undefined ? updates.department2 : null,
      updates.interest !== undefined ? updates.interest : null,
      updates.designation !== undefined ? updates.designation : null,
      updates.bio !== undefined ? updates.bio : null,
      updates.website !== undefined ? updates.website : null,
      now,
      id
    );

    const updatedRow = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    return res.json(formatUser(updatedRow));
  } catch (error) {
    return sendServerError(res, error);
  }
});

// ─── USER NOTIFICATIONS ──────────────────────────────────────────────────────
router.get("/:id/notifications", authMiddleware, (req, res) => {
  try {
    const { id } = req.params;
    const user = req.user;

    if (user.id !== id && !user.isAdmin) {
      return res.status(403).json({ error: "Access denied." });
    }

    const rows = db.prepare(`
      SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC
    `).all(id);

    return res.json(rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      title: r.title,
      message: r.message,
      link: r.link,
      read: Boolean(r.read),
      createdAt: r.created_at,
    })));
  } catch (error) {
    return sendServerError(res, error);
  }
});

router.put("/:id/notifications/:notifId/read", authMiddleware, (req, res) => {
  try {
    const { id, notifId } = req.params;
    const user = req.user;

    if (user.id !== id && !user.isAdmin) {
      return res.status(403).json({ error: "Access denied." });
    }

    db.prepare("UPDATE notifications SET read = 1 WHERE id = ? AND user_id = ?").run(notifId, id);
    return res.json({ success: true });
  } catch (error) {
    return sendServerError(res, error);
  }
});

module.exports = router;
