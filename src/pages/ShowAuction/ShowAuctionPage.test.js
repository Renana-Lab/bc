import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { retrySettings } from "./fetchRetry";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import { getRemainingBudget } from "../AuctionsList/AuctionsListPage";
import { campaignSocket } from "../../real_ethereum/socketFactory";
import ShowAuctionPage from "./ShowAuctionPage";
import { readOnlyCall } from "../../real_ethereum/readOnly";
import { getEthereumAccounts, waitForEthereumProvider } from "../../real_ethereum/ethereumProvider";

jest.mock("../../components/Layout", () => ({ __esModule: true, default: ({ children }) => <div>{children}</div> }));
jest.mock("../../components/ContributeForm", () => ({ __esModule: true, default: () => <div>Bid form</div> }));
jest.mock("../AuctionsList/AuctionsListPage", () => ({
  getRemainingBudget: jest.fn(), invalidateRemainingBudgetCache: jest.fn(), setRemainingBudgetCache: jest.fn(),
}));
jest.mock("../../real_ethereum/campaign", () => ({ __esModule: true, default: () => ({ methods: {} }) }));
jest.mock("../../real_ethereum/confidentialData", () => ({ readWinnerData: jest.fn(async () => "") }));
jest.mock("../../real_ethereum/readOnly", () => ({ readOnlyCall: jest.fn() }));
jest.mock("../../real_ethereum/socketFactory", () => ({ campaignSocket: jest.fn(() => { throw new Error("no sockets"); }) }));
jest.mock("../../real_ethereum/marketConfig", () => ({ getActiveFactoryAddress: jest.fn() }));
jest.mock("../../real_ethereum/budget", () => ({ notifyBudgetChanged: jest.fn() }));
jest.mock("../../real_ethereum/activeAuctionRegistry", () => ({ markAuctionClosed: jest.fn() }));
jest.mock("../../real_ethereum/ethereumProvider", () => ({
  getEthereumAccounts: jest.fn(), waitForEthereumProvider: jest.fn(),
}));

const manager = "0x00000000000000000000000000000000000000aa";
const visitor = "0x00000000000000000000000000000000000000bb";
const flush = async () => { await act(async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); }); };

