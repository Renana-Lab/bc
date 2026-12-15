// Pure helpers for the marketplace seller-bots card (MarketSellerBotsCard.js): the editable draft, the saved payload,
// and the 409 "keep my edits" rebase. Each item's single stored description is "title\ndescription".

// A title is one line: any line break becomes a space.
const LINE_BREAKS = new RegExp("[" + String.fromCharCode(10, 13, 0x2028, 0x2029) + "]+", "g");
export const toSingleLine = (text) => String(text ?? "").replace(LINE_BREAKS, " ");
export const cleanTitle = (title) => toSingleLine(title).trim();
export const joinAuctionText = (title, description) => {
  const cleanDescription = String(description ?? "").replace(/\r\n?/g, "\n").trim();
  const head = cleanTitle(title);
  return cleanDescription ? `${head}\n${cleanDescription}` : head;
};
export const splitAuctionText = (text) => {
  const value = String(text ?? "").replace(/\r\n?/g, "\n");
  const at = value.indexOf("\n");
  if (at === -1) return { title: value.trim(), description: "" };
  return { title: value.slice(0, at).trim(), description: value.slice(at + 1).trim() };
};
// The size the server checks: characters of the joined text.
export const auctionTextChars = (title, description) => joinAuctionText(title, description).length;

// UTF-8 length without TextEncoder (older jsdom has none).
export const utf8Length = (text) => {
  let total = 0;
  for (const char of String(text ?? "")) {
    const code = char.codePointAt(0);
    total += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return total;
};

export const presenceLabel = (presence) => {
  if (!presence) return "Unknown";
  if (presence.state === "active") return presence.count === null || presence.count === undefined ? "Active" : `Active ${presence.count}`;
  if (presence.state === "idle") return "Idle";
  return "Unknown";
};

export const emptyItem = () => ({ title: "", details: "", payload: "", minimumBid: 1, durationMinutes: 5, quantity: 1, created: 0, payloadBytes: 0 });

// The editable copy: numbers as strings while typing.
// Each item's single stored description is edited as two fields (title, details) and joined again on save.
export const toDraft = (config) => {
  const draft = JSON.parse(JSON.stringify(config));
  for (const bot of draft.bots || []) {
    bot.items = (bot.items || []).map((item) => {
      const { title, description } = splitAuctionText(item.description);
      return { ...item, title, details: description };
    });
  }
  return draft;
};

export const itemTextError = (item, max, measure = auctionTextChars) => !cleanTitle(item.title) || measure(item.title, item.details) > max;
export const toNumber = (value) => (typeof value === "number" ? value : /^-?\d+(\.\d+)?$/.test(String(value).trim()) ? Number(value) : NaN);
export const toPayload = (draft) => ({
  enabled: draft.enabled === true,
  presenceMode: draft.presenceMode,
  minActiveParticipants: toNumber(draft.minActiveParticipants),
  activeWindowMinutes: toNumber(draft.activeWindowMinutes),
  idleGraceMinutes: toNumber(draft.idleGraceMinutes),
  allowBuyerBotsOnSellerAuctions: draft.allowBuyerBotsOnSellerAuctions === true,
  bots: draft.bots.map((bot) => ({
    id: bot.id, running: bot.running === true, maxConcurrentOpen: toNumber(bot.maxConcurrentOpen), spacingSeconds: toNumber(bot.spacingSeconds),
    items: bot.items.map((item) => ({
      ...(item.slot ? { slot: item.slot } : {}), description: joinAuctionText(item.title, item.details), payload: item.payload || "", minimumBid: toNumber(item.minimumBid),
      durationMinutes: toNumber(item.durationMinutes), quantity: toNumber(item.quantity), ...(item.resetProgress ? { resetProgress: true } : {}),
    })),
  })),
});

// Overwrite after a 409 keeps the admin's edits, but never undoes a STOP made elsewhere since the edit began: Stop all
// (enabled true -> false) or a bot switched off (running true -> false, by another admin or the job pausing it after
// errors) stays off in the draft. The admin can switch it on again deliberately. Returns { draft, kept: [labels] }.
// The draft's items already carry the edited title/details: they are copied as they are, never split again from the
// stored description (that would throw the admin's text edits away). Only an item without them is split.
export const keepStopsMadeElsewhere = (draft, base, live) => {
  const next = JSON.parse(JSON.stringify(draft));
  for (const bot of next.bots || []) {
    bot.items = (bot.items || []).map((item) => {
      if (typeof item.title === "string") return item;
      const { title, description } = splitAuctionText(item.description);
      return { ...item, title, details: description };
    });
  }
  const kept = [];
  if (base?.enabled === true && live?.enabled !== true && next.enabled === true) { next.enabled = false; kept.push("Stop all"); }
  const baseBots = new Map((base?.bots || []).map((bot) => [bot.id, bot]));
  const liveBots = new Map((live?.bots || []).map((bot) => [bot.id, bot]));
  for (const bot of next.bots || []) {
    const before = baseBots.get(bot.id);
    const now = liveBots.get(bot.id);
    if (before?.running === true && now && now.running !== true && bot.running === true) {
      bot.running = false;
      if (now.lastError) bot.lastError = now.lastError;
      kept.push(now.lastError ? `${bot.id} (paused: ${now.lastError})` : bot.id);
    }
  }
  return { draft: next, kept };
};
