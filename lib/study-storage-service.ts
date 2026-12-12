import {
  storage,
  storageRef,
  uploadBytesResumable,
  getDownloadURL,
  deleteObject,
  getDriveAccessToken,
  restoreDriveAccessSilently,
} from './firebase';
import { StudyAttachmentKind, StudyNoteAttachment } from './study-types';
import {
  saveLocalStudyMedia,
  deleteLocalStudyMedia,
  getLocalStudyMediaBlob,
  cacheDriveMediaBlob,
  isLocalStudyAttachmentPath,
  isIndexedDBSupported,
} from './study-local-media';
import {
  buildDriveStoragePath,
  deleteDriveFile,
  DriveAuthError,
  DriveUploadCancelledError,
  extractDriveFileId,
  isDriveAttachmentPath,
  uploadFileToGoogleDrive,
} from './study-drive-service';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024; // 50 MB (Firebase Storage rule limit)
export const MAX_LOCAL_VIDEO_BYTES = 150 * 1024 * 1024; // 150 MB (Google Drive / device-local limit)

const INITIAL_STALL_TIMEOUT_MS = 8000;
const MID_UPLOAD_STALL_TIMEOUT_MS = 20000;
const BUCKET_PROBE_TIMEOUT_MS = 3500;
const BUCKET_COOLDOWN_MS = 15 * 60 * 1000;
const BUCKET_COOLDOWN_KEY = 'lifeos_cloud_storage_cooldown_v1';

const FRIENDLY_BUCKET_UNAVAILABLE =
  'Cloud media sync is not enabled yet, so this file was saved directly on this device.';
const FRIENDLY_PERMISSION_UNAVAILABLE =
  'Cloud media permissions are not active yet, so this file was saved directly on this device.';
const FRIENDLY_NETWORK_UNAVAILABLE =
  'Cloud upload could not be reached right now, so this file was saved directly on this device.';
const FRIENDLY_QUOTA_UNAVAILABLE =
  'Cloud media storage is full, so this file was saved directly on this device.';

let cloudStorageUnavailableUntil = 0;
let lastCloudUnavailableReason = '';

function readCachedCloudCooldown(): { until: number; reason: string } | null {
  const now = Date.now();
  if (cloudStorageUnavailableUntil > now) {
    return {
      until: cloudStorageUnavailableUntil,
      reason: lastCloudUnavailableReason || FRIENDLY_BUCKET_UNAVAILABLE,
    };
  }
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(BUCKET_COOLDOWN_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { until?: number; reason?: string };
    if (typeof parsed.until === 'number' && parsed.until > now) {
      cloudStorageUnavailableUntil = parsed.until;
      lastCloudUnavailableReason = parsed.reason || FRIENDLY_BUCKET_UNAVAILABLE;
      return { until: cloudStorageUnavailableUntil, reason: lastCloudUnavailableReason };
    }
    window.sessionStorage.removeItem(BUCKET_COOLDOWN_KEY);
  } catch {
    // Ignore storage access restrictions
  }
  return null;
}

function setCloudCooldown(reason: string): void {
  const until = Date.now() + BUCKET_COOLDOWN_MS;
  cloudStorageUnavailableUntil = until;
  lastCloudUnavailableReason = reason;
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(BUCKET_COOLDOWN_KEY, JSON.stringify({ until, reason }));
  } catch {
    // Ignore storage access restrictions
  }
}

/**
 * Lightweight pre-flight check to detect an unprovisioned Firebase Storage bucket (HTTP 404)
 * before invoking uploadBytesResumable, avoiding slow retries and noisy `(storage/unknown)` SDK errors.
 * Note: An existing private bucket returns HTTP 401/403 (NOT 404), which returns `true`.
 */
