// The auction's single public text field is stored on chain as "title\ndescription".
// Users see two inputs (title, description); this is the one place that joins and splits them.
// The on-chain format is unchanged: old auctions without a newline are all title.
export const AUCTION_TEXT_MAX_BYTES = 1200;

export const utf8Bytes = (text) => {
  let total = 0;
  for (const char of String(text ?? "")) {
    const code = char.codePointAt(0);
    total += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return total;
};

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

export const auctionTextBytes = (title, description) => utf8Bytes(joinAuctionText(title, description));

// Returns an error message, or "" when the pair can be saved.
export const validateAuctionText = (title, description, max = AUCTION_TEXT_MAX_BYTES) => {
  if (!cleanTitle(title)) return "Title is required";
  if (auctionTextBytes(title, description) > max) {
    return `Title and description together can be at most ${max} bytes (Hebrew and other non-Latin letters use 2 or more bytes each)`;
  }
  return "";
};

// One line for exports and logs: "title | description" with line breaks collapsed (nothing is dropped).
export const flattenAuctionText = (text) => {
  const { title, description } = splitAuctionText(text);
  const body = description.split(/\s+/).filter(Boolean).join(" ");
  return body ? `${title} | ${body}` : title;
};
