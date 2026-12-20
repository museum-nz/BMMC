/**
 * Family Lines — published unlock gate.
 * Decrypts js/data.enc.json with the shared family password, then loads the page app.
 * Local browsing does not use this file (it loads plaintext js/data.js instead).
 *
 * Soft browser lockout (option #3): after several wrong tries the form is paused
 * with an escalating wait. This only slows the on-page form — it is not a server ban.
 */
(function () {
  "use strict";

  const PAYLOAD_URL = "js/data.enc.json";
  const SESSION_KEY = "whanau_aes_key_v1";
  const LOCK_KEY = "whanau_gate_lock_v1";
  const ITERATIONS = 250000;
  const MAX_ATTEMPTS = 5;
  const LOCK_MS_STEPS = [30 * 1000, 2 * 60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000];

  const nextScript = document.currentScript && document.currentScript.getAttribute("data-next");

  function defaultLockState() {
    return { fails: 0, lockLevel: 0, lockUntil: 0 };
  }

  function readLockState() {
    try {
      const raw = sessionStorage.getItem(LOCK_KEY);
      if (!raw) return defaultLockState();
      const parsed = JSON.parse(raw);
      return {
        fails: Math.max(0, Number(parsed.fails) || 0),
        lockLevel: Math.max(0, Number(parsed.lockLevel) || 0),
        lockUntil: Math.max(0, Number(parsed.lockUntil) || 0),
      };
    } catch (_) {
      return defaultLockState();
    }
  }

  function writeLockState(state) {
    try {
      sessionStorage.setItem(LOCK_KEY, JSON.stringify(state));
    } catch (_) {
      /* private mode */
    }
  }

  function clearLockState() {
    try {
      sessionStorage.removeItem(LOCK_KEY);
    } catch (_) {}
  }

  function lockRemainingMs(state) {
    return Math.max(0, (state.lockUntil || 0) - Date.now());
  }

  function formatWait(ms) {
    const sec = Math.ceil(ms / 1000);
    if (sec < 60) return sec + "s";
    const min = Math.floor(sec / 60);
    const rem = sec % 60;
    return rem ? min + "m " + rem + "s" : min + "m";
  }

  function registerFailedAttempt() {
    const state = readLockState();
    state.fails += 1;
    if (state.fails >= MAX_ATTEMPTS) {
      const idx = Math.min(state.lockLevel, LOCK_MS_STEPS.length - 1);
      state.lockUntil = Date.now() + LOCK_MS_STEPS[idx];
      state.lockLevel = Math.min(state.lockLevel + 1, LOCK_MS_STEPS.length - 1);
      state.fails = 0;
    }
    writeLockState(state);
    return state;
  }

  function showGate(message) {
    if (document.getElementById("whanau-gate")) return;
    const style = document.createElement("style");
    style.textContent = `
      #whanau-gate{position:fixed;inset:0;z-index:99999;display:grid;place-items:center;
        background:linear-gradient(160deg,#f4efe6 0%,#e8dfd0 100%);font-family:Georgia,"Times New Roman",serif;color:#3c3024}
      #whanau-gate .card{width:min(22rem,92vw);padding:1.5rem 1.4rem 1.25rem;background:#fffaf3;
        border:1px solid #cbb89a;box-shadow:0 10px 28px rgba(60,48,36,.12)}
      #whanau-gate h1{margin:0 0 .35rem;font-size:1.35rem}
      #whanau-gate p{margin:0 0 1rem;font-size:.92rem;color:#6a5a48;line-height:1.4}
      #whanau-gate label{display:block;font-size:.8rem;margin-bottom:.3rem;color:#6a5a48}
      #whanau-gate input{width:100%;box-sizing:border-box;padding:.55rem .6rem;border:1px solid #cbb89a;
        background:#fff;font-size:1rem;margin-bottom:.75rem}
      #whanau-gate input:disabled,#whanau-gate button:disabled{opacity:.55;cursor:not-allowed}
      #whanau-gate button{width:100%;padding:.6rem .75rem;border:0;background:#6b3f24;color:#fffaf3;
        font-size:.95rem;cursor:pointer}
      #whanau-gate button:hover:not(:disabled){background:#56321c}
      #whanau-gate .err{color:#8a2f2f;font-size:.85rem;min-height:1.2em;margin:.35rem 0 .5rem}
    `;
    document.head.appendChild(style);
    const gate = document.createElement("div");
    gate.id = "whanau-gate";
    gate.innerHTML = `
      <form class="card" autocomplete="current-password">
        <h1>Whānau</h1>
        <p>Family Lines is password-protected. Enter the shared family password to continue.</p>
        <label for="whanau-pass">Password</label>
        <input id="whanau-pass" type="password" name="password" required autofocus />
        <div class="err" id="whanau-err">${message ? escapeHtml(message) : ""}</div>
        <button type="submit" id="whanau-submit">Unlock</button>
      </form>`;
    document.body.appendChild(gate);

    const form = gate.querySelector("form");
    const passInput = gate.querySelector("#whanau-pass");
    const err = gate.querySelector("#whanau-err");
    const submitBtn = gate.querySelector("#whanau-submit");
    let lockTimer = null;
    let busy = false;

    function setControlsEnabled(enabled) {
      passInput.disabled = !enabled;
      submitBtn.disabled = !enabled;
    }

    function applyLockUi() {
      const state = readLockState();
      const remain = lockRemainingMs(state);
      if (remain > 0) {
        setControlsEnabled(false);
        err.textContent =
          "Too many incorrect attempts. Try again in " + formatWait(remain) + ".";
        if (lockTimer) clearInterval(lockTimer);
        lockTimer = setInterval(() => {
          const left = lockRemainingMs(readLockState());
          if (left <= 0) {
            clearInterval(lockTimer);
            lockTimer = null;
            if (!busy) {
              setControlsEnabled(true);
              err.textContent = "You can try again now.";
              passInput.focus();
            }
            return;
          }
          err.textContent =
            "Too many incorrect attempts. Try again in " + formatWait(left) + ".";
        }, 250);
        return true;
      }
      if (!busy) setControlsEnabled(true);
      return false;
    }

    applyLockUi();

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (busy) return;
      if (applyLockUi()) return;

      const pass = passInput.value;
      err.textContent = "";
      busy = true;
      setControlsEnabled(false);
      submitBtn.textContent = "Checking…";
      try {
        await unlockWithPassword(pass);
        clearLockState();
      } catch (ex) {
        const state = registerFailedAttempt();
        const remain = lockRemainingMs(state);
        if (remain > 0) {
          applyLockUi();
        } else {
          const left = Math.max(0, MAX_ATTEMPTS - state.fails);
          err.textContent =
            left > 0
              ? "Incorrect password. " + left + " attempt" + (left === 1 ? "" : "s") + " left before a short lockout."
              : "Incorrect password, or data could not be unlocked.";
          setControlsEnabled(true);
          passInput.focus();
          passInput.select();
        }
        console.warn(ex);
      } finally {
        busy = false;
        submitBtn.textContent = "Unlock";
        if (lockRemainingMs(readLockState()) <= 0 && document.getElementById("whanau-gate")) {
          setControlsEnabled(true);
        }
      }
    });
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bytesToB64(bytes) {
    let s = "";
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
    return btoa(s);
  }

  async function deriveKey(password, saltBytes) {
    const enc = new TextEncoder();
    const baseKey = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, [
      "deriveKey",
    ]);
    return crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: saltBytes, iterations: ITERATIONS, hash: "SHA-256" },
      baseKey,
      { name: "AES-GCM", length: 256 },
      true,
      ["decrypt"]
    );
  }

  async function exportRawKey(key) {
    const raw = await crypto.subtle.exportKey("raw", key);
    return bytesToB64(raw);
  }

  async function importRawKey(b64) {
    return crypto.subtle.importKey("raw", b64ToBytes(b64), { name: "AES-GCM" }, false, ["decrypt"]);
  }

  async function fetchPayload() {
    const res = await fetch(PAYLOAD_URL, { cache: "no-store" });
    if (!res.ok) throw new Error("Missing encrypted data payload");
    return res.json();
  }

  async function decryptPayload(key, payload) {
    const iv = b64ToBytes(payload.iv);
    const ct = b64ToBytes(payload.ct);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
    return new TextDecoder().decode(plain);
  }

  /**
   * Load GEN_DATA without executing the decrypted blob as JavaScript.
   * build_site / publish emit: optional comment + `window.GEN_DATA = {…};`
   */
  function applyDataPayload(sourceText) {
    const text = String(sourceText || "").trim();
    let jsonText = text;
    const assign = text.match(/^(?:\/\*[\s\S]*?\*\/\s*)?window\.GEN_DATA\s*=\s*([\s\S]*?);?\s*$/);
    if (assign) jsonText = assign[1].trim();
    if (!jsonText.startsWith("{") && !jsonText.startsWith("[")) {
      throw new Error("Encrypted payload is not a GEN_DATA object");
    }
    const data = JSON.parse(jsonText);
    if (!data || typeof data !== "object" || !Array.isArray(data.people)) {
      throw new Error("Encrypted payload missing expected genealogy fields");
    }
    window.GEN_DATA = data;
  }

  function loadNext() {
    if (!nextScript) return;
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = nextScript;
      s.onload = resolve;
      s.onerror = () => reject(new Error("Failed to load " + nextScript));
      document.body.appendChild(s);
    });
  }

  function removeGate() {
    const gate = document.getElementById("whanau-gate");
    if (gate) gate.remove();
  }

  async function finish(key, payload, persist) {
    const text = await decryptPayload(key, payload);
    applyDataPayload(text);
    if (!window.GEN_DATA) throw new Error("Payload did not define GEN_DATA");
    if (persist) {
      try {
        sessionStorage.setItem(SESSION_KEY, await exportRawKey(key));
      } catch (_) {
        /* private mode */
      }
    }
    removeGate();
    await loadNext();
  }

  async function unlockWithPassword(password) {
    const payload = await fetchPayload();
    const salt = b64ToBytes(payload.salt);
    const key = await deriveKey(password, salt);
    await finish(key, payload, true);
  }

  async function trySession() {
    let raw;
    try {
      raw = sessionStorage.getItem(SESSION_KEY);
    } catch (_) {
      return false;
    }
    if (!raw) return false;
    try {
      const payload = await fetchPayload();
      const key = await importRawKey(raw);
      await finish(key, payload, false);
      return true;
    } catch (_) {
      try {
        sessionStorage.removeItem(SESSION_KEY);
      } catch (_) {}
      return false;
    }
  }

  (async function boot() {
    // Never skip the gate because a plaintext js/data.js already ran.
    // That file must not be published; if it is, discard it and still require decrypt.
    if (window.GEN_DATA) {
      try {
        delete window.GEN_DATA;
      } catch (_) {
        window.GEN_DATA = undefined;
      }
    }
    if (await trySession()) return;
    if (!document.body) {
      document.addEventListener("DOMContentLoaded", () => showGate());
    } else {
      showGate();
    }
  })();
})();
