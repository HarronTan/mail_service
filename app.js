"use strict";
import express from "express";
import { google } from "googleapis";
import bodyParser from "body-parser";
import "dotenv/config";
import { PubSub } from "@google-cloud/pubsub";
import { readFileSync } from "fs";
import crypto from "crypto";
import webPush from "web-push";
import { createClient } from "@supabase/supabase-js";
import * as cheerio from "cheerio";
import { detectCategoryUsingAI } from "./gemini.js";
import { convert } from "html-to-text";

// ---------- Security helpers ----------

function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

// HMAC-signed stateless OAuth state (10-minute TTL) to prevent CSRF in /oauth2callback.
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const stateSecret = process.env.OAUTH_STATE_SECRET || process.env.CLIENT_SECRET || "";

function createOAuthState() {
  if (!stateSecret) {
    throw new Error("OAUTH_STATE_SECRET or CLIENT_SECRET must be configured");
  }
  const payload = Buffer.from(
    JSON.stringify({ n: crypto.randomBytes(16).toString("hex"), exp: Date.now() + OAUTH_STATE_TTL_MS }),
  ).toString("base64url");
  const sig = crypto.createHmac("sha256", stateSecret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifyOAuthState(state) {
  if (!state || !stateSecret || typeof state !== "string") return false;
  const parts = state.split(".");
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac("sha256", stateSecret).update(payload).digest("base64url");
  if (!timingSafeEqualStr(sig, expectedSig)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof parsed.exp === "number" && Date.now() < parsed.exp;
  } catch {
    return false;
  }
}

// Application-layer AES-256-GCM encryption for OAuth tokens at rest.
// Expects TOKEN_ENCRYPTION_KEY as a 64-character hex string (32 bytes) or 44-char base64 string.
const ENC_PREFIX = "enc:v1:";

function getEncryptionKey() {
  const raw = process.env.TOKEN_ENCRYPTION_KEY;
  if (!raw) return null;
  const hex = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (hex.length !== 32) {
    throw new Error("TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes (64 hex chars or 32-byte base64)");
  }
  return hex;
}

if (!process.env.TOKEN_ENCRYPTION_KEY) {
  console.warn(
    "⚠️ TOKEN_ENCRYPTION_KEY is not set. OAuth tokens will be stored unencrypted until you configure a 32-byte key.",
  );
}

function encryptToken(value) {
  if (!value || typeof value !== "string" || value.startsWith(ENC_PREFIX)) return value;
  const key = getEncryptionKey();
  if (!key) return value;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString("base64url")}:${authTag.toString("base64url")}:${ciphertext.toString("base64url")}`;
}

function decryptToken(value) {
  if (!value || typeof value !== "string" || !value.startsWith(ENC_PREFIX)) return value;
  const key = getEncryptionKey();
  if (!key) {
    throw new Error("Encountered encrypted OAuth token but TOKEN_ENCRYPTION_KEY is not configured");
  }
  const [ivB64, tagB64, ctB64] = value.slice(ENC_PREFIX.length).split(":");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64url"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
  const plain = Buffer.concat([decipher.update(Buffer.from(ctB64, "base64url")), decipher.final()]);
  return plain.toString("utf8");
}

function decryptTokenRow(row) {
  if (!row) return null;
  return {
    ...row,
    access_token: decryptToken(row.access_token),
    refresh_token: decryptToken(row.refresh_token),
  };
}

function requireAdminAuth(req, res, next) {
  const adminSecret = process.env.ADMIN_SECRET;
  if (!adminSecret) {
    return res.status(503).json({ error: "Admin endpoint disabled (ADMIN_SECRET not configured)" });
  }
  const provided = req.headers.authorization || "";
  if (!timingSafeEqualStr(provided, `Bearer ${adminSecret}`)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

const ALLOWED_ORIGINS = new Set([
  "https://cashlio.app",
  "https://www.cashlio.app",
  "http://localhost:3000",
]);

function applyRevokeCors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  }
}

webPush.setVapidDetails(
  "mailto:harrontan@gmail.com",
  process.env.VAPID_PUBLIC_KEY,
  process.env.VAPID_PRIVATE_KEY,
);

const supabaseUrl = "https://doqgomabmxpcijxoliff.supabase.co";
const supabaseKey = process.env.SUPABASE_KEY;
const supabase = createClient(supabaseUrl, supabaseKey);

const serviceAccount = JSON.parse(
  readFileSync(new URL("./service-account.json", import.meta.url)),
);

const app = express();
app.use(bodyParser.json());

const port = process.env.PORT;
const host = process.env.HOST;
const PROTOCOL = process.env.PROTOCOL;

const oAuth2Client = new google.auth.OAuth2(
  process.env.CLIENT_ID,
  process.env.CLIENT_SECRET,
  `${PROTOCOL}://${host}/oauth2callback`,
);

async function getEmailFromAccessToken(access_token) {
  const resp = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
    headers: { Authorization: `Bearer ${access_token}` },
  });
  if (!resp.ok) throw new Error("Failed to fetch userinfo: " + resp.status);
  const profile = await resp.json();
  // profile.email, profile.email_verified, profile.sub, profile.name, profile.picture
  return profile;
}

