// End-to-end check of The Grand Pricks against the REAL Firebase project.
//
// Usage:
//   node tests/e2e.mjs <path to playwright-core/index.mjs> <target> [screenshot dir]
//
//   <target> is either the public folder (served locally on port 5055, still
//   talking to the real Firebase backend) or a URL such as
//   https://go-kart-comp.web.app/
//
// Needs Google Chrome installed plus a copy of the playwright-core package.
//
// Drives two separate browser sessions (= two anonymous users), exercises the
// whole core loop, probes the security rules, then deletes everything it made
// (Firestore docs and the two anonymous auth users).

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [pwEntry, target, shotDir] = process.argv.slice(2);
const { chromium } = await import(pathToFileURL(pwEntry).href);

const SDK = "https://www.gstatic.com/firebasejs/13.5.1";
const API_KEY = "AIzaSyD5lszUooMx4MYgkyeEC9P2CY5dtf6zc4E";
const PROJECT = "go-kart-comp";
const T = 30_000;

let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  [${detail}]` : ""}`);
}

// ---- serve ./public locally when given a directory instead of a URL
let server = null;
let BASE = target;
if (!/^https?:/.test(target)) {
  const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
  server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
    let file = path.join(target, urlPath === "/" ? "index.html" : urlPath);
    if (!file.startsWith(path.resolve(target)) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      file = path.join(target, "index.html");
    }
    res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((resolve) => server.listen(5055, "localhost", resolve));
  BASE = "http://localhost:5055/";
}
console.log(`Target: ${BASE}\n`);

const browser = await chromium.launch({ channel: "chrome", headless: true });
const sessions = [];

async function open(label, viewport) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const problems = [];
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") problems.push(`console.${m.type()}: ${m.text().slice(0, 300)}`);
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
    return user ? { uid: user.uid, anonymous: user.isAnonymous } : null;
  }, SDK);

// Resolves once every queued write has been accepted or rejected by the server.
const flush = (page) =>
  page.evaluate(async (SDK) => {
    const { getApp } = await import(`${SDK}/firebase-app.js`);
    const { getFirestore, waitForPendingWrites } = await import(`${SDK}/firebase-firestore.js`);
    await waitForPendingWrites(getFirestore(getApp()));
  }, SDK);

const visibleError = async (page) => ((await page.locator("#error").isVisible()) ? await page.locator("#error").textContent() : "");
const rowText = async (page, uid) => (await page.locator(`#board li[data-uid="${uid}"]`).innerText()).replace(/\s+/g, " ");
const rowPos = async (page, uid) => (await page.locator(`#board li[data-uid="${uid}"] .pos`).textContent()).trim();
const waitRow = (page, uid, text) =>
  page.waitForFunction(
    ([uid, text]) => document.querySelector(`#board li[data-uid="${uid}"]`)?.innerText.includes(text),
    [uid, text],
    { timeout: T },
  );

async function addLap(page, value) {
  await page.fill("#lap-input", value);
  await page.press("#lap-input", "Enter");
}

