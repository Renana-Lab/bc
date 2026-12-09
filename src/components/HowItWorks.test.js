import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import HowItWorks, { HOW_IT_WORKS_KEY } from "./HowItWorks";

beforeEach(() => window.localStorage.clear());

test("shows the four steps the first time", () => {
  render(<HowItWorks />);
  expect(screen.getByText("How it works")).toBeTruthy();
  expect(screen.getAllByRole("listitem")).toHaveLength(4);
});

test("Got it hides the box and remembers it", () => {
  const { unmount } = render(<HowItWorks />);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss how it works" }));
  expect(screen.queryByTestId("how-it-works")).toBeNull();
  expect(window.localStorage.getItem(HOW_IT_WORKS_KEY)).toBe("1");
  unmount();
  render(<HowItWorks />);
  expect(screen.queryByTestId("how-it-works")).toBeNull();
});

test("blocked storage does not break it: shown, and closable for this visit", () => {
  const get = jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
  const set = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
  render(<HowItWorks />);
  expect(screen.getByTestId("how-it-works")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss how it works" }));
  expect(screen.queryByTestId("how-it-works")).toBeNull();
  get.mockRestore();
  set.mockRestore();
});
