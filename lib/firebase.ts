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
let cachedDriveAccessToken: string | null = null;
let cachedDriveTokenUid: string | null = null;
let isSigningInWithGoogle = false;
let inFlightGoogleSignInPromise: Promise<User> | null = null;
let inFlightDriveConnectPromise: Promise<{ user: User; accessToken: string }> | null = null;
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

export function getDriveAccessToken(): string | null {
  const currentUid = auth.currentUser?.uid ?? null;
  if (!cachedDriveAccessToken || !currentUid || cachedDriveTokenUid !== currentUid) {
    return null;
  }
  return cachedDriveAccessToken;
}

export function hasDriveAccessToken(): boolean {
  return Boolean(getDriveAccessToken());
}

export function clearDriveAccessToken(): void {
  if (cachedDriveAccessToken !== null || cachedDriveTokenUid !== null) {
    cachedDriveAccessToken = null;
    cachedDriveTokenUid = null;
    notifyDriveAuthListeners();
  }
}

if (typeof window !== 'undefined') {
  onAuthStateChanged(auth, (currentUser) => {
    if (!currentUser) {
      clearDriveAccessToken();
      return;
    }
    if (!isSigningInWithGoogle && cachedDriveTokenUid && cachedDriveTokenUid !== currentUser.uid) {
      clearDriveAccessToken();
    }
  });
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
      if (credential?.accessToken) {
        cachedDriveAccessToken = credential.accessToken;
        cachedDriveTokenUid = result.user.uid;
      } else {
        cachedDriveAccessToken = null;
        cachedDriveTokenUid = null;
      }
      notifyDriveAuthListeners();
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
 * an in-memory Google Drive access token for Study Notes media sync.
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

      cachedDriveAccessToken = credential.accessToken;
      cachedDriveTokenUid = result.user.uid;
      notifyDriveAuthListeners();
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