const clients = new Map();

export function getOAuthClient(userID, tokens, isNew) {
  if (clients.has(userID) && !isNew) {
    return clients.get(userID);
  }

  const client = new google.auth.OAuth2(
    process.env.CLIENT_ID,
    process.env.CLIENT_SECRET,
    `${PROTOCOL}://${host}/oauth2callback`,
  );

  client.setCredentials(tokens);

  client.on("tokens", async (newTokens) => {
    console.log("🔄 Token event fired for", userID);
    await safeUpdateTokens(userID, tokens, newTokens);
  });

  clients.set(userID, client);
  return client;
}

async function safeUpdateTokens(userID, oldTokens, newTokens) {
  const merged = { ...oldTokens };

  if (newTokens.access_token) {
    merged.access_token = newTokens.access_token;
    merged.expiry_date = newTokens.expiry_date;
  }

  if (newTokens.refresh_token) {
    merged.refresh_token = newTokens.refresh_token;
  }

  await updateOauthToken(userID, merged);
}

app.get("/healthcheck", (req, res) => {
  res.status(200).send();
});

// Step 1: Generate Auth URL with signed CSRF state
app.get("/auth", (req, res) => {
  try {
    const state = createOAuthState();
    const url = oAuth2Client.generateAuthUrl({
      access_type: "offline",
      prompt: "consent",
      state,
      scope: [
        "https://www.googleapis.com/auth/gmail.readonly",
        "email",
        "profile",
      ],
    });
    res.redirect(url);
  } catch (err) {
    console.error("Failed to generate OAuth URL:", err.message);
    res.status(500).send("OAuth service is misconfigured.");
  }
});

