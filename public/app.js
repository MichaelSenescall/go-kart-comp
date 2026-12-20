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
// Sign-in is by mobile number (Firebase texts a 6-digit code) or, as the
// alternative, by email (Firebase emails a link that signs you in; there are
// no passwords). The same number, or the same email, always gets the same uid,
// so people keep their profile on any device. A mobile account can also add a
// "backup email": a second way into that same account. Numbers and emails
// stay inside Firebase Authentication — they are never written to Firestore,
// so other racers can't see them.

import {
  EmailAuthProvider,
  RecaptchaVerifier,
  connectAuthEmulator,
  getAuth,
  isSignInWithEmailLink,
  linkWithCredential,
  onAuthStateChanged,
  sendSignInLinkToEmail,
  signInWithEmailLink,
  signInWithPhoneNumber,
  signOut,
} from "https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js";
import {
  arrayRemove,
  arrayUnion,
  collection,
  connectFirestoreEmulator,
  doc,
  getFirestore,
  onSnapshot,
  serverTimestamp,
  updateDoc,
  writeBatch,
} from "https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js";
import { formatMs, parseLapTime } from "./laptime.js";
import { prettyPhone, toE164 } from "./phone.js";

import { initializeApp } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js";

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

// What an emailed link is for travels in the address it brings people back
// to: ?emailFor=signin or ?emailFor=backup. Don't rename this to "link" or
// "deep_link_id": Firebase reads those two names itself.
const EMAIL_FOR = "emailFor";
const PENDING_EMAIL_KEY = "grandPricks.pendingEmail"; // this browser's note of who a link was just emailed to

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

// Local testing only: http://localhost:<port>/?emulator talks to the Firebase
// emulators (ports in firebase.json) instead of the real project. The real
// site never takes this branch.
const usingEmulator = ["localhost", "127.0.0.1"].includes(location.hostname) && new URLSearchParams(location.search).has("emulator");
if (usingEmulator) {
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
let signInStep = "phone";  // which step the sign-in card shows: phone, code, email or email-sent
let emailLink = null;      // the emailed link this page was opened from, until it's dealt with: { href, purpose }
let finishingLink = false; // ...and it's being used to sign in right now (keeps the sign-in card out of the way)
const racers = new Map();  // uid -> { name, laps: [{ ms, at, raw }] }
const photos = new Map();  // uid -> data URL

// ---------------------------------------------------------------- elements

const $ = (id) => document.getElementById(id);
const statusEl = $("status");
const errorEl = $("error");
const noticeEl = $("notice");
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
const emailInstead = $("email-instead");
const emailForm = $("email-form");
const emailIntro = $("email-intro");
const emailInput = $("email-input");
const emailError = $("email-error");
const emailSubmit = $("email-submit");
const emailBack = $("email-back");
const emailSent = $("email-sent");
const emailSentTo = $("email-sent-to");
const emailAgain = $("email-again");
const recaptchaSlot = $("recaptcha-slot");
const profileCard = $("profile-card");
const profileTitle = $("profile-title");
const joinHint = $("join-hint");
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
const accountId = $("account-id");
const signoutBtn = $("signout-btn");
const backupRow = $("backup-row");
const backupBtn = $("backup-btn");
const backupForm = $("backup-form");
const backupInput = $("backup-input");
const backupError = $("backup-error");
const backupSubmit = $("backup-submit");
const backupCancel = $("backup-cancel");
const backupNote = $("backup-note");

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
  noticeEl.hidden = true;
  errorEl.textContent = message;
  errorEl.hidden = false;
}

// The same kind of banner, for good news.
function showNotice(message) {
  errorEl.hidden = true;
  noticeEl.textContent = message;
  noticeEl.hidden = false;
}

