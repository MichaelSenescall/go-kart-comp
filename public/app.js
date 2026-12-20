// The Grand Pricks — live go-kart leaderboard.
//
// Data model (Cloud Firestore):
//   racers/{uid}   { name, laps: [{ id, ms, at }], createdAt, updatedAt }
//   photos/{uid}   { data: "data:image/jpeg;base64,…", updatedAt }
//
// {uid} is the signed-in person's Firebase Auth user id, so everyone owns
// exactly one racer document and one photo document (enforced by
// firestore.rules). Lap times are whole milliseconds. Photos are shrunk in the
// browser and live in their own collection so that adding a lap never
// re-sends anyone's photo.
//
// Sign-in is anonymous for now. Everything is keyed by uid, so switching to
// email/password later (by linking the anonymous account) keeps the same uid
// and all of the data.

import { initializeApp } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInAnonymously,
} from "https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js";
import {
  getFirestore, collection, doc, onSnapshot, writeBatch, updateDoc,
  arrayUnion, arrayRemove, serverTimestamp,
} from "https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js";
import { parseLapTime, formatMs } from "./laptime.js";

const firebaseConfig = {
  apiKey: "AIzaSyD5lszUooMx4MYgkyeEC9P2CY5dtf6zc4E",
  authDomain: "go-kart-comp.firebaseapp.com",
  projectId: "go-kart-comp",
  storageBucket: "go-kart-comp.firebasestorage.app",
  messagingSenderId: "66685626514",
  appId: "1:66685626514:web:6a95a22e2c99969d321e4b",
};

const NAME_MAX = 24;
const LAPS_MAX = 500;           // keep in step with firestore.rules
const PHOTO_MAX_SIDE = 512;     // pixels, longest side after shrinking
const PHOTO_MAX_CHARS = 300_000; // well under the 500,000 allowed by firestore.rules

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

// ---------------------------------------------------------------- state

let uid = null;            // my Firebase Auth user id
let loaded = false;        // the first racers snapshot has arrived
let synced = false;        // ...and at least one came from the server, not the offline cache
let listening = false;
let editing = false;       // profile form is open to edit an existing profile
let pendingPhoto;          // undefined = leave as is, null = remove, string = new photo (data URL)
let photoJob = Promise.resolve();
const racers = new Map();  // uid -> { name, laps: [{ ms, at, raw }] }
const photos = new Map();  // uid -> data URL

// ---------------------------------------------------------------- elements

const $ = (id) => document.getElementById(id);
const statusEl = $("status");
const errorEl = $("error");
const profileCard = $("profile-card");
const profileTitle = $("profile-title");
const profileForm = $("profile-form");
const nameInput = $("name-input");
const photoInput = $("photo-input");
const photoPreview = $("photo-preview");
const photoRemove = $("photo-remove");
const profileError = $("profile-error");
const profileSubmit = $("profile-submit");
const profileCancel = $("profile-cancel");
const profileDelete = $("profile-delete");
const meCard = $("me-card");
const meAvatar = $("me-avatar");
const meName = $("me-name");
const meStats = $("me-stats");
const editBtn = $("edit-btn");
const lapForm = $("lap-form");
const lapInput = $("lap-input");
const lapError = $("lap-error");
const myLaps = $("my-laps");
const boardEmpty = $("board-empty");
const board = $("board");

// Small DOM builder. Text always goes in as text nodes, never as HTML.
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  node.append(...children.filter((child) => child != null && child !== false));
  return node;
}

// ---------------------------------------------------------------- status + errors

function setStatus(kind, text) {
  statusEl.dataset.kind = kind;
  statusEl.textContent = text;
}

function showError(message) {
  errorEl.textContent = message;
  errorEl.hidden = false;
}

function clearError() {
  errorEl.hidden = true;
}

function fail(message) {
  setStatus("error", "Error");
  showError(message);
}

function showFieldError(node, message) {
  node.textContent = message;
  node.hidden = false;
}

