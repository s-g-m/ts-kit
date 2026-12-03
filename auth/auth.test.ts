import { beforeEach, describe, expect, it, vi } from "vitest";
import { asAppError, ErrorLevels, ErrorTypes } from "../base/errs/errs.ts";
import { HttpClient } from "../base/httpcli/httpcli.ts";
import { MemoryKVAdapter } from "../kv/kv.ts";
import {
  AuthManager,
  CodeAuthRefreshFailed,
  CodeAuthSignInCancelled,
  CodeAuthSignInFailed,
  CodeAuthSignInUnavailable,
  decodeJwt,
} from "./auth.ts";

const nativeAuth = vi.hoisted(() => ({
  signInWithCredential: vi.fn(),
  connectAuthEmulator: vi.fn(),
}));

const webAuth = vi.hoisted(() => ({
  signInWithEmailAndPassword: vi.fn(),
  signInWithPopup: vi.fn(),
  connectAuthEmulator: vi.fn(),
}));

vi.mock("firebase/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("firebase/auth")>()),
  initializeAuth: () => ({ currentUser: null }),
  connectAuthEmulator: webAuth.connectAuthEmulator,
  signInWithEmailAndPassword: webAuth.signInWithEmailAndPassword,
  signInWithPopup: webAuth.signInWithPopup,
}));

vi.mock("@react-native-firebase/auth", () => ({
  getAuth: () => ({ currentUser: null }),
  connectAuthEmulator: nativeAuth.connectAuthEmulator,
  onAuthStateChanged: vi.fn(() => () => undefined),
  signInWithCredential: nativeAuth.signInWithCredential,
  signOut: vi.fn(),
  GoogleAuthProvider: { credential: (token: string) => ({ providerId: "google.com", token }) },
  AppleAuthProvider: { credential: (token: string) => ({ providerId: "apple.com", token }) },
}));

const { FirebaseError } = await import("firebase/app");
const { createAuthGateway: createWebAuth } = await import("./web.ts");
const { createAuthGateway: createNativeAuth } = await import("./expo.ts");

const TEST_EMULATOR_URL = "http://localhost:9099";
const TEST_WEB_OPTIONS = { projectId: "demo", apiKey: "k", authDomain: "demo.firebaseapp.com" };

describe("auth", () => {
  it("decodes valid JWT payloads and rejects malformed tokens", () => {
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const token = createMockJwt({ sub: "user-123", exp: futureExp, role: "admin" });

    const decoded = decodeJwt<{ sub: string; exp: number; role: string }>(token);
    expect(decoded).toEqual({ sub: "user-123", exp: futureExp, role: "admin" });
    expect(decodeJwt("invalid-jwt")).toBeNull();
    expect(decodeJwt("a.b")).toBeNull();
  });

  it("stores, notifies and clears authentication state", () => {
    const storage = new MemoryKVAdapter();
    const auth = new AuthManager({ storage });
    const listener = vi.fn();
    const unsubscribe = auth.subscribe(listener);

    expect(auth.isAuthenticated()).toBe(false);

    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    auth.setTokens({
      accessToken: "access-token-123",
      refreshToken: "refresh-token-456",
      expiresAt: futureExp,
    });

    expect(auth.isAuthenticated()).toBe(true);
    expect(auth.getTokens()?.accessToken).toBe("access-token-123");
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    auth.clear();
    expect(auth.isAuthenticated()).toBe(false);
    expect(auth.getTokens()).toBeNull();
  });

  it("deduplicates concurrent token refresh calls", async () => {
    const storage = new MemoryKVAdapter();
    const onRefresh = vi.fn().mockImplementation(async (rToken: string) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return {
        accessToken: `new-access-for-${rToken}`,
        refreshToken: `new-refresh-for-${rToken}`,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    });

    const auth = new AuthManager({ storage, onRefresh });
    auth.setTokens({
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresAt: Math.floor(Date.now() / 1000) - 10,
    });

    const [t1, t2, t3] = await Promise.all([
      auth.refreshToken(),
      auth.refreshToken(),
      auth.refreshToken(),
    ]);

    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(t1.accessToken).toBe("new-access-for-old-refresh");
    expect(t2.accessToken).toBe("new-access-for-old-refresh");
    expect(t3.accessToken).toBe("new-access-for-old-refresh");
  });

  it("classifies refresh failures and clears stored tokens", async () => {
    const storage = new MemoryKVAdapter();
    const auth = new AuthManager({
      storage,
      onRefresh: async () => {
        throw new Error("invalid refresh token");
      },
    });
    auth.setTokens({
      accessToken: "expired",
      refreshToken: "bad-refresh",
      expiresAt: Math.floor(Date.now() / 1000) - 10,
    });

    let caught: unknown = null;
    try {
      await auth.refreshToken();
    } catch (err: unknown) {
      caught = err;
    }

    const failure = asAppError(caught);
    expect(failure?.code).toBe(CodeAuthRefreshFailed);
    expect(failure?.type).toBe(ErrorTypes.Unauthorized);
    expect(auth.getTokens()).toBeNull();
  });

  it("attaches Authorization Bearer header to HttpClient", async () => {
    const storage = new MemoryKVAdapter();
    const auth = new AuthManager({ storage });
    auth.setTokens({
      accessToken: "valid-secret-token",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });

    const mockFetch: typeof fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({ data: "secure-payload" }),
    }) as unknown as typeof fetch;

    const client = new HttpClient({ fetchFn: mockFetch });
    auth.attachToHttpClient(client);

    await client.get("/protected");

    expect(mockFetch).toHaveBeenCalledWith(
      "/protected",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer valid-secret-token",
        }),
      }),
    );
  });
});

