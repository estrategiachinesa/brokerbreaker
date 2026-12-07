import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { processTelegramUpdate, getBotConfig, registerTelegramWebhook } from "./api/_bot-utils";

let pollingActive = false;
let lastUpdateId = 0;
let currentConfiguredHost = "";
let webhookRegisteredUrl = "";
const TELEGRAM_BOT_TOKEN = "8919270906:AAGCqCehgwf7QxEkHH2pARUk4T7JcRidJO8";

async function startTelegramPolling() {
  if (pollingActive) return;
  pollingActive = true;
  console.log("Starting Telegram Bot Long Polling...");

  // First delete webhook to make getUpdates work (and clear any stale webhooks)
  try {
    const config = await getBotConfig();
    const token = config.bot_token || TELEGRAM_BOT_TOKEN;
    if (token) {
      const delUrl = `https://api.telegram.org/bot${token}/deleteWebhook`;
      const delController = new AbortController();
      const delTimeout = setTimeout(() => delController.abort(), 10000);
      try {
        const response = await fetch(delUrl, { signal: delController.signal });
        clearTimeout(delTimeout);
        const resData = await response.json();
        console.log("deleteWebhook response on startup:", resData);
      } catch (e) {
        clearTimeout(delTimeout);
        console.error("Error calling deleteWebhook on startup:", e);
      }
    }
  } catch (err) {
    console.error("Error getting config for deleteWebhook on startup:", err);
  }

  // Polling loop
  while (pollingActive) {
    try {
      const config = await getBotConfig();
      const token = config.bot_token || TELEGRAM_BOT_TOKEN;
      if (!token) {
        await new Promise((resolve) => setTimeout(resolve, 10000));
        continue;
      }

      const pollUrl = `https://api.telegram.org/bot${token}/getUpdates?offset=${lastUpdateId + 1}&timeout=15`;
      
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 25000);

      let response: Response;
      try {
        response = await fetch(pollUrl, { signal: controller.signal });
        clearTimeout(timeoutId);
      } catch (fetchErr: any) {
        clearTimeout(timeoutId);
        if (fetchErr.name === 'AbortError' || fetchErr.code === 20) {
          // Expected timeout when no new messages in 15s interval
          continue;
        }
        throw fetchErr;
      }

      if (!response.ok) {
        console.error(`Telegram API returned non-OK: ${response.status}`);
        await new Promise((resolve) => setTimeout(resolve, 5000));
        continue;
      }
      
      const data = await response.json();
      if (!data.ok) {
        console.error("Telegram API returned ok=false:", data.description || JSON.stringify(data));
        await new Promise((resolve) => setTimeout(resolve, 5000));
        continue;
      }

      if (data.result && data.result.length > 0) {
        for (const update of data.result) {
          console.log("Polled Telegram Update:", JSON.stringify(update));
          lastUpdateId = update.update_id;
          // Process in background asynchronously
          processTelegramUpdate(update).catch((err) => console.error("Error processing polled update:", err));
        }
      }
    } catch (err) {
      console.error("Error in Telegram Polling loop:", err);
      // Wait before retrying to prevent hot loops
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    // A tiny pause before the next poll
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function configureTelegramBot(host: string) {
  if (host === currentConfiguredHost) return;

  const isLocal = host.includes("localhost") || host.includes("127.0.0.1") || host.includes("0.0.0.0") || host.includes("192.168.");

  try {
    const config = await getBotConfig();
    const token = config.bot_token || TELEGRAM_BOT_TOKEN;
    if (!token) {
      console.log("No bot token configured, skipping bot setup.");
      return;
    }

    if (isLocal) {
      // Local development: use long-polling
      console.log(`Local development detected (${host}). Setting up Long Polling...`);
      currentConfiguredHost = host;
      webhookRegisteredUrl = "";

      // Stop webhook first so polling can work
      const delUrl = `https://api.telegram.org/bot${token}/deleteWebhook`;
      const delRes = await fetch(delUrl);
      const delData = await delRes.json();
      console.log("deleteWebhook response on local start:", delData);

      // Start polling
      if (!pollingActive) {
        startTelegramPolling();
      }
    } else {
      // Production / Cloud Run: use Webhook
      const targetUrl = `https://${host}/api/telegram-webhook`;
      console.log(`Production environment detected (${host}). Setting up Webhook -> ${targetUrl}`);
      currentConfiguredHost = host;

      // Stop polling loop if active
      if (pollingActive) {
        console.log("Stopping long polling in favor of active Webhook...");
        pollingActive = false;
      }

      const setUrl = `https://api.telegram.org/bot${token}/setWebhook`;
      const setRes = await fetch(setUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: targetUrl,
          allowed_updates: ["message", "callback_query"]
        })
      });
      const setData = await setRes.json();
      console.log("setWebhook response on prod start:", setData);

      if (setData.ok) {
        webhookRegisteredUrl = targetUrl;
        console.log(`Telegram Webhook successfully set to: ${targetUrl}`);
      } else {
        console.error("Failed to set Telegram Webhook:", setData);
        currentConfiguredHost = ""; // reset on failure to retry
      }
    }
  } catch (err) {
    console.error("Error configuring Telegram Bot:", err);
    // Reset so it tries again on next request
    currentConfiguredHost = "";
  }
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // Setup endpoint: register production webhook or optionally enable local polling when explicitly requested
  app.get("/api/setup-telegram-webhook", async (req, res) => {
    try {
      const host = (req.query.host as string) || (req.headers["x-forwarded-host"] as string) || req.headers.host || "";
      const forcePolling = req.query.force_polling === "true";

      if (forcePolling) {
        if (!pollingActive) {
          startTelegramPolling().catch((err) => console.error("Error starting polling:", err));
        }
        res.json({
          success: true,
          message: "Local Long Polling started via force_polling=true",
          pollingActive: true,
          lastUpdateId
        });
        return;
      }

      const result = await registerTelegramWebhook(host);
      res.status(result.success ? 200 : 200).json({
        success: result.success,
        message: result.message,
        pollingActive,
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  app.get("/api/health", (req, res) => {
    res.json({
      status: "ok",
      pollingActive,
      lastUpdateId,
      botType: "Continuous Long Polling (Sugestão 1)"
    });
  });

  // Keep endpoint for backward compatibility or direct posts
  app.post("/api/telegram-webhook", async (req, res) => {
    try {
      await processTelegramUpdate(req.body);
      res.sendStatus(200);
    } catch (error) {
      console.error("Error in webhook post handler:", error);
      res.sendStatus(500);
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    let viteMiddleware: express.Handler | null = null;
    const vitePromise = createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    }).then((vite) => {
      viteMiddleware = vite.middlewares;
      console.log("Vite dev server middleware loaded successfully.");
      return vite;
    }).catch((err) => {
      console.error("Error creating Vite server:", err);
    });

    app.use(async (req, res, next) => {
      if (viteMiddleware) {
        return viteMiddleware(req, res, next);
      }
      try {
        await vitePromise;
        if (viteMiddleware) {
          return viteMiddleware(req, res, next);
        }
      } catch (err) {
        return next(err);
      }
      next();
    });
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on port ${PORT}`);
    // Do NOT auto-start Long Polling / deleteWebhook on boot so the production Vercel Webhook is preserved.
  });
}

startServer().catch((err) => {
  console.error("Fatal error starting server:", err);
});
