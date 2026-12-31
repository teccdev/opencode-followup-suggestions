"use strict";

const plugin = require("@opencode/plugin");

const MAX_PREDICTION_CHARS = 160;
const MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 30000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 300000;
const MAX_USER_CHARS = 250;
const MAX_ASSISTANT_TAIL_CHARS = 1800;
const DEFAULT_STYLE_EXAMPLES = 24;
const DEFAULT_STYLE_MAX_CHARS = 120;
const DEFAULT_STYLE_SESSIONS = 20;
const STYLE_CACHE_TTL_MS = 5 * 60 * 1000;
const STYLE_FETCH_BUDGET_MS = 3000;
const STYLE_STORE_KEY = "style.examples";
// Prefer the first variant that the model accepts; this keeps suggestion
// generation at the model's minimum reasoning effort.
const MIN_VARIANTS = ["low", "minimal", "none", "off"];

const DEFAULTS = {
  enabled: true,
  acceptKey: "tab",
  dismissKey: "alt+backspace",
  suggestKey: "mod+alt+s",
  showAcceptKey: true,
  predictOnOpen: true,
  loadingText: "Finding a follow-up\u2026",
  styleExamples: DEFAULT_STYLE_EXAMPLES,
  styleMaxChars: DEFAULT_STYLE_MAX_CHARS,
  styleSessions: DEFAULT_STYLE_SESSIONS,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  debug: false,
};

const INSTRUCTION = [
  "You suggest the user's next message to an AI coding assistant.",
  "Base the suggestion mostly on the end of the assistant's last reply. Propose a concrete next message the user is likely to send, in their voice; return null only when the assistant asked the user a question or no plausible follow-up exists.",
  'Return only one JSON object, no explanation or extra keys: {"suggestion": "<one natural message in the user\'s voice, max 160 characters>"} or {"suggestion": null}.',
].join("\n");

let debugOption = false;

function debugEnabled() {
  if (debugOption) return true;
  try {
    if (globalThis.FOLLOWUP_SUGGESTIONS_DEBUG || globalThis.NEXT_PROMPT_DEBUG) return true;
  } catch {}
  try {
    if (typeof process !== "undefined" && process.env && process.env.FOLLOWUP_SUGGESTIONS_DEBUG) return true;
  } catch {}
  return false;
}

function debug(message, extra) {
  if (!debugEnabled()) return;
  let detail = "";
  if (extra !== undefined) {
    if (typeof extra === "string") detail = extra;
    else {
      try {
        detail = JSON.stringify(extra);
      } catch {
        detail = String(extra);
      }
    }
  }
  const line = `[followup-suggestions] ${new Date().toISOString()} ${message}${detail ? ` ${detail}` : ""}`;
  try {
    console.debug(line);
  } catch {}
}

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    if (typeof error.message === "string") return error.message;
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