// Turns a Firebase error into something a human can act on.
function explain(err) {
  const code = err?.code || "";
  if (code === "permission-denied") {
    return "Firestore refused (permission denied) — the rules in firestore.rules may not be deployed.";
  }
  if (code === "auth/admin-restricted-operation" || code === "auth/operation-not-allowed") {
    return "Anonymous sign-in isn't switched on for this Firebase project (Authentication → Sign-in method).";
  }
  if (code === "auth/network-request-failed" || code === "unavailable") {
    return "Can't reach the server — check your connection.";
  }
  return err?.message || String(err);
}

// ---------------------------------------------------------------- sign-in + live data

onAuthStateChanged(auth, (user) => {
  if (user) {
    uid = user.uid;
    listen();
  } else {
    signInAnonymously(auth).catch((err) => fail(`Couldn't sign in. ${explain(err)}`));
  }
});

function listen() {
  if (listening) {
    render();
    return;
  }
  listening = true;

  onSnapshot(
    collection(db, "racers"),
    { includeMetadataChanges: true },
    (snap) => {
      racers.clear();
      snap.forEach((d) => racers.set(d.id, toRacer(d.data())));
      loaded = true;
      if (!snap.metadata.fromCache) synced = true;
      if (snap.metadata.fromCache) setStatus("wait", "Offline");
      else setStatus("live", "● Live");
      render();
    },
    (err) => fail(`Couldn't load the leaderboard. ${explain(err)} Reload the page to try again.`),
  );

  onSnapshot(
    collection(db, "photos"),
    (snap) => {
      photos.clear();
      snap.forEach((d) => {
        const data = d.data().data;
        if (typeof data === "string" && data.startsWith("data:image/")) photos.set(d.id, data);
      });
      render();
    },
    (err) => console.warn("Couldn't load photos:", err),
  );
}

// Reads a racer document defensively: anything malformed is skipped.
function toRacer(data) {
  const laps = Array.isArray(data.laps) ? data.laps : [];
  return {
    name: typeof data.name === "string" && data.name.trim() ? data.name : "Mystery racer",
    laps: laps
      .filter((lap) => lap && Number.isFinite(lap.ms) && lap.ms > 0)
      .map((lap) => ({ ms: lap.ms, at: Number(lap.at) || 0, raw: lap }))
      .sort((a, b) => a.at - b.at),
  };
}

function stats(laps) {
  const count = laps.length;
  if (!count) return { count, avg: null, best: null };
  let total = 0;
  let best = Infinity;
  for (const lap of laps) {
    total += lap.ms;
    if (lap.ms < best) best = lap.ms;
  }
  return { count, avg: total / count, best };
}

const lapsLabel = (count) => `${count} lap${count === 1 ? "" : "s"}`;

// ---------------------------------------------------------------- rendering
//
// render() only ever touches text, lists and visibility. It never rebuilds the
// inputs, so a live update from someone else can't wipe what you're typing.

function render() {
  if (!loaded) return;
  const me = racers.get(uid);

  // Only offer "Join" once the server has confirmed there's no profile yet.
  // (Joining from a stale offline view could overwrite an existing profile.)
  profileCard.hidden = me ? !editing : !synced;
  meCard.hidden = !me || editing;

  profileTitle.textContent = me ? "Edit profile" : "Join the race";
  profileSubmit.textContent = me ? "Save" : "Join the race";
  profileCancel.hidden = !me;
  profileDelete.hidden = !me;
  renderPreview();

  if (me) renderMe(me);
  renderBoard();
}

function renderPreview() {
  const photo = pendingPhoto === undefined ? photos.get(uid) : pendingPhoto;
  fillAvatar(photoPreview, uid, cleanName(nameInput.value) || "?", photo);
  photoRemove.hidden = !photo;
}

