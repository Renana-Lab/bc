import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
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
  const description = "EU men's\nworn twice";
  const icon = () => screen.getByRole("button", { name: "About this item" });

  test("bold title and an info icon; the description is not on the card", () => {
    render(<AuctionExcerpt title="Shoe size" description={description} />);
    expect(screen.getByText("Shoe size").tagName).toBe("STRONG");
    expect(icon()).toBeTruthy();
    expect(screen.queryByText(/worn twice/)).toBeNull();
  });

  test("no description, no icon", () => {
    render(<AuctionExcerpt title="Shoe size" description="" />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  test("hover shows the full description and keeps the icon's name", async () => {
    render(<AuctionExcerpt title="Shoe size" description={description} />);
    fireEvent.mouseOver(icon());
    expect((await screen.findByRole("tooltip")).textContent).toBe(description);
    expect(icon()).toBeTruthy();
  });

  test("a tap shows the description and it stays for about four seconds", () => {
    jest.useFakeTimers();
    try {
      render(<AuctionExcerpt title="Shoe size" description={description} />);
      fireEvent.touchStart(icon());
      act(() => jest.advanceTimersByTime(0));
      fireEvent.touchEnd(icon());
      act(() => jest.advanceTimersByTime(3500));
      expect(screen.getByRole("tooltip").textContent).toBe(description);
      act(() => jest.advanceTimersByTime(2000));
      act(() => jest.advanceTimersByTime(1000)); // fade-out
      expect(screen.queryByRole("tooltip")).toBeNull();
    } finally { jest.useRealTimers(); }
  });

  test("the icon is keyboard focusable", () => {
    render(<AuctionExcerpt title="Shoe size" description={description} />);
    expect(icon().tabIndex).toBe(0);
  });
});