// Clears whichever banner is showing.
function clearError() {
  errorEl.hidden = true;
  noticeEl.hidden = true;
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
  const emailTaken = "That email already has its own account here (someone has signed in with it before), so it can't be added to this one. The organiser can remove that account in the Firebase console (Authentication → Users).";
  const forEveryone = {
    "unavailable": "Can't reach the server — check your connection.",
    "auth/network-request-failed": "Can't reach the server — check your connection.",
    "auth/invalid-phone-number": "That mobile number doesn't look right. Try it like 0412 345 678.",
    "auth/missing-phone-number": "Enter your mobile number first.",
    "auth/too-many-requests": "Too many attempts for now. Wait a while, then try again.",
    "auth/quota-exceeded": "The limit for sign-in texts or emails has been reached for now. Try again later.",
    "auth/captcha-check-failed": "The \"I'm not a robot\" check didn't pass. Try again.",
    "auth/invalid-app-credential": "The \"I'm not a robot\" check didn't pass. Reload the page and try again.",
    "auth/invalid-verification-code": "That code isn't right. Check the text message and try again.",
    "auth/missing-verification-code": "Enter the 6-digit code from the text message.",
    "auth/code-expired": "That code has expired. Go back and send a new one.",
    "auth/user-disabled": "This account has been switched off by the organiser.",
    "auth/invalid-email": "That email address doesn't look right.",
    "auth/missing-email": "Enter your email address first.",
    "auth/invalid-action-code": "That link has expired or has already been used. Ask for a new one.",
    "auth/expired-action-code": "That link has expired. Ask for a new one.",
    "auth/email-already-in-use": emailTaken,
    "auth/credential-already-in-use": emailTaken,
    "auth/provider-already-linked": "This account already has an email address.",
    "auth/user-token-expired": "Your sign-in has gone stale. Sign out, sign in again, then retry.",
    "auth/requires-recent-login": "Your sign-in has gone stale. Sign out, sign in again, then retry.",
  };
  const forTheOrganiser = {
    "permission-denied": "Firestore refused (permission denied) — the rules in firestore.rules may not be deployed.",
    "auth/operation-not-allowed": "That way of signing in isn't fully switched on for this Firebase project. In the Firebase console check Authentication → Sign-in method (Phone; Email/Password with \"Email link\" on) and, for texts, Authentication → Settings → SMS region policy (this country must be allowed).",
    "auth/billing-not-enabled": "Texting sign-in codes needs this Firebase project to be on the Blaze (pay-as-you-go) plan.",
    "auth/unauthorized-domain": "This web address isn't authorised for sign-in (Firebase console → Authentication → Settings → Authorised domains).",
    "auth/unauthorized-continue-uri": "This web address isn't authorised for emailed sign-in links (Firebase console → Authentication → Settings → Authorised domains).",
    "auth/invalid-continue-uri": "This web address isn't authorised for emailed sign-in links (Firebase console → Authentication → Settings → Authorised domains).",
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
  const firstAnswer = !authReady;
  authReady = true;
  if (user) {
    if (uid !== user.uid) {
      stopListening();
      resetBackup();
    }
    uid = user.uid;
    resetSignIn();
    listen();
  } else {
    stopListening();
    uid = null;
    resetBackup();
    setStatus("wait", "Signed out");
  }
  render();
  // Was this page opened from an emailed link? That can only be dealt with
  // once we know whether somebody is already signed in here.
  if (firstAnswer) arriveFromEmailLink();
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

  signinCard.hidden = !authReady || signedIn || finishingLink;
  boardCard.hidden = !signedIn;
  accountLine.hidden = !signedIn;
  // Only offer "Join" once the server has confirmed there's no profile yet.
  // (Joining from a stale offline view could overwrite an existing profile.)
  profileCard.hidden = !signedIn || !loaded || (me ? !editing : !synced);
  meCard.hidden = !me || editing;
  if (!signedIn) return;

  renderAccount();
  profileTitle.textContent = me ? "Edit profile" : "Join the race";
  profileSubmit.textContent = me ? "Save" : "Join the race";
  profileCancel.hidden = !me;
  profileDelete.hidden = !me;
  joinHint.hidden = Boolean(me);
  renderPreview();

  if (me) renderMe(me);
  renderBoard();
}

// Who is signed in, plus the offer of a backup email for accounts without one.
function renderAccount() {
  const user = auth.currentUser;
  if (!user) return;
  const phone = prettyPhone(user.phoneNumber);
  const signedInAs = phone || user.email || "your account";
  accountId.textContent = phone && user.email ? `${phone} (backup email ${user.email})` : signedInAs;
  // Mobile and email are separate accounts unless the email was added as a
  // backup, so say which one this is before anybody joins twice by accident.
  joinHint.textContent = `You're signed in as ${signedInAs}. Already joined with a different number or email? Sign out and use that one instead, or you'll end up with a second racer.`;
  backupRow.hidden = Boolean(user.email) || !backupForm.hidden;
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
    showSignInStep("code");
    codeInput.focus();
  } catch (err) {
    if (attempt === sendAttempt) {
      clearRecaptcha();
      // Firebase only texts one number so many times in a few hours.
      const textsUsedUp = err?.code === "auth/too-many-requests" || err?.code === "auth/quota-exceeded";
      showFieldError(phoneError, explain(err) + (textsUsedUp ? " If you added a backup email, you can sign in with that instead." : ""));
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
  phoneError.hidden = true;
  showSignInStep("phone");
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

// The sign-in card shows one step at a time: "phone", "code", "email" or
// "email-sent".
function showSignInStep(step) {
  signInStep = step;
  phoneForm.hidden = step !== "phone";
  codeForm.hidden = step !== "code";
  emailForm.hidden = step !== "email";
  emailSent.hidden = step !== "email-sent";
  // The email form doubles as "which email was this for?" when the page was
  // opened from a sign-in link in a browser that doesn't know who asked.
  emailIntro.textContent = emailLink
    ? "Nearly there. Confirm the email address this sign-in link was sent to."
    : "We'll email you a link that signs you in. No password needed.";
  emailSubmit.textContent = emailLink ? "Finish signing in" : "Email me a sign-in link";
  emailBack.textContent = emailLink ? "Cancel" : "Use my mobile number instead";
}

// Puts the sign-in card back to step 1, ready for next time.
function resetSignIn() {
  sendAttempt++; // abandon anything still in flight
  lastSendAt = 0;
  confirmation = null;
  clearRecaptcha();
  phoneInput.value = "";
  codeInput.value = "";
  emailInput.value = "";
  phoneError.hidden = true;
  codeError.hidden = true;
  emailError.hidden = true;
  phoneSubmit.textContent = "Text me a code";
  codeSubmit.disabled = false;
  codeSubmit.textContent = "Sign in";
  emailSubmit.disabled = false;
  showSignInStep("phone");
}

// ---------------------------------------------------------------- sign in with an emailed link
//
// The alternative to a texted code: Firebase emails a link, and opening it
// signs you in. Firebase wants the email address again at that point (so a
// link that reaches the wrong person is no use to them). This browser
// remembers it; a different browser has to ask.

const looksLikeEmail = (text) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text);

// The address an emailed link brings people back to.
function returnAddress(purpose) {
  const url = new URL("/", location.origin);
  if (usingEmulator) url.searchParams.set("emulator", "1");
  url.searchParams.set(EMAIL_FOR, purpose);
  return url.href;
}

// purpose: "signin" (sign in with this email) or "backup" (add this email to
// the account that's signed in now).
async function sendEmailLink(email, purpose) {
  await sendSignInLinkToEmail(auth, email, { url: returnAddress(purpose), handleCodeInApp: true });
  try {
    localStorage.setItem(PENDING_EMAIL_KEY, JSON.stringify({ email, purpose, uid }));
  } catch {
    // Storage is blocked (some private modes). A sign-in link will ask for the email instead.
  }
}

function rememberedEmail(purpose) {
  try {
    const saved = JSON.parse(localStorage.getItem(PENDING_EMAIL_KEY));
    return saved?.purpose === purpose && typeof saved.email === "string" ? saved : null;
  } catch {
    return null;
  }
}

function forgetEmail() {
  try {
    localStorage.removeItem(PENDING_EMAIL_KEY);
  } catch {
    // nothing to forget
  }
}

emailInstead.addEventListener("click", () => {
  emailError.hidden = true;
  showSignInStep("email");
  emailInput.focus();
});

// "Use my mobile number instead" (or "Cancel" when confirming an opened link).
emailBack.addEventListener("click", () => {
  if (emailLink) dropEmailLink();
  emailError.hidden = true;
  showSignInStep("phone");
});

// "Wrong email / send again": back to the email form with the address still filled in.
emailAgain.addEventListener("click", () => {
  emailError.hidden = true;
  showSignInStep("email");
  emailInput.focus();
});

emailForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = emailInput.value.trim();
  if (!looksLikeEmail(email)) {
    showFieldError(emailError, "That doesn't look like an email address.");
    emailInput.focus();
    return;
  }
  emailError.hidden = true;
  emailSubmit.disabled = true;
  if (emailLink) {
    // The page was opened from a sign-in link: this is the email being confirmed.
    emailSubmit.textContent = "Signing in…";
    await finishEmailSignIn(email, false);
  } else {
    emailSubmit.textContent = "Sending…";
    try {
      await sendEmailLink(email, "signin");
      emailSentTo.textContent = email;
      showSignInStep("email-sent");
    } catch (err) {
      showFieldError(emailError, explain(err));
    }
  }
  emailSubmit.disabled = false;
  showSignInStep(signInStep); // puts the button's wording back
});

