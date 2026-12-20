// End-to-end check of The Grand Pricks, run against the local Firebase
// emulators (nothing touches the real project; no texts or emails are sent).
//
// Usage (from the project folder):
//   firebase emulators:exec --only auth,firestore "node tests/e2e.mjs <path to playwright-core/index.mjs> [screenshot dir]"
//
// Needs: Google Chrome, a copy of the playwright-core package, and Java 25+
// for the Firestore emulator (set JAVA_HOME if the default java is older).
//
// It serves ./public on http://localhost:5055/?emulator, then drives a dozen
// separate browser sessions: racers signing in by mobile number, by emailed
// link, on second devices, and with a backup email added to a mobile account.

import { fileURLToPath, pathToFileURL } from "node:url";

import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const [pwEntry, shotDir] = process.argv.slice(2);
const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST;
if (!pwEntry || !AUTH_HOST || !FIRESTORE_HOST) {
  console.error("Run this through `firebase emulators:exec --only auth,firestore \"node tests/e2e.mjs <playwright-core/index.mjs>\"`.");
  process.exit(2);
}
const { chromium } = await import(pathToFileURL(pwEntry).href);

const SDK = "https://www.gstatic.com/firebasejs/13.5.1";
const PROJECT = "go-kart-comp";
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const T = 30_000;

// Numbers from the range Australia reserves for fiction, so they can never be real.
const A_TYPED = "0491 570 156";
const A_E164 = "+61491570156";
const B_TYPED = "+61 491 570 157";
const B_E164 = "+61491570157";
// example.com is reserved for examples, so these can never be real mailboxes.
const D_EMAIL = "racer.d@example.com";
const B_EMAIL = "racer.b@example.com";
const K_EMAIL = "racer.k@example.com";

let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  [${detail}]` : ""}`);
}

// ---- serve ./public
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
  let file = path.join(PUBLIC_DIR, urlPath === "/" ? "index.html" : urlPath);
  if (!file.startsWith(path.resolve(PUBLIC_DIR)) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(PUBLIC_DIR, "index.html");
  }
  res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
  fs.createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(5055, "localhost", resolve));
const BASE = "http://localhost:5055/?emulator";
console.log(`App: ${BASE}   auth emulator: ${AUTH_HOST}   firestore emulator: ${FIRESTORE_HOST}\n`);

const browser = await chromium.launch({ channel: "chrome", headless: true });
const sessions = [];