// Step 2: Handle OAuth2 callback with state verification
app.get("/oauth2callback", async (req, res) => {
  try {
    const { code, state, error: oauthError } = req.query;

    if (oauthError) {
      return res.status(400).send("Authorization was cancelled or denied.");
    }

    if (!code || typeof code !== "string") {
      return res.status(400).send("Missing authorization code.");
    }

    if (!verifyOAuthState(state)) {
      return res.status(400).send("Invalid or expired OAuth state. Please try connecting again.");
    }

    const { tokens } = await oAuth2Client.getToken(code);
    const { access_token } = tokens;
    const profile = await getEmailFromAccessToken(access_token);
    const email = profile.email;

    //check user in db
    const user = await getUser(email);
    if (user == null) {
      return res.status(404).send("User is not registered in Cashlio.");
    }

    const auth = await getOAuthClient(user.id, tokens, true);
    const gmail = google.gmail({ version: "v1", auth });

    const response = await gmail.users.watch({
      userId: "me",
      requestBody: {
        topicName: "projects/mail-service-470611/topics/gmail-updates",
        labelIds: ["INBOX"],
      },
    });
    const data = response.data;

    await updateLastHistoryId(user.id, data.historyId ?? "");
    await updateOauthToken(user.id, tokens);

    res.send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8" />
        <title>Gmail Connected — Cashlio</title>
        <style>
          body { font-family: system-ui, -apple-system, sans-serif; text-align: center; padding: 64px 24px; background: #0f172a; color: #f8fafc; }
          a { color: #2dd4bf; }
        </style>
      </head>
      <body>
        <h1>Gmail connected to Cashlio</h1>
        <p>Your account has been authorized for read-only receipt and transaction detection.</p>
        <p><a href="https://cashlio.app">Return to Cashlio</a></p>
      </body>
      </html>
    `);
  } catch (err) {
    console.error("OAuth callback error:", err.message);
    res.status(500).send("Failed to complete Google authorization. Please try again.");
  }
});

// Revoke Google OAuth token and remove stored token row (called by signed-in user via Supabase JWT)
app.options("/revoke", (req, res) => {
  applyRevokeCors(req, res);
  res.status(204).send();
});

app.post("/revoke", async (req, res) => {
  applyRevokeCors(req, res);
  try {
    const authHeader = req.headers.authorization || "";
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      return res.status(401).json({ success: false, error: "Missing Bearer token" });
    }

    const { data: userData, error: userError } = await supabase.auth.getUser(match[1]);
    if (userError || !userData?.user) {
      return res.status(401).json({ success: false, error: "Invalid session token" });
    }

    const userId = userData.user.id;
    const stored = await getUserToken(userId);
    const tokenToRevoke = stored?.refresh_token || stored?.access_token;

    if (tokenToRevoke) {
      await fetch("https://oauth2.googleapis.com/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: tokenToRevoke }),
      }).catch((err) => {
        console.error("Google revoke request failed:", err.message);
      });
    }

    await delUserToken(userId);
    clients.delete(userId);

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("Error revoking Gmail token:", err.message);
    return res.status(500).json({ success: false, error: "Failed to revoke Gmail connection" });
  }
});

app.get("/start-watch", requireAdminAuth, async (req, res) => {
  try {
    const email = req.query.email;
    if (!email || typeof email !== "string") {
      return res.status(400).json({ error: "Missing email query parameter" });
    }
    const user = await getUser(email);
    if (!user) return res.status(404).json({ error: "User not found" });
    const tokens = await getUserToken(user.id);
    if (!tokens) return res.status(404).json({ error: "No Gmail token stored for user" });
    const auth = await getOAuthClient(user.id, tokens, false);
    const gmail = google.gmail({ version: "v1", auth });
    const response = await gmail.users.watch({
      userId: "me",
      requestBody: {
        topicName: "projects/mail-service-470611/topics/gmail-updates",
        labelIds: ["INBOX"],
      },
    });
    res.json(response.data);
  } catch (err) {
    console.error("start-watch error:", err.message);
    res.status(500).json({ error: "Failed to start Gmail watch" });
  }
});

app.post("/email/incoming", async (req, res) => {
  try {
    // 1. Authenticate Worker
    const workerSecret = process.env.CLOUDFARE_WORKER_SECRET;
    const auth = req.headers.authorization || "";

    if (!workerSecret || !timingSafeEqualStr(auth, `Bearer ${workerSecret}`)) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
      });
    }

    const email = req.body;
    if (!email.to) {
      console.error("Email malformed with no email.to");
      return res.status(400).json({
        success: false,
        error: "Email malformed with no email.to",
      });
    }

    let token;

    if (email.token) {
      token = email.token;
    } else {
      const receiverAddress = email.to[0];
      token = receiverAddress.address.split("@")[0];
    }

    if (!token) {
      return res.status(400).json({
        success: false,
        error: "Token not available",
      });
    }

    //find user
    const { user_id, status, verification_url } =
      await getUserByEmailToken(token);

    const msg = email.text;

    const pendingStatus = ["pending", "waiting"];

    if (pendingStatus.includes(status) && verification_url === null) {
      const urls = extractUrls(msg || "");

      const verificationUrl = urls.find((url) => url.includes("/mail/vf-"));

      if (!verificationUrl) {
        console.error("No verification url found for forwarding setup");
        return res.status(400).json({
          success: false,
          error: "No verification url found",
        });
      }

      await updateVerificationUrl(token, verificationUrl);
      console.log("Updated forwarding verification URL successfully.");
      return res.status(200).json({ success: true });
    }

    // validate message

    let textMsg;

    if (email.text && email.text != "") {
      textMsg = email.text;
    } else {
      textMsg = htmlToText(email.html || "");
    }

    const regexs = [
      /Amount:\s*SGD\s*([\d.,]+).*?To:\s*(.*?)NETS/i, // NETS
      /made to\s+(.+?)\s+using.*?Amount\s*:\s*SGD\s*([\d,]+\.\d{2})/s, // OCBC Paynow
      /SGD\s*([\d,]+\.\d{2}).*at\s+(?:.*\s)?at\s+([^\.\n]+)\./i, // OCBC CC
      /\+?SGD\s*([\d,]+\.\d{2}).*at\s+([^\.]+)\./i, // SC CC
      /Amount\s*:??\s*SGD\s*([\d,]+\.\d{2})[\s\S]*?To\s*:??\s*([^\n]+?)(?=\n|if unauthorised)/i, // DBS Paynow
      /Transaction Amount\s+([A-Z]{3}\d+(?:\.\d+)?)\s+Description\s+(.+)/, // HSBC
    ];

    for (const regex of regexs) {
      const match = textMsg.match(regex);
      if (match) {
        await sendToDb(textMsg, user_id);
        return res.status(200).json({ success: true, matched: true });
      }
    }

    console.log("Email does not contain matching transactions");
    return res.status(200).json({ success: true, matched: false });
  } catch (error) {
    console.error("Error receiving email:", error.message);
    return res.status(500).json({
      success: false,
      error: "Error receiving email",
    });
  }
});

app.listen(port, () => {
  console.log(`Server running on ${PROTOCOL}://${host}:${port}`);

  // Intentionally disabled while using email forwarding only.
  // Re-enable after Google OAuth verification is approved.
  // startServer();
});

app.get("/test/send", requireAdminAuth, async (req, res) => {
  const userId = req.query.user_id;
  if (!userId || typeof userId !== "string") {
    return res.status(400).json({ error: "Missing user_id query parameter" });
  }
  await sendUserNotification(
    userId,
    1.5,
    "test notification",
    "test category",
  );

  res.status(200).json({ success: true });
});

// app.get("/users/:token", async (req, res) => {
//   const { token } = req.params;
//   console.log(token);
//   const { user_id } = await getUserByEmailToken(token);
//   console.log(user_id);
//   res.json({
//     message: "User fetched successfully",
//     user_id,
//   });
// });

async function retryWithBackoff(fn, maxRetries = 3, delayMs = 1000) {
  let lastError;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      console.error(
        `[retry] Attempt ${attempt}/${maxRetries} failed:`,
        error.message,
      );
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, delayMs * attempt)); // Exponential backoff
      }
    }
  }
  throw lastError;
}

