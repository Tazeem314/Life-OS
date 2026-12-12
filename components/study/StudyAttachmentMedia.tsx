'use client';

import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { useLifeOS } from '@/context/LifeOSContext';
import { StudyNoteAttachment } from '@/lib/types';
import { formatFileSize } from '@/lib/study-service';
import {
  connectGoogleDrive,
  getDriveAccessToken,
  isPopupBlockedError,
  isRestoringDriveAccessState,
  subscribeDriveAuthChange,
} from '@/lib/firebase';
import {
  cacheDriveMediaBlob,
  getLocalStudyMediaBlob,
  isLocalStudyAttachmentPath,
} from '@/lib/study-local-media';
import {
  DriveAuthError,
  extractDriveFileId,
  fetchDriveFileBlob,
  isDriveAttachmentPath,
} from '@/lib/study-drive-service';
import {
  Cloud,
  Download,
  ExternalLink,
  File as FileIcon,
  HardDrive,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  Trash2,
  UploadCloud,
  Video,
  X,
} from 'lucide-react';

interface ResolvedMedia {
  url: string | null;
  isLocal: boolean;
  isDrive: boolean;
  isLoading: boolean;
  isMissingOnDevice: boolean;
  needsDriveConnect: boolean;
  errorMsg: string | null;
}

function getDriveTokenSnapshot(): boolean {
  return Boolean(getDriveAccessToken());
}

function getDriveTokenServerSnapshot(): boolean {
  return false;
}

function getDriveRestoringSnapshot(): boolean {
  return isRestoringDriveAccessState();
}

export function useDriveTokenState(): boolean {
  return useSyncExternalStore(
    subscribeDriveAuthChange,
    getDriveTokenSnapshot,
    getDriveTokenServerSnapshot
  );
}

export function useDriveAutoConnectingState(): boolean {
  return useSyncExternalStore(
    subscribeDriveAuthChange,
    getDriveRestoringSnapshot,
    getDriveTokenServerSnapshot
  );
}

export function useResolvedAttachmentUrl(att: StudyNoteAttachment | null): ResolvedMedia {
  const storagePath = att?.storagePath || '';
  const isLocal = Boolean(att && isLocalStudyAttachmentPath(storagePath));
  const isDrive = Boolean(att && isDriveAttachmentPath(storagePath));
  const isDriveConnected = useDriveTokenState();
  const isRestoringDrive = useDriveAutoConnectingState();

  const [resolved, setResolved] = useState<{
    path: string;
    url: string | null;
    needsDriveConnect: boolean;
    errorMsg: string | null;
    loading: boolean;
  } | null>(null);

  useEffect(() => {
    if (!storagePath || (!isLocal && !isDrive)) return;

    let cancelled = false;
    let createdObjectUrl: string | null = null;
    const abortController = new AbortController();

    async function loadBlob() {
      if (isLocal) {
        const blob = await getLocalStudyMediaBlob(storagePath);
        if (cancelled) return;
        if (blob) {
          createdObjectUrl = URL.createObjectURL(blob);
          setResolved({
            path: storagePath,
            url: createdObjectUrl,
            needsDriveConnect: false,
            errorMsg: null,
            loading: false,
          });
        } else {
          setResolved({
            path: storagePath,
            url: null,
            needsDriveConnect: false,
            errorMsg: null,
            loading: false,
          });
        }
        return;
      }

      if (isDrive) {
        // 1. Check local IndexedDB cache first for instant / offline playback
        const cachedBlob = await getLocalStudyMediaBlob(storagePath);
        if (cancelled) return;
        if (cachedBlob) {
          createdObjectUrl = URL.createObjectURL(cachedBlob);
          setResolved({
            path: storagePath,
            url: createdObjectUrl,
            needsDriveConnect: false,
            errorMsg: null,
            loading: false,
          });
          return;
        }

        // 2. Fetch from Google Drive using active in-memory OAuth access token
        const token = getDriveAccessToken();
        if (!token) {
          if (isRestoringDriveAccessState()) {
            setResolved({
              path: storagePath,
              url: null,
              needsDriveConnect: false,
              errorMsg: null,
              loading: true,
            });
            return;
          }
          setResolved({
            path: storagePath,
            url: null,
            needsDriveConnect: true,
            errorMsg: null,
            loading: false,
          });
          return;
        }

        setResolved({
          path: storagePath,
          url: null,
          needsDriveConnect: false,
          errorMsg: null,
          loading: true,
        });

        try {
          const fileId = extractDriveFileId(storagePath);
          const remoteBlob = await fetchDriveFileBlob(token, fileId, abortController.signal);
          if (cancelled) return;
          if (att) {
            await cacheDriveMediaBlob(storagePath, remoteBlob, {
              fileName: att.fileName,
              mimeType: att.mimeType,
              sizeBytes: att.sizeBytes,
            });
          }
          if (cancelled) return;
          createdObjectUrl = URL.createObjectURL(remoteBlob);
          setResolved({
            path: storagePath,
            url: createdObjectUrl,
            needsDriveConnect: false,
            errorMsg: null,
            loading: false,
          });
        } catch (err) {
          if (cancelled || abortController.signal.aborted) return;
          if (err instanceof DriveAuthError) {
            setResolved({
              path: storagePath,
              url: null,
              needsDriveConnect: true,
              errorMsg: null,
              loading: false,
            });
            return;
          }
          setResolved({
            path: storagePath,
            url: null,
            needsDriveConnect: false,
            errorMsg: err instanceof Error ? err.message : 'Could not load file from Google Drive.',
            loading: false,
          });
        }
      }
    }

    loadBlob();

    return () => {
      cancelled = true;
      abortController.abort();
      if (createdObjectUrl) {
        URL.revokeObjectURL(createdObjectUrl);
      }
    };
  }, [att, isLocal, isDrive, storagePath, isDriveConnected]);

  if (!att) {
    return {
      url: null,
      isLocal: false,
      isDrive: false,
      isLoading: false,
      isMissingOnDevice: false,
      needsDriveConnect: false,
      errorMsg: null,
    };
  }

  if (!isLocal && !isDrive) {
    return {
      url: att.downloadUrl || null,
      isLocal: false,
      isDrive: false,
      isLoading: false,
      isMissingOnDevice: !att.downloadUrl,
      needsDriveConnect: false,
      errorMsg: null,
    };
  }

  const resolvedLoading = !resolved || resolved.path !== storagePath || resolved.loading;
  const waitingForAutoConnect =
    isDrive && isRestoringDrive && (!resolved || resolved.path !== storagePath || !resolved.url);
  const isLoading = resolvedLoading || waitingForAutoConnect;
  const url = resolvedLoading ? null : resolved.url;
  const needsDriveConnect = isLoading ? false : resolved.needsDriveConnect;
  const errorMsg = isLoading ? null : resolved.errorMsg;

  return {
    url,
    isLocal,
    isDrive,
    isLoading,
    isMissingOnDevice: !isLoading && !url && isLocal,
    needsDriveConnect,
    errorMsg,
  };
}