async function probeCloudBucketAvailability(signal?: AbortSignal): Promise<'available' | 'missing' | 'unknown'> {
  const bucket = storage.app.options.storageBucket;
  if (!bucket || typeof fetch === 'undefined') return 'missing';

  const probeController = new AbortController();
  const timer = setTimeout(() => probeController.abort(), BUCKET_PROBE_TIMEOUT_MS);
  const onUserAbort = () => probeController.abort();
  signal?.addEventListener('abort', onUserAbort, { once: true });

  try {
    const res = await fetch(
      `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(bucket)}/o?maxResults=1`,
      { method: 'GET', signal: probeController.signal }
    );
    if (res.status === 404) return 'missing';
    if (res.status === 200 || res.status === 401 || res.status === 403) return 'available';
    return 'unknown';
  } catch {
    if (signal?.aborted) {
      throw new UploadCancelledError();
    }
    return 'unknown';
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onUserAbort);
  }
}

const ALLOWED_IMAGE_EXT = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.bmp',
  '.avif',
  '.heic',
  '.heif',
]);

const ALLOWED_DOCUMENT_MIME = new Set([
  'application/pdf',
  'text/plain',
  'text/markdown',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);

const ALLOWED_DOCUMENT_EXT = new Set([
  '.pdf',
  '.txt',
  '.md',
  '.doc',
  '.docx',
  '.ppt',
  '.pptx',
]);

const ALLOWED_VIDEO_EXT = new Set([
  '.mp4',
  '.webm',
  '.mov',
  '.m4v',
  '.3gp',
  '.3g2',
  '.mkv',
  '.avi',
  '.ogv',
  '.ogg',
  '.mpeg',
  '.mpg',
  '.ts',
  '.mts',
  '.wmv',
  '.flv',
]);

const EXT_TO_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.3gp': 'video/3gpp',
  '.3g2': 'video/3gpp2',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.ogv': 'video/ogg',
  '.ogg': 'video/ogg',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export class UploadCancelledError extends Error {
  constructor(message = 'Upload cancelled.') {
    super(message);
    this.name = 'UploadCancelledError';
  }
}

export interface UploadStudyAttachmentOptions {
  onProgress?: (pct: number, stage: 'drive' | 'cloud' | 'local') => void;
  signal?: AbortSignal;
}

export interface UploadStudyAttachmentResult {
  attachment: StudyNoteAttachment;
  fallbackReason?: string;
  needsDriveConnect?: boolean;
}

function getFileExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx).toLowerCase() : '';
}

function resolveMimeType(file: File, kind: StudyAttachmentKind): string {
  if (file.type && file.type.trim().length > 0) {
    return file.type.trim();
  }
  const ext = getFileExtension(file.name);
  if (ext && EXT_TO_MIME[ext]) {
    return EXT_TO_MIME[ext];
  }
  if (kind === 'video') return 'video/mp4';
  if (kind === 'image') return 'image/jpeg';
  return 'application/octet-stream';
}

export function validateStudyAttachmentFile(
  file: File,
  expectedKind: StudyAttachmentKind
): string | null {
  if (!file) return 'No file selected.';
  if (file.size === 0) return `"${file.name}" appears to be empty (0 bytes).`;

  const ext = getFileExtension(file.name);
  const mime = (file.type || '').toLowerCase();

  if (expectedKind === 'image') {
    const isSupportedImage = mime.startsWith('image/') || ALLOWED_IMAGE_EXT.has(ext);
    if (!isSupportedImage) {
      return `Unsupported image type "${file.name}". Allowed: JPG, PNG, WebP, GIF, HEIC.`;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      return `"${file.name}" exceeds the 10 MB image limit.`;
    }
    return null;
  }

  if (expectedKind === 'document') {
    const isSupportedDoc = ALLOWED_DOCUMENT_MIME.has(mime) || ALLOWED_DOCUMENT_EXT.has(ext);
    if (!isSupportedDoc) {
      return `Unsupported document "${file.name}". Allowed: PDF, TXT, MD, DOC, DOCX, PPT, PPTX.`;
    }
    if (file.size > MAX_DOCUMENT_BYTES) {
      return `"${file.name}" exceeds the 20 MB document limit.`;
    }
    return null;
  }

  if (expectedKind === 'video') {
    // Some Android/iOS gallery pickers omit file.type or file extension for picked videos
    const isSupportedVideo =
      mime.startsWith('video/') ||
      ALLOWED_VIDEO_EXT.has(ext) ||
      (mime === '' && ext === '');
    if (!isSupportedVideo) {
      return `Unsupported video "${file.name}". Try MP4, WebM, MOV, 3GP, MKV, M4V, or paste a Video URL link.`;
    }
    if (file.size > MAX_LOCAL_VIDEO_BYTES) {
      return `"${file.name}" exceeds the 150 MB video upload limit. Consider using a video URL link instead.`;
    }
    return null;
  }

  return 'Invalid attachment category.';
}

