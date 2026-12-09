import {
  AUCTION_TEXT_MAX_BYTES,
  auctionTextBytes,
  joinAuctionText,
  splitAuctionText,
  validateAuctionText,
  flattenAuctionText,
} from "./auctionText";

test("an empty description stores just the title", () => {
  expect(joinAuctionText("Shoe size", "")).toBe("Shoe size");
  expect(joinAuctionText("Shoe size", "   ")).toBe("Shoe size");
  expect(joinAuctionText("Shoe size")).toBe("Shoe size");
});

test("title and description are joined with one newline", () => {
  expect(joinAuctionText("Shoe size", "EU men's size")).toBe("Shoe size\nEU men's size");
});

test("text without a newline is all title (existing auctions keep working)", () => {
  expect(splitAuctionText("my shoe size")).toEqual({ title: "my shoe size", description: "" });
  expect(splitAuctionText("")).toEqual({ title: "", description: "" });
  expect(splitAuctionText(undefined)).toEqual({ title: "", description: "" });
});

test("a multi-line description splits only at the first newline", () => {
  const stored = joinAuctionText("Title", "line one\n\nline three");
  expect(stored).toBe("Title\nline one\n\nline three");
  expect(splitAuctionText(stored)).toEqual({ title: "Title", description: "line one\n\nline three" });
});

test("a newline typed in the title is removed", () => {
  expect(joinAuctionText("Two\nlines\r\ntitle", "desc")).toBe("Two lines title\ndesc");
  expect(splitAuctionText(joinAuctionText("A\nB", "")).description).toBe("");
});

test("join then split round-trips and handles CRLF", () => {
  expect(splitAuctionText(joinAuctionText("T", "a\r\nb"))).toEqual({ title: "T", description: "a\nb" });
  expect(splitAuctionText("T\r\nbody")).toEqual({ title: "T", description: "body" });
});

test("the byte limit counts the joined text, including the newline and multi-byte letters", () => {
  expect(auctionTextBytes("ab", "cd")).toBe(5);
  expect(auctionTextBytes("שלום", "")).toBe(8);
  const hebrew = "א".repeat(AUCTION_TEXT_MAX_BYTES / 2 - 1); // 1198 bytes
  expect(validateAuctionText("t", hebrew)).toBe(""); // 1 + 1 + 1198 = 1200
  expect(validateAuctionText("t", `${hebrew}א`)).toMatch(/at most 1200 bytes/);
  expect(validateAuctionText("א".repeat(601), "")).toMatch(/at most 1200 bytes/); // 1202 bytes, 601 chars
});

test("an empty title is rejected", () => {
  expect(validateAuctionText("  \n ", "desc")).toBe("Title is required");
});

test("flattenAuctionText gives one line with nothing dropped", () => {
  expect(flattenAuctionText("Title")).toBe("Title");
  expect(flattenAuctionText("Title" + String.fromCharCode(10) + "line one" + String.fromCharCode(10, 10) + "line two")).toBe("Title | line one line two");
});