async function getCardIdFromLast4(cardNumberLast4, userID) {
  if (!cardNumberLast4 || !userID) return null;

  const normalizedLast4 = String(cardNumberLast4).trim();

  if (!normalizedLast4 || normalizedLast4 === "bank_transfer") {
    return null;
  }

  const { data, error } = await supabase
    .from("credit_cards")
    .select("id")
    .eq("user_id", userID)
    .eq("card_number_last4", normalizedLast4)
    .maybeSingle();

  if (error) {
    console.error("Error fetching card by last4:", error);
    return null;
  }

  if (data?.id) {
    return data.id;
  }

  const { data: insertedData, error: insertError } = await supabase
    .from("credit_cards")
    .insert({
      user_id: userID,
      card_number_last4: normalizedLast4,
      name: `Card ending in ${normalizedLast4}`,
      bank_name: null,
      card_type: null,
      color: null,
      created_at: new Date().toISOString(),
    })
    .select("id")
    .single();

  if (insertError) {
    console.error("Error creating card entry:", insertError);
    return null;
  }

  return insertedData?.id ?? null;
}

async function sendToDb(rawDescription, user_id) {
  const userCategoriesData = await getUserCategories(user_id);
  const categories =
    userCategoriesData == null
      ? null
      : userCategoriesData.length > 0
        ? userCategoriesData.map((d) => d.name).join()
        : null;

  let { amount, description, category, card_number_last4, paymentMode } =
    await retryWithBackoff(
      async () => detectCategoryUsingAI(rawDescription, categories),
      3,
      1000 * 60 * 3, // 3min delay between retries
    );

  if (!amount || !description) {
    throw new Error(
      "detectCategoryUsingAI returned amount or category is undefined",
    );
  }

  const credit_card_id = await getCardIdFromLast4(card_number_last4, user_id);

  const response = await fetch(
    "https://doqgomabmxpcijxoliff.supabase.co/functions/v1/add-expense",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.SUPABASE_SECRET}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        user_id: user_id,
        amount: amount,
        description: description,
        category_name: category,
        date: new Date().toISOString(),
        credit_card_id: credit_card_id,
        payment_mode: paymentMode,
      }),
    },
  );

  if (!response.ok) {
    const error = await response.text();
    console.error("unable to fetch add-expense:", response.status);
    throw new Error(error);
  }

  await response.json();
  console.log("Successfully added extracted expense to db.");

  await sendUserNotification(user_id, amount, description, category);
}

