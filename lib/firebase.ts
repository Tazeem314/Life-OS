import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
  User,
} from 'firebase/auth';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  memoryLocalCache,
  enableNetwork,
  disableNetwork,
  setLogLevel,
  collection,
  doc,
  setDoc,
  updateDoc,
  getDocs,
  getDocsFromServer,
  getDoc,
  getDocFromServer,
  deleteDoc,
  onSnapshot,
  writeBatch,
  query,
  where,
  limit,
} from 'firebase/firestore';
import {
  getStorage,
  ref as storageRef,
  uploadBytesResumable,
  getDownloadURL,
  deleteObject,
} from 'firebase/storage';
import firebaseConfig from '@/firebase-applet-config.json';

// Initialize Firebase app once
export const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);

// Initialize Authentication
export const auth = getAuth(app);

// Initialize Cloud Storage with bounded retry timers so unprovisioned buckets
// or blocked network calls fail fast instead of stalling for 10 minutes.
export const storage = getStorage(app);
storage.maxUploadRetryTime = 15000;
storage.maxOperationRetryTime = 15000;

// Suppress transient warning noise while preserving genuine Firestore error logs
try {
  setLogLevel('error');
} catch {}

// Use the isolated database specified in firebase-applet-config.json.
// Use experimentalForceLongPolling + useFetchStreams: false in the browser so WebChannel/fetch-stream
// interceptors (extensions/proxies/iframes) cannot stall streams and trigger 10s offline timeouts.
const targetDatabaseId = firebaseConfig.firestoreDatabaseId;
type BrowserFirestoreSettings = Parameters<typeof initializeFirestore>[1] & {
  useFetchStreams?: boolean;
};

export const db = (() => {
  const isBrowser = typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';

  if (isBrowser) {
    // 1. Attempt multi-tab persistent cache
    try {
      const multiTabSettings: BrowserFirestoreSettings = {
        ignoreUndefinedProperties: true,
        experimentalForceLongPolling: true,
        useFetchStreams: false,
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      };
      return targetDatabaseId
        ? initializeFirestore(app, multiTabSettings, targetDatabaseId)
        : initializeFirestore(app, multiTabSettings);
    } catch {
      // 2. Attempt single-tab persistent cache (common for mobile Safari WebViews)
      try {
        const singleTabSettings: BrowserFirestoreSettings = {
          ignoreUndefinedProperties: true,
          experimentalForceLongPolling: true,
          useFetchStreams: false,
          localCache: persistentLocalCache({}),
        };
        return targetDatabaseId
          ? initializeFirestore(app, singleTabSettings, targetDatabaseId)
          : initializeFirestore(app, singleTabSettings);
      } catch {
        // 3. Fallback to memory cache with ignoreUndefinedProperties
        try {
          const memorySettings: BrowserFirestoreSettings = {
            ignoreUndefinedProperties: true,
            experimentalForceLongPolling: true,
            useFetchStreams: false,
            localCache: memoryLocalCache(),
          };
          return targetDatabaseId
            ? initializeFirestore(app, memorySettings, targetDatabaseId)
            : initializeFirestore(app, memorySettings);
        } catch {
          // Final fallback
          return targetDatabaseId ? getFirestore(app, targetDatabaseId) : getFirestore(app);
        }
      }
    }
  }

  // Server-side fallback (Node.js does not support browser long-polling flags)
  try {
    const srvSettings = { ignoreUndefinedProperties: true };
    return targetDatabaseId
      ? initializeFirestore(app, srvSettings, targetDatabaseId)
      : initializeFirestore(app, srvSettings);
  } catch {
    return targetDatabaseId ? getFirestore(app, targetDatabaseId) : getFirestore(app);
  }
})();

// Validate connection to Firestore on browser boot (non-blocking)
if (typeof window !== 'undefined') {
  (async function testConnection() {
    try {
      await getDocFromServer(doc(db, 'test', 'connection'));
    } catch (error) {
      if (error instanceof Error && error.message.includes('the client is offline')) {
        console.error('Please check your Firebase configuration.');
      }
    }
  })();
}

let isNetworkDisabled = false;

export async function disableFirestoreNetwork(): Promise<void> {
  try {
    isNetworkDisabled = true;
    await disableNetwork(db);
  } catch {}
}