describe("auth/web", () => {
  beforeEach(() => {
    webAuth.signInWithEmailAndPassword.mockReset();
    webAuth.signInWithPopup.mockReset();
    webAuth.connectAuthEmulator.mockReset();
  });

  const tests = [
    {
      name: "closed popup",
      err: new FirebaseError("auth/popup-closed-by-user", "x"),
      code: CodeAuthSignInCancelled,
      level: ErrorLevels.Warn,
    },
    {
      name: "replaced popup",
      err: new FirebaseError("auth/cancelled-popup-request", "x"),
      code: CodeAuthSignInCancelled,
      level: ErrorLevels.Warn,
    },
    {
      name: "other provider error",
      err: new FirebaseError("auth/network-request-failed", "x"),
      code: CodeAuthSignInFailed,
      level: ErrorLevels.Error,
    },
    {
      name: "unknown error",
      err: new Error("x"),
      code: CodeAuthSignInFailed,
      level: ErrorLevels.Error,
    },
  ];
  it.each(tests)("classifies sign-in errors: $name", async (test) => {
    webAuth.signInWithPopup.mockRejectedValueOnce(test.err);
    const err = await createWebAuth(TEST_WEB_OPTIONS)
      .signIn("google")
      .catch((cause: unknown) => cause);
    expect(asAppError(err)?.code).toBe(test.code);
    expect(asAppError(err)?.level).toBe(test.level);
  });

  it("signs in demo accounts by email only with the emulator", async () => {
    expect(createWebAuth(TEST_WEB_OPTIONS).signInLocal).toBeUndefined();

    const local = createWebAuth({ ...TEST_WEB_OPTIONS, emulatorUrl: TEST_EMULATOR_URL });
    await local.signInLocal?.("ana@demo.local", "secret");
    expect(webAuth.signInWithEmailAndPassword).toHaveBeenCalledWith(
      expect.anything(),
      "ana@demo.local",
      "secret",
    );

    webAuth.signInWithEmailAndPassword.mockRejectedValueOnce(
      new FirebaseError("auth/wrong-password", "x"),
    );
    await expect(local.signInLocal?.("ana@demo.local", "x")).rejects.toMatchObject({
      code: CodeAuthSignInFailed,
    });
  });
});

describe("auth/expo", () => {
  beforeEach(() => {
    nativeAuth.signInWithCredential.mockReset();
    nativeAuth.connectAuthEmulator.mockReset();
  });

  it("signs in through the emulator with unsigned provider tokens", async () => {
    const auth = createNativeAuth({ emulatorUrl: TEST_EMULATOR_URL });
    await auth.signIn("apple");

    expect(nativeAuth.connectAuthEmulator).toHaveBeenCalledWith(
      expect.anything(),
      TEST_EMULATOR_URL,
    );
    expect(nativeAuth.signInWithCredential).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        providerId: "apple.com",
        token: expect.stringContaining("local-apple-user"),
      }),
    );
  });

  it("rejects sign-in without the emulator", async () => {
    const err = await createNativeAuth()
      .signIn("google")
      .catch((cause: unknown) => cause);
    expect(asAppError(err)?.code).toBe(CodeAuthSignInUnavailable);
    expect(nativeAuth.signInWithCredential).not.toHaveBeenCalled();
  });

  it("classifies SDK failures", async () => {
    nativeAuth.signInWithCredential.mockRejectedValue(new Error("network"));
    const err = await createNativeAuth({ emulatorUrl: TEST_EMULATOR_URL })
      .signIn("google")
      .catch((cause: unknown) => cause);
    expect(asAppError(err)?.code).toBe(CodeAuthSignInFailed);
  });
});

function createMockJwt(payload: Record<string, unknown>): string {
  const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = btoa(JSON.stringify(payload));
  return `${header}.${body}.signature`;
}