function classifyCloudFailure(error: unknown): {
  reason: string;
  markBucketCooldown: boolean;
} {
  const err = error as {
    code?: string;
    message?: string;
    serverResponse?: string;
    customData?: { serverResponse?: string };
  } | null;
  const code = err?.code || '';
  const serverResp = err?.customData?.serverResponse || err?.serverResponse || '';
  const msg = `${err?.message || ''} ${serverResp}`.toLowerCase();

  if (
    code === 'storage/bucket-not-found' ||
    code === 'storage/project-not-found' ||
    msg.includes('404') ||
    msg.includes('not found') ||
    msg.includes('does not exist')
  ) {
    return {
      reason: FRIENDLY_BUCKET_UNAVAILABLE,
      markBucketCooldown: true,
    };
  }
  if (code === 'storage/unauthorized' || code === 'storage/unauthenticated') {
    return {
      reason: FRIENDLY_PERMISSION_UNAVAILABLE,
      markBucketCooldown: true,
    };
  }
  if (code === 'storage/quota-exceeded') {
    return {
      reason: FRIENDLY_QUOTA_UNAVAILABLE,
      markBucketCooldown: true,
    };
  }
  if (
    code === 'storage/unknown' ||
    msg.includes('cors') ||
    msg.includes('preflight') ||
    msg.includes('error payload')
  ) {
    // Firebase Web SDK v12 reports missing-bucket 404s and CORS preflight blocks as `storage/unknown`.
    return {
      reason: FRIENDLY_BUCKET_UNAVAILABLE,
      markBucketCooldown: true,
    };
  }
  if (
    code === 'storage/retry-limit-exceeded' ||
    msg.includes('timed out') ||
    msg.includes('stalled')
  ) {
    return {
      reason: FRIENDLY_NETWORK_UNAVAILABLE,
      markBucketCooldown: true,
    };
  }
  return {
    reason: FRIENDLY_NETWORK_UNAVAILABLE,
    markBucketCooldown: false,
  };
}

