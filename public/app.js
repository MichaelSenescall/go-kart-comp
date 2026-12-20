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
// Sign-in is by mobile number: Firebase texts a 6-digit code. The same number
// always gets the same uid, so people keep their profile on any device. Phone
// numbers stay inside Firebase Authentication — they are never written to
// Firestore, so other racers can't see them.

import { initializeApp } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInWithPhoneNumber, signOut, RecaptchaVerifier, connectAuthEmulator,
} from "https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js";
import {
  getFirestore, collection, doc, onSnapshot, writeBatch, updateDoc,
  arrayUnion, arrayRemove, serverTimestamp, connectFirestoreEmulator,
} from "https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js";
import { parseLapTime, formatMs } from "./laptime.js";
import { toE164, prettyPhone } from "./phone.js";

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

// Local testing only: http://localhost:<port>/?emulator talks to the Firebase
// emulators (ports in firebase.json) instead of the real project. The real
// site never takes this branch.
if (["localhost", "127.0.0.1"].includes(location.hostname) && new URLSearchParams(location.search).has("emulator")) {
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
}

// ---------------------------------------------------------------- state

let uid = null;            // my Firebase Auth user id, or null while signed out
let authReady = false;     // Firebase has told us whether someone is signed in
let loaded = false;        // the first racers snapshot has arrived
let synced = false;        // ...and at least one came from the server, not the offline cache
let editing = false;       // profile form is open to edit an existing profile
let pendingPhoto;          // undefined = leave as is, null = remove, string = new photo (data URL)
let photoJob = Promise.resolve();
let unsubscribers = [];    // live Firestore listeners (only while signed in)
let recaptcha = null;      // the "not a robot" check Firebase runs before texting a code
let confirmation = null;   // a sign-in that is waiting for the texted code
let sendAttempt = 0;       // lets a newer "Text me a code" tap replace a stuck one
let lastSendAt = 0;
const racers = new Map();  // uid -> { name, laps: [{ ms, at, raw }] }
const photos = new Map();  // uid -> data URL

// ---------------------------------------------------------------- elements

const $ = (id) => document.getElementById(id);
const statusEl = $("status");
const errorEl = $("error");
const signinCard = $("signin-card");
const phoneForm = $("phone-form");
const phoneInput = $("phone-input");
const phoneError = $("phone-error");
const phoneSubmit = $("phone-submit");
const codeForm = $("code-form");
const codeSentTo = $("code-sent-to");
const codeInput = $("code-input");
const codeError = $("code-error");
const codeSubmit = $("code-submit");
const codeBack = $("code-back");
const recaptchaSlot = $("recaptcha-slot");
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
const boardCard = $("board-card");
const boardEmpty = $("board-empty");
const board = $("board");
const accountLine = $("account");
const accountPhone = $("account-phone");
const signoutBtn = $("signout-btn");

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

// Turns a Firebase error into something a human can act on. The first group
// is for whoever is signing in; the second is for whoever runs the Firebase
// project (those include Firebase's own wording to make the cause obvious).
function explain(err) {
  const code = err?.code || "";
  const forEveryone = {
    "unavailable": "Can't reach the server — check your connection.",
    "auth/network-request-failed": "Can't reach the server — check your connection.",
    "auth/invalid-phone-number": "That mobile number doesn't look right. Try it like 0412 345 678.",
    "auth/missing-phone-number": "Enter your mobile number first.",
    "auth/too-many-requests": "Too many attempts for now. Wait a while, then try again.",
    "auth/quota-exceeded": "The text-message limit has been reached for now. Try again later.",
    "auth/captcha-check-failed": "The \"I'm not a robot\" check didn't pass. Try again.",
    "auth/invalid-app-credential": "The \"I'm not a robot\" check didn't pass. Reload the page and try again.",
    "auth/invalid-verification-code": "That code isn't right. Check the text message and try again.",
    "auth/missing-verification-code": "Enter the 6-digit code from the text message.",
    "auth/code-expired": "That code has expired. Go back and send a new one.",
    "auth/user-disabled": "This account has been switched off by the organiser.",
  };
  const forTheOrganiser = {
    "permission-denied": "Firestore refused (permission denied) — the rules in firestore.rules may not be deployed.",
    "auth/operation-not-allowed": "Phone sign-in isn't fully switched on for this Firebase project. In the Firebase console check Authentication → Sign-in method → Phone, and Authentication → Settings → SMS region policy (this country must be allowed).",
    "auth/billing-not-enabled": "Texting sign-in codes needs this Firebase project to be on the Blaze (pay-as-you-go) plan.",
    "auth/unauthorized-domain": "This web address isn't authorised for sign-in (Firebase console → Authentication → Settings → Authorised domains).",
  };
  if (forEveryone[code]) return forEveryone[code];
  if (forTheOrganiser[code]) return `${forTheOrganiser[code]} [${err.message}]`;
  return err?.message || String(err);
}

// ---------------------------------------------------------------- sign-in state + live data

onAuthStateChanged(auth, (user) => {
  // Sessions left over from the old anonymous sign-in no longer count.
  if (user?.isAnonymous) {
    signOut(auth);
    return;
  }
  authReady = true;
  if (user) {
    if (uid !== user.uid) stopListening();
    uid = user.uid;
    accountPhone.textContent = prettyPhone(user.phoneNumber) || "your mobile";
    resetSignIn();
    listen();
  } else {
    stopListening();
    uid = null;
    setStatus("wait", "Signed out");
  }
  render();
});

