import express from "express";
import dotenv from "dotenv";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

dotenv.config({ path: path.join(__dirname, "..", ".env"), quiet: true });
dotenv.config({ path: path.join(__dirname, ".env"), override: true, quiet: true });

const PORT = Number(process.env.REALTIME_WEB_PORT || 3000);
const HOST = process.env.REALTIME_WEB_HOST || "127.0.0.1";
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const REALTIME_MODEL = process.env.OPENAI_REALTIME_MODEL || "gpt-realtime-2";
const REALTIME_VOICE = process.env.OPENAI_REALTIME_VOICE || "marin";
const REALTIME_INSTRUCTIONS =
  process.env.OPENAI_REALTIME_INSTRUCTIONS || "You are a helpful phone assistant.";
const SAFETY_IDENTIFIER = process.env.OPENAI_SAFETY_IDENTIFIER || "test-user";
const LOG_WEBHOOK_BODY = process.env.LOG_WEBHOOK_BODY !== "0";

const app = express();

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

app.get("/token", async (_req, res) => {
  if (!OPENAI_API_KEY || OPENAI_API_KEY === "your_openai_api_key") {
    res.status(500).json({ error: "OPENAI_API_KEY is not configured" });
    return;
  }

  try {
    const response = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
        "Content-Type": "application/json",
        "OpenAI-Safety-Identifier": SAFETY_IDENTIFIER,
      },
      body: JSON.stringify({
        session: {
          type: "realtime",
          model: REALTIME_MODEL,
          audio: { output: { voice: REALTIME_VOICE } },
        },
      }),
    });

    const payload = await response.json();
    res.status(response.ok ? 200 : response.status).json(payload);
  } catch (error) {
    console.error("Failed to create realtime client secret", error);
    res.status(500).json({ error: "Failed to create realtime client secret" });
  }
});

function getIncomingCallId(payload) {
  return (
    payload?.call_id ||
    payload?.data?.call_id ||
    payload?.data?.call?.id ||
    payload?.event?.call_id ||
    payload?.event?.data?.call_id
  );
}

async function readResponseBody(response) {
  const text = await response.text();
  if (!text) return null;

  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

function logWebhook(requestId, message, meta) {
  if (meta === undefined) {
    console.log(`[webhook:${requestId}] ${message}`);
    return;
  }

  console.log(`[webhook:${requestId}] ${message}`, JSON.stringify(meta, null, 2));
}

async function acceptRealtimeCall(callId, requestId) {
  const requestBody = {
    type: "realtime",
    model: REALTIME_MODEL,
    instructions: REALTIME_INSTRUCTIONS,
  };

  logWebhook(requestId, "accepting OpenAI realtime SIP call", {
    call_id: callId,
    model: REALTIME_MODEL,
    instructions_length: REALTIME_INSTRUCTIONS.length,
  });

  const response = await fetch(
    `https://api.openai.com/v1/realtime/calls/${encodeURIComponent(callId)}/accept`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
        "Content-Type": "application/json",
        "OpenAI-Safety-Identifier": SAFETY_IDENTIFIER,
      },
      body: JSON.stringify(requestBody),
    },
  );

  const body = await readResponseBody(response);
  logWebhook(requestId, "OpenAI accept response", {
    status: response.status,
    status_text: response.statusText,
    ok: response.ok,
    body,
  });

  if (!response.ok) {
    const error = new Error(`OpenAI call accept failed (${response.status})`);
    error.status = response.status;
    error.body = body;
    throw error;
  }

  return body;
}

app.post("/webhooks/openai/realtime-call-incoming", async (req, res) => {
  const requestId = randomUUID();

  logWebhook(requestId, "received OpenAI webhook", {
    type: req.body?.type,
    user_agent: req.get("user-agent"),
    openai_event_id: req.get("openai-event-id"),
    body_keys: req.body && typeof req.body === "object" ? Object.keys(req.body) : [],
  });

  if (LOG_WEBHOOK_BODY) {
    logWebhook(requestId, "webhook body", req.body);
  }
  if (req.body?.type && req.body.type !== "realtime.call.incoming") {
    logWebhook(requestId, "ignoring non-incoming-call event", { type: req.body.type });
    res.status(202).json({ ok: true, ignored: true, request_id: requestId });
    return;
  }

  if (!OPENAI_API_KEY || OPENAI_API_KEY === "your_openai_api_key") {
    logWebhook(requestId, "OPENAI_API_KEY is not configured");
    res.status(500).json({ error: "OPENAI_API_KEY is not configured", request_id: requestId });
    return;
  }

  const callId = getIncomingCallId(req.body);
  if (!callId) {
    logWebhook(requestId, "missing call_id in webhook payload");
    res.status(400).json({ error: "Missing call_id in webhook payload", request_id: requestId });
    return;
  }

  logWebhook(requestId, "extracted call_id", { call_id: callId });

  try {
    await acceptRealtimeCall(callId, requestId);
    logWebhook(requestId, "accepted OpenAI realtime SIP call", { call_id: callId });
    res.json({ ok: true, call_id: callId, request_id: requestId });
  } catch (error) {
    logWebhook(requestId, "failed to accept OpenAI realtime SIP call", {
      message: error.message,
      stack: error.stack,
      status: error.status,
      body: error.body,
    });
    res.status(502).json({ error: "Failed to accept OpenAI realtime SIP call", request_id: requestId });
  }
});

app.listen(PORT, HOST, () => {
  console.log(`Realtime web demo listening at http://${HOST}:${PORT}`);
});
