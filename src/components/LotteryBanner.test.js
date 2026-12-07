import React from "react";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { Wallet, getBytes } from "ethers";
import AuctionsListPage from "../pages/AuctionsList/AuctionsListPage";
import LotteryBanner from "./LotteryBanner";
import { forgetBidChecks, rememberBid } from "../real_ethereum/wallets/lotteryEntry";
import { recoverLotteryAddress } from "../real_ethereum/wallets/lotteryCode.mjs";
import { readOnlyBatchCall, readOnlyCall } from "../real_ethereum/readOnly";
import { getEthereumProvider } from "../real_ethereum/ethereumProvider";
import { setWalletSessionAccount } from "../telemetry/walletSession";
import { scanParticipantView } from "../tests/participantWording";

const FACTORY = "0x00000000000000000000000000000000000000fa";
const me = new Wallet(`0x${"1".padStart(64, "0")}`);
const account = me.address.toLowerCase(); // the list page knows the account in lower case
const FORM = "https://docs.google.com/forms/d/e/FORM/viewform?usp=pp_url&entry.1={code}";
const context = { drawId: "draw-1", chainId: 23295, factoryAddress: FACTORY };

jest.mock("./Layout", () => ({ __esModule: true, default: ({ children }) => <div>{children}</div> }));
jest.mock("../real_ethereum/readOnly", () => ({ readOnlyCall: jest.fn(), readOnlyBatchCall: jest.fn() }));
jest.mock("../real_ethereum/ethereumProvider", () => ({ getEthereumAccounts: jest.fn(async () => []), getEthereumProvider: jest.fn() }));
jest.mock("../real_ethereum/marketConfig", () => ({
  getActiveFactoryAddress: () => "0x00000000000000000000000000000000000000fa",
  subscribeToMarketChanges: () => () => {},
}));
jest.mock("../real_ethereum/socketFactory", () => ({
  campaignSocket: jest.fn(() => { throw new Error("no sockets"); }),
  factorySocket: jest.fn(() => { throw new Error("no sockets"); }),
  shouldLimitLiveEventLoad: () => true,
}));
jest.mock("../real_ethereum/activeAuctionRegistry", () => ({ publishActiveAuctions: jest.fn() }));

const request = jest.fn();
const flush = async () => { for (let i = 0; i < 20; i += 1) await act(async () => { await Promise.resolve(); }); };
const inRouter = (element) => <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>{element}</MemoryRouter>;
const banner = () => screen.queryByTestId("lottery-banner");
// One auction on the factory; approvers(me) answers `bid`.
const chainAnswers = (bid) => {
  readOnlyCall.mockImplementation(async () => ["auction-0"]);
  readOnlyBatchCall.mockImplementation(async () => [{ status: "fulfilled", value: bid }]);
};

beforeEach(() => {
  process.env.REACT_APP_WALLET_MODE = "local";
  process.env.REACT_APP_LOTTERY_FORM_URL = FORM;
  process.env.REACT_APP_LOTTERY_DRAW_ID = "draw-1";
  window.localStorage.clear();
  forgetBidChecks();
  setWalletSessionAccount(account);
  request.mockReset().mockImplementation(async ({ params }) => me.signMessage(getBytes(params[0])));
  getEthereumProvider.mockReturnValue({ request });
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
  for (const name of ["REACT_APP_WALLET_MODE", "REACT_APP_LOTTERY_FORM_URL", "REACT_APP_LOTTERY_DRAW_ID"]) delete process.env[name];
});

test("a participant who bid sees the banner while the list is still loading, with the pre-filled form and the Account link", async () => {
  rememberBid(account);
  readOnlyCall.mockImplementation(() => new Promise(() => {}));
  readOnlyBatchCall.mockImplementation(() => new Promise(() => {}));
  const view = render(inRouter(<AuctionsListPage />));
  await flush();
  expect(screen.getByText("Finding the latest auctions")).toBeTruthy();
  expect(screen.getByText("You placed a bid, so you can enter the prize lottery")).toBeTruthy();
  const href = screen.getByRole("link", { name: "Open the lottery form" }).getAttribute("href");
  const code = new URL(href).searchParams.get("entry.1");
  expect(recoverLotteryAddress(code, context)).toBe(me.address);
  expect(screen.getByRole("link", { name: "See your code on the Account page" }).getAttribute("href")).toBe("/account");
  expect(scanParticipantView(banner()).words).toEqual([]);
  view.unmount();
});

test("without the marker the chain is asked, only once the page allows it, and only once per page load", async () => {
  chainAnswers(true);
  const view = render(inRouter(<LotteryBanner address={account} canCheckChain={false} />));
  await flush();
  expect(readOnlyCall).not.toHaveBeenCalled();
  expect(banner()).toBeNull();
  view.rerender(inRouter(<LotteryBanner address={account} canCheckChain />));
  await flush();
  expect(banner()).toBeTruthy();
  expect(readOnlyCall).toHaveBeenCalledTimes(1);
});

test("no banner for someone who never bid, and the chain is not re-read on the next visit", async () => {
  chainAnswers(false);
  const first = render(inRouter(<LotteryBanner address={account} canCheckChain />));
  await flush();
  expect(banner()).toBeNull();
  first.unmount();
  render(inRouter(<LotteryBanner address={account} canCheckChain />));
  await flush();
  expect(banner()).toBeNull();
  expect(readOnlyCall).toHaveBeenCalledTimes(1);
  expect(request).not.toHaveBeenCalled();
});

test("the button waits for the code, and offers a retry if signing fails", async () => {
  rememberBid(account);
  let fail;
  request.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  render(inRouter(<LotteryBanner address={account} canCheckChain />));
  await flush();
  expect(screen.getByRole("button", { name: "Preparing your code..." }).disabled).toBe(true);
  await act(async () => { fail(new Error("locked")); });
  await flush();
  await act(async () => { screen.getByRole("button", { name: "Try again" }).click(); });
  await flush();
  expect(screen.getByRole("link", { name: "Open the lottery form" })).toBeTruthy();
});

test.each([
  ["the form URL is not set", "REACT_APP_LOTTERY_FORM_URL", ""],
  ["the draw id is not set", "REACT_APP_LOTTERY_DRAW_ID", ""],
  ["an external account is used", "REACT_APP_WALLET_MODE", "metamask"],
])("hidden, with nothing read or signed, when %s", async (_label, name, value) => {
  process.env[name] = value;
  rememberBid(account);
  render(inRouter(<LotteryBanner address={account} canCheckChain />));
  await flush();
  expect(banner()).toBeNull();
  expect(readOnlyCall).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});
