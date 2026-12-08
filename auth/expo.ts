import {
  AppleAuthProvider,
  type AuthCredential,
  connectAuthEmulator,
  GoogleAuthProvider,
  getAuth,
  onAuthStateChanged,
  signInWithCredential,
  signOut,
} from "@react-native-firebase/auth";
import { newError } from "../base/errs/errs.ts";
import {
  type AuthGateway,
  CodeAuthSignInFailed,
  CodeAuthSignInUnavailable,
  type SignInProvider,
} from "./auth.ts";

export interface AuthOptions {
  /** Local auth emulator URL; empty in deployed environments. */
  emulatorUrl?: string;
}

/** The local auth emulator accepts unsigned provider tokens, so local sign-in needs no Google or Apple setup. */
function emulatorCredential(provider: SignInProvider): AuthCredential {
  const claims = JSON.stringify({
    sub: `local-${provider}-user`,
    email: `${provider}.user@example.com`,
    email_verified: true,
    name: provider === "google" ? "Usuario Google" : "Usuario Apple",
  });
  return provider === "google"
    ? GoogleAuthProvider.credential(claims)
    : AppleAuthProvider.credential(claims, "");
}

/**
 * Native AuthGateway with device session persistence until the user signs out.
 * Native Google and Apple sign-in are not integrated yet, so only the local emulator can sign in.
 */
export function createAuthGateway(options: AuthOptions = {}): AuthGateway {
  const auth = getAuth();
  if (options.emulatorUrl) {
    connectAuthEmulator(auth, options.emulatorUrl);
  }

  return {
    onUserChanged: (listener) =>
      onAuthStateChanged(auth, (user) =>
        listener(user ? { uid: user.uid, displayName: user.displayName } : null),
      ),
    signIn: async (provider) => {
      if (!options.emulatorUrl) {
        throw newError(
          CodeAuthSignInUnavailable,
          "native Google and Apple sign-in are only available with the Auth emulator",
        ).validation();
      }
      try {
        await signInWithCredential(auth, emulatorCredential(provider));
      } catch (err) {
        const appError = newError(CodeAuthSignInFailed, "signing in with identity provider");
        appError.wrap(err);
        throw appError;
      }
    },
    signOut: () => signOut(auth),
    getIdToken: async (forceRefresh?: boolean) =>
      auth.currentUser ? auth.currentUser.getIdToken(forceRefresh) : null,
  };
}
