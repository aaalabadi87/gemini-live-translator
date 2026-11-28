/* ============================================================================
 * المترجم الفوري — Live Translator (PWA)
 * ترجمة صوتية لحظية عبر Gemini Live API
 * Copyright (c) 2026 Abdalla Abbadi <a.abbadi@edcad.ae>
 * Licensed under the MIT License — see LICENSE in the repository root.
 * ==========================================================================*/
"use strict";

const MODEL_TRANSLATE = "gemini-3.5-live-translate-preview";
const IN_RATE = 16000;   // الإدخال المطلوب: PCM 16k mono int16
const OUT_RATE = 24000;  // الإخراج من الخدمة: PCM 24k mono int16
const CHUNK_MS = 100;    // مقاطع 100ms كما توصي الوثائق الرسمية
const MAX_UTTERANCE_SEC = 90;

const $ = (id) => document.getElementById(id);
const statusEl = $("status");
const srcText = $("srcText");
const outText = $("outText");
const talkBtn = $("talkBtn");
const replayBtn = $("replayBtn");
const errEl = $("err");
const keyInput = $("apiKey");
const langSel = $("targetLang");
const handsFree = $("handsFree");

const state = {
  apiKey: localStorage.getItem("glt_api_key") || "",
  lang: localStorage.getItem("glt_lang") || "ar",
  session: null,
  connecting: false,
  micStream: null,
  captureCtx: null,
  workletNode: null,
  scriptNode: null,
  talkHeld: false,
  sending: false,
  playCtx: null,
  playGain: null,
  nextPlayAt: 0,
  activeSources: [],
  turnChunks: [],       // مقاطع الترجمة الخاصة بالجملة الحالية
  turnBytes: 0,
  lastUtterance: null,  // آخر جملة مترجمة كاملة (Float32)
  deferredInstall: null,
};

/* ------------------------------ أدوات مساعدة ---------------------------- */
function setStatus(text, cls) {
  statusEl.textContent = text;
  statusEl.className = "status " + (cls || "idle");
}
function showErr(msg) {
  errEl.textContent = msg;
  errEl.hidden = false;
}
function clearErr() { errEl.hidden = true; }
function appendTo(el, text) {
  if (el.classList.contains("empty")) { el.textContent = ""; el.classList.remove("empty"); }
  el.textContent += text;
  el.scrollTop = el.scrollHeight;
}

function b64FromInt16(int16buf) {
  const bytes = new Uint8Array(int16buf);
  let s = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(s);
}
function decodeB64ToFloat(b64) {
  const bin = atob(b64);
  const n = bin.length;
  const ia = new Int16Array(n >> 1);
  for (let i = 0; i + 1 < n; i += 2) {
    ia[i >> 1] = (bin.charCodeAt(i) & 0xff) | ((bin.charCodeAt(i + 1) & 0xff) << 8);
  }
  const f = new Float32Array(ia.length);
  for (let i = 0; i < ia.length; i++) f[i] = ia[i] / 32768;
  return f;
}

/* ------------------------------ تشغيل الصوت ------------------------------ */
async function ensurePlayCtx() {
  if (state.playCtx && state.playCtx.state === "running") return;
  if (!state.playCtx) {
    state.playCtx = new AudioContext({ sampleRate: OUT_RATE });
    state.playGain = state.playCtx.createGain();
    state.playGain.connect(state.playCtx.destination);
  }
  if (state.playCtx.state === "suspended") await state.playCtx.resume();
}

function scheduleAudio(f32) {
  if (!state.playCtx || f32.length === 0) return;
  const ctx = state.playCtx;
  const now = ctx.currentTime;
  if (state.nextPlayAt < now + 0.02) state.nextPlayAt = now + 0.02;
  const buf = ctx.createBuffer(1, f32.length, OUT_RATE);
  buf.copyToChannel(f32, 0);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(state.playGain);
  src.start(state.nextPlayAt);
  state.nextPlayAt += buf.duration;
  state.activeSources.push(src);
  src.onended = () => {
    const i = state.activeSources.indexOf(src);
    if (i >= 0) state.activeSources.splice(i, 1);
  };
}

function stopPlayback() {
  for (const s of state.activeSources) { try { s.stop(); } catch (_) {} }
  state.activeSources = [];
  state.nextPlayAt = 0;
}

