import { clearDriveAccessToken } from './firebase';

export const DRIVE_PATH_PREFIX = 'gdrive://';
const LIFEOS_DRIVE_FOLDER_NAME = 'Life OS Study Media';
const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
const INITIAL_UPLOAD_TIMEOUT_MS = 15000;
const MID_UPLOAD_STALL_TIMEOUT_MS = 30000;

export class DriveAuthError extends Error {
  constructor(
    message = 'Google Drive session expired or permission is missing. Please reconnect Google Drive.'
  ) {
    super(message);
    this.name = 'DriveAuthError';
  }
}

export class DriveUploadCancelledError extends Error {
  constructor(message = 'Upload cancelled.') {
    super(message);
    this.name = 'DriveUploadCancelledError';
  }
}

export function isDriveAttachmentPath(storagePath?: string): boolean {
  return Boolean(storagePath && storagePath.startsWith(DRIVE_PATH_PREFIX));
}

export function extractDriveFileId(storagePath: string): string {
  return storagePath.startsWith(DRIVE_PATH_PREFIX)
    ? storagePath.slice(DRIVE_PATH_PREFIX.length)
    : storagePath;
}

export function buildDriveStoragePath(fileId: string): string {
  return `${DRIVE_PATH_PREFIX}${fileId}`;
}

export function buildDriveViewUrl(fileId: string): string {
  return `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`;
}

// Cache folder ID in memory only for the active Drive session.
let cachedFolderId: string | null = null;
let cachedFolderTokenPrefix: string | null = null;

async function parseDriveErrorMessage(res: Response): Promise<{ reason: string; message: string }> {
  try {
    const json = (await res.json()) as {
      error?: {
        message?: string;
        errors?: Array<{ reason?: string; message?: string }>;
      };
    };
    const reason = json?.error?.errors?.[0]?.reason || '';
    const message = json?.error?.message || res.statusText || 'Google Drive request failed';
    return { reason, message };
  } catch {
    return { reason: '', message: res.statusText || `HTTP ${res.status}` };
  }
}

function handleDriveStatusError(status: number, reason: string, message: string): never {
  if (
    status === 401 ||
    reason === 'authError' ||
    reason === 'insufficientPermissions' ||
    message.toLowerCase().includes('insufficient authentication scopes')
  ) {
    clearDriveAccessToken();
    cachedFolderId = null;
    cachedFolderTokenPrefix = null;
    throw new DriveAuthError(
      'Google Drive session expired or needs permission. Tap Connect Google Drive and try again.'
    );
  }
  if (reason === 'storageQuotaExceeded' || reason === 'quotaExceeded') {
    throw new Error('Your Google Drive storage is full.');
  }
  if (status === 403) {
    throw new Error(
      `Google Drive denied access (${reason || 'forbidden'}). Try reconnecting Google Drive.`
    );
  }
  throw new Error(message || `Google Drive error (${status}).`);
}

