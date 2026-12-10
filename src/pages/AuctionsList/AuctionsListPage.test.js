import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import AuctionsListPage from "./AuctionsListPage";
import { readOnlyCall, readOnlyBatchCall, readOnlyExecute } from "../../real_ethereum/readOnly";
import { __resetChainClockForTests } from "../../real_ethereum/chainClock";
import { setMarketFactoryAddress } from "../../real_ethereum/marketConfig";

jest.mock("../../components/Layout", () => ({ __esModule: true, default: ({ children }) => <div>{children}</div> }));
jest.mock("../../real_ethereum/readOnly", () => ({ readOnlyCall: jest.fn(), readOnlyBatchCall: jest.fn(), readOnlyExecute: jest.fn() }));
jest.mock("../../real_ethereum/socketFactory", () => ({
  campaignSocket: jest.fn(() => { throw new Error("no sockets"); }),
  factorySocket: jest.fn(() => { throw new Error("no sockets"); }),
  shouldLimitLiveEventLoad: () => true,
}));
jest.mock("../../real_ethereum/ethereumProvider", () => ({ getEthereumAccounts: jest.fn(async () => []) }));
jest.mock("../../real_ethereum/activeAuctionRegistry", () => ({ publishActiveAuctions: jest.fn() }));

const FACTORY_A = "0x00000000000000000000000000000000000000a1";
const FACTORY_B = "0x00000000000000000000000000000000000000b2";
const LOADING = "Finding the latest auctions";
const flush = async () => { await act(async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); }); };
const storage = (key) => window.dispatchEvent(new StorageEvent("storage", { key, newValue: "x" }));
const renderPage = () => render(
  <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><AuctionsListPage /></MemoryRouter>,
);

beforeEach(() => {
  window.localStorage.clear();
  // Stored as {address, envAddressAtSet} so the override stays valid whatever REACT_APP_* the local .env defines.
  setMarketFactoryAddress("primary", FACTORY_A);
  // An empty market: zero auctions.
  readOnlyCall.mockResolvedValue("0");
  readOnlyBatchCall.mockResolvedValue([]);
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test("unrelated storage keys (rpc-health, caches, registry) never reset to the loading state", async () => {
  const view = renderPage();
  await flush();
  expect(screen.queryByText(LOADING)).toBeNull();
  const shell = view.container.querySelector(".MuiTableContainer-root");
  expect(shell).toBeTruthy();
  const calls = readOnlyCall.mock.calls.length;

  for (const key of ["data-market:rpc-health:v1", "data-market:auctions:v5:x", "data-market:active-auctions"]) {
    act(() => storage(key));
    expect(screen.queryByText(LOADING)).toBeNull();
    expect(view.container.querySelector(".MuiTableContainer-root")).toBe(shell); // same node: not remounted
  }
  await flush();
  expect(readOnlyCall.mock.calls.length).toBe(calls);
});

test("two tabs writing rpc-health do not cause repeated reloads", async () => {
  const view = renderPage();
  await flush();
  const shell = view.container.querySelector(".MuiTableContainer-root");
  const calls = readOnlyCall.mock.calls.length;
  for (let i = 0; i < 20; i += 1) {
    act(() => { storage("data-market:rpc-health:v1"); storage("data-market:rpc-health:v1"); });
    await flush();
  }
  expect(screen.queryByText(LOADING)).toBeNull();
  expect(view.container.querySelector(".MuiTableContainer-root")).toBe(shell);
  expect(readOnlyCall.mock.calls.length).toBe(calls);
});

test("a real factory change from another tab still reloads the list", async () => {
  readOnlyCall.mockImplementation(() => new Promise(() => {})); // keep the reload visible
  const view = renderPage();
  await flush();
  readOnlyCall.mockResolvedValue("0");
  // Another tab wrote a new override (same env address as the one stored for A).
  const key = "data-market:factory-address:sapphire-v1";
  const { envAddressAtSet } = JSON.parse(window.localStorage.getItem(key));
  window.localStorage.setItem(key, JSON.stringify({ address: FACTORY_B, envAddressAtSet }));
  act(() => storage("data-market:factory-address:sapphire-v1"));
  expect(screen.queryByText(LOADING)).toBeTruthy();
  await flush();
  expect(screen.queryByText(LOADING)).toBeNull();
  view.unmount();
});

test("a label-only market event does not reload", async () => {
  const view = renderPage();
  await flush();
  window.localStorage.setItem("data-market:market-label", "Renamed");
  act(() => storage("data-market:market-label"));
  expect(screen.queryByText(LOADING)).toBeNull();
  view.unmount();
});

test("the table header lists Minimum Bid between Auction Status and Highest Bid", async () => {
  renderPage();
  await flush();
  const headers = screen.getAllByRole("columnheader").map((cell) => cell.textContent);
  expect(headers).toEqual([
    "Description", "End Date", "Auction Status", "Minimum Bid", "Highest Bid",
    "Number Of Bidders", "Payment Status", "",
  ]);
});

test("a row shows the minimum bid with locale grouping and a row tooltip", async () => {
  const { AuctionTableRow } = jest.requireActual("./AuctionsListPage");
  const auction = {
    address: "0xabc", dataDescription: "shoe size", endTime: Date.now() + 600000, minimumContribution: "1234567",
    highestBid: "5000", approversCount: 2, highestBidder: "0x1", manager: "0x2", addresses: [], closed: false,
  };
  render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <table><tbody><AuctionTableRow auction={auction} currentUserAddress="0x3" boundaryClock={Date.now()} onOpen={() => {}} /></tbody></table>
    </MemoryRouter>,
  );
  const cells = screen.getAllByRole("cell").map((cell) => cell.textContent);
  expect(cells[3]).toBe((1234567).toLocaleString());
  expect(cells[4]).toBe("5000");
  await act(async () => { fireEvent.mouseOver(screen.getByRole("button", { name: "View Auction" })); });
  expect(await screen.findByText(/Review the data description and minimum/)).toBeTruthy();
});

test("budget 0 is a real budget, not unknown or unlimited", () => {
  const { normalizeRemainingBudget } = jest.requireActual("./AuctionsListPage");
  expect(normalizeRemainingBudget(0)).toBe(0);
  expect(normalizeRemainingBudget("0")).toBe("0");
  expect(normalizeRemainingBudget("1500")).toBe("1500");
  expect(normalizeRemainingBudget(null)).toBe(Infinity);
  expect(normalizeRemainingBudget(undefined)).toBe(Infinity);
});

describe("market parity rows and empty state", () => {
  const ME = "0x00000000000000000000000000000000000000bb";
  const SELLER = "0x00000000000000000000000000000000000000aa";
  const OTHER = "0x00000000000000000000000000000000000000cc";
  const baseAuction = {
    address: "0xabc", dataDescription: "shoe size", minimumContribution: "10", highestBid: "60", approversCount: 2,
    highestBidder: OTHER, manager: SELLER, addresses: [ME, OTHER], closed: false,
  };
  const renderRow = (overrides) => {
    const { AuctionTableRow } = jest.requireActual("./AuctionsListPage");
    return render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <table><tbody>
          <AuctionTableRow auction={{ ...baseAuction, ...overrides }} currentUserAddress={ME} boundaryClock={Date.now()} onOpen={() => {}} />
        </tbody></table>
      </MemoryRouter>,
    );
  };
  const open = () => ({ endTime: Date.now() + 600000 });
  const ended = (closed = true) => ({ endTime: Date.now() - 60000, closed });

  test("the seller is shown shortened under the description, full value in the title", () => {
    renderRow(open());
    const line = screen.getByText("0x0000...00aa");
    expect(line.tagName).toBe("SMALL");
    expect(line.getAttribute("title")).toBe(SELLER);
  });

  test("leading: 'You are leading' with the green row colour", () => {
    renderRow({ ...open(), highestBidder: ME });
    expect(screen.getByText("You are leading")).toBeTruthy();
    expect(getComputedStyle(screen.getAllByRole("cell")[0]).color).toBe("rgba(17, 168, 17, 1)");
  });

  test("won: 'You won' once the auction is closed, nothing while it only ended", () => {
    const first = renderRow({ ...ended(true), highestBidder: ME });
    expect(screen.getByText("You won")).toBeTruthy();
    first.unmount();
    renderRow({ ...ended(false), highestBidder: ME });
    expect(screen.queryByText("You won")).toBeNull();
  });

  test("outbid: no marker, the existing red colour stays", () => {
    renderRow(open());
    expect(screen.queryByText("You are leading")).toBeNull();
    expect(screen.queryByText("You won")).toBeNull();
    expect(getComputedStyle(screen.getAllByRole("cell")[0]).color).toBe("rgba(218, 12, 12, 1)");
  });

  test("each row has a status chip: OPEN while bidding is possible, ENDED until finalized, CLOSED after", () => {
    const first = renderRow(open());
    expect(screen.getByTestId("auction-status-chip").textContent).toBe("OPEN");
    first.unmount();
    const second = renderRow(ended(false));
    expect(screen.getByTestId("auction-status-chip").textContent).toBe("ENDED");
    second.unmount();
    renderRow(ended(true));
    expect(screen.getByTestId("auction-status-chip").textContent).toBe("CLOSED");
  });

  test("a cancelled auction shows CANCELLED even before its end time", () => {
    const { AuctionTableRow } = jest.requireActual("./AuctionsListPage");
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <table><tbody><AuctionTableRow auction={{ ...baseAuction, ...open() }} currentUserAddress={ME} boundaryClock={Date.now()} onOpen={() => {}} cancelled /></tbody></table>
      </MemoryRouter>,
    );
    expect(screen.getByTestId("auction-status-chip").textContent).toBe("CANCELLED");
  });

  test("the card shows the title and an info icon whose tooltip has the description", async () => {
    renderRow({ ...open(), dataDescription: "Shoe size\nEU men's, worn twice" });
    expect(screen.getByText("Shoe size").tagName).toBe("STRONG");
    expect(screen.queryByText("EU men's, worn twice")).toBeNull();
    fireEvent.mouseOver(screen.getByRole("button", { name: "About this item" }));
    expect((await screen.findByRole("tooltip")).textContent).toBe("EU men's, worn twice");
  });

  test("an existing one-line auction is all title and has no info icon", () => {
    renderRow({ ...open(), dataDescription: "shoe size" });
    expect(screen.getByText("shoe size").tagName).toBe("STRONG");
    expect(screen.queryByRole("button", { name: "About this item" })).toBeNull();
  });

  test("clicking the info icon or its tooltip does not open the auction", async () => {
    const { AuctionTableRow } = jest.requireActual("./AuctionsListPage");
    const onOpen = jest.fn();
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <table><tbody>
          <AuctionTableRow auction={{ ...baseAuction, ...open(), dataDescription: "Shoe size\nworn twice" }} currentUserAddress={ME} boundaryClock={Date.now()} onOpen={onOpen} />
        </tbody></table>
      </MemoryRouter>,
    );
    const icon = screen.getByRole("button", { name: "About this item" });
    fireEvent.mouseOver(icon);
    fireEvent.click(icon);
    fireEvent.click(await screen.findByText("worn twice"));
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Shoe size"));
    expect(onOpen).toHaveBeenCalledWith("0xabc");
  });

  const statusCell = () => screen.getByTestId("auction-status-chip").closest("td");

  test("an open auction shows the chip and the countdown", () => {
    renderRow(open());
    expect(statusCell().textContent).toMatch(/^OPEN00:(10|09):\d\d$/);
  });

  test.each([
    ["ENDED", () => ended(false), false],
    ["CLOSED", () => ended(true), false],
    ["CANCELLED", open, true],
    ["CANCELLED", () => ended(true), true],
  ])("a %s auction shows only the chip", (label, overrides, cancelled) => {
    const { AuctionTableRow } = jest.requireActual("./AuctionsListPage");
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <table><tbody>
          <AuctionTableRow auction={{ ...baseAuction, ...overrides() }} currentUserAddress={ME} boundaryClock={Date.now()} onOpen={() => {}} cancelled={cancelled} />
        </tbody></table>
      </MemoryRouter>,
    );
    expect(statusCell().textContent).toBe(label);
  });

  test("a finalized auction has no countdown even if its end time is still ahead", () => {
    renderRow({ ...open(), closed: true });
    expect(statusCell().textContent).toBe("OPEN");
  });

  test("zero auctions: 'No auctions found.' after loading, replaced by the search message when filtering", async () => {
    renderPage();
    expect(screen.queryByText("No auctions found.")).toBeNull(); // still loading
    await flush();
    expect(screen.getByText("No auctions found.")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "zzz" } });
    await flush();
    expect(screen.queryByText("No auctions found.")).toBeNull();
    expect(screen.getByText("No auctions match your search.")).toBeTruthy();
  });

  test.each([
    ["local", "Search auctions by description, seller identifier, or exact bid", "Welcome to the Data Marketplace Platform"],
    ["metamask", "Search auctions by description, address, or exact bid", "Welcome to the Blockchain Data Market Platform"],
  ])("%s mode wording", async (mode, placeholder, hero) => {
    process.env.REACT_APP_WALLET_MODE = mode;
    try {
      renderPage();
      await flush();
      expect(screen.getByPlaceholderText(placeholder)).toBeTruthy();
      expect(screen.getByRole("heading", { name: hero })).toBeTruthy();
      expect(screen.getAllByRole("columnheader").map((cell) => cell.textContent)).toContain("Payment Status");
    } finally { delete process.env.REACT_APP_WALLET_MODE; }
  });
});