function renderMe(me) {
  fillAvatar(meAvatar, uid, me.name, photos.get(uid));
  meName.textContent = me.name;
  const s = stats(me.laps);
  meStats.textContent = s.count
    ? `${lapsLabel(s.count)} · avg ${formatMs(s.avg)} · best ${formatMs(s.best)}`
    : "No laps yet — add your first one below";

  // Newest first, numbered in the order they were entered.
  myLaps.replaceChildren(
    ...me.laps
      .map((lap, i) =>
        el("li", {},
          el("span", { class: "lap-no" }, `Lap ${i + 1}`),
          el("span", { class: "time" }, formatMs(lap.ms)),
          lap.ms === s.best ? el("span", { class: "tag" }, "best") : null,
          el("button", {
            type: "button",
            class: "icon",
            "aria-label": `Delete lap ${i + 1}`,
            onclick: () => deleteLap(lap),
          }, "✕"),
        ))
      .reverse(),
  );
}

function renderBoard() {
  const rows = [...racers].map(([id, racer]) => ({ id, name: racer.name, ...stats(racer.laps) }));
  const byName = (a, b) => a.name.localeCompare(b.name);
  // Best (lowest) average first; ties go to the better best lap.
  const ranked = rows
    .filter((r) => r.count)
    .sort((a, b) => a.avg - b.avg || a.best - b.best || byName(a, b));
  const waiting = rows.filter((r) => !r.count).sort(byName);

  boardEmpty.hidden = rows.length > 0;
  boardEmpty.textContent = synced ? "No racers yet — be the first to join." : "Waiting for a connection…";
  board.replaceChildren(
    ...ranked.map((r, i) => boardRow(r, i + 1)),
    ...waiting.map((r) => boardRow(r, null)),
  );
}

function boardRow(r, position) {
  const avatar = el("span", { class: "avatar" });
  fillAvatar(avatar, r.id, r.name, photos.get(r.id));
  const isMe = r.id === uid;
  return el("li", { class: isMe ? "me" : null, "data-uid": r.id },
    el("span", { class: position ? "pos ranked" : "pos" }, position ? String(position) : "–"),
    avatar,
    el("span", { class: "who" }, r.name, isMe ? el("span", { class: "tag" }, "you") : null),
    position
      ? el("span", { class: "result" },
          el("span", { class: "time" }, formatMs(r.avg)),
          el("span", { class: "muted small" }, `best ${formatMs(r.best)} · ${lapsLabel(r.count)}`))
      : el("span", { class: "result muted small" }, "no laps yet"),
  );
}

// Shows the photo if there is one, otherwise coloured initials.
function fillAvatar(node, id, name, photo) {
  if (photo) {
    const current = node.querySelector("img");
    if (!current || current.getAttribute("src") !== photo) {
      node.replaceChildren(el("img", { src: photo, alt: "" }));
    }
    node.style.background = "";
  } else {
    node.textContent = initials(name);
    node.style.background = colorFor(id || name);
  }
}

function initials(name) {
  const words = String(name).trim().split(/\s+/).filter(Boolean);
  const first = (word) => Array.from(word)[0] || "";
  const text = words.length > 1 ? first(words[0]) + first(words[1]) : first(words[0] || "?");
  return text.toUpperCase();
}

function colorFor(key) {
  let hue = 0;
  for (const ch of String(key)) hue = (hue * 31 + ch.codePointAt(0)) % 360;
  return `hsl(${hue}, 50%, 40%)`;
}

function cleanName(value) {
  return String(value).replace(/\s+/g, " ").trim().slice(0, NAME_MAX);
}

// ---------------------------------------------------------------- laps

