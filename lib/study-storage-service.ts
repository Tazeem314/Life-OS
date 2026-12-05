import { storage, storageRef, uploadBytesResumable, getDownloadURL, deleteObject } from './firebase';
import { StudyAttachmentKind, StudyNoteAttachment } from './study-types';
import {
  saveLocalStudyMedia,
  deleteLocalStudyMedia,
  isLocalStudyAttachmentPath,
  isIndexedDBSupported,
} from './study-local-media';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024; // 50 MB (Firebase Storage rule limit)
export const MAX_LOCAL_VIDEO_BYTES = 150 * 1024 * 1024; // 150 MB (device-local IndexedDB limit)

const INITIAL_STALL_TIMEOUT_MS = 8000;
const MID_UPLOAD_STALL_TIMEOUT_MS = 20000;
const BUCKET_COOLDOWN_MS = 5 * 60 * 1000;

let cloudStorageUnavailableUntil = 0;
let lastCloudUnavailableReason = '';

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
  onProgress?: (pct: number, stage: 'cloud' | 'local') => void;
  signal?: AbortSignal;
}

export interface UploadStudyAttachmentResult {
  attachment: StudyNoteAttachment;
  fallbackReason?: string;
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
  const err = error as { code?: string; message?: string; serverResponse?: string } | null;
  const code = err?.code || '';
  const msg = `${err?.message || ''} ${err?.serverResponse || ''}`.toLowerCase();

  if (
    code === 'storage/bucket-not-found' ||
    code === 'storage/project-not-found' ||
    msg.includes('404') ||
    msg.includes('not found') ||
    msg.includes('does not exist')
  ) {
    return {
      reason: 'Cloud Storage bucket is not enabled for this Firebase project yet.',
      markBucketCooldown: true,
    };
  }
  if (code === 'storage/unauthorized' || code === 'storage/unauthenticated') {
    return {
      reason: 'Cloud Storage permission was denied (storage rules not deployed).',
      markBucketCooldown: true,
    };
  }
  if (msg.includes('cors') || msg.includes('preflight')) {
    return {
      reason: 'Cloud Storage blocked cross-origin upload (CORS not configured).',
      markBucketCooldown: true,
    };
  }
  if (code === 'storage/retry-limit-exceeded' || msg.includes('timed out') || msg.includes('stalled')) {
    return {
      reason: 'Cloud Storage upload did not respond in time.',
      markBucketCooldown: true,
    };
  }
  return {
    reason: err?.message || 'Cloud Storage is currently unavailable.',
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
  onProgress?: (pct: number, stage: 'cloud' | 'local') => void,
  signal?: AbortSignal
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
  };
}

/**
 * Uploads a Study Note attachment (image, document, or video).
 * Tries Firebase Cloud Storage first when signed in, online, and within the 50 MB cloud rule limit.
 * If Cloud Storage is not enabled/reachable (404 bucket, CORS, offline, timeout) or user is in guest mode,
 * seamlessly persists the binary in browser IndexedDB so playback works immediately across reloads.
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
  const safeName = (file.name || `${kind}_${attachmentId}`).replace(/[^a-zA-Z0-9._-]/g, '_');

  // Guest mode -> store directly on this device
  if (!userId) {
    return saveAttachmentLocally(
      attachmentId,
      file,
      kind,
      mimeType,
      'Saved on this device (Guest mode).',
      onProgress,
      signal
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
      signal
    );
  }

  // Video larger than Firebase Storage's 50 MB rule limit -> store directly on this device (up to 150 MB)
  if (kind === 'video' && file.size > MAX_VIDEO_BYTES) {
    return saveAttachmentLocally(
      attachmentId,
      file,
      kind,
      mimeType,
      'Saved on this device (videos over 50 MB stay local instead of uploading to cloud).',
      onProgress,
      signal
    );
  }

  // If Cloud Storage recently returned 404/unauthorized/CORS/timeout, skip waiting and save locally immediately
  if (Date.now() < cloudStorageUnavailableUntil) {
    return saveAttachmentLocally(
      attachmentId,
      file,
      kind,
      mimeType,
      lastCloudUnavailableReason || 'Cloud Storage is not enabled for this project.',
      onProgress,
      signal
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
        fileName: file.name || `${kind}_${attachmentId}`,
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
      cloudStorageUnavailableUntil = Date.now() + BUCKET_COOLDOWN_MS;
      lastCloudUnavailableReason = reason;
    }

    console.warn(`Cloud Storage upload skipped, falling back to device storage: ${reason}`, error);
    return saveAttachmentLocally(attachmentId, file, kind, mimeType, reason, onProgress, signal);
  }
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
  try {
    const fileRef = storageRef(storage, storagePath);
    await deleteObject(fileRef);
  } catch (error: unknown) {
    const code = (error as { code?: string } | null)?.code || '';
    if (
      code === 'storage/object-not-found' ||
      code === 'storage/bucket-not-found' ||
      code === 'storage/project-not-found'
    ) {
      return;
    }
    console.warn('Could not delete study attachment from storage:', error);
  }
}
