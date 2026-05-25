const joinPanel = document.querySelector("#join-panel");
const chatPanel = document.querySelector("#chat-panel");
const adminDashboard = document.querySelector("#admin-dashboard");
const joinForm = document.querySelector("#join-form");
const messageForm = document.querySelector("#message-form");
const leaveButton = document.querySelector("#leave-button");
const adminLeaveButton = document.querySelector("#admin-leave-button");
const nameInput = document.querySelector("#name");
const accessCodeInput = document.querySelector("#access-code");
const adminCodeInput = document.querySelector("#admin-code");
const messageInput = document.querySelector("#message");
const mediaInput = document.querySelector("#media-input");
const mediaStatus = document.querySelector("#media-status");
const joinError = document.querySelector("#join-error");
const activeCount = document.querySelector("#active-count");
const maxCount = document.querySelector("#max-count");
const userList = document.querySelector("#user-list");
const adminPanel = document.querySelector("#admin-panel");
const adminUserList = document.querySelector("#admin-user-list");
const adminDashboardList = document.querySelector("#admin-dashboard-list");
const messages = document.querySelector("#messages");
const modeSelect = document.querySelector("#mode-select");
const themeSelect = document.querySelector("#theme-select");
const soundEnabledInput = document.querySelector("#sound-enabled");
const soundVolumeInput = document.querySelector("#sound-volume");
const binaryBackdrop = document.querySelector("#binary-backdrop");

let joined = false;
let currentUserId = null;
let currentRole = "member";
let audioContext = null;
let audioUnlocked = false;
let initialStateLoaded = false;
const seenMessages = new Set();
const themeIds = new Set([...themeSelect.options].map((option) => option.value));
const savedMode = localStorage.getItem("lounge-mode") || "dark";
const savedTheme = themeIds.has(localStorage.getItem("lounge-theme")) ? localStorage.getItem("lounge-theme") : "emerald-static";
const savedSoundEnabled = localStorage.getItem("lounge-sound-enabled") === "true";
const savedSoundVolume = localStorage.getItem("lounge-sound-volume") || "45";
const maxMediaBytes = 750_000;
const allowedMediaTypes = new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);

function applyPreferences() {
  document.documentElement.dataset.mode = modeSelect.value;
  document.documentElement.dataset.theme = themeSelect.value;
  localStorage.setItem("lounge-mode", modeSelect.value);
  localStorage.setItem("lounge-theme", themeSelect.value);
}

modeSelect.value = savedMode;
themeSelect.value = savedTheme;
soundEnabledInput.checked = savedSoundEnabled;
soundVolumeInput.value = savedSoundVolume;
applyPreferences();
modeSelect.addEventListener("change", applyPreferences);
themeSelect.addEventListener("change", applyPreferences);

function applySoundPreferences() {
  localStorage.setItem("lounge-sound-enabled", String(soundEnabledInput.checked));
  localStorage.setItem("lounge-sound-volume", soundVolumeInput.value);
  if (soundEnabledInput.checked) {
    unlockAudio();
    playTone("enable");
  }
}

soundEnabledInput.addEventListener("change", applySoundPreferences);
soundVolumeInput.addEventListener("input", applySoundPreferences);

function unlockAudio() {
  if (!audioContext) {
    const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextConstructor) {
      return;
    }
    audioContext = new AudioContextConstructor();
  }
  if (audioContext.state === "suspended") {
    audioContext.resume();
  }
  audioUnlocked = true;
}