lapForm.addEventListener("submit", (event) => {
  event.preventDefault();
  clearError();
  const me = racers.get(uid);
  if (!me) return;

  const ms = parseLapTime(lapInput.value);
  if (ms === null) {
    showFieldError(lapError, "That doesn't look like a lap time. Try 32.451, or 1:02.345 for laps over a minute.");
    return;
  }
  if (me.laps.length >= LAPS_MAX) {
    showFieldError(lapError, `That's the limit of ${LAPS_MAX} laps — delete one to add another.`);
    return;
  }
  lapError.hidden = true;
  lapInput.value = "";
  lapInput.focus();

  // The leaderboard updates from the live snapshot straight away (even when
  // offline — Firestore queues the write), so there's nothing to wait for here.
  const lap = { id: Math.random().toString(36).slice(2, 10), ms, at: Date.now() };
  updateDoc(doc(db, "racers", uid), { laps: arrayUnion(lap), updatedAt: serverTimestamp() })
    .catch((err) => showError(`Couldn't save that lap. ${explain(err)}`));
});

function deleteLap(lap) {
  clearError();
  updateDoc(doc(db, "racers", uid), { laps: arrayRemove(lap.raw), updatedAt: serverTimestamp() })
    .catch((err) => showError(`Couldn't delete that lap. ${explain(err)}`));
}

// ---------------------------------------------------------------- profile (join / edit / delete)

editBtn.addEventListener("click", () => {
  editing = true;
  pendingPhoto = undefined;
  photoInput.value = "";
  nameInput.value = racers.get(uid)?.name || "";
  profileError.hidden = true;
  render();
  nameInput.focus();
});

profileCancel.addEventListener("click", closeProfileForm);

function closeProfileForm() {
  editing = false;
  pendingPhoto = undefined;
  photoInput.value = "";
  nameInput.value = "";
  profileError.hidden = true;
  render();
}

nameInput.addEventListener("input", renderPreview);

photoInput.addEventListener("change", () => {
  const file = photoInput.files?.[0];
  if (!file) return;
  profileError.hidden = true;
  photoJob = shrinkPhoto(file)
    .then((dataUrl) => {
      pendingPhoto = dataUrl;
    })
    .catch(() => {
      photoInput.value = "";
      showFieldError(profileError, "Couldn't use that image — try a different one (JPG or PNG).");
    })
    .finally(renderPreview);
});

photoRemove.addEventListener("click", () => {
  pendingPhoto = null;
  photoInput.value = "";
  renderPreview();
});

profileForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearError();
  const name = cleanName(nameInput.value);
  if (!name) {
    showFieldError(profileError, "Pick a racing name first.");
    nameInput.focus();
    return;
  }
  await photoJob; // a just-picked photo may still be shrinking

  const racerRef = doc(db, "racers", uid);
  const photoRef = doc(db, "photos", uid);
  const batch = writeBatch(db);
  if (racers.has(uid)) {
    batch.update(racerRef, { name, updatedAt: serverTimestamp() });
  } else {
    batch.set(racerRef, { name, laps: [], createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
  }
  if (typeof pendingPhoto === "string") {
    batch.set(photoRef, { data: pendingPhoto, updatedAt: serverTimestamp() });
  } else if (pendingPhoto === null) {
    batch.delete(photoRef);
  }
  batch.commit().catch((err) => showError(`Couldn't save your profile. ${explain(err)}`));
  closeProfileForm();
});

profileDelete.addEventListener("click", () => {
  if (!confirm("Delete your profile and all your lap times?")) return;
  clearError();
  const batch = writeBatch(db);
  batch.delete(doc(db, "racers", uid));
  batch.delete(doc(db, "photos", uid));
  batch.commit().catch((err) => showError(`Couldn't delete your profile. ${explain(err)}`));
  closeProfileForm();
});

// Shrinks any picked image to a small JPEG data URL (roughly 30–80 KB) so it
// fits comfortably in a Firestore document. No Cloud Storage needed.
async function shrinkPhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error("unreadable image"));
      img.src = url;
    });
    const scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; // JPEG has no transparency
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.82, 0.7, 0.55, 0.4]) {
      const dataUrl = canvas.toDataURL("image/jpeg", quality);
      if (dataUrl.startsWith("data:image/jpeg") && dataUrl.length <= PHOTO_MAX_CHARS) return dataUrl;
    }
    throw new Error("image too large");
  } finally {
    URL.revokeObjectURL(url);
  }
}