// Signs in with the emailed link this page was opened from. `remembered` means
// the email came from this browser's note rather than being typed just now.
async function finishEmailSignIn(email, remembered) {
  try {
    await signInWithEmailLink(auth, email, emailLink.href);
    forgetEmail();
    dropEmailLink(); // signed in: onAuthStateChanged takes over
  } catch (err) {
    const code = err?.code;
    emailInput.value = email;
    if (code === "auth/invalid-action-code" || code === "auth/expired-action-code") {
      dropEmailLink(); // it's dead, so the form goes back to offering a new one
      showFieldError(emailError, "That sign-in link has expired or has already been used. Ask for a new one.");
    } else if (code === "auth/invalid-email" && remembered) {
      forgetEmail();
      emailInput.value = "";
      showFieldError(emailError, "Enter the email address this sign-in link was sent to.");
    } else if (code === "auth/invalid-email") {
      showFieldError(emailError, "That isn't the email address this sign-in link was sent to.");
    } else {
      showFieldError(emailError, explain(err));
    }
    showSignInStep("email");
  }
}

// Forgets the emailed link this page was opened from and takes its one-time
// code out of the address bar, so a reload doesn't try to use it again.
function dropEmailLink() {
  emailLink = null;
  const url = new URL(location.href);
  for (const key of ["apiKey", "oobCode", "mode", "lang", "continueUrl", "tenantId", EMAIL_FOR]) url.searchParams.delete(key);
  history.replaceState(null, "", url);
}

