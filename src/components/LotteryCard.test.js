import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { Wallet, getBytes } from "ethers";
import LotteryCard from "./LotteryCard";
import ContributeForm from "./ContributeForm";
import AccountPage from "../pages/Account/AccountPage";
import { checkBidOnChain, forgetBidChecks, hasBid, rememberBid } from "../real_ethereum/wallets/lotteryEntry";
import { recoverLotteryAddress } from "../real_ethereum/wallets/lotteryCode.mjs";
import { readOnlyBatchCall, readOnlyCall } from "../real_ethereum/readOnly";
import { getEthereumAccounts, getEthereumProvider } from "../real_ethereum/ethereumProvider";
import { scanParticipantView } from "../tests/participantWording";

const FACTORY = "0x00000000000000000000000000000000000000fa";
const me = new Wallet(`0x${"1".padStart(64, "0")}`);
const seller = "0x00000000000000000000000000000000000000aa";
const FORM = "https://docs.google.com/forms/d/e/FORM/viewform?usp=pp_url&entry.1={code}";

const mockSend = jest.fn();
let mockAccount = "";
jest.mock("../real_ethereum/campaign", () => () => ({ methods: { contribute: () => ({ send: (...a) => mockSend(...a) }) } }));
jest.mock("../real_ethereum/readOnly", () => ({ readOnlyCall: jest.fn(), readOnlyBatchCall: jest.fn() }));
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
  forgetBidChecks();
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
// The bid form with the card next to it, wired as on the auction page (see ShowAuctionPage.lottery.test.js).
const BidWithCard = (props) => {
  const [bid, setBid] = React.useState({ account: "", number: 0 });
  return (
    <>
      <ContributeForm address="0xabc" endTime={Math.floor(Date.now() / 1000) + 600} minimumContribution="10" highestBid="50" userBid={0} remainingBudget="200"
        onBidConfirmed={(account) => setBid((previous) => ({ account, number: previous.number + 1 }))} {...props} />
      {bid.account && <LotteryCard address={bid.account} bidNumber={bid.number} afterBid />}
    </>
  );
};
const bidForm = (props) => render(<BidWithCard {...props} />);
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