try {
  // ------------------------------------------------------------ racer A
  const A = await open("A", { width: 390, height: 844 });
  await A.page.locator('#status[data-kind="live"]').waitFor({ timeout: T });
  const whoA = await whoAmI(A.page);
  A.uid = whoA?.uid;
  check("Anonymous sign-in works", Boolean(whoA?.uid && whoA.anonymous), `uid ${whoA?.uid}`);
  check("Firestore is readable once signed in (status: Live)", true);
  const preexisting = await A.page.locator("#board li").count();
  console.log(`      (racers already in the database before the test: ${preexisting})`);
  check("New visitor is offered the join form", await A.page.locator("#profile-card").isVisible());

  // Join with a big generated image, to exercise the shrink + store path.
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
  check("Create profile → racers/{uid} saved on the server", !(await visibleError(A.page)) && (await A.page.locator(`#board li[data-uid="${A.uid}"]`).count()) === 1, await visibleError(A.page));
  const photoInfo = await A.page.evaluate((uid) => {
    const img = document.querySelector(`#board li[data-uid="${uid}"] .avatar img`);
    return img ? { chars: img.getAttribute("src").length, w: img.naturalWidth, h: img.naturalHeight, jpeg: img.getAttribute("src").startsWith("data:image/jpeg;base64,") } : null;
  }, A.uid);
  check("Photo shrunk + saved to photos/{uid}", Boolean(photoInfo?.jpeg && photoInfo.w === 512), photoInfo ? `${photoInfo.w}x${photoInfo.h}, ${Math.round(photoInfo.chars / 1024)} KB as text` : "no image");

  // Laps
  await addLap(A.page, "abc");
  check("Junk lap input is rejected with a message", (await A.page.locator("#lap-error").isVisible()) && (await A.page.locator("#my-laps li").count()) === 0);
  for (const lap of ["32.451", "31.9", "1:02.345"]) await addLap(A.page, lap);
  await waitRow(A.page, A.uid, "42.232");
  await flush(A.page);
  const statsA = await A.page.locator("#me-stats").textContent();
  check("Add laps → average + best computed", statsA === "3 laps · avg 42.232 · best 31.900" && !(await visibleError(A.page)), statsA);

  // ------------------------------------------------------------ racer B (a different person/device)
  const B = await open("B", { width: 1280, height: 800 });
  await B.page.locator('#status[data-kind="live"]').waitFor({ timeout: T });
  B.uid = (await whoAmI(B.page))?.uid;
  check("Second browser gets its own identity", Boolean(B.uid) && B.uid !== A.uid, `uid ${B.uid}`);
  await waitRow(B.page, A.uid, "42.232");
  const bSeesPhoto = (await B.page.locator(`#board li[data-uid="${A.uid}"] .avatar img`).count()) === 1;
  check("B sees A's name, average and photo", (await rowText(B.page, A.uid)).includes("ZZ Test Bot A") && bSeesPhoto, await rowText(B.page, A.uid));

  await B.page.fill("#name-input", "ZZ Test Bot B");
  await B.page.click("#profile-submit");
  await B.page.locator("#me-card").waitFor({ timeout: T });
  await addLap(B.page, "30.000");
  await flush(B.page);
  check("B joins without a photo and adds a lap", !(await visibleError(B.page)), await visibleError(B.page));

  // A's page has not been reloaded: this is the live sync.
  await waitRow(A.page, B.uid, "30.000");
  await A.page.waitForFunction(([b]) => document.querySelector(`#board li[data-uid="${b}"] .pos`)?.textContent.trim() === "1", [B.uid], { timeout: T });
  check("LIVE: A's screen shows B's lap without reloading, and B takes P1", (await rowPos(A.page, B.uid)) === "1" && (await rowPos(A.page, A.uid)) === "2", `A row: ${await rowText(A.page, A.uid)}`);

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
  const anon = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/racers?key=${API_KEY}`);
  check("Rules block: reading without signing in", anon.status === 403, `HTTP ${anon.status}`);
  await flush(B.page);
  check("A's data untouched after the probes", (await rowText(A.page, A.uid)).includes("ZZ Test Bot A") && (await rowText(A.page, A.uid)).includes("42.232"));

  // ------------------------------------------------------------ delete a lap, edit profile
  await A.page.locator("#my-laps li", { hasText: "1:02.345" }).locator("button").click();
  await waitRow(B.page, A.uid, "32.176");
  check("Delete a lap → average updates live on the other screen", (await rowText(B.page, A.uid)).includes("32.176"), await rowText(B.page, A.uid));

  await A.page.click("#edit-btn");
  await A.page.fill("#name-input", "ZZ Test Bot A2");
  await A.page.click("#photo-remove");
  await A.page.click("#profile-submit");
  await waitRow(B.page, A.uid, "ZZ Test Bot A2");
  await B.page.waitForFunction(([a]) => !document.querySelector(`#board li[data-uid="${a}"] .avatar img`), [A.uid], { timeout: T });
  await flush(A.page);
  check("Edit profile (rename + remove photo) syncs live", !(await visibleError(A.page)), await rowText(B.page, A.uid));

  // ------------------------------------------------------------ same racer after a reload
  await A.page.reload({ waitUntil: "domcontentloaded" });
  await A.page.locator("#me-card").waitFor({ timeout: T });
  const afterReload = await whoAmI(A.page);
  check("Reload keeps the same identity and profile", afterReload?.uid === A.uid && (await A.page.locator("#me-name").textContent()) === "ZZ Test Bot A2" && (await A.page.locator("#my-laps li").count()) === 2);

  // ------------------------------------------------------------ delete profile through the UI
  await A.page.click("#edit-btn");
  await A.page.click("#profile-delete");
  await B.page.waitForFunction(([a]) => !document.querySelector(`#board li[data-uid="${a}"]`), [A.uid], { timeout: T });
  await flush(A.page);
  check("Delete my profile removes it for everyone", (await A.page.locator("#profile-card").isVisible()) && !(await visibleError(A.page)));

  for (const s of sessions) check(`No browser errors in session ${s.label}`, s.problems.length === 0, s.problems.join(" | "));
} catch (err) {
  check("Test run completed", false, err.message.split("\n")[0]);
  for (const s of sessions) if (s.problems.length) console.log(`      ${s.label} problems: ${s.problems.join(" | ")}`);
} finally {
  // ------------------------------------------------------------ clean up everything the test created
  for (const s of sessions) {
    try {
      const token = await s.page.evaluate(async (SDK) => {
        const { getApp } = await import(`${SDK}/firebase-app.js`);
        const { getAuth } = await import(`${SDK}/firebase-auth.js`);
        const f = await import(`${SDK}/firebase-firestore.js`);
        const user = getAuth(getApp()).currentUser;
        if (!user) return null;
        const db = f.getFirestore(getApp());
        const batch = f.writeBatch(db);
        batch.delete(f.doc(db, "racers", user.uid));
        batch.delete(f.doc(db, "photos", user.uid));
        await batch.commit();
        return user.getIdToken();
      }, SDK);
      await s.context.close(); // close first so the app can't sign in again
      if (token) {
        const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:delete?key=${API_KEY}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ idToken: token }),
        });
        check(`Cleanup: test racer ${s.label} removed (data + sign-in account)`, res.ok, `HTTP ${res.status}`);
      }
    } catch (err) {
      check(`Cleanup: test racer ${s.label}`, false, err.message.split("\n")[0]);
    }
  }
  await browser.close();
  if (server) server.close();
}

console.log(failures ? `\n${failures} CHECK(S) FAILED` : "\nALL CHECKS PASSED");
process.exit(failures ? 1 : 0);
