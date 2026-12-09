import { auctionPageReducer, retryWithBackoff } from "./fetchRetry";

const noSleep = jest.fn(async () => {});
beforeEach(() => noSleep.mockClear());

test("a first-try success makes one call and never waits", async () => {
  const task = jest.fn(async () => "ok");
  await expect(retryWithBackoff(task, { sleep: noSleep })).resolves.toBe("ok");
  expect(task).toHaveBeenCalledTimes(1);
  expect(noSleep).not.toHaveBeenCalled();
});

test("transient failures are retried with growing waits until one succeeds", async () => {
  const task = jest.fn()
    .mockRejectedValueOnce(new Error("rpc 1"))
    .mockRejectedValueOnce(new Error("rpc 2"))
    .mockResolvedValue("ok");
  await expect(retryWithBackoff(task, { attempts: 4, delaysMs: [500, 1000, 2000], sleep: noSleep })).resolves.toBe("ok");
  expect(task).toHaveBeenCalledTimes(3);
  expect(noSleep.mock.calls.map(([ms]) => ms)).toEqual([500, 1000]);
});

test("after the last attempt the final error is thrown", async () => {
  const task = jest.fn(async (n) => { throw new Error(`fail ${n}`); });
  await expect(retryWithBackoff(task, { attempts: 3, delaysMs: [1, 2], sleep: noSleep })).rejects.toThrow("fail 3");
  expect(task).toHaveBeenCalledTimes(3);
});

test("a permanent error is not retried", async () => {
  const task = jest.fn(async () => { throw Object.assign(new Error("bad link"), { permanent: true }); });
  await expect(retryWithBackoff(task, { attempts: 4, sleep: noSleep })).rejects.toThrow("bad link");
  expect(task).toHaveBeenCalledTimes(1);
  expect(noSleep).not.toHaveBeenCalled();
});

test("it stops retrying once the page is gone", async () => {
  const task = jest.fn(async () => { throw new Error("x"); });
  await expect(retryWithBackoff(task, { attempts: 5, sleep: noSleep, shouldStop: () => true })).rejects.toThrow("x");
  expect(task).toHaveBeenCalledTimes(1);
});

describe("auctionPageReducer", () => {
  const failed = { loading: false, error: "Error fetching auction data", auction: null };

  test("a later successful read clears the error", () => {
    const next = auctionPageReducer(failed, { type: "SET_AUCTION_DATA", payload: { auction: {}, endTime: 5 } });
    expect(next.error).toBeNull();
    expect(next.loading).toBe(false);
    expect(next.endTime).toBe(5);
  });

  test("Try again shows the loader and clears the error", () => {
    expect(auctionPageReducer(failed, { type: "SET_LOADING" })).toMatchObject({ loading: true, error: null });
  });

  test("a failed refresh with data on screen only sets a warning, and the next success clears it", () => {
    const loaded = { loading: false, error: null, warning: null, auction: {}, endTime: 5 };
    const warned = auctionPageReducer(loaded, { type: "SET_WARNING", payload: "Connection issue, retrying..." });
    expect(warned).toMatchObject({ warning: "Connection issue, retrying...", error: null, endTime: 5 });
    expect(auctionPageReducer(warned, { type: "SET_AUCTION_DATA", payload: { endTime: 6 } })).toMatchObject({ warning: null, endTime: 6 });
  });

  test("an error stops the loader", () => {
    expect(auctionPageReducer({ loading: true, error: null }, { type: "SET_ERROR", payload: "boom" })).toMatchObject({ loading: false, error: "boom" });
  });
});