function getBody(payload) {
  let body = "";
  if (payload.parts) {
    for (const part of payload.parts) {
      if (part.mimeType === "text/plain" && part.body?.data) {
        body = Buffer.from(part.body.data, "base64").toString("utf-8");
        break;
      } else if (part.mimeType === "text/html" && part.body?.data) {
        body = Buffer.from(part.body.data, "base64").toString("utf-8");
      } else if (part.parts) {
        // Recursive for nested parts
        body = getBody(part);
      }
    }
  } else if (payload.body?.data) {
    body = Buffer.from(payload.body.data, "base64").toString("utf-8");
  }
  return body;
}

function htmlToText(html) {
  return convert(html, {
    wordwrap: false,
    tables: true,
    selectors: [
      { selector: "a", options: { hideLinkHrefIfSameAsText: true } },
      { selector: "img", format: "skip" },
    ],
  });
}

function extractUrls(text) {
  return text.match(/https?:\/\/[^\s]+/g) ?? [];
}

async function sendUserCustomNotification(userId, title, message) {
  let { data, error } = await supabase
    .from("push_subscriptions")
    .select("*")
    .eq("user_id", userId);

  if (data.length != 1) return;

  data = data[0];
  const subscription = {
    endpoint: data.endpoint,
    keys: {
      p256dh: data.p256dh,
      auth: data.auth,
    },
  };

  const payload = JSON.stringify({
    title: title,
    body: message,
    icon: "/icons/notification.png",
    // url: "https://your-app.com/expenses"
  });

  await sendNotification(subscription, payload);
}

async function sendUserNotification(userId, amount, desc, category) {
  let { data, error } = await supabase
    .from("push_subscriptions")
    .select("*")
    .eq("user_id", userId);

  if (data.length === 0) return;

  const payload = JSON.stringify({
    title: "New Transaction",
    body: `You spent ${amount} at ${desc} on ${category}`,
    icon: "/icons/notification.png",
    // url: "https://your-app.com/expenses"
  });

  const notificationPromises = data.map((entry) => {
    const subscription = {
      endpoint: entry.endpoint,
      keys: {
        p256dh: entry.p256dh,
        auth: entry.auth,
      },
    };
    return sendNotification(subscription, payload);
  });

  await Promise.all(notificationPromises);
}

async function cleanUpInvalidSubscription(endpoint) {
  await supabase.from("push_subscriptions").delete().eq("endpoint", endpoint);
}