/* ------------------------- التقاط الميكروفون ---------------------------- */
const WORKLET_CODE = `
class PcmResampler extends AudioWorkletProcessor {
  constructor() {
    super();
    this.dst = ${IN_RATE};
    this.delta = sampleRate / this.dst; /* المسافة بين المخرجات بوحدة عينات الإدخال */
    this.pos = 0.0;
    this.last = null;
    this.buf = [];
    this.buflen = 0;
    this.target = ${Math.round(IN_RATE * CHUNK_MS / 1000)};
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch || ch.length === 0) return true;
    let y;
    if (this.last !== null) {
      y = new Float32Array(ch.length + 1);
      y[0] = this.last;
      y.set(ch, 1);
    } else {
      y = Float32Array.from(ch);
    }
    const total = y.length;
    const p = this.pos;
    if (total - 1 > p) {
      const cnt = Math.floor((total - 1 - p) / this.delta) + 1;
      for (let i = 0; i < cnt; i++) {
        const ps = p + i * this.delta;
        const i0 = Math.floor(ps);
        const frac = ps - i0;
        const v = y[i0] * (1 - frac) + y[Math.min(i0 + 1, total - 1)] * frac;
        this.buf.push(Math.max(-1, Math.min(1, v)));
        this.buflen++;
      }
      this.pos = p + cnt * this.delta - (total - 1);
      if (this.pos < 0) this.pos = 0;
    }
    this.last = y[total - 1];
    if (this.buflen >= this.target) {
      const out = new Int16Array(this.buflen);
      for (let i = 0; i < this.buflen; i++) {
        out[i] = Math.max(-32768, Math.min(32767, Math.round(this.buf[i] * 32767)));
      }
      this.buf = [];
      this.buflen = 0;
      this.port.postMessage({ pcm: out.buffer }, [out.buffer]);
    }
    return true;
  }
}
registerProcessor("pcm-resampler", PcmResampler);
`;

async function startMic() {
  if (state.micStream) return;
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  state.micStream = stream;
  state.captureCtx = new AudioContext();
  await state.captureCtx.resume();
  const source = state.captureCtx.createMediaStreamSource(stream);
  const onChunk = (int16buf) => {
    if (!state.sending || !state.session) return;
    const b64 = b64FromInt16(int16buf);
    sendAudio(b64);
  };
  try {
    const url = URL.createObjectURL(new Blob([WORKLET_CODE], { type: "application/javascript" }));
    await state.captureCtx.audioWorklet.addModule(url);
    state.workletNode = new AudioWorkletNode(state.captureCtx, "pcm-resampler");
    state.workletNode.port.onmessage = (e) => onChunk(e.data.pcm);
    source.connect(state.workletNode);
  } catch (_) {
    /* احتياط للأجهزة القديمة: ScriptProcessor */
    state.scriptNode = state.captureCtx.createScriptProcessor(4096, 1, 1);
    const delta = state.captureCtx.sampleRate / IN_RATE;
    let pos = 0, last = null;
    let acc = [];
    state.scriptNode.onaudioprocess = (e) => {
      const ch = e.inputBuffer.getChannelData(0);
      let y;
      if (last !== null) { y = new Float32Array(ch.length + 1); y[0] = last; y.set(ch, 1); }
      else { y = ch; }
      const total = y.length;
      if (total - 1 > pos) {
        const cnt = Math.floor((total - 1 - pos) / delta) + 1;
        for (let i = 0; i < cnt; i++) {
          const ps = pos + i * delta;
          const i0 = Math.floor(ps);
          const frac = ps - i0;
          const v = y[i0] * (1 - frac) + y[Math.min(i0 + 1, total - 1)] * frac;
          acc.push(Math.max(-1, Math.min(1, v)));
        }
        pos = pos + cnt * delta - (total - 1);
        if (pos < 0) pos = 0;
      }
      last = y[total - 1];
      if (acc.length >= IN_RATE * CHUNK_MS / 1000) {
        const out = new Int16Array(acc.length);
        for (let i = 0; i < acc.length; i++) out[i] = Math.max(-32768, Math.min(32767, Math.round(acc[i] * 32767)));
        acc = [];
        onChunk(out.buffer);
      }
    };
    source.connect(state.scriptNode);
    state.scriptNode.connect(state.captureCtx.destination);
  }
  state.sending = true;
}

function stopMic() {
  state.sending = false;
  try { if (state.workletNode) state.workletNode.disconnect(); } catch (_) {}
  try { if (state.scriptNode) { state.scriptNode.disconnect(); state.scriptNode.onaudioprocess = null; } } catch (_) {}
  try { if (state.captureCtx) state.captureCtx.close(); } catch (_) {}
  if (state.micStream) for (const t of state.micStream.getTracks()) t.stop();
  state.workletNode = null;
  state.scriptNode = null;
  state.captureCtx = null;
  state.micStream = null;
}

/* ------------------------------ جلسة Live ------------------------------- */
let GoogleGenAI = null;
async function ensureSdk() {
  if (!GoogleGenAI) {
    const mod = await import("https://esm.run/@google/genai");
    GoogleGenAI = mod.GoogleGenAI;
  }
  return GoogleGenAI;
}