function normalizeOptions(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const options = { ...DEFAULTS };
  const warnings = [];

  if (source.enabled !== undefined) {
    if (typeof source.enabled === "boolean") options.enabled = source.enabled;
    else warnings.push(`enabled must be a boolean; using ${options.enabled}`);
  }

  for (const name of ["acceptKey", "dismissKey", "suggestKey"]) {
    if (source[name] === undefined) continue;
    const value = typeof source[name] === "string" ? source[name].trim() : "";
    if (["", "none", "false", "off"].includes(value.toLowerCase())) options[name] = null;
    else if (value) options[name] = value;
    else warnings.push(`${name} must be a key name or "none"; using ${options[name] ?? "none"}`);
  }

  if (source.showAcceptKey !== undefined) {
    if (typeof source.showAcceptKey === "boolean") options.showAcceptKey = source.showAcceptKey;
    else warnings.push(`showAcceptKey must be a boolean; using ${options.showAcceptKey}`);
  }

  if (source.predictOnOpen !== undefined) {
    if (typeof source.predictOnOpen === "boolean") options.predictOnOpen = source.predictOnOpen;
    else warnings.push(`predictOnOpen must be a boolean; using ${options.predictOnOpen}`);
  }

  if (source.loadingText !== undefined) {
    if (typeof source.loadingText === "string") options.loadingText = source.loadingText;
    else warnings.push(`loadingText must be a string; using ${JSON.stringify(options.loadingText)}`);
  }

  if (source.timeoutMs !== undefined) {
    const value = source.timeoutMs;
    if (typeof value === "number" && Number.isFinite(value) && value >= MIN_TIMEOUT_MS && value <= MAX_TIMEOUT_MS) {
      options.timeoutMs = Math.round(value);
    } else {
      warnings.push(`timeoutMs must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}; using ${options.timeoutMs}`);
    }
  }

  for (const [name, min, max] of [
    ["styleExamples", 0, 100],
    ["styleMaxChars", 20, 500],
    ["styleSessions", 1, 50],
  ]) {
    if (source[name] === undefined) continue;
    const value = source[name];
    if (typeof value === "number" && Number.isFinite(value) && value >= min && value <= max) {
      options[name] = Math.round(value);
    } else {
      warnings.push(`${name} must be between ${min} and ${max}; using ${options[name]}`);
    }
  }

  if (source.debug !== undefined) {
    if (typeof source.debug === "boolean") options.debug = source.debug;
    else warnings.push(`debug must be a boolean; using ${options.debug}`);
  }

  return { options, warnings };
}

const THINK_TAG = /<\/?think>[\s\S]*?<\/think>\s*/g;
const ANSI_ESCAPE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\)|[@-_])/g;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const INVALID_OUTPUT_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function cleanText(text) {
  return String(text).replace(THINK_TAG, "").replace(ANSI_ESCAPE, "").replace(CONTROL_CHARS, "");
}