async function sendNotification(subscription, payload) {
  try {
    await webPush.sendNotification(subscription, payload);
    console.log("✅ Push notification sent!");
  } catch (err) {
    const errorType = err.type || ""; // 'expired', 'invalid-credential', etc.

    // Categorize the error for better handling
    if (errorType.includes("expired") || errorType.includes("invalid")) {
      console.error(
        "❌ Subscription invalid, will be cleaned up:",
        subscription.endpoint,
      );
      await cleanUpInvalidSubscription(subscription.endpoint);
    } else {
      console.error("❌ Error sending push:", err.message);
    }
  }
}

//DB functions

async function getUser(email) {
  if (email === "jingwenmvp@gmail.com") {
    email = "jing_wen@live.com.sg";
  }
  const { data, error } = await supabase.auth.admin.listUsers({
    limit: 1000, // optional: max 1000 at a time
  });

  if (error) {
    console.error(error);
    return null;
  }

  const user = data.users.find((u) => u.email === email);

  if (!user) {
    console.log("no user found.");
    return null;
  } else {
    return {
      id: user.id,
      email: user.email,
    };
  }
}

async function getUserToken(userID) {
  const { data, error } = await supabase
    .from("oauth_tokens")
    .select("*")
    .eq("user_id", userID)
    .single();

  if (error) {
    if (error.code === "PGRST116") return null; // no row found
    throw error;
  }

  return decryptTokenRow(data);
}

async function getUserTokenlist() {
  const { data, error } = await supabase.from("oauth_tokens").select("*");

  if (error) {
    return null;
  }
  return data.map(decryptTokenRow);
}

export async function getUserCategories(userID) {
  const { data, error } = await supabase
    .from("categories")
    .select("name")
    .eq("user_id", userID);

  if (error) {
    console.log(error);
    return null;
  }

  return data;
}

async function delUserToken(userID) {
  const { data, error } = await supabase
    .from("oauth_tokens")
    .delete()
    .eq("user_id", userID)
    .select(); // return deleted rows

  if (error) {
    throw error;
  }

  return data; // deleted rows
}

async function updateOauthToken(user_id, tokens) {
  await supabase.from("oauth_tokens").upsert({
    user_id,
    provider: "google",
    access_token: encryptToken(tokens.access_token),
    refresh_token: encryptToken(tokens.refresh_token),
    scope: tokens.scope,
    token_type: tokens.token_type,
    expiry_date: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
    updated_at: new Date().toISOString(),
  });
}

async function getLastHistoryId(userID) {
  const { data, error } = await supabase
    .from("last_history_id")
    .select("history_id")
    .eq("user_id", userID)
    .single();

  if (error) {
    if (error.code === "PGRST116") return null; // no row found
    throw error;
  }

  return data.history_id;
}
async function updateLastHistoryId(user_id, history_id) {
  await supabase.from("last_history_id").upsert({
    user_id,
    history_id,
    updated_at: new Date().toISOString(),
  });
}

async function validatingAuthclients() {
  const authList = await getUserTokenlist();
  if (authList == null) return;

  for (const auth_token of authList) {
    await getOAuthClient(auth_token.user_id, auth_token, false);
  }
}

async function getUserByEmailToken(token) {
  const { data, error } = await supabase
    .from("users_email_tracking")
    .select("*")
    .eq("email_token", token)
    .single();

  if (error) {
    console.error(`Failed to receive user_id by email token`, error.message);
    throw new Error(`Failed to get user_id by email token.`);
  }
  return data;
}

async function updateVerificationUrl(token, verification_url) {
  const { data, error } = await supabase
    .from("users_email_tracking")
    .update({ verification_url: verification_url })
    .eq("email_token", token);

  if (error) {
    console.error("Error updating verification url: ", error.message);
    throw new Error("Error updating verification url");
  }
}