/**
 * Re-enables Firestore network connection only if it was explicitly disabled.
 * Prevents redundant enableNetwork() calls that corrupt WatchChangeAggregator in Firestore Web SDK.
 */
export async function reconnectFirestore(): Promise<void> {
  if (!isNetworkDisabled) return;
  try {
    isNetworkDisabled = false;
    await enableNetwork(db);
  } catch (err) {
    // If already enabled or not supported in current state, ignore silently
  }
}

export const WORKSPACE_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
] as const;

export const googleProvider = new GoogleAuthProvider();
WORKSPACE_SCOPES.forEach((scope) => googleProvider.addScope(scope));
googleProvider.setCustomParameters({
  prompt: 'select_account',
  include_granted_scopes: 'true',
});

// Strict in-memory cache for Google Drive OAuth access token (never written to localStorage/sessionStorage).
interface GoogleTokenResponse {
  access_token?: string;
  expires_in?: number | string;
  scope?: string;
  error?: string;
  error_description?: string;
}

interface GoogleTokenError {
  type?: string;
  message?: string;
}

interface GoogleTokenClient {
  requestAccessToken: (overrideConfig?: { prompt?: string; hint?: string }) => void;
}

interface GoogleIdentityGlobal {
  accounts?: {
    oauth2?: {
      initTokenClient: (config: {
        client_id: string;
        scope: string;
        hint?: string;
        prompt?: string;
        callback: (response: GoogleTokenResponse) => void;
        error_callback?: (error: GoogleTokenError) => void;
      }) => GoogleTokenClient;
      hasGrantedAllScopes?: (response: GoogleTokenResponse, firstScope: string, ...rest: string[]) => boolean;
    };
  };
}

const GIS_SCRIPT_SRC = 'https://accounts.google.com/gsi/client';
let gisLoaderPromise: Promise<GoogleIdentityGlobal | null> | null = null;

let cachedDriveAccessToken: string | null = null;
let cachedDriveTokenUid: string | null = null;
let cachedDriveTokenExpiresAt = 0;
let isSigningInWithGoogle = false;
let isRestoringDriveAccess = false;
let silentAttemptedUid: string | null = null;
let silentRestoreNeedsUserActionUid: string | null = null;
let silentRefreshTimerId: number | null = null;
let inFlightGoogleSignInPromise: Promise<User> | null = null;
let inFlightDriveConnectPromise: Promise<{ user: User; accessToken: string }> | null = null;
let inFlightSilentDrivePromise: Promise<string | null> | null = null;
const driveAuthListeners = new Set<() => void>();

export function isPopupBlockedError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === 'auth/popup-blocked';
}

export function isPopupCancelledError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request';
}

function notifyDriveAuthListeners(): void {
  driveAuthListeners.forEach((listener) => {
    try {
      listener();
    } catch {}
  });
}

export function subscribeDriveAuthChange(listener: () => void): () => void {
  driveAuthListeners.add(listener);
  return () => {
    driveAuthListeners.delete(listener);
  };
}

function clearSilentRefreshTimer(): void {
  if (typeof window !== 'undefined' && silentRefreshTimerId !== null) {
    window.clearTimeout(silentRefreshTimerId);
    silentRefreshTimerId = null;
  }
}

function scheduleProactiveDriveRefresh(uid: string, expiresInSeconds: number): void {
  clearSilentRefreshTimer();
  if (typeof window === 'undefined') return;
  const refreshInMs = Math.max(60_000, (expiresInSeconds - 180) * 1000);
  silentRefreshTimerId = window.setTimeout(() => {
    silentRefreshTimerId = null;
    if (auth.currentUser?.uid === uid && typeof navigator !== 'undefined' && navigator.onLine !== false) {
      void restoreDriveAccessSilently({ force: true });
    }
  }, refreshInMs);
}

function setDriveAccessTokenInMemory(token: string, uid: string, expiresInSeconds = 3300): void {
  const safeExpiresIn = Number.isFinite(expiresInSeconds) && expiresInSeconds > 120 ? expiresInSeconds : 3300;
  cachedDriveAccessToken = token;
  cachedDriveTokenUid = uid;
  cachedDriveTokenExpiresAt = Date.now() + (safeExpiresIn - 60) * 1000;
  silentAttemptedUid = uid;
  silentRestoreNeedsUserActionUid = null;
  scheduleProactiveDriveRefresh(uid, safeExpiresIn);
  notifyDriveAuthListeners();
}