function uploadToFirebaseStorageWithGuard(
  storagePath: string,
  file: File,
  contentType: string,
  onProgress?: (pct: number) => void,
  signal?: AbortSignal
): Promise<string> {
  const fileRef = storageRef(storage, storagePath);

  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UploadCancelledError());
      return;
    }

    let settled = false;
    let sawProgressBytes = false;
    let cancelledByUser = false;
    let timedOut = false;

    const task = uploadBytesResumable(fileRef, file, { contentType });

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
        timedOut = true;
        try {
          task.cancel();
        } catch {}
        finishReject(new Error('Cloud Storage upload stalled and timed out.'));
      }, delayMs);
    };

    const onAbort = () => {
      if (settled) return;
      cancelledByUser = true;
      clearStallTimer();
      try {
        task.cancel();
      } catch {}
      finishReject(new UploadCancelledError());
    };

    const cleanup = () => {
      clearStallTimer();
      signal?.removeEventListener('abort', onAbort);
    };

    const finishResolve = (url: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(url);
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    armStallTimer(INITIAL_STALL_TIMEOUT_MS);

    task.on(
      'state_changed',
      (snapshot) => {
        if (settled) return;
        if (snapshot.bytesTransferred > 0) {
          sawProgressBytes = true;
          armStallTimer(MID_UPLOAD_STALL_TIMEOUT_MS);
        }
        if (onProgress && snapshot.totalBytes > 0) {
          onProgress(Math.min(99, Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100)));
        }
      },
      (error) => {
        if (settled) return;
        if (cancelledByUser || signal?.aborted) {
          finishReject(new UploadCancelledError());
          return;
        }
        if (timedOut) {
          finishReject(new Error('Cloud Storage upload stalled and timed out.'));
          return;
        }
        const err = error as Error & { code?: string };
        if (err?.code === 'storage/canceled' && !sawProgressBytes) {
          finishReject(new Error('Cloud Storage upload did not start before timing out.'));
          return;
        }
        finishReject(err || new Error('Failed to upload attachment to Firebase Storage.'));
      },
      async () => {
        if (settled) return;
        clearStallTimer();
        try {
          const url = await getDownloadURL(task.snapshot.ref);
          onProgress?.(100);
          finishResolve(url);
        } catch (err: unknown) {
          finishReject(
            err instanceof Error ? err : new Error('Could not obtain uploaded file URL.')
          );
        }
      }
    );
  });
}

async function saveAttachmentLocally(
  attachmentId: string,
  file: File,
  kind: StudyAttachmentKind,
  mimeType: string,
  fallbackReason: string,
  onProgress?: (pct: number, stage: 'drive' | 'cloud' | 'local') => void,
  signal?: AbortSignal,
  needsDriveConnect = false
): Promise<UploadStudyAttachmentResult> {
  if (signal?.aborted) {
    throw new UploadCancelledError();
  }
  if (!isIndexedDBSupported()) {
    throw new Error(
      `${fallbackReason} Local browser storage is also unavailable on this device.`
    );
  }

  onProgress?.(35, 'local');
  const localPath = await saveLocalStudyMedia(attachmentId, file, {
    fileName: file.name || `${kind}_${attachmentId}`,
    mimeType,
    sizeBytes: file.size,
  });

  if (signal?.aborted) {
    await deleteLocalStudyMedia(localPath);
    throw new UploadCancelledError();
  }

  onProgress?.(100, 'local');

  return {
    attachment: {
      id: attachmentId,
      kind,
      fileName: file.name || `${kind}_${attachmentId}`,
      mimeType,
      sizeBytes: file.size,
      storagePath: localPath,
      downloadUrl: '',
      storageLocation: 'local',
      uploadedAt: new Date().toISOString(),
    },
    fallbackReason,
    needsDriveConnect,
  };
}

/**
 * Uploads a Study Note attachment (image, document, or video).
 * Priority order:
 * 1. Google Drive (when signed in with an active Drive access token — 15 GB free, up to 150 MB videos).
 * 2. Firebase Cloud Storage (if a bucket is explicitly configured/available and <= 50 MB).
 * 3. Browser IndexedDB local fallback so files remain usable immediately across reloads on this device.
 */
