// Checks the lap-time parsing/formatting in public/laptime.js.
// Usage: node tests/laptime.test.mjs
const { parseLapTime, formatMs } = await import(new URL("../public/laptime.js", import.meta.url).href);

const parseCases = [
  ["32.451", 32451], ["32,451", 32451], [" 32.4 ", 32400], ["32", 32000], ["32.4517", 32452],
  ["1:02.345", 62345], ["1.02.345", 62345], ["62.345", 62345], ["1:02", 62000], ["0:45.5", 45500],
  ["9:59.999", 599999], ["10:00", 600000], ["5", 5000],
  ["", null], ["abc", null], ["4.999", null], ["3.2451", null], ["10:00.001", null], ["1:75.000", null],
  ["-32.4", null], ["32.4.5", null], ["1:2:3", null], ["32..4", null], [".5", null], ["1e3", null], ["0", null],
];
const formatCases = [
  [32451, "32.451"], [62345, "1:02.345"], [5000, "5.000"], [59999.6, "1:00.000"],
  [600000, "10:00.000"], [42232, "42.232"], [60000, "1:00.000"], [9007, "9.007"],
];

let bad = 0;
for (const [input, want] of parseCases) {
  const got = parseLapTime(input);
  if (got !== want) { bad++; console.log(`FAIL parse(${JSON.stringify(input)}) = ${got}, want ${want}`); }
}
for (const [input, want] of formatCases) {
  const got = formatMs(input);
  if (got !== want) { bad++; console.log(`FAIL format(${input}) = ${got}, want ${want}`); }
}
console.log(bad ? `${bad} FAILED` : `all ${parseCases.length + formatCases.length} lap-time checks passed`);
process.exit(bad ? 1 : 0);
