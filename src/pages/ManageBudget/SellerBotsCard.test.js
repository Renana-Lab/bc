import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SellerBotsCardBody, isLowBalance, keepStopsMadeElsewhere, presenceLabel, utf8Length } from "./SellerBotsCard";
import { clearSessionPassword } from "./faucetSessionPassword";
import { SELLER_BOTS_KEY } from "../../botnet/sellerBotList";

const mockAccess = { account: "" };
jest.mock("../../real_ethereum/walletAccess", () => ({
  getWalletAccess: () => ({ status: mockAccess.account ? "connected" : "unavailable", account: mockAccess.account }),
  subscribeWalletAccess: () => () => {},
}));

const BOT = `0x${"a".repeat(40)}`;
const serverState = (over = {}) => ({
  version: 3,
  config: {
    enabled: false, presenceMode: "sweep", minActiveParticipants: 1, activeWindowMinutes: 5, idleGraceMinutes: 5, allowBuyerBotsOnSellerAuctions: false, nextSlot: 2,
    bots: [{
      id: "bot-1", running: true, maxConcurrentOpen: 1, spacingSeconds: 60, minNativeBalance: 0.5, address: BOT, balanceWei: (3n * 10n ** 18n).toString(), openAuctions: 1, lastError: null,
      items: [{ slot: 1, description: "a public description", payloadBytes: 40, minimumBid: 5, durationMinutes: 2, quantity: 4, seqBase: 0, created: 2 }],
    }],
    ...(over.config || {}),
  },
  presence: { state: "active", count: 3, mode: "sweep" }, lastRunAt: "2026-01-01T10:00:00.000Z", botAddresses: [BOT], fundingEnabled: false,
  ...over,
});
const makeDeps = (state = serverState()) => ({
  fetchSellerBots: jest.fn(async () => state),
  saveSellerBots: jest.fn(async () => ({ version: state.version + 1 })),
  stopAllSellerBots: jest.fn(async () => ({ enabled: false })),
});
const render_ = (deps, props = {}) => render(<SellerBotsCardBody faucetUrl="https://faucet.example" deps={deps} refreshMs={10_000_000} {...props} />);
const loadWithPassword = async () => {
  fireEvent.change(screen.getByLabelText("Seller bots admin password"), { target: { value: "pw" } });
  fireEvent.click(screen.getByRole("button", { name: "Load seller bots" }));
  await screen.findByTestId("presence-chip");
  await waitFor(() => expect(screen.getByRole("button", { name: "Reload" }).disabled).toBe(false)); // the request has finished
};

beforeEach(() => { mockAccess.account = ""; window.localStorage.clear(); clearSessionPassword(); jest.spyOn(window, "confirm").mockReturnValue(true); });
afterEach(() => jest.restoreAllMocks());

describe("helpers", () => {
  test("byte counter counts UTF-8 bytes, not characters", () => {
    expect(utf8Length("abc")).toBe(3);
    expect(utf8Length("é")).toBe(2);
    expect(utf8Length("€")).toBe(3);
    expect(utf8Length("😀")).toBe(4);
  });
  test("presence chip labels and the low-balance rule", () => {
    expect(presenceLabel({ state: "active", count: 3 })).toBe("Active 3");
    expect(presenceLabel({ state: "idle", count: 0 })).toBe("Idle");
    expect(presenceLabel({ state: "unknown", count: null })).toBe("Unknown");
    expect(presenceLabel(null)).toBe("Unknown");
    expect(isLowBalance({ balanceWei: (4n * 10n ** 17n).toString(), minNativeBalance: 0.5 })).toBe(true);
    expect(isLowBalance({ balanceWei: (6n * 10n ** 17n).toString(), minNativeBalance: 0.5 })).toBe(false);
    expect(isLowBalance({ balanceWei: null, minNativeBalance: 0.5 })).toBe(false);
  });
});