export async function uploadStudyAttachmentDetailed(
  userId: string | undefined | null,
  noteId: string,
  file: File,
  kind: StudyAttachmentKind,
  options?: UploadStudyAttachmentOptions
): Promise<UploadStudyAttachmentResult> {
  const validationError = validateStudyAttachmentFile(file, kind);
  if (validationError) {
    throw new Error(validationError);
  }

  const onProgress = options?.onProgress;
  const signal = options?.signal;
  if (signal?.aborted) {
    throw new UploadCancelledError();
  }

  const attachmentId = `att_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  const mimeType = resolveMimeType(file, kind);
  const displayName = file.name || `${kind}_${attachmentId}`;
  const safeName = displayName.replace(/[^a-zA-Z0-9._-]/g, '_');

  // Guest mode -> store directly on this device
  if (!userId) {
    return saveAttachmentLocally(
      attachmentId,
      file,
      kind,
      mimeType,
      'Saved on this device (Guest mode).',
      onProgress,
      signal,
      false
    );
  }

  // Offline -> store directly on this device
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return saveAttachmentLocally(
      attachmentId,
      file,
      kind,
      mimeType,
      'Saved on this device (currently offline).',
      onProgress,
      signal,
      false
    );
  }

  // 1. Primary cloud sync: Google Drive (silently restoring session token if needed)
  let driveAccessToken = getDriveAccessToken();
  if (!driveAccessToken) {
    driveAccessToken = await restoreDriveAccessSilently();
  }
  if (driveAccessToken) {
    try {
      onProgress?.(0, 'drive');
      const { fileId, webViewLink } = await uploadFileToGoogleDrive(driveAccessToken, file, {
        fileName: displayName,
        mimeType,
        noteId,
        onProgress: (pct) => onProgress?.(pct, 'drive'),
        signal,
      });

      const drivePath = buildDriveStoragePath(fileId);
      // Cache uploaded file locally in IndexedDB for instant offline/repeat playback on this device
      await cacheDriveMediaBlob(drivePath, file, {
        fileName: displayName,
        mimeType,
        sizeBytes: file.size,
      });

      return {
        attachment: {
          id: attachmentId,
          kind,
          fileName: displayName,
          mimeType,
          sizeBytes: file.size,
          storagePath: drivePath,
          downloadUrl: webViewLink,
          storageLocation: 'drive',
          uploadedAt: new Date().toISOString(),
        },
      };
    } catch (error) {
      if (error instanceof DriveUploadCancelledError || error instanceof UploadCancelledError) {
        throw new UploadCancelledError();
      }
      const message =
        error instanceof Error
          ? error.message
          : 'Google Drive upload could not be completed right now.';
      return saveAttachmentLocally(
        attachmentId,
        file,
        kind,
        mimeType,
        `${message} Saved on this device for now.`,
        onProgress,
        signal,
        error instanceof DriveAuthError
      );
    }
  }

  // Video larger than Firebase Storage's 50 MB rule limit -> store locally if Drive isn't connected yet
  if (kind === 'video' && file.size > MAX_VIDEO_BYTES) {
    return saveAttachmentLocally(
      attachmentId,
      file,
      kind,
      mimeType,
      'Saved on this device. Tap Connect Google Drive to sync large videos (up to 150 MB) across devices.',
      onProgress,
      signal,
      true
    );
  }

  // 2. Secondary cloud fallback: Firebase Storage (if bucket exists)
  const cachedCooldown = readCachedCloudCooldown();
  if (cachedCooldown) {
    return saveAttachmentLocally(
      attachmentId,
      file,
      kind,
      mimeType,
      'Google Drive is not connected for this session yet, so this file was saved on this device.',
      onProgress,
      signal,
      true
    );
  }

  const bucketStatus = await probeCloudBucketAvailability(signal);
  if (bucketStatus === 'missing') {
    setCloudCooldown(FRIENDLY_BUCKET_UNAVAILABLE);
    return saveAttachmentLocally(
      attachmentId,
      file,
      kind,
      mimeType,
      'Google Drive is not connected for this session yet, so this file was saved on this device.',
      onProgress,
      signal,
      true
    );
  }

  const storagePath = `users/${userId}/studyNotes/${noteId}/${attachmentId}_${safeName}`;

  try {
    onProgress?.(0, 'cloud');
    const downloadUrl = await uploadToFirebaseStorageWithGuard(
      storagePath,
      file,
      mimeType,
      (pct) => onProgress?.(pct, 'cloud'),
      signal
    );

    return {
      attachment: {
        id: attachmentId,
        kind,
        fileName: displayName,
        mimeType,
        sizeBytes: file.size,
        storagePath,
        downloadUrl,
        storageLocation: 'cloud',
        uploadedAt: new Date().toISOString(),
      },
    };
  } catch (error) {
    if (error instanceof UploadCancelledError) {
      throw error;
    }

    const { reason, markBucketCooldown } = classifyCloudFailure(error);
    if (markBucketCooldown) {
      setCloudCooldown(reason);
    }

    return saveAttachmentLocally(
      attachmentId,
      file,
      kind,
      mimeType,
      'Google Drive is not connected for this session yet, so this file was saved on this device.',
      onProgress,
      signal,
      true
    );
  }
}

/**
 * Migrates an existing local ("This device") Study Note attachment up to Google Drive.
 */
export async function syncLocalAttachmentToDrive(
  att: StudyNoteAttachment,
  noteId: string,
  options?: {
    onProgress?: (pct: number) => void;
    signal?: AbortSignal;
  }
): Promise<StudyNoteAttachment> {
  let driveAccessToken = getDriveAccessToken();
  if (!driveAccessToken) {
    driveAccessToken = await restoreDriveAccessSilently();
  }
  if (!driveAccessToken) {
    throw new DriveAuthError('Please connect Google Drive first to sync this file.');
  }

  const blob = await getLocalStudyMediaBlob(att.storagePath);
  if (!blob) {
    throw new Error('This file was saved on another device and is not present locally to upload.');
  }

  const { fileId, webViewLink } = await uploadFileToGoogleDrive(driveAccessToken, blob, {
    fileName: att.fileName,
    mimeType: att.mimeType || 'application/octet-stream',
    noteId,
    onProgress: options?.onProgress,
    signal: options?.signal,
  });

  const drivePath = buildDriveStoragePath(fileId);
  await cacheDriveMediaBlob(drivePath, blob, {
    fileName: att.fileName,
    mimeType: att.mimeType,
    sizeBytes: att.sizeBytes,
  });

  if (isLocalStudyAttachmentPath(att.storagePath)) {
    await deleteLocalStudyMedia(att.storagePath);
  }

  return {
    ...att,
    storagePath: drivePath,
    downloadUrl: webViewLink,
    storageLocation: 'drive',
    uploadedAt: new Date().toISOString(),
  };
}

export async function uploadStudyAttachment(
  userId: string,
  noteId: string,
  file: File,
  kind: StudyAttachmentKind,
  onProgress?: (pct: number) => void
): Promise<StudyNoteAttachment> {
  const res = await uploadStudyAttachmentDetailed(userId, noteId, file, kind, {
    onProgress: onProgress ? (pct) => onProgress(pct) : undefined,
  });
  return res.attachment;
}

export async function deleteStudyAttachmentFile(storagePath?: string): Promise<void> {
  if (!storagePath) return;
  if (isLocalStudyAttachmentPath(storagePath)) {
    await deleteLocalStudyMedia(storagePath);
    return;
  }
  if (isDriveAttachmentPath(storagePath)) {
    await deleteLocalStudyMedia(storagePath);
    let accessToken = getDriveAccessToken();
    if (!accessToken) {
      accessToken = await restoreDriveAccessSilently();
    }
    if (!accessToken) {
      return;
    }
    const fileId = extractDriveFileId(storagePath);
    await deleteDriveFile(accessToken, fileId);
    return;
  }
  try {
    const fileRef = storageRef(storage, storagePath);
    await deleteObject(fileRef);
  } catch (error: unknown) {
    const code = (error as { code?: string } | null)?.code || '';
    if (
      code === 'storage/object-not-found' ||
      code === 'storage/bucket-not-found' ||
      code === 'storage/project-not-found' ||
      code === 'storage/unknown'
    ) {
      return;
    }
    console.warn('Could not delete study attachment from storage:', code || 'unknown');
  }
}