export function getDriveAccessToken(): string | null {
  const currentUid = auth.currentUser?.uid ?? null;
  if (!cachedDriveAccessToken || !currentUid || cachedDriveTokenUid !== currentUid) {
    return null;
  }
  if (cachedDriveTokenExpiresAt > 0 && Date.now() >= cachedDriveTokenExpiresAt) {
    return null;
  }
  return cachedDriveAccessToken;
}

export function hasDriveAccessToken(): boolean {
  return Boolean(getDriveAccessToken());
}

export function isRestoringDriveAccessState(): boolean {
  return isRestoringDriveAccess;
}

export function doesDriveNeedUserActionState(): boolean {
  const uid = auth.currentUser?.uid ?? null;
  return Boolean(uid && !getDriveAccessToken() && !isRestoringDriveAccess && silentRestoreNeedsUserActionUid === uid);
}

export function clearDriveAccessToken(): void {
  clearSilentRefreshTimer();
  if (cachedDriveAccessToken !== null || cachedDriveTokenUid !== null || cachedDriveTokenExpiresAt !== 0) {
    cachedDriveAccessToken = null;
    cachedDriveTokenUid = null;
    cachedDriveTokenExpiresAt = 0;
    notifyDriveAuthListeners();
  }
}

function loadGoogleIdentityServices(): Promise<GoogleIdentityGlobal | null> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(null);
  }
  const win = window as Window & { google?: GoogleIdentityGlobal };
  if (win.google?.accounts?.oauth2?.initTokenClient) {
    return Promise.resolve(win.google);
  }
  if (gisLoaderPromise) {
    return gisLoaderPromise;
  }

  gisLoaderPromise = new Promise<GoogleIdentityGlobal | null>((resolve) => {
    let settled = false;
    const finish = (val: GoogleIdentityGlobal | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      if (!val) {
        gisLoaderPromise = null;
      }
      resolve(val);
    };

    const timeoutId = window.setTimeout(() => {
      finish((window as Window & { google?: GoogleIdentityGlobal }).google?.accounts?.oauth2 ? (window as Window & { google?: GoogleIdentityGlobal }).google || null : null);
    }, 6000);

    const existing = document.querySelector(`script[src="${GIS_SCRIPT_SRC}"]`) as HTMLScriptElement | null;
    if (existing) {
      if (win.google?.accounts?.oauth2?.initTokenClient) {
        finish(win.google);
        return;
      }
      existing.addEventListener('load', () => {
        finish((window as Window & { google?: GoogleIdentityGlobal }).google || null);
      }, { once: true });
      existing.addEventListener('error', () => finish(null), { once: true });
      return;
    }

    const script = document.createElement('script');
    script.src = GIS_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => {
      finish((window as Window & { google?: GoogleIdentityGlobal }).google || null);
    };
    script.onerror = () => finish(null);
    document.head.appendChild(script);
  });

  return gisLoaderPromise;
}

/**
 * Silently obtains or refreshes an in-memory Google Drive access token for the
 * currently signed-in Gmail user using Google Identity Services (`prompt: 'none'`).
 * Never opens a pop-up window and never persists tokens to disk.
 */