export async function ensureLifeOSDriveFolder(
  accessToken: string,
  signal?: AbortSignal
): Promise<string> {
  const tokenPrefix = accessToken.slice(0, 16);
  if (cachedFolderId && cachedFolderTokenPrefix === tokenPrefix) {
    return cachedFolderId;
  }

  const query = `name='${LIFEOS_DRIVE_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const searchUrl = `${DRIVE_FILES_API}?q=${encodeURIComponent(query)}&fields=files(id,name)&pageSize=5&spaces=drive`;

  const searchRes = await fetch(searchUrl, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
    signal,
  });

  if (!searchRes.ok) {
    const { reason, message } = await parseDriveErrorMessage(searchRes);
    handleDriveStatusError(searchRes.status, reason, message);
  }

  const searchJson = (await searchRes.json()) as {
    files?: Array<{ id?: string; name?: string }>;
  };
  const existingId = searchJson.files?.find((f) => f.id)?.id;
  if (existingId) {
    cachedFolderId = existingId;
    cachedFolderTokenPrefix = tokenPrefix;
    return existingId;
  }

  const createRes = await fetch(`${DRIVE_FILES_API}?fields=id`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
    },
    body: JSON.stringify({
      name: LIFEOS_DRIVE_FOLDER_NAME,
      mimeType: 'application/vnd.google-apps.folder',
      description: 'Study images, documents, and videos synced from Life OS.',
    }),
    signal,
  });

  if (!createRes.ok) {
    const { reason, message } = await parseDriveErrorMessage(createRes);
    handleDriveStatusError(createRes.status, reason, message);
  }

  const created = (await createRes.json()) as { id?: string };
  if (!created.id) {
    throw new Error('Could not create the Life OS Study Media folder in Google Drive.');
  }
  cachedFolderId = created.id;
  cachedFolderTokenPrefix = tokenPrefix;
  return created.id;
}

export interface DriveUploadResult {
  fileId: string;
  webViewLink: string;
}

export async function uploadFileToGoogleDrive(
  accessToken: string,
  file: Blob,
  options: {
    fileName: string;
    mimeType: string;
    noteId: string;
    onProgress?: (pct: number) => void;
    signal?: AbortSignal;
  }
): Promise<DriveUploadResult> {
  if (options.signal?.aborted) {
    throw new DriveUploadCancelledError();
  }

  let folderId: string | undefined;
  try {
    folderId = await ensureLifeOSDriveFolder(accessToken, options.signal);
  } catch (err) {
    if (options.signal?.aborted) throw new DriveUploadCancelledError();
    if (err instanceof DriveAuthError) throw err;
    // If folder creation failed transiently, rethrow for clean feedback
    throw err;
  }

  const initiateSession = async (parentId?: string): Promise<string> => {
    const res = await fetch(
      `${DRIVE_UPLOAD_API}?uploadType=resumable&fields=id,name,mimeType,size,webViewLink`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': options.mimeType,
          'X-Upload-Content-Length': String(file.size),
        },
        body: JSON.stringify({
          name: options.fileName,
          mimeType: options.mimeType,
          ...(parentId ? { parents: [parentId] } : {}),
          description: `Uploaded from Life OS Study Note (${options.noteId})`,
        }),
        signal: options.signal,
      }
    );

    if (!res.ok) {
      const { reason, message } = await parseDriveErrorMessage(res);
      if (res.status === 404 && parentId) {
        cachedFolderId = null;
        cachedFolderTokenPrefix = null;
        const freshFolderId = await ensureLifeOSDriveFolder(accessToken, options.signal);
        return initiateSession(freshFolderId);
      }
      handleDriveStatusError(res.status, reason, message);
    }

    const uploadUrl = res.headers.get('Location');
    if (!uploadUrl) {
      throw new Error('Google Drive did not return a resumable upload location.');
    }
    return uploadUrl;
  };

  const uploadUrl = await initiateSession(folderId);

  return new Promise<DriveUploadResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new DriveUploadCancelledError());
      return;
    }

    const xhr = new XMLHttpRequest();
    let settled = false;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;

    const clearStallTimer = () => {
      if (stallTimer !== null) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };

    const armStallTimer = (delayMs: number) => {
      clearStallTimer();
      stallTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          xhr.abort();
        } catch {}
        reject(new Error('Google Drive upload timed out. Check your connection and try again.'));
      }, delayMs);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        xhr.abort();
      } catch {}
      reject(new DriveUploadCancelledError());
    };

    const cleanup = () => {
      clearStallTimer();
      options.signal?.removeEventListener('abort', onAbort);
    };

    options.signal?.addEventListener('abort', onAbort, { once: true });
    xhr.open('PUT', uploadUrl, true);
    xhr.setRequestHeader('Content-Type', options.mimeType);

    armStallTimer(INITIAL_UPLOAD_TIMEOUT_MS);

    xhr.upload.onprogress = (ev) => {
      if (settled) return;
      if (ev.loaded > 0) {
        armStallTimer(MID_UPLOAD_STALL_TIMEOUT_MS);
      }
      if (ev.lengthComputable && ev.total > 0) {
        const pct = Math.min(99, Math.round((ev.loaded / ev.total) * 100));
        options.onProgress?.(pct);
      }
    };

    xhr.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Network error while uploading to Google Drive.'));
    };

    xhr.onabort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DriveUploadCancelledError());
    };

    xhr.onload = () => {
      if (settled) return;
      settled = true;
      cleanup();

      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const payload = JSON.parse(xhr.responseText || '{}') as {
            id?: string;
            webViewLink?: string;
          };
          if (!payload.id) {
            reject(new Error('Google Drive upload finished without a file ID.'));
            return;
          }
          options.onProgress?.(100);
          resolve({
            fileId: payload.id,
            webViewLink: payload.webViewLink || buildDriveViewUrl(payload.id),
          });
        } catch {
          reject(new Error('Unexpected response from Google Drive after upload.'));
        }
        return;
      }

      if (xhr.status === 401) {
        clearDriveAccessToken();
        reject(new DriveAuthError());
        return;
      }

      reject(new Error(`Google Drive upload failed (HTTP ${xhr.status}).`));
    };

    xhr.send(file);
  });
}

export async function fetchDriveFileBlob(
  accessToken: string,
  fileId: string,
  signal?: AbortSignal
): Promise<Blob> {
  const res = await fetch(`${DRIVE_FILES_API}/${encodeURIComponent(fileId)}?alt=media`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
    signal,
  });

  if (!res.ok) {
    if (res.status === 404) {
      throw new Error('This file was deleted or moved in Google Drive.');
    }
    const { reason, message } = await parseDriveErrorMessage(res);
    handleDriveStatusError(res.status, reason, message);
  }

  return res.blob();
}

export async function deleteDriveFile(accessToken: string, fileId: string): Promise<void> {
  const res = await fetch(`${DRIVE_FILES_API}/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (res.status === 404 || res.status === 204 || res.ok) {
    return;
  }

  const { reason, message } = await parseDriveErrorMessage(res);
  handleDriveStatusError(res.status, reason, message);
}