function playTone(type) {
  if (!soundEnabledInput.checked || !audioUnlocked) {
    return;
  }

  const context = audioContext;
  if (!context) {
    return;
  }

  const volume = Number(soundVolumeInput.value || 45) / 100;
  const patterns = {
    enable: [660, 880],
    send: [420],
    message: [740, 980],
    system: [260, 390],
    admin: [180, 240, 360],
    error: [160, 120]
  };
  const notes = patterns[type] || patterns.message;
  const start = context.currentTime;

  notes.forEach((frequency, index) => {
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    const noteStart = start + index * 0.08;
    oscillator.type = type === "admin" ? "sawtooth" : "sine";
    oscillator.frequency.setValueAtTime(frequency, noteStart);
    gain.gain.setValueAtTime(0.0001, noteStart);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, volume * 0.08), noteStart + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, noteStart + 0.16);
    oscillator.connect(gain).connect(context.destination);
    oscillator.start(noteStart);
    oscillator.stop(noteStart + 0.18);
  });
}

["pointerdown", "keydown"].forEach((eventName) => {
  window.addEventListener(
    eventName,
    () => {
      if (soundEnabledInput.checked) {
        unlockAudio();
      }
    },
    { once: true }
  );
});

function createBinaryBackdrop() {
  if (!binaryBackdrop) {
    return;
  }

  const columnCount = window.matchMedia("(max-width: 760px)").matches ? 9 : 18;
  binaryBackdrop.replaceChildren();

  for (let index = 0; index < columnCount; index += 1) {
    const column = document.createElement("span");
    const bitCount = 34 + Math.floor(Math.random() * 22);
    const bits = Array.from({ length: bitCount }, () => (Math.random() > 0.5 ? "1" : "0")).join("\n");
    column.className = "binary-column";
    column.textContent = bits;
    column.style.left = `${(index / columnCount) * 100 + Math.random() * 4}%`;
    column.style.animationDelay = `${Math.random() * -18}s`;
    column.style.animationDuration = `${14 + Math.random() * 16}s`;
    column.style.opacity = `${0.18 + Math.random() * 0.34}`;
    binaryBackdrop.append(column);
  }
}

createBinaryBackdrop();
window.addEventListener("resize", createBinaryBackdrop);

function escapeText(value) {
  return String(value).replace(/[&<>"']/g, (char) => {
    return {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    }[char];
  });
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options
  });
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error || "Request failed.");
  }
  return data;
}

function selectedMediaFile() {
  return mediaInput.files?.[0] || null;
}

function updateMediaStatus() {
  const file = selectedMediaFile();
  if (!file) {
    mediaStatus.textContent = "";
    return;
  }

  if (!allowedMediaTypes.has(file.type)) {
    mediaStatus.textContent = "Unsupported media type";
    return;
  }

  if (file.size > maxMediaBytes) {
    mediaStatus.textContent = "Image must be 750 KB or smaller";
    return;
  }

  mediaStatus.textContent = file.name;
}

function readMediaFile(file) {
  return new Promise((resolve, reject) => {
    if (!file) {
      resolve(null);
      return;
    }
    if (!allowedMediaTypes.has(file.type)) {
      reject(new Error("Only GIF, JPG, PNG, and WEBP images can be posted."));
      return;
    }
    if (file.size > maxMediaBytes) {
      reject(new Error("Images must be 750 KB or smaller."));
      return;
    }

    const reader = new FileReader();
    reader.addEventListener("load", () => {
      resolve({
        type: file.type,
        name: file.name,
        dataUrl: reader.result
      });
    });
    reader.addEventListener("error", () => reject(new Error("The selected image could not be read.")));
    reader.readAsDataURL(file);
  });
}

