import React from "react";
import { render, screen } from "@testing-library/react";
import AuctionStatusChip, { AuctionExcerpt, getAuctionStatus } from "./AuctionStatusChip";

describe("getAuctionStatus", () => {
  const now = 1_000;
  test("open while the end time is in the future", () => {
    expect(getAuctionStatus({ endTime: 2_000, now })).toBe("open");
  });
  test("ended but not finalized is its own state", () => {
    expect(getAuctionStatus({ endTime: 500, now, closed: false })).toBe("ended");
  });
  test("closed once finalized", () => {
    expect(getAuctionStatus({ endTime: 500, now, closed: true })).toBe("closed");
  });
  test("exactly at the end time bidding is over", () => {
    expect(getAuctionStatus({ endTime: 1_000, now })).toBe("ended");
  });
  test("cancelled wins over everything", () => {
    expect(getAuctionStatus({ cancelled: true, endTime: 2_000, now })).toBe("cancelled");
  });
});

test.each([
  ["open", "OPEN"],
  ["ended", "ENDED"],
  ["closed", "CLOSED"],
  ["cancelled", "CANCELLED"],
])("the %s chip says %s", (status, label) => {
  render(<AuctionStatusChip status={status} />);
  const chip = screen.getByTestId("auction-status-chip");
  expect(chip.textContent).toBe(label);
  expect(chip.getAttribute("data-status")).toBe(status);
  expect(chip.getAttribute("title")).toBeTruthy();
});

describe("AuctionExcerpt", () => {
  test("bold title, then the description", () => {
    render(<AuctionExcerpt title="Shoe size" description={"EU men's\nworn twice"} />);
    expect(screen.getByText("Shoe size").tagName).toBe("STRONG");
    expect(screen.getByTestId("auction-excerpt").textContent).toBe("EU men's\nworn twice");
  });
  test("no description, no excerpt line", () => {
    render(<AuctionExcerpt title="Shoe size" description="" />);
    expect(screen.queryByTestId("auction-excerpt")).toBeNull();
  });
});
