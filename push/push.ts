/** The device cannot get a token: no permission or the platform lacks a required API. */
export const CodePushUnavailable = "PUSH_UNAVAILABLE";

/** Permission to show notifications: undetermined until the user answers the system prompt. */
export type PushPermission = "granted" | "denied" | "undetermined";

/** Data carried by a push notification; providers deliver string values only. */
export type PushData = Readonly<Record<string, string>>;

/** Platform-agnostic push notifications of the device. */
export interface PushNotifier {
  /** Current permission, without prompting. */
  permission(): Promise<PushPermission>;
  /** Shows the system prompt when the permission is undetermined and returns the result. */
  requestPermission(): Promise<PushPermission>;
  /** Provider token the server delivers pushes to (FCM in the Expo adapter). */
  deviceToken(): Promise<string>;
  /** Invalidates the device token, so the server cannot deliver to it; the next deviceToken returns a new one. */
  deleteToken(): Promise<void>;
  /** Notifies a new device token after the provider rotates it. */
  onTokenChange(listener: (token: string) => void): () => void;
  /** Notifies a push received while the app is in the foreground. */
  onReceive(listener: (data: PushData) => void): () => void;
  /** Notifies a tapped push, including the one that launched the app. */
  onOpen(listener: (data: PushData) => void): () => void;
}

/** Keeps only the string values of a notification payload. */
export function pushData(raw: unknown): PushData {
  if (!raw || typeof raw !== "object") {
    return {};
  }
  const data: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") {
      data[key] = value;
    }
  }
  return data;
}

/** In-memory PushNotifier for tests and environments without push. */
export class MemoryPushNotifier implements PushNotifier {
  public current: PushPermission;
  public token: string;
  /** Permission granted when the prompt is shown. */
  public answer: PushPermission;
  public tokenDeletes = 0;
  private readonly tokenListeners = new Set<(token: string) => void>();
  private readonly receiveListeners = new Set<(data: PushData) => void>();
  private readonly openListeners = new Set<(data: PushData) => void>();

  constructor(
    options: { permission?: PushPermission; answer?: PushPermission; token?: string } = {},
  ) {
    this.current = options.permission ?? "undetermined";
    this.answer = options.answer ?? "granted";
    this.token = options.token ?? "memory-token";
  }

  public async permission(): Promise<PushPermission> {
    return this.current;
  }

  public async requestPermission(): Promise<PushPermission> {
    if (this.current === "undetermined") {
      this.current = this.answer;
    }
    return this.current;
  }

  public async deviceToken(): Promise<string> {
    return this.token;
  }

  /** Rotates to a new token; tokenDeletes counts the calls. */
  public async deleteToken(): Promise<void> {
    this.tokenDeletes++;
    this.token = `${this.token}-${this.tokenDeletes}`;
  }

  public onTokenChange(listener: (token: string) => void): () => void {
    return subscribe(this.tokenListeners, listener);
  }

  public onReceive(listener: (data: PushData) => void): () => void {
    return subscribe(this.receiveListeners, listener);
  }

  public onOpen(listener: (data: PushData) => void): () => void {
    return subscribe(this.openListeners, listener);
  }

  public rotateToken(token: string): void {
    this.token = token;
    for (const listener of this.tokenListeners) {
      listener(token);
    }
  }

  public receive(data: PushData): void {
    for (const listener of this.receiveListeners) {
      listener(data);
    }
  }

  public open(data: PushData): void {
    for (const listener of this.openListeners) {
      listener(data);
    }
  }
}

function subscribe<T>(listeners: Set<T>, listener: T): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