test("only the built-in account is supported: nothing is shown or signed otherwise", async () => {
  process.env.REACT_APP_WALLET_MODE = "metamask";
  render(<LotteryCard address={me.address} />);
  await flush();
  expect(screen.queryByTestId("lottery-card")).toBeNull();
  expect(request).not.toHaveBeenCalled();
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
  jest.spyOn(console, "warn").mockImplementation(() => {});
  bidForm({ onSuccessfulBid: async () => { throw new Error("refresh failed"); } });
  expect(screen.queryByTestId("lottery-card")).toBeNull();
  await placeBid();
  expect(hasBid(me.address)).toBe(true);
  expect(screen.queryByRole("alert")).toBeNull(); // the bid went through
  expect(screen.getByTestId("lottery-card").closest("form")).toBeNull();
  // After a bid the form button is the main action: first, full width and contained, ahead of the code and Copy.
  expect(screen.getByRole("heading", { name: "Enter the lottery now" })).toBeTruthy();
  const link = screen.getByRole("link", { name: "Open the lottery form" });
  expect(link.className).toMatch(/MuiButton-contained/);
  expect(link.className).toMatch(/MuiButton-fullWidth/);
  expect(link.compareDocumentPosition(screen.getByLabelText("Lottery code")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByRole("button", { name: "Copy code" }).className).toMatch(/MuiButton-text/);
  expect(scanParticipantView(screen.getByTestId("lottery-card")).words).toEqual([]);
});

test("a refused bid shows no card", async () => {
  mockSend.mockRejectedValue(new Error("Bid must exceed current highest"));
  bidForm();
  await placeBid();
  expect(hasBid(me.address)).toBe(false);
  expect(screen.queryByTestId("lottery-card")).toBeNull();
});

test("the card appears on the receipt, without waiting for the auction refresh or the code", async () => {
  let confirm;
  let sign;
  mockSend.mockReturnValue(new Promise((resolve) => { confirm = resolve; }));
  request.mockImplementation(({ params }) => new Promise((resolve) => { sign = () => resolve(me.signMessage(getBytes(params[0]))); }));
  const onSuccessfulBid = jest.fn(() => new Promise(() => {})); // the refresh never finishes
  bidForm({ onSuccessfulBid });
  await placeBid();
  expect(screen.queryByTestId("lottery-card")).toBeNull(); // sent, not confirmed yet

  await act(async () => { confirm({ events: {} }); });
  await flush();
  expect(onSuccessfulBid).toHaveBeenCalled();
  expect(screen.getByTestId("lottery-card")).toBeTruthy();
  expect(screen.getByText("Preparing your code...")).toBeTruthy();
  expect(screen.getByText("Bid placed successfully!")).toBeTruthy(); // already there when the card is scrolled to

  await act(async () => { sign(); });
  await flush();
  expect(recoverLotteryAddress(shownCode(), context)).toBe(me.address);
});

test("a bid that fails after being sent shows no card", async () => {
  let fail;
  mockSend.mockReturnValue(new Promise((_resolve, reject) => { fail = reject; }));
  bidForm();
  await placeBid();
  await act(async () => { fail(new Error("Transaction has been reverted by the EVM")); });
  await flush();
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(screen.queryByTestId("lottery-card")).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

test("after a bid the card is scrolled into view; on the Account page it is not", async () => {
  const scrollIntoView = jest.fn();
  Element.prototype.scrollIntoView = scrollIntoView;
  try {
    const page = render(<LotteryCard address={me.address} />);
    await flush();
    expect(scrollIntoView).not.toHaveBeenCalled();
    page.unmount();

    bidForm();
    await placeBid();
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest" });
    expect(scrollIntoView.mock.instances[scrollIntoView.mock.instances.length - 1]).toBe(screen.getByTestId("lottery-card"));

    scrollIntoView.mockClear();
    await placeBid(); // the card is already there
    expect(scrollIntoView).toHaveBeenCalled();
  } finally {
    delete Element.prototype.scrollIntoView;
  }
});

test("the bid is recorded while the lottery is off, so the Account page offers the code once it is on", async () => {
  delete process.env.REACT_APP_LOTTERY_DRAW_ID;
  bidForm();
  await placeBid();
  expect(screen.queryByTestId("lottery-card")).toBeNull();
  expect(hasBid(me.address)).toBe(true);
});

const accountPage = () => render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><AccountPage /></MemoryRouter>);
// A factory with `answers.length` auctions; each answer is what approvers(me) gives there, or an Error for a failed read.
const chainAnswers = (answers) => {
  readOnlyCall.mockImplementation(async () => answers.map((_, i) => `auction-${i}`));
  readOnlyBatchCall.mockImplementation(async (createCalls) => createCalls({
    campaign: (item) => ({ methods: { approvers: (who) => ({ item, who }) } }),
  }).map(({ item, who }) => {
    const answer = answers[Number(item.split("-")[1])];
    return answer instanceof Error || who !== me.address ? { status: "rejected", reason: answer } : { status: "fulfilled", value: answer };
  }));
};

test("the Account page shows the code when the marker is set, without reading the chain", async () => {
  rememberBid(me.address);
  accountPage();
  await flush();
  expect(recoverLotteryAddress(shownCode(), context)).toBe(me.address);
  expect(screen.getByRole("heading", { name: "Prize lottery" })).toBeTruthy();
  expect(readOnlyCall).not.toHaveBeenCalled();
});

test("without the marker the Account page asks the chain, and a bid there shows the code", async () => {
  // 40 auctions (several batches); the oldest has the bid and one newer read fails.
  chainAnswers([true, ...Array(38).fill(false), new Error("rpc")]);
  accountPage();
  await flush();
  expect(recoverLotteryAddress(shownCode(), context)).toBe(me.address);
  expect(hasBid(me.address)).toBe(true);
});

test.each([
  ["no bid anywhere", [false, false], false],
  ["a failed read and no bid found", [false, new Error("rpc")], null],
])("%s: no card and no marker", async (_label, answers, expected) => {
  chainAnswers(answers);
  accountPage();
  await flush();
  expect(screen.queryByTestId("lottery-card")).toBeNull();
  expect(hasBid(me.address)).toBe(false);
  expect(await checkBidOnChain(me.address)).toBe(expected);
});

test("an unreachable chain is unknown, not an error", async () => {
  readOnlyCall.mockRejectedValue(new Error("offline"));
  accountPage();
  await flush();
  expect(screen.queryByTestId("lottery-card")).toBeNull();
  expect(await checkBidOnChain(me.address)).toBeNull();
});

test("with the lottery off the Account page reads nothing", async () => {
  delete process.env.REACT_APP_LOTTERY_FORM_URL;
  accountPage();
  await flush();
  expect(readOnlyCall).not.toHaveBeenCalled();
  expect(screen.queryByTestId("lottery-card")).toBeNull();
});
