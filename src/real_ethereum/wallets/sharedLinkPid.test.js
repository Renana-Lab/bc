import { webcrypto } from "crypto";
import { buildPersonalLink, ensureParticipantIdInUrl, generateParticipantId, getParticipantContext, GENERATED_PID_LENGTH, isValidOpenParticipantId, isValidParticipantId, stripParticipantParams } from "./participantId.mjs";

const memoryStorage = () => {
  const store = new Map();
  return { store, getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
};
const PROLIFIC = "5f1a2b3c4d5e6f7a8b9c0d1e";
const goTo = (path) => window.history.replaceState({}, "", path);
const urlPid = () => new URLSearchParams(window.location.search).get("pid");

describe("generateParticipantId", () => {
  test("16+ URL-safe characters that pass both the strict and the open format", () => {
    const ids = new Set();
    for (let i = 0; i < 200; i += 1) {
      const id = generateParticipantId({ cryptoImpl: webcrypto });
      expect(id.length).toBeGreaterThanOrEqual(16);
      expect(id).toHaveLength(GENERATED_PID_LENGTH);
      expect(id).toMatch(/^[A-Za-z0-9]+$/);
      expect(encodeURIComponent(id)).toBe(id);
      expect(isValidParticipantId(id)).toBe(true);
      expect(isValidOpenParticipantId(id)).toBe(true);
      ids.add(id);
    }
    expect(ids.size).toBe(200);
  });
  test("uses crypto.getRandomValues and redraws an id without a letter", () => {
    let call = 0;
    const cryptoImpl = { getRandomValues: jest.fn((arr) => { arr.fill(call++ === 0 ? 52 : 0); return arr; }) }; // 52 -> "0", 0 -> "A"
    expect(generateParticipantId({ cryptoImpl })).toBe("A".repeat(GENERATED_PID_LENGTH));
    expect(cryptoImpl.getRandomValues).toHaveBeenCalledTimes(2);
  });
  test("refuses to fall back to Math.random", () => {
    expect(() => generateParticipantId({ cryptoImpl: {} })).toThrow(/Secure random/);
  });
});

describe("ensureParticipantIdInUrl (shared link)", () => {
  afterEach(() => goTo("/"));

  test("no ?pid=: generates one, stores it in localStorage and puts it in the URL for the normal flow", () => {
    goTo("/auctions?x=1#top");
    const storage = memoryStorage(); const persistentStorage = memoryStorage();
    const { pid, source } = ensureParticipantIdInUrl({ win: window, storage, persistentStorage, cryptoImpl: webcrypto });
    expect(source).toBe("generated");
    expect(urlPid()).toBe(pid);
    expect(window.location.pathname).toBe("/auctions");
    expect(window.location.hash).toBe("#top");
    expect(new URLSearchParams(window.location.search).get("x")).toBe("1");
    expect(persistentStorage.store.get("data-market:generated-participant-code")).toBe(pid);
    // the unchanged existing flow picks it up and strips it again
    expect(getParticipantContext({ search: window.location.search, storage, persistentStorage })).toMatchObject({ pid, openPid: pid });
    stripParticipantParams(window);
    expect(window.location.search).toBe("?x=1");
  });

  test("reuses the id already in localStorage instead of generating a new one", () => {
    const persistentStorage = memoryStorage();
    goTo("/");
    const first = ensureParticipantIdInUrl({ win: window, storage: memoryStorage(), persistentStorage, cryptoImpl: webcrypto }).pid;
    goTo("/");
    const cryptoImpl = { getRandomValues: jest.fn() };
    expect(ensureParticipantIdInUrl({ win: window, storage: memoryStorage(), persistentStorage, cryptoImpl })).toEqual({ pid: first, source: "stored" });
    expect(cryptoImpl.getRandomValues).not.toHaveBeenCalled();
    expect(urlPid()).toBe(first);
  });

  test("reuses the last pid of an earlier personal link (same wallet) before generating", () => {
    const persistentStorage = memoryStorage();
    getParticipantContext({ search: `?pid=${PROLIFIC}`, storage: memoryStorage(), persistentStorage });
    goTo("/");
    expect(ensureParticipantIdInUrl({ win: window, storage: memoryStorage(), persistentStorage, cryptoImpl: webcrypto })).toEqual({ pid: PROLIFIC, source: "stored" });
  });

  test("this tab's id wins over the browser-wide one", () => {
    const storage = memoryStorage(); const persistentStorage = memoryStorage();
    getParticipantContext({ search: `?pid=${PROLIFIC}`, storage, persistentStorage });
    persistentStorage.store.set("data-market:last-participant-code-open", "OtherTab123");
    goTo("/");
    expect(ensureParticipantIdInUrl({ win: window, storage, persistentStorage, cryptoImpl: webcrypto })).toEqual({ pid: PROLIFIC, source: "session" });
  });

  test("an explicit ?pid= (or ?PROLIFIC_PID=) always wins and the URL is left alone", () => {
    const persistentStorage = memoryStorage();
    persistentStorage.store.set("data-market:generated-participant-code", "StoredId12345");
    for (const search of [`?pid=${PROLIFIC}`, `?PROLIFIC_PID=${PROLIFIC}`]) {
      goTo(`/x${search}`);
      const cryptoImpl = { getRandomValues: jest.fn() };
      expect(ensureParticipantIdInUrl({ win: window, storage: memoryStorage(), persistentStorage, cryptoImpl })).toEqual({ pid: PROLIFIC, source: "url" });
      expect(window.location.search).toBe(search);
      expect(cryptoImpl.getRandomValues).not.toHaveBeenCalled();
      expect(getParticipantContext({ search: window.location.search, storage: memoryStorage(), persistentStorage }).pid).toBe(PROLIFIC);
    }
  });

  test("an explicit invalid ?pid= is NOT replaced by a stored or generated one", () => {
    const persistentStorage = memoryStorage();
    persistentStorage.store.set("data-market:generated-participant-code", "StoredId12345");
    goTo("/?pid=bad%20id");
    expect(ensureParticipantIdInUrl({ win: window, storage: memoryStorage(), persistentStorage, cryptoImpl: webcrypto }).source).toBe("url");
    expect(getParticipantContext({ search: window.location.search, storage: memoryStorage(), persistentStorage }).pid).toBe("");
  });

  test("blocked storage still yields a working id for this page load", () => {
    const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    goTo("/");
    const { pid, source } = ensureParticipantIdInUrl({ win: window, storage: broken, persistentStorage: broken, cryptoImpl: webcrypto });
    expect(source).toBe("generated");
    expect(urlPid()).toBe(pid);
  });
});

describe("buildPersonalLink", () => {
  test("reopens the same pid (and experiment) at the site root", () => {
    expect(buildPersonalLink({ origin: "https://lab.example", pid: "Abc123Def456Ghi789Jk" })).toBe("https://lab.example/?pid=Abc123Def456Ghi789Jk");
    expect(buildPersonalLink({ origin: "https://lab.example", pid: "Abc123Def456Ghi789Jk", experimentCode: "Exp_1" })).toBe("https://lab.example/?pid=Abc123Def456Ghi789Jk&exp=Exp_1");
    expect(buildPersonalLink({ origin: "https://lab.example", pid: "" })).toBe("");
  });
});