export function restoreDriveAccessSilently(options?: { force?: boolean }): Promise<string | null> {
  if (typeof window === 'undefined') {
    return Promise.resolve(null);
  }
  const currentUser = auth.currentUser;
  if (!currentUser || !currentUser.uid) {
    return Promise.resolve(null);
  }

  const existingToken = getDriveAccessToken();
  if (existingToken && !options?.force) {
    return Promise.resolve(existingToken);
  }

  const targetUid = currentUser.uid;
  const targetEmail = currentUser.email || undefined;

  if (
    !options?.force &&
    silentAttemptedUid === targetUid &&
    silentRestoreNeedsUserActionUid === targetUid
  ) {
    return Promise.resolve(null);
  }

  if (inFlightSilentDrivePromise) {
    return inFlightSilentDrivePromise;
  }

  const clientId = firebaseConfig.oAuthClientId;
  if (!clientId) {
    silentAttemptedUid = targetUid;
    silentRestoreNeedsUserActionUid = targetUid;
    notifyDriveAuthListeners();
    return Promise.resolve(null);
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return Promise.resolve(null);
  }

  isRestoringDriveAccess = true;
  notifyDriveAuthListeners();

  const run = (async (): Promise<string | null> => {
    try {
      const googleGlobal = await loadGoogleIdentityServices();
      const oauth2 = googleGlobal?.accounts?.oauth2;
      if (!oauth2?.initTokenClient || auth.currentUser?.uid !== targetUid) {
        silentAttemptedUid = targetUid;
        silentRestoreNeedsUserActionUid = targetUid;
        return null;
      }

      return await new Promise<string | null>((resolve) => {
        let settled = false;
        const finish = (token: string | null) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timeoutId);
          resolve(token);
        };

        const timeoutId = window.setTimeout(() => {
          silentAttemptedUid = targetUid;
          silentRestoreNeedsUserActionUid = targetUid;
          finish(null);
        }, 7000);

        try {
          const client = oauth2.initTokenClient({
            client_id: clientId,
            scope: WORKSPACE_SCOPES.join(' '),
            ...(targetEmail ? { hint: targetEmail } : {}),
            prompt: 'none',
            callback: (response: GoogleTokenResponse) => {
              if (auth.currentUser?.uid !== targetUid) {
                finish(null);
                return;
              }
              const hasDriveScope = oauth2.hasGrantedAllScopes
                ? oauth2.hasGrantedAllScopes(response, WORKSPACE_SCOPES[0])
                : !response.scope || response.scope.includes(WORKSPACE_SCOPES[0]);

              if (response?.access_token && !response.error && hasDriveScope) {
                const expiresSec = Number(response.expires_in || 3600);
                setDriveAccessTokenInMemory(response.access_token, targetUid, expiresSec);
                finish(response.access_token);
                return;
              }

              silentAttemptedUid = targetUid;
              silentRestoreNeedsUserActionUid = targetUid;
              finish(null);
            },
            error_callback: () => {
              silentAttemptedUid = targetUid;
              silentRestoreNeedsUserActionUid = targetUid;
              finish(null);
            },
          });

          client.requestAccessToken({
            prompt: 'none',
            ...(targetEmail ? { hint: targetEmail } : {}),
          });
        } catch {
          silentAttemptedUid = targetUid;
          silentRestoreNeedsUserActionUid = targetUid;
          finish(null);
        }
      });
    } finally {
      isRestoringDriveAccess = false;
      inFlightSilentDrivePromise = null;
      notifyDriveAuthListeners();
    }
  })();

  inFlightSilentDrivePromise = run;
  return run;
}

async function verifyTokenHasDriveScope(accessToken: string, uid: string): Promise<void> {
  try {
    const res = await fetch(
      `https://www.googleapis.com/oauth2/v3/tokeninfo?access_token=${encodeURIComponent(accessToken)}`
    );
    if (!res.ok) return;
    const data = (await res.json()) as { scope?: string };
    const scopes = typeof data.scope === 'string' ? data.scope.split(/\s+/) : [];
    if (!scopes.includes(WORKSPACE_SCOPES[0])) {
      if (auth.currentUser?.uid === uid && cachedDriveAccessToken === accessToken) {
        clearDriveAccessToken();
        silentRestoreNeedsUserActionUid = uid;
        notifyDriveAuthListeners();
      }
    }
  } catch {
    // Ignore transient network failures during background scope verification
  }
}