async function connectSession() {
  if (state.session || state.connecting) return state.session;
  /* اقرأ المفتاح مباشرة من الحقل لحظة الاتصال (وليس من حدث التغيير فقط) */
  const typed = keyInput.value.trim();
  if (typed) state.apiKey = typed;
  if (state.apiKey) localStorage.setItem("glt_api_key", state.apiKey);
  if (!state.apiKey) {
    showErr("أدخل مفتاح Gemini API من قسم الإعداد أولاً.");
    $("keyBox").open = true;
    return null;
  }
  state.connecting = true;
  setStatus("جارٍ الاتصال...", "busy");
  clearErr();
  try {
    const AI = await ensureSdk();
    const ai = new AI({ apiKey: state.apiKey });
    state.session = await ai.live.connect({
      model: MODEL_TRANSLATE,
      config: {
        responseModalities: ["AUDIO"],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        translationConfig: {
          targetLanguageCode: state.lang,
          echoTargetLanguage: false,
        },
      },
      callbacks: {
        onopen: () => setStatus("متصل — استمع", "ok"),
        onmessage: onServerMessage,
        onerror: (e) => {
          showErr("خطأ في الاتصال: " + (e && e.message ? e.message : String(e)));
          setStatus("خطأ", "err");
        },
        onclose: (e) => {
          setStatus("انقطع الاتصال", "idle");
          state.session = null;
          stopMic();
        },
      },
    });
    return state.session;
  } catch (e) {
    state.session = null;
    setStatus("فشل الاتصال", "err");
    const m = String(e && e.message ? e.message : e);
    showErr(m.indexOf("API key") >= 0 || m.indexOf("auth") >= 0
      ? "المفتاح غير صالح — تحقق من مفتاح Gemini API."
      : "فشل الاتصال: " + m);
    return null;
  } finally {
    state.connecting = false;
  }
}

function sendAudio(b64) {
  if (!state.session) return;
  try {
    state.session.sendRealtimeInput({
      media: { data: b64, mimeType: "audio/pcm;rate=16000" },
    });
  } catch (_) {
    try {
      state.session.sendRealtimeInput({
        audio: { data: b64, mimeType: "audio/pcm;rate=16000" },
      });
    } catch (e2) { /* تجاهل */ }
  }
}

function onServerMessage(msg) {
  const sc = msg && msg.serverContent;
  if (sc) {
    if (sc.inputTranscription && sc.inputTranscription.text) {
      appendTo(srcText, sc.inputTranscription.text);
    }
    if (sc.outputTranscription && sc.outputTranscription.text) {
      appendTo(outText, sc.outputTranscription.text);
    }
    if (sc.modelTurn && Array.isArray(sc.modelTurn.parts)) {
      for (const part of sc.modelTurn.parts) {
        if (part.inlineData && part.inlineData.data) {
          handleTranslatedAudio(part.inlineData.data);
        }
      }
    }
    if (sc.interrupted) {
      stopPlayback();
      state.turnChunks = [];
      state.turnBytes = 0;
    }
    if (sc.turnComplete) {
      finalizeUtterance();
    }
  }
  if (msg && msg.goAway) {
    setStatus("سيتم قطع الاتصال — إعادة تلقائية", "busy");
  }
}

function handleTranslatedAudio(b64) {
  const f32 = decodeB64ToFloat(b64);
  scheduleAudio(f32);
  const MAX = MAX_UTTERANCE_SEC * OUT_RATE;
  if (state.turnBytes + f32.length * 4 <= MAX * 4) {
    state.turnChunks.push(f32);
    state.turnBytes += f32.length * 4;
  }
}

function finalizeUtterance() {
  if (state.turnChunks.length > 0) {
    const total = state.turnChunks.reduce((a, c) => a + c.length, 0);
    const merged = new Float32Array(total);
    let off = 0;
    for (const c of state.turnChunks) { merged.set(c, off); off += c.length; }
    state.lastUtterance = merged;
    replayBtn.disabled = false;
  }
  state.turnChunks = [];
  state.turnBytes = 0;
}

function replayLast() {
  if (!state.lastUtterance || state.lastUtterance.length === 0) return;
  ensurePlayCtx().then(() => scheduleAudio(state.lastUtterance)).catch(() => {});
}

/* ------------------------------- الأزرار -------------------------------- */
async function talkStart() {
  if (state.talkHeld) return;
  state.talkHeld = true;
  talkBtn.classList.add("active");
  talkBtn.querySelector(".txt").textContent = "أستمع... تحدث الآن";
  const s = await connectSession();
  if (!s) { talkEnd(); return; }
  await ensurePlayCtx();
  try { await startMic(); } catch (e) {
    showErr("تعذر فتح الميكروفون: " + (e && e.message ? e.message : e));
    setStatus("لا يوجد ميكروفون", "err");
    talkEnd();
  }
}
function talkEnd() {
  state.talkHeld = false;
  talkBtn.classList.remove("active");
  talkBtn.querySelector(".txt").textContent = "اضغط واستمر بالتحدث";
  stopMic();
}

