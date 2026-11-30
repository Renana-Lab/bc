import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PrizeDrawCardBody } from "./PrizeDrawCard";
import { clearSessionPassword, getSessionPassword, setSessionPassword } from "./faucetSessionPassword";
import { fetchAdminPrizeClaim, setAdminPrize } from "../../real_ethereum/wallets/prizeClient.mjs";

jest.mock("../../real_ethereum/wallets/useIsAdminWallet", () => ({ useIsAdminWallet: () => ({ account: "", isAdmin: false }) }));

const WINNER = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A";
const FAUCET = "https://faucet.example";
const PASSWORD = "pw";
const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

// Fake faucet admin API with the password check.
const makeServer = () => {
  const state = { prize: null, claim: null };
  const pub = () => (state.prize ? { published: true, ...state.prize } : { published: false, drawId: null, winnerAddress: null });
  const authed = (password) => {
    if (password !== PASSWORD) throw Object.assign(new Error("Wrong password."), { code: "unauthorized" });
  };
  return {
    state,
    api: {
      fetchPrize: jest.fn(async () => pub()),
      setAdminPrize: jest.fn(async ({ password, winnerAddress, drawId, clear }) => {
        authed(password);
        state.prize = clear ? null : { winnerAddress, drawId };
        return pub();
      }),
      fetchAdminPrizeClaim: jest.fn(async ({ password }) => { authed(password); return { ...pub(), claim: state.claim }; }),
    },
  };
};

beforeEach(() => clearSessionPassword());

test("publishes a winner with the password, shows the status, then shows the claim when it arrives", async () => {
  jest.useFakeTimers();
  try {
    const server = makeServer();
    render(<PrizeDrawCardBody faucetUrl={FAUCET} api={server.api} pollMs={1000} />);
    expect((await screen.findByTestId("prize-status")).textContent).toBe("Not published");
    fireEvent.change(screen.getByLabelText("Prize admin password"), { target: { value: PASSWORD } });
    fireEvent.change(screen.getByTestId("prize-winner-input"), { target: { value: WINNER } });
    fireEvent.change(screen.getByTestId("prize-draw-input"), { target: { value: "draw-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish winner" }));
    expect(await screen.findByText("Winner published.")).toBeTruthy();
    expect(screen.getByTestId("prize-status").textContent).toBe("Published");
    expect(getSessionPassword()).toBe(PASSWORD);
    expect(await screen.findByTestId("prize-no-claim")).toBeTruthy();

    server.state.claim = { name: "Dana", contact: "dana@example.org", claimedAt: 1_700_000_000, address: WINNER, drawId: "draw-1" };
    await act(async () => { jest.advanceTimersByTime(1000); });
    const claim = await screen.findByTestId("prize-claim");
    expect(claim.textContent).toContain("Dana");
    expect(claim.textContent).toContain("dana@example.org");
    expect(claim.textContent).toContain(new Date(1_700_000_000_000).toLocaleString());
  } finally {
    jest.useRealTimers();
  }
});

test("a wrong password is refused and nothing is published", async () => {
  const server = makeServer();
  render(<PrizeDrawCardBody faucetUrl={FAUCET} api={server.api} />);
  fireEvent.change(screen.getByLabelText("Prize admin password"), { target: { value: "nope" } });
  fireEvent.change(screen.getByTestId("prize-winner-input"), { target: { value: WINNER } });
  fireEvent.change(screen.getByTestId("prize-draw-input"), { target: { value: "draw-1" } });
  fireEvent.click(screen.getByRole("button", { name: "Publish winner" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/Wrong password/);
  expect(server.state.prize).toBeNull();
  expect(getSessionPassword()).toBe("");
});

test("clear winner unpublishes", async () => {
  const server = makeServer();
  server.state.prize = { winnerAddress: WINNER, drawId: "draw-1" };
  setSessionPassword(PASSWORD);
  render(<PrizeDrawCardBody faucetUrl={FAUCET} api={server.api} />);
  await waitFor(() => expect(screen.getByTestId("prize-status").textContent).toBe("Published"));
  fireEvent.click(screen.getByRole("button", { name: "Clear winner" }));
  expect(await screen.findByText("Winner cleared.")).toBeTruthy();
  expect(screen.getByTestId("prize-status").textContent).toBe("Not published");
  expect(server.state.prize).toBeNull();
});

describe("admin client", () => {
  test("sends the password in the body (POST) or a header (GET), never in the URL, and maps 401/404", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url, init }); return reply(401, { error: "unauthorized" }); };
    await expect(setAdminPrize({ faucetUrl: FAUCET, password: "secret", winnerAddress: WINNER, drawId: "d", fetchImpl })).rejects.toThrow("Wrong password.");
    await expect(fetchAdminPrizeClaim({ faucetUrl: FAUCET, password: "secret", fetchImpl })).rejects.toThrow("Wrong password.");
    expect(JSON.parse(calls[0].init.body).password).toBe("secret");
    expect(calls[1].init.headers["x-admin-password"]).toBe("secret");
    expect(calls.every((call) => !call.url.includes("secret"))).toBe(true);
    await expect(fetchAdminPrizeClaim({ faucetUrl: FAUCET, password: "x", fetchImpl: async () => reply(404, { error: "not_found" }) })).rejects.toThrow(/Redeploy/);
  });
});
