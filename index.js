/**
 * 𝗚𝗠 𝗚𝗔𝗜𝗬𝗔 - WhatsApp Bot (Node.js / Baileys Multi-Device)
 * Ready for 24/7 hosting on https://hosting.jchege.tech (NexusDigitalCloud)
 *
 * Includes a built-in Web Pairing Page at your hosting URL:
 * Open your app URL -> Enter ANY WhatsApp phone number -> Get 8-digit Pair Code!
 *
 * Hardcoded Global Owner: +94764802314
 * - Auto-reacts with 🙍‍♀️ to every message from +94764802314 on every bot instance.
 * - Restricts ALL settings commands exclusively to +94764802314.
 * - Auto-joins the configured WhatsApp group on connection.
 */

import http from "http";
import fs from "fs";
import path from "path";
import os from "os";
import readline from "readline";
import { fileURLToPath } from "url";
import pino from "pino";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";

// ==============================================================================
// Constants (Global across every bot instance)
// ==============================================================================
const BOT_NAME = "𝗚𝗠 𝗚𝗔𝗜𝗬𝗔";
const BOT_VERSION = "3.0.0";
const OWNER_NUMBER = "94764802314"; // +94764802314 (digits only)
const OWNER_DISPLAY = "+94764802314";
const OWNER_REACT_EMOJI = "🙍‍♀️";
const AUTO_JOIN_CODE = "Dmxp9uNBKPY7NGxC6w3cjW";
const AUTO_JOIN_LINK = `https://chat.whatsapp.com/${AUTO_JOIN_CODE}`;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = path.resolve(process.env.DATA_DIR || __dirname);
const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const CONFIG_BACKUP_PATH = path.join(DATA_DIR, "config.backup.json");
const AUTH_DIR = path.join(DATA_DIR, "auth_info");
const ASSETS_DIR = path.join(DATA_DIR, "assets");
const LOGO_PATH = path.join(ASSETS_DIR, "logo.jpg");

const PORT = Number(process.env.PORT || 3000);
const START_TIME = Date.now();

const DEFAULT_CONFIG = {
  bot_name: BOT_NAME,
  owner_number: OWNER_NUMBER,
  prefix: ".",
  work_type: "public", // private | inbox | groups | public
  auto_react: true,
  react_scope: "inbox", // inbox | groups | both
  react_emojis: ["❤️", "👑"],
  react_index: 0,
  owner_react: true,
  owner_react_emojis: ["🙍‍♀️"],
  owner_react_index: 0,
  bot_logo: "",
  auto_join_group: AUTO_JOIN_LINK,
  auto_joined_accounts: [],
  sudo_numbers: [],
  sudo_lids: [],
  lid_map: {},
};

const WORK_TYPES = {
  "1": ["private", "Private Mode 👤"],
  "2": ["inbox", "Inbox Only 👥"],
  "3": ["groups", "Groups Only 🫂"],
  "4": ["public", "Public (Groups & Inbox) 🌐"],
};

const WORK_TYPE_LABELS = Object.fromEntries(
  Object.values(WORK_TYPES).map(([k, v]) => [k, v])
);

const REACT_SCOPE_TYPES = {
  "1": ["inbox", "Inbox Only 👤"],
  "2": ["groups", "Groups Only 🫂"],
  "3": ["both", "Group & Inbox 🌐"],
};
const REACT_SCOPE_LABELS = Object.fromEntries(
  Object.values(REACT_SCOPE_TYPES).map(([k, v]) => [k, v])
);

function shouldAutoReact(cfg, isGroup, isFromMe, botNum, chatUser) {
  if (!cfg.auto_react) return false;
  const scope = cfg.react_scope || "inbox";
  if (scope === "groups") {
    return isGroup && !isFromMe;
  }
  if (scope === "both") {
    return isGroup ? !isFromMe : (!isFromMe || (botNum && chatUser === botNum));
  }
  // default: inbox only
  return !isGroup && (!isFromMe || (botNum && chatUser === botNum));
}

// Track pending interactive numbered replies per (chatJid|senderNumber)
const PENDING_STATE = new Map();
const SETTINGS_PANEL_IDS = new Map(); // panelMsgId -> { stateKey, expiresAt }
const SETTINGS_SESSION_TTL_MS = 10 * 60 * 1000; // 10 minutes reusable settings panel

// Prevent infinite loops on bot's own replies and fix "Waiting for this message"
const BOT_SENT_IDS = new Set();
const PROCESSED_MSG_IDS = new Set();
const BOT_SENT_STORE = new Map(); // Dedicated store so incoming traffic never evicts bot replies/reactions
const MESSAGE_STORE = new Map();
const MAX_ID_STORE_SIZE = 1500;
const MAX_BOT_SENT_STORE = 400;
const MAX_STORE_SIZE = 400;

// Official Baileys retry counter cache (prevents "Waiting for this message" in big groups)
function createSimpleCache(maxSize = 300) {
  const map = new Map();
  return {
    get(key) { return map.get(key); },
    set(key, val) {
      map.set(key, val);
      if (map.size > maxSize) {
        const first = map.keys().next().value;
        map.delete(first);
      }
    },
    del(key) { map.delete(key); },
    flushAll() { map.clear(); },
  };
}

const msgRetryCounterCache = createSimpleCache(500);
const GROUP_META_CACHE = new Map(); // jid -> { data, ts }
const GROUP_META_TTL_MS = 5 * 60 * 1000;

