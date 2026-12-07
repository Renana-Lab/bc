// Eligibility rules and the random pick of the lottery draw. No file or network access here (see draw.mjs).
import { createHash, randomInt } from "node:crypto";
import { getAddress, isAddress } from "ethers";
import { recoverLotteryAddress } from "../../src/real_ethereum/wallets/lotteryCode.mjs";

// RFC 4180: quoted fields may hold commas, quotes ("") and line breaks. Blank lines are skipped, but every record keeps
// the line of the file it starts on.
export const parseCsv = (text) => {
  const rows = [];
  let cells = [];
  let field = "";
  let quoted = false;
  let line = 1;
  let startLine = 1;
  let source = String(text);
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  const endField = () => { cells.push(field); field = ""; };
  const endRow = () => {
    endField();
    if (cells.some((value) => value.trim() !== "")) rows.push({ line: startLine, cells });
    cells = [];
  };
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (char === "\n") line += 1;
    if (quoted) {
      if (char !== '"') field += char;
      else if (source[i + 1] === '"') { field += '"'; i += 1; }
      else quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === ",") endField();
    else if (char === "\n") { endRow(); startLine = line; }
    else if (char !== "\r") field += char;
  }
  if (quoted) throw new Error("The CSV ends inside a quoted field: is the export complete?");
  if (field !== "" || cells.length) endRow();
  return rows;
};

export const DEFAULT_COLUMNS = Object.freeze({
  name: ["Full name"],
  phone: ["Phone"],
  code: ["Participation code"],
  email: ["Email Address", "Username"], // what an English Google Forms export calls the verified email
});

// Entries as { row, name, phone, code, email }; "row" is the line of the CSV file where the entry starts (header: 1).
// The email column is optional (only used to show the winner's contact), unless it was named with --email-column.
export const readEntries = (csvText, columns = {}) => {
  const [header, ...records] = parseCsv(csvText);
  if (!header) throw new Error("The CSV is empty.");
  const titles = header.cells.map((title) => title.trim().toLowerCase());
  const indexes = Object.fromEntries(Object.entries(DEFAULT_COLUMNS).map(([field, defaults]) => {
    const wanted = columns[field] ? [columns[field]] : defaults;
    const index = wanted.map((title) => titles.indexOf(title.trim().toLowerCase())).find((found) => found >= 0);
    if (index === undefined && (field !== "email" || columns.email)) {
      throw new Error(`No "${wanted.join('" or "')}" column in the CSV (columns: ${header.cells.join(", ")}). Use --${field}-column.`);
    }
    return [field, index];
  }));
  return records.map(({ line, cells }) => ({
    row: line,
    ...Object.fromEntries(Object.entries(indexes).map(([field, index]) => [field, String(cells[index] ?? "").trim()])),
  }));
};

// Digits with the country code, so "050-123 4567", "+972501234567" and "00972 50 1234567" are one phone. null if unusable.
export const normalizePhone = (raw, countryCode) => {
  const text = String(raw ?? "").normalize("NFKC").replace(/\p{Cf}/gu, "").trim(); // invisible direction marks
  if (!text || /[^0-9+()./\s-]/.test(text)) return null;
  let digits = text.replace(/\D/g, "");
  if (!text.startsWith("+")) {
    if (digits.startsWith("00")) digits = digits.slice(2);
    else if (digits.startsWith("0")) digits = countryCode + digits.slice(1);
    else if (!(digits.startsWith(countryCode) && digits.length >= countryCode.length + 8)) digits = countryCode + digits;
  }
  if (digits.startsWith(`${countryCode}0`)) digits = countryCode + digits.slice(countryCode.length + 1); // "+972 (0)50..."
  return digits.length >= countryCode.length + 7 && digits.length <= 15 ? digits : null;
};