export function StudyImageCard({
  att,
  onOpenLightbox,
  onRemove,
  onSyncToDrive,
  isSyncingToDrive,
}: {
  att: StudyNoteAttachment;
  onOpenLightbox: (att: StudyNoteAttachment) => void;
  onRemove: (att: StudyNoteAttachment) => void;
  onSyncToDrive?: (att: StudyNoteAttachment) => void;
  isSyncingToDrive?: boolean;
}) {
  const { reportPopupBlocked } = useLifeOS();
  const { url, isLocal, isDrive, isLoading, isMissingOnDevice, needsDriveConnect, errorMsg } =
    useResolvedAttachmentUrl(att);
  const [connecting, setConnecting] = useState(false);

  const handleReconnectDrive = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const drivePromise = connectGoogleDrive();
    setConnecting(true);
    try {
      await drivePromise;
    } catch (err) {
      if (isPopupBlockedError(err)) {
        reportPopupBlocked('drive');
      }
    } finally {
      setConnecting(false);
    }
  };

  return (
    <div className="group relative rounded-xl overflow-hidden border border-zinc-200 dark:border-zinc-800 bg-zinc-100 dark:bg-zinc-800 aspect-video">
      {isLoading ? (
        <div className="w-full h-full flex items-center justify-center text-zinc-400">
          <Loader2 className="w-4 h-4 animate-spin" />
        </div>
      ) : url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          alt={att.fileName}
          onClick={() => onOpenLightbox(att)}
          className="w-full h-full object-cover cursor-pointer hover:scale-105 transition-transform"
        />
      ) : needsDriveConnect ? (
        <div className="w-full h-full flex flex-col items-center justify-center p-2 text-center gap-1.5 bg-zinc-50 dark:bg-zinc-900">
          <Cloud className="w-4 h-4 text-sky-500" />
          <div className="flex items-center gap-1 flex-wrap justify-center">
            <button
              type="button"
              onClick={handleReconnectDrive}
              disabled={connecting}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-[10px] font-semibold cursor-pointer disabled:opacity-60"
            >
              {connecting ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <RefreshCw className="w-3 h-3" />
              )}
              <span>Connect Drive</span>
            </button>
            {att.downloadUrl && (
              <a
                href={att.downloadUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
                title="Open in Google Drive"
                className="inline-flex items-center gap-0.5 px-1.5 py-1 rounded-lg bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 text-[10px] font-semibold hover:bg-zinc-100 dark:hover:bg-zinc-700"
              >
                <ExternalLink className="w-2.5 h-2.5" />
                <span>Drive</span>
              </a>
            )}
          </div>
        </div>
      ) : (
        <div className="w-full h-full flex flex-col items-center justify-center p-2 text-center text-[10px] text-zinc-500 dark:text-zinc-400 gap-1">
          <ImageIcon className="w-4 h-4 opacity-60" />
          <span>
            {errorMsg ||
              (isMissingOnDevice && isLocal ? 'Saved on original device' : 'Unavailable')}
          </span>
        </div>
      )}

      {isDrive && (
        <span
          title="Synced in your Google Drive (Life OS Study Media)"
          className="absolute top-1.5 left-1.5 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-emerald-900/80 text-[9px] font-semibold text-emerald-100"
        >
          <Cloud className="w-2.5 h-2.5" />
          <span>Drive</span>
        </span>
      )}

      {isLocal && (
        <div className="absolute top-1.5 left-1.5 flex items-center gap-1">
          <span
            title="Stored locally on this device"
            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-black/70 text-[9px] font-semibold text-amber-200"
          >
            <HardDrive className="w-2.5 h-2.5" />
            <span>Device</span>
          </span>
          {onSyncToDrive && !isMissingOnDevice && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onSyncToDrive(att);
              }}
              disabled={isSyncingToDrive}
              title="Sync this file to Google Drive"
              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-sky-600 hover:bg-sky-500 text-white text-[9px] font-semibold cursor-pointer disabled:opacity-60"
            >
              {isSyncingToDrive ? (
                <Loader2 className="w-2.5 h-2.5 animate-spin" />
              ) : (
                <UploadCloud className="w-2.5 h-2.5" />
              )}
              <span>Sync</span>
            </button>
          )}
        </div>
      )}

      <button
        type="button"
        onClick={() => onRemove(att)}
        aria-label={`Remove ${att.fileName}`}
        className="absolute top-1.5 right-1.5 p-1 rounded-lg bg-black/70 text-white hover:bg-rose-600 transition cursor-pointer"
      >
        <Trash2 className="w-3 h-3" />
      </button>

      <div className="absolute bottom-0 inset-x-0 bg-black/60 text-white text-[10px] px-2 py-0.5 truncate">
        {att.fileName} ({formatFileSize(att.sizeBytes)})
      </div>
    </div>
  );
}