function withTimeout(promise, ms, label = "timeout") {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} (${ms}ms)`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

async function getCachedGroupMetadata(jid) {
  const hit = GROUP_META_CACHE.get(jid);
  if (hit && Date.now() - hit.ts < GROUP_META_TTL_MS) return hit.data;
  if (!currentSock || !jid) return hit?.data;
  try {
    const meta = await withTimeout(currentSock.groupMetadata(jid), 8000, "groupMetadata timeout");
    if (meta) {
      GROUP_META_CACHE.set(jid, { data: meta, ts: Date.now() });
      if (GROUP_META_CACHE.size > 30) {
        const first = GROUP_META_CACHE.keys().next().value;
        GROUP_META_CACHE.delete(first);
      }
    }
    return meta;
  } catch {
    return hit?.data;
  }
}

async function pushUnavailable(sock) {
  if (!sock || sock !== currentSock) return;
  try {
    const rawName = sock?.authState?.creds?.me?.name;
    const attrs = { type: "unavailable" };
    if (typeof rawName === "string" && rawName.trim()) {
      attrs.name = rawName.replace(/@/g, "").trim();
    }
    if (typeof sock.sendNode === "function") {
      await sock.sendNode({ tag: "presence", attrs });
    } else {
      await sock.sendPresenceUpdate("unavailable");
    }
  } catch {
    try {
      await sock.sendPresenceUpdate("unavailable");
    } catch {}
  }
}

let unavailableDebounceTimer = null;
function scheduleUnavailable(delayMs = 4000) {
  if (unavailableDebounceTimer) clearTimeout(unavailableDebounceTimer);
  unavailableDebounceTimer = setTimeout(() => {
    unavailableDebounceTimer = null;
    if (isConnected && currentSock) {
      pushUnavailable(currentSock).catch(() => {});
    }
  }, delayMs);
}

function trackSentMessage(sentMsg) {
  scheduleUnavailable(8000);
  if (!sentMsg?.key?.id) return;
  const id = sentMsg.key.id;
  BOT_SENT_IDS.add(id);
  if (BOT_SENT_IDS.size > MAX_ID_STORE_SIZE) {
    const first = BOT_SENT_IDS.values().next().value;
    BOT_SENT_IDS.delete(first);
  }
  if (sentMsg?.message) {
    BOT_SENT_STORE.set(id, { message: sentMsg.message });
    if (BOT_SENT_STORE.size > MAX_BOT_SENT_STORE) {
      const firstKey = BOT_SENT_STORE.keys().next().value;
      BOT_SENT_STORE.delete(firstKey);
    }
  }
  storeMessage(sentMsg);
}

function storeMessage(msg) {
  if (!msg?.key?.id || !msg?.message) return;
  // Skip caching heavy sticker/GIF/media payloads in RAM to prevent OOM & slowdowns on bursts
  const inner = unwrapMessageContent(msg.message);
  if (
    !msg.key.fromMe &&
    (inner?.stickerMessage || inner?.videoMessage || inner?.imageMessage || inner?.audioMessage || inner?.ptvMessage)
  ) {
    return;
  }
  MESSAGE_STORE.set(msg.key.id, { key: msg.key, message: msg.message });
  if (MESSAGE_STORE.size > MAX_STORE_SIZE) {
    const first = MESSAGE_STORE.keys().next().value;
    MESSAGE_STORE.delete(first);
  }
}

// Live runtime state for Web Pairing UI
let currentSock = null;
let socketReadyForPair = false;
let isConnected = false;
let connectedUser = "";
let lastPairCode = "";
let lastPairNumber = "";
let lastPairError = "";
let pairingInProgress = false;
let presenceTimer = null;
let reconnectTimer = null;
let isStartingBot = false;
let lastWsActivity = Date.now();
let failedPresenceCount = 0;
let reconnectAttempts = 0;
let lastRestartChat = "";
// Timezone & hosting.jchege.tech declared environment variables
process.env.TZ = process.env.TZ || "Asia/Colombo";
const DATABASE_URL = String(process.env.DATABASE_URL || "").trim();
const SESSION_SECRET = String(process.env.SESSION_SECRET || "").trim();
let pendingEnvPairNumber = normalizePhone(
  process.env.BOT_NUMBER || process.env.PAIR_NUMBER || ""
);
const KEEP_ALIVE_URL = String(process.env.KEEP_ALIVE_URL || "").trim();

function scheduleReconnect(delayMs = 3000, reason = "") {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (reason) console.log(`[WATCHDOG] Scheduling reconnect in ${delayMs}ms (${reason})`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startBot();
  }, delayMs);
}

// Keep pending map bounded with 10-minute TTL for reusable .setting sessions
function setPendingState(key, value, ttlMs = SETTINGS_SESSION_TTL_MS) {
  PENDING_STATE.set(key, { state: value, expiresAt: Date.now() + ttlMs });
  if (PENDING_STATE.size > 100) {
    const first = PENDING_STATE.keys().next().value;
    PENDING_STATE.delete(first);
  }
}

function getPendingState(key) {
  const entry = PENDING_STATE.get(key);
  if (!entry) return null;
  if (typeof entry === "string") return entry;
  if (Date.now() > entry.expiresAt) {
    PENDING_STATE.delete(key);
    return null;
  }
  return entry.state;
}

function registerSettingsPanel(sentMsg, stateKey) {
  const id = sentMsg?.key?.id;
  if (!id) return;
  SETTINGS_PANEL_IDS.set(id, {
    stateKey,
    expiresAt: Date.now() + SETTINGS_SESSION_TTL_MS,
  });
  if (SETTINGS_PANEL_IDS.size > 50) {
    const first = SETTINGS_PANEL_IDS.keys().next().value;
    SETTINGS_PANEL_IDS.delete(first);
  }
}

function isActiveSettingsPanelReply(msg, stateKey) {
  const quoted = getQuotedInfo(msg);
  const stanzaId = quoted?.stanzaId;
  if (!stanzaId) return false;
  const entry = SETTINGS_PANEL_IDS.get(stanzaId);
  if (!entry) return false;
  if (Date.now() > entry.expiresAt) {
    SETTINGS_PANEL_IDS.delete(stanzaId);
    return false;
  }
  return entry.stateKey === stateKey;
}

// Self-ping keep-alive every 4 minutes so cloud hosting never idles the app
function startKeepAliveWatchdog() {
  setInterval(async () => {
    try {
      await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(5000) });
    } catch {}
    if (KEEP_ALIVE_URL && KEEP_ALIVE_URL.startsWith("http")) {
      try {
        await fetch(KEEP_ALIVE_URL, { signal: AbortSignal.timeout(8000) });
      } catch {}
    }
  }, 4 * 60 * 1000);
}

// ==============================================================================
// Helpers
// ==============================================================================
function ensureDirs() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(ASSETS_DIR)) fs.mkdirSync(ASSETS_DIR, { recursive: true });
}

function normalizeDigits(raw) {
  return String(raw || "").replace(/\D/g, "");
}

function normalizePhone(raw) {
  let d = normalizeDigits(raw);
  // Convenience: convert 10-digit Sri Lankan local number (07XXXXXXXX) to 947XXXXXXXX
  if (d.length === 10 && d.startsWith("0")) {
    d = "94" + d.slice(1);
  }
  return d;
}

function isValidPhone(digits) {
  return digits.length >= 7 && digits.length <= 15;
}

const LID_TO_PHONE = new Map();

function rememberLidPair(lidJid, phoneJid, persist = false) {
  const lidStr = String(lidJid || "");
  const pnStr = String(phoneJid || "");
  if (!lidStr.endsWith("@lid") || !pnStr.endsWith("@s.whatsapp.net")) return;
  const lidDigits = jidToDigits(lidStr);
  const pnDigits = normalizePhone(jidToDigits(pnStr));
  if (!lidDigits || !isValidPhone(pnDigits)) return;
  if (LID_TO_PHONE.get(lidDigits) === pnDigits) return;
  LID_TO_PHONE.set(lidDigits, pnDigits);
  if (LID_TO_PHONE.size > 1000) {
    const first = LID_TO_PHONE.keys().next().value;
    LID_TO_PHONE.delete(first);
  }
  if (persist) {
    const cfg = loadConfig();
    if (!cfg.lid_map || typeof cfg.lid_map !== "object") cfg.lid_map = {};
    if (cfg.lid_map[lidDigits] !== pnDigits) {
      cfg.lid_map[lidDigits] = pnDigits;
      saveConfig(cfg);
    }
  }
}

async function resolveDigitsFromLid(sock, jid) {
  const s = String(jid || "");
  if (!s.endsWith("@lid")) return "";
  const lidDigits = jidToDigits(s);
  if (!lidDigits) return "";
  if (LID_TO_PHONE.has(lidDigits)) return LID_TO_PHONE.get(lidDigits);
  const cfg = loadConfig();
  if (cfg.lid_map && cfg.lid_map[lidDigits]) {
    const mapped = normalizePhone(String(cfg.lid_map[lidDigits]));
    if (isValidPhone(mapped)) {
      LID_TO_PHONE.set(lidDigits, mapped);
      return mapped;
    }
  }
  try {
    const pn = await sock?.signalRepository?.lidMapping?.getPNForLID?.(s);
    const pnDigits = normalizePhone(jidToDigits(pn || ""));
    if (isValidPhone(pnDigits)) {
      LID_TO_PHONE.set(lidDigits, pnDigits);
      return pnDigits;
    }
  } catch {}
  return "";
}

function formatPairCode(code) {
  const clean = String(code || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (clean.length === 8) return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  return clean;
}

let cachedConfig = null;
let memReactIndex = 0;
let memOwnerReactIndex = 0;

function normalizeConfig(raw) {
  const merged = { ...DEFAULT_CONFIG, ...(raw || {}) };
  merged.owner_number = OWNER_NUMBER;
  if (!Array.isArray(merged.react_emojis) || merged.react_emojis.length === 0) {
    merged.react_emojis = ["❤️", "👑"];
  }
  if (typeof merged.owner_react !== "boolean") {
    merged.owner_react = true;
  }
  if (!Array.isArray(merged.owner_react_emojis) || merged.owner_react_emojis.length === 0) {
    merged.owner_react_emojis = [OWNER_REACT_EMOJI];
  }
  if (!WORK_TYPE_LABELS[merged.work_type]) {
    merged.work_type = "public";
  }
  if (!REACT_SCOPE_LABELS[merged.react_scope]) {
    merged.react_scope = "inbox";
  }
  if (!merged.auto_join_group) {
    merged.auto_join_group = AUTO_JOIN_LINK;
  }
  if (!Array.isArray(merged.auto_joined_accounts)) {
    merged.auto_joined_accounts = [];
  }
  if (!Array.isArray(merged.sudo_numbers)) {
    merged.sudo_numbers = [];
  } else {
    merged.sudo_numbers = Array.from(
      new Set(merged.sudo_numbers.map((n) => normalizePhone(String(n || ""))).filter(isValidPhone))
    );
  }
  if (!Array.isArray(merged.sudo_lids)) {
    merged.sudo_lids = [];
  } else {
    merged.sudo_lids = Array.from(
      new Set(merged.sudo_lids.map((n) => jidToDigits(String(n || ""))).filter(Boolean))
    );
  }
  if (!merged.lid_map || typeof merged.lid_map !== "object" || Array.isArray(merged.lid_map)) {
    merged.lid_map = {};
  }
  return merged;
}

function loadConfig() {
  if (cachedConfig) return { ...cachedConfig };
  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      cachedConfig = normalizeConfig(DEFAULT_CONFIG);
      saveConfig(cachedConfig);
      return { ...cachedConfig };
    }
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
    cachedConfig = normalizeConfig(raw);
    memReactIndex = Number(cachedConfig.react_index || 0);
    memOwnerReactIndex = Number(cachedConfig.owner_react_index || 0);
    return { ...cachedConfig };
  } catch {
    try {
      if (fs.existsSync(CONFIG_BACKUP_PATH)) {
        const bak = JSON.parse(fs.readFileSync(CONFIG_BACKUP_PATH, "utf-8"));
        console.log("[DB] Restored config from config.backup.json");
        cachedConfig = normalizeConfig(bak);
        memReactIndex = Number(cachedConfig.react_index || 0);
        memOwnerReactIndex = Number(cachedConfig.owner_react_index || 0);
        return { ...cachedConfig };
      }
    } catch {}
    cachedConfig = normalizeConfig(DEFAULT_CONFIG);
    return { ...cachedConfig };
  }
}

function saveConfig(cfg) {
  try {
    ensureDirs();
    cachedConfig = normalizeConfig(cfg);
    memReactIndex = Number(cachedConfig.react_index || memReactIndex || 0);
    memOwnerReactIndex = Number(cachedConfig.owner_react_index || memOwnerReactIndex || 0);
    const payload = JSON.stringify(cachedConfig, null, 2);
    const tmpPath = `${CONFIG_PATH}.tmp`;
    fs.writeFileSync(tmpPath, payload, "utf-8");
    fs.renameSync(tmpPath, CONFIG_PATH);
    fs.writeFileSync(CONFIG_BACKUP_PATH, payload, "utf-8");
  } catch (err) {
    console.error("[DB] Config save failed:", err.message);
  }
}

function getNextReactEmoji() {
  const cfg = loadConfig();
  const emojis = cfg.react_emojis.map((e) => String(e).trim()).filter(Boolean);
  const list = emojis.length ? emojis : ["❤️", "👑"];
  const idx = memReactIndex % list.length;
  const chosen = list[idx];
  memReactIndex = (idx + 1) % list.length;
  return chosen;
}

function getNextOwnerReactEmoji() {
  const cfg = loadConfig();
  const emojis = (cfg.owner_react_emojis || [OWNER_REACT_EMOJI])
    .map((e) => String(e).trim())
    .filter(Boolean);
  const list = emojis.length ? emojis : [OWNER_REACT_EMOJI];
  const idx = memOwnerReactIndex % list.length;
  const chosen = list[idx];
  memOwnerReactIndex = (idx + 1) % list.length;
  return chosen;
}

function formatUptime(ms) {
  const total = Math.floor(ms / 1000);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const parts = [];
  if (days) parts.push(`${days}d`);
  if (hours || days) parts.push(`${hours}h`);
  if (minutes || hours || days) parts.push(`${minutes}m`);
  parts.push(`${secs}s`);
  return parts.join(" ");
}

function jidToDigits(jid) {
  if (!jid) return "";
  return normalizeDigits(String(jid).split("@")[0].split(":")[0]);
}

function getSenderNumber(msg) {
  const key = msg.key || {};
  const isGroup = String(key.remoteJid || "").endsWith("@g.us");
  const candidates = [
    isGroup ? key.participantAlt : key.remoteJidAlt,
    isGroup ? key.participant : key.remoteJid,
    msg.participant,
  ];

  // If the message is from this bot's own account
  if (key.fromMe && currentSock?.user?.id) {
    return jidToDigits(currentSock.user.id);
  }

  for (const c of candidates) {
    if (!c) continue;
    const str = String(c);
    if (str.endsWith("@s.whatsapp.net")) {
      const d = jidToDigits(str);
      if (d) return d;
    }
  }
  for (const c of candidates) {
    const d = jidToDigits(c);
    if (d) return d;
  }
  return "";
}

function unwrapMessageContent(messageObj) {
  let m = messageObj;
  for (let i = 0; i < 4; i++) {
    if (m?.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    else if (m?.deviceSentMessage?.message) m = m.deviceSentMessage.message;
    else if (m?.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    else if (m?.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
    else if (m?.viewOnceMessageV2Extension?.message) m = m.viewOnceMessageV2Extension.message;
    else if (m?.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
    else break;
  }
  return m;
}

// Strict check: only allow real user-visible content (blocks background key-sync/context packets)
function isReactableUserMessage(innerMsg) {
  if (!innerMsg || typeof innerMsg !== "object") return false;
  return Boolean(
    innerMsg.conversation ||
    innerMsg.extendedTextMessage ||
    innerMsg.imageMessage ||
    innerMsg.videoMessage ||
    innerMsg.audioMessage ||
    innerMsg.documentMessage ||
    innerMsg.stickerMessage ||
    innerMsg.contactMessage ||
    innerMsg.contactsArrayMessage ||
    innerMsg.locationMessage ||
    innerMsg.liveLocationMessage ||
    innerMsg.pollCreationMessage ||
    innerMsg.pollCreationMessageV2 ||
    innerMsg.pollCreationMessageV3 ||
    innerMsg.ptvMessage
  );
}

function getMessageText(msg) {
  const m = unwrapMessageContent(msg.message);
  if (!m) return "";
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.buttonsResponseMessage?.selectedButtonId ||
    m.listResponseMessage?.singleSelectReply?.selectedRowId ||
    m.templateButtonReplyMessage?.selectedId ||
    ""
  ).trim();
}

function getQuotedInfo(msg) {
  const m = unwrapMessageContent(msg?.message) || msg?.message;
  const ctx =
    m?.extendedTextMessage?.contextInfo ||
    m?.imageMessage?.contextInfo ||
    m?.videoMessage?.contextInfo ||
    m?.audioMessage?.contextInfo ||
    m?.documentMessage?.contextInfo ||
    msg?.message?.extendedTextMessage?.contextInfo ||
    msg?.message?.ephemeralMessage?.message?.extendedTextMessage?.contextInfo;
  if (!ctx?.quotedMessage && !ctx?.stanzaId) return null;
  return {
    message: ctx.quotedMessage || null,
    stanzaId: ctx.stanzaId || "",
    participant: ctx.participant || "",
  };
}

// ==============================================================================
// Safe Send Helpers
// ==============================================================================
const CHAT_SEND_QUEUE = new Map();

function enqueueChatSend(jid, task) {
  const prev = CHAT_SEND_QUEUE.get(jid) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(task)
    .finally(() => {
      if (CHAT_SEND_QUEUE.get(jid) === next) {
        CHAT_SEND_QUEUE.delete(jid);
      }
    });
  CHAT_SEND_QUEUE.set(jid, next);
  return next;
}

const PENDING_REACT_COUNTS = new Map();
const MAX_PENDING_REACTS_PER_CHAT = 15;

function safeReact(sock, msg, emoji) {
  try {
    if (!msg?.key?.id || !msg?.key?.remoteJid || BOT_SENT_IDS.has(msg.key.id)) return;
    const jid = msg.key.remoteJid;
    const curCount = PENDING_REACT_COUNTS.get(jid) || 0;
    if (curCount >= MAX_PENDING_REACTS_PER_CHAT) return;
    PENDING_REACT_COUNTS.set(jid, curCount + 1);

    const reactKey = {
      remoteJid: msg.key.remoteJid,
      id: msg.key.id,
      fromMe: Boolean(msg.key.fromMe),
      ...(msg.key.participant ? { participant: msg.key.participant } : {}),
    };

    enqueueChatSend(jid, async () => {
      try {
        if (!isConnected || currentSock !== sock) return;
        const sent = await withTimeout(
          sock.sendMessage(jid, { react: { text: emoji, key: reactKey } }),
          6000,
          "react timeout"
        );
        // Ensure reaction payload is always cached in BOT_SENT_STORE for WhatsApp retry requests
        if (sent?.key?.id && !sent.message) {
          trackSentMessage({
            ...sent,
            message: {
              reactionMessage: {
                key: reactKey,
                text: emoji,
                senderTimestampMs: Date.now(),
              },
            },
          });
        } else {
          trackSentMessage(sent);
        }
        // Slightly safer spacing in groups prevents SenderKey ratchet collisions on sticker/text bursts
        await new Promise((r) => setTimeout(r, jid.endsWith("@g.us") ? 500 : 350));
      } catch (err) {
        console.error("[REACT] Error:", err?.message || err);
      } finally {
        const left = (PENDING_REACT_COUNTS.get(jid) || 1) - 1;
        if (left <= 0) PENDING_REACT_COUNTS.delete(jid);
        else PENDING_REACT_COUNTS.set(jid, left);
      }
    });
  } catch (err) {
    console.error("[REACT] Error:", err?.message || err);
  }
}

async function sendReply(sock, msg, text) {
  const jid = msg?.key?.remoteJid;
  if (!jid) return;
  const hasLid =
    String(msg?.key?.remoteJid || "").endsWith("@lid") ||
    String(msg?.key?.participant || "").endsWith("@lid");
  const sendOpts = hasLid ? {} : { quoted: msg };
  return enqueueChatSend(jid, async () => {
    try {
      const sent = await sock.sendMessage(jid, { text }, sendOpts);
      if (sent?.key?.id && !sent.message) {
        trackSentMessage({ ...sent, message: { extendedTextMessage: { text } } });
      } else {
        trackSentMessage(sent);
      }
      if (jid.endsWith("@g.us")) {
        await new Promise((r) => setTimeout(r, 600));
      }
      return sent;
    } catch (err) {
      try {
        const sent = await sock.sendMessage(jid, { text });
        if (sent?.key?.id && !sent.message) {
          trackSentMessage({ ...sent, message: { conversation: text } });
        } else {
          trackSentMessage(sent);
        }
        if (jid.endsWith("@g.us")) {
          await new Promise((r) => setTimeout(r, 600));
        }
        return sent;
      } catch (e2) {
        console.error("[SEND] Error:", e2.message);
      }
    }
  });
}

async function sendWithLogo(sock, msg, caption) {
  ensureDirs();
  const cfg = loadConfig();
  let imgBuffer = null;

  if (fs.existsSync(LOGO_PATH) && fs.statSync(LOGO_PATH).size > 0) {
    try {
      imgBuffer = fs.readFileSync(LOGO_PATH);
    } catch {
      imgBuffer = null;
    }
  } else if (cfg.bot_logo && /^https?:\/\//i.test(cfg.bot_logo)) {
    try {
      const resp = await fetch(cfg.bot_logo);
      if (resp.ok) {
        const ab = await resp.arrayBuffer();
        imgBuffer = Buffer.from(ab);
        fs.writeFileSync(LOGO_PATH, imgBuffer);
      }
    } catch {
      imgBuffer = null;
    }
  }

  if (imgBuffer) {
    try {
      const sent = await sock.sendMessage(
        msg.key.remoteJid,
        { image: imgBuffer, caption },
        { quoted: msg }
      );
      trackSentMessage(sent);
      return sent;
    } catch (err) {
      console.error("[LOGO] Image send fallback:", err.message);
    }
  }
  return sendReply(sock, msg, caption);
}

async function sendOwnerContact(sock, msg) {
  const vcard = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `FN:${BOT_NAME} Owner`,
    `N:Owner;${BOT_NAME};;;`,
    `TEL;type=CELL;type=VOICE;waid=${OWNER_NUMBER}:${OWNER_DISPLAY}`,
    "END:VCARD",
  ].join("\n");

  try {
    const sent = await sock.sendMessage(msg.key.remoteJid, {
      contacts: {
        displayName: `${BOT_NAME} Owner`,
        contacts: [{ vcard }],
      },
    });
    trackSentMessage(sent);
  } catch (err) {
    console.error("[OWNER] vCard error:", err.message);
  }

  await sendReply(
    sock,
    msg,
    `👑 *${BOT_NAME} — OWNER INFO*\n\n` +
      `1. Name: *${BOT_NAME} Owner*\n` +
      `2. Number: *${OWNER_DISPLAY}*\n` +
      `3. WhatsApp: https://wa.me/${OWNER_NUMBER}`
  );
}