talkBtn.addEventListener("pointerdown", (e) => { e.preventDefault(); talkStart(); });
talkBtn.addEventListener("pointerup", () => { if (!handsFree.checked) talkEnd(); });
talkBtn.addEventListener("pointerleave", () => { if (state.talkHeld && !handsFree.checked) talkEnd(); });
talkBtn.addEventListener("pointercancel", () => { if (!handsFree.checked) talkEnd(); });

replayBtn.disabled = true;
replayBtn.addEventListener("click", replayLast);

handsFree.addEventListener("change", () => {
  if (handsFree.checked) {
    connectSession().then(async (s) => {
      if (!s) { handsFree.checked = false; return; }
      await ensurePlayCtx();
      try { await startMic(); } catch (e) {
        showErr("تعذر فتح الميكروفون: " + (e && e.message ? e.message : e));
        handsFree.checked = false;
      }
    });
  } else if (!state.talkHeld) {
    stopMic();
  }
});

keyInput.value = state.apiKey;
const saveKey = () => {
  state.apiKey = keyInput.value.trim();
  if (state.apiKey) localStorage.setItem("glt_api_key", state.apiKey);
};
keyInput.addEventListener("input", saveKey);
keyInput.addEventListener("change", saveKey);
langSel.value = state.lang;
langSel.addEventListener("change", async () => {
  state.lang = langSel.value;
  localStorage.setItem("glt_lang", state.lang);
  /* تغيير اللغة يتطلب جلسة جديدة */
  if (state.session) {
    try { state.session.close(); } catch (_) {}
    state.session = null;
    if (state.sending) {
      await connectSession();
      if (state.session && state.micStream) { /* استئناف البث */ state.sending = true; }
    }
  }
});

/* ------------------------- تثبيت التطبيق PWA ---------------------------- */
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  state.deferredInstall = e;
});
window.addEventListener("pagehide", () => {
  stopMic();
  if (state.session) { try { state.session.close(); } catch (_) {} }
});

/* ------------------ التحديث التلقائي داخل التطبيق ------------------------
 * الإصدار الجديد يتولى القيادة فوراً: القديم يتوقف والجديد يعمل
 * دون مغادرة التطبيق — إعادة تشغيل سريعة داخل نفس النافذة.
 * ----------------------------------------------------------------------- */
let firstController = !navigator.serviceWorker.controller;
let updating = false;
navigator.serviceWorker.addEventListener("controllerchange", () => {
  if (firstController) { firstController = false; return; }
  if (updating) return;
  updating = true;
  try { sessionStorage.setItem("glt_updated", "1"); } catch (_) {}
  location.reload(); /* يعيد فتح نفس التطبيق فوراً — بدون خروج */
});

function applyWaitingUpdate(reg) {
  if (reg && reg.waiting && navigator.serviceWorker.controller) {
    reg.waiting.postMessage({ type: "SKIP_WAITING" });
  }
}

setInterval(() => {
  navigator.serviceWorker.getRegistration().then((reg) => {
    if (!reg) return;
    applyWaitingUpdate(reg);
    reg.update().catch(() => {});
  });
}, 60000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    navigator.serviceWorker.getRegistration().then((reg) => {
      if (!reg) return;
      applyWaitingUpdate(reg);
      reg.update().catch(() => {});
    });
  }
});
try {
  if (sessionStorage.getItem("glt_updated") === "1") {
    sessionStorage.removeItem("glt_updated");
    const t = document.createElement("div");
    t.className = "toast";
    t.textContent = "\u2705 \u062a\u0645 \u062a\u062d\u062f\u064a\u062b \u0627\u0644\u062a\u0637\u0628\u064a\u0642 \u062a\u0644\u0642\u0627\u0626\u064a\u064b\u0627 \u0625\u0644\u0649 \u0623\u062d\u062f\u062b \u0625\u0635\u062f\u0627\u0631";
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 4000);
  }
} catch (_) {}

/* ------------------------------ تهيئة ---------------------------------- */
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").then((reg) => {
    reg.addEventListener("updatefound", () => {
      const nw = reg.installing;
      if (!nw) return;
      nw.addEventListener("statechange", () => {
        if (nw.state === "installed" && navigator.serviceWorker.controller) {
          applyWaitingUpdate(reg);
        }
      });
    });
  }).catch(() => {});
}
if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
  showErr("هذا المتصفح لا يدعم الميكروفون. استخدم Chrome أو Safari حديثاً عبر HTTPS.");
}
if (location.protocol === "file:") {
  showErr("افتح التطبيق عبر https (GitHub Pages) ليعمل الميكروفون — file:// غير مدعوم.");
}
setStatus("جاهز", "idle");
