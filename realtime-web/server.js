import express from "express";
import dotenv from "dotenv";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

dotenv.config({ path: path.join(__dirname, "..", ".env"), quiet: true });
dotenv.config({ path: path.join(__dirname, ".env"), override: true, quiet: true });

const PORT = Number(process.env.REALTIME_WEB_PORT || 3000);
const HOST = process.env.REALTIME_WEB_HOST || "127.0.0.1";
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const OPEN_API_WEBHOOK_SECRET = process.env.OPEN_API_WEBHOOK_SECRET;
const OPENAI_WEBHOOK_TOLERANCE_SECONDS = 300;
const REALTIME_MODEL = process.env.OPENAI_REALTIME_MODEL || "gpt-realtime-2";
const REALTIME_VOICE = process.env.OPENAI_REALTIME_VOICE || "marin";
const REALTIME_INSTRUCTIONS =
  process.env.OPENAI_REALTIME_INSTRUCTIONS ||
  "You are a fast phone voice agent. Start speaking as soon as possible. Keep answers concise, usually one or two sentences. If a lookup is needed, acknowledge first, then call the tool.";
const REALTIME_REASONING_EFFORT = process.env.OPENAI_REALTIME_REASONING_EFFORT || "low";
const REALTIME_TURN_DETECTION = process.env.OPENAI_REALTIME_TURN_DETECTION || "semantic_vad";
const REALTIME_SEMANTIC_VAD_EAGERNESS = process.env.OPENAI_REALTIME_SEMANTIC_VAD_EAGERNESS || "high";
const REALTIME_SERVER_VAD_THRESHOLD = Number(process.env.OPENAI_REALTIME_SERVER_VAD_THRESHOLD || 0.55);
const REALTIME_SERVER_VAD_PREFIX_PADDING_MS = Number(
  process.env.OPENAI_REALTIME_SERVER_VAD_PREFIX_PADDING_MS || 120,
);
const REALTIME_SERVER_VAD_SILENCE_DURATION_MS = Number(
  process.env.OPENAI_REALTIME_SERVER_VAD_SILENCE_DURATION_MS || 280,
);
const SAFETY_IDENTIFIER = process.env.OPENAI_SAFETY_IDENTIFIER || "test-user";
const LOG_WEBHOOK_BODY = process.env.LOG_WEBHOOK_BODY !== "0";

const app = express();

app.use(
  express.json({
    limit: "1mb",
    verify: (req, _res, buffer) => {
      if (req.path === "/webhooks/openai/realtime-call-incoming") {
        req.rawBody = buffer.toString("utf8");
      }
    },
  }),
);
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
        session: buildRealtimeSessionConfig(),
      }),
    });

    const payload = await response.json();
    res.status(response.ok ? 200 : response.status).json(payload);
  } catch (error) {
    console.error("Failed to create realtime client secret", error);
    res.status(500).json({ error: "Failed to create realtime client secret" });
  }
});

function createWebhookVerificationError(message, status = 401) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function getOpenAIWebhookSecretBytes(secret) {
  if (secret.startsWith("whsec_")) {
    return Buffer.from(secret.slice("whsec_".length), "base64");
  }

  return Buffer.from(secret, "utf8");
}

function verifyOpenAIWebhook(req) {
  if (!OPEN_API_WEBHOOK_SECRET) {
    throw createWebhookVerificationError("OPEN_API_WEBHOOK_SECRET is not configured", 500);
  }

  if (typeof req.rawBody !== "string") {
    throw createWebhookVerificationError("Missing raw webhook body");
  }

  const signatureHeader = req.get("webhook-signature");
  const timestampHeader = req.get("webhook-timestamp");
  const webhookId = req.get("webhook-id");

  if (!signatureHeader || !timestampHeader || !webhookId) {
    throw createWebhookVerificationError("Missing OpenAI webhook signature headers");
  }

  const timestampSeconds = Number.parseInt(timestampHeader, 10);
  if (Number.isNaN(timestampSeconds)) {
    throw createWebhookVerificationError("Invalid OpenAI webhook timestamp");
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (nowSeconds - timestampSeconds > OPENAI_WEBHOOK_TOLERANCE_SECONDS) {
    throw createWebhookVerificationError("OpenAI webhook timestamp is too old");
  }
  if (timestampSeconds > nowSeconds + OPENAI_WEBHOOK_TOLERANCE_SECONDS) {
    throw createWebhookVerificationError("OpenAI webhook timestamp is too new");
  }

  const signedPayload = `${webhookId}.${timestampHeader}.${req.rawBody}`;
  const expectedSignature = createHmac("sha256", getOpenAIWebhookSecretBytes(OPEN_API_WEBHOOK_SECRET))
    .update(signedPayload)
    .digest();
  const signatures = signatureHeader
    .split(" ")
    .map((part) => (part.startsWith("v1,") ? part.slice(3) : part))
    .filter(Boolean);

  const signatureMatches = signatures.some((signature) => {
    try {
      const actualSignature = Buffer.from(signature, "base64");
      return (
        actualSignature.length === expectedSignature.length &&
        timingSafeEqual(actualSignature, expectedSignature)
      );
    } catch {
      return false;
    }
  });

  if (!signatureMatches) {
    throw createWebhookVerificationError("Invalid OpenAI webhook signature");
  }
}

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

function buildTurnDetectionConfig() {
  if (REALTIME_TURN_DETECTION === "server_vad") {
    return {
      type: "server_vad",
      threshold: REALTIME_SERVER_VAD_THRESHOLD,
      prefix_padding_ms: REALTIME_SERVER_VAD_PREFIX_PADDING_MS,
      silence_duration_ms: REALTIME_SERVER_VAD_SILENCE_DURATION_MS,
      create_response: true,
      interrupt_response: true,
    };
  }

  return {
    type: "semantic_vad",
    eagerness: REALTIME_SEMANTIC_VAD_EAGERNESS,
    create_response: true,
    interrupt_response: true,
  };
}

function buildRealtimeSessionConfig() {
  return {
    type: "realtime",
    model: REALTIME_MODEL,
    instructions: REALTIME_INSTRUCTIONS,
    reasoning: { effort: REALTIME_REASONING_EFFORT },
    audio: {
      input: { turn_detection: buildTurnDetectionConfig() },
      output: { voice: REALTIME_VOICE },
    },
  };
}

async function acceptRealtimeCall(callId, requestId) {
  const requestBody = buildRealtimeSessionConfig();

  logWebhook(requestId, "accepting OpenAI realtime SIP call", {
    call_id: callId,
    model: REALTIME_MODEL,
    voice: REALTIME_VOICE,
    reasoning_effort: REALTIME_REASONING_EFFORT,
    turn_detection: requestBody.audio.input.turn_detection,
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

  try {
    verifyOpenAIWebhook(req);
  } catch (error) {
    logWebhook(requestId, "rejected OpenAI webhook", {
      message: error.message,
      status: error.status,
      user_agent: req.get("user-agent"),
      webhook_id: req.get("webhook-id"),
    });
    res.status(error.status || 401).json({ error: "Invalid OpenAI webhook signature", request_id: requestId });
    return;
  }

  logWebhook(requestId, "received verified OpenAI webhook", {
    type: req.body?.type,
    user_agent: req.get("user-agent"),
    webhook_id: req.get("webhook-id"),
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