export function StudyDocumentRow({
  att,
  onRemove,
  onSyncToDrive,
  isSyncingToDrive,
}: {
  att: StudyNoteAttachment;
  onRemove: (att: StudyNoteAttachment) => void;
  onSyncToDrive?: (att: StudyNoteAttachment) => void;
  isSyncingToDrive?: boolean;
}) {
  const { reportPopupBlocked } = useLifeOS();
  const { url, isLocal, isDrive, isLoading, isMissingOnDevice, needsDriveConnect, errorMsg } =
    useResolvedAttachmentUrl(att);
  const [connecting, setConnecting] = useState(false);

  const handleReconnectDrive = async () => {
    const drivePromise = connectGoogleDrive();
    setConnecting(true);
    try {
      await drivePromise;
    } catch (err) {
      if (isPopupBlockedError(err)) {
        reportPopupBlocked('drive');
      }
    } finally {
      setConnecting(false);
    }
  };

  return (
    <div className="p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-800/50 border border-zinc-200/70 dark:border-zinc-800 flex items-center justify-between gap-2 text-xs">
      <div className="flex items-center gap-2 min-w-0">
        <FileIcon className="w-4 h-4 text-indigo-500 shrink-0" />
        <span className="font-medium text-zinc-800 dark:text-zinc-200 truncate">
          {att.fileName}
        </span>
        <span className="text-[11px] font-mono text-zinc-400 shrink-0">
          {formatFileSize(att.sizeBytes)}
        </span>
        {isDrive && (
          <span
            title="Synced in Google Drive"
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-emerald-100/80 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 text-[10px] font-medium shrink-0"
          >
            <Cloud className="w-2.5 h-2.5" />
            <span>Google Drive</span>
          </span>
        )}
        {isLocal && (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-amber-100/80 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 text-[10px] font-medium shrink-0">
            <HardDrive className="w-2.5 h-2.5" />
            <span>On this device</span>
          </span>
        )}
      </div>
      <div className="flex items-center gap-2 shrink-0">
        {isLocal && onSyncToDrive && !isMissingOnDevice && (
          <button
            type="button"
            onClick={() => onSyncToDrive(att)}
            disabled={isSyncingToDrive}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-semibold transition cursor-pointer disabled:opacity-60"
          >
            {isSyncingToDrive ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <UploadCloud className="w-3 h-3" />
            )}
            <span>Sync to Drive</span>
          </button>
        )}

        {isLoading ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-400" />
        ) : url ? (
          <div className="flex items-center gap-1.5">
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              download={isLocal || isDrive ? att.fileName : undefined}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 text-sky-600 dark:text-sky-400 font-semibold hover:bg-sky-50 dark:hover:bg-sky-950/40"
            >
              {isLocal || isDrive ? (
                <Download className="w-3 h-3" />
              ) : (
                <ExternalLink className="w-3 h-3" />
              )}
              <span>{isLocal || isDrive ? 'Save / Open' : 'Open'}</span>
            </a>
            {isDrive && att.downloadUrl && (
              <a
                href={att.downloadUrl}
                target="_blank"
                rel="noopener noreferrer"
                title="Open in Google Drive"
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 font-semibold hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <ExternalLink className="w-3 h-3" />
                <span className="hidden sm:inline">Drive</span>
              </a>
            )}
          </div>
        ) : needsDriveConnect ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleReconnectDrive}
              disabled={connecting}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-semibold cursor-pointer disabled:opacity-60"
            >
              {connecting ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <RefreshCw className="w-3 h-3" />
              )}
              <span>Connect Drive</span>
            </button>
            {att.downloadUrl && (
              <a
                href={att.downloadUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 text-[11px] font-semibold hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <ExternalLink className="w-3 h-3" />
                <span>Drive</span>
              </a>
            )}
          </div>
        ) : (
          <span className="text-[10px] text-zinc-400">
            {errorMsg || (isMissingOnDevice && isLocal ? 'Original device only' : 'Unavailable')}
          </span>
        )}
        <button
          type="button"
          onClick={() => onRemove(att)}
          className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-600 cursor-pointer"
          aria-label={`Remove ${att.fileName}`}
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}

