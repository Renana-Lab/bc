import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import { Wallet, getBytes } from "ethers";
import ShowAuctionPage from "./ShowAuctionPage";
import { readOnlyCall } from "../../real_ethereum/readOnly";
import { getEthereumAccounts, getEthereumProvider, waitForEthereumProvider } from "../../real_ethereum/ethereumProvider";
import { getRemainingBudget } from "../AuctionsList/AuctionsListPage";

// The real page with the real bid form: where the lottery card lives decides whether it survives.
const mockSend = jest.fn();
jest.mock("../../components/Layout", () => ({ __esModule: true, default: ({ children }) => <div>{children}</div> }));
jest.mock("../AuctionsList/AuctionsListPage", () => ({
  getRemainingBudget: jest.fn(), invalidateRemainingBudgetCache: jest.fn(), setRemainingBudgetCache: jest.fn(),
}));
jest.mock("../../real_ethereum/campaign", () => ({
  __esModule: true,
  default: () => ({ methods: { contribute: () => ({ send: (...args) => mockSend(...args) }) } }),
}));
jest.mock("../../real_ethereum/confidentialData", () => ({ readWinnerData: jest.fn(), clearWinnerDataCooldown: jest.fn() }));
jest.mock("../../real_ethereum/autoFinalize", () => ({ finalizeAuctionIfReady: jest.fn(async () => ({ finalized: true })) }));
jest.mock("../../real_ethereum/readOnly", () => ({ readOnlyCall: jest.fn() }));
jest.mock("../../real_ethereum/socketFactory", () => ({ campaignSocket: jest.fn(() => { throw new Error("no sockets"); }) }));
jest.mock("../../real_ethereum/marketConfig", () => ({ getActiveFactoryAddress: () => "0x00000000000000000000000000000000000000fa" }));
jest.mock("../../real_ethereum/budget", () => ({ notifyBudgetChanged: jest.fn() }));
jest.mock("../../real_ethereum/activeAuctionRegistry", () => ({ markAuctionClosed: jest.fn() }));
jest.mock("../../real_ethereum/ethereumProvider", () => ({
  getEthereumAccounts: jest.fn(), getEthereumProvider: jest.fn(), waitForEthereumProvider: jest.fn(),
}));

const me = new Wallet(`0x${"1".padStart(64, "0")}`);
const seller = "0x00000000000000000000000000000000000000aa";
const flush = async () => { for (let i = 0; i < 10; i += 1) await act(async () => { for (let j = 0; j < 10; j += 1) await Promise.resolve(); }); };
const advance = async (ms) => { await act(async () => { jest.advanceTimersByTime(ms); }); await flush(); };
let endTime = 0;
let chainDown = false;

import { retrySettings } from "./fetchRetry";

beforeEach(() => {
  retrySettings.attempts = 1; // these tests are about the error screen, not the retries
  jest.useFakeTimers();
  process.env.REACT_APP_WALLET_MODE = "local";
  process.env.REACT_APP_LOTTERY_FORM_URL = "https://docs.google.com/forms/d/e/FORM/viewform?entry.1={code}";
  process.env.REACT_APP_LOTTERY_DRAW_ID = "draw-1";
  window.localStorage.clear();
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  endTime = Math.floor(Date.now() / 1000) + 60;
  chainDown = false;
  getRemainingBudget.mockResolvedValue("1000"); // CRA resets mock implementations before each test
  getEthereumAccounts.mockResolvedValue([me.address]);
  waitForEthereumProvider.mockResolvedValue({});
  getEthereumProvider.mockReturnValue({ request: async ({ params }) => me.signMessage(getBytes(params[0])) });
  readOnlyCall.mockImplementation(async (fn) => {
    if (chainDown) throw new Error("offline");
    const spec = fn({ campaign: () => ({ methods: new Proxy({}, { get: (_, method) => () => ({ method }) }) }) });
    if (spec.method === "getListSummary") return ["1", "0", "1", seller, "50", "desc", seller, String(endTime), false];
    if (spec.method === "getTransactions") return [];
    if (spec.method === "getUserAuctionStatus") return [false, "0", false];
    return null;
  });
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  for (const name of ["REACT_APP_WALLET_MODE", "REACT_APP_LOTTERY_FORM_URL", "REACT_APP_LOTTERY_DRAW_ID"]) delete process.env[name];
});

// Opens the page and sends a bid whose receipt the test delivers.
const bid = async () => {
  let confirm;
  mockSend.mockImplementation(() => new Promise((resolve) => { confirm = resolve; }));
  render(
    <MemoryRouter initialEntries={["/auction/0xabc"]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <Routes><Route path="/auction/:address" element={<ShowAuctionPage />} /></Routes>
    </MemoryRouter>,
  );
  await flush();
  fireEvent.change(screen.getByLabelText("Total Bid"), { target: { value: "60" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Submit your bid" })); });
  await flush();
  return async () => { await act(async () => { confirm({ events: {} }); }); await flush(); };
};
const card = () => screen.queryByTestId("lottery-card");

test("the card stays when the auction ends", async () => {
  const confirm = await bid();
  await confirm();
  expect(card()).toBeTruthy();
  await advance(120000);
  expect(screen.queryByLabelText("Total Bid")).toBeNull();
  expect(card()).toBeTruthy();
});

test("a receipt that arrives after the end still shows the card", async () => {
  const confirm = await bid();
  await advance(120000);
  expect(screen.queryByLabelText("Total Bid")).toBeNull();
  expect(card()).toBeNull();
  await confirm();
  expect(card()).toBeTruthy();
});

test("the card and the loaded page stay when a refresh can no longer read the chain", async () => {
  const confirm = await bid();
  chainDown = true;
  await confirm();
  await advance(30000);
  expect(screen.queryByText("Error fetching auction data")).toBeNull();
  expect(screen.getByTestId("connection-warning").textContent).toBe("Connection issue, retrying...");
  expect(card()).toBeTruthy();
});