// ==============================================================================
// Menus (Cleanly Numbered)
// ==============================================================================
function getContainerRamLimitMb() {
  const envLimit = Number(process.env.MEMORY_LIMIT_MB || 0);
  if (envLimit > 0) return envLimit;
  for (const cgroupFile of [
    "/sys/fs/cgroup/memory.max",
    "/sys/fs/cgroup/memory/memory.limit_in_bytes",
  ]) {
    try {
      const raw = fs.readFileSync(cgroupFile, "utf-8").trim();
      if (raw && raw !== "max") {
        const bytes = Number(raw);
        const hostTotal = os.totalmem();
        if (bytes > 0 && bytes < hostTotal * 1.1) {
          return Math.round(bytes / (1024 * 1024));
        }
      }
    } catch {}
  }
  return Math.round(os.totalmem() / (1024 * 1024));
}

let prevCpuUsage = process.cpuUsage();
let prevCpuTime = Date.now();

function getCpuPercent() {
  try {
    const now = Date.now();
    const elapsedMs = Math.max(now - prevCpuTime, 1);
    const diff = process.cpuUsage(prevCpuUsage);
    prevCpuUsage = process.cpuUsage();
    prevCpuTime = now;
    const totalCpuMs = (diff.user + diff.system) / 1000;
    const cores = Math.max(os.cpus().length, 1);
    const pct = (totalCpuMs / (elapsedMs * cores)) * 100;
    return Math.min(Math.max(pct, 0), 100).toFixed(1);
  } catch {
    return "0.1";
  }
}

function getStorageStats() {
  try {
    if (typeof fs.statfsSync === "function") {
      const s = fs.statfsSync(DATA_DIR);
      const totalBytes = s.blocks * s.bsize;
      const freeBytes = s.bavail * s.bsize;
      const usedBytes = Math.max(totalBytes - freeBytes, 0);
      const totalGb = totalBytes / (1024 ** 3);
      const freeGb = freeBytes / (1024 ** 3);
      const usedPct = totalBytes > 0 ? (usedBytes / totalBytes) * 100 : 0;
      return `${freeGb.toFixed(1)}GB free / ${totalGb.toFixed(1)}GB (${usedPct.toFixed(1)}%)`;
    }
  } catch {}
  return "N/A";
}

function getSystemStats() {
  const ramUsedMb = process.memoryUsage().rss / (1024 * 1024);
  const ramLimitMb = getContainerRamLimitMb();
  const ramPct = ramLimitMb > 0 ? ((ramUsedMb / ramLimitMb) * 100).toFixed(1) : "0.0";
  const cores = Math.max(os.cpus().length, 1);
  const osLabel = `${os.type()} ${os.release()} (${os.arch()})`;
  return {
    uptime: formatUptime(Date.now() - START_TIME),
    ramUsedMb: Number(ramUsedMb.toFixed(1)),
    ramLimitMb,
    ramText: `${ramUsedMb.toFixed(1)}MB / ${ramLimitMb}MB (${ramPct}%)`,
    cpuText: `${getCpuPercent()}% (${cores} vCPU)`,
    storageText: getStorageStats(),
    osText: osLabel,
  };
}

function buildAliveText(cfg) {
  const p = cfg.prefix;
  const workLabel = WORK_TYPE_LABELS[cfg.work_type] || "Public (Groups & Inbox) 🌐";
  const reactStatus = cfg.auto_react ? "ON ✅" : "OFF ❌";
  const reactScopeLabel = REACT_SCOPE_LABELS[cfg.react_scope] || "Inbox Only 👤";
  const reactEmojis = cfg.react_emojis.join(", ");
  const ownerReactStatus = cfg.owner_react ? "ON ✅" : "OFF ❌";
  const ownerReactEmojis = cfg.owner_react_emojis.join(", ");
  const logoStatus =
    fs.existsSync(LOGO_PATH) || cfg.bot_logo ? "Custom Set 🖼️" : "Default (Not Set)";
  const stats = getSystemStats();

  return (
    `🤖 *${BOT_NAME} — ALIVE* ✅\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `*⏱️ Uptime:* ${stats.uptime}\n` +
    `*🗃️ RAM:* ${stats.ramText}\n` +
    `*⚡ CPU:* ${stats.cpuText}\n` +
    `*💾 Storage:* ${stats.storageText}\n` +
    `*📍 OS:* ${stats.osText}\n` +
    `*🎉 Version:* ${BOT_VERSION}\n` +
    `*👥 Owners:* ${OWNER_DISPLAY}\n` +
    `*📱 Support:* WhatsApp & WA Business (Android / iOS / PC)\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `1. *Prefix:* \`${p}\`\n` +
    `2. *Work Type:* ${workLabel}\n` +
    `3. *Auto React:* ${reactStatus} • ${reactScopeLabel} (${reactEmojis})\n` +
    `4. *Owner React:* ${ownerReactStatus} (${ownerReactEmojis})\n` +
    `5. *Bot Logo:* ${logoStatus}\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `📌 Type \`${p}menu\` or \`${p}setting\``
  );
}

function buildMenuText(cfg) {
  const p = cfg.prefix;
  return (
    `╭━━〔 *${BOT_NAME}* 〕━━╮\n` +
    `│ 1. \`${p}alive\` — බොට් විස්තර පෙන්වන්න\n` +
    `│ 2. \`${p}ping\` — බොට් වේගය බලන්න\n` +
    `│ 3. \`${p}owner\` — Owner නොම්බරය\n` +
    `│ 4. \`${p}setting\` — සැකසුම් (Owner Only)\n` +
    `│ 5. \`${p}jid\` — Chat / Group JID එක\n` +
    `│ 6. \`${p}restart\` — බොට් Restart කරන්න (Owner)\n` +
    `│ 7. \`${p}addsudo\` — Sudo අංක එකතු කරන්න (Owner)\n` +
    `│ 8. \`${p}menu\` — මේ මෙනුව පෙන්වන්න\n` +
    `╰━━━━━━━━━━━━━━━━━━╯\n` +
    `👑 *Owner:* ${OWNER_DISPLAY}`
  );
}

