import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { Wallet, getBytes } from "ethers";
import LotteryCard from "./LotteryCard";
import ContributeForm from "./ContributeForm";
import AccountPage from "../pages/Account/AccountPage";
import { hasBid, rememberBid } from "../real_ethereum/wallets/lotteryEntry";
import { recoverLotteryAddress } from "../real_ethereum/wallets/lotteryCode.mjs";
import { readOnlyCall } from "../real_ethereum/readOnly";
import { getEthereumAccounts, getEthereumProvider } from "../real_ethereum/ethereumProvider";
import { scanParticipantView } from "../tests/participantWording";

const FACTORY = "0x00000000000000000000000000000000000000fa";
const me = new Wallet(`0x${"1".padStart(64, "0")}`);
const seller = "0x00000000000000000000000000000000000000aa";
const FORM = "https://docs.google.com/forms/d/e/FORM/viewform?usp=pp_url&entry.1={code}";

const mockSend = jest.fn();
let mockAccount = "";
jest.mock("../real_ethereum/campaign", () => () => ({ methods: { contribute: () => ({ send: (...a) => mockSend(...a) }) } }));
jest.mock("../real_ethereum/readOnly", () => ({ readOnlyCall: jest.fn() }));
jest.mock("../real_ethereum/ethereumProvider", () => ({ getEthereumAccounts: jest.fn(), getEthereumProvider: jest.fn() }));
jest.mock("../real_ethereum/marketConfig", () => ({ getActiveFactoryAddress: () => "0x00000000000000000000000000000000000000fa" }));
jest.mock("./Layout", () => ({ __esModule: true, default: ({ children }) => <div>{children}</div> }));
jest.mock("../Context/Context", () => ({ useMetaMask: () => ({ account: mockAccount, status: "connected" }) }));
jest.mock("../real_ethereum/budget", () => ({ getDefaultBudget: async () => "2000", subscribeToBudgetChanges: () => () => {} }));

const request = jest.fn();
const flush = async () => { for (let i = 0; i < 20; i += 1) await act(async () => { await Promise.resolve(); }); };
const context = { drawId: "draw-1", chainId: 23295, factoryAddress: FACTORY };

beforeEach(() => {
  process.env.REACT_APP_WALLET_MODE = "local";
  process.env.REACT_APP_LOTTERY_FORM_URL = FORM;
  process.env.REACT_APP_LOTTERY_DRAW_ID = "draw-1";
  window.localStorage.clear();
  mockAccount = me.address;
  request.mockReset().mockImplementation(async ({ params }) => me.signMessage(getBytes(params[0])));
  getEthereumProvider.mockReturnValue({ request });
  getEthereumAccounts.mockResolvedValue([me.address]);
  mockSend.mockReset().mockResolvedValue({ events: {} });
  readOnlyCall.mockResolvedValue(["10", "0", "1", seller, "50", "d", seller, String(Math.floor(Date.now() / 1000) + 600), false]);
});
afterEach(() => {
  for (const name of ["REACT_APP_WALLET_MODE", "REACT_APP_LOTTERY_FORM_URL", "REACT_APP_LOTTERY_DRAW_ID"]) delete process.env[name];
});

const shownCode = () => screen.getByLabelText("Lottery code").value;
const bidForm = (props) => render(
  <ContributeForm address="0xabc" endTime={Math.floor(Date.now() / 1000) + 600} minimumContribution="10" highestBid="50" userBid={0} remainingBudget="200" {...props} />,
);
const placeBid = async () => {
  fireEvent.change(screen.getByLabelText("Total Bid"), { target: { value: "60" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Submit your bid" })); });
  await flush();
};

test("shows a code that recovers to this account, a pre-filled link and neutral wording", async () => {
  const { container } = render(<LotteryCard address={me.address} />);
  await flush();
  const code = shownCode();
  expect(recoverLotteryAddress(code, context)).toBe(me.address);
  expect(screen.getByRole("link", { name: "Open the lottery form" }).getAttribute("href")).toBe(FORM.replace("{code}", code));
  expect(scanParticipantView(container).words).toEqual([]);
});

test("Copy puts the code on the clipboard", async () => {
  const writeText = jest.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  render(<LotteryCard address={me.address} />);
  await flush();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy code" })); });
  expect(writeText).toHaveBeenCalledWith(shownCode());
  expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
});

test.each([
  ["no form URL", "REACT_APP_LOTTERY_FORM_URL", ""],
  ["no draw id", "REACT_APP_LOTTERY_DRAW_ID", ""],
  ["a form URL without {code}", "REACT_APP_LOTTERY_FORM_URL", "https://docs.google.com/forms/d/e/FORM/viewform"],
])("hidden and nothing signed with %s", async (_label, name, value) => {
  process.env[name] = value;
  render(<LotteryCard address={me.address} />);
  await flush();
  expect(screen.queryByTestId("lottery-card")).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

test("an external wallet is only asked to sign after a click", async () => {
  process.env.REACT_APP_WALLET_MODE = "metamask";
  render(<LotteryCard address={me.address} />);
  await flush();
  expect(request).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Show my lottery code" })); });
  await flush();
  expect(recoverLotteryAddress(shownCode(), context)).toBe(me.address);
});

test("a signing failure offers a retry; another account's signature is never shown", async () => {
  const other = new Wallet(`0x${"2".padStart(64, "0")}`);
  request.mockImplementationOnce(async ({ params }) => other.signMessage(getBytes(params[0])));
  render(<LotteryCard address={me.address} />);
  await flush();
  expect(screen.queryByLabelText("Lottery code")).toBeNull();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Try again" })); });
  await flush();
  expect(recoverLotteryAddress(shownCode(), context)).toBe(me.address);
});

test("a confirmed bid records it and shows the card outside the bid form, even if the follow-up fails", async () => {
  bidForm({ onSuccessfulBid: async () => { throw new Error("refresh failed"); } });
  expect(screen.queryByTestId("lottery-card")).toBeNull();
  await placeBid();
  expect(hasBid(me.address)).toBe(true);
  expect(screen.getByTestId("lottery-card").closest("form")).toBeNull();
});

test("a refused bid shows no card", async () => {
  mockSend.mockRejectedValue(new Error("Bid must exceed current highest"));
  bidForm();
  await placeBid();
  expect(hasBid(me.address)).toBe(false);
  expect(screen.queryByTestId("lottery-card")).toBeNull();
});

test("the bid is recorded while the lottery is off, so the Account page offers the code once it is on", async () => {
  delete process.env.REACT_APP_LOTTERY_DRAW_ID;
  bidForm();
  await placeBid();
  expect(screen.queryByTestId("lottery-card")).toBeNull();
  expect(hasBid(me.address)).toBe(true);
});

test("the Account page keeps the code for an account that has bid, and only for it", async () => {
  const page = () => render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><AccountPage /></MemoryRouter>);
  const first = page();
  await flush();
  expect(screen.queryByTestId("lottery-card")).toBeNull();
  first.unmount();
  rememberBid(me.address);
  page();
  await flush();
  expect(recoverLotteryAddress(shownCode(), context)).toBe(me.address);
});
