// Checks the phone number handling in public/phone.js.
// Usage: node tests/phone.test.mjs
const { toE164, prettyPhone } = await import(new URL("../public/phone.js", import.meta.url).href);

const cases = [
  // Australian mobiles, typed every way people type them
  ["0412 345 678", "+61412345678"],
  ["0412345678", "+61412345678"],
  ["412 345 678", "+61412345678"],
  ["+61 412 345 678", "+61412345678"],
  ["+61412345678", "+61412345678"],
  ["61412345678", "+61412345678"],
  ["+61 (0)412 345 678", "+61412345678"],
  ["+61 0412 345 678", "+61412345678"],
  ["0011 61 412 345 678", "+61412345678"],
  ["0061412345678", "+61412345678"],
  ["(0412) 345-678", "+61412345678"],
  ["0412.345.678", "+61412345678"],
  ["  0491 570 156  ", "+61491570156"],
  // overseas numbers need the + (or an international dialling prefix)
  ["+64 21 123 4567", "+64211234567"],
  ["+1 650 555 3434", "+16505553434"],
  ["+44 7700 900123", "+447700900123"],
  ["0011 64 21 123 4567", "+64211234567"],
  // not mobile numbers
  ["", null],
  ["abc", null],
  ["12", null],
  ["0412 345 67", null],       // a digit short
  ["0412 345 6789", null],     // a digit too many
  ["07 3123 4567", null],      // Australian landline: can't receive a text
  ["+61 7 3123 4567", null],
  ["0412 345 67a", null],
  ["++61412345678", null],
  ["+", null],
  ["04", null],
];

let bad = 0;
for (const [input, want] of cases) {
  const got = toE164(input);
  if (got !== want) { bad++; console.log(`FAIL toE164(${JSON.stringify(input)}) = ${got}, want ${want}`); }
}
const pretty = [["+61412345678", "+61 412 345 678"], ["+64211234567", "+64211234567"], [null, ""], [undefined, ""]];
for (const [input, want] of pretty) {
  const got = prettyPhone(input);
  if (got !== want) { bad++; console.log(`FAIL prettyPhone(${JSON.stringify(input)}) = ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); }
}
// A different default country: national numbers take that country's code.
if (toE164("021 123 4567", "+64") !== "+64211234567") { bad++; console.log("FAIL default country +64"); }

console.log(bad ? `${bad} FAILED` : `all ${cases.length + pretty.length + 1} phone-number checks passed`);
process.exit(bad ? 1 : 0);
