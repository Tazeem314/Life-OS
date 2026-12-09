const DB_NAME = 'lifeos_study_media_v1';
const DB_VERSION = 1;
const STORE_NAME = 'attachments';

export const LOCAL_IDB_PREFIX = 'local-idb://';

interface LocalStudyMediaRecord {
  id: string;
  blob: Blob;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  savedAt: string;
}

export function isLocalStudyAttachmentPath(storagePath?: string): boolean {
  return Boolean(storagePath && storagePath.startsWith(LOCAL_IDB_PREFIX));
}

export function extractLocalStudyMediaId(storagePath: string): string {
  if (storagePath.startsWith(LOCAL_IDB_PREFIX)) {
    return storagePath.slice(LOCAL_IDB_PREFIX.length);
  }
  if (storagePath.startsWith('gdrive://')) {
    return `gdrive_${storagePath.slice('gdrive://'.length)}`;
  }
  return storagePath;
}

export function isIndexedDBSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
}

function openMediaDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!isIndexedDBSupported()) {
      reject(new Error('Browser local media storage (IndexedDB) is not available on this device.'));
      return;
    }

    const request = window.indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error || new Error('Could not open local media storage.'));
    request.onblocked = () =>
      reject(new Error('Local media storage is busy. Please close other tabs and try again.'));
  });
}

export async function saveLocalStudyMedia(
  id: string,
  file: Blob,
  meta: { fileName: string; mimeType: string; sizeBytes: number }
): Promise<string> {
  const db = await openMediaDB();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const record: LocalStudyMediaRecord = {
        id,
        blob: file,
        fileName: meta.fileName,
        mimeType: meta.mimeType,
        sizeBytes: meta.sizeBytes,
        savedAt: new Date().toISOString(),
      };
      const req = store.put(record);
      req.onerror = () => {
        const err = req.error;
        if (err && err.name === 'QuotaExceededError') {
          reject(
            new Error(
              'Not enough browser storage space on this device to save this file. Try a smaller video or free up space.'
            )
          );
          return;
        }
        reject(err || new Error('Failed to store file on this device.'));
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => {
        const err = tx.error;
        if (err && err.name === 'QuotaExceededError') {
          reject(
            new Error(
              'Not enough browser storage space on this device to save this file. Try a smaller video or free up space.'
            )
          );
          return;
        }
        reject(err || new Error('Saving file to device storage was cancelled.'));
      };
    });
    return `${LOCAL_IDB_PREFIX}${id}`;
  } finally {
    db.close();
  }
}

export async function cacheDriveMediaBlob(
  storagePath: string,
  file: Blob,
  meta: { fileName: string; mimeType: string; sizeBytes: number }
): Promise<void> {
  if (!isIndexedDBSupported() || !storagePath.startsWith('gdrive://')) return;
  try {
    const cacheId = extractLocalStudyMediaId(storagePath);
    await saveLocalStudyMedia(cacheId, file, meta);
  } catch {
    // Best-effort cache; ignore browser storage quota limits
  }
}

export async function getLocalStudyMediaBlob(storagePathOrId: string): Promise<Blob | null> {
  if (!isIndexedDBSupported()) return null;
  const id = extractLocalStudyMediaId(storagePathOrId);
  if (!id) return null;

  try {
    const db = await openMediaDB();
    try {
      return await new Promise<Blob | null>((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(id);
        req.onsuccess = () => {
          const rec = req.result as LocalStudyMediaRecord | undefined;
          resolve(rec?.blob ?? null);
        };
        req.onerror = () => resolve(null);
      });
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export async function deleteLocalStudyMedia(storagePathOrId: string): Promise<void> {
  if (!isIndexedDBSupported()) return;
  const id = extractLocalStudyMediaId(storagePathOrId);
  if (!id) return;

  try {
    const db = await openMediaDB();
    try {
      await new Promise<void>((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        store.delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
    } finally {
      db.close();
    }
  } catch {
    // Best-effort cleanup
  }
}
