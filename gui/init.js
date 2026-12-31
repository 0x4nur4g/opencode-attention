// src/queue.ts
function successor(before, goneID, after) {
  const at = before.findIndex((item) => item.id === goneID);
  if (at < 0)
    return after[0]?.id ?? "";
  const alive = new Set(after.map((item) => item.id));
  const later = before.slice(at + 1).find((item) => alive.has(item.id));
  if (later !== undefined)
    return later.id;
  const earlier = before.slice(0, at).reverse().find((item) => alive.has(item.id));
  return earlier?.id ?? after[0]?.id ?? "";
}
function focusIndex(items, focusedID) {
  if (items.length === 0)
    return -1;
  const at = items.findIndex((item) => item.id === focusedID);
  return at >= 0 ? at : 0;
}
function displayOptionLabel(option, isRecommended) {
  return isRecommended ? option.replace(/\s*(?:\(recommended\)|\[recommended\])\s*$/i, "").replace(/\s+$/, "") : option;
}
var isRiskyOption = (option) => /^\s*(delete|drop|remove|purge|destroy|reset|force)\b/i.test(option) || /\b(remote|force|production|prod|irreversible)\b/i.test(option);

// src/chat.ts
var CHAT_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
var SHOWN_CHAT = 30;
var STARTER_PROMPTS = [
  "Explain simply",
  "What happens if I pick 1?",
  "Is this reversible?",
  "Check the code for this"
];
var chatOf = (messages, itemID) => messages.filter((m) => m.itemID === itemID);
var threadFor = (messages, itemID) => chatOf(messages, itemID).slice(-SHOWN_CHAT);

// src/gui/parse.ts
var isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var isNumber = (value) => typeof value === "number" && value === value && value !== Infinity && value !== -Infinity;
var isKind = (value) => value === "decision" || value === "approval" || value === "action" || value === "ack";
var isUrgency = (value) => value === "blocking" || value === "normal" || value === "low";
var isItemStatus = (value) => value === "open" || value === "answered" || value === "withdrawn";
var isChatStatus = (value) => value === "queued" || value === "thinking" || value === "answered" || value === "failed";
var stringArray = (value) => {
  if (!Array.isArray(value))
    return;
  const result = [];
  for (const entry of value) {
    if (typeof entry !== "string")
      return;
    result.push(entry);
  }
  return result;
};
function parseQueueItem(value) {
  if (!isRecord(value))
    return;
  const options = stringArray(value.options);
  if (typeof value.id !== "string" || typeof value.sessionID !== "string" || typeof value.rootSessionID !== "string" || !isKind(value.kind) || !isUrgency(value.urgency) || typeof value.title !== "string" || !isItemStatus(value.status) || !isNumber(value.createdAt) || !isNumber(value.updatedAt) || typeof value.allowCustom !== "boolean" || options === undefined) {
    return;
  }
  const item = {
    id: value.id,
    sessionID: value.sessionID,
    rootSessionID: value.rootSessionID,
    kind: value.kind,
    urgency: value.urgency,
    title: value.title,
    plainSummary: typeof value.plainSummary === "string" ? value.plainSummary : "",
    details: typeof value.details === "string" ? value.details : "",
    options,
    allowCustom: value.allowCustom,
    status: value.status,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt
  };
  if (typeof value.originAgent === "string")
    item.originAgent = value.originAgent;
  if (typeof value.projectID === "string")
    item.projectID = value.projectID;
  if (typeof value.directory === "string")
    item.directory = value.directory;
  if (typeof value.canonical === "string")
    item.canonical = value.canonical;
  if (typeof value.impact === "string")
    item.impact = value.impact;
  if (typeof value.reversible === "boolean")
    item.reversible = value.reversible;
  if (isNumber(value.recommended) && Math.floor(value.recommended) === value.recommended && value.recommended >= 0 && value.recommended < options.length) {
    item.recommended = value.recommended;
  }
  if (typeof value.defaultAction === "string")
    item.defaultAction = value.defaultAction;
  if (typeof value.autoCaptured === "boolean")
    item.autoCaptured = value.autoCaptured;
  if (isNumber(value.snoozedAt))
    item.snoozedAt = value.snoozedAt;
  if (typeof value.answer === "string")
    item.answer = value.answer;
  if (typeof value.answeredAt === "string")
    item.answeredAt = value.answeredAt;
  if (typeof value.closedFromChat === "boolean")
    item.closedFromChat = value.closedFromChat;
  if (typeof value.silentAck === "boolean")
    item.silentAck = value.silentAck;
  if (typeof value.withdrawnReason === "string")
    item.withdrawnReason = value.withdrawnReason;
  if (typeof value.withdrawnAt === "string")
    item.withdrawnAt = value.withdrawnAt;
  return item;
}
function parseChatMessage(value) {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.itemID !== "string" || typeof value.text !== "string" || !isNumber(value.at)) {
    return;
  }
  if (value.kind === "you" && isChatStatus(value.status)) {
    return {
      id: value.id,
      kind: "you",
      itemID: value.itemID,
      text: value.text,
      at: value.at,
      status: value.status,
      ...isNumber(value.since) ? { since: value.since } : {},
      ...typeof value.reason === "string" ? { reason: value.reason } : {},
      ...typeof value.resent === "boolean" ? { resent: value.resent } : {}
    };
  }
  if (value.kind === "assistant") {
    const checked = stringArray(value.checked);
    return {
      id: value.id,
      kind: "assistant",
      itemID: value.itemID,
      text: value.text,
      at: value.at,
      ...typeof value.replyTo === "string" ? { replyTo: value.replyTo } : {},
      ...typeof value.model === "string" ? { model: value.model } : {},
      ...isNumber(value.seconds) ? { seconds: value.seconds } : {},
      ...checked ? { checked } : {}
    };
  }
  if (value.kind === "sent" && typeof value.title === "string" && isNumber(value.count)) {
    return {
      id: value.id,
      kind: "sent",
      itemID: value.itemID,
      title: value.title,
      text: value.text,
      at: value.at,
      count: value.count,
      ...typeof value.silent === "boolean" ? { silent: value.silent } : {},
      ...typeof value.closedFromChat === "boolean" ? { closedFromChat: value.closedFromChat } : {}
    };
  }
  return;
}
function parsePendingClose(value) {
  if (!isRecord(value) || typeof value.token !== "string" || typeof value.itemID !== "string" || typeof value.decision !== "string" || typeof value.context !== "string" || !isNumber(value.dueAt)) {
    return;
  }
  return {
    token: value.token,
    itemID: value.itemID,
    decision: value.decision,
    context: value.context,
    dueAt: value.dueAt
  };
}
function parseOtherSession(value) {
  if (!isRecord(value) || typeof value.sessionID !== "string" || typeof value.title !== "string" || !isNumber(value.openCount) || !isNumber(value.blockingCount)) {
    return;
  }
  return {
    sessionID: value.sessionID,
    title: value.title,
    openCount: value.openCount,
    blockingCount: value.blockingCount,
    ...isNumber(value.lastActivityAt) ? { lastActivityAt: value.lastActivityAt } : {}
  };
}
function parseArray(value, parse) {
  if (!Array.isArray(value))
    return [];
  const result = [];
  for (const entry of value) {
    const parsed = parse(entry);
    if (parsed !== undefined)
      result.push(parsed);
  }
  return result;
}
function parsePause(value) {
  if (!isRecord(value) || !isNumber(value.until) || !isNumber(value.pausedAt) || !isNumber(value.durationMinutes)) {
    return null;
  }
  return {
    until: value.until,
    pausedAt: value.pausedAt,
    durationMinutes: value.durationMinutes,
    ...typeof value.reason === "string" ? { reason: value.reason } : {}
  };
}
var activePause = (snapshot, now) => snapshot?.pause && snapshot.pause.until > now ? snapshot.pause : undefined;
function parseSnapshot(value) {
  if (!isRecord(value) || typeof value.sessionID !== "string")
    return;
  const liveActivity = {};
  if (isRecord(value.liveActivity)) {
    for (const [id, activity] of Object.entries(value.liveActivity)) {
      if (typeof activity === "string")
        liveActivity[id] = activity;
    }
  }
  const pendingClose = value.pendingClose === null ? null : parsePendingClose(value.pendingClose) ?? null;
  return {
    sessionID: value.sessionID,
    open: parseArray(value.open, parseQueueItem),
    closed: parseArray(value.closed, parseQueueItem),
    chat: parseArray(value.chat, parseChatMessage),
    pendingClose,
    pause: parsePause(value.pause),
    liveActivity,
    otherSessions: parseArray(value.otherSessions, parseOtherSession),
    ...isNumber(value.staleOtherCount) ? { staleOtherCount: value.staleOtherCount } : {},
    now: isNumber(value.now) ? value.now : Date.now()
  };
}
function parseChangedEvent(value) {
  if (!isRecord(value) || typeof value.sessionID !== "string" || typeof value.reason !== "string") {
    return;
  }
  return {
    sessionID: value.sessionID,
    reason: value.reason,
    ...typeof value.itemID === "string" ? { itemID: value.itemID } : {},
    ...typeof value.title === "string" ? { title: value.title } : {},
    ...isUrgency(value.urgency) ? { urgency: value.urgency } : {},
    ...isKind(value.kind) ? { kind: value.kind } : {}
  };
}
var errorMessage = (error) => {
  if (isRecord(error)) {
    const msg = typeof error.message === "string" ? error.message : undefined;
    const type = typeof error.type === "string" ? error.type : undefined;
    if (msg && type && !msg.includes(type))
      return `${msg} (${type})`;
    if (msg)
      return msg;
    if (type)
      return type;
    try {
      return JSON.stringify(error);
    } catch {
      return "Unknown error";
    }
  }
  return String(error);
};