export const parseAddressList = (text) =>
  String(text).split(/\r?\n/).flatMap((line, i) => {
    const value = line.replace(/#.*/, "").trim();
    if (!value) return [];
    if (!isAddress(value)) throw new Error(`Exclusion list line ${i + 1} is not an address.`);
    return [getAddress(value)];
  });

const countBy = (items, key) => {
  const counts = new Map();
  for (const item of items) if (key(item)) counts.set(key(item), (counts.get(key(item)) || 0) + 1);
  return counts;
};

// chain: { bidders(): Set of lower-case addresses that ever bid, isStaff(address): factory owner or admin }.
// Any failed chain read throws: an unread auction must never count as "did not bid".
export const evaluateEntries = async ({ entries, context, countryCode, excluded = [], disqualifiedRows = [], chain }) => {
  if (!/^[1-9][0-9]{0,3}$/.test(String(countryCode))) throw new Error("--country-code must be digits without + or 00 (for example 972).");
  const unknown = disqualifiedRows.filter((row) => !entries.some((entry) => entry.row === row));
  if (unknown.length) throw new Error(`--disqualify-row ${unknown.join(", ")}: no such row in the CSV.`);

  const checked = entries.map((entry) => ({
    ...entry,
    address: recoverLotteryAddress(entry.code, context),
    normalizedPhone: normalizePhone(entry.phone, String(countryCode)),
  }));
  // Every copy of a repeated wallet is disqualified, not just the later ones.
  const wallets = countBy(checked, (entry) => entry.address);
  const excludedSet = new Set(excluded.map((address) => address.toLowerCase()));
  const bidders = await chain.bidders();
  for (const entry of checked) {
    if (!entry.address) entry.codeProblem = "invalid_code";
    else if (!bidders.has(entry.address.toLowerCase())) entry.codeProblem = "no_bid";
    else if (excludedSet.has(entry.address.toLowerCase()) || (await chain.isStaff(entry.address))) entry.codeProblem = "excluded_wallet";
  }
  // A repeated phone only counts among entries whose code stands (valid, bid, not excluded). Otherwise anyone could
  // disqualify a person by submitting their number with a junk code.
  const phones = countBy(checked.filter((entry) => !entry.codeProblem), (entry) => entry.normalizedPhone);

  return checked.map(({ codeProblem, ...entry }) => {
    const reasons = [];
    if (!entry.name) reasons.push("missing_name");
    if (!entry.normalizedPhone) reasons.push("invalid_phone");
    else if (!codeProblem && phones.get(entry.normalizedPhone) > 1) reasons.push("duplicate_phone");
    if (wallets.get(entry.address) > 1) reasons.push("duplicate_wallet");
    if (codeProblem) reasons.push(codeProblem);
    if (disqualifiedRows.includes(entry.row)) reasons.push("disqualified_by_operator");
    return { ...entry, reasons };
  });
};

const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

// SHA-256 of the lower-case addresses, sorted, one per line (no trailing newline).
export const hashAddresses = (addresses) => sha256Hex(addresses.map((address) => address.toLowerCase()).sort().join("\n"));

// The index into the sorted eligible addresses: sha256(seed + eligibleListHash) as a number, modulo the count.
export const seededIndex = (seed, listHash, count) => Number(BigInt(`0x${sha256Hex(seed + listHash)}`) % BigInt(count));

// Picks among the eligible entries, ordered by address so the order of the CSV does not matter. With a seed anyone who
// has the list can repeat the pick; without one it is a fresh random number.
export const pickWinner = (results, { seed, random = randomInt } = {}) => {
  const key = (entry) => entry.address.toLowerCase();
  const eligible = results.filter((entry) => entry.reasons.length === 0).sort((a, b) => (key(a) < key(b) ? -1 : 1));
  const eligibleAddressesSha256 = hashAddresses(eligible.map((entry) => entry.address));
  if (!eligible.length) return { winner: null, chosenIndex: null, eligibleAddressesSha256 };
  const chosenIndex = seed === undefined ? random(eligible.length) : seededIndex(seed, eligibleAddressesSha256, eligible.length);
  return { winner: eligible[chosenIndex], chosenIndex, eligibleAddressesSha256 };
};