export function StudyVideoCard({
  att,
  onRemove,
  onSyncToDrive,
  isSyncingToDrive,
}: {
  att: StudyNoteAttachment;
  onRemove: (att: StudyNoteAttachment) => void;
  onSyncToDrive?: (att: StudyNoteAttachment) => void;
  isSyncingToDrive?: boolean;
}) {
  const { reportPopupBlocked } = useLifeOS();
  const { url, isLocal, isDrive, isLoading, isMissingOnDevice, needsDriveConnect, errorMsg } =
    useResolvedAttachmentUrl(att);
  const [playbackError, setPlaybackError] = useState(false);
  const [connecting, setConnecting] = useState(false);

  const handleReconnectDrive = async () => {
    const drivePromise = connectGoogleDrive();
    setConnecting(true);
    try {
      await drivePromise;
    } catch (err) {
      if (isPopupBlockedError(err)) {
        reportPopupBlocked('drive');
      }
    } finally {
      setConnecting(false);
    }
  };

  return (
    <div className="p-3 rounded-2xl bg-zinc-50 dark:bg-zinc-800/40 border border-zinc-200/80 dark:border-zinc-800 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <Video className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
          <span className="text-xs font-semibold text-zinc-800 dark:text-zinc-200 truncate">
            {att.fileName} ({formatFileSize(att.sizeBytes)})
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {isDrive && (
            <span
              title="Synced in your Google Drive (Life OS Study Media)"
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-emerald-100/80 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 text-[10px] font-medium"
            >
              <Cloud className="w-2.5 h-2.5" />
              <span>Google Drive</span>
            </span>
          )}
          {isLocal && (
            <span
              title="Stored locally in this browser on this device"
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-amber-100/80 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 text-[10px] font-medium"
            >
              <HardDrive className="w-2.5 h-2.5" />
              <span>This device</span>
            </span>
          )}
          {isLocal && onSyncToDrive && !isMissingOnDevice && (
            <button
              type="button"
              onClick={() => onSyncToDrive(att)}
              disabled={isSyncingToDrive}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-sky-600 hover:bg-sky-500 text-white text-[10px] font-semibold cursor-pointer disabled:opacity-60"
            >
              {isSyncingToDrive ? (
                <Loader2 className="w-2.5 h-2.5 animate-spin" />
              ) : (
                <UploadCloud className="w-2.5 h-2.5" />
              )}
              <span>Sync to Drive</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => onRemove(att)}
            className="p-1 text-zinc-400 hover:text-rose-600 cursor-pointer"
            aria-label={`Remove ${att.fileName}`}
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {isLoading ? (
        <div className="w-full h-36 rounded-xl bg-zinc-900/90 flex items-center justify-center gap-2 text-xs text-zinc-300">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>{isDrive ? 'Loading video from Google Drive...' : 'Loading video...'}</span>
        </div>
      ) : url && !playbackError ? (
        <video
          controls
          playsInline
          preload="metadata"
          src={url}
          onError={() => setPlaybackError(true)}
          className="w-full rounded-xl max-h-60 bg-black"
        />
      ) : url && playbackError ? (
        <div className="p-3 rounded-xl bg-zinc-100 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-600 dark:text-zinc-300 space-y-2">
          <p>
            This video format ({att.mimeType || 'video'}) cannot be played inline in this browser.
          </p>
          <a
            href={url}
            download={att.fileName}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold transition"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download to Play</span>
          </a>
        </div>
      ) : needsDriveConnect ? (
        <div className="p-3.5 rounded-xl bg-sky-50/70 dark:bg-sky-950/30 border border-sky-200/80 dark:border-sky-800/70 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="flex items-start gap-2 text-[11px] text-sky-900 dark:text-sky-200">
            <Cloud className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0 mt-0.5" />
            <span>
              This video is synced in your Google Drive. Connect Google Drive to stream and cache it on this device.
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleReconnectDrive}
              disabled={connecting}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold cursor-pointer disabled:opacity-60"
            >
              {connecting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" />
              )}
              <span>Connect Google Drive</span>
            </button>
            {att.downloadUrl && (
              <a
                href={att.downloadUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 text-xs font-semibold hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <ExternalLink className="w-3 h-3" />
                <span>Drive</span>
              </a>
            )}
          </div>
        </div>
      ) : (
        <div className="p-3 rounded-xl bg-zinc-100 dark:bg-zinc-900 border border-dashed border-zinc-300 dark:border-zinc-700 text-[11px] text-zinc-500 dark:text-zinc-400">
          {errorMsg ||
            (isMissingOnDevice && isLocal
              ? 'This video is saved locally on the device where it was uploaded and is not available on this device.'
              : 'Video file is unavailable.')}
        </div>
      )}
    </div>
  );
}