function listen() {
  if (unsubscribers.length) return;
  setStatus("wait", "Connecting…");
  // Signing out cuts these listeners off; that isn't an error worth showing.
  const stillSignedIn = () => Boolean(auth.currentUser);

  unsubscribers.push(onSnapshot(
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
    (err) => {
      if (stillSignedIn()) fail(`Couldn't load the leaderboard. ${explain(err)} Reload the page to try again.`);
    },
  ));

  unsubscribers.push(onSnapshot(
    collection(db, "photos"),
    (snap) => {
      photos.clear();
      snap.forEach((d) => {
        const data = d.data().data;
        if (typeof data === "string" && data.startsWith("data:image/")) photos.set(d.id, data);
      });
      render();
    },
    (err) => {
      if (stillSignedIn()) console.warn("Couldn't load photos:", err);
    },
  ));
}

// Stops the live updates and forgets everything that was loaded.
function stopListening() {
  for (const unsubscribe of unsubscribers) unsubscribe();
  unsubscribers = [];
  racers.clear();
  photos.clear();
  loaded = false;
  synced = false;
  editing = false;
  pendingPhoto = undefined;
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
  const signedIn = Boolean(uid);
  const me = signedIn && loaded ? racers.get(uid) : undefined;

  signinCard.hidden = !authReady || signedIn;
  boardCard.hidden = !signedIn;
  accountLine.hidden = !signedIn;
  // Only offer "Join" once the server has confirmed there's no profile yet.
  // (Joining from a stale offline view could overwrite an existing profile.)
  profileCard.hidden = !signedIn || !loaded || (me ? !editing : !synced);
  meCard.hidden = !me || editing;
  if (!signedIn) return;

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
  if (!loaded) boardEmpty.textContent = "Loading…";
  else boardEmpty.textContent = synced ? "No racers yet — be the first to join." : "Waiting for a connection…";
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

// ---------------------------------------------------------------- sign in with a mobile number
//
// Two steps: 1) enter the number, Firebase texts a code; 2) enter the code.
// Firebase insists on a "not a robot" check before it sends a text. It is
// invisible unless Google gets suspicious, in which case a puzzle pops up.

phoneForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const number = toE164(phoneInput.value);
  if (!number) {
    showFieldError(phoneError, "That doesn't look like a mobile number. Try it like 0412 345 678 (overseas numbers: start with + and the country code).");
    phoneInput.focus();
    return;
  }

  // Ignore double-taps, but let a later tap start over: if someone closes the
  // robot puzzle Firebase never tells us, so a stuck attempt mustn't lock the
  // button for good.
  if (Date.now() - lastSendAt < 4000) return;
  lastSendAt = Date.now();
  const attempt = ++sendAttempt;
  phoneError.hidden = true;
  phoneSubmit.textContent = "Sending…";
  try {
    const result = await signInWithPhoneNumber(auth, number, newRecaptcha());
    if (attempt !== sendAttempt) return;
    confirmation = result;
    clearRecaptcha();
    codeSentTo.textContent = prettyPhone(number);
    codeInput.value = "";
    codeError.hidden = true;
    phoneForm.hidden = true;
    codeForm.hidden = false;
    codeInput.focus();
  } catch (err) {
    if (attempt === sendAttempt) {
      clearRecaptcha();
      showFieldError(phoneError, explain(err));
    }
  } finally {
    if (attempt === sendAttempt) {
      lastSendAt = 0;
      phoneSubmit.textContent = "Text me a code";
    }
  }
});

codeForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const code = codeInput.value.replace(/\D/g, "");
  if (code.length !== 6 || !confirmation) {
    showFieldError(codeError, "Enter the 6-digit code from the text message.");
    codeInput.focus();
    return;
  }
  codeError.hidden = true;
  codeSubmit.disabled = true;
  codeSubmit.textContent = "Checking…";
  try {
    await confirmation.confirm(code); // success: onAuthStateChanged takes over
  } catch (err) {
    showFieldError(codeError, explain(err));
    codeSubmit.disabled = false;
    codeSubmit.textContent = "Sign in";
    codeInput.select();
  }
});

// "Wrong number / send again": back to step 1 with the number still filled in.
codeBack.addEventListener("click", () => {
  confirmation = null;
  codeForm.hidden = true;
  phoneForm.hidden = false;
  phoneError.hidden = true;
  phoneInput.focus();
});

signoutBtn.addEventListener("click", async () => {
  clearError();
  stopListening(); // first, so the live listeners don't fail with "permission denied"
  try {
    await signOut(auth);
  } catch (err) {
    showError(`Couldn't sign out. ${explain(err)}`);
    listen();
    render();
  }
});

// Each attempt gets a brand-new robot check in a brand-new element: the
// widget can't be reused after an error, or re-created in the same element.
function newRecaptcha() {
  clearRecaptcha();
  const holder = document.createElement("div");
  recaptchaSlot.append(holder);
  recaptcha = new RecaptchaVerifier(auth, holder, { size: "invisible" });
  return recaptcha;
}

function clearRecaptcha() {
  try {
    recaptcha?.clear();
  } catch {
    // already gone
  }
  recaptcha = null;
  recaptchaSlot.replaceChildren();
}

// Puts the sign-in card back to step 1, ready for next time.
function resetSignIn() {
  sendAttempt++; // abandon anything still in flight
  lastSendAt = 0;
  confirmation = null;
  clearRecaptcha();
  phoneInput.value = "";
  codeInput.value = "";
  phoneError.hidden = true;
  codeError.hidden = true;
  phoneSubmit.textContent = "Text me a code";
  codeSubmit.disabled = false;
  codeSubmit.textContent = "Sign in";
  codeForm.hidden = true;
  phoneForm.hidden = false;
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
  if (!uid) return; // signed out while that was happening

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