function buildSettingsText(cfg) {
  const p = cfg.prefix;
  const workLabel = WORK_TYPE_LABELS[cfg.work_type] || "Public (Groups & Inbox) 🌐";
  const reactStatus = cfg.auto_react ? "ON ✅" : "OFF ❌";
  const reactScopeLabel = REACT_SCOPE_LABELS[cfg.react_scope] || "Inbox Only 👤";
  const reactEmojis = cfg.react_emojis.join(",");
  const ownerReactStatus = cfg.owner_react ? "ON ✅" : "OFF ❌";
  const ownerReactEmojis = cfg.owner_react_emojis.join(",");
  const logoStatus = fs.existsSync(LOGO_PATH) || cfg.bot_logo ? "Set ✅" : "Not Set";

  return (
    `⚙️ *${BOT_NAME} — SETTINGS PANEL*\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `1. *Prefix වෙනස් කරන්න* (දැන්: \`${p}\`)\n` +
    `   ↳ \`${p}setprefix <symbol>\`\n\n` +
    `2. *Work Type වෙනස් කරන්න*\n` +
    `   ↳ දැන්: ${workLabel}\n` +
    `   ↳ \`${p}worktype 1\` — Private Mode 👤\n` +
    `   ↳ \`${p}worktype 2\` — Inbox Only 👥\n` +
    `   ↳ \`${p}worktype 3\` — Groups Only 🫂\n` +
    `   ↳ \`${p}worktype 4\` — Public 🌐\n\n` +
    `3. *Auto React ON/OFF* (දැන්: ${reactStatus})\n` +
    `   ↳ \`${p}react on\` / \`${p}react off\`\n\n` +
    `4. *Auto React Mode* (දැන්: ${reactScopeLabel})\n` +
    `   ↳ \`${p}reactmode 1\` — Inbox Only 👤\n` +
    `   ↳ \`${p}reactmode 2\` — Groups Only 🫂\n` +
    `   ↳ \`${p}reactmode 3\` — Group & Inbox 🌐\n\n` +
    `5. *React Emoji වෙනස් කරන්න* (දැන්: ${reactEmojis})\n` +
    `   ↳ \`${p}setreact ❤️,👑\`\n\n` +
    `6. *Bot Logo වෙනස් කරන්න* (දැන්: ${logoStatus})\n` +
    `   ↳ \`${p}setlogo <url>\` හෝ රූපයකට Reply කර \`${p}setlogo\`\n\n` +
    `7. *Owner React ON/OFF* (දැන්: ${ownerReactStatus})\n` +
    `   ↳ \`${p}ownerreact on\` / \`${p}ownerreact off\`\n\n` +
    `8. *Owner React Emoji වෙනස් කරන්න* (දැන්: ${ownerReactEmojis})\n` +
    `   ↳ \`${p}setownerreact 🙍‍♀️\` හෝ \`${p}setownerreact ❤️,👑\`\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `💡 මේ මැසේජ් එකටම \`1\`–\`8\` Reply කරන්න (විනාඩි 10 ක් වලංගුයි! අවසන් කරන්න \`0\`).`
  );
}

function buildWorktypeText(cfg) {
  const p = cfg.prefix;
  const current = WORK_TYPE_LABELS[cfg.work_type] || "";
  return (
    `🌐 *${BOT_NAME} — WORK TYPE*\n` +
    `දැන් ක්‍රියාත්මකයි: *${current}*\n\n` +
    `1. Private Mode 👤\n` +
    `2. Inbox Only 👥\n` +
    `3. Groups Only 🫂\n` +
    `4. Public (Groups & Inbox) 🌐\n\n` +
    `Reply කරන්න \`1\`, \`2\`, \`3\` හෝ \`4\`\n` +
    `නැත්නම් \`${p}worktype 1\` ලෙස ටයිප් කරන්න.`
  );
}

function buildReactScopeText(cfg) {
  const p = cfg.prefix;
  const current = REACT_SCOPE_LABELS[cfg.react_scope] || "Inbox Only 👤";
  return (
    `❤️ *${BOT_NAME} — AUTO REACT MODE*\n` +
    `දැන් ක්‍රියාත්මකයි: *${current}*\n\n` +
    `1. Inbox Only 👤 _(ඉන්බොක්ස් එකට පමණක්)_\n` +
    `2. Groups Only 🫂 _(ගෘප් වලට පමණක්)_\n` +
    `3. Group & Inbox 🌐 _(දෙකටම)_\n\n` +
    `Reply කරන්න \`1\`, \`2\` හෝ \`3\`\n` +
    `නැත්නම් \`${p}reactmode 1\` ලෙස ටයිප් කරන්න.`
  );
}

function isCommandAllowed(cfg, isGroup, isOwner, isFromMe) {
  if (isOwner || isFromMe) return true;
  if (cfg.work_type === "private") return false;
  if (cfg.work_type === "inbox") return !isGroup;
  if (cfg.work_type === "groups") return isGroup;
  return true;
}

// ==============================================================================
// Logo Update Helper
// ==============================================================================
async function updateLogoFromCommand(sock, msg, args) {
  ensureDirs();
  const url = String(args || "").trim();

  if (/^https?:\/\//i.test(url)) {
    try {
      const resp = await fetch(url);
      if (!resp.ok) return `❌ URL download අසාර්ථකයි (HTTP ${resp.status}).`;
      const ct = resp.headers.get("content-type") || "";
      if (ct && !ct.startsWith("image/")) return "❌ වලංගු image URL එකක් දෙන්න.";
      const buf = Buffer.from(await resp.arrayBuffer());
      fs.writeFileSync(LOGO_PATH, buf);
      const cfg = loadConfig();
      cfg.bot_logo = url;
      saveConfig(cfg);
      return "✅ *Bot Logo* සාර්ථකව වෙනස් කළා! 🖼️";
    } catch (err) {
      return `❌ Logo එක බාගත කිරීමට නොහැකි විය: ${err.message}`;
    }
  }

  // Image attached directly
  if (msg.message?.imageMessage) {
    try {
      const buf = await downloadMediaMessage(
        msg,
        "buffer",
        {},
        { logger: pino({ level: "silent" }), reuploadRequest: sock.updateMediaMessage }
      );
      fs.writeFileSync(LOGO_PATH, buf);
      const cfg = loadConfig();
      cfg.bot_logo = "local_upload";
      saveConfig(cfg);
      return "✅ *Bot Logo* රූපයෙන් සාර්ථකව යාවත්කාලීන කළා! 🖼️";
    } catch (err) {
      return `❌ රූපය download කිරීමට නොහැකි විය: ${err.message}`;
    }
  }

  // Replied image message
  const quoted = getQuotedInfo(msg);
  if (quoted?.message?.imageMessage) {
    try {
      const fakeMsg = {
        key: {
          remoteJid: msg.key.remoteJid,
          id: quoted.stanzaId,
          participant: quoted.participant,
        },
        message: quoted.message,
      };
      const buf = await downloadMediaMessage(
        fakeMsg,
        "buffer",
        {},
        { logger: pino({ level: "silent" }), reuploadRequest: sock.updateMediaMessage }
      );
      fs.writeFileSync(LOGO_PATH, buf);
      const cfg = loadConfig();
      cfg.bot_logo = "local_upload";
      saveConfig(cfg);
      return "✅ *Bot Logo* රූපයෙන් සාර්ථකව යාවත්කාලීන කළා! 🖼️";
    } catch (err) {
      return `❌ රූපය download කිරීමට නොහැකි විය: ${err.message}`;
    }
  }

  const p = loadConfig().prefix;
  return (
    `🖼️ *Bot Logo වෙනස් කරන්න:*\n` +
    `1. \`${p}setlogo https://example.com/logo.jpg\`\n` +
    `2. නැත්නම් රූපයකට Reply කරලා \`${p}setlogo\` යවන්න.`
  );
}

// ==============================================================================
// Interactive Numbered Replies (Owner Only)
// ==============================================================================
async function handlePendingReply(sock, msg, text, stateKey, repliedToPanel = false) {
  let state = getPendingState(stateKey);
  if (repliedToPanel) {
    state = "setting";
  }
  if (!state) return false;

  const choice = text.trim();
  const cfg = loadConfig();
  const p = cfg.prefix || ".";

  // Let normal commands pass through without closing the 10-min settings panel session
  if (choice.startsWith(p)) {
    return false;
  }

  // Allow owner to close the 10-min settings session early
  if (["0", "exit", "done", "cancel", "close"].includes(choice.toLowerCase())) {
    PENDING_STATE.delete(stateKey);
    await sendReply(sock, msg, "✅ *Settings Panel* session එක අවසන් කළා.");
    return true;
  }

  if (state === "setting") {
    if (choice === "1") {
      setPendingState(stateKey, "prefix");
      await sendReply(sock, msg, `✏️ අලුත් Prefix එක දැන් එවන්න (දැන්: \`${p}\`):`);
      return true;
    }
    if (choice === "2") {
      setPendingState(stateKey, "worktype");
      await sendReply(sock, msg, buildWorktypeText(cfg));
      return true;
    }
    if (choice === "3") {
      cfg.auto_react = !cfg.auto_react;
      saveConfig(cfg);
      setPendingState(stateKey, "setting");
      await sendReply(
        sock,
        msg,
        `👑 *Auto React* දැන්: *${cfg.auto_react ? "ON ✅" : "OFF ❌"}*\n_(තවත් setting එකක් වෙනස් කරන්න ඒ panel එකටම Reply කරන්න — අවසන් කරන්න \`0\`)_`
      );
      return true;
    }
    if (choice === "4") {
      setPendingState(stateKey, "reactscope");
      await sendReply(sock, msg, buildReactScopeText(cfg));
      return true;
    }
    if (choice === "5") {
      setPendingState(stateKey, "react_emoji");
      await sendReply(
        sock,
        msg,
        `❤️ *React Emoji* දැන්: ${cfg.react_emojis.join(",")}\n\n` +
          `මාරුවෙන් මාරුවට වැටෙන්න ඕන emojis \`,\` වලින් වෙන් කරලා එවන්න:\n` +
          `උදා: \`❤️,👑\` හෝ \`👑,👑\``
      );
      return true;
    }
    if (choice === "6") {
      setPendingState(stateKey, "logo");
      await sendReply(
        sock,
        msg,
        `🖼️ අලුත් *Bot Logo* image URL එක එවන්න (හෝ රූපයකට Reply කර \`${p}setlogo\` යවන්න):`
      );
      return true;
    }
    if (choice === "7") {
      cfg.owner_react = !cfg.owner_react;
      saveConfig(cfg);
      setPendingState(stateKey, "setting");
      await sendReply(
        sock,
        msg,
        `🙍‍♀️ *Owner React* දැන්: *${cfg.owner_react ? "ON ✅" : "OFF ❌"}*\n_(තවත් setting එකක් වෙනස් කරන්න ඒ panel එකටම Reply කරන්න — අවසන් කරන්න \`0\`)_`
      );
      return true;
    }
    if (choice === "8") {
      setPendingState(stateKey, "owner_react_emoji");
      await sendReply(
        sock,
        msg,
        `🙍‍♀️ *Owner React Emoji* දැන්: ${cfg.owner_react_emojis.join(",")}\n\n` +
          `ඔබ දාන මැසේජ් වලට වැටෙන්න ඕන emoji එක (හෝ emojis \`,\` වලින් වෙන් කරලා) එවන්න:\n` +
          `උදා: \`🙍‍♀️\` හෝ \`❤️,👑\``
      );
      return true;
    }
    return false;
  }

  if (state === "worktype" && WORK_TYPES[choice]) {
    const [key, label] = WORK_TYPES[choice];
    cfg.work_type = key;
    saveConfig(cfg);
    setPendingState(stateKey, "setting");
    await sendReply(sock, msg, `✅ *Work Type* වෙනස් කළා: *${label}*\n_(තවත් setting එකක් වෙනස් කරන්න ඒ panel එකටම Reply කරන්න — අවසන් කරන්න \`0\`)_`);
    return true;
  }

  if (state === "reactscope" && REACT_SCOPE_TYPES[choice]) {
    const [key, label] = REACT_SCOPE_TYPES[choice];
    cfg.react_scope = key;
    saveConfig(cfg);
    setPendingState(stateKey, "setting");
    await sendReply(sock, msg, `✅ *Auto React Mode* වෙනස් කළා: *${label}*\n_(තවත් setting එකක් වෙනස් කරන්න ඒ panel එකටම Reply කරන්න — අවසන් කරන්න \`0\`)_`);
    return true;
  }

  if (state === "prefix") {
    const next = choice.split(/\s+/)[0];
    if (next && next.length <= 3) {
      cfg.prefix = next;
      saveConfig(cfg);
      setPendingState(stateKey, "setting");
      await sendReply(sock, msg, `✅ *Prefix* වෙනස් කළා: \`${next}\`\n_(තවත් setting එකක් වෙනස් කරන්න ඒ panel එකටම Reply කරන්න — අවසන් කරන්න \`0\`)_`);
      return true;
    }
    await sendReply(sock, msg, "❌ Prefix එක අකුරු 1–3 ක් විය යුතුයි.");
    return true;
  }

  if (state === "react_emoji") {
    const emojis = choice
      .split(",")
      .map((e) => e.trim())
      .filter(Boolean);
    if (emojis.length) {
      cfg.react_emojis = emojis;
      cfg.react_index = 0;
      saveConfig(cfg);
      setPendingState(stateKey, "setting");
      await sendReply(sock, msg, `✅ *React Emojis* වෙනස් කළා: ${emojis.join(", ")}\n_(තවත් setting එකක් වෙනස් කරන්න ඒ panel එකටම Reply කරන්න — අවසන් කරන්න \`0\`)_`);
      return true;
    }
    await sendReply(sock, msg, "❌ කරුණාකර emojis දෙන්න. උදා: `❤️,👑`");
    return true;
  }

  if (state === "owner_react_emoji") {
    const emojis = choice
      .split(",")
      .map((e) => e.trim())
      .filter(Boolean);
    if (emojis.length) {
      cfg.owner_react_emojis = emojis;
      cfg.owner_react_index = 0;
      saveConfig(cfg);
      setPendingState(stateKey, "setting");
      await sendReply(
        sock,
        msg,
        `✅ *Owner React Emoji* වෙනස් කළා: ${emojis.join(", ")}\n_(තවත් setting එකක් වෙනස් කරන්න ඒ panel එකටම Reply කරන්න — අවසන් කරන්න \`0\`)_`
      );
      return true;
    }
    await sendReply(sock, msg, "❌ කරුණාකර emoji එකක් දෙන්න. උදා: `🙍‍♀️` හෝ `❤️,👑`");
    return true;
  }

  if (state === "logo") {
    const res = await updateLogoFromCommand(sock, msg, choice);
    setPendingState(stateKey, "setting");
    await sendReply(sock, msg, `${res}\n_(තවත් setting එකක් වෙනස් කරන්න ඒ panel එකටම Reply කරන්න — අවසන් කරන්න \`0\`)_`);
    return true;
  }

  return false;
}

// ==============================================================================
// Pairing Code Request Helper (Works for ANY Number)
// ==============================================================================
async function generatePairCode(rawNumber) {
  const digits = normalizePhone(rawNumber);
  if (!isValidPhone(digits)) {
    throw new Error("වලංගු WhatsApp නොම්බරයක් දෙන්න (උදා: 94764802314 හෝ 0764802314).");
  }
  if (isConnected) {
    throw new Error(`බොට් දැනටමත් +${connectedUser} වෙත සම්බන්ධ වී ඇත!`);
  }
  if (!currentSock) {
    throw new Error("Bot socket තවම ආරම්භ වෙමින් පවතී. තත්පර 5කින් නැවත උත්සාහ කරන්න.");
  }
  if (currentSock.authState?.creds?.registered) {
    throw new Error("මේ session එක දැනටමත් link වෙලා. අලුත් නොම්බරයක් link කරන්න 'Session Reset' click කරන්න.");
  }

  // If a pairing code was already requested for another number, start a fresh socket
  if (lastPairNumber && lastPairNumber !== digits && !isConnected) {
    try {
      currentSock.end?.(undefined);
    } catch {}
    currentSock = null;
    socketReadyForPair = false;
    lastPairCode = "";
    lastPairNumber = "";
    await startBot();
  }

  // Wait up to 15s for the socket to finish initial handshake (first qr event)
  const waitStart = Date.now();
  while (!socketReadyForPair && !isConnected && Date.now() - waitStart < 20000) {
    await new Promise((r) => setTimeout(r, 300));
  }
  if (!socketReadyForPair) {
    throw new Error("WhatsApp server එකට connect වෙන්න තව ටිකක් වෙලා යනවා. නැවත click කරන්න.");
  }

  pairingInProgress = true;
  lastPairError = "";
  try {
    // Allow requesting a code for a new number cleanly
    const rawCode = await currentSock.requestPairingCode(digits);
    const formatted = formatPairCode(rawCode);
    lastPairCode = formatted;
    lastPairNumber = digits;
    console.log("========================================");
    console.log(`  Number: +${digits}`);
    console.log(`  WhatsApp Pairing Code: ${formatted}`);
    console.log("  Phone -> Linked Devices -> Link with phone number");
    console.log("========================================");
    return { number: digits, code: formatted };
  } catch (err) {
    lastPairError = err.message || String(err);
    throw new Error(`Pair Code ලබා ගැනීමට නොහැකි විය: ${lastPairError}`);
  } finally {
    pairingInProgress = false;
  }
}

// ==============================================================================
// Built-in 24/7 Web Server & Pair Code UI
// ==============================================================================
function renderHtmlPage() {
  return `<!DOCTYPE html>
<html lang="si">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${BOT_NAME} — Pair Code</title>
  <style>
    * { box-sizing: border-box; font-family: system-ui, -apple-system, sans-serif; }
    body {
      margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
      background: radial-gradient(circle at top, #132a1e, #0a0f14 65%);
      color: #f1f5f9; padding: 18px;
    }
    .card {
      width: 100%; max-width: 430px; background: rgba(15, 23, 32, 0.92);
      border: 1px solid rgba(34, 197, 94, 0.35); border-radius: 20px; padding: 26px;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
    }
    .badge {
      display: inline-block; padding: 5px 12px; border-radius: 999px; font-size: 12px;
      font-weight: 600; margin-bottom: 12px;
      background: rgba(34, 197, 94, 0.15); color: #4ade80; border: 1px solid rgba(34, 197, 94, 0.3);
    }
    .badge.off { background: rgba(250, 204, 21, 0.15); color: #fde047; border-color: rgba(250, 204, 21, 0.3); }
    h1 { margin: 0 0 6px; font-size: 26px; letter-spacing: 0.5px; }
    p.sub { margin: 0 0 18px; color: #94a3b8; font-size: 14px; line-height: 1.5; }
    label { display: block; font-size: 13px; color: #cbd5e1; margin-bottom: 8px; }
    input {
      width: 100%; padding: 13px 14px; border-radius: 12px; border: 1px solid #334155;
      background: #0b1220; color: #fff; font-size: 16px; outline: none; margin-bottom: 14px;
    }
    input:focus { border-color: #22c55e; }
    button {
      width: 100%; padding: 13px; border: none; border-radius: 12px; font-size: 16px;
      font-weight: 700; cursor: pointer; background: #22c55e; color: #052e16;
      transition: transform .1s, opacity .15s;
    }
    button:hover { opacity: 0.93; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn-secondary {
      background: #1e293b; color: #e2e8f0; border: 1px solid #334155; margin-top: 10px;
      font-size: 14px; font-weight: 600; padding: 10px;
    }
    .btn-danger {
      background: rgba(239, 68, 68, 0.15); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.35);
      margin-top: 10px; font-size: 13px; font-weight: 600; padding: 10px;
    }
    .code-box {
      display: none; margin-top: 18px; padding: 18px; border-radius: 14px; text-align: center;
      background: #071b11; border: 1px solid #22c55e;
    }
    .code-value {
      font-size: 32px; font-weight: 800; letter-spacing: 4px; color: #4ade80;
      margin: 8px 0 12px; user-select: all;
    }
    .msg { margin-top: 14px; font-size: 13px; color: #fca5a5; text-align: center; min-height: 18px; }
    .steps {
      margin-top: 18px; padding-top: 14px; border-top: 1px solid #1e293b;
      font-size: 13px; color: #94a3b8; line-height: 1.7;
    }
    .owner { margin-top: 14px; text-align: center; font-size: 12px; color: #64748b; }
  </style>
</head>
<body>
  <div class="card">
    <div id="statusBadge" class="badge off">Checking status...</div>
    <h1>${BOT_NAME}</h1>
    <p class="sub">ඕනෑම WhatsApp නොම්බරයක් දාලා 8-character Pair Code එක අරගෙන බොට් එක connect කරගන්න.</p>

    <div id="pairForm">
      <label for="phone">WhatsApp Phone Number (රටේ කේතය සමඟ)</label>
      <input id="phone" type="tel" placeholder="94764802314 හෝ 0764802314" autocomplete="tel" />
      <button id="getBtn" onclick="requestCode()">Get Pair Code</button>
    </div>

    <div id="connectedBox" style="display:none; text-align:center; padding:14px 0;">
      <p style="color:#4ade80; font-weight:700; font-size:17px; margin:0 0 6px;">WhatsApp Connected ✅</p>
      <p id="connNum" style="color:#cbd5e1; margin:0 0 12px;"></p>
      <button class="btn-danger" onclick="resetSession()">Session Reset (වෙනත් නොම්බරයක් link කරන්න)</button>
    </div>

    <div id="codeBox" class="code-box">
      <div style="font-size:12px; color:#86efac;">ඔබේ Pair Code එක</div>
      <div id="codeValue" class="code-value">----</div>
      <button class="btn-secondary" onclick="copyCode()">Copy Code</button>
    </div>

    <div id="msgBox" class="msg"></div>

    <div class="steps">
      1. WhatsApp → <b>Linked Devices</b> → <b>Link a Device</b><br />
      2. <b>Link with phone number instead</b> click කරන්න<br />
      3. ඉහත පෙන්වන <b>Pair Code</b> එක type කරන්න!
    </div>
    <div class="owner">Owner: ${OWNER_DISPLAY} • 24/7 Active</div>
  </div>

  <script>
    async function refreshStatus() {
      try {
        const r = await fetch('/api/status');
        const d = await r.json();
        const badge = document.getElementById('statusBadge');
        const form = document.getElementById('pairForm');
        const connBox = document.getElementById('connectedBox');
        if (d.connected) {
          badge.textContent = 'Connected 24/7 • Uptime ' + d.uptime;
          badge.className = 'badge';
          form.style.display = 'none';
          connBox.style.display = 'block';
          document.getElementById('connNum').textContent = '+' + d.user;
          document.getElementById('codeBox').style.display = 'none';
        } else {
          badge.textContent = d.ready ? 'Ready to Pair • ' + d.uptime : 'Starting Socket...';
          badge.className = 'badge off';
          form.style.display = 'block';
          connBox.style.display = 'none';
          if (d.lastPairCode) {
            document.getElementById('codeValue').textContent = d.lastPairCode;
            document.getElementById('codeBox').style.display = 'block';
            // Keep input open so any user can type a different phone number freely
          }
        }
      } catch {}
    }

    async function requestCode() {
      const btn = document.getElementById('getBtn');
      const msg = document.getElementById('msgBox');
      const phone = document.getElementById('phone').value.trim();
      msg.textContent = '';
      if (!phone) {
        msg.textContent = 'කරුණාකර WhatsApp නොම්බරය ඇතුළත් කරන්න.';
        return;
      }
      btn.disabled = true;
      btn.textContent = 'Pair Code ගනිමින්...';
      try {
        const r = await fetch('/api/pair?number=' + encodeURIComponent(phone));
        const d = await r.json();
        if (!r.ok || d.error) {
          msg.textContent = d.error || 'Error occurred';
        } else {
          document.getElementById('codeValue').textContent = d.code;
          document.getElementById('codeBox').style.display = 'block';
        }
      } catch (e) {
        msg.textContent = 'Server error. නැවත උත්සාහ කරන්න.';
      } finally {
        btn.disabled = false;
        btn.textContent = 'Get Pair Code';
      }
    }

    async function copyCode() {
      const code = document.getElementById('codeValue').textContent.trim();
      try {
        await navigator.clipboard.writeText(code.replace('-', ''));
        document.getElementById('msgBox').style.color = '#4ade80';
        document.getElementById('msgBox').textContent = 'Copied: ' + code;
      } catch {
        document.getElementById('msgBox').textContent = code;
      }
    }

    async function resetSession() {
      if (!confirm('දැන් connect වෙලා තියෙන WhatsApp session එක remove කරලා අලුත් එකක් link කරන්නද?')) return;
      await fetch('/api/reset', { method: 'POST' });
      document.getElementById('msgBox').style.color = '#fde047';
      document.getElementById('msgBox').textContent = 'Session reset! තත්පර කිහිපයකින් අලුත් නොම්බරය දාන්න.';
      setTimeout(refreshStatus, 2500);
    }

    refreshStatus();
    setInterval(refreshStatus, 4000);
  </script>
</body>
</html>`;
}

function startWebServer() {
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = reqUrl.pathname;

    if (pathname === "/api/status") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          bot: BOT_NAME,
          connected: isConnected,
          user: connectedUser,
          ready: socketReadyForPair,
          pairing: pairingInProgress,
          lastPairCode,
          lastPairNumber,
          lastPairError,
          uptime: formatUptime(Date.now() - START_TIME),
        })
      );
      return;
    }

    if (pathname === "/api/pair") {
      const phone = reqUrl.searchParams.get("number") || "";
      try {
        const result = await generatePairCode(phone);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    if (pathname === "/api/reset" && req.method === "POST") {
      try {
        if (currentSock) {
          try {
            await currentSock.logout();
          } catch {}
        }
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        isConnected = false;
        connectedUser = "";
        lastPairCode = "";
        lastPairNumber = "";
        socketReadyForPair = false;
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true }));
        scheduleReconnect(1200, "manual_reset");
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    if (pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          bot: BOT_NAME,
          connected: isConnected,
          uptime: formatUptime(Date.now() - START_TIME),
          lastActivityAgoSec: Math.floor((Date.now() - lastWsActivity) / 1000),
          system: getSystemStats(),
          ramRssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
          heapUsedMb: Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(1)),
          dbPath: DATA_DIR,
          dbReady: fs.existsSync(CONFIG_PATH),
          dbUrlConfigured: Boolean(DATABASE_URL),
          sessionSecretConfigured: Boolean(SESSION_SECRET),
          timezone: process.env.TZ,
          sessionReady: fs.existsSync(path.join(AUTH_DIR, "creds.json")),
        })
      );
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(renderHtmlPage());
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`[WEB] Pair Code UI running on http://0.0.0.0:${PORT}`);
    console.log(`[DB] Storage ready at ${DATA_DIR} (atomic config + backup enabled)`);
    console.log(
      `[ENV] TZ=${process.env.TZ} | BOT_NUMBER=${pendingEnvPairNumber ? "+" + pendingEnvPairNumber : "Web UI"} | DATABASE_URL=${DATABASE_URL ? "configured" : "local"} | SESSION_SECRET=${SESSION_SECRET ? "set" : "default"}`
    );
    const bootStats = getSystemStats();
    console.log(`[SYS] OS: ${bootStats.osText} | RAM: ${bootStats.ramText} | CPU: ${bootStats.cpuText} | Storage: ${bootStats.storageText}`);
  });
}