// getListSummary: [min, _, approvers, manager, highestBid, desc, highestBidder, endTime, closed]
const summary = (endTime, closed) => ["1", "0", "0", manager, "0", "desc", "0x0000000000000000000000000000000000000000", String(endTime), closed];
const mockChain = (endTime, closed = false) => {
  readOnlyCall.mockImplementation(async (fn) => {
    const name = [];
    const proxy = (path) => new Proxy(() => {}, {
      get: (_, key) => proxy([...path, key]),
      apply: () => ({ path }),
    });
    const spec = fn({ campaign: () => ({ methods: new Proxy({}, { get: (_, method) => () => ({ method }) }) }) });
    const method = spec?.method; name.push(method);
    if (method === "getListSummary") return summary(endTime, closed);
    if (method === "getTransactions") return [];
    if (method === "getUserAuctionStatus") return [false, "0", false];
    return null;
  });
};
const renderPage = () => render(
  <MemoryRouter initialEntries={["/auction/0xabc"]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
    <Routes><Route path="/auction/:address" element={<ShowAuctionPage />} /></Routes>
  </MemoryRouter>,
);

beforeEach(() => {
  retrySettings.attempts = 4;
  retrySettings.delaysMs = [0, 0, 0];
  jest.useFakeTimers();
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  getEthereumAccounts.mockResolvedValue([visitor]);
  waitForEthereumProvider.mockResolvedValue({});
  getRemainingBudget.mockResolvedValue("1000");
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => { jest.useRealTimers(); });

test("the bid form disappears when the end time passes while the page is open", async () => {
  const endTime = Math.floor(Date.now() / 1000) + 5;
  mockChain(endTime);
  renderPage(); await flush();
  expect(screen.getByText("Bid form")).toBeTruthy();
  await act(async () => { jest.advanceTimersByTime(6000); });
  expect(screen.queryByText("Bid form")).toBeNull();
});

test("a non-participant sees that the auction ended and awaits finalization", async () => {
  mockChain(Math.floor(Date.now() / 1000) - 60, false);
  renderPage(); await flush();
  expect(screen.queryByText("Bid form")).toBeNull();
  expect(screen.getByText("This auction has ended and is awaiting finalization.")).toBeTruthy();
});

test("a non-participant sees a plain ended message once the auction is closed", async () => {
  mockChain(Math.floor(Date.now() / 1000) - 60, true);
  renderPage(); await flush();
  expect(screen.getByText("This auction has ended.")).toBeTruthy();
});

test("highest bidder and bidding history show configured bidder names", async () => {
  const bot = "0x00000000000000000000000000000000000000cc";
  process.env.REACT_APP_BIDDER_NAMES = JSON.stringify({ [bot]: "Bot Carol" });
  readOnlyCall.mockImplementation(async (fn) => {
    const spec = fn({ campaign: () => ({ methods: new Proxy({}, { get: (_, method) => () => ({ method }) }) }) });
    const method = spec?.method;
    if (method === "getListSummary") {
      return ["1", "0", "1", manager, "5", "desc", bot, String(Math.floor(Date.now() / 1000) - 600), true];
    }
    if (method === "getTransactions") return [{ bidderAddress: bot, value: "5", time: "1" }];
    if (method === "getUserAuctionStatus") return [false, "0", false];
    return null;
  });
  getEthereumAccounts.mockResolvedValue([manager]);
  renderPage(); await flush();
  await act(async () => { screen.getByText("Display Bidding History").click(); });
  expect(screen.getAllByText(/Bot Carol/).length).toBeGreaterThan(0);
  expect(screen.queryByText(bot)).toBeNull();
  expect(screen.getByText("Bidder Identifier")).toBeTruthy();
  delete process.env.REACT_APP_BIDDER_NAMES;
});

describe("reading the auction can fail for a moment", () => {
  const healthy = (endTime = Math.floor(Date.now() / 1000) + 600) => async (fn) => {
    const spec = fn({ campaign: () => ({ methods: new Proxy({}, { get: (_, method) => () => ({ method }) }) }) });
    const method = spec?.method;
    if (method === "getListSummary") return summary(endTime, false);
    if (method === "getTransactions") return [];
    if (method === "getUserAuctionStatus") return [false, "0", false];
    return null;
  };
  const settle = async () => { for (let i = 0; i < 6; i += 1) await act(async () => { jest.advanceTimersByTime(50); await Promise.resolve(); }); };

  test("transient failures are retried and the error never shows", async () => {
    const ok = healthy();
    let calls = 0;
    readOnlyCall.mockImplementation(async (fn) => { calls += 1; if (calls <= 4) throw new Error("rpc not ready"); return ok(fn); });
    renderPage(); await settle();
    expect(screen.getByText("Bid form")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("a link that is not an address fails at once, without retries", async () => {
    readOnlyCall.mockImplementation(async () => { throw new Error("should not be called"); });
    render(
      <MemoryRouter initialEntries={["/auction/not-an-address"]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <Routes><Route path="/auction/:address" element={<ShowAuctionPage />} /></Routes>
      </MemoryRouter>,
    );
    await flush();
    expect(screen.getByRole("alert").textContent).toBe("Error fetching auction data");
    expect(readOnlyCall).not.toHaveBeenCalled();
  });

  test("when every attempt fails the error shows, and Try again loads the page", async () => {
    retrySettings.attempts = 1;
    const ok = healthy();
    let down = true;
    readOnlyCall.mockImplementation(async (fn) => { if (down) throw new Error("rpc down"); return ok(fn); });
    renderPage(); await settle();
    expect(screen.getByRole("alert").textContent).toBe("Error fetching auction data");
    down = false;
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Try again" })); });
    await settle();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Bid form")).toBeTruthy();
  });

  test("the error clears by itself as soon as a later refresh succeeds", async () => {
    retrySettings.attempts = 1;
    const ok = healthy();
    let down = true;
    readOnlyCall.mockImplementation(async (fn) => { if (down) throw new Error("rpc down"); return ok(fn); });
    renderPage(); await settle();
    expect(screen.getByRole("alert")).toBeTruthy();
    down = false;
    await act(async () => { jest.advanceTimersByTime(120000); });
    await settle();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Bid form")).toBeTruthy();
  });
});

describe("a refresh that fails after the page loaded", () => {
  test("keeps the last good data with a small warning, and clears it when the chain answers again", async () => {
    retrySettings.attempts = 1;
    const endTime = Math.floor(Date.now() / 1000) + 600;
    let down = false;
    readOnlyCall.mockImplementation(async (fn) => {
      if (down) throw new Error("rpc down");
      const spec = fn({ campaign: () => ({ methods: new Proxy({}, { get: (_, method) => () => ({ method }) }) }) });
      const method = spec?.method;
      if (method === "getListSummary") return summary(endTime, false);
      if (method === "getUserAuctionStatus") return [false, "0", false];
      return [];
    });
    renderPage(); await flush();
    expect(screen.getByText("Bid form")).toBeTruthy();
    down = true;
    await act(async () => { jest.advanceTimersByTime(120000); });
    await flush();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Bid form")).toBeTruthy();
    expect(screen.getByTestId("connection-warning").textContent).toBe("Connection issue, retrying...");
    down = false;
    await act(async () => { jest.advanceTimersByTime(120000); });
    await flush();
    expect(screen.queryByTestId("connection-warning")).toBeNull();
    expect(screen.getByText("Bid form")).toBeTruthy();
  });
});

describe("title and description", () => {
  const withText = (text) => readOnlyCall.mockImplementation(async (fn) => {
    const spec = fn({ campaign: () => ({ methods: new Proxy({}, { get: (_, method) => () => ({ method }) }) }) });
    const method = spec?.method;
    if (method === "getListSummary") return ["1", "0", "0", manager, "0", text, "0x0000000000000000000000000000000000000000", String(Math.floor(Date.now() / 1000) + 600), false];
    if (method === "getUserAuctionStatus") return [false, "0", false];
    return [];
  });

  test("the title is the heading and the description is shown below it", async () => {
    withText("Shoe size\nEU men's\nworn twice");
    renderPage(); await flush();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Shoe size");
    expect(screen.getByTestId("auction-description").textContent).toBe("EU men's\nworn twice");
  });

  test("an existing auction without a newline is all heading, with no description block", async () => {
    withText("my shoe size");
    renderPage(); await flush();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("my shoe size");
    expect(screen.queryByTestId("auction-description")).toBeNull();
  });
});