if (typeof window !== 'undefined') {
  onAuthStateChanged(auth, (currentUser) => {
    if (!currentUser) {
      silentAttemptedUid = null;
      silentRestoreNeedsUserActionUid = null;
      clearDriveAccessToken();
      return;
    }
    if (!isSigningInWithGoogle && cachedDriveTokenUid && cachedDriveTokenUid !== currentUser.uid) {
      silentAttemptedUid = null;
      silentRestoreNeedsUserActionUid = null;
      clearDriveAccessToken();
    }
    // Automatically restore Google Drive OAuth access silently on refresh/boot when already signed in with Gmail
    if (!isSigningInWithGoogle && !getDriveAccessToken()) {
      void restoreDriveAccessSilently();
    }
  });

  const handleDriveResume = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const uid = auth.currentUser?.uid;
    if (uid && !isSigningInWithGoogle && !getDriveAccessToken() && silentRestoreNeedsUserActionUid !== uid) {
      void restoreDriveAccessSilently({ force: true });
    }
  };
  window.addEventListener('online', handleDriveResume);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleDriveResume);
  }
}

/**
 * Sign in with Google (Gmail) and automatically connect Google Drive file access in memory.
 */
export function signInWithGoogle(): Promise<User> {
  if (inFlightGoogleSignInPromise) {
    return inFlightGoogleSignInPromise;
  }

  isSigningInWithGoogle = true;
  const run = (async () => {
    try {
      const result = await signInWithPopup(auth, googleProvider);
      const credential = GoogleAuthProvider.credentialFromResult(result);
      silentAttemptedUid = null;
      silentRestoreNeedsUserActionUid = null;
      if (credential?.accessToken) {
        setDriveAccessTokenInMemory(credential.accessToken, result.user.uid, 3300);
        void verifyTokenHasDriveScope(credential.accessToken, result.user.uid);
      } else {
        clearDriveAccessToken();
        void restoreDriveAccessSilently({ force: true });
      }
      return result.user;
    } catch (error: unknown) {
      if (isPopupCancelledError(error)) {
        console.info('Google sign-in popup was closed or cancelled.');
      } else if (isPopupBlockedError(error)) {
        console.warn('Google sign-in popup was blocked by the browser.');
      } else {
        console.error('Google sign in error:', error);
      }
      throw error;
    } finally {
      isSigningInWithGoogle = false;
      inFlightGoogleSignInPromise = null;
    }
  })();

  inFlightGoogleSignInPromise = run;
  return run;
}

/**
 * Prompts Google OAuth popup (must be called from a user gesture) to obtain/refresh
 * an in-memory Google Drive access token for Saved Media sync.
 */
export function connectGoogleDrive(): Promise<{ user: User; accessToken: string }> {
  if (inFlightDriveConnectPromise) {
    return inFlightDriveConnectPromise;
  }

  isSigningInWithGoogle = true;
  const provider = new GoogleAuthProvider();
  WORKSPACE_SCOPES.forEach((scope) => provider.addScope(scope));
  const currentEmail = auth.currentUser?.email;
  provider.setCustomParameters({
    include_granted_scopes: 'true',
    ...(currentEmail ? { login_hint: currentEmail } : { prompt: 'select_account' }),
  });

  const run = (async () => {
    try {
      const result = await signInWithPopup(auth, provider);
      const credential = GoogleAuthProvider.credentialFromResult(result);
      if (!credential?.accessToken) {
        throw new Error(
          'Google Drive permission was not granted. Please allow Google Drive access and try again.'
        );
      }

      setDriveAccessTokenInMemory(credential.accessToken, result.user.uid, 3300);
      return { user: result.user, accessToken: credential.accessToken };
    } catch (error: unknown) {
      if (isPopupCancelledError(error)) {
        console.info('Google Drive connection popup was closed or cancelled.');
      } else if (isPopupBlockedError(error)) {
        console.warn('Google Drive connection popup was blocked by the browser.');
      } else {
        console.error('Google Drive connection error:', error);
      }
      throw error;
    } finally {
      isSigningInWithGoogle = false;
      inFlightDriveConnectPromise = null;
    }
  })();

  inFlightDriveConnectPromise = run;
  return run;
}

/**
 * Sign out current user
 */
export async function logoutUser(): Promise<void> {
  clearDriveAccessToken();
  await signOut(auth);
}

export {
  collection,
  doc,
  setDoc,
  updateDoc,
  getDocs,
  getDocsFromServer,
  getDoc,
  getDocFromServer,
  deleteDoc,
  onSnapshot,
  writeBatch,
  query,
  where,
  limit,
  onAuthStateChanged,
  storageRef,
  uploadBytesResumable,
  getDownloadURL,
  deleteObject,
};
export type { User };