function utf8ByteLength(text) {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 128) bytes += 1;
    else if (code < 2048) bytes += 2;
    else if (code >= 55296 && code <= 56319) {
      const next = text.charCodeAt(index + 1);
      if (next >= 56320 && next <= 57343) {
        bytes += 4;
        index += 1;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

function stripFences(text) {
  const trimmed = text.trim();
  const match = trimmed.match(/^```[a-zA-Z0-9_-]*\s*\r?\n([\s\S]*?)\r?\n```\s*$/);
  return match ? match[1].trim() : trimmed;
}

function sanitizeSuggestion(value) {
  if (typeof value !== "string") return null;
  let text = value.replace(/\s+/g, " ").trim();
  if (!text) return null;
  text = text.replace(/^["']+|["']+$/g, "").trim();
  if (!text || /^(null|none|no suggestion)$/i.test(text)) return null;
  if (INVALID_OUTPUT_CHARS.test(text)) return null;
  if (Array.from(text).length > MAX_PREDICTION_CHARS) return null;
  return text;
}

function parsePrediction(raw) {
  if (typeof raw !== "string") return null;
  if (utf8ByteLength(raw) > MAX_RESPONSE_BYTES) return null;

  const text = stripFences(raw);
  let parsed;
  let isJson = false;
  try {
    parsed = JSON.parse(text);
    isJson = true;
  } catch {}

  if (isJson) {
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (!Object.prototype.hasOwnProperty.call(parsed, "suggestion")) return null;
      if (parsed.suggestion === null || parsed.suggestion === undefined) return null;
      return sanitizeSuggestion(parsed.suggestion);
    }
    if (typeof parsed === "string") return sanitizeSuggestion(parsed);
    return null;
  }

  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first !== -1 && last > first) {
    try {
      const embedded = JSON.parse(text.slice(first, last + 1));
      if (embedded && typeof embedded === "object" && Object.prototype.hasOwnProperty.call(embedded, "suggestion")) {
        if (embedded.suggestion === null || embedded.suggestion === undefined) return null;
        return sanitizeSuggestion(embedded.suggestion);
      }
    } catch {}
    return null;
  }

  const plain = text.trim();
  if (!plain || plain.includes("\n") || plain.includes("```")) return null;
  return sanitizeSuggestion(plain);
}

function messageText(message) {
  if (!message) return "";
  if (typeof message.text === "string") return cleanText(message.text);
  return assistantText(message);
}

function assistantText(message) {
  if (!message || !Array.isArray(message.content)) return "";
  return message.content
    .map((part) => (part && part.type === "text" && typeof part.text === "string" ? cleanText(part.text) : ""))
    .filter((text) => text.trim() !== "")
    .join("\n\n");
}

function clipTail(text, max) {
  const trimmed = String(text).trim();
  if (trimmed.length <= max) return trimmed;
  return `\u2026${trimmed.slice(trimmed.length - max + 1)}`;
}

function shortStylePrompt(value, maxChars) {
  if (typeof value !== "string") return "";
  const raw = value.trim();
  if (!raw || raw.includes("\n") || raw.includes("\r")) return "";
  const text = cleanText(raw).replace(/\s+/g, " ").trim();
  if (!text || text.length < 2 || text.length > maxChars) return "";
  if (text.startsWith("/")) return "";
  if (!/[\p{L}\p{N}]/u.test(text)) return "";
  return text;
}

function buildPrompt(parts, styleExamples) {
  if (!parts) return null;
  const lines = [INSTRUCTION];
  const styles = [];
  const seen = new Set();
  const lastUser = (parts.userText || "").trim().toLowerCase();
  for (const example of styleExamples || []) {
    if (typeof example !== "string") continue;
    const text = example.trim();
    if (!text) continue;
    const key = text.toLowerCase();
    if (key === lastUser || seen.has(key)) continue;
    seen.add(key);
    styles.push(text);
  }
  if (styles.length) {
    lines.push(
      "",
      "User's writing style examples (match their tone, casing, punctuation, and phrasing; do not copy their content or topics):",
    );
    for (const example of styles) lines.push(`- ${example}`);
  }
  if (parts.userText) {
    lines.push("", "Last user message:", clipTail(parts.userText, MAX_USER_CHARS));
  }
  lines.push("", "End of assistant's last reply:", clipTail(parts.assistantText, MAX_ASSISTANT_TAIL_CHARS));
  return lines.join("\n");
}

function responseError(response) {
  const body = response && response.json;
  return (
    (body && typeof body.message === "string" && body.message) ||
    (body && body.data && typeof body.data.message === "string" && body.data.message) ||
    (response && (response.error || response.text)) ||
    "request failed"
  );
}

function parseGeneratedText(response) {
  const body = response && response.json;
  const data = body && typeof body === "object" && "data" in body ? body.data : body;
  if (!data || typeof data.text !== "string") return null;
  return parsePrediction(data.text);
}

function displayKey(key) {
  const arrowKeys = {
    right: "\u2192",
    arrowright: "\u2192",
    left: "\u2190",
    arrowleft: "\u2190",
    up: "\u2191",
    arrowup: "\u2191",
    down: "\u2193",
    arrowdown: "\u2193",
    tab: "Tab",
    escape: "Esc",
  };
  return String(key)
    .split("+")
    .map((part) => arrowKeys[part.toLowerCase()] ?? part)
    .join("+");
}

function sessionKeyOf(session) {
  return `${session.serverId}\n${session.id}`;
}

function statusOf(session) {
  if (!session) return "idle";
  return session.status ?? (session.busy ? "busy" : "idle");
}

function createController(ctx, options) {
  const sessions = ctx.GetService("Sessions");
  const server = ctx.GetService("Server");
  const composer = ctx.GetService("Composer");
  const commands = ctx.GetService("Commands");
  const changed = ctx.CreateSignal();
  const connections = [];
  let disposed = false;

  // `token` invalidates in-flight message fetches and predictions. `busy` keeps
  // duplicate turn-complete signals from starting parallel requests.
  let token = 0;
  let busy = false;
  let state = { kind: "idle" };
  let dismissed = null;
  let lastGhost = "";
  let lastStatus;
  let lastMessagesVersion;
  let toast;
  const variantCache = new Map();
  let styleStore;
  try {
    const store = ctx.GetService("Store");
    if (store && typeof store.Value === "function") styleStore = store.Value(STYLE_STORE_KEY, null);
  } catch {}

  const routed = () => {
    try {
      return sessions.Routed();
    } catch {
      return null;
    }
  };

  function notify() {
    try {
      changed.Fire();
    } catch {}
  }

  function showToast(title, description, variant = "default", duration = 6) {
    try {
      if (!toast) toast = ctx.GetService("Toast");
      toast.Show({ title, description, variant, duration });
    } catch {}
  }

  function invalidate() {
    token += 1;
    busy = false;
    state = { kind: "idle" };
    dismissed = null;
    notify();
    syncGhost();
  }

  async function fetchTurn(session) {
    const timeout = Math.max(1, Math.min(300, Math.ceil(options.timeoutMs / 1000)));
    const sid = server.EncodeUri(session.id);
    const get = (path) =>
      server
        .RequestAsync("GET", path, undefined, {
          server: session.serverId,
          directory: session.directory,
          timeout,
        })
        .then((response) => {
          if (!response || !response.ok) throw new Error(responseError(response));
          const body = response.json;
          const data = body && typeof body === "object" && "data" in body ? body.data : body;
          return Array.isArray(data) ? data : [];
        });

    // A single turn can contain more than 8 assistant/meta messages (tool calls,
    // system notes, idle markers), so fetch the last user message directly
    // instead of scanning a fixed window of mixed message types.
    const [users, assistants] = await Promise.all([
      get(`/api/session/${sid}/message?order=desc&limit=1&type=user`),
      get(`/api/session/${sid}/message?order=desc&limit=20&type=assistant`),
    ]);

    const lastUser = users[0];
    if (!lastUser || typeof lastUser.id !== "string") return null;
    const userCreated = lastUser.time && typeof lastUser.time.created === "number" ? lastUser.time.created : null;
    const replies = assistants.filter((message) => {
      if (!message || message.type !== "assistant") return false;
      if (userCreated === null) return true;
      const created = message.time && typeof message.time.created === "number" ? message.time.created : null;
      return created === null || created >= userCreated;
    });
    const latestAssistantID = replies.length ? replies[0].id || "" : "";
    const turnKey = `${lastUser.id}:${latestAssistantID}`;
    if (!replies.length) return { turnKey, parts: null };

    const replyParts = [];
    for (let index = replies.length - 1; index >= 0; index -= 1) {
      const text = assistantText(replies[index]).trim();
      if (text) replyParts.push(text);
    }
    if (!replyParts.length) return { turnKey, parts: null };
    return {
      turnKey,
      parts: {
        userText: messageText(lastUser).trim(),
        assistantText: replyParts.join("\n\n"),
      },
    };
  }

  async function fetchJson(session, path, timeoutMs) {
    const timeout = Math.max(1, Math.min(300, Math.ceil(timeoutMs / 1000)));
    const response = await server.RequestAsync("GET", path, undefined, {
      server: session.serverId,
      directory: session.directory,
      timeout,
    });
    if (!response || !response.ok) return null;
    const body = response.json;
    return body && typeof body === "object" && "data" in body ? body.data : body;
  }

  function getStoredStyle() {
    try {
      const saved = styleStore ? styleStore.Get() : null;
      if (!saved || typeof saved !== "object" || !Array.isArray(saved.examples)) return null;
      return {
        at: typeof saved.at === "number" ? saved.at : 0,
        examples: saved.examples.filter((example) => typeof example === "string" && example.trim()).slice(0, 100),
      };
    } catch {
      return null;
    }
  }

  function saveStoredStyle(examples) {
    const payload = { at: Date.now(), examples: examples.slice(0, 100) };
    try {
      if (styleStore) styleStore.Set(payload);
    } catch {}
  }

  async function fetchStyleExamples(session, timeoutMs) {
    if (options.styleExamples <= 0) return [];
    const cached = getStoredStyle();
    if (cached && cached.examples.length && Date.now() - cached.at < STYLE_CACHE_TTL_MS) {
      return cached.examples.slice(0, options.styleExamples);
    }

    const deadline = Date.now() + Math.min(STYLE_FETCH_BUDGET_MS, timeoutMs);
    const remaining = () => Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
    try {
      const sessionList = await fetchJson(
        session,
        `/api/session?limit=${options.styleSessions}&order=desc&parentID=null&archived=false`,
        remaining(),
      );
      if (!Array.isArray(sessionList)) {
        return cached ? cached.examples.slice(0, options.styleExamples) : [];
      }

      const examples = [];
      const seen = new Set();
      const perSessionLimit = Math.max(10, Math.min(40, options.styleExamples * 2));
      for (const item of sessionList) {
        if (!item || typeof item.id !== "string") continue;
        if (Date.now() >= deadline) break;
        const sid = server.EncodeUri(item.id);
        const [firstPage, recentPage] = await Promise.all([
          fetchJson(session, `/api/session/${sid}/message?order=asc&limit=1&type=user`, remaining()),
          fetchJson(
            session,
            `/api/session/${sid}/message?order=desc&limit=${perSessionLimit}&type=user`,
            remaining(),
          ),
        ]);
        const firstId = Array.isArray(firstPage) && firstPage[0] ? firstPage[0].id : null;
        if (!firstId || !Array.isArray(recentPage)) continue;
        for (const message of recentPage) {
          if (!message || message.type !== "user" || message.id === firstId) continue;
          const text = shortStylePrompt(message.text, options.styleMaxChars);
          if (!text) continue;
          const key = text.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          examples.push(text);
          if (examples.length >= options.styleExamples) break;
        }
        if (examples.length >= options.styleExamples) break;
      }

      if (examples.length) {
        saveStoredStyle(examples);
        debug("style examples", { count: examples.length });
        return examples;
      }
    } catch (error) {
      debug("style fetch failed", errorMessage(error));
    }
    return cached ? cached.examples.slice(0, options.styleExamples) : [];
  }

  function postGenerate(session, prompt, model, timeout) {
    const body = model ? { prompt, model } : { prompt };
    return server.RequestAsync(
      "POST",
      "/api/experimental/generate/text",
      body,
      { server: session.serverId, directory: session.directory, timeout },
    );
  }

  async function generateSuggestion(session, prompt, timeoutMs) {
    if (!prompt) return null;
    const deadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(1, Math.min(300, Math.ceil((deadline - Date.now()) / 1000)));
    const providerID = typeof session.providerId === "string" ? session.providerId : "";
    const modelID = typeof session.modelId === "string" ? session.modelId : "";
    try {
      if (!providerID || !modelID) {
        const response = await postGenerate(session, prompt, undefined, remaining());
        if (!response || !response.ok) {
          debug("prediction failed", responseError(response));
          return null;
        }
        return parseGeneratedText(response);
      }

      const key = `${providerID}/${modelID}`;
      let variants = variantCache.get(key);
      if (variants === undefined) variants = MIN_VARIANTS;

      if (variants !== null) {
        for (const variant of variants) {
          const response = await postGenerate(
            session,
            prompt,
            { providerID, id: modelID, variant },
            remaining(),
          );
          if (response && response.ok) {
            variantCache.set(key, [variant]);
            debug("prediction model", { providerID, modelID, variant });
            return parseGeneratedText(response);
          }
          const message = responseError(response);
          if (response && response.status === 400 && /variant/i.test(message)) {
            debug("variant unavailable", variant);
            continue;
          }
          debug("prediction failed", message);
          return null;
        }
      }

      const response = await postGenerate(session, prompt, { providerID, id: modelID }, remaining());
      if (!response || !response.ok) {
        debug("prediction failed", responseError(response));
        return null;
      }
      variantCache.set(key, null);
      debug("prediction model", { providerID, modelID, variant: "default" });
      return parseGeneratedText(response);
    } catch (error) {
      debug("prediction error", errorMessage(error));
      return null;
    }
  }

  function requestPrediction(manual = false) {
    if (disposed) return;
    if (!options.enabled && !manual) return;
    if (busy) return;
    const session = routed();
    if (!session || session.parentId || statusOf(session) !== "idle") {
      if (manual) {
        showToast(
          "Follow-up Suggestions",
          !session
            ? "Open a session to request a suggestion."
            : "Wait for this session to finish, then try again.",
        );
      }
      return;
    }

    const run = ++token;
    busy = true;
    const key = sessionKeyOf(session);

    checkAndPredict(session, key, run, manual).catch((error) => {
      debug("prediction crashed", errorMessage(error));
      if (run !== token) return;
      busy = false;
      state = { kind: "idle" };
      if (manual) showToast("Follow-up Suggestions", "Couldn't generate a suggestion.", "error");
      notify();
      syncGhost();
    });
  }

  async function checkAndPredict(session, key, run, manual) {
    let turn;
    try {
      turn = await fetchTurn(session);
    } catch (error) {
      debug("message fetch failed", errorMessage(error));
      if (run !== token) return;
      busy = false;
      state = { kind: "idle" };
      if (manual) showToast("Follow-up Suggestions", "Couldn't read this session's messages.", "error");
      notify();
      syncGhost();
      return;
    }

    if (disposed || run !== token) return;
    if (!options.enabled && !manual) {
      busy = false;
      state = { kind: "idle" };
      syncGhost();
      return;
    }

    const current = routed();
    if (!current || sessionKeyOf(current) !== key || statusOf(current) !== "idle" || current.parentId) {
      busy = false;
      state = { kind: "idle" };
      if (manual) showToast("Follow-up Suggestions", "This session changed before a suggestion could be made.");
      notify();
      syncGhost();
      return;
    }

    if (!turn) {
      debug("skip", "no user message");
      busy = false;
      state = { kind: "idle" };
      if (manual) showToast("Follow-up Suggestions", "Send a message first.");
      notify();
      syncGhost();
      return;
    }

    const { turnKey, parts } = turn;
    if (!parts) {
      debug("skip", "no assistant reply yet");
      busy = false;
      state = { kind: "idle" };
      if (manual) {
        showToast("Follow-up Suggestions", "Wait for the assistant reply before requesting a suggestion.");
      }
      notify();
      syncGhost();
      return;
    }

    if (state.kind !== "idle" && state.sessionKey === key && state.turnKey === turnKey) {
      debug("skip", "turn already settled");
      busy = false;
      notify();
      syncGhost();
      return;
    }

    dismissed = null;
    state = { kind: "predicting", sessionKey: key, turnKey };
    notify();
    syncGhost();
    debug("predicting", { sessionID: session.id });

    const styleExamples = await fetchStyleExamples(session, options.timeoutMs);
    if (disposed || run !== token) return;
    const prompt = buildPrompt(parts, styleExamples);
    const suggestion = await generateSuggestion(session, prompt, options.timeoutMs);
    if (disposed || run !== token) return;

    busy = false;
    debug("prediction result", { length: suggestion ? suggestion.length : 0 });
    if (!suggestion && manual) {
      showToast("Follow-up Suggestions", "The model didn't return a suggestion. Try again.", "default");
    }
    state = suggestion
      ? { kind: "ready", sessionKey: key, turnKey, text: suggestion }
      : { kind: "failed", sessionKey: key, turnKey };
    notify();
    syncGhost();
  }

  function hint() {
    let binding = options.acceptKey;
    try {
      binding = commands.Keybind(`${ctx.id}.accept`) ?? options.acceptKey;
    } catch {}
    return displayKey(binding || "tab");
  }

  function showableSession(session) {
    if (!session) return false;
    if (statusOf(session) !== "idle" || session.parentId) return false;
    if (!composer.Active() || composer.Composing()) return false;
    return true;
  }

  function dismissedTurn(session) {
    if (!session || !state.sessionKey || state.sessionKey !== sessionKeyOf(session)) return false;
    return dismissed === `${state.sessionKey}\n${state.turnKey}`;
  }

  function readyForSession(session) {
    if (!showableSession(session)) return false;
    if (state.kind !== "ready" || state.sessionKey !== sessionKeyOf(session)) return false;
    if (dismissedTurn(session)) return false;
    return true;
  }

  function ghostForSession(session) {
    if (!showableSession(session) || composer.Text() !== "") return null;
    if (!state.sessionKey || state.sessionKey !== sessionKeyOf(session)) return null;
    if (dismissedTurn(session)) return null;
    if (state.kind === "ready") {
      const acceptHint = options.showAcceptKey && options.acceptKey ? hint() : "";
      return {
        kind: "suggestion",
        text: acceptHint ? `${state.text} [${acceptHint}]` : state.text,
      };
    }
    if (state.kind === "predicting" && options.loadingText) {
      return { kind: "status", text: options.loadingText };
    }
    return null;
  }

  function syncGhost() {
    if (disposed) return;
    const session = routed();
    const desired = ghostForSession(session);
    const key = desired ? `${desired.kind}\u0000${desired.text}` : "";
    if (key === lastGhost) return;
    lastGhost = key;
    try {
      if (desired) {
        if (typeof composer.SetGhostText === "function") composer.SetGhostText(desired.text, { kind: desired.kind });
      } else if (typeof composer.ClearGhostText === "function") {
        composer.ClearGhostText();
      }
    } catch (error) {
      debug("ghost text failed", errorMessage(error));
    }
  }

  function canAccept(session) {
    if (!readyForSession(session)) return false;
    if (!composer.Focused()) return false;
    return composer.Text() === "";
  }

  function accept() {
    const session = routed();
    if (!canAccept(session)) return false;
    const text = state.kind === "ready" ? state.text : null;
    if (!text) return false;
    debug("accept", { length: text.length });
    composer.InsertText(text);
    composer.Focus();
    notify();
    syncGhost();
    return true;
  }

  function dismiss() {
    const session = routed();
    if (!showableSession(session)) return false;
    if (!state.sessionKey || state.sessionKey !== sessionKeyOf(session)) return false;
    if (state.kind !== "ready" && state.kind !== "predicting") return false;
    if (dismissedTurn(session)) return false;
    // Keep this independent of composer.Focused(): pressing a dismiss key can
    // blur the field before the command runs.
    dismissed = `${state.sessionKey}\n${state.turnKey}`;
    debug("dismiss", state.kind);
    notify();
    syncGhost();
    return true;
  }

  if (options.acceptKey) {
    ctx.AddCommand({
      id: "accept",
      title: "Accept follow-up suggestion",
      description: "Insert the suggested next prompt into the composer without sending",
      keywords: "suggestion ghost prompt accept next",
      section: "prompt",
      bind: options.acceptKey,
      editable: true,
      enabled: () => {
        try {
          changed.Version();
        } catch {}
        return canAccept(sessions.Routed());
      },
      run: () => (accept() ? undefined : false),
    });
  }

  if (options.dismissKey) {
    ctx.AddCommand({
      id: "dismiss",
      title: "Dismiss follow-up suggestion",
      description: "Hide the suggested next prompt for this reply",
      keywords: "suggestion ghost prompt dismiss",
      section: "prompt",
      bind: options.dismissKey,
      editable: true,
      run: () => (dismiss() ? undefined : false),
    });
  }

  ctx.AddCommand({
    id: "suggest",
    title: "Suggest a follow-up prompt",
    description: "Ask the session model for a suggested next message",
    keywords: "suggestion ghost prompt predict next",
    section: "prompt",
    bind: options.suggestKey || undefined,
    requiresSession: true,
    enabled: () => {
      try {
        changed.Version();
      } catch {}
      return Boolean(sessions.Routed());
    },
    run: () => {
      invalidate();
      requestPrediction(true);
    },
  });

  connections.push(
    sessions.RoutedChanged.Connect(() => {
      debug("routed changed");
      invalidate();
      if (options.predictOnOpen) requestPrediction();
    }),
  );

  connections.push(
    sessions.Changed.Connect((session) => {
      const current = sessions.Routed();
      if (!current || !session || session.id !== current.id || session.serverId !== current.serverId) return;
      const status = statusOf(session);
      const statusChanged = status !== lastStatus;
      const messagesChanged = session.messagesVersion !== lastMessagesVersion;
      lastStatus = status;
      lastMessagesVersion = session.messagesVersion;
      debug("sessions changed", { status, statusChanged, messagesChanged });
      if (status !== "idle") {
        invalidate();
        return;
      }
      if (statusChanged || messagesChanged) requestPrediction();
      syncGhost();
    }),
  );

  connections.push(
    composer.TextChanged.Connect(() => {
      notify();
      syncGhost();
    }),
  );

  connections.push(
    composer.FocusChanged.Connect(() => {
      notify();
      syncGhost();
    }),
  );

  // No `server` option: this subscribes to the window's active server, which is
  // what the Web host allows (remote plugins cannot subscribe across servers).
  connections.push(
    server.OnEvent("session.").Connect((event) => {
      const session = routed();
      if (!session || !event || !event.data) return;
      if (event.data.sessionID !== session.id) return;
      switch (event.type) {
        case "session.execution.started":
        case "session.compaction.started":
        case "session.revert.staged":
        case "session.revert.committed":
          debug(event.type);
          invalidate();
          return;
        case "session.revert.cleared":
        case "session.execution.succeeded":
        case "session.execution.interrupted":
        case "session.execution.failed":
        case "session.compaction.ended":
        case "session.idle":
          debug(event.type);
          requestPrediction();
          return;
        case "session.status": {
          const type = event.data.status && event.data.status.type;
          debug("session.status", type);
          if (type === "busy") invalidate();
          else if (type === "idle") requestPrediction();
          return;
        }
        case "session.deleted":
          invalidate();
          return;
      }
    }),
  );

  connections.push(
    ctx.Disposing.Connect(() => {
      dispose();
    }),
  );

  // The routed session may already be restored when the plugin mounts, so
  // RoutedChanged alone would miss the first prediction after a reload.
  if (options.predictOnOpen) requestPrediction();

  function dispose() {
    if (disposed) return;
    disposed = true;
    token += 1;
    busy = false;
    for (const connection of connections) {
      try {
        connection.Disconnect();
      } catch {}
    }
    connections.length = 0;
    state = { kind: "idle" };
    lastGhost = "";
    try {
      if (typeof composer.ClearGhostText === "function") composer.ClearGhostText();
    } catch {}
  }
}

module.exports = plugin.defineWindow((ctx) => {
  const { options, warnings } = normalizeOptions(ctx.options);
  debugOption = options.debug;
  if (warnings.length) {
    try {
      const toast = ctx.GetService("Toast");
      for (const warning of warnings) {
        toast.Show({ title: "Follow-up Suggestions", description: warning, variant: "default", duration: 6 });
      }
    } catch {}
  }
  createController(ctx, options);
});