describe("states", () => {
  test("loads with the password, shows presence, balance, progress and the open count", async () => {
    const deps = makeDeps();
    render_(deps);
    await loadWithPassword();
    expect(deps.fetchSellerBots).toHaveBeenCalledWith(expect.objectContaining({ faucetUrl: "https://faucet.example", password: "pw" }));
    expect(screen.getByTestId("presence-chip").textContent).toBe("Active 3");
    expect(screen.getByTestId("balance-bot-1").textContent).toMatch(/3\.0000 TEST/);
    expect(screen.queryByTestId("low-balance-bot-1")).toBeNull();
    expect(screen.getByTestId("progress-bot-1-0").textContent).toBe("2 / 4 created");
    expect(screen.getByText(/Open auctions: 1/)).toBeTruthy();
  });

  test("the card caches the seller-bot addresses for the buyer-bot runtime", async () => {
    render_(makeDeps());
    await loadWithPassword();
    expect(JSON.parse(window.localStorage.getItem(SELLER_BOTS_KEY))).toMatchObject({ addresses: [BOT], allow: false });
  });

  test("404 shows 'Seller bots are not deployed yet'", async () => {
    const deps = makeDeps();
    deps.fetchSellerBots.mockRejectedValue(Object.assign(new Error("Seller bots are not deployed yet."), { code: "not_deployed" }));
    render_(deps);
    fireEvent.change(screen.getByLabelText("Seller bots admin password"), { target: { value: "pw" } });
    fireEvent.click(screen.getByRole("button", { name: "Load seller bots" }));
    expect((await screen.findByTestId("seller-not-deployed")).textContent).toBe("Seller bots are not deployed yet.");
    expect(screen.queryByTestId("presence-chip")).toBeNull();
  });

  test("idle, unknown, low balance and a paused bot's last error", async () => {
    const state = serverState({ presence: { state: "unknown", count: null } });
    state.config.bots[0].balanceWei = (10n ** 17n).toString();
    state.config.bots[0].running = false;
    state.config.bots[0].lastError = "rpc";
    render_(makeDeps(state));
    await loadWithPassword();
    expect(screen.getByTestId("presence-chip").textContent).toBe("Unknown");
    expect(screen.getByTestId("low-balance-bot-1")).toBeTruthy();
    expect(screen.getByTestId("last-error-bot-1").textContent).toMatch(/Last error: rpc \(paused\)/);
  });

  test("shows how many auctions are stuck finalizing, and nothing when none are", async () => {
    const state = serverState();
    state.config.bots[0].finalizeStuck = 2;
    render_(makeDeps(state));
    await loadWithPassword();
    expect(screen.getByTestId("finalize-stuck-bot-1").textContent).toBe("Stuck finalizing: 2");
  });

  test("no stuck chip when nothing is stuck", async () => {
    render_(makeDeps(serverState()));
    await loadWithPassword();
    expect(screen.queryByTestId("finalize-stuck-bot-1")).toBeNull();
  });

  test("a wrong password shows the server message", async () => {
    const deps = makeDeps();
    deps.fetchSellerBots.mockRejectedValue(Object.assign(new Error("Wrong password."), { code: "unauthorized" }));
    render_(deps);
    fireEvent.change(screen.getByLabelText("Seller bots admin password"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Load seller bots" }));
    expect((await screen.findByTestId("seller-message")).textContent).toBe("Wrong password.");
  });
});

describe("editing", () => {
  test("byte counters, write-only payload ('leave empty to keep') and what is saved", async () => {
    const deps = makeDeps();
    render_(deps);
    await loadWithPassword();
    expect(screen.getByTestId("payload-bytes-bot-1-0").textContent).toMatch(/Stored: 40 bytes\. Leave empty to keep/);
    expect(screen.queryByDisplayValue(/secret/)).toBeNull();
    expect(screen.getByTestId("desc-bytes-bot-1-0").textContent).toMatch(/^20 \/ 1200 bytes/);
    fireEvent.change(screen.getByLabelText("Title bot-1 1"), { target: { value: "é".repeat(10) } });
    expect(screen.getByTestId("desc-bytes-bot-1-0").textContent).toMatch(/^20 \/ 1200 bytes/);
    fireEvent.change(screen.getByLabelText("Payload bot-1 1"), { target: { value: "€€€" } });
    expect(screen.getByTestId("payload-bytes-bot-1-0").textContent).toBe("9 / 2000 bytes");
    fireEvent.change(screen.getByLabelText("Payload bot-1 1"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Quantity"), { target: { value: "6" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(deps.saveSellerBots).toHaveBeenCalled());
    const call = deps.saveSellerBots.mock.calls[0][0];
    expect(call.version).toBe(3);
    expect(call.config.bots[0].items[0]).toEqual({ slot: 1, description: "é".repeat(10), payload: "", minimumBid: 5, durationMinutes: 2, quantity: 6 });
    expect(call.config.bots[0]).not.toHaveProperty("address");
    expect(call.config.bots[0]).not.toHaveProperty("balanceWei");
  });

  test("title and description are shown separately, stored as one field, and an over-limit text blocks saving", async () => {
    const deps = makeDeps();
    render_(deps);
    await loadWithPassword();
    fireEvent.change(screen.getByLabelText("Title bot-1 1"), { target: { value: "Shoe size" } });
    fireEvent.change(screen.getByLabelText("Description bot-1 1"), { target: { value: "EU men's\nsecond line " } });
    expect(screen.getByLabelText("Description bot-1 1").value).toBe("EU men's\nsecond line ");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(deps.saveSellerBots).toHaveBeenCalled());
    expect(deps.saveSellerBots.mock.calls[0][0].config.bots[0].items[0].description).toBe("Shoe size\nEU men's\nsecond line");
    fireEvent.change(screen.getByLabelText("Description bot-1 1"), { target: { value: "א".repeat(600) } });
    expect(screen.getByTestId("desc-bytes-bot-1-0").textContent).toMatch(/^1221 \/ 1200 bytes/);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  test("a bot's running switch, the global switch and a new item are saved", async () => {
    const deps = makeDeps();
    render_(deps);
    await loadWithPassword();
    fireEvent.click(screen.getByLabelText("Seller bots enabled"));
    fireEvent.click(screen.getByLabelText("bot-1 running"));
    fireEvent.click(screen.getByRole("button", { name: "Add item" }));
    fireEvent.change(screen.getByLabelText("Title bot-1 2"), { target: { value: "second" } });
    fireEvent.change(screen.getByLabelText("Payload bot-1 2"), { target: { value: "data" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(deps.saveSellerBots).toHaveBeenCalled());
    const { config } = deps.saveSellerBots.mock.calls[0][0];
    expect(config.enabled).toBe(true);
    expect(config.bots[0].running).toBe(false);
    expect(config.bots[0].items[1]).toMatchObject({ description: "second", payload: "data" });
    expect(config.bots[0].items[1]).not.toHaveProperty("slot");
  });

  test("Stop all asks for confirmation and calls the kill switch", async () => {
    const deps = makeDeps();
    render_(deps);
    await loadWithPassword();
    fireEvent.click(screen.getByRole("button", { name: "Stop all" }));
    await waitFor(() => expect(deps.stopAllSellerBots).toHaveBeenCalled());
    expect(window.confirm).toHaveBeenCalled();
    expect((await screen.findByTestId("seller-message")).textContent).toBe("Seller bots are stopped.");
  });

  test("409: the edit is kept, the live state is shown, and the admin can overwrite (no save loop)", async () => {
    const deps = makeDeps();
    const conflict = Object.assign(new Error("The configuration changed elsewhere. Reload and apply your edit again."), { code: "version_conflict" });
    deps.saveSellerBots.mockRejectedValueOnce(conflict);
    render_(deps);
    await loadWithPassword();
    deps.fetchSellerBots.mockResolvedValue(serverState({ version: 4 })); // e.g. the job paused a bot meanwhile
    fireEvent.change(screen.getByLabelText("Quantity"), { target: { value: "9" } });
    fireEvent.change(screen.getByLabelText("Title bot-1 1"), { target: { value: "New title" } });
    fireEvent.change(screen.getByLabelText("Description bot-1 1"), { target: { value: "New details" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByTestId("seller-message")).textContent).toMatch(/changed elsewhere/);
    expect(screen.getByTestId("seller-conflict")).toBeTruthy();
    expect(screen.getByLabelText("Quantity").value).toBe("9");
    await waitFor(() => expect(screen.getByRole("button", { name: /Keep my edits/ }).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /Keep my edits/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(deps.saveSellerBots).toHaveBeenCalledTimes(2));
    expect(deps.saveSellerBots.mock.calls[1][0].version).toBe(4);
    expect(deps.saveSellerBots.mock.calls[1][0].config.bots[0].items[0].quantity).toBe(9);
    // Overwrite keeps text edits too (it used to put the stored title and description back).
    expect(deps.saveSellerBots.mock.calls[1][0].config.bots[0].items[0].description).toBe("New title\nNew details");
  });

  test("409 overwrite keeps a pause made by the job meanwhile (the bot stays off, the edit is kept)", async () => {
    const deps = makeDeps();
    deps.saveSellerBots.mockRejectedValueOnce(Object.assign(new Error("changed elsewhere"), { code: "version_conflict" }));
    render_(deps);
    await loadWithPassword();
    const paused = serverState({ version: 4 });
    paused.config.bots[0].running = false;
    paused.config.bots[0].lastError = "rpc";
    deps.fetchSellerBots.mockResolvedValue(paused);
    fireEvent.change(screen.getByLabelText("Quantity"), { target: { value: "9" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByTestId("seller-conflict");
    await waitFor(() => expect(screen.getByRole("button", { name: /Keep my edits/ }).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /Keep my edits/ }));
    expect(screen.getByTestId("seller-message").textContent).toContain("kept off: bot-1 (paused: rpc)");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(deps.saveSellerBots).toHaveBeenCalledTimes(2));
    const saved = deps.saveSellerBots.mock.calls[1][0];
    expect(saved.version).toBe(4);
    expect(saved.config.bots[0].running).toBe(false);
    expect(saved.config.bots[0].items[0].quantity).toBe(9);
  });

  test("409 overwrite after a refresh rebases on the newest version, not the one from the 409", async () => {
    const deps = makeDeps();
    deps.saveSellerBots.mockRejectedValueOnce(Object.assign(new Error("changed elsewhere"), { code: "version_conflict" }));
    render_(deps);
    await loadWithPassword();
    deps.fetchSellerBots.mockResolvedValue(serverState({ version: 4 }));
    fireEvent.change(screen.getByLabelText("Quantity"), { target: { value: "9" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByTestId("seller-conflict");
    deps.fetchSellerBots.mockResolvedValue(serverState({ version: 5 })); // the 30 s refresh lands before the click
    await waitFor(() => expect(screen.getByRole("button", { name: "Reload" }).disabled).toBe(false));
    const before = deps.fetchSellerBots.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(deps.fetchSellerBots.mock.calls.length).toBeGreaterThan(before));
    await waitFor(() => expect(screen.getByRole("button", { name: /Keep my edits/ }).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /Keep my edits/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(deps.saveSellerBots).toHaveBeenCalledTimes(2));
    expect(deps.saveSellerBots.mock.calls[1][0].version).toBe(5);
    expect(deps.saveSellerBots.mock.calls[1][0].config.bots[0].items[0].quantity).toBe(9);
  });

  test("keepStopsMadeElsewhere: Stop all and switched-off bots win, the admin's own switch-on of an off bot is kept", () => {
    const base = { enabled: true, bots: [{ id: "bot-1", running: true }, { id: "bot-2", running: false }] };
    const live = { enabled: false, bots: [{ id: "bot-1", running: false }, { id: "bot-2", running: false }] };
    const draft = { enabled: true, bots: [{ id: "bot-1", running: true }, { id: "bot-2", running: true }] };
    const { draft: next, kept } = keepStopsMadeElsewhere(draft, base, live);
    expect(next.enabled).toBe(false);
    expect(next.bots.map((bot) => bot.running)).toEqual([false, true]);
    expect(kept).toEqual(["Stop all", "bot-1"]);
    expect(draft.enabled).toBe(true); // the input is not mutated
    expect(keepStopsMadeElsewhere(draft, base, base).kept).toEqual([]);
  });

  test("409: 'Discard my edits' shows the stored configuration again", async () => {
    const deps = makeDeps();
    deps.saveSellerBots.mockRejectedValueOnce(Object.assign(new Error("changed elsewhere"), { code: "version_conflict" }));
    render_(deps);
    await loadWithPassword();
    fireEvent.change(screen.getByLabelText("Quantity"), { target: { value: "9" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByTestId("seller-conflict");
    await waitFor(() => expect(screen.getByRole("button", { name: "Discard my edits" }).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Discard my edits" }));
    expect(screen.getByLabelText("Quantity").value).toBe("4");
    expect(screen.queryByTestId("seller-conflict")).toBeNull();
    expect(screen.getByRole("button", { name: "Save" }).disabled).toBe(true);
  });

  test("'Discard changes' is offered whenever there are unsaved edits", async () => {
    render_(makeDeps());
    await loadWithPassword();
    expect(screen.queryByRole("button", { name: "Discard changes" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Quantity"), { target: { value: "7" } });
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(screen.getByLabelText("Quantity").value).toBe("4");
  });

  test("the buyer-bot permission is a checkbox that is saved and cached", async () => {
    const deps = makeDeps();
    render_(deps);
    await loadWithPassword();
    fireEvent.click(screen.getByLabelText("Allow buyer bots on seller auctions"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(deps.saveSellerBots).toHaveBeenCalled());
    expect(deps.saveSellerBots.mock.calls[0][0].config.allowBuyerBotsOnSellerAuctions).toBe(true);
  });
});
