import express from "express";
import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

dotenv.config({ path: path.join(__dirname, "..", ".env"), quiet: true });
dotenv.config({ path: path.join(__dirname, ".env"), override: true, quiet: true });

const PORT = Number(process.env.REALTIME_WEB_PORT || 3000);
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const REALTIME_MODEL = process.env.OPENAI_REALTIME_MODEL || "gpt-realtime-2";
const REALTIME_VOICE = process.env.OPENAI_REALTIME_VOICE || "marin";
const SAFETY_IDENTIFIER = process.env.OPENAI_SAFETY_IDENTIFIER || "test-user";

const app = express();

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

app.listen(PORT, "127.0.0.1", () => {
  console.log(`Realtime web demo listening at http://127.0.0.1:${PORT}`);
});
