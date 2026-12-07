// Eligibility rules and the random pick of the lottery draw. No file or network access here (see draw.mjs).
import { randomInt } from "node:crypto";
import { getAddress, isAddress } from "ethers";
import { recoverLotteryAddress } from "../../src/real_ethereum/wallets/lotteryCode.mjs";

// RFC 4180: quoted fields may hold commas, quotes ("") and line breaks.
export const parseCsv = (text) => {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  const source = String(text).replace(/^﻿/, "");
  const endField = () => { row.push(field); field = ""; };
  const endRow = () => {
    endField();
    if (row.some((value) => value.trim() !== "")) rows.push(row);
    row = [];
  };
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char !== '"') field += char;
      else if (source[i + 1] === '"') { field += '"'; i += 1; }
      else quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === ",") endField();
    else if (char === "\n") endRow();
    else if (char !== "\r") field += char;
  }
  if (quoted) throw new Error("The CSV ends inside a quoted field: is the export complete?");
  if (field !== "" || row.length) endRow();
  return rows;
};

export const DEFAULT_COLUMNS = Object.freeze({
  name: ["Full name"],
  phone: ["Phone"],
  code: ["Participation code"],
  email: ["Email Address", "Username"], // what Google Forms calls the verified email
});

// Entries as { row, name, phone, code, email }; `row` is the line number in a spreadsheet (the header is row 1).
export const readEntries = (csvText, columns = {}) => {
  const [header, ...lines] = parseCsv(csvText);
  if (!header) throw new Error("The CSV is empty.");
  const titles = header.map((title) => title.trim().toLowerCase());
  const indexes = Object.fromEntries(Object.entries(DEFAULT_COLUMNS).map(([field, defaults]) => {
    const wanted = columns[field] ? [columns[field]] : defaults;
    const index = wanted.map((title) => titles.indexOf(title.trim().toLowerCase())).find((found) => found >= 0);
    if (index === undefined) throw new Error(`No "${wanted.join('" or "')}" column in the CSV (columns: ${header.join(", ")}). Use --${field}-column.`);
    return [field, index];
  }));
  return lines.map((line, i) => ({
    row: i + 2,
    ...Object.fromEntries(Object.entries(indexes).map(([field, index]) => [field, String(line[index] ?? "").trim()])),
  }));
};

// Digits with the country code, so "050-123 4567", "+972501234567" and "00972 50 1234567" are one phone. null if unusable.
export const normalizePhone = (raw, countryCode) => {
  const text = String(raw ?? "").normalize("NFKC").replace(/[​-‏‪-‮⁦-⁩]/g, "").trim();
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
  // Every copy of a repeated wallet or phone is disqualified, not just the later ones.
  const wallets = countBy(checked, (entry) => entry.address);
  const phones = countBy(checked, (entry) => entry.normalizedPhone);
  const excludedSet = new Set(excluded.map((address) => address.toLowerCase()));
  const bidders = await chain.bidders();

  const results = [];
  for (const entry of checked) {
    const reasons = [];
    if (!entry.name) reasons.push("missing_name");
    if (!entry.normalizedPhone) reasons.push("invalid_phone");
    else if (phones.get(entry.normalizedPhone) > 1) reasons.push("duplicate_phone");
    if (!entry.address) reasons.push("invalid_code");
    else {
      if (wallets.get(entry.address) > 1) reasons.push("duplicate_wallet");
      if (!bidders.has(entry.address.toLowerCase())) reasons.push("no_bid");
      else if (excludedSet.has(entry.address.toLowerCase()) || (await chain.isStaff(entry.address))) reasons.push("excluded_wallet");
    }
    if (disqualifiedRows.includes(entry.row)) reasons.push("disqualified_by_operator");
    results.push({ ...entry, reasons });
  }
  return results;
};

export const pickWinner = (results, random = randomInt) => {
  const eligible = results.filter((entry) => entry.reasons.length === 0);
  return eligible.length ? eligible[random(eligible.length)] : null;
};