// src/gui/index.ts
var plugin = require("@opencode/plugin");
var ui = require("@opencode/ui");
var URGENCY_ORDER = ["blocking", "normal", "low"];
function setup(ctx) {
  const Server = ctx.GetService("Server");
  const Servers = ctx.GetService("Servers");
  const Sessions = ctx.GetService("Sessions");
  const Layout = ctx.GetService("Layout");
  const Tabs = ctx.GetService("Tabs");
  const Composer = ctx.GetService("Composer");
  const Toast = ctx.GetService("Toast");
  const Notifications = ctx.GetService("Notifications");
  const changed = ctx.CreateSignal();
  const customEditor = ctx.CreateEditor("");
  const chatEditor = ctx.CreateEditor("");
  const snapshots = new Map;
  const states = new Map;
  const routes = new Map;
  const snapshotServer = new Map;
  const refreshVersion = new Map;
  const refreshPromise = new Map;
  const trailing = new Set;
  const pauseExpiryDone = new Set;
  let activeRoute;
  let lastKnownSession;
  let disposed = false;
  let nowMs = Date.now();
  let tickId;
  let pollId;
  let lastPausePoll = 0;
  const optTrue = (name) => {
    const opts = ctx.options ?? {};
    return opts[name] !== false;
  };
  const pillSessionOnly = () => {
    const opts = ctx.options ?? {};
    return opts.composerPillScope === "session";
  };
  const fire = () => {
    if (!disposed)
      changed.Fire();
  };
  const stateFor = (sid) => {
    let st = states.get(sid);
    if (!st) {
      st = {
        view: "focus",
        focusID: "",
        tab: "decision",
        confirm: null,
        detailsOpen: {},
        busy: {},
        loading: false,
        error: ""
      };
      states.set(sid, st);
    }
    return st;
  };
  const toast = (desc, variant = "default", actions) => {
    try {
      const spec = {
        title: "Attention",
        description: desc,
        variant: variant === "warning" ? "default" : variant
      };
      if (actions && actions.length > 0)
        spec.actions = actions;
      Toast.Show(spec);
    } catch {}
  };
  const readRouted = () => {
    try {
      const s = Sessions.Routed();
      if (s)
        return { sessionID: s.id, directory: s.directory || undefined, server: s.serverId || undefined };
    } catch {}
    return;
  };
  const activeID = () => activeRoute?.sessionID ?? readRouted()?.sessionID ?? lastKnownSession?.sessionID;
  function noteSession(sessionID, directory) {
    if (!sessionID)
      return;
    let server;
    try {
      server = Servers.Current() ?? undefined;
    } catch {}
    const prev = routes.get(sessionID) ?? (lastKnownSession?.sessionID === sessionID ? lastKnownSession : undefined);
    lastKnownSession = {
      sessionID,
      directory: directory || prev?.directory,
      server: server ?? prev?.server
    };
    routes.set(sessionID, lastKnownSession);
  }
  const routeFor = (sid) => {
    const known = routes.get(sid);
    if (known)
      return known;
    if (sid === activeID()) {
      const r = activeRoute ?? readRouted();
      if (r)
        routes.set(sid, r);
      return r;
    }
    return;
  };
  const serverFor = (sid) => snapshotServer.get(sid) ?? routeFor(sid)?.server;
  async function rpcCall(method, input, sid) {
    const route = routeFor(sid);
    const opts = { timeout: 15 };
    if (route?.server)
      opts.server = route.server;
    else {
      try {
        const cur = Servers.Current();
        if (cur)
          opts.server = cur;
      } catch {}
    }
    if (route?.directory)
      opts.directory = route.directory;
    let res;
    try {
      res = await Server.RpcAsync("attention", method, input, opts);
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
    if (!res || res.ok !== true) {
      const err = res && typeof res.error === "string" && res.error || res && typeof res.text === "string" && res.text || "Request failed.";
      return { ok: false, error: err };
    }
    const body = res.json;
    let result = body;
    if (body && typeof body === "object") {
      if ("output" in body)
        result = body.output;
      else if (body.data && typeof body.data === "object" && "output" in body.data)
        result = body.data.output;
    }
    return { ok: true, result, server: typeof opts.server === "string" ? opts.server : undefined };
  }
  const resultFailed = (r) => {
    if (!r.ok)
      return r.error;
    if (r.result && typeof r.result === "object" && r.result.ok === false) {
      return typeof r.result.error === "string" ? r.result.error : "failed";
    }
    return;
  };
  function clearDrafts() {
    customEditor.SetText("");
    chatEditor.SetText("");
    for (const st of states.values())
      st.confirm = null;
  }
  function setFocus(sid, itemID) {
    const st = stateFor(sid);
    if (st.focusID === itemID)
      return;
    st.focusID = itemID;
    st.tab = "decision";
    st.confirm = null;
    if (sid === activeID()) {
      customEditor.SetText("");
      chatEditor.SetText("");
    }
  }
  const isCurrentTarget = (sid, itemID) => sid === activeID() && stateFor(sid).focusID === itemID;
  function maybeAutoClose(reqSid, snap) {
    if (!optTrue("autoCloseWhenEmpty"))
      return;
    const act = activeID();
    if (!act || reqSid !== act && snap.sessionID !== act)
      return;
    if (activePause(snap, Date.now()))
      return;
    let ps;
    try {
      ps = Layout.PanelState("main", act);
    } catch {
      return;
    }
    if (ps === "visible" || ps === "selected") {
      try {
        Layout.HidePanel("main", { sessionId: act });
      } catch {}
      try {
        Composer.Focus();
      } catch {}
    }
  }
  function applySnapshot(reqSid, snap) {
    const prev = snapshots.get(reqSid);
    snapshots.set(reqSid, snap);
    if (snap.sessionID !== reqSid)
      snapshots.set(snap.sessionID, snap);
    const st = stateFor(reqSid);
    const prevOpen = prev?.open ?? [];
    const fid = st.focusID;
    if (fid && prevOpen.some((i) => i.id === fid) && !snap.open.some((i) => i.id === fid)) {
      setFocus(reqSid, successor(prevOpen, fid, snap.open));
    } else if (!snap.open.some((i) => i.id === fid) && !snap.closed.some((i) => i.id === fid)) {
      setFocus(reqSid, snap.open[0]?.id ?? "");
    }
    if (prev && prev.open.length > 0 && snap.open.length === 0)
      maybeAutoClose(reqSid, snap);
  }
  const isWaiting = (snap) => !!snap && (snap.pendingClose !== null || snap.chat.some((m) => m.kind === "you" && (m.status === "queued" || m.status === "thinking")));
  function refresh(sid) {
    if (!sid || disposed)
      return Promise.resolve();
    const existing = refreshPromise.get(sid);
    if (existing) {
      trailing.add(sid);
      return existing;
    }
    const p = refreshLoop(sid);
    refreshPromise.set(sid, p);
    const done = () => {
      if (refreshPromise.get(sid) === p)
        refreshPromise.delete(sid);
    };
    p.then(done, done);
    return p;
  }
  async function refreshLoop(sid) {
    const st = stateFor(sid);
    if (!snapshots.has(sid) && !st.error)
      st.loading = true;
    let again = true;
    try {
      while (again && !disposed) {
        again = false;
        trailing.delete(sid);
        const ver = (refreshVersion.get(sid) ?? 0) + 1;
        refreshVersion.set(sid, ver);
        const r = await rpcCall("snapshot", { sessionID: sid }, sid);
        if (disposed || ver !== refreshVersion.get(sid)) {
          again = trailing.has(sid);
          continue;
        }
        if (!r.ok) {
          if (!snapshots.has(sid))
            st.error = r.error ?? "Could not load this session.";
        } else {
          const snap = parseSnapshot(r.result);
          if (snap) {
            st.error = "";
            if (r.server) {
              snapshotServer.set(sid, r.server);
              snapshotServer.set(snap.sessionID, r.server);
            }
            applySnapshot(sid, snap);
          } else if (!snapshots.has(sid)) {
            st.error = "Could not load this session.";
          }
        }
        if (trailing.has(sid))
          again = true;
      }
    } finally {
      st.loading = false;
      syncTimers();
      fire();
    }
  }
  function tickLogic() {
    const act = activeID();
    if (!act)
      return;
    const snap = snapshots.get(act);
    if (!snap?.pause)
      return;
    const now = Date.now();
    if (snap.pause.until <= now) {
      const key = `${act}:${snap.pause.until}`;
      if (!pauseExpiryDone.has(key)) {
        pauseExpiryDone.add(key);
        refresh(act);
      }
    } else if (now - lastPausePoll >= 15000) {
      lastPausePoll = now;
      refresh(act);
    }
  }
  function syncTimers() {
    if (disposed)
      return;
    const act = activeID();
    const snap = act ? snapshots.get(act) : undefined;
    const waiting = isWaiting(snap);
    const paused = snap ? !!activePause(snap, Date.now()) : false;
    if ((waiting || paused) && tickId === undefined) {
      tickId = setInterval(() => {
        nowMs = Date.now();
        tickLogic();
        fire();
      }, 1000);
      lastPausePoll = Date.now();
    } else if (!waiting && !paused && tickId !== undefined) {
      clearInterval(tickId);
      tickId = undefined;
      lastPausePoll = 0;
    }
    if (waiting && pollId === undefined) {
      pollId = setInterval(() => {
        const a = activeID();
        if (a)
          refresh(a);
      }, 2500);
    } else if (!waiting && pollId !== undefined) {
      clearInterval(pollId);
      pollId = undefined;
    }
  }
  async function runBusy(sid, itemID, fn) {
    const st = stateFor(sid);
    if (st.busy[itemID])
      return;
    st.busy[itemID] = true;
    fire();
    try {
      await fn();
    } finally {
      delete st.busy[itemID];
      fire();
    }
  }
  async function answerFlow(sid, item, answer, typed, force) {
    const st = stateFor(sid);
    const itemID = item.id;
    if (!force && !typed && (isRiskyOption(answer) || item.reversible === false)) {
      st.confirm = { itemID, answer, typed };
      fire();
      return;
    }
    await runBusy(sid, itemID, async () => {
      const r = await rpcCall("answer", { sessionID: sid, itemID, answer, typed }, sid);
      const failed = resultFailed(r);
      if (failed !== undefined) {
        toast(typeof r.result?.error === "string" ? r.result.error : failed === "failed" ? "Answer failed." : failed, "error");
      } else {
        if (st.confirm?.itemID === itemID)
          st.confirm = null;
        if (typed && isCurrentTarget(sid, itemID) && customEditor.Text().trim() === answer) {
          customEditor.SetText("");
        }
        if (r.result?.silent === true)
          toast("Acknowledged silently.", "success");
      }
      refresh(sid);
    });
  }
  async function simpleAction(sid, busyID, label, call) {
    let succeeded = false;
    await runBusy(sid, busyID, async () => {
      const r = await call();
      const failed = resultFailed(r);
      if (failed !== undefined) {
        toast(typeof r.result?.error === "string" ? r.result.error : failed === "failed" ? `${label} failed.` : failed, "error");
      } else {
        succeeded = true;
      }
      refresh(sid);
    });
    return succeeded;
  }
  async function sendChatFlow(sid, itemID, text, explainSimply) {
    const clean = text.trim();
    if (!clean)
      return;
    stateFor(sid).tab = "discuss";
    fire();
    await runBusy(sid, itemID, async () => {
      const input = { sessionID: sid, itemID, text: clean };
      if (explainSimply)
        input.explainSimply = true;
      const r = await rpcCall("sendChat", input, sid);
      const failed = resultFailed(r);
      if (failed !== undefined) {
        toast(typeof r.result?.error === "string" ? r.result.error : failed === "failed" ? "Send message failed." : failed, "error");
      } else if (isCurrentTarget(sid, itemID) && chatEditor.Text().trim() === clean) {
        chatEditor.SetText("");
      }
      refresh(sid);
    });
  }
  async function pauseFlow(sid, action) {
    await runBusy(sid, "__pause", async () => {
      const failMsg = action === "pause" ? "Pause failed." : "Resume failed.";
      const r = await rpcCall("pause", { sessionID: sid, action }, sid);
      if (!r.ok) {
        toast(failMsg, "error");
      } else if (r.result?.ok === false) {
        toast(typeof r.result.message === "string" ? r.result.message : failMsg, "error");
      } else if (typeof r.result?.message === "string") {
        toast(r.result.message, "success");
      } else {
        toast(failMsg, "error");
      }
      refresh(sid);
    });
  }
  async function batchAckFlow(sid) {
    await runBusy(sid, "__batch", async () => {
      const r = await rpcCall("batchAck", { sessionID: sid }, sid);
      if (!r.ok || !r.result || typeof r.result.acked !== "number") {
        toast("Batch acknowledgment failed.", "error");
      } else {
        const errors = Array.isArray(r.result.errors) ? r.result.errors : [];
        if (errors.length > 0)
          toast(`Acknowledged ${r.result.acked}; ${errors.length} item(s) failed.`, "warning");
        else
          toast(`Acknowledged ${r.result.acked} safe FYI item(s).`, "success");
      }
      refresh(sid);
    });
  }
  async function clearStaleFlow(sid) {
    await runBusy(sid, "__clearStale", async () => {
      const r = await rpcCall("clearStale", { sessionID: sid }, sid);
      if (!r.ok || !r.result || typeof r.result.cleared !== "number") {
        toast("Could not clear stale items.", "error");
      } else if (r.result.cleared > 0) {
        toast(`Cleared ${r.result.cleared} stale item(s).`, "success");
      } else {
        toast("No stale items to clear.", "success");
      }
      refresh(sid);
    });
  }
  const currentItem = (sid, snap) => {
    if (!snap)
      return;
    const fid = stateFor(sid).focusID;
    if (fid) {
      const direct = snap.open.find((i) => i.id === fid) ?? snap.closed.find((i) => i.id === fid);
      if (direct)
        return direct;
    }
    return snap.open[0];
  };
  const submitCustom = (sid, item) => {
    if (!item.allowCustom)
      return;
    const text = customEditor.Text().trim();
    if (text)
      answerFlow(sid, item, text, true, false);
  };
  const submitChat = (sid, item) => {
    const text = chatEditor.Text().trim();
    if (text)
      sendChatFlow(sid, item.id, text, false);
  };
  customEditor.Changed.Connect(() => fire());
  chatEditor.Changed.Connect(() => fire());
  customEditor.Submitted.Connect((text) => {
    const act = activeID();
    if (!act)
      return;
    const item = currentItem(act, snapshots.get(act));
    if (item?.status === "open" && item.allowCustom) {
      const t = (text || customEditor.Text()).trim();
      if (t)
        answerFlow(act, item, t, true, false);
    }
  });
  chatEditor.Submitted.Connect((text) => {
    const act = activeID();
    if (!act)
      return;
    const item = currentItem(act, snapshots.get(act));
    if (item?.status === "open") {
      const t = (text || chatEditor.Text()).trim();
      if (t)
        sendChatFlow(act, item.id, t, false);
    }
  });
  function onAttentionEvent(ev) {
    if (disposed)
      return;
    let data = ev?.data;
    if (data && typeof data === "object" && data.sessionID == null && data.data)
      data = data.data;
    if (!data || typeof data !== "object")
      data = ev;
    const parsed = parseChangedEvent(data);
    if (!parsed)
      return;
    const act = activeID();
    const actSnap = act ? snapshots.get(act) : undefined;
    const isActive = !!act && (parsed.sessionID === act || parsed.sessionID === actSnap?.sessionID);
    if (parsed.reason === "posted" && isActive && act) {
      const msg = parsed.title ?? "A new item needs your attention.";
      const server = (typeof ev?.serverId === "string" ? ev.serverId : undefined) ?? serverFor(act);
      const openArrival = () => {
        if (disposed)
          return;
        if (activeID() !== act) {
          try {
            Tabs.Open({ sessionId: act, server });
          } catch {}
        }
        if (parsed.itemID)
          setFocus(act, parsed.itemID);
        stateFor(act).view = "focus";
        try {
          Layout.OpenPanel("main", { sessionId: act });
        } catch {}
        const snap = snapshots.get(act);
        if (!snap || parsed.itemID && !snap.open.some((i) => i.id === parsed.itemID) && !snap.closed.some((i) => i.id === parsed.itemID)) {
          refresh(act);
        }
        fire();
      };
      toast(msg, parsed.urgency === "blocking" ? "error" : "warning", [
        { label: "Open", variant: "primary", run: openArrival }
      ]);
      if (optTrue("notifyOnArrival")) {
        try {
          Notifications.Notify({
            title: "Attention",
            body: msg,
            sessionId: act,
            server,
            id: parsed.itemID ? `attention:${parsed.sessionID}:${parsed.itemID}` : `attention:${parsed.sessionID}`,
            onClick: openArrival
          });
        } catch {}
      }
      if (optTrue("autoOpenPanel")) {
        try {
          Layout.OpenPanel("main", { sessionId: act, background: true });
        } catch {}
      }
    }
    if (act)
      refresh(act);
    if (parsed.sessionID !== act && snapshots.has(parsed.sessionID))
      refresh(parsed.sessionID);
  }
  try {
    Server.OnEvent("rpc.attention.changed").Connect((e) => onAttentionEvent(e));
  } catch {}
  try {
    Sessions.RoutedChanged.Connect((s) => {
      if (s) {
        activeRoute = { sessionID: s.id, directory: s.directory || undefined, server: s.serverId || undefined };
        routes.set(s.id, activeRoute);
        refresh(s.id);
      } else {
        activeRoute = undefined;
        lastKnownSession = undefined;
      }
      clearDrafts();
      syncTimers();
      fire();
    });
  } catch {}
  if (!activeRoute) {
    const initial = readRouted();
    if (initial) {
      activeRoute = initial;
      routes.set(initial.sessionID, initial);
      refresh(initial.sessionID);
    }
  }
  try {
    Server.Connected.Connect(() => {
      const act = activeID();
      if (act)
        refresh(act);
    });
  } catch {}
  ctx.Disposing.Connect(() => {
    disposed = true;
    if (tickId !== undefined)
      clearInterval(tickId);
    if (pollId !== undefined)
      clearInterval(pollId);
    tickId = undefined;
    pollId = undefined;
  });
  const kindLabel = (kind) => kind.toUpperCase();
  const urgencyColor = (u) => u === "blocking" ? "status-danger" : u === "normal" ? "status-warning" : "text-muted";
  const softBreak = (str) => str.replace(/\S{28,}/g, (tok) => {
    let out = "";
    let count = 0;
    for (let i = 0;i < tok.length; ) {
      const ch = String.fromCodePoint(tok.codePointAt(i) ?? 0);
      out += ch;
      count += 1;
      i += ch.length;
      if (count % 28 === 0 && i < tok.length)
        out += " ";
    }
    return out;
  });
  const text = (s, color = "text-base", weight, size = 13) => ui.text(softBreak(s), { size, weight, color, wrap: true, shrink: true, minW: 0 });
  const btn = (label, onPress, opts) => ui.button({ text: label, size: "small", variant: "neutral", ...opts, onPress });
  const cardRow = (key, gutter, label, onPress, opts) => ui.row({
    key,
    w: "full",
    fill: opts?.fill ?? "surface-1",
    hover: "surface-hover",
    press: "surface-press",
    radius: 8,
    px: 10,
    py: 8,
    gap: 8,
    align: "start",
    disabled: opts?.disabled,
    onPress,
    role: "button",
    focusable: true,
    label,
    cursor: "pointer",
    opacity: opts?.disabled ? 0.55 : undefined
  }, [
    ...gutter ? [ui.text(gutter, { size: 13, color: opts?.gutterColor ?? "text-muted", w: 46, minW: 46, shrink: false })] : [],
    ui.text(softBreak(label), {
      size: 13,
      weight: opts?.labelWeight,
      color: opts?.labelColor ?? "text-base",
      wrap: true,
      grow: 1,
      minW: 0,
      shrink: true
    })
  ]);
  function moveFocus(sid, dir) {
    const snap = snapshots.get(sid);
    if (!snap || snap.open.length === 0)
      return;
    const items = snap.open;
    const cur = items.findIndex((i) => i.id === stateFor(sid).focusID);
    const nextIdx = cur < 0 ? 0 : (cur + dir + items.length) % items.length;
    const next = items[nextIdx];
    if (next) {
      setFocus(sid, next.id);
      fire();
    }
  }
  function threadBusy(snap, itemID) {
    return threadFor(snap.chat, itemID).some((m) => m.kind === "you" && (m.status === "queued" || m.status === "thinking"));
  }
  function youStatus(m, snap) {
    if (m.status === "queued")
      return "Queued";
    if (m.status === "thinking") {
      const elapsed = Math.max(0, Math.floor((nowMs - (m.since ?? m.at)) / 1000));
      return `Thinking · ${elapsed}s · ${snap.liveActivity[m.id] ?? "working"}`;
    }
    if (m.status === "failed")
      return `Failed: ${m.reason ?? "Unknown error"}`;
    return "Answered";
  }
  function threadNode(sid, snap, m) {
    const st = stateFor(sid);
    const busyChat = !!st.busy[m.itemID];
    if (m.kind === "you") {
      const nodes = [
        ui.row({ gap: 8, align: "center", wrap: true }, [
          text("You", "status-success", "bold"),
          text(youStatus(m, snap), m.status === "failed" ? "status-danger" : "text-muted"),
          ...m.status === "queued" || m.status === "thinking" ? [
            btn("Cancel", () => {
              const itemID = m.itemID;
              const messageID = m.id;
              simpleAction(sid, itemID, "Cancel reply", () => rpcCall("cancelChat", { sessionID: sid, itemID, messageID }, sid));
            }, { variant: "ghost", disabled: busyChat })
          ] : [],
          ...m.status === "failed" ? [
            btn("Retry", () => {
              const itemID = m.itemID;
              const messageID = m.id;
              simpleAction(sid, itemID, "Retry", () => rpcCall("retryChat", { sessionID: sid, messageID }, sid));
            }, { variant: "ghost", disabled: busyChat }),
            btn("Delete", () => {
              const itemID = m.itemID;
              const messageID = m.id;
              simpleAction(sid, itemID, "Cancel reply", () => rpcCall("cancelChat", { sessionID: sid, itemID, messageID }, sid));
            }, { variant: "ghost", disabled: busyChat })
          ] : []
        ]),
        text(m.text)
      ];
      return ui.col({ key: m.id, w: "full", fill: "surface-1", radius: 8, px: 10, py: 6, gap: 4 }, nodes);
    }
    if (m.kind === "assistant") {
      const head = "Discuss" + (m.model ? ` · ${m.model}` : "") + (typeof m.seconds === "number" ? ` · ${m.seconds.toFixed(1)}s` : "");
      const nodes = [text(head, "text-interactive", "bold")];
      if (m.checked && m.checked.length > 0)
        nodes.push(text(`Checked: ${m.checked.join(" · ")}`, "text-muted", undefined, 12));
      nodes.push(ui.markdown({ source: m.text, w: "full", minW: 0, shrink: true }));
      return ui.col({ key: m.id, w: "full", fill: "surface-1", radius: 8, px: 10, py: 6, gap: 4 }, nodes);
    }
    const head = `Sent to session · ${m.silent ? "silent acknowledgment" : `${m.count} chat message${m.count === 1 ? "" : "s"}`}`;
    return ui.col({ key: m.id, w: "full", fill: "surface-1", radius: 8, px: 10, py: 6, gap: 4 }, [
      text(head, "status-success", "bold"),
      text(m.text, "text-muted")
    ]);
  }
  function decisionNodes(sid, snap, item) {
    const st = stateFor(sid);
    const isOpen = item.status === "open";
    const busyItem = !!st.busy[item.id];
    const nodes = [];
    if (item.plainSummary.trim() !== "" && item.plainSummary.trim() !== item.title.trim()) {
      nodes.push(text(item.plainSummary, "text-muted"));
    }
    if (item.impact) {
      nodes.push(ui.rich([
        { text: "Impact: ", color: "status-warning" },
        { text: softBreak(item.impact), color: "text-muted" }
      ], { size: 13, wrap: true }));
    }
    if (item.defaultAction)
      nodes.push(text(`While waiting: ${item.defaultAction}`, "text-faint"));
    if (item.reversible === false) {
      nodes.push(text("Irreversible · Confirm carefully before choosing.", "status-danger"));
    }
    if (!isOpen) {
      nodes.push(text(`Closed: ${item.answer ?? item.withdrawnReason ?? "No answer"}${item.silentAck ? " (silent)" : ""}`, "status-success"));
    }
    if (isOpen) {
      const confirm = st.confirm?.itemID === item.id ? st.confirm : null;
      if (confirm) {
        const cNodes = [
          text("Confirm action", "status-danger", "bold"),
          text(`Choice: ${confirm.answer}`)
        ];
        if (item.impact)
          cNodes.push(ui.rich([{ text: "Impact: ", color: "status-warning" }, { text: softBreak(item.impact), color: "text-muted" }], { size: 13, wrap: true }));
        cNodes.push(ui.row({ gap: 8, align: "center", wrap: true, w: "full" }, [
          btn("Confirm", () => {
            const ans = confirm.answer;
            const typedFlag = confirm.typed;
            answerFlow(sid, item, ans, typedFlag, true);
          }, { variant: "danger", disabled: busyItem }),
          btn("Cancel", () => {
            st.confirm = null;
            fire();
          }, { variant: "ghost" })
        ]));
        nodes.push(ui.col({ key: "confirm", w: "full", fill: "status-danger-bg", radius: 8, px: 10, py: 8, gap: 6 }, cNodes));
      } else {
        if (item.kind === "ack") {
          const ackAnswer = item.options[0] ?? "Acknowledge";
          const ackLabel = displayOptionLabel(ackAnswer, item.recommended === 0);
          nodes.push(cardRow("ack", "[a]", `${ackLabel} (silent)`, () => void answerFlow(sid, item, ackAnswer, false, false), {
            disabled: busyItem,
            fill: "accent-subtle",
            gutterColor: "accent",
            labelWeight: "semibold"
          }));
        }
        item.options.forEach((option, idx) => {
          const recommended = item.recommended === idx;
          if (item.kind === "ack" && idx === 0 && displayOptionLabel(option, recommended).trim().toLowerCase() === "acknowledge") {
            return;
          }
          const risky = isRiskyOption(option);
          nodes.push(cardRow(`opt-${idx}`, `[${idx + 1}]${recommended ? " ★" : risky ? " !" : ""}`, displayOptionLabel(option, recommended), () => void answerFlow(sid, item, option, false, false), {
            disabled: busyItem,
            fill: recommended ? "accent-subtle" : undefined,
            gutterColor: recommended ? "accent" : risky ? "status-warning" : "text-muted",
            labelColor: risky && !recommended ? "status-warning" : "text-base",
            labelWeight: recommended ? "semibold" : undefined
          }));
        });
        if (item.allowCustom) {
          nodes.push(text(item.kind === "ack" ? "Add comment / override" : "Type another answer", "text-muted", undefined, 12));
          nodes.push(ui.row({ key: "custom-row", gap: 8, align: "center", w: "full" }, [
            ui.field({
              key: "custom-field",
              editor: customEditor,
              placeholder: "Type your decision or comment",
              grow: 1,
              minW: 0
            }),
            btn("Send", () => submitCustom(sid, item), {
              key: "custom-send",
              variant: "submit",
              shrink: false,
              disabled: customEditor.Text().trim() === "" || busyItem
            })
          ]));
        }
      }
    }
    if (item.details.trim() !== "") {
      nodes.push(ui.collapsible({
        key: "details",
        title: "Details",
        open: !!st.detailsOpen[item.id],
        onToggle: (e) => {
          st.detailsOpen[item.id] = e?.open === true;
          fire();
        }
      }, [ui.markdown({ source: item.details, w: "full", minW: 0, shrink: true })]));
    }
    return nodes;
  }
  function composerNode(sid, item) {
    const st = stateFor(sid);
    return ui.row({ key: "chat-composer", gap: 8, align: "center", w: "full" }, [
      ui.field({
        key: "chat-field",
        editor: chatEditor,
        placeholder: "Ask, refine, or add context…",
        grow: 1,
        minW: 0
      }),
      btn("Send", () => submitChat(sid, item), {
        key: "chat-send",
        variant: "submit",
        shrink: false,
        disabled: chatEditor.Text().trim() === "" || !!st.busy[item.id]
      })
    ]);
  }
  function discussNodes(sid, snap, item) {
    const st = stateFor(sid);
    const isOpen = item.status === "open";
    const thread = threadFor(snap.chat, item.id);
    const inner = [];
    if (thread.length === 0 && isOpen) {
      inner.push(text("Read-only · separate from main chat", "text-faint", undefined, 12));
      const busyReply = threadBusy(snap, item.id);
      inner.push(ui.row({ gap: 6, wrap: true, w: "full" }, [
        ...STARTER_PROMPTS.map((starter, idx) => btn(starter, () => {
          if (idx === 0) {
            if (busyReply)
              return;
            sendChatFlow(sid, item.id, starter, true);
          } else {
            sendChatFlow(sid, item.id, starter, false);
          }
        }, { key: `starter-${idx}`, variant: idx === 0 ? "primary" : "neutral", disabled: !!st.busy[item.id] }))
      ]));
    }
    for (const m of thread)
      inner.push(threadNode(sid, snap, m));
    const scrollCol = ui.col({ key: "discuss-scroll", w: "full", grow: 1, minW: 0, minH: 0, scrollY: true, stickBottom: true, px: 2, py: 4, gap: 8 }, inner);
    if (!isOpen)
      return scrollCol;
    return ui.col({ key: "discuss-wrap", w: "full", grow: 1, minH: 0, gap: 8 }, [scrollCol, composerNode(sid, item)]);
  }
  function focusBody(sid, snap) {
    const st = stateFor(sid);
    const item = currentItem(sid, snap);
    if (!item) {
      const nodes = [text("You're all caught up", "status-success", "bold"), text("No open items waiting on you in this session.", "text-muted")];
      if (snap.closed.length > 0) {
        nodes.push(btn(`View ${snap.closed.length} closed item(s)`, () => {
          stateFor(sid).view = "inbox";
          fire();
        }, { variant: "ghost", w: "full" }));
      }
      const others = snap.otherSessions.filter((o) => o.openCount > 0);
      for (const other of others.slice(0, 5)) {
        const osid = other.sessionID;
        nodes.push(cardRow(`empty-other-${osid}`, "", `→ ${other.title} (${other.openCount} open${other.blockingCount > 0 ? `, ${other.blockingCount} blocking` : ""})`, () => {
          try {
            Tabs.Open({ sessionId: osid, server: serverFor(sid) });
          } catch {}
        }));
      }
      if (others.length > 5) {
        nodes.push(btn(`View all ${others.length} in Inbox`, () => {
          stateFor(sid).view = "inbox";
          fire();
        }, { variant: "ghost", w: "full" }));
      }
      const stale = snap.staleOtherCount ?? 0;
      if (stale > 0) {
        nodes.push(btn(`Clear ${stale} stale`, () => void clearStaleFlow(sid), { variant: "ghost", w: "full" }));
      }
      return ui.col({ key: "empty", w: "full", grow: 1, minH: 0, px: 4, py: 16, gap: 8 }, nodes);
    }
    const isOpen = item.status === "open";
    const busyItem = !!st.busy[item.id];
    const thread = threadFor(snap.chat, item.id);
    const discussLabel = `Discuss${thread.length > 0 ? ` (${thread.length})` : ""}${threadBusy(snap, item.id) ? " · …" : ""}`;
    const tagParts = [
      { text: item.urgency.toUpperCase(), color: urgencyColor(item.urgency), bold: true },
      { text: ` · ${kindLabel(item.kind)}`, color: "text-muted" }
    ];
    if (item.autoCaptured)
      tagParts.push({ text: " · auto", color: "text-faint" });
    if (item.originAgent)
      tagParts.push({ text: ` [subagent: ${softBreak(item.originAgent)}]`, color: "text-muted" });
    if (item.snoozedAt !== undefined && isOpen)
      tagParts.push({ text: " [snoozed]", color: "text-muted" });
    const actionNodes = [];
    if (isOpen) {
      const itemID = item.id;
      const prevOpen = snap.open.slice();
      actionNodes.push(btn("Snooze", () => void (async () => {
        const ok = await simpleAction(sid, itemID, "Snooze", () => rpcCall("snooze", { sessionID: sid, itemID }, sid));
        if (ok) {
          const nowSnap = snapshots.get(sid);
          if (nowSnap) {
            const remaining = nowSnap.open.filter((i) => i.id !== itemID);
            if (remaining.length > 0)
              setFocus(sid, successor(prevOpen, itemID, remaining));
          }
        }
      })(), { variant: "ghost", disabled: busyItem }));
      actionNodes.push(btn("Dismiss", () => void simpleAction(sid, itemID, "Dismiss", () => rpcCall("dismiss", { sessionID: sid, itemID }, sid)), {
        variant: "ghost",
        disabled: busyItem
      }));
    } else {
      actionNodes.push(btn("← Back", () => {
        setFocus(sid, snap.open[0]?.id ?? "");
        fire();
      }, { variant: "ghost" }));
    }
    const pending = snap.pendingClose && snap.pendingClose.itemID === item.id ? snap.pendingClose : undefined;
    const pendingSecs = pending ? Math.max(0, Math.ceil((pending.dueAt - nowMs) / 1000)) : 0;
    const tabBody = st.tab === "discuss" ? discussNodes(sid, snap, item) : ui.col({ key: "decision-scroll", w: "full", grow: 1, minW: 0, minH: 0, scrollY: true, px: 2, py: 4 }, [
      ui.col({ w: "full", gap: 8 }, decisionNodes(sid, snap, item))
    ]);
    return ui.col({ key: "focus", w: "full", grow: 1, minH: 0, gap: 6 }, [
      ui.rich(tagParts, { size: 12, wrap: true, shrink: true, minW: 0 }),
      text(item.title, "text-base", "bold", 14),
      ui.row({ gap: 8, align: "center", w: "full", wrap: true }, [
        ui.segmented({
          key: "tabs",
          shrink: true,
          minW: 0,
          items: [
            { id: "decision", label: "Decision" },
            { id: "discuss", label: discussLabel }
          ],
          value: st.tab,
          showLabels: true,
          grow: 1,
          onChange: (e) => {
            stateFor(sid).tab = e?.value === "discuss" ? "discuss" : "decision";
            fire();
          }
        }),
        ...actionNodes
      ]),
      ...pending ? [
        ui.row({ key: "pending-close", gap: 8, align: "center", w: "full", wrap: true }, [
          ui.text(softBreak(`Closing: ${pending.decision} · ${pendingSecs}s`), {
            size: 13,
            color: "status-warning",
            wrap: true,
            grow: 1,
            minW: 0,
            shrink: true
          }),
          btn("Undo", () => void simpleAction(sid, "__undo", "Undo close", () => rpcCall("undoClose", { sessionID: sid }, sid)), {
            variant: "ghost",
            disabled: !!st.busy["__undo"]
          })
        ])
      ] : [],
      tabBody,
      ...isOpen && st.tab === "decision" ? [composerNode(sid, item)] : []
    ]);
  }
  function inboxBody(sid, snap) {
    const st = stateFor(sid);
    const nodes = [];
    const safeCount = snap.open.filter((i) => i.kind === "ack" && i.reversible !== false).length;
    if (safeCount > 0) {
      nodes.push(btn(`Acknowledge all safe (${safeCount})`, () => void batchAckFlow(sid), {
        key: "batch-ack",
        variant: "primary",
        w: "full",
        disabled: !!st.busy["__batch"]
      }));
    }
    if (snap.open.length === 0) {
      nodes.push(text("No open items in this session.", "text-muted"));
    } else {
      for (const urg of URGENCY_ORDER) {
        const group = snap.open.filter((i) => i.urgency === urg);
        if (group.length === 0)
          continue;
        nodes.push(text(urg.toUpperCase(), urgencyColor(urg), "bold", 12));
        for (const item of group) {
          const thread = threadFor(snap.chat, item.id);
          const chatCount = thread.length;
          const replying = thread.some((m) => m.kind === "you" && (m.status === "queued" || m.status === "thinking"));
          const label = `${kindLabel(item.kind)} · ${item.title}${item.snoozedAt !== undefined ? " [snoozed]" : ""}${chatCount > 0 ? ` · ${chatCount} chat` : ""}${replying ? " · replying…" : ""}`;
          const itemID = item.id;
          nodes.push(cardRow(`inbox-${item.id}`, "", label, () => {
            setFocus(sid, itemID);
            stateFor(sid).view = "focus";
            fire();
          }));
        }
      }
    }
    const others = snap.otherSessions.filter((o) => o.openCount > 0);
    if (others.length > 0) {
      nodes.push(text("Other sessions", "text-muted", "bold", 12));
      for (const other of others) {
        const osid = other.sessionID;
        nodes.push(cardRow(`other-${other.sessionID}`, "", `${other.title} · ${other.openCount} open${other.blockingCount > 0 ? ` · ${other.blockingCount} blocking` : ""}`, () => {
          try {
            Tabs.Open({ sessionId: osid, server: serverFor(sid) });
          } catch {}
        }));
      }
    }
    const stale = snap.staleOtherCount ?? 0;
    if (stale > 0) {
      nodes.push(btn(`Clear ${stale} stale`, () => void clearStaleFlow(sid), { key: "clear-stale", variant: "ghost", w: "full" }));
    }
    if (snap.closed.length > 0) {
      nodes.push(text("Closed in this session", "text-muted", "bold", 12));
      for (const item of snap.closed) {
        const itemID = item.id;
        nodes.push(cardRow(`closed-${item.id}`, "", `✓ ${kindLabel(item.kind)} · ${item.title} → ${item.answer ?? item.withdrawnReason ?? "No answer"}`, () => {
          setFocus(sid, itemID);
          stateFor(sid).view = "focus";
          fire();
        }));
      }
    }
    return ui.col({ key: "inbox", w: "full", grow: 1, minW: 0, minH: 0, scrollY: true, px: 2, py: 4 }, [
      ui.col({ w: "full", gap: 8 }, nodes)
    ]);
  }
  function renderPanel(_view, props) {
    changed.Version();
    const sid = props.sessionId;
    noteSession(sid, props.directory);
    if (!sid) {
      return ui.col({ w: "full", px: 12, py: 10 }, [text("Open a session to view its attention queue.", "text-muted")]);
    }
    const st = stateFor(sid);
    const snap = snapshots.get(sid);
    if (!snap) {
      if (st.error) {
        return ui.col({ w: "full", px: 12, py: 10, gap: 8 }, [
          text("Could not load this session.", "status-danger"),
          btn("Try again", () => {
            st.error = "";
            st.loading = false;
            refresh(sid);
            fire();
          }, { variant: "primary" })
        ]);
      }
      if (!st.loading)
        refresh(sid);
      return ui.col({ w: "full", px: 12, py: 10, gap: 8 }, [
        text("Attention", "text-base", "bold", 14),
        text("Loading Attention…", "text-muted")
      ]);
    }
    const openCount = snap.open.length;
    const blockingCount = snap.open.filter((i) => i.urgency === "blocking").length;
    const headerParts = [{ text: "Attention", bold: true, color: "text-strong" }];
    headerParts.push({ text: ` · ${openCount} open`, color: "text-muted" });
    if (blockingCount > 0)
      headerParts.push({ text: ` · ${blockingCount} blocking`, color: "status-danger" });
    const headerRow = [ui.rich(headerParts, { size: 13, wrap: true, shrink: true, minW: 0 })];
    if (st.view === "focus" && openCount > 1) {
      const idx = focusIndex(snap.open, st.focusID);
      headerRow.push(ui.spacer({ grow: 1 }));
      headerRow.push(btn("◂", () => moveFocus(sid, -1), { key: "pager-prev", variant: "ghost" }), text(`${idx + 1}/${openCount}`, "text-muted"), btn("▸", () => moveFocus(sid, 1), { key: "pager-next", variant: "ghost" }));
    }
    const pause = activePause(snap, nowMs);
    const body = [
      ui.row({ key: "header", gap: 8, align: "center", w: "full", wrap: true }, headerRow),
      ui.segmented({
        key: "view-switch",
        shrink: true,
        minW: 0,
        items: [
          { id: "focus", label: "Focus" },
          { id: "inbox", label: "Inbox" }
        ],
        value: st.view,
        showLabels: true,
        w: "full",
        onChange: (e) => {
          stateFor(sid).view = e?.value === "inbox" ? "inbox" : "focus";
          fire();
        }
      })
    ];
    if (pause) {
      const mins = Math.max(0, Math.ceil((pause.until - nowMs) / 60000));
      const pauseNodes = [text(`⏸ Paused · ${mins}m left`, "status-warning", "bold")];
      if (pause.reason)
        pauseNodes.push(text(pause.reason, "text-muted"));
      pauseNodes.push(ui.spacer({ grow: 1 }));
      pauseNodes.push(btn("Resume", () => void pauseFlow(sid, "resume"), { variant: "primary" }));
      body.push(ui.row({ key: "pause-banner", w: "full", fill: "status-warning-bg", radius: 8, px: 10, py: 6, gap: 8, align: "center", wrap: true }, pauseNodes));
    }
    body.push(st.view === "inbox" ? inboxBody(sid, snap) : focusBody(sid, snap));
    return ui.col({ key: "panel-root", w: "full", h: "full", px: 12, py: 10, gap: 8 }, body);
  }
  ctx.AddPanel({
    id: "main",
    title: "Attention",
    icon: "notifications",
    width: 440,
    onFocus: (props) => {
      if (props.sessionId)
        refresh(props.sessionId);
    },
    render: (view, props) => renderPanel(view, props)
  });
  ctx.AddComposerPill({
    id: "attention",
    show: (props) => {
      changed.Version();
      const sid = props.sessionId;
      noteSession(sid, props.directory);
      if (!sid)
        return null;
      const snap = snapshots.get(sid);
      if (!snap)
        return null;
      const sessionOnly = pillSessionOnly();
      const others = sessionOnly ? [] : snap.otherSessions.filter((o) => o.openCount > 0);
      const otherOpen = others.reduce((n, o) => n + o.openCount, 0);
      const total = snap.open.length + otherOpen;
      const pause = activePause(snap, Date.now());
      if (total === 0 && !(sessionOnly && pause))
        return null;
      const blocking = snap.open.filter((i) => i.urgency === "blocking").length + others.reduce((n, o) => n + o.blockingCount, 0);
      const label = pause ? `Attention paused (${Math.max(0, Math.ceil((pause.until - Date.now()) / 60000))}m)` : total === 1 ? "1 item needs attention" : `${total} items need attention`;
      const tone = !pause && blocking > 0 ? "danger" : "warning";
      const rows = [];
      for (const item of snap.open) {
        const itemID = item.id;
        rows.push({
          id: item.id,
          label: item.title,
          detail: `${kindLabel(item.kind)} · ${item.urgency}`,
          tone: item.urgency === "blocking" ? "danger" : item.urgency === "normal" ? "warning" : undefined,
          run: () => {
            setFocus(sid, itemID);
            stateFor(sid).view = "focus";
            try {
              Layout.OpenPanel("main", { sessionId: sid });
            } catch {}
            fire();
          }
        });
      }
      for (const other of others) {
        const osid = other.sessionID;
        rows.push({
          id: other.sessionID,
          label: other.title,
          detail: `${other.openCount} open`,
          run: () => {
            try {
              Tabs.Open({ sessionId: osid, server: serverFor(sid) });
            } catch {}
          }
        });
      }
      const view = { label, icon: "notifications", tone };
      if (rows.length > 0)
        view.rows = rows;
      return view;
    },
    run: (props) => {
      const sid = props.sessionId;
      noteSession(sid, props.directory);
      if (!sid)
        return;
      const snap = snapshots.get(sid);
      const own = snap?.open.length ?? 0;
      const otherOpen = pillSessionOnly() ? 0 : snap ? snap.otherSessions.reduce((n, o) => n + o.openCount, 0) : 0;
      stateFor(sid).view = own === 0 && otherOpen > 0 ? "inbox" : "focus";
      try {
        Layout.OpenPanel("main", { sessionId: sid });
      } catch {}
      fire();
    }
  });
  const commandSession = () => activeID() ?? readRouted()?.sessionID;
  ctx.AddCommand({
    id: "toggle",
    title: "Toggle Attention panel",
    bind: "mod+alt+a",
    slash: { name: "attention" },
    section: "session",
    run: () => {
      const sid = activeRoute?.sessionID ?? readRouted()?.sessionID;
      let before;
      try {
        before = Layout.PanelState("main");
      } catch {}
      try {
        Layout.TogglePanel("main", sid ? { sessionId: sid } : undefined);
      } catch {}
      if (!sid && before !== "selected" && before !== "visible") {
        let after;
        try {
          after = Layout.PanelState("main");
        } catch {}
        if (after === undefined || after === "closed") {
          toast("Send a first message in this session, then open Attention.", "warning");
        }
      }
    }
  });
  ctx.AddCommand({
    id: "pause",
    title: "Pause Attention (30m)",
    slash: { name: "attention-pause" },
    section: "session",
    run: () => {
      pauseFlow(commandSession() ?? "global", "pause");
    }
  });
  ctx.AddCommand({
    id: "resume",
    title: "Resume Attention",
    slash: { name: "attention-resume" },
    section: "session",
    run: () => {
      pauseFlow(commandSession() ?? "global", "resume");
    }
  });
  ctx.AddMenuItem({
    menu: "session.panel",
    id: "open",
    title: "Attention",
    icon: "notifications",
    run: (sid) => {
      try {
        Layout.OpenPanel("main", { sessionId: sid ?? commandSession() });
      } catch {}
    }
  });
}
module.exports = plugin.defineWindow(setup);
