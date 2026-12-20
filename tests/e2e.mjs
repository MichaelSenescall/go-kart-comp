// End-to-end check of The Grand Pricks, run against the local Firebase
// emulators (nothing touches the real project, and no text messages are sent).
//
// Usage (from the project folder):
//   firebase emulators:exec --only auth,firestore "node tests/e2e.mjs <path to playwright-core/index.mjs> [screenshot dir]"
//
// Needs: Google Chrome, a copy of the playwright-core package, and Java 25+
// for the Firestore emulator (set JAVA_HOME if the default java is older).
//
// It serves ./public on http://localhost:5055/?emulator, then drives three
// browser sessions: racer A, racer B, and "A on a new device".

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
    return user ? { uid: user.uid, phone: user.phoneNumber, anonymous: user.isAnonymous } : null;
  }, SDK);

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

  for (const s of sessions) check(`No browser errors in session ${s.label}`, s.problems.length === 0, s.problems.join(" | "));
} catch (err) {
  check("Test run completed", false, err.message.split("\n")[0]);
  for (const s of sessions) {
    if (s.problems.length) console.log(`      ${s.label} problems: ${s.problems.join(" | ")}`);
    if (shotDir) await s.page.screenshot({ path: path.join(shotDir, `failure-${s.label}.png`), fullPage: true }).catch(() => {});
  }
} finally {
  await browser.close();
  server.close();
}

console.log(failures ? `\n${failures} CHECK(S) FAILED` : "\nALL CHECKS PASSED");
process.exit(failures ? 1 : 0);