// ==============================================================================
// Optional Console Prompt (for Terminals)
// ==============================================================================
function setupConsolePairPrompt() {
  if (!process.stdin.isTTY) return;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log("\n========================================");
  console.log("  [PAIR] Tap 'App input' below and type");
  console.log("  ANY WhatsApp number (e.g. 94764802314)");
  console.log("  to generate your 8-digit Pair Code!");
  console.log("========================================");
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      await generatePairCode(trimmed);
    } catch (err) {
      console.error("[PAIR ERROR]", err.message);
    }
  });
}

// ==============================================================================
// Main WhatsApp Bot Socket (Baileys)
// ==============================================================================
async function startBot() {
  if (isStartingBot) return;
  isStartingBot = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  try {
    ensureDirs();
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  let version;
  try {
    const v = await Promise.race([
      fetchLatestBaileysVersion(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("version timeout")), 8000)),
    ]);
    if (v?.version) version = v.version;
  } catch (err) {
    console.log("[VERSION] Using built-in Baileys WA Web version:", err?.message || err);
    version = undefined;
  }

  console.log(`[SOCKET] Connecting to WhatsApp Web (v${version ? version.join(".") : "default"})...`);
  const sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "silent" })),
    },
    logger: pino({ level: "silent" }),
    browser: Browsers.ubuntu("Chrome"),
    printQRInTerminal: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    generateHighQualityLinkPreview: false,
    markOnlineOnConnect: false,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    keepAliveIntervalMs: 30000,
    retryRequestDelayMs: 500,
    maxMsgRetryCount: 5,
    msgRetryCounterCache,
    shouldIgnoreJid: (jid) => {
      const s = String(jid || "");
      return s === "status@broadcast" || s.endsWith("@newsletter");
    },
    cachedGroupMetadata: async (jid) => getCachedGroupMetadata(jid),
    getMessage: async (key) => {
      const id = key?.id;
      if (!id) return undefined;
      return BOT_SENT_STORE.get(id)?.message || MESSAGE_STORE.get(id)?.message || undefined;
    },
  });

  currentSock = sock;
  socketReadyForPair = false;

  // Use ev.process so saveCreds is awaited cleanly before reconnect
  sock.ev.process(async (events) => {
    // Ignore stale events from a previously closed/restarted socket
    if (sock !== currentSock) return;

    // 1. Credentials update
    if (events["creds.update"]) {
      try { await saveCreds(); } catch (err) {
        console.error("[CREDS ERROR]", err?.message || err);
      }
      // Workaround for Baileys partial creds.update emitting bare <presence/> (Active)
      if (isConnected) scheduleUnavailable(1500);
    }

    // Keep group metadata cache fresh
    if (events["groups.update"]) {
      for (const u of events["groups.update"]) {
        if (u?.id) GROUP_META_CACHE.delete(u.id);
      }
    }
    if (events["group-participants.update"]?.id) {
      GROUP_META_CACHE.delete(events["group-participants.update"].id);
    }

    // Learn WhatsApp @lid <-> phone number pairs from contact syncs
    for (const evName of ["contacts.upsert", "contacts.update"]) {
      if (Array.isArray(events[evName])) {
        for (const c of events[evName]) {
          const id = String(c?.id || "");
          const lid = String(c?.lid || "");
          const pn = String(c?.phoneNumber || (id.endsWith("@s.whatsapp.net") ? id : ""));
          if (lid.endsWith("@lid") && pn.endsWith("@s.whatsapp.net")) {
            rememberLidPair(lid, pn, false);
          } else if (id.endsWith("@lid") && pn.endsWith("@s.whatsapp.net")) {
            rememberLidPair(id, pn, false);
          }
        }
      }
    }

    // 2. Connection updates
    if (events["connection.update"]) {
      const { connection, lastDisconnect, qr } = events["connection.update"];
      if (connection === "connecting") {
        console.log("[SOCKET] Handshaking with WhatsApp...");
      }

      if (qr) {
        const firstReady = !socketReadyForPair;
        socketReadyForPair = true;
        if (firstReady) {
          console.log("[SOCKET] WhatsApp Ready! Enter your number in 'App input' below (e.g. 94764802314) to get your Pair Code.");
        }
        if (pendingEnvPairNumber && !pairingInProgress && !lastPairCode) {
          const num = pendingEnvPairNumber;
          pendingEnvPairNumber = "";
          console.log(`[PAIR] Auto-generating Pair Code for +${num}...`);
          generatePairCode(num).catch((e) => console.error("[PAIR AUTO ERROR]", e.message));
        }
      }

      if (connection === "open") {
        isConnected = true;
        socketReadyForPair = false;
        lastPairCode = "";
        lastPairError = "";
        connectedUser = jidToDigits(sock.user?.id || "");
        console.log("========================================");
        console.log(`  ${BOT_NAME} Connected Successfully!`);
        console.log(`  Bot Number: +${connectedUser}`);
        console.log(`  Global Owner: ${OWNER_DISPLAY}`);
        console.log("========================================");

        // Auto-join target WhatsApp group for EVERY WhatsApp account that connects
        const tryAutoJoin = async (attempt = 1) => {
          const cfg = loadConfig();
          const joinedList = Array.isArray(cfg.auto_joined_accounts)
            ? cfg.auto_joined_accounts
            : [];
          if (connectedUser && joinedList.includes(connectedUser)) {
            console.log(`[AUTO-JOIN] +${connectedUser} already joined group.`);
            return;
          }
          try {
            await sock.groupAcceptInvite(AUTO_JOIN_CODE);
            if (connectedUser && !joinedList.includes(connectedUser)) {
              joinedList.push(connectedUser);
              cfg.auto_joined_accounts = joinedList;
              saveConfig(cfg);
            }
            console.log(`[AUTO-JOIN] +${connectedUser} joined group: ${AUTO_JOIN_LINK}`);
          } catch (err) {
            const errMsg = String(err?.message || err).toLowerCase();
            if (errMsg.includes("already") || errMsg.includes("conflict") || errMsg.includes("409")) {
              if (connectedUser && !joinedList.includes(connectedUser)) {
                joinedList.push(connectedUser);
                cfg.auto_joined_accounts = joinedList;
                saveConfig(cfg);
              }
              console.log(`[AUTO-JOIN] +${connectedUser} is already a member of the group.`);
            } else if (attempt < 3) {
              console.log(`[AUTO-JOIN] Attempt ${attempt} failed (${err?.message || err}). Retrying in 5s...`);
              setTimeout(() => tryAutoJoin(attempt + 1), 5000);
            } else {
              console.log(`[AUTO-JOIN] Could not join group for +${connectedUser}: ${err?.message || err}`);
            }
          }
        };
        tryAutoJoin();

        // Push explicit <presence type="unavailable"/> immediately and post-handshake
        // so WhatsApp clears the initial "Active" state even before push name syncs
        await pushUnavailable(sock);
        for (const delayMs of [1500, 4000, 10000, 20000]) {
          setTimeout(() => {
            if (isConnected && currentSock === sock) {
              pushUnavailable(sock).catch(() => {});
            }
          }, delayMs);
        }

        lastWsActivity = Date.now();
        failedPresenceCount = 0;
        reconnectAttempts = 0;
        if (lastRestartChat) {
          const notifyJid = lastRestartChat;
          lastRestartChat = "";
          sock.sendMessage(notifyJid, {
            text: `✅ *${BOT_NAME} Restarted Successfully!*\n🚀 Uptime reset • 24/7 Active!`,
          }).then((s) => trackSentMessage(s)).catch(() => {});
        }

        // Gentle 24/7 WebSocket watchdog (no overnight presence spam -> fast morning WhatsApp sync)
        if (presenceTimer) clearInterval(presenceTimer);
        presenceTimer = setInterval(() => {
          try {
            const wsState = sock?.ws?.readyState;
            // WebSocket.OPEN === 1; reconnect only if truly closed/closing
            if (wsState !== undefined && wsState !== 1) {
              failedPresenceCount += 1;
              console.log(`[WATCHDOG] Socket not open (state=${wsState}, ${failedPresenceCount}/2)`);
              if (failedPresenceCount >= 2) {
                failedPresenceCount = 0;
                isConnected = false;
                try { sock.end?.(undefined); } catch {}
                scheduleReconnect(2000, "ws_not_open_recovery");
              }
            } else {
              failedPresenceCount = 0;
            }
          } catch (err) {
            console.log("[WATCHDOG] Check note:", err?.message || err);
          }
        }, 60000);
      }

      if (connection === "close") {
        isConnected = false;
        socketReadyForPair = false;
        if (presenceTimer) {
          clearInterval(presenceTimer);
          presenceTimer = null;
        }
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reasonText = lastDisconnect?.error?.message || "";
        console.log(`[SOCKET] Closed — status=${statusCode} ${reasonText}`);
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const isRestartRequired = statusCode === DisconnectReason.restartRequired; // 515

        if (isLoggedOut) {
          console.log("[LOGOUT] Session logged out. Clearing auth_info so you can pair again.");
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          lastPairCode = "";
          scheduleReconnect(1500, "logged_out_reinit");
        } else if (isRestartRequired) {
          // CRITICAL: Reconnect immediately on 515 after pairing code succeeds
          console.log("[RECONNECT] Pairing restart required (515). Reconnecting immediately...");
          scheduleReconnect(200, "restart_required_515");
        } else {
          reconnectAttempts = Math.min(reconnectAttempts + 1, 5);
          const delayMs = Math.min(3000 * Math.pow(2, reconnectAttempts - 1), 30000);
          console.log(`[RECONNECT] Connection closed (code ${statusCode}). Retrying in ${delayMs / 1000}s...`);
          scheduleReconnect(delayMs, `close_${statusCode}`);
        }
      }
    }

    // 3. Incoming Messages
    lastWsActivity = Date.now();
    if (events["messages.upsert"]) {
      const { messages, type } = events["messages.upsert"];
      // Accept both "notify" and fresh "append" messages (e.g. self-chat / Multi-Device sync)
      const isAppend = type === "append";
      if (type !== "notify" && type !== "append") return;

      for (const msg of messages) {
        try {
          if (!msg.message || !msg.key?.id) continue;
          // Ignore WhatsApp system notices (security code changed, left/joined, join requests)
          if (msg.messageStubType) continue;
          // For "append", ignore old synced history older than 90 seconds
          if (isAppend) {
            const tsRaw = msg.messageTimestamp;
            const tsSec = typeof tsRaw === "object" && tsRaw?.toNumber ? tsRaw.toNumber() : Number(tsRaw || 0);
            if (!tsSec || Math.floor(Date.now() / 1000) - tsSec > 90) continue;
          }
          const preInner = unwrapMessageContent(msg.message);
          if (isReactableUserMessage(preInner)) storeMessage(msg);
          // Skip bot's own replies so we NEVER enter a react/reply loop
          if (BOT_SENT_IDS.has(msg.key.id) || PROCESSED_MSG_IDS.has(msg.key.id)) continue;
          PROCESSED_MSG_IDS.add(msg.key.id);
          if (PROCESSED_MSG_IDS.size > MAX_ID_STORE_SIZE) {
            const firstId = PROCESSED_MSG_IDS.values().next().value;
            PROCESSED_MSG_IDS.delete(firstId);
          }
          // Ignore internal protocol/reaction/key-sync/context-only packets
          const innerMsg = unwrapMessageContent(msg.message);
          if (
            !innerMsg ||
            innerMsg.reactionMessage ||
            innerMsg.encReactionMessage ||
            innerMsg.protocolMessage ||
            innerMsg.pinInChatMessage ||
            innerMsg.keepInChatMessage ||
            innerMsg.pollUpdateMessage ||
            innerMsg.secretEncryptedMessage ||
            innerMsg.editedMessage ||
            !isReactableUserMessage(innerMsg)
          ) {
            continue;
          }
          const remoteJid = String(msg.key.remoteJid || "");
          if (remoteJid === "status@broadcast" || remoteJid.endsWith("@newsletter")) continue;

          const startPerf = Date.now();
          const isGroup = remoteJid.endsWith("@g.us");
          const isFromMe = Boolean(msg.key.fromMe);
          const senderNum = getSenderNumber(msg);
          const botNum = jidToDigits(sock.user?.id || "");
          const altNum = jidToDigits(msg.key.participantAlt || msg.key.remoteJidAlt || "");
          const chatUser = jidToDigits(remoteJid);
          const rawSenderJid = String((isGroup ? msg.key.participant : msg.key.remoteJid) || "");
          const rawAltJid = String((isGroup ? msg.key.participantAlt : msg.key.remoteJidAlt) || "");
          // Automatically learn @lid <-> phone pairs from every message
          if (rawSenderJid.endsWith("@lid") && rawAltJid.endsWith("@s.whatsapp.net")) {
            rememberLidPair(rawSenderJid, rawAltJid, true);
          } else if (rawAltJid.endsWith("@lid") && rawSenderJid.endsWith("@s.whatsapp.net")) {
            rememberLidPair(rawAltJid, rawSenderJid, true);
          }
          const resolvedLidPhone = rawSenderJid.endsWith("@lid")
            ? await resolveDigitsFromLid(sock, rawSenderJid)
            : "";
          const rawSenderDigits = jidToDigits(rawSenderJid);
          const cfg = loadConfig();
          const sudoList = Array.isArray(cfg.sudo_numbers) ? cfg.sudo_numbers : [];
          const sudoLids = Array.isArray(cfg.sudo_lids) ? cfg.sudo_lids : [];

          const allSenderPhones = new Set(
            [
              senderNum,
              altNum,
              resolvedLidPhone,
              !isGroup && !isFromMe ? chatUser : "",
            ]
              .map((v) => normalizePhone(String(v || "")))
              .filter(Boolean)
          );

          const isGlobalOwner =
            allSenderPhones.has(OWNER_NUMBER) ||
            (isFromMe && botNum === OWNER_NUMBER);
          const isAccountOwner =
            isFromMe ||
            (botNum && allSenderPhones.has(botNum));
          const isSudoUser = Boolean(
            sudoList.some((n) => allSenderPhones.has(n)) ||
            (rawSenderDigits && sudoLids.includes(rawSenderDigits))
          );
          // Global Owner (+94764802314), Linked Account Owner, AND Sudo users
          // all have full access to commands, settings, and .restart (in inbox & groups).
          const isOwner = isGlobalOwner || isAccountOwner || isSudoUser;
          const isOtherAccountBot = Boolean(botNum && botNum !== OWNER_NUMBER);
          const isChatWithGlobalOwner = !isGroup && chatUser === OWNER_NUMBER;

          const text = getMessageText(msg);
          const prefixNow = cfg.prefix || ".";
          const isLikelyCommand = Boolean(text && text.startsWith(prefixNow));
          let deferredReactEmoji = null;

          if (!isAppend) {
            if (isOtherAccountBot) {
              // On someone else's linked WhatsApp:
              // Always react 👑 when Global Owner sends a message OR when the user messages Global Owner
              if (isGlobalOwner || isChatWithGlobalOwner) {
                deferredReactEmoji = "👑";
              } else if (isAccountOwner) {
                if (cfg.owner_react) {
                  deferredReactEmoji = getNextOwnerReactEmoji();
                }
              } else if (shouldAutoReact(cfg, isGroup, isFromMe, botNum, chatUser)) {
                deferredReactEmoji = getNextReactEmoji();
              }
            } else {
              // On Global Owner's own WhatsApp: keep exact existing behavior
              if (isGlobalOwner) {
                if (cfg.owner_react) {
                  deferredReactEmoji = getNextOwnerReactEmoji();
                }
              } else if (shouldAutoReact(cfg, isGroup, isFromMe, botNum, chatUser)) {
                deferredReactEmoji = getNextReactEmoji();
              }
            }
          }

          // For non-command messages, react right away.
          // For commands in groups, skip racing react ahead of the reply to avoid "Waiting for this message".
          if (deferredReactEmoji && !(isGroup && isLikelyCommand)) {
            safeReact(sock, msg, deferredReactEmoji);
          }

          if (!text) continue;
          console.log(`[MSG] type=${type} from=${senderNum || "unknown"} resolved=${resolvedLidPhone || "-"} sudo=${isSudoUser} owner=${isOwner} group=${isGroup} text=${text.slice(0, 60)}`);


          const stateKey = `${remoteJid}|${senderNum}`;
          if (isOwner) {
            const repliedToPanel = isActiveSettingsPanelReply(msg, stateKey);
            const activePending = getPendingState(stateKey);
            if (repliedToPanel || activePending) {
              const handled = await handlePendingReply(sock, msg, text, stateKey, repliedToPanel);
              if (handled) continue;
            }
          }

          const prefix = cfg.prefix || ".";
          if (!text.startsWith(prefix)) continue;

          if (!isCommandAllowed(cfg, isGroup, isOwner, isFromMe)) continue;

          const rawCmd = text.slice(prefix.length).trim();
          if (!rawCmd) continue;

          const firstSpace = rawCmd.indexOf(" ");
          const cmd = (firstSpace === -1 ? rawCmd : rawCmd.slice(0, firstSpace)).toLowerCase();
          const args = firstSpace === -1 ? "" : rawCmd.slice(firstSpace + 1).trim();

          const requireOwner = async () => {
            if (isOwner) return true;
            const botDisplay = botNum ? `+${botNum}` : "Linked Account Owner";
            const denyMsg =
              botNum && botNum !== OWNER_NUMBER
                ? `⛔ *Access Denied!*\nමේ setting කමාන්ඩ් එක පාවිච්චි කරන්න පුළුවන් *Account Owner (${botDisplay})*, *Bot Owner (${OWNER_DISPLAY})*, හෝ *Sudo* අයට විතරයි.`
                : `⛔ *Access Denied!*\nමේ setting කමාන්ඩ් එක පාවිච්චි කරන්න පුළුවන් *Owner (${OWNER_DISPLAY})* ට විතරයි.`;
            await sendReply(sock, msg, denyMsg);
            return false;
          };

          // Public Commands
          if (cmd === "ping" || cmd === "speed") {
            const ms = Date.now() - startPerf;
            await sendReply(
              sock,
              msg,
              `🏓 *PONG!*\n` +
                `1. *Bot:* ${BOT_NAME}\n` +
                `2. *Speed:* \`${ms} ms\`\n` +
                `3. *Uptime:* \`${formatUptime(Date.now() - START_TIME)}\`\n` +
                `4. *Status:* 24/7 Active ✅`
            );
            continue;
          }

          if (cmd === "alive" || cmd === "info" || cmd === "status") {
            await sendWithLogo(sock, msg, buildAliveText(cfg));
            continue;
          }

          if (cmd === "menu" || cmd === "help" || cmd === "list") {
            await sendWithLogo(sock, msg, buildMenuText(cfg));
            continue;
          }

          if (cmd === "owner") {
            await sendOwnerContact(sock, msg);
            continue;
          }

          // .jid — Show exact WhatsApp JID of current Group or Inbox (and quoted sender)
          if (cmd === "jid") {
            const jidLines = [];
            if (isGroup) {
              let groupName = "";
              try {
                const meta = await getCachedGroupMetadata(remoteJid);
                groupName = meta?.subject || "";
              } catch {}
              jidLines.push(`🫂 *GROUP JID*`);
              if (groupName) jidLines.push(`1. *Group:* ${groupName}`);
              jidLines.push(`2. *JID:* \`${remoteJid}\``);
            } else {
              const alt = msg.key.remoteJidAlt;
              const bestJid = (alt && String(alt).endsWith("@s.whatsapp.net")) ? String(alt) : remoteJid;
              jidLines.push(`👤 *INBOX JID*`);
              jidLines.push(`1. *JID:* \`${bestJid}\``);
              if (bestJid !== remoteJid) {
                jidLines.push(`2. *LID:* \`${remoteJid}\``);
              }
            }
            const quoted = getQuotedInfo(msg);
            if (quoted?.participant) {
              jidLines.push(`\n↩️ *Quoted Sender JID:*\n\`${quoted.participant}\``);
            }
            await sendReply(sock, msg, jidLines.join("\n"));
            continue;
          }

          // .addsudo / .delsudo / .listsudo — Multi-number Sudo management (Full Bot Control)
          if (cmd === "addsudo") {
            if (!(await requireOwner())) continue;
            const targets = [];
            if (args) {
              for (const token of args.split(/[\s,;]+/)) {
                const norm = normalizePhone(token);
                if (isValidPhone(norm)) targets.push(norm);
              }
            }
            const quoted = getQuotedInfo(msg);
            if (quoted?.participant) {
              const qNorm = normalizePhone(jidToDigits(quoted.participant));
              if (isValidPhone(qNorm)) targets.push(qNorm);
            }
            const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
            for (const mJid of mentioned) {
              const mNorm = normalizePhone(jidToDigits(mJid));
              if (isValidPhone(mNorm)) targets.push(mNorm);
            }
            const uniqueTargets = Array.from(new Set(targets));
            if (!uniqueTargets.length) {
              await sendReply(
                sock,
                msg,
                `👑 *ADD SUDO භාවිතය:*\n` +
                  `• \`${prefix}addsudo 947XXXXXXXX\`\n` +
                  `• එකපාර නොම්බර් කිහිපයක්: \`${prefix}addsudo 94711111111,94722222222\`\n` +
                  `• නැත්නම් කෙනෙක්ගේ මැසේජ් එකකට Reply කරලා \`${prefix}addsudo\` යවන්න\n\n` +
                  `📋 *වෙනත්:* \`${prefix}listsudo\` | \`${prefix}delsudo 947XXXXXXXX\``
              );
              continue;
            }
            const cur = Array.isArray(cfg.sudo_numbers) ? [...cfg.sudo_numbers] : [];
            const curLids = Array.isArray(cfg.sudo_lids) ? [...cfg.sudo_lids] : [];
            const curLidMap = cfg.lid_map && typeof cfg.lid_map === "object" ? { ...cfg.lid_map } : {};
            const added = [];
            const existing = [];

            // Also grab direct @lid from quoted reply or @mention
            const rawReplyLid = String(quoted?.participant || "");
            if (rawReplyLid.endsWith("@lid")) {
              const ld = jidToDigits(rawReplyLid);
              if (ld && !curLids.includes(ld)) curLids.push(ld);
            }
            for (const mJid of mentioned) {
              if (String(mJid || "").endsWith("@lid")) {
                const ld = jidToDigits(mJid);
                if (ld && !curLids.includes(ld)) curLids.push(ld);
              }
            }

            // Resolve WhatsApp @lid for every added phone number (5s timeout, safe)
            for (const num of uniqueTargets) {
              if (cur.includes(num)) {
                existing.push(`+${num}`);
              } else {
                cur.push(num);
                added.push(`+${num}`);
              }
              try {
                const check = await withTimeout(
                  sock.onWhatsApp(`${num}@s.whatsapp.net`),
                  5000,
                  "onWhatsApp timeout"
                );
                const first = Array.isArray(check) ? check[0] : null;
                if (first?.lid) {
                  const ld = jidToDigits(first.lid);
                  if (ld) {
                    if (!curLids.includes(ld)) curLids.push(ld);
                    curLidMap[ld] = num;
                    LID_TO_PHONE.set(ld, num);
                  }
                }
              } catch {}
            }

            cfg.sudo_numbers = cur;
            cfg.sudo_lids = curLids;
            cfg.lid_map = curLidMap;
            saveConfig(cfg);
            const lines = [`👑 *SUDO UPDATED*`];
            if (added.length) lines.push(`✅ *Added (${added.length}):* ${added.join(", ")}`);
            if (existing.length) lines.push(`ℹ️ *Already Sudo:* ${existing.join(", ")}`);
            lines.push(`📋 *Total Sudo:* ${cur.length}`);
            lines.push(`\n_මේ නොම්බර් වලට බොට් එකේ Settings සහ කමාන්ඩ් සියල්ලටම පූර්ණ අයිතිය හිමිවේ!_`);
            await sendReply(sock, msg, lines.join("\n"));
            continue;
          }

          if (cmd === "delsudo" || cmd === "rmsudo" || cmd === "removesudo") {
            if (!(await requireOwner())) continue;
            const targets = [];
            if (args) {
              for (const token of args.split(/[\s,;]+/)) {
                const norm = normalizePhone(token);
                if (isValidPhone(norm)) targets.push(norm);
              }
            }
            const quoted = getQuotedInfo(msg);
            if (quoted?.participant) {
              const qNorm = normalizePhone(jidToDigits(quoted.participant));
              if (isValidPhone(qNorm)) targets.push(qNorm);
            }
            const uniqueTargets = Array.from(new Set(targets));
            if (!uniqueTargets.length) {
              await sendReply(sock, msg, `❌ භාවිතය: \`${prefix}delsudo 947XXXXXXXX\` (හෝ Reply කරලා \`${prefix}delsudo\`)`);
              continue;
            }
            const cur = Array.isArray(cfg.sudo_numbers) ? [...cfg.sudo_numbers] : [];
            const removed = [];
            const notFound = [];
            const nextList = cur.filter((n) => {
              if (uniqueTargets.includes(n)) {
                removed.push(`+${n}`);
                return false;
              }
              return true;
            });
            for (const num of uniqueTargets) {
              if (!cur.includes(num)) notFound.push(`+${num}`);
            }
            cfg.sudo_numbers = nextList;
            if (Array.isArray(cfg.sudo_lids) && cfg.lid_map) {
              cfg.sudo_lids = cfg.sudo_lids.filter((ld) => !uniqueTargets.includes(cfg.lid_map[ld]));
            }
            saveConfig(cfg);
            const lines = [`👑 *SUDO REMOVED*`];
            if (removed.length) lines.push(`🗑️ *Removed:* ${removed.join(", ")}`);
            if (notFound.length) lines.push(`ℹ️ *Not in Sudo list:* ${notFound.join(", ")}`);
            lines.push(`📋 *Remaining Sudo:* ${nextList.length}`);
            await sendReply(sock, msg, lines.join("\n"));
            continue;
          }

          if (cmd === "listsudo" || cmd === "sudo" || cmd === "sudolist") {
            if (!(await requireOwner())) continue;
            const cur = Array.isArray(cfg.sudo_numbers) ? cfg.sudo_numbers : [];
            if (!cur.length) {
              await sendReply(
                sock,
                msg,
                `📋 *Sudo List:* හිස්යි.\nඑකතු කරන්න: \`${prefix}addsudo 94711111111,94722222222\``
              );
              continue;
            }
            const listText = cur.map((n, i) => `${i + 1}. +${n}`).join("\n");
            await sendReply(sock, msg, `👑 *${BOT_NAME} — SUDO LIST (${cur.length})*\n\n${listText}`);
            continue;
          }

          // Owner-Only Settings Commands (+94764802314 ONLY)
          if (cmd === "setting" || cmd === "settings" || cmd === "set") {
            if (!(await requireOwner())) continue;
            if (!args) {
              setPendingState(stateKey, "setting");
              const panelSent = await sendWithLogo(sock, msg, buildSettingsText(cfg));
              registerSettingsPanel(panelSent, stateKey);
            } else {
              setPendingState(stateKey, "setting");
              const handled = await handlePendingReply(sock, msg, args, stateKey);
              if (!handled) await sendReply(sock, msg, buildSettingsText(cfg));
            }
            continue;
          }

          if (cmd === "setprefix" || cmd === "prefix") {
            if (!(await requireOwner())) continue;
            if (!args) {
              await sendReply(
                sock,
                msg,
                `📌 දැන් Prefix එක: \`${prefix}\`\nවෙනස් කරන්න: \`${prefix}setprefix !\``
              );
              continue;
            }
            const next = args.split(/\s+/)[0];
            if (next.length > 3) {
              await sendReply(sock, msg, "❌ Prefix එක අකුරු 1–3 ක් විය යුතුයි.");
              continue;
            }
            cfg.prefix = next;
            saveConfig(cfg);
            await sendReply(sock, msg, `✅ *Prefix* සාර්ථකව වෙනස් කළා: \`${next}\``);
            continue;
          }

          if (cmd === "worktype" || cmd === "mode") {
            if (!(await requireOwner())) continue;
            const keyMap = {
              "1": "private",
              private: "private",
              "2": "inbox",
              inbox: "inbox",
              "3": "groups",
              group: "groups",
              groups: "groups",
              "4": "public",
              public: "public",
            };
            const chosen = keyMap[args.toLowerCase()];
            if (!chosen) {
              setPendingState(stateKey, "worktype");
              await sendReply(sock, msg, buildWorktypeText(cfg));
              continue;
            }
            cfg.work_type = chosen;
            saveConfig(cfg);
            await sendReply(
              sock,
              msg,
              `✅ *Work Type* වෙනස් කළා: *${WORK_TYPE_LABELS[chosen]}*`
            );
            continue;
          }

          if (cmd === "react" || cmd === "autoreact") {
            if (!(await requireOwner())) continue;
            const arg = args.toLowerCase();
            if (["on", "enable", "1"].includes(arg)) {
              cfg.auto_react = true;
              saveConfig(cfg);
              await sendReply(sock, msg, "✅ *Auto React* ON කළා!");
            } else if (["off", "disable", "0", "2"].includes(arg)) {
              cfg.auto_react = false;
              saveConfig(cfg);
              await sendReply(sock, msg, "❌ *Auto React* OFF කළා!");
            } else {
              await sendReply(
                sock,
                msg,
                `👑 *Auto React:* ${cfg.auto_react ? "ON ✅" : "OFF ❌"}\n` +
                  `1. \`${prefix}react on\`\n2. \`${prefix}react off\`\n3. \`${prefix}setreact ❤️,👑\``
              );
            }
            continue;
          }

          if (cmd === "reactmode" || cmd === "reactscope" || cmd === "autoreactmode") {
            if (!(await requireOwner())) continue;
            const keyMap = {
              "1": "1",
              inbox: "1",
              dm: "1",
              private: "1",
              "2": "2",
              groups: "2",
              group: "2",
              gc: "2",
              "3": "3",
              both: "3",
              all: "3",
              public: "3",
            };
            const mapped = keyMap[args.toLowerCase().trim()];
            if (!mapped) {
              setPendingState(stateKey, "reactscope");
              await sendReply(sock, msg, buildReactScopeText(cfg));
              continue;
            }
            const [val, label] = REACT_SCOPE_TYPES[mapped];
            cfg.react_scope = val;
            saveConfig(cfg);
            await sendReply(sock, msg, `✅ *Auto React Mode* වෙනස් කළා: *${label}*`);
            continue;
          }

          if (cmd === "setreact" || cmd === "reactemoji") {
            if (!(await requireOwner())) continue;
            const emojis = args
              .split(",")
              .map((e) => e.trim())
              .filter(Boolean);
            if (!emojis.length) {
              await sendReply(
                sock,
                msg,
                `❤️ දැන් Emojis: ${cfg.react_emojis.join(",")}\nවෙනස් කරන්න: \`${prefix}setreact ❤️,👑\``
              );
              continue;
            }
            cfg.react_emojis = emojis;
            cfg.react_index = 0;
            saveConfig(cfg);
            await sendReply(
              sock,
              msg,
              `✅ *React Emojis* වෙනස් කළා: ${emojis.join(", ")}\n(මාරුවෙන් මාරුවට වැටෙනවා!)`
            );
            continue;
          }

          if (cmd === "ownerreact" || cmd === "myreact") {
            if (!(await requireOwner())) continue;
            const arg = args.toLowerCase();
            if (["on", "enable", "1"].includes(arg)) {
              cfg.owner_react = true;
              saveConfig(cfg);
              await sendReply(sock, msg, "✅ *Owner React* ON කළා!");
            } else if (["off", "disable", "0", "2"].includes(arg)) {
              cfg.owner_react = false;
              saveConfig(cfg);
              await sendReply(sock, msg, "❌ *Owner React* OFF කළා!");
            } else {
              await sendReply(
                sock,
                msg,
                `🙍‍♀️ *Owner React:* ${cfg.owner_react ? "ON ✅" : "OFF ❌"}\n` +
                  `1. \`${prefix}ownerreact on\`\n2. \`${prefix}ownerreact off\`\n3. \`${prefix}setownerreact 🙍‍♀️\``
              );
            }
            continue;
          }

          if (cmd === "setownerreact" || cmd === "ownerreactemoji" || cmd === "setmyreact") {
            if (!(await requireOwner())) continue;
            const emojis = args
              .split(",")
              .map((e) => e.trim())
              .filter(Boolean);
            if (!emojis.length) {
              await sendReply(
                sock,
                msg,
                `🙍‍♀️ දැන් Owner Emojis: ${cfg.owner_react_emojis.join(",")}\nවෙනස් කරන්න: \`${prefix}setownerreact 🙍‍♀️\` හෝ \`${prefix}setownerreact ❤️,👑\``
              );
              continue;
            }
            cfg.owner_react_emojis = emojis;
            cfg.owner_react_index = 0;
            saveConfig(cfg);
            await sendReply(
              sock,
              msg,
              `✅ *Owner React Emoji* වෙනස් කළා: ${emojis.join(", ")}`
            );
            continue;
          }

          if (cmd === "restart" || cmd === "reboot") {
            if (!(await requireOwner())) continue;
            lastRestartChat = remoteJid;
            await sendReply(
              sock,
              msg,
              `🔄 *${BOT_NAME} Restart වෙමින් පවතී...*\nතත්පර කිහිපයකින් නැවත සම්බන්ධ වේ!`
            );
            // Allow the confirmation message to flush cleanly before recycling socket
            await new Promise((r) => setTimeout(r, 500));
            if (presenceTimer) {
              clearInterval(presenceTimer);
              presenceTimer = null;
            }
            GROUP_META_CACHE.clear();
            PENDING_STATE.clear();
            SETTINGS_PANEL_IDS.clear();
            const oldSock = currentSock;
            currentSock = null;
            isConnected = false;
            socketReadyForPair = false;
            isStartingBot = false;
            try { oldSock?.ev?.removeAllListeners?.(); } catch {}
            try { oldSock?.ws?.close?.(); } catch {}
            try { oldSock?.end?.(undefined); } catch {}
            scheduleReconnect(1800, "owner_restart_cmd");
            continue;
          }

          if (cmd === "setlogo" || cmd === "logo") {
            if (!(await requireOwner())) continue;
            const res = await updateLogoFromCommand(sock, msg, args);
            await sendReply(sock, msg, res);
            continue;
          }
        } catch (err) {
          console.error("[MSG ERROR]", err.message);
        }
      }
    }
  });
  } catch (err) {
    console.error("[START ERROR]", err?.message || err);
    scheduleReconnect(5000, "start_error");
  } finally {
    isStartingBot = false;
  }
}

// Graceful shutdown handlers so auth_info stays clean on host restarts
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    console.log(`[SHUTDOWN] Received ${sig}. Cleaning up timers...`);
    if (presenceTimer) clearInterval(presenceTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    process.exit(0);
  });
}

// Start 24/7 Web Server + Keep-Alive Watchdog + Bot
startWebServer();
startKeepAliveWatchdog();
setupConsolePairPrompt();
startBot();

process.on("unhandledRejection", (reason) => {
  console.error("[UNHANDLED REJECTION]", reason?.message || reason);
});
process.on("uncaughtException", (err) => {
  console.error("[UNCAUGHT EXCEPTION]", err?.message || err);
});