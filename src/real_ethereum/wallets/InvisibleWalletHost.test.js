import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import WalletModePanel, { UNREADABLE_MESSAGE, UNSUPPORTED_MESSAGE } from "./WalletModePanel";
import { __resetAutoClaimForTests } from "./autoClaim.mjs";
import { WALLET_OVERRIDE_KEY, WALLET_SCOPE_OVERRIDE_KEY } from "./walletMode.mjs";
import { getModeProvider, setModeProvider } from "./modeProvider";
import { scopeIdFor } from "./silentVault.mjs";
import { getAddress } from "ethers";

const mockAdmin = { value: false };
jest.mock("./useIsAdminWallet", () => ({ useIsAdminWallet: () => ({ account: "0xadmin", isAdmin: mockAdmin.value }) }));

const mockWallets = [];
const mockBehavior = { open: "created" };
const mockAddress = `0x${"a".repeat(40)}`;
const ADDRESS = mockAddress;
jest.mock("./localWallet.mjs", () => ({
  createIndexedDbStorage: () => ({}),
  createLocalProvider: () => ({ request: jest.fn(async ({ method }) => (method === "eth_getBalance" ? "0x0" : [])) }),
  createLocalWallet: (options) => {
    const subscribers = new Set();
    const state = { address: "" };
    const emit = () => subscribers.forEach((listener) => listener());
    const wallet = {
      options,
      get address() { return state.address; },
      isUnlocked: () => Boolean(state.address),
      subscribe: (listener) => { subscribers.add(listener); return () => subscribers.delete(listener); },
      openSilent: jest.fn(async () => {
        if (mockBehavior.open === "throw") throw new Error("IndexedDB is not available");
        if (mockBehavior.open === "unreadable") throw Object.assign(new Error("The stored wallet could not be decrypted (OperationError)."), { code: "wallet-unreadable" });
        if (mockBehavior.open !== "needs-migration") { state.address = mockAddress; emit(); }
        return mockBehavior.open;
      }),
      unlock: jest.fn(async () => { state.address = mockAddress; emit(); }),
      migrateToSilent: jest.fn(async () => {}),
      exportBackup: jest.fn(async () => "{}"),
      restoreBackupSilent: jest.fn(async () => mockAddress),
      signMessage: jest.fn(async () => `0x${"5".repeat(130)}`),
    };
    mockWallets.push(wallet);
    return wallet;
  },
}));

const PID = "5f1a2b3c4d5e6f7a8b9c0d1e";
const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
let claimCalls;
const useFaucet = ({ claim = reply(200, { status: "paid" }) } = {}) => {
  claimCalls = [];
  global.fetch = jest.fn(async (url, init) => {
    if (url.endsWith("/status")) return reply(200, { open: true, updatedAt: null, pidMode: "prolific" });
    if (init?.method === "GET") return reply(404, { error: "not_found" }); // /sweep/config, /prize: not deployed here
    claimCalls.push(JSON.parse(init.body));
    return claim;
  });
};

beforeEach(() => {
  process.env.REACT_APP_WALLET_MODE = "local";
  process.env.REACT_APP_FAUCET_URL = "https://faucet.example";
  mockAdmin.value = false;
  mockBehavior.open = "created";
  mockWallets.length = 0;
  __resetAutoClaimForTests();
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.pushState({}, "", `/?pid=${PID}`);
  useFaucet();
  window.URL.createObjectURL = () => "blob:test";
  window.URL.revokeObjectURL = () => {};
});
afterEach(() => {
  delete process.env.REACT_APP_WALLET_MODE;
  delete process.env.REACT_APP_FAUCET_URL;
  window.sessionStorage.clear();
  window.localStorage.clear();
  setModeProvider(null);
  jest.restoreAllMocks();
});

describe("participant", () => {
  test("never sees a wallet panel, address, balance, backup, faucet button or wallet/TEST/gas wording", async () => {
    window.localStorage.setItem("data-market:ownership-proof-offered", ADDRESS); // proof offer already handled
    const view = render(<WalletModePanel />);
    await waitFor(() => expect(claimCalls).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId("preparing-session")).toBeNull());
    // The only thing drawn is the collapsed "Prize proof" corner button (ownership proof file).
    expect(view.container.textContent).toBe("Prize proof");
    expect(screen.queryByTestId("local-wallet-panel")).toBeNull();
    expect(screen.queryByTestId("admin-wallet-panel")).toBeNull();
    for (const text of [/wallet/i, /TEST/, /gas/i, /staff/i, /backup/i, /request test funds/i, ADDRESS]) {
      expect(document.body.textContent).not.toMatch(text);
    }
    expect(screen.queryByPlaceholderText(/passphrase/i)).toBeNull();
  });

  test("first visit and reload: the wallet opens silently, no passphrase field, no unlock state", async () => {
    const first = render(<WalletModePanel />);
    await waitFor(() => expect(mockWallets[0].openSilent).toHaveBeenCalled());
    expect(screen.queryByLabelText("Passphrase")).toBeNull();
    first.unmount();
    mockBehavior.open = "opened";
    render(<WalletModePanel />);
    await waitFor(() => expect(mockWallets[1].openSilent).toHaveBeenCalled());
    expect(screen.queryByLabelText("Passphrase")).toBeNull();
    expect(screen.queryByTestId("wallet-migration")).toBeNull();
    // The provider reports the session as unlocked once the silent open finished (RequireWallet never redirects).
    await waitFor(() => expect(getModeProvider()).not.toBeNull());
    expect(await getModeProvider().isUnlocked()).toBe(true);
  });

  test("the wallet is scoped to the pid (no raw pid in the scope)", async () => {
    render(<WalletModePanel />);
    await waitFor(() => expect(mockWallets).toHaveLength(1));
    expect(mockWallets[0].options.scope).toMatch(/^pid-[0-9a-f]{32}$/);
    expect(mockWallets[0].options.scope).not.toContain(PID);
  });

  test("shows 'Preparing your session...' until funded, claims once with the pid and address, then hides it", async () => {
    let release;
    global.fetch = jest.fn(async (url, init) => {
      if (url.endsWith("/status")) return reply(200, { open: true, updatedAt: null, pidMode: "prolific" });
      if (init?.method === "GET") return reply(404, { error: "not_found" });
      claimCalls.push(JSON.parse(init.body));
      await new Promise((resolve) => { release = resolve; });
      return reply(200, { status: "paid" });
    });
    render(<WalletModePanel />);
    expect((await screen.findByTestId("preparing-session")).textContent).toBe("Preparing your session...");
    await waitFor(() => expect(claimCalls).toHaveLength(1));
    expect(claimCalls[0]).toEqual({ pid: PID, address: ADDRESS });
    await act(async () => { release(); });
    await waitFor(() => expect(screen.queryByTestId("preparing-session")).toBeNull());
  });

  test("a failed claim ends the banner silently; a re-render does not claim again", async () => {
    useFaucet({ claim: reply(403, { error: "budget_exhausted" }) });
    const view = render(<WalletModePanel />);
    await waitFor(() => expect(claimCalls).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId("preparing-session")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    view.rerender(<WalletModePanel />);
    view.unmount();
    render(<WalletModePanel />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(claimCalls).toHaveLength(1);
  });

  test("without a pid nothing is claimed", async () => {
    window.history.pushState({}, "", "/");
    render(<WalletModePanel />);
    await waitFor(() => expect(mockWallets[0].openSilent).toHaveBeenCalled());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(claimCalls).toHaveLength(0);
  });

  test("an old passphrase keystore shows the existing unlock step once, then re-saves silently", async () => {
    mockBehavior.open = "needs-migration";
    render(<WalletModePanel />);
    const card = await screen.findByTestId("wallet-migration");
    expect(card.textContent).not.toMatch(ADDRESS);
    fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "an old passphrase" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    await waitFor(() => expect(mockWallets[0].migrateToSilent).toHaveBeenCalled());
    expect(mockWallets[0].unlock).toHaveBeenCalledWith("an old passphrase");
    await waitFor(() => expect(screen.queryByTestId("wallet-migration")).toBeNull());
  });
});

describe("unsupported browser (no IndexedDB / WebCrypto)", () => {
  test("shows the neutral full-page message, logs the reason, never falls back to a throw-away wallet or claims funds", async () => {
    mockBehavior.open = "throw";
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    render(<WalletModePanel />);
    const page = await screen.findByTestId("unsupported-browser");
    expect(page.textContent).toBe("This browser is not supported for the study. Please open the link in Chrome, Edge or Firefox.");
    expect(page.textContent).toBe(UNSUPPORTED_MESSAGE);
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("[wallet]"), "IndexedDB is not available");
    expect(mockWallets[0].isUnlocked()).toBe(false); // no in-memory wallet that would be lost on reload
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(claimCalls).toHaveLength(0);
    expect(screen.queryByTestId("preparing-session")).toBeNull();
  });
});

describe("stored wallet that cannot be decrypted", () => {
  test("shows a different neutral message than 'unsupported browser', logs the reason, and claims nothing", async () => {
    mockBehavior.open = "unreadable";
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    render(<WalletModePanel />);
    const page = await screen.findByTestId("wallet-unreadable");
    expect(page.textContent).toBe(UNREADABLE_MESSAGE);
    expect(page.textContent).not.toBe(UNSUPPORTED_MESSAGE);
    expect(screen.queryByTestId("unsupported-browser")).toBeNull();
    expect(page.textContent).not.toMatch(/wallet|key|TEST|gas|experimenter|contact|staff/i);
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("cannot be decrypted"), expect.stringContaining("could not be decrypted"));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(claimCalls).toHaveLength(0);
  });
});

describe("participant identity across tabs", () => {
  test("a new tab or bookmark without ?pid= reuses the last valid pid, hence the same wallet scope", async () => {
    const first = render(<WalletModePanel />);
    await waitFor(() => expect(mockWallets).toHaveLength(1));
    const scope = mockWallets[0].options.scope;
    first.unmount();
    window.sessionStorage.clear(); // new tab: no session value
    window.history.pushState({}, "", "/");
    render(<WalletModePanel />);
    await waitFor(() => expect(mockWallets).toHaveLength(2));
    expect(mockWallets[1].options.scope).toBe(scope);
    expect(window.localStorage.getItem("data-market:last-participant-code")).toBe(PID);
  });

  test("open mode: the scope comes from the open id, not a stale strict id remembered earlier", async () => {
    window.localStorage.setItem("data-market:last-participant-code", PID); // stale strict id from an earlier visit
    window.history.pushState({}, "", "/?pid=Participant_42%21");
    render(<WalletModePanel />);
    await waitFor(() => expect(mockWallets).toHaveLength(1));
    expect(mockWallets[0].options.scope).toBe(scopeIdFor("Participant_42!"));
    expect(mockWallets[0].options.scope).not.toBe(scopeIdFor(PID));
  });

  test("an invalid ?pid does not reuse the previous participant's wallet", async () => {
    const first = render(<WalletModePanel />);
    await waitFor(() => expect(mockWallets).toHaveLength(1));
    first.unmount();
    window.history.pushState({}, "", "/?pid=bad%20id");
    render(<WalletModePanel />);
    await waitFor(() => expect(mockWallets).toHaveLength(2));
    expect(mockWallets[1].options.scope).toBe("default");
  });

  test("with no pid anywhere the default wallet is used", async () => {
    window.history.pushState({}, "", "/");
    render(<WalletModePanel />);
    await waitFor(() => expect(mockWallets).toHaveLength(1));
    expect(mockWallets[0].options.scope).toBe("default");
  });

  test("asks the browser for persistent storage once, and a refusal is ignored", async () => {
    const persist = jest.fn(async () => { throw new Error("denied"); });
    Object.defineProperty(window.navigator, "storage", { configurable: true, value: { persist } });
    try {
      const { __resetPersistForTests } = require("./participantId.mjs");
      __resetPersistForTests();
      const view = render(<WalletModePanel />);
      await waitFor(() => expect(mockWallets[0].openSilent).toHaveBeenCalled());
      view.rerender(<WalletModePanel />);
      expect(persist).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      delete window.navigator.storage;
    }
  });
});

describe("admin", () => {
  beforeEach(() => { mockAdmin.value = true; });

  test("sees the wallet panel with full address, TEST balance, encrypted backup and Request test funds", async () => {
    render(<WalletModePanel />);
    expect(await screen.findByTestId("admin-wallet-panel")).toBeTruthy();
    expect(screen.getByTestId("admin-wallet-address").textContent).toBe(ADDRESS);
    await waitFor(() => expect(screen.getByTestId("admin-wallet-balance").textContent).toMatch(/TEST balance: 0\.0000/));
    expect(screen.getByRole("button", { name: "Download encrypted backup" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Request test funds" })).toBeTruthy();
  });

  test("the backup needs a passphrase and downloads the passphrase-encrypted file", async () => {
    jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<WalletModePanel />);
    await screen.findByTestId("admin-wallet-panel");
    fireEvent.change(screen.getByPlaceholderText("Passphrase (12+ chars)"), { target: { value: "a long passphrase" } });
    fireEvent.click(screen.getByRole("button", { name: "Download encrypted backup" }));
    await waitFor(() => expect(mockWallets[0].exportBackup).toHaveBeenCalledWith("a long passphrase"));
  });
});

describe("session overrides", () => {
  test("a MetaMask override renders nothing: no wallet is created or opened, no faucet claim", async () => {
    window.sessionStorage.setItem(WALLET_OVERRIDE_KEY, "metamask");
    const view = render(<WalletModePanel />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(view.container.textContent).toBe("");
    expect(mockWallets).toHaveLength(0);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(getModeProvider()).toBeNull();
  });

  test("an imported admin key uses the separate 'admin' slot and never auto-claims", async () => {
    window.sessionStorage.setItem(WALLET_SCOPE_OVERRIDE_KEY, "admin");
    render(<WalletModePanel />);
    await waitFor(() => expect(mockWallets[0].openSilent).toHaveBeenCalled());
    expect(mockWallets[0].options.scope).toBe("admin");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(claimCalls).toHaveLength(0);
  });

  test("any other override value is ignored: participants still get the local wallet", async () => {
    window.sessionStorage.setItem(WALLET_OVERRIDE_KEY, "local");
    render(<WalletModePanel />);
    await waitFor(() => expect(mockWallets[0].openSilent).toHaveBeenCalled());
  });
});

describe("shared link and ownership proof", () => {
  test("no ?pid=: a random id is generated, scopes the wallet, is claimed with, and leaves the address bar", async () => {
    // jsdom here has no window.crypto; the browser's getRandomValues is stood in by Node's WebCrypto
    const hadCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    Object.defineProperty(globalThis, "crypto", { value: require("crypto").webcrypto, configurable: true });
    window.history.pushState({}, "", "/auctions");
    render(<WalletModePanel />);
    await waitFor(() => expect(claimCalls).toHaveLength(1));
    const generated = window.localStorage.getItem("data-market:generated-participant-code");
    expect(generated).toMatch(/^[A-Za-z0-9]{20}$/);
    expect(claimCalls[0]).toEqual({ pid: generated, address: ADDRESS });
    expect(mockWallets[0].options.scope).toBe(scopeIdFor(generated));
    expect(window.location.search).toBe("");
    if (hadCrypto) Object.defineProperty(globalThis, "crypto", hadCrypto); else delete globalThis.crypto;
  });

  test("admin pages never get a generated id", async () => {
    window.history.pushState({}, "", "/manage-budget");
    render(<WalletModePanel />);
    await waitFor(() => expect(mockWallets[0].openSilent).toHaveBeenCalled());
    expect(mockWallets[0].options.scope).toBe("default");
    expect(window.localStorage.getItem("data-market:generated-participant-code")).toBeNull();
  });

  test("right after the first claim the proof file is offered; saving signs the fixed message and downloads JSON", async () => {
    const clicks = [];
    jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function click() { clicks.push(this.download); });
    const first = render(<WalletModePanel />);
    await screen.findByTestId("proof-offer");
    expect(document.body.textContent).not.toContain(ADDRESS);
    fireEvent.click(screen.getByRole("button", { name: "Save proof file" }));
    await screen.findByTestId("ownership-proof");
    const checksummed = getAddress(ADDRESS);
    expect(mockWallets[0].signMessage).toHaveBeenCalledWith(`Renana Lab auction experiment - I own wallet ${checksummed} - default`);
    expect(clicks).toEqual([`wallet-proof-${"a".repeat(8)}.json`]);
    expect(JSON.parse(screen.getByTestId("ownership-proof").textContent)).toEqual({
      address: checksummed, message: expect.stringContaining("I own wallet"), signature: `0x${"5".repeat(130)}`,
    });
    first.unmount();
    // offered once: a later claim on this browser shows only the collapsed button
    __resetAutoClaimForTests();
    window.history.pushState({}, "", `/?pid=${PID}`);
    const second = render(<WalletModePanel />);
    await waitFor(() => expect(claimCalls).toHaveLength(2));
    await waitFor(() => expect(screen.queryByTestId("preparing-session")).toBeNull());
    expect(second.container.textContent).toBe("Prize proof");
  });

  test("already_paid (same pid, new browser = new empty wallet) never offers the proof", async () => {
    useFaucet({ claim: reply(200, { status: "already_paid" }) });
    const view = render(<WalletModePanel />);
    await waitFor(() => expect(claimCalls).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId("preparing-session")).toBeNull());
    expect(screen.queryByTestId("proof-offer")).toBeNull();
    expect(view.container.textContent).toBe("Prize proof");
  });

  test("the panel offers only the proof: no personal link, no claim that a link reopens the wallet", async () => {
    window.localStorage.setItem("data-market:ownership-proof-offered", ADDRESS);
    render(<WalletModePanel />);
    fireEvent.click(await screen.findByTestId("identity-open"));
    expect(screen.getByRole("button", { name: "Prove this wallet is mine" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /personal link/i })).toBeNull();
    expect(document.body.textContent).not.toMatch(/personal link|opens your wallet/i);
    expect(document.body.textContent).not.toContain(PID);
  });
});

test("MetaMask mode renders nothing and creates no wallet", async () => {
  process.env.REACT_APP_WALLET_MODE = "metamask";
  const view = render(<WalletModePanel />);
  expect(view.container.textContent).toBe("");
  expect(mockWallets).toHaveLength(0);
  expect(global.fetch).not.toHaveBeenCalled();
});
