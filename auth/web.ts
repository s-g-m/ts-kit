import { FirebaseError, initializeApp } from "firebase/app";
import {
  browserLocalPersistence,
  browserPopupRedirectResolver,
  connectAuthEmulator,
  GoogleAuthProvider,
  indexedDBLocalPersistence,
  initializeAuth,
  OAuthProvider,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
} from "firebase/auth";
import { type AppError, newError } from "../base/errs/errs.ts";
import {
  type AuthGateway,
  CodeAuthSignInCancelled,
  CodeAuthSignInFailed,
  type SignInProvider,
} from "./auth.ts";

const APPLE_PROVIDER_ID = "apple.com";
const CANCELLED_CODES = new Set(["auth/popup-closed-by-user", "auth/cancelled-popup-request"]);

export interface AuthOptions {
  projectId: string;
  apiKey: string;
  authDomain: string;
  /** Local auth emulator URL; empty in deployed environments. */
  emulatorUrl?: string;
}

/** Browser AuthGateway with persistent local session until the user signs out. */
export function createAuthGateway(options: AuthOptions): AuthGateway {
  const app = initializeApp({
    apiKey: options.apiKey,
    authDomain: options.authDomain,
    projectId: options.projectId,
  });
  const auth = initializeAuth(app, {
    persistence: [indexedDBLocalPersistence, browserLocalPersistence],
    popupRedirectResolver: browserPopupRedirectResolver,
  });
  if (options.emulatorUrl) {
    connectAuthEmulator(auth, options.emulatorUrl, { disableWarnings: true });
  }

  const signInLocal = async (email: string, password: string) => {
    try {
      await signInWithEmailAndPassword(auth, email, password);
    } catch (err) {
      throw signInError(err);
    }
  };

  return {
    ...(options.emulatorUrl ? { signInLocal } : {}),
    onUserChanged: (listener) =>
      onAuthStateChanged(auth, (user) =>
        listener(user ? { uid: user.uid, displayName: user.displayName } : null),
      ),
    signIn: async (provider: SignInProvider) => {
      try {
        await signInWithPopup(
          auth,
          provider === "google" ? new GoogleAuthProvider() : new OAuthProvider(APPLE_PROVIDER_ID),
        );
      } catch (err) {
        throw signInError(err);
      }
    },
    signOut: () => signOut(auth),
    getIdToken: async (forceRefresh?: boolean) =>
      auth.currentUser ? auth.currentUser.getIdToken(forceRefresh) : null,
  };
}

/** Classifies a sign-in failure; a closed popup is a cancellation, not an error to report. */
function signInError(err: unknown): AppError {
  const cancelled = err instanceof FirebaseError && CANCELLED_CODES.has(err.code);
  const appError = cancelled
    ? newError(CodeAuthSignInCancelled, "sign-in cancelled by the user").warn()
    : newError(CodeAuthSignInFailed, "signing in with identity provider");
  appError.wrap(err);
  return appError;
}