async function startServer() {
  console.log("Starting server....");
  const pubsub = new PubSub({
    projectId: "mail-service-470611",
    credentials: serviceAccount,
  });
  const subscription = pubsub.subscription("gmail-updates-sub");
  const processedMessageIds = new Set();
  await validatingAuthclients();

  console.log("start subscribing!");
  subscription.on("message", async (msg) => {
    try {
      const data = JSON.parse(msg.data.toString());
      console.log("📩 Gmail update event received");

      const user = await getUser(data.emailAddress);
      if (user == null) return;
      const userID = user.id;
      const tokens = await getUserToken(userID);
      if (tokens == null) return;
      const auth = await getOAuthClient(userID, tokens, false);

      const gmail = google.gmail({ version: "v1", auth });
      const lastHistoryId = await getLastHistoryId(userID);
      if (lastHistoryId == null) return;

      const historyRes = await gmail.users.history
        .list({
          userId: "me",
          startHistoryId: lastHistoryId,
        })
        .catch((err) => {
          err.userID = userID;
          throw err;
        });
      const newLastHistoryId = historyRes.data.historyId || lastHistoryId;
      await updateLastHistoryId(userID, newLastHistoryId);

      const history = historyRes.data.history || [];

      for (const record of history) {
        if (record.messagesAdded) {
          for (const added of record.messagesAdded) {
            const messageId = added.message.id;
            if (processedMessageIds.has(messageId)) continue;
            processedMessageIds.add(messageId);
            let message;
            try {
              message = await gmail.users.messages.get({
                userId: "me",
                id: messageId,
              });
            } catch (err) {
              console.error(`Error fetching message ${messageId}`);
              console.error(JSON.stringify(err));
              continue; // skip this message and continue with next
            }

            const snippet = message.data.snippet;
            const internalDate = parseInt(message.data.internalDate);

            // Only process if received AFTER we started
            if (internalDate > Date.now() - 60 * 1000) {
              const rawBody = getBody(message.data.payload);
              const cleanText = /<[^>]+>/.test(rawBody)
                ? htmlToText(rawBody)
                : rawBody;
              if (cleanText.includes("You have received")) {
                console.log("Skipping received case!");
                continue;
              }
              const regexs = [
                /Amount:\s*SGD\s*([\d.,]+).*?To:\s*(.*?)NETS/i, // NETS
                /made to\s+(.+?)\s+using.*?Amount\s*:\s*SGD\s*([\d,]+\.\d{2})/s, // OCBC Paynow
                /SGD\s*([\d,]+\.\d{2}).*at\s+(?:.*\s)?at\s+([^\.\n]+)\./i, // OCBC CC
                /\+?SGD\s*([\d,]+\.\d{2}).*at\s+([^\.]+)\./i, // SC CC
                /Amount\s*:?\s*SGD\s*([\d,]+\.\d{2})[\s\S]*?To\s*:?\s*([^\n]+?)(?=\n|if unauthorised)/i, // DBS Paynow
                /Transaction Amount\s+([A-Z]{3}\d+(?:\.\d+)?)\s+Description\s+(.+)/, // HSBC
              ];

              for (const regex of regexs) {
                const match = cleanText.match(regex);
                if (match) {
                  await sendToDb(cleanText, userID);
                  break;
                }
              }
            }
          }
        }
      }

      processedMessageIds.clear();
      msg.ack();
    } catch (err) {
      const errStr = err?.message || JSON.stringify(err);
      const knownErrors = [
        "Request had invalid authentication credentials.",
        "invalid_grant",
        "Request had insufficient authentication scopes",
      ];
      if (knownErrors.some((e) => errStr.includes(e))) {
        await delUserToken(err.userID);
        clients.delete(err.userID);
        await sendUserCustomNotification(
          err.userID,
          "Token Expired",
          "Please reauthenticate!",
        );
      } else {
        console.error("❌ Error handling message:", err);
      }
    }
  });

  subscription.on("error", (err) => {
    console.error("❌ Subscription error:", err);
  });
}

// Homepage route