export function StudyImageLightbox({
  att,
  onClose,
}: {
  att: StudyNoteAttachment | null;
  onClose: () => void;
}) {
  const { reportPopupBlocked } = useLifeOS();
  const { url, needsDriveConnect, errorMsg } = useResolvedAttachmentUrl(att);
  const [connecting, setConnecting] = useState(false);

  if (!att) return null;

  const handleReconnectDrive = async () => {
    const drivePromise = connectGoogleDrive();
    setConnecting(true);
    try {
      await drivePromise;
    } catch (err) {
      if (isPopupBlockedError(err)) {
        reportPopupBlocked('drive');
      }
    } finally {
      setConnecting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="relative max-w-4xl max-h-[90vh] flex flex-col items-center gap-2"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          className="self-end p-2 rounded-full bg-zinc-900/80 text-white hover:bg-zinc-800 cursor-pointer"
          aria-label="Close image preview"
        >
          <X className="w-5 h-5" />
        </button>
        {url ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={url}
            alt={att.fileName}
            className="max-h-[80vh] w-auto rounded-2xl object-contain shadow-2xl"
          />
        ) : needsDriveConnect ? (
          <div className="px-6 py-8 rounded-2xl bg-zinc-900 text-zinc-200 text-xs flex flex-col items-center gap-3">
            <Cloud className="w-6 h-6 text-sky-400" />
            <span>Connect Google Drive to view this image.</span>
            <button
              type="button"
              onClick={handleReconnectDrive}
              disabled={connecting}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white font-semibold cursor-pointer disabled:opacity-60"
            >
              {connecting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" />
              )}
              <span>Connect Google Drive</span>
            </button>
          </div>
        ) : (
          <div className="px-6 py-10 rounded-2xl bg-zinc-900 text-zinc-300 text-xs">
            {errorMsg || 'Loading image preview...'}
          </div>
        )}
        <p className="text-xs text-zinc-200">
          {att.fileName} ({formatFileSize(att.sizeBytes)})
        </p>
      </div>
    </div>
  );
}
