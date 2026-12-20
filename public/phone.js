// Phone number helpers.

// Numbers typed without a country code are assumed to be from here.
// "+61" is Australia — change it if the event moves countries.
export const DEFAULT_COUNTRY_CODE = "+61";

// Turns what someone typed into a full international number ("+61412345678"),
// or null if it can't be a mobile number.
//   "0412 345 678"     -> "+61412345678"
//   "412 345 678"      -> "+61412345678"
//   "+61 412 345 678"  -> "+61412345678"
//   "61412345678"      -> "+61412345678"
//   "+64 21 123 4567"  -> "+64211234567"   (overseas numbers need the +)
export function toE164(text, countryCode = DEFAULT_COUNTRY_CODE) {
  let s = String(text ?? "").replace(/[\s().-]/g, "");
  if (!/^\+?\d+$/.test(s)) return null;
  const cc = countryCode.replace("+", "");

  if (s.startsWith("+")) s = s.slice(1);
  else if (s.startsWith("0011")) s = s.slice(4);    // dialling out of Australia
  else if (s.startsWith("00")) s = s.slice(2);      // dialling out of most other places
  else if (s.startsWith("0")) s = cc + s.slice(1);  // national format: swap the 0 for the country code
  else if (!(s.startsWith(cc) && s.length >= cc.length + 8)) s = cc + s; // no 0, no country code

  // "+61 (0)412 …": a leftover national 0 after the country code.
  if (s.startsWith(`${cc}0`)) s = cc + s.slice(cc.length + 1);

  if (!/^[1-9]\d{7,14}$/.test(s)) return null;
  // Australian mobiles are always 4xx xxx xxx — catches a dropped or extra digit.
  if (s.startsWith("61") && !/^614\d{8}$/.test(s)) return null;
  return `+${s}`;
}

// "+61412345678" -> "+61 412 345 678" (other countries are shown as they are)
export function prettyPhone(e164) {
  const au = /^\+61(4\d{2})(\d{3})(\d{3})$/.exec(String(e164 ?? ""));
  return au ? `+61 ${au[1]} ${au[2]} ${au[3]}` : String(e164 ?? "");
}