// Runs once, when the page loads and Firebase has said who (if anyone) is
// signed in. Does nothing unless the page was opened from an emailed link.
async function arriveFromEmailLink() {
  if (!isSignInWithEmailLink(auth, location.href)) return;
  const purpose = new URLSearchParams(location.search).get(EMAIL_FOR) === "backup" ? "backup" : "signin";
  emailLink = { href: location.href, purpose };
  const user = auth.currentUser;
  const saved = rememberedEmail(purpose);

  if (purpose === "backup") {
    // Only ever finished where it was asked for: the same account, in the same
    // browser. Anywhere else the link is left alone (using it to sign in would
    // create a second, separate account for that email), and the address bar
    // keeps it so the page can still be opened in the right browser.
    if (user && saved?.uid === user.uid) {
      await addBackupEmail(user, saved.email);
    } else {
      emailLink = null;
      showError(user
        ? "That link adds a backup email to the account that asked for it, and this browser isn't where it was asked for. Open it in the browser where you chose \"Add a backup email\". Nothing has changed here."
        : "That link adds a backup email to an account that's signed in somewhere else. Open it in the browser where you chose \"Add a backup email\", while you're still signed in there. Nothing has changed here.");
    }
    return;
  }

  if (user) {
    dropEmailLink();
    showNotice("You're already signed in here, so that email link wasn't needed.");
    return;
  }
  if (!saved) {
    // Opened in a different browser from the one that asked: ask which email.
    emailError.hidden = true;
    showSignInStep("email");
    return;
  }
  finishingLink = true;
  setStatus("wait", "Signing in…");
  render();
  await finishEmailSignIn(saved.email, true);
  finishingLink = false;
  if (!auth.currentUser) setStatus("wait", "Signed out");
  render();
}

// ---------------------------------------------------------------- backup email
//
// For accounts that sign in by mobile: add an email, and from then on "Sign in
// with email instead" leads to this same account (same racer, same laps).
// Firebase checks the address the same way as an email sign-in: with a link.

backupBtn.addEventListener("click", () => {
  backupNote.hidden = true;
  backupError.hidden = true;
  backupForm.hidden = false;
  renderAccount();
  backupInput.focus();
});

backupCancel.addEventListener("click", closeBackupForm);

function closeBackupForm() {
  backupForm.hidden = true;
  backupInput.value = "";
  backupError.hidden = true;
  renderAccount();
}

function resetBackup() {
  closeBackupForm();
  backupNote.hidden = true;
}

backupForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearError();
  const email = backupInput.value.trim();
  if (!looksLikeEmail(email)) {
    showFieldError(backupError, "That doesn't look like an email address.");
    backupInput.focus();
    return;
  }
  backupError.hidden = true;
  backupSubmit.disabled = true;
  backupSubmit.textContent = "Sending…";
  try {
    await sendEmailLink(email, "backup");
    closeBackupForm();
    backupNote.textContent = `We've emailed a link to ${email}. Open it on this device, in this same browser, while you're still signed in, and that email becomes your backup way to sign in. It can take a minute to arrive. Not there? Look in your junk folder.`;
    backupNote.hidden = false;
  } catch (err) {
    showFieldError(backupError, explain(err));
  } finally {
    backupSubmit.disabled = false;
    backupSubmit.textContent = "Send link";
  }
});

// Attaches `email` to the signed-in account, using the emailed link this page
// was opened from as the proof that the address is theirs.
async function addBackupEmail(user, email) {
  try {
    await linkWithCredential(user, EmailAuthProvider.credentialWithLink(email, emailLink.href));
    forgetEmail();
    showNotice(`Backup email added. You can now sign in with ${email} as well as your mobile number.`);
  } catch (err) {
    showError(`Couldn't add that backup email. ${explain(err)}`);
  } finally {
    dropEmailLink();
    backupNote.hidden = true;
    render();
  }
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