async function open(label, viewport) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const problems = [];
  page.on("console", (m) => {
    if (m.type() !== "error" && m.type() !== "warning") return;
    const from = m.location().url || "";
    // A wrong sign-in code makes the browser log the emulator's 400 reply; that one is expected.
    if (/accounts:signInWithPhoneNumber/.test(from)) return;
    // Same for an emailed link that is used with the wrong email, used twice, or for an email that's taken.
    if (/accounts:signInWithEmailLink/.test(from)) return;
    // The auth emulator doesn't implement the optional reCAPTCHA-config lookup (501); the SDK carries on without it.
    if (/\/v2\/recaptchaConfig/.test(from) && from.includes(AUTH_HOST)) return;
    problems.push(`console.${m.type()}: ${m.text().slice(0, 300)} <${from.slice(0, 160)}>`);
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  page.on("dialog", (d) => d.accept());
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  const s = { label, context, page, problems, uid: null };
  sessions.push(s);
  return s;
}

// Helpers that run inside the page, sharing the app's own Firebase instances.
const whoAmI = (page) =>
  page.evaluate(async (SDK) => {
    const { getApp } = await import(`${SDK}/firebase-app.js`);
    const { getAuth } = await import(`${SDK}/firebase-auth.js`);
    const user = getAuth(getApp()).currentUser;
    return user ? { uid: user.uid, phone: user.phoneNumber, email: user.email, emailVerified: user.emailVerified, anonymous: user.isAnonymous } : null;
  }, SDK);

// The signed-in person's ID token: what Firestore's rules get to see.
const tokenOf = (page) =>
  page.evaluate(async (SDK) => {
    const { getApp } = await import(`${SDK}/firebase-app.js`);
    const { getAuth } = await import(`${SDK}/firebase-auth.js`);
    return getAuth(getApp()).currentUser.getIdToken();
  }, SDK);
const claimsOf = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
const claimsSummary = (token) => {
  const c = claimsOf(token);
  return `sign_in_provider ${c.firebase?.sign_in_provider}, phone_number ${c.phone_number ? "present" : "absent"}, email_verified ${c.email_verified}`;
};
const RACERS_URL = `http://${FIRESTORE_HOST}/v1/projects/${PROJECT}/databases/(default)/documents/racers`;
const readRacersAs = (token) => fetch(RACERS_URL, { headers: { Authorization: `Bearer ${token}` } });

// Resolves once every queued write has been accepted or rejected by the server.
const flush = (page) =>
  page.evaluate(async (SDK) => {
    const { getApp } = await import(`${SDK}/firebase-app.js`);
    const { getFirestore, waitForPendingWrites } = await import(`${SDK}/firebase-firestore.js`);
    await waitForPendingWrites(getFirestore(getApp()));
  }, SDK);

const visible = (page, selector) => page.locator(selector).isVisible();
const text = async (page, selector) => (await page.locator(selector).innerText()).replace(/\s+/g, " ").trim();
const bannerError = async (page) => ((await visible(page, "#error")) ? await text(page, "#error") : "");
const rowText = (page, uid) => text(page, `#board li[data-uid="${uid}"]`);
const rowPos = async (page, uid) => (await page.locator(`#board li[data-uid="${uid}"] .pos`).textContent()).trim();
const waitRow = (page, uid, wanted) =>
  page.waitForFunction(
    ([uid, wanted]) => document.querySelector(`#board li[data-uid="${uid}"]`)?.innerText.includes(wanted),
    [uid, wanted],
    { timeout: T },
  );

async function addLap(page, value) {
  await page.fill("#lap-input", value);
  await page.press("#lap-input", "Enter");
}

// The emulator "sends" texts by listing them here instead.
async function latestCode(e164) {
  for (let i = 0; i < 40; i++) {
    const res = await fetch(`http://${AUTH_HOST}/emulator/v1/projects/${PROJECT}/verificationCodes`);
    const codes = ((await res.json()).verificationCodes || []).filter((v) => v.phoneNumber === e164);
    if (codes.length) return codes.at(-1).code;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`no verification code appeared for ${e164}`);
}

async function requestCode(page, typed) {
  await page.fill("#phone-input", typed);
  await page.click("#phone-submit");
  await page.locator("#code-form").waitFor({ timeout: T });
}

// The emulator "sends" emails the same way: it lists them. Each link is handed out once.
const EMAILS_URL = `http://${AUTH_HOST}/emulator/v1/projects/${PROJECT}/oobCodes`;
const handedOut = new Set();
const emailsSent = async () => ((await (await fetch(EMAILS_URL)).json()).oobCodes || []).length;
async function emailedLink(email) {
  for (let i = 0; i < 40; i++) {
    const all = (await (await fetch(EMAILS_URL)).json()).oobCodes || [];
    const fresh = all.filter((o) => o.email === email && o.requestType === "EMAIL_SIGNIN" && !handedOut.has(o.oobCode));
    if (fresh.length) {
      handedOut.add(fresh.at(-1).oobCode);
      return fresh.at(-1).oobLink;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`no sign-in email appeared for ${email}`);
}

async function askForEmailLink(page, email) {
  if (!(await visible(page, "#email-form"))) await page.click("#email-instead");
  await page.fill("#email-input", email);
  await page.click("#email-submit");
  await page.locator("#email-sent").waitFor({ timeout: T });
}

// Straight to the auth emulator, the way an outsider could call Firebase without the app.
const AUTH_API = `http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1`;
async function makeAccount(body) {
  const res = await fetch(`${AUTH_API}/accounts:signUp?key=any`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, returnSecureToken: true }),
  });
  return res.json();
}
async function accountsWithEmail(email) {
  const res = await fetch(`${AUTH_API}/projects/${PROJECT}/accounts:lookup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer owner" },
    body: JSON.stringify({ email: [email] }),
  });
  if (!res.ok) throw new Error(`account lookup failed: HTTP ${res.status}`);
  return ((await res.json()).users || []).length;
}

async function signIn(s, typed, e164) {
  await requestCode(s.page, typed);
  await s.page.fill("#code-input", await latestCode(e164));
  await s.page.click("#code-submit");
  await s.page.locator("#account").waitFor({ timeout: T });
  await s.page.locator('#status[data-kind="live"]').waitFor({ timeout: T });
  s.uid = (await whoAmI(s.page))?.uid;
}

try {
  // ------------------------------------------------------------ signed out
  const A = await open("A", { width: 390, height: 844 });
  await A.page.locator("#signin-card").waitFor({ timeout: T });
  check("Signed-out visitor sees the sign-in card, not the leaderboard",
    !(await visible(A.page, "#board-card")) && !(await visible(A.page, "#profile-card")) && !(await bannerError(A.page)),
    `status: ${await text(A.page, "#status")}`);
  const anon = await fetch(`http://${FIRESTORE_HOST}/v1/projects/${PROJECT}/databases/(default)/documents/racers`);
  check("Rules block: reading without signing in", anon.status === 403, `HTTP ${anon.status}`);

  // ------------------------------------------------------------ phone sign-in
  await A.page.fill("#phone-input", "0412 345 67");
  await A.page.click("#phone-submit");
  check("A mistyped number is caught before anything is sent", (await visible(A.page, "#phone-error")) && !(await visible(A.page, "#code-form")), await text(A.page, "#phone-error"));

  await requestCode(A.page, A_TYPED);
  check("Number typed as 0491… is sent as +61 and step 2 appears", (await text(A.page, "#code-sent-to")) === "+61 491 570 156", await text(A.page, "#code-sent-to"));
  if (shotDir) await A.page.screenshot({ path: path.join(shotDir, "signin-code.png"), fullPage: true });

  const realCode = await latestCode(A_E164);
  await A.page.fill("#code-input", realCode === "000000" ? "111111" : "000000");
  await A.page.click("#code-submit");
  await A.page.locator("#code-error").waitFor({ timeout: T });
  check("A wrong code is refused with a clear message", !(await visible(A.page, "#account")), await text(A.page, "#code-error"));

  await A.page.click("#code-back");
  check("\"Wrong number / send again\" returns to step 1 with the number kept", (await visible(A.page, "#phone-form")) && (await A.page.inputValue("#phone-input")) === A_TYPED);
  await A.page.click("#phone-submit");
  await A.page.locator("#code-form").waitFor({ timeout: T });
  const secondCode = await latestCode(A_E164);
  await A.page.fill("#code-input", secondCode);
  await A.page.click("#code-submit");
  await A.page.locator("#account").waitFor({ timeout: T });
  await A.page.locator('#status[data-kind="live"]').waitFor({ timeout: T });
  const whoA = await whoAmI(A.page);
  A.uid = whoA?.uid;
  check("The right code signs in", Boolean(A.uid) && whoA.phone === A_E164 && !whoA.anonymous, `uid ${A.uid}, ${await text(A.page, "#account")}`);
  check("Signed in: sign-in card gone, join form + leaderboard shown",
    !(await visible(A.page, "#signin-card")) && (await visible(A.page, "#profile-card")) && (await visible(A.page, "#board-card")));

  // ------------------------------------------------------------ profile + laps (as before)
  const pngBase64 = await A.page.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = 1600; c.height = 1200;
    const x = c.getContext("2d");
    const g = x.createLinearGradient(0, 0, 1600, 1200);
    g.addColorStop(0, "#ff3b3b"); g.addColorStop(1, "#3b6bff");
    x.fillStyle = g; x.fillRect(0, 0, 1600, 1200);
    x.fillStyle = "#fff"; x.font = "bold 420px sans-serif"; x.fillText("A", 640, 760);
    return c.toDataURL("image/png").split(",")[1];
  });
  await A.page.fill("#name-input", "ZZ Test Bot A");
  await A.page.setInputFiles("#photo-input", { name: "funny.png", mimeType: "image/png", buffer: Buffer.from(pngBase64, "base64") });
  await A.page.locator("#photo-preview img").waitFor({ timeout: T });
  await A.page.click("#profile-submit");
  await A.page.locator("#me-card").waitFor({ timeout: T });
  await flush(A.page);
  const photoOk = await A.page.evaluate((uid) => {
    const img = document.querySelector(`#board li[data-uid="${uid}"] .avatar img`);
    return Boolean(img && img.naturalWidth === 512 && img.getAttribute("src").startsWith("data:image/jpeg;base64,"));
  }, A.uid);
  check("Create profile with a photo", photoOk && !(await bannerError(A.page)), await bannerError(A.page));

  for (const lap of ["32.451", "31.9", "1:02.345"]) await addLap(A.page, lap);
  await waitRow(A.page, A.uid, "42.232");
  await flush(A.page);
  check("Add laps → average + best computed", (await text(A.page, "#me-stats")) === "3 laps · avg 42.232 · best 31.900" && !(await bannerError(A.page)), await text(A.page, "#me-stats"));

  // ------------------------------------------------------------ racer B, a different phone number
  const B = await open("B", { width: 1280, height: 800 });
  await B.page.locator("#signin-card").waitFor({ timeout: T });
  await signIn(B, B_TYPED, B_E164);
  check("A different number is a different racer", Boolean(B.uid) && B.uid !== A.uid, `uid ${B.uid}`);
  await waitRow(B.page, A.uid, "42.232");
  check("B sees A's name, average and photo", (await rowText(B.page, A.uid)).includes("ZZ Test Bot A") && (await B.page.locator(`#board li[data-uid="${A.uid}"] .avatar img`).count()) === 1, await rowText(B.page, A.uid));
  check("Phone numbers are not on the page for other racers", !(await B.page.locator("#board-card").innerText()).includes("491"));

  await B.page.fill("#name-input", "ZZ Test Bot B");
  await B.page.click("#profile-submit");
  await B.page.locator("#me-card").waitFor({ timeout: T });
  await addLap(B.page, "30.000");
  await flush(B.page);
  await waitRow(A.page, B.uid, "30.000");
  await A.page.waitForFunction(([b]) => document.querySelector(`#board li[data-uid="${b}"] .pos`)?.textContent.trim() === "1", [B.uid], { timeout: T });
  check("LIVE: A's screen shows B's lap without reloading, and B takes P1", (await rowPos(A.page, B.uid)) === "1" && (await rowPos(A.page, A.uid)) === "2", await rowText(A.page, A.uid));

  if (shotDir) {
    await A.page.screenshot({ path: path.join(shotDir, "phone.png"), fullPage: true });
    await B.page.screenshot({ path: path.join(shotDir, "desktop.png"), fullPage: true });
  }

  // ------------------------------------------------------------ security rules, probed from B
  const probes = await B.page.evaluate(async ({ SDK, aUid }) => {
    const { getApp } = await import(`${SDK}/firebase-app.js`);
    const { getAuth } = await import(`${SDK}/firebase-auth.js`);
    const f = await import(`${SDK}/firebase-firestore.js`);
    const db = f.getFirestore(getApp());
    const me = getAuth(getApp()).currentUser.uid;
    const attempt = async (label, fn) => {
      const timeout = new Promise((resolve) => setTimeout(() => resolve("TIMEOUT"), 15000));
      const result = fn().then(() => "ALLOWED", (e) => e.code || e.message);
      return [label, await Promise.race([result, timeout])];
    };
    return [
      await attempt("rename another racer", () => f.updateDoc(f.doc(db, "racers", aUid), { name: "hacked" })),
      await attempt("add a lap to another racer", () => f.updateDoc(f.doc(db, "racers", aUid), { laps: f.arrayUnion({ id: "x", ms: 1000, at: 1 }) })),
      await attempt("delete another racer", () => f.deleteDoc(f.doc(db, "racers", aUid))),
      await attempt("replace another racer's photo", () => f.setDoc(f.doc(db, "photos", aUid), { data: "data:image/jpeg;base64,AAAA", updatedAt: f.serverTimestamp() })),
      await attempt("store a non-image as my photo", () => f.setDoc(f.doc(db, "photos", me), { data: "<script>alert(1)</script>", updatedAt: f.serverTimestamp() })),
      await attempt("add an unexpected field to my racer", () => f.updateDoc(f.doc(db, "racers", me), { admin: true })),
      await attempt("blank out my name", () => f.updateDoc(f.doc(db, "racers", me), { name: "" })),
      await attempt("write to some other collection", () => f.setDoc(f.doc(db, "laps", "probe"), { name: "x", lapTime: 1 })),
      await attempt("read some other collection", () => f.getDocs(f.collection(db, "laps"))),
    ];
  }, { SDK, aUid: A.uid });
  for (const [label, outcome] of probes) check(`Rules block: ${label}`, outcome === "permission-denied", outcome);
  await flush(B.page);
  check("A's data untouched after the probes", (await rowText(A.page, A.uid)).includes("ZZ Test Bot A") && (await rowText(A.page, A.uid)).includes("42.232"));

  // ------------------------------------------------------------ delete a lap, edit profile, reload
  await A.page.locator("#my-laps li", { hasText: "1:02.345" }).locator("button").click();
  await waitRow(B.page, A.uid, "32.176");
  check("Delete a lap → average updates live on the other screen", true, await rowText(B.page, A.uid));

  await A.page.click("#edit-btn");
  await A.page.fill("#name-input", "ZZ Test Bot A2");
  await A.page.click("#profile-submit");
  await waitRow(B.page, A.uid, "ZZ Test Bot A2");
  await flush(A.page);
  check("Rename syncs live", !(await bannerError(A.page)), await rowText(B.page, A.uid));

  await A.page.reload({ waitUntil: "domcontentloaded" });
  await A.page.locator("#me-card").waitFor({ timeout: T });
  check("Reload stays signed in as the same racer", (await whoAmI(A.page))?.uid === A.uid && (await text(A.page, "#me-name")) === "ZZ Test Bot A2");

  // ------------------------------------------------------------ sign out
  await A.page.click("#signout-btn");
  await A.page.locator("#signin-card").waitFor({ timeout: T });
  await A.page.waitForTimeout(1500); // give any stray listener error time to show up
  check("Sign out returns to the sign-in card with nothing left on screen",
    !(await visible(A.page, "#board-card")) && !(await visible(A.page, "#me-card")) && !(await visible(A.page, "#account")) && (await whoAmI(A.page)) === null && !(await bannerError(A.page)),
    `status: ${await text(A.page, "#status")}  ${await bannerError(A.page)}`);
  check("Signing out doesn't delete anything: B still sees A", (await rowText(B.page, A.uid)).includes("ZZ Test Bot A2"));

  // ------------------------------------------------------------ same number on a new device
  const C = await open("A-new-device", { width: 390, height: 844 });
  await C.page.locator("#signin-card").waitFor({ timeout: T });
  await signIn(C, "0491570156", A_E164);
  await C.page.locator("#me-card").waitFor({ timeout: T });
  check("Same number on a new device = same racer, profile and laps intact",
    C.uid === A.uid && (await text(C.page, "#me-name")) === "ZZ Test Bot A2" && (await C.page.locator("#my-laps li").count()) === 2 && (await C.page.locator(`#board li[data-uid="${A.uid}"] .avatar img`).count()) === 1,
    `uid ${C.uid}, ${await text(C.page, "#me-stats")}`);

  // Sign back in on the first device too, then delete the profile from there.
  await signIn(A, A_TYPED, A_E164);
  await A.page.locator("#me-card").waitFor({ timeout: T });
  check("Signing back in on the first device works", A.uid === C.uid);
  await A.page.click("#edit-btn");
  await A.page.click("#profile-delete");
  await B.page.waitForFunction(([a]) => !document.querySelector(`#board li[data-uid="${a}"]`), [A.uid], { timeout: T });
  await C.page.locator("#profile-card").waitFor({ timeout: T });
  await flush(A.page);
  check("Delete my profile removes it everywhere (other racer + my other device)", (await visible(A.page, "#profile-card")) && !(await bannerError(A.page)));

  // ------------------------------------------------------------ email sign-in, the alternative to a text
  const D = await open("D-email", { width: 390, height: 844 });
  await D.page.locator("#signin-card").waitFor({ timeout: T });
  check("Mobile number is the main sign-in, with a small \"Sign in with email instead\" link under it",
    (await visible(D.page, "#phone-form")) && (await visible(D.page, "#email-instead")) && !(await visible(D.page, "#email-form")),
    await text(D.page, "#email-instead"));
  if (shotDir) await D.page.screenshot({ path: path.join(shotDir, "signin-main.png"), fullPage: true });
  await D.page.click("#email-instead");
  check("That link swaps the card to the email form", (await visible(D.page, "#email-form")) && !(await visible(D.page, "#phone-form")), await text(D.page, "#email-submit"));
  if (shotDir) await D.page.screenshot({ path: path.join(shotDir, "signin-email.png"), fullPage: true });

  const sentBefore = await emailsSent();
  await D.page.fill("#email-input", "not-an-email");
  await D.page.click("#email-submit");
  check("A mistyped email is caught before anything is sent", (await visible(D.page, "#email-error")) && (await emailsSent()) === sentBefore, await text(D.page, "#email-error"));
  await D.page.click("#email-back");
  check("\"Use my mobile number instead\" goes back to the mobile form", (await visible(D.page, "#phone-form")) && !(await visible(D.page, "#email-form")));

  await askForEmailLink(D.page, D_EMAIL);
  check("Asking for a link shows \"check your inbox\" with the address, and doesn't sign in yet",
    (await text(D.page, "#email-sent-to")) === D_EMAIL && (await whoAmI(D.page)) === null, await text(D.page, "#email-sent"));
  if (shotDir) await D.page.screenshot({ path: path.join(shotDir, "signin-email-sent.png"), fullPage: true });

  const dLink = await emailedLink(D_EMAIL);
  await D.page.goto(dLink, { waitUntil: "domcontentloaded" });
  await D.page.locator("#account").waitFor({ timeout: T });
  await D.page.locator('#status[data-kind="live"]').waitFor({ timeout: T });
  const whoD = await whoAmI(D.page);
  D.uid = whoD?.uid;
  check("Opening the emailed link in the same browser signs in with nothing to type",
    Boolean(D.uid) && whoD.email === D_EMAIL && whoD.emailVerified && !whoD.phone, `uid ${D.uid}, ${await text(D.page, "#account")}`);
  check("The one-time code is gone from the address bar afterwards", !/oobCode|apiKey|emailFor/.test(D.page.url()), D.page.url());
  await D.page.locator("#profile-card").waitFor({ timeout: T });
  check("A new email is a new racer: the join form says which sign-in this is, and there's no backup-email offer",
    (await text(D.page, "#join-hint")).includes(D_EMAIL) && !(await visible(D.page, "#backup-row")), await text(D.page, "#join-hint"));
  if (shotDir) await D.page.screenshot({ path: path.join(shotDir, "email-join.png"), fullPage: true });

  await D.page.fill("#name-input", "ZZ Test Bot D");
  await D.page.click("#profile-submit");
  await D.page.locator("#me-card").waitFor({ timeout: T });
  await addLap(D.page, "29.500");
  await flush(D.page);
  await waitRow(B.page, D.uid, "29.500");
  check("An email racer can join and add laps, and shows up live for a mobile racer",
    (await rowText(B.page, D.uid)).includes("ZZ Test Bot D") && !(await bannerError(D.page)), await rowText(B.page, D.uid));
  check("Email addresses are not on the page for other racers", !(await B.page.locator("#board-card").innerText()).includes("example.com"));

  // The same link a second time, in a browser that knows nothing about it.
  const E = await open("used-link", { width: 390, height: 844 });
  await E.page.goto(dLink, { waitUntil: "domcontentloaded" });
  await E.page.locator("#email-form").waitFor({ timeout: T });
  await E.page.fill("#email-input", D_EMAIL);
  await E.page.click("#email-submit");
  await E.page.locator("#email-error").waitFor({ timeout: T });
  check("A link that has already been used is refused, and the form goes back to offering a new one",
    (await whoAmI(E.page)) === null && (await text(E.page, "#email-submit")) === "Email me a sign-in link" && !/oobCode/.test(E.page.url()),
    await text(E.page, "#email-error"));

  // Asked for in one browser, opened in another.
  const F = await open("D-asks-here", { width: 1280, height: 800 });
  await F.page.locator("#signin-card").waitFor({ timeout: T });
  await askForEmailLink(F.page, D_EMAIL);
  const dLink2 = await emailedLink(D_EMAIL);
  const G = await open("D-opens-there", { width: 390, height: 844 });
  await G.page.goto(dLink2, { waitUntil: "domcontentloaded" });
  await G.page.locator("#email-form").waitFor({ timeout: T });
  check("A link opened in a different browser asks which email it was for before signing in",
    (await whoAmI(G.page)) === null && (await text(G.page, "#email-submit")) === "Finish signing in", await text(G.page, "#email-intro"));
  if (shotDir) await G.page.screenshot({ path: path.join(shotDir, "signin-email-confirm.png"), fullPage: true });
  await G.page.fill("#email-input", "someone.else@example.com");
  await G.page.click("#email-submit");
  await G.page.locator("#email-error").waitFor({ timeout: T });
  check("The wrong email doesn't get in", (await whoAmI(G.page)) === null, await text(G.page, "#email-error"));
  await G.page.fill("#email-input", D_EMAIL);
  await G.page.click("#email-submit");
  await G.page.locator("#me-card").waitFor({ timeout: T });
  G.uid = (await whoAmI(G.page))?.uid;
  check("The right email signs in as the same racer, laps intact",
    G.uid === D.uid && (await text(G.page, "#me-name")) === "ZZ Test Bot D" && (await G.page.locator("#my-laps li").count()) === 1, `uid ${G.uid}`);

  // ------------------------------------------------------------ backup email: a second way into the SAME account
  check("A mobile account is offered \"Add a backup email\"", (await visible(B.page, "#backup-row")) && !(await visible(B.page, "#backup-form")), await text(B.page, "#account"));
  await B.page.click("#backup-btn");
  await B.page.fill("#backup-input", "nope");
  await B.page.click("#backup-submit");
  check("A mistyped backup email is caught", await visible(B.page, "#backup-error"), await text(B.page, "#backup-error"));
  if (shotDir) await B.page.screenshot({ path: path.join(shotDir, "backup-form.png"), fullPage: true });
  await B.page.fill("#backup-input", B_EMAIL);
  await B.page.click("#backup-submit");
  await B.page.locator("#backup-note").waitFor({ timeout: T });
  check("Asking for a backup email says to check the inbox, and changes nothing until the link is opened",
    (await text(B.page, "#backup-note")).includes(B_EMAIL) && !(await whoAmI(B.page)).email, await text(B.page, "#backup-note"));
  const bLink = await emailedLink(B_EMAIL);

  // Opened in the wrong places first: where nobody is signed in, then under somebody else's account.
  const H = await open("nobody-signed-in", { width: 390, height: 844 });
  await H.page.goto(bLink, { waitUntil: "domcontentloaded" });
  await H.page.locator("#error").waitFor({ timeout: T });
  check("A backup-email link opened where nobody is signed in changes nothing (no sign-in, no new account)",
    (await whoAmI(H.page)) === null && (await accountsWithEmail(B_EMAIL)) === 0, await bannerError(H.page));
  await C.page.goto(bLink, { waitUntil: "domcontentloaded" });
  await C.page.locator("#error").waitFor({ timeout: T });
  const whoC = await whoAmI(C.page);
  check("…and opened under a different account it is refused too",
    whoC?.uid === A.uid && !whoC.email && (await accountsWithEmail(B_EMAIL)) === 0, await bannerError(C.page));

  // Opened where it was asked for.
  await B.page.goto(bLink, { waitUntil: "domcontentloaded" });
  await B.page.locator("#notice").waitFor({ timeout: T });
  await B.page.locator("#me-card").waitFor({ timeout: T });
  const whoB = await whoAmI(B.page);
  check("Opened in the browser that asked, the email is added to that same account",
    whoB?.uid === B.uid && whoB.phone === B_E164 && whoB.email === B_EMAIL && whoB.emailVerified, `${await text(B.page, "#notice")} | ${await text(B.page, "#account")}`);
  check("Profile and laps untouched, the offer is gone, the address bar is clean",
    (await text(B.page, "#me-name")) === "ZZ Test Bot B" && (await B.page.locator("#my-laps li").count()) === 1 && !(await visible(B.page, "#backup-row")) && !/oobCode|emailFor/.test(B.page.url()) && !(await bannerError(B.page)),
    B.page.url());
  if (shotDir) await B.page.screenshot({ path: path.join(shotDir, "backup-added.png"), fullPage: true });

  // That email now leads to the same racer on a brand-new device.
  const I = await open("B-by-email", { width: 390, height: 844 });
  await I.page.locator("#signin-card").waitFor({ timeout: T });
  await askForEmailLink(I.page, B_EMAIL);
  await I.page.goto(await emailedLink(B_EMAIL), { waitUntil: "domcontentloaded" });
  await I.page.locator("#me-card").waitFor({ timeout: T });
  const whoI = await whoAmI(I.page);
  I.uid = whoI?.uid;
  check("Signing in with the backup email on a new device = the same racer as the mobile number",
    I.uid === B.uid && whoI.phone === B_E164 && (await text(I.page, "#me-name")) === "ZZ Test Bot B" && (await I.page.locator("#my-laps li").count()) === 1,
    `uid ${I.uid}, ${await text(I.page, "#account")}`);
  await addLap(I.page, "28.000");
  await flush(I.page);
  await waitRow(B.page, B.uid, "29.000");
  check("A lap added from the email sign-in lands on that same racer, live on the mobile sign-in",
    (await B.page.locator("#my-laps li").count()) === 2 && !(await bannerError(I.page)), await rowText(B.page, B.uid));

  // An email that already has its own account can't be attached to another one.
  await A.page.click("#backup-btn");
  await A.page.fill("#backup-input", D_EMAIL);
  await A.page.click("#backup-submit");
  await A.page.locator("#backup-note").waitFor({ timeout: T });
  await A.page.goto(await emailedLink(D_EMAIL), { waitUntil: "domcontentloaded" });
  await A.page.locator("#error").waitFor({ timeout: T });
  const whoA2 = await whoAmI(A.page);
  check("An email that already has its own account can't be added as someone else's backup",
    whoA2?.uid === A.uid && !whoA2.email && (await visible(A.page, "#backup-row")), await bannerError(A.page));

  // A sign-in link opened where somebody is already signed in is left alone.
  const K = await open("K-email", { width: 390, height: 844 });
  await K.page.locator("#signin-card").waitFor({ timeout: T });
  await askForEmailLink(K.page, K_EMAIL);
  const kLink = await emailedLink(K_EMAIL);
  await C.page.goto(kLink, { waitUntil: "domcontentloaded" });
  await C.page.locator("#notice").waitFor({ timeout: T });
  check("A sign-in link opened where someone is already signed in doesn't switch accounts",
    (await whoAmI(C.page))?.uid === A.uid && !/oobCode/.test(C.page.url()), await text(C.page, "#notice"));
  await K.page.goto(kLink, { waitUntil: "domcontentloaded" });
  await K.page.locator("#account").waitFor({ timeout: T });
  K.uid = (await whoAmI(K.page))?.uid;
  check("…and it wasn't used up: it still works in the browser that asked for it", Boolean(K.uid) && ![A.uid, B.uid, D.uid].includes(K.uid), `uid ${K.uid}`);

  // ------------------------------------------------------------ rules: which accounts count as signed in
  const madeUp = await makeAccount({ email: "made.up@example.com", password: "not-a-real-person" });
  check("Setup: Firebase itself lets anyone create an email + password account without proving the address",
    Boolean(madeUp.idToken) && claimsOf(madeUp.idToken).email_verified === false, madeUp.idToken ? claimsSummary(madeUp.idToken) : JSON.stringify(madeUp).slice(0, 200));
  const madeUpRead = await readRacersAs(madeUp.idToken);
  check("Rules block: that unproven account reading the leaderboard", madeUpRead.status === 403, `HTTP ${madeUpRead.status}`);
  const madeUpWrite = await fetch(`${RACERS_URL}/${madeUp.localId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${madeUp.idToken}` },
    body: JSON.stringify({ fields: { name: { stringValue: "ZZ Gatecrasher" }, laps: { arrayValue: {} } } }),
  });
  check("Rules block: that unproven account adding itself as a racer", madeUpWrite.status === 403, `HTTP ${madeUpWrite.status}`);
  const leftover = await makeAccount({});
  const leftoverRead = leftover.idToken ? await readRacersAs(leftover.idToken) : null;
  check("Rules block: an anonymous account (the app's first sign-in method, no longer offered)",
    leftoverRead?.status === 403, leftover.idToken ? `HTTP ${leftoverRead.status}, ${claimsSummary(leftover.idToken)}` : JSON.stringify(leftover).slice(0, 200));
  for (const [label, s] of [["a texted code", C], ["an emailed link", D], ["a mobile number with a backup email", B]]) {
    const token = await tokenOf(s.page);
    const res = await readRacersAs(token);
    check(`Rules allow: signed in by ${label}`, res.status === 200, `HTTP ${res.status}, ${claimsSummary(token)}`);
  }
  check("The gatecrasher never made it onto the leaderboard", !(await B.page.locator("#board-card").innerText()).includes("Gatecrasher"));

  for (const s of sessions) check(`No browser errors in session ${s.label}`, s.problems.length === 0, s.problems.join(" | "));
} catch (err) {
  check("Test run completed", false, err.message.split("\n")[0]);
  for (const s of sessions) {
    if (s.problems.length) console.log(`      ${s.label} problems: ${s.problems.join(" | ")}`);
    if (shotDir) await s.page.screenshot({ path: path.join(shotDir, `failure-${s.label}.png`), fullPage: true }).catch(() => { });
  }
} finally {
  await browser.close();
  server.close();
}

console.log(failures ? `\n${failures} CHECK(S) FAILED` : "\nALL CHECKS PASSED");
process.exit(failures ? 1 : 0);