describe("admin icons on a row", () => {
  const auction = {
    address: "0xabc", dataDescription: "shoe size", endTime: Date.now() + 600000, minimumContribution: "10",
    highestBid: "0", approversCount: 0, highestBidder: "0x0", manager: "0x2", addresses: [], closed: false,
  };
  const renderRow = (props) => {
    const { AuctionTableRow } = jest.requireActual("./AuctionsListPage");
    const onOpen = jest.fn();
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <table><tbody><AuctionTableRow auction={auction} currentUserAddress="0x3" boundaryClock={Date.now()} onOpen={onOpen} {...props} /></tbody></table>
      </MemoryRouter>,
    );
    return onOpen;
  };

  test("participants never see the admin icons or a status label", () => {
    renderRow({ adminTools: null });
    expect(screen.queryByRole("button", { name: /Manage record/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Cancel auction/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close auction early" })).toBeNull();
    expect(screen.queryByTestId("auction-status")).toBeNull();
  });

  test("admins get a status chip and the record, cancel and close icons; icons do not open the row", () => {
    const adminTools = { canWrite: true, openRecord: jest.fn(), openCancel: jest.fn(), closeEarly: jest.fn() };
    const onOpen = renderRow({ adminTools });
    expect(screen.getByTestId("auction-status")).toHaveTextContent("active");
    fireEvent.click(screen.getByRole("button", { name: "Manage record: shoe size" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel auction: shoe size" }));
    fireEvent.click(screen.getByRole("button", { name: "Close auction early" }));
    expect(adminTools.openRecord).toHaveBeenCalledWith("0xabc");
    expect(adminTools.openCancel).toHaveBeenCalledWith({ address: "0xabc", description: "shoe size" });
    expect(adminTools.closeEarly).toHaveBeenCalledWith("0xabc");
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "View Auction" }));
    expect(onOpen).toHaveBeenCalledWith("0xabc");
  });

  test("an ended auction cannot be closed early and a cancelled one cannot be cancelled again", () => {
    const adminTools = { canWrite: true, openRecord: jest.fn(), openCancel: jest.fn(), closeEarly: jest.fn() };
    renderRow({ adminTools, auction: { ...auction, endTime: Date.now() - 1000 }, cancelled: true });
    expect(screen.getByTestId("auction-status")).toHaveTextContent("cancelled");
    expect(screen.getByRole("button", { name: "Close auction early" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel auction: shoe size" })).toBeDisabled();
  });
});

test("the list starts with the how-it-works box and it stays dismissed", async () => {
  const first = renderPage();
  await flush();
  expect(screen.getByTestId("how-it-works")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss how it works" }));
  expect(screen.queryByTestId("how-it-works")).toBeNull();
  first.unmount();
  renderPage();
  await flush();
  expect(screen.queryByTestId("how-it-works")).toBeNull();
});

test("the default sort is Open first", async () => {
  renderPage();
  await flush();
  expect(screen.getByRole("combobox").value).toBe("open");
});

describe("the countdown disappears live", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    __resetChainClockForTests();
  });
  afterEach(() => {
    __resetChainClockForTests();
    jest.useRealTimers();
  });

  // A full cached page (20 rows) ending together; the chain reads stay pending so nothing replaces it.
  const renderCachedAuctions = async (msLeft) => {
    readOnlyCall.mockImplementation(() => new Promise(() => {}));
    const endTime = Date.now() + msLeft;
    const data = Array.from({ length: 20 }, (_, i) => ({
      address: `0xabc${i}`, dataDescription: "shoe size", endTime, minimumContribution: "10",
      highestBid: "0", approversCount: 0, highestBidder: "0x0", manager: "0x2", closed: false,
    }));
    window.localStorage.setItem(
      `data-market:auctions:v5:${FACTORY_A}`,
      JSON.stringify({ data, total: 20, visibleCount: 20, updatedAt: Date.now() }),
    );
    renderPage();
    await flush();
  };
  const statusCell = () => screen.getAllByTestId("auction-status-chip")[0].closest("td").textContent;

  test("when the timer hits zero, without a refresh", async () => {
    await renderCachedAuctions(5000);
    expect(statusCell()).toMatch(/^OPEN00:00:\d\d$/);
    act(() => jest.advanceTimersByTime(6000));
    expect(statusCell()).toBe("ENDED");
  });

  test("when a chain clock sync jumps past the end time", async () => {
    await renderCachedAuctions(600000);
    expect(statusCell()).toMatch(/^OPEN/);
    readOnlyExecute.mockResolvedValue({ timestamp: Math.floor(Date.now() / 1000) + 3600 });
    fireEvent.focus(window);
    await flush();
    act(() => jest.advanceTimersByTime(1000));
    expect(statusCell()).toBe("ENDED");
  });
});