async function refreshAdminAccounts() {
  if (currentRole !== "admin") {
    adminDashboardList.innerHTML = "";
    return;
  }

  try {
    const data = await api("/api/admin/accounts");
    adminDashboardList.innerHTML = data.accounts
      .map((account) => {
        const status = [
          account.active ? "Online" : "Offline",
          account.role === "admin" ? "Admin" : "Member",
          account.muted ? "Muted" : "Can chat",
          account.silenced ? "Silenced" : "Visible"
        ];
        return `<li class="account-card">
          <div class="account-card-main">
            <span>${escapeText(account.displayName)}</span>
            <code>username: ${escapeText(account.username || account.displayName)}</code>
            <small>password: confidential${account.lastPasswordResetAt ? ` / reset ${escapeText(new Date(account.lastPasswordResetAt).toLocaleString())}` : ""}</small>
            <small>${status.map(escapeText).join(" / ")}</small>
          </div>
          <div class="account-actions">
            <button type="button" data-reset-password="${escapeText(account.id)}">Reset Password</button>
            <button type="button" data-toggle-muted="${escapeText(account.id)}" data-next-muted="${account.muted ? "false" : "true"}">
              ${account.muted ? "Unmute" : "Mute"}
            </button>
            <button type="button" data-toggle-silenced="${escapeText(account.id)}" data-next-silenced="${account.silenced ? "false" : "true"}">
              ${account.silenced ? "Unsilence" : "Silence"}
            </button>
            <button type="button" data-remove-account="${escapeText(account.id)}">Remove</button>
          </div>
        </li>`;
      })
      .join("");
  } catch {
    adminDashboardList.innerHTML = "";
  }
}

function showJoinedView() {
  joinPanel.hidden = true;
  if (currentRole === "admin") {
    chatPanel.hidden = true;
    adminDashboard.hidden = false;
    refreshAdminAccounts();
    return;
  }

  adminDashboard.hidden = true;
  chatPanel.hidden = false;
  messageInput.focus();
}

async function leaveLounge() {
  await api("/api/leave", { method: "POST", body: "{}" });
  joined = false;
  currentUserId = null;
  currentRole = "member";
  adminPanel.hidden = true;
  adminDashboardList.innerHTML = "";
  adminDashboard.hidden = true;
  chatPanel.hidden = true;
  joinPanel.hidden = false;
  nameInput.focus();
}

function renderPresence(state) {
  activeCount.textContent = state.activeCount;
  maxCount.textContent = `/ ${state.maxUsers} online`;
  userList.innerHTML = state.users
    .map((user) => `<li><span>${escapeText(user.name)}</span><small>${user.role === "admin" ? "Admin" : "Member"}</small></li>`)
    .join("");

  const currentUser = state.users.find((user) => user.id === currentUserId);
  currentRole = currentUser?.role || currentRole;
  adminPanel.hidden = currentRole !== "admin";
  adminUserList.innerHTML = state.users
    .map((user) => {
      const disabled = user.id === currentUserId ? "disabled" : "";
      return `<li>
        <span>${escapeText(user.name)}<small>${user.role === "admin" ? "Admin" : "Member"}</small></span>
        <button type="button" data-remove-user="${escapeText(user.id)}" ${disabled}>Remove</button>
      </li>`;
    })
    .join("");

  refreshAdminAccounts();
}

function appendMessage(message) {
  if (seenMessages.has(message.id)) {
    return;
  }
  seenMessages.add(message.id);

  const item = document.createElement("li");
  item.className = `message ${message.type === "system" ? "system" : ""}`;

  if (message.type === "system") {
    item.innerHTML = `<p>${escapeText(message.text)}</p>`;
  } else {
    const text = message.text ? `<p>${escapeText(message.text)}</p>` : "";
    const media = message.media
      ? `<img class="message-media" src="${escapeText(message.media.dataUrl)}" alt="${escapeText(message.media.name || "Shared image")}" loading="lazy" />`
      : "";
    item.innerHTML = `<strong>${escapeText(message.userName)}</strong>${text}${media}`;
  }

  messages.append(item);
  messages.scrollTop = messages.scrollHeight;

  if (initialStateLoaded) {
    if (message.type === "system") {
      playTone(message.text?.includes("admin") || message.text?.includes("removed") ? "admin" : "system");
    } else if (message.userId === currentUserId) {
      playTone("send");
    } else {
      playTone("message");
    }
  }
}

function renderState(state) {
  renderPresence(state);
  state.messages.forEach(appendMessage);
  initialStateLoaded = true;
}

joinForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  joinError.textContent = "";

  try {
    const state = await api("/api/join", {
      method: "POST",
      body: JSON.stringify({ name: nameInput.value, accessCode: accessCodeInput.value, adminCode: adminCodeInput.value })
    });
    joined = true;
    currentUserId = state.currentUserId;
    currentRole = state.currentRole || "member";
    showJoinedView();
    renderState(state);
  } catch (error) {
    joinError.textContent = error.message;
  }
});

messageForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = messageInput.value.trim();
  const file = selectedMediaFile();
  if (!text && !file) {
    return;
  }

  try {
    const media = await readMediaFile(file);
    messageInput.value = "";
    mediaInput.value = "";
    updateMediaStatus();
    await api("/api/message", {
      method: "POST",
      body: JSON.stringify({ text, media })
    });
  } catch (error) {
    joinError.textContent = error.message;
    playTone("error");
  }
});

mediaInput.addEventListener("change", updateMediaStatus);

leaveButton.addEventListener("click", async () => {
  await leaveLounge();
});

adminLeaveButton.addEventListener("click", async () => {
  await leaveLounge();
});

adminUserList.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-remove-user]");
  if (!button || button.disabled) {
    return;
  }

  try {
    const state = await api("/api/admin/remove-user", {
      method: "POST",
      body: JSON.stringify({ userId: button.dataset.removeUser })
    });
    renderState(state);
    playTone("admin");
  } catch (error) {
    joinError.textContent = error.message;
    playTone("error");
  }
});

adminDashboardList.addEventListener("click", async (event) => {
  const removeButton = event.target.closest("[data-remove-account]");
  const resetButton = event.target.closest("[data-reset-password]");
  const muteButton = event.target.closest("[data-toggle-muted]");
  const silenceButton = event.target.closest("[data-toggle-silenced]");

  try {
    if (resetButton && !resetButton.disabled) {
      const password = window.prompt("Enter a temporary password for this account:");
      if (!password) {
        return;
      }

      const state = await api("/api/admin/reset-password", {
        method: "POST",
        body: JSON.stringify({ accountId: resetButton.dataset.resetPassword, password })
      });
      renderState(state);
      await refreshAdminAccounts();
      playTone("admin");
      return;
    }

    if (removeButton && !removeButton.disabled) {
      const state = await api("/api/admin/remove-account", {
        method: "POST",
        body: JSON.stringify({ accountId: removeButton.dataset.removeAccount })
      });
      renderState(state);
      await refreshAdminAccounts();
      playTone("admin");
      return;
    }

    if (muteButton && !muteButton.disabled) {
      const state = await api("/api/admin/update-account", {
        method: "POST",
        body: JSON.stringify({
          accountId: muteButton.dataset.toggleMuted,
          muted: muteButton.dataset.nextMuted === "true"
        })
      });
      renderState(state);
      await refreshAdminAccounts();
      playTone("admin");
      return;
    }

    if (silenceButton && !silenceButton.disabled) {
      const state = await api("/api/admin/update-account", {
        method: "POST",
        body: JSON.stringify({
          accountId: silenceButton.dataset.toggleSilenced,
          silenced: silenceButton.dataset.nextSilenced === "true"
        })
      });
      renderState(state);
      await refreshAdminAccounts();
      playTone("admin");
      return;
    }
  } catch (error) {
    joinError.textContent = error.message;
    playTone("error");
    return;
  }
});

window.addEventListener("beforeunload", () => {
  navigator.sendBeacon("/api/leave", new Blob(["{}"], { type: "application/json" }));
});

setInterval(() => {
  if (joined) {
    api("/api/heartbeat", { method: "POST", body: "{}" }).catch(() => {});
  }
}, 15_000);

async function refreshState() {
  try {
    renderState(await api("/api/state"));
  } catch {
    // Keep the current view if a transient serverless request fails.
  }
}

setInterval(() => {
  refreshState();
}, 3_000);

refreshState();
