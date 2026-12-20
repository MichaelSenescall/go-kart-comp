// Lap time helpers. Times are stored and compared as whole milliseconds.

export const MIN_LAP_MS = 5_000;    // under 5 seconds is a typo, not a lap
export const MAX_LAP_MS = 600_000;  // 10 minutes

// Turns what someone typed into milliseconds, or null if it isn't a lap time.
//   "32.451"   -> 32451
//   "32,451"   -> 32451   (some phone keypads only have a comma)
//   "1:02.345" -> 62345
//   "1.02.345" -> 62345   (phone number pads have no colon)
//   "62.345"   -> 62345
export function parseLapTime(text) {
  const s = String(text ?? "").trim().replace(/,/g, ".");
  let minutes = 0;
  let seconds;
  let m;
  if ((m = s.match(/^(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/)) || (m = s.match(/^(\d{1,2})\.(\d{2}\.\d+)$/))) {
    minutes = Number(m[1]);
    seconds = Number(m[2]);
    if (seconds >= 60) return null;
  } else if (/^\d{1,3}(?:\.\d+)?$/.test(s)) {
    seconds = Number(s);
  } else {
    return null;
  }
  const ms = minutes * 60_000 + Math.round(seconds * 1000);
  return ms >= MIN_LAP_MS && ms <= MAX_LAP_MS ? ms : null;
}

// 32451 -> "32.451", 62345 -> "1:02.345"
export function formatMs(ms) {
  const total = Math.round(ms);
  const minutes = Math.floor(total / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  const millis = String(total % 1000).padStart(3, "0");
  return minutes > 0
    ? `${minutes}:${String(seconds).padStart(2, "0")}.${millis}`
    : `${seconds}.${millis}`;
}
