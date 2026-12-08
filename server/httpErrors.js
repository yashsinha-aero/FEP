// Log the error server-side and send a generic message to the client.
function sendServerError(res, error, publicMessage = "Internal server error") {
  const req = res.req || {};
  console.error(`[500] ${req.method || ""} ${req.originalUrl || ""}`.trim(), error);
  return res.status(500).json({ error: publicMessage });
}

module.exports = { sendServerError };
