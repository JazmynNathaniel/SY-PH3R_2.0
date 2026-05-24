const joinPanel = document.querySelector("#join-panel");
const chatPanel = document.querySelector("#chat-panel");
const joinForm = document.querySelector("#join-form");
const messageForm = document.querySelector("#message-form");
const leaveButton = document.querySelector("#leave-button");
const nameInput = document.querySelector("#name");
const adminCodeInput = document.querySelector("#admin-code");
const messageInput = document.querySelector("#message");
const joinError = document.querySelector("#join-error");
const activeCount = document.querySelector("#active-count");
const maxCount = document.querySelector("#max-count");
const userList = document.querySelector("#user-list");
const adminPanel = document.querySelector("#admin-panel");
const adminUserList = document.querySelector("#admin-user-list");
const messages = document.querySelector("#messages");
const modeSelect = document.querySelector("#mode-select");
const themeSelect = document.querySelector("#theme-select");
const binaryBackdrop = document.querySelector("#binary-backdrop");

let joined = false;
let currentUserId = null;
let currentRole = "member";
const seenMessages = new Set();
const themeIds = new Set([...themeSelect.options].map((option) => option.value));
const savedMode = localStorage.getItem("lounge-mode") || "dark";
const savedTheme = themeIds.has(localStorage.getItem("lounge-theme")) ? localStorage.getItem("lounge-theme") : "emerald-static";

function applyPreferences() {
  document.documentElement.dataset.mode = modeSelect.value;
  document.documentElement.dataset.theme = themeSelect.value;
  localStorage.setItem("lounge-mode", modeSelect.value);
  localStorage.setItem("lounge-theme", themeSelect.value);
}

modeSelect.value = savedMode;
themeSelect.value = savedTheme;
applyPreferences();
modeSelect.addEventListener("change", applyPreferences);
themeSelect.addEventListener("change", applyPreferences);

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
    item.innerHTML = `<strong>${escapeText(message.userName)}</strong><p>${escapeText(message.text)}</p>`;
  }

  messages.append(item);
  messages.scrollTop = messages.scrollHeight;
}

function renderState(state) {
  renderPresence(state);
  state.messages.forEach(appendMessage);
}

joinForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  joinError.textContent = "";

  try {
    const state = await api("/api/join", {
      method: "POST",
      body: JSON.stringify({ name: nameInput.value, adminCode: adminCodeInput.value })
    });
    joined = true;
    currentUserId = state.currentUserId;
    currentRole = state.currentRole || "member";
    joinPanel.hidden = true;
    chatPanel.hidden = false;
    messageInput.focus();
    renderState(state);
  } catch (error) {
    joinError.textContent = error.message;
  }
});

messageForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = messageInput.value.trim();
  if (!text) {
    return;
  }

  messageInput.value = "";
  try {
    await api("/api/message", {
      method: "POST",
      body: JSON.stringify({ text })
    });
  } catch (error) {
    joinError.textContent = error.message;
  }
});

leaveButton.addEventListener("click", async () => {
  await api("/api/leave", { method: "POST", body: "{}" });
  joined = false;
  currentUserId = null;
  currentRole = "member";
  adminPanel.hidden = true;
  chatPanel.hidden = true;
  joinPanel.hidden = false;
  nameInput.focus();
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
  } catch (error) {
    joinError.textContent = error.message;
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

const events = new EventSource("/api/events");
events.addEventListener("state", (event) => renderState(JSON.parse(event.data)));
events.addEventListener("presence", (event) => renderPresence(JSON.parse(event.data)));
events.addEventListener("message", (event) => appendMessage(JSON.parse(event.data)));

api("/api/state").then(renderState).catch(() => {});