app.get("/", async (req, res) => {
  res.send(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta name="google-site-verification" content="0FRzl8YcSmmPpkEt6uU_A-vvHsp5-PQZbj5nY0URWew" />
            <meta charset="UTF-8">
            <title>Cashlio API</title>
            <style>
                body { font-family: system-ui, -apple-system, sans-serif; text-align: center; padding: 50px; }
                h1 { color: #333; margin-bottom: 16px; }
                p { color: #555; font-size: 1.05em; line-height: 1.6; max-width: 640px; margin: 0 auto 16px; }
                nav { margin-top: 28px; }
                a { color: #0f766e; text-decoration: none; margin: 0 12px; font-size: 1em; }
                a:hover { text-decoration: underline; }
            </style>
        </head>
        <body>
            <h1>Cashlio</h1>
            <p>Backend service for Cashlio — smart expense tracking that extracts receipts and financial transaction details from Gmail with explicit user authorization.</p>
            <p>Cashlio's use and transfer to any other app of information received from Google APIs adheres to the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>
            <nav>
                <a href="https://cashlio.app">Cashlio App</a>
                <a href="/privacy">Privacy Policy</a>
                <a href="/terms">Terms of Service</a>
                <a href="mailto:harrontan@gmail.com">harrontan@gmail.com</a>
            </nav>
        </body>
        </html>
    `);
});

app.get("/privacy", async (req, res) => {
  const privacyContent = `
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <title>Privacy Policy — Cashlio</title>
            <style>
                body { font-family: system-ui, -apple-system, sans-serif; margin: 0 auto; padding: 50px 24px; max-width: 800px; color: #333; line-height: 1.6; }
                h1, h2 { color: #0f766e; }
                p, li { color: #444; }
            </style>
        </head>
        <body>
            <h1>Privacy Policy</h1>
            <p>This policy applies to Cashlio. Effective date: January 1, 2027.</p>
            <p>For the full policy, visit <a href="https://cashlio.app/privacy">https://cashlio.app/privacy</a>.</p>

            <h2>Google API Services User Data Policy &amp; Limited Use</h2>
            <p>Cashlio's use and transfer to any other app of information received from Google APIs will adhere to the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>
            <ul>
                <li>Gmail access is strictly read-only (<code>gmail.readonly</code>) and used solely to detect receipts and bank transaction notifications and extract expense records.</li>
                <li>Cashlio does not sell Google user data, use it for advertising, or use Google Workspace/Gmail user data to develop, improve, or train generalized AI or ML models.</li>
                <li>Humans do not read your Gmail data except with your affirmative agreement for specific messages, for security purposes, to comply with applicable law, or as aggregated data for internal operations.</li>
                <li>Raw email bodies are not stored in our database; only extracted expense fields are stored in Supabase.</li>
            </ul>

            <h2>Revocation &amp; Deletion</h2>
            <p>Disconnect Gmail from your Cashlio account menu, revoke access at <a href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</a>, or email <a href="mailto:harrontan@gmail.com">harrontan@gmail.com</a> to request deletion within 30 days.</p>

            <h2>Contact</h2>
            <p><a href="mailto:harrontan@gmail.com">harrontan@gmail.com</a></p>
        </body>
        </html>
    `;

  res.send(privacyContent);
});

app.get("/terms", async (req, res) => {
  const termsContent = `
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <title>Terms of Service — Cashlio</title>
            <style>
                body { font-family: system-ui, -apple-system, sans-serif; margin: 0 auto; padding: 50px 24px; max-width: 800px; color: #333; line-height: 1.6; }
                h1, h2 { color: #0f766e; }
                p, li { color: #444; }
            </style>
        </head>
        <body>
            <h1>Terms of Service</h1>
            <p>Effective date: January 1, 2027.</p>
            <p>Using Cashlio means you agree to these terms and our <a href="https://cashlio.app/privacy">Privacy Policy</a>.</p>
            <p>For the full Terms of Service, visit <a href="https://cashlio.app/terms">https://cashlio.app/terms</a>.</p>

            <h2>Google Services</h2>
            <p>Cashlio integrates with Google APIs. Use of Google services is also governed by Google's applicable terms and the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>

            <h2>Contact</h2>
            <p><a href="mailto:harrontan@gmail.com">harrontan@gmail.com</a></p>
        </body>
        </html>
    `;

  res.send(termsContent);
});
