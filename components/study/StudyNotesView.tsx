'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLifeOS } from '@/context/LifeOSContext';
import {
  DEFAULT_STUDY_SUBJECTS,
  StudyMediaItem,
  StudyNote,
  StudyNoteAttachment,
} from '@/lib/types';
import { formatFileSize, parseVideoLinkUrl } from '@/lib/study-service';
import {
  uploadStudyAttachmentDetailed,
  syncLocalAttachmentToDrive,
  UploadCancelledError,
} from '@/lib/study-storage-service';
import {
  connectGoogleDrive,
  getDriveAccessToken,
  isPopupBlockedError,
  isPopupCancelledError,
  restoreDriveAccessSilently,
} from '@/lib/firebase';
import { getLocalStudyMediaBlob } from '@/lib/study-local-media';
import {
  DriveFileSummary,
  driveFileToStudyMediaItem,
  extractDriveFileId,
  isDriveAttachmentPath,
  listLifeOSDriveFiles,
} from '@/lib/study-drive-service';
import {
  StudyDocumentRow,
  StudyImageCard,
  StudyImageLightbox,
  StudyVideoCard,
  useDriveAutoConnectingState,
  useDriveTokenState,
} from './StudyAttachmentMedia';
import { MarkdownPreview } from './MarkdownPreview';
import { ConfirmDialog } from '@/components/modals/ConfirmDialog';
import {
  FileText,
  Plus,
  Search,
  Pin,
  Star,
  Trash2,
  Save,
  Bold,
  Italic,
  Heading1,
  Heading2,
  Heading3,
  List,
  ListOrdered,
  CheckSquare,
  Code,
  Quote,
  Link2,
  Eye,
  Split,
  Edit3,
  Image as ImageIcon,
  File as FileIcon,
  Youtube,
  ExternalLink,
  X,
  Upload,
  Tag,
  Loader2,
  FolderOpen,
  HardDrive,
  Cloud,
  CheckCircle2,
  RefreshCw,
  Video,
  Check,
  Images,
} from 'lucide-react';

type ModuleSection = 'media' | 'notes';
type MediaFilterKind = 'all' | 'image' | 'document' | 'video';
type EditorMode = 'split' | 'write' | 'preview';
type SortField = 'updatedAt' | 'createdAt';

const SUBTAB_STORAGE_KEY = 'lifeos_study_subtab_v1';
const DRAFT_STORAGE_PREFIX = 'lifeos_study_note_draft_v2_';
const DEFAULT_NOTE_SUBJECT = DEFAULT_STUDY_SUBJECTS[0] || 'General';

const MARKDOWN_TOOLBAR_ACTIONS: readonly {
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  prefix: string;
  suffix: string;
  placeholder: string;
}[] = [
  { label: 'Heading 1', icon: Heading1, prefix: '# ', suffix: '', placeholder: 'Heading' },
  { label: 'Heading 2', icon: Heading2, prefix: '## ', suffix: '', placeholder: 'Subheading' },
  { label: 'Heading 3', icon: Heading3, prefix: '### ', suffix: '', placeholder: 'Section' },
  { label: 'Bold', icon: Bold, prefix: '**', suffix: '**', placeholder: 'bold text' },
  { label: 'Italic', icon: Italic, prefix: '*', suffix: '*', placeholder: 'italic text' },
  { label: 'Bullet List', icon: List, prefix: '- ', suffix: '', placeholder: 'list item' },
  { label: 'Numbered List', icon: ListOrdered, prefix: '1. ', suffix: '', placeholder: 'numbered item' },
  { label: 'Checklist', icon: CheckSquare, prefix: '- [ ] ', suffix: '', placeholder: 'task item' },
  { label: 'Quote', icon: Quote, prefix: '> ', suffix: '', placeholder: 'important quote' },
  { label: 'Code', icon: Code, prefix: '`', suffix: '`', placeholder: 'code' },
  { label: 'Link', icon: Link2, prefix: '[', suffix: '](https://)', placeholder: 'link text' },
];

interface NoteDraftState {
  id: string;
  isNew: boolean;
  title: string;
  subject: string;
  contentMarkdown: string;
  tags: string[];
  isPinned: boolean;
  isFavorite: boolean;
  savedSignature: string;
}

function makeNoteSignature(
  d: Omit<NoteDraftState, 'savedSignature' | 'id' | 'isNew'>
): string {
  return JSON.stringify({
    title: d.title,
    subject: d.subject,
    contentMarkdown: d.contentMarkdown,
    tags: d.tags,
    isPinned: d.isPinned,
    isFavorite: d.isFavorite,
  });
}

function buildDraftFromNote(note: StudyNote): NoteDraftState {
  const base = {
    title: note.title,
    subject: note.subject || DEFAULT_NOTE_SUBJECT,
    contentMarkdown: note.contentMarkdown,
    tags: [...(note.tags || [])],
    isPinned: Boolean(note.isPinned),
    isFavorite: Boolean(note.isFavorite),
  };
  return {
    id: note.id,
    isNew: false,
    ...base,
    savedSignature: makeNoteSignature(base),
  };
}

function createEmptyNoteDraft(): NoteDraftState {
  const pendingId = `note_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const base = {
    title: '',
    subject: DEFAULT_NOTE_SUBJECT,
    contentMarkdown: '',
    tags: [] as string[],
    isPinned: false,
    isFavorite: false,
  };
  return {
    id: pendingId,
    isNew: true,
    ...base,
    savedSignature: makeNoteSignature(base),
  };
}

function attachmentToMediaItem(
  att: StudyNoteAttachment,
  userId?: string
): StudyMediaItem {
  const nowIso = att.uploadedAt || new Date().toISOString();
  return {
    id: `media_${att.id}`,
    userId,
    sourceType: 'file',
    kind: att.kind,
    title: att.fileName,
    fileName: att.fileName,
    mimeType: att.mimeType,
    sizeBytes: att.sizeBytes,
    storagePath: att.storagePath,
    downloadUrl: att.downloadUrl,
    storageLocation: att.storageLocation,
    uploadedAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export function StudyNotesView() {
  const {
    user,
    loginWithGoogle,
    reportPopupBlocked,
    studyNotes,
    studyMedia,
    createStudyNote,
    updateStudyNote,
    deleteStudyNote,
    addStudyMediaItem,
    addStudyMediaBatch,
    updateStudyMediaItem,
    deleteStudyMediaItem,
    showToast,
  } = useLifeOS();

  const [activeSection, setActiveSection] = useState<ModuleSection>(() => {
    if (typeof window !== 'undefined') {
      try {
        const stored = window.sessionStorage.getItem(SUBTAB_STORAGE_KEY);
        if (stored === 'media' || stored === 'notes') return stored;
      } catch {
        // Ignore sessionStorage errors
      }
    }
    return 'media';
  });

  const switchSection = (section: ModuleSection) => {
    setActiveSection(section);
    if (typeof window !== 'undefined') {
      try {
        window.sessionStorage.setItem(SUBTAB_STORAGE_KEY, section);
      } catch {
        // Ignore sessionStorage errors
      }
    }
  };

  // =========================================================================
  // SECTION 1 STATE: SAVED MEDIA VAULT (Completely independent of notes)
  // =========================================================================
  const isDriveConnected = useDriveTokenState();
  const isRestoringDrive = useDriveAutoConnectingState();
  const [connectingDrive, setConnectingDrive] = useState(false);
  const [syncingMediaId, setSyncingMediaId] = useState<string | null>(null);

  const [driveLibraryOpen, setDriveLibraryOpen] = useState(false);
  const [driveLibraryLoading, setDriveLibraryLoading] = useState(false);
  const [driveLibraryFiles, setDriveLibraryFiles] = useState<DriveFileSummary[]>([]);
  const [driveLibraryError, setDriveLibraryError] = useState('');
  const [importingDriveFiles, setImportingDriveFiles] = useState(false);

  const [mediaFilter, setMediaFilter] = useState<MediaFilterKind>('all');
  const [mediaSearch, setMediaSearch] = useState('');
  const [uploadProgress, setUploadProgress] = useState<{
    kind: 'image' | 'document' | 'video';
    fileName: string;
    pct: number;
    stage: 'drive' | 'cloud' | 'local';
    currentIndex: number;
    totalFiles: number;
  } | null>(null);
  const [uploadError, setUploadError] = useState('');
  const [localStorageNotice, setLocalStorageNotice] = useState('');
  const [videoUrlInput, setVideoUrlInput] = useState('');
  const [videoTitleInput, setVideoTitleInput] = useState('');
  const [videoLinkError, setVideoLinkError] = useState('');
  const [lightboxMedia, setLightboxMedia] = useState<StudyMediaItem | null>(null);
  const [mediaToDelete, setMediaToDelete] = useState<StudyMediaItem | null>(null);
  const [isDeletingMedia, setIsDeletingMedia] = useState(false);

  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const docInputRef = useRef<HTMLInputElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const addStudyMediaBatchRef = useRef(addStudyMediaBatch);

  const autoSyncedLocalIdsRef = useRef<Set<string>>(new Set());
  const studyMediaRef = useRef<StudyMediaItem[]>(studyMedia);
  const updateStudyMediaItemRef = useRef(updateStudyMediaItem);

  useEffect(() => {
    studyMediaRef.current = studyMedia;
  }, [studyMedia]);

  useEffect(() => {
    updateStudyMediaItemRef.current = updateStudyMediaItem;
  }, [updateStudyMediaItem]);

  useEffect(() => {
    addStudyMediaBatchRef.current = addStudyMediaBatch;
  }, [addStudyMediaBatch]);

  useEffect(() => {
    return () => {
      uploadAbortRef.current?.abort();
    };
  }, []);

  const userUid = user?.uid;

  // Attempt silent Drive token restore if user is already signed in with Gmail when opening Notes & Media
  useEffect(() => {
    if (!userUid || isDriveConnected) return;
    const timer = window.setTimeout(() => {
      void restoreDriveAccessSilently();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [userUid, isDriveConnected]);

  // Auto-sync files from Google Drive "Life OS Study Media" directly into Saved Media Vault
  useEffect(() => {
    if (!userUid || !isDriveConnected) {
      return;
    }
    const token = getDriveAccessToken();
    if (!token) return;

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      if (controller.signal.aborted) return;
      setDriveLibraryLoading(true);
      setDriveLibraryError('');
      try {
        const files = await listLifeOSDriveFiles(token, controller.signal);
        if (controller.signal.aborted) return;
        setDriveLibraryFiles(files);
        if (files.length > 0) {
          const driveItems = files.map((f) => driveFileToStudyMediaItem(f, userUid));
          addStudyMediaBatchRef.current(driveItems, {
            onlyIfMissing: true,
            respectDeletions: true,
            silent: true,
          });
        }
      } catch (err: unknown) {
        if (controller.signal.aborted) return;
        const msg = err instanceof Error ? err.message : 'Could not load Google Drive files.';
        setDriveLibraryError(msg);
      } finally {
        if (!controller.signal.aborted) {
          setDriveLibraryLoading(false);
        }
      }
    }, 0);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [userUid, isDriveConnected]);

  // Automatically upload any device-local files queued on this device once Google Drive connects
  const pendingLocalMediaIds = useMemo(
    () =>
      studyMedia
        .filter((m) => m.sourceType === 'file' && m.storageLocation === 'local')
        .map((m) => m.id)
        .join(','),
    [studyMedia]
  );

  useEffect(() => {
    if (!userUid || !isDriveConnected || !pendingLocalMediaIds) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      const localItems = studyMediaRef.current.filter(
        (m) =>
          m.sourceType === 'file' &&
          m.storageLocation === 'local' &&
          !autoSyncedLocalIdsRef.current.has(m.id)
      );
      if (localItems.length === 0) return;

      let migratedCount = 0;
      for (const item of localItems) {
        if (controller.signal.aborted || !getDriveAccessToken()) break;
        autoSyncedLocalIdsRef.current.add(item.id);
        try {
          const blob = await getLocalStudyMediaBlob(item.storagePath);
          if (!blob || controller.signal.aborted) continue;
          const migrated = await syncLocalAttachmentToDrive(item, 'vault', {
            signal: controller.signal,
          });
          if (controller.signal.aborted) break;
          updateStudyMediaItemRef.current(item.id, {
            storagePath: migrated.storagePath,
            downloadUrl: migrated.downloadUrl,
            storageLocation: migrated.storageLocation,
            uploadedAt: migrated.uploadedAt,
          });
          migratedCount += 1;
        } catch {
          // Leave in local storage if upload failed; user can still retry manually
        }
      }

      if (migratedCount > 0 && !controller.signal.aborted) {
        setLocalStorageNotice('');
        showToast({
          type: 'success',
          title: 'Auto-Synced to Google Drive',
          message: `${migratedCount} saved ${migratedCount === 1 ? 'file' : 'files'} automatically backed up to Google Drive.`,
        });
      }
    }, 150);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [userUid, isDriveConnected, pendingLocalMediaIds, showToast]);

  const savedDriveFileIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of studyMedia) {
      if (item.sourceType === 'file' && isDriveAttachmentPath(item.storagePath)) {
        ids.add(extractDriveFileId(item.storagePath));
      }
    }
    return ids;
  }, [studyMedia]);

  const visibleDriveLibraryFiles = useMemo(
    () => (user ? driveLibraryFiles : []),
    [user, driveLibraryFiles]
  );

  const missingFromVaultDriveFiles = useMemo(
    () => visibleDriveLibraryFiles.filter((f) => !savedDriveFileIds.has(f.id)),
    [visibleDriveLibraryFiles, savedDriveFileIds]
  );

  const handleConnectDrive = useCallback(async (): Promise<boolean> => {
    const drivePromise = connectGoogleDrive();
    setConnectingDrive(true);
    setUploadError('');
    try {
      await drivePromise;
      setLocalStorageNotice('');
      showToast({
        type: 'success',
        title: 'Google Drive Connected',
        message: 'Uploaded photos, documents, and videos now sync automatically to Saved Media.',
      });
      return true;
    } catch (err: unknown) {
      if (isPopupCancelledError(err)) {
        showToast({
          type: 'info',
          title: 'Google Drive Cancelled',
          message: 'Google Drive popup was closed before completing.',
        });
      } else if (isPopupBlockedError(err)) {
        reportPopupBlocked('drive');
      } else {
        const msg =
          err instanceof Error
            ? err.message.replace('Firebase: ', '')
            : 'Could not connect Google Drive. Please try again.';
        setUploadError(msg);
      }
      return false;
    } finally {
      setConnectingDrive(false);
    }
  }, [reportPopupBlocked, showToast]);

  const refreshDriveLibrary = async (autoImportMissing = false) => {
    setDriveLibraryError('');
    let token = getDriveAccessToken();
    if (!token) {
      const ok = await handleConnectDrive();
      if (!ok) return;
      token = getDriveAccessToken();
    }
    if (!token) return;

    setDriveLibraryLoading(true);
    try {
      const files = await listLifeOSDriveFiles(token);
      setDriveLibraryFiles(files);
      if (autoImportMissing && files.length > 0) {
        const imported = addStudyMediaBatch(
          files.map((f) => driveFileToStudyMediaItem(f, user?.uid)),
          {
            onlyIfMissing: true,
            respectDeletions: false,
            silent: true,
          }
        );
        if (imported.length > 0) {
          showToast({
            type: 'success',
            title: 'Synced from Google Drive',
            message: `${imported.length} file${imported.length > 1 ? 's' : ''} loaded into Saved Media.`,
          });
        } else {
          showToast({
            type: 'info',
            title: 'Google Drive Up to Date',
            message: 'All files from your Google Drive folder are already visible here.',
          });
        }
      }
    } catch (err: unknown) {
      setDriveLibraryError(
        err instanceof Error ? err.message : 'Could not fetch Google Drive files.'
      );
    } finally {
      setDriveLibraryLoading(false);
    }
  };

  const handleImportDriveFiles = async (filesToImport: DriveFileSummary[]) => {
    if (filesToImport.length === 0) return;
    setImportingDriveFiles(true);
    try {
      const candidates = filesToImport
        .filter((f) => !savedDriveFileIds.has(f.id))
        .map((f) => driveFileToStudyMediaItem(f, user?.uid));

      if (candidates.length === 0) {
        showToast({
          type: 'info',
          title: 'Already in Saved Media',
          message: 'All selected Google Drive files are already in your Saved Media.',
        });
        return;
      }

      const added = addStudyMediaBatch(candidates, {
        onlyIfMissing: true,
        respectDeletions: false,
        silent: true,
      });

      showToast({
        type: 'success',
        title: 'Added to Saved Media',
        message: `${added.length} file${added.length > 1 ? 's' : ''} restored from Google Drive.`,
      });
      setDriveLibraryOpen(false);
    } finally {
      setImportingDriveFiles(false);
    }
  };

  const handleCancelUpload = () => {
    if (uploadAbortRef.current) {
      uploadAbortRef.current.abort();
      uploadAbortRef.current = null;
    }
    setUploadProgress(null);
    showToast({
      type: 'info',
      title: 'Upload Cancelled',
      message: 'File upload was cancelled.',
    });
  };

  const handleUploadMediaFiles = async (
    pickedFiles: File[],
    kind: 'image' | 'document' | 'video'
  ) => {
    if (!pickedFiles || pickedFiles.length === 0) return;
    setUploadError('');

    const controller = new AbortController();
    uploadAbortRef.current = controller;

    const uploadedItems: StudyMediaItem[] = [];
    const errors: string[] = [];
    let localFallbackCount = 0;
    let driveUploadedCount = 0;
    let lastFallbackReason = '';
    let wasCancelled = false;

    const initialStage: 'drive' | 'cloud' | 'local' = !user?.uid
      ? 'local'
      : getDriveAccessToken()
        ? 'drive'
        : 'cloud';

    for (let i = 0; i < pickedFiles.length; i++) {
      if (controller.signal.aborted) {
        wasCancelled = true;
        break;
      }
      const file = pickedFiles[i];
      try {
        setUploadProgress({
          kind,
          fileName: file.name || `${kind}_${i + 1}`,
          pct: 0,
          stage: initialStage,
          currentIndex: i + 1,
          totalFiles: pickedFiles.length,
        });
        const { attachment, fallbackReason } = await uploadStudyAttachmentDetailed(
          user?.uid,
          'vault',
          file,
          kind,
          {
            signal: controller.signal,
            onProgress: (pct, stage) => {
              setUploadProgress({
                kind,
                fileName: file.name || `${kind}_${i + 1}`,
                pct,
                stage,
                currentIndex: i + 1,
                totalFiles: pickedFiles.length,
              });
            },
          }
        );

        uploadedItems.push(attachmentToMediaItem(attachment, user?.uid));
        if (attachment.storageLocation === 'drive') {
          driveUploadedCount += 1;
        } else if (attachment.storageLocation === 'local') {
          localFallbackCount += 1;
          if (fallbackReason) lastFallbackReason = fallbackReason;
        }
      } catch (err: unknown) {
        if (err instanceof UploadCancelledError || controller.signal.aborted) {
          wasCancelled = true;
          break;
        }
        const raw = err instanceof Error ? err.message : '';
        const isRawFirebaseSdkMsg =
          raw.includes('Firebase Storage:') ||
          raw.includes('(storage/') ||
          raw.includes('error payload');
        const message =
          !raw || isRawFirebaseSdkMsg
            ? `Could not upload "${file.name}". Please try again.`
            : raw;
        errors.push(message);
      }
    }

    if (uploadAbortRef.current === controller) {
      uploadAbortRef.current = null;
    }
    setUploadProgress(null);

    if (errors.length > 0) {
      setUploadError(errors.join(' '));
    }

    if (uploadedItems.length > 0) {
      addStudyMediaBatch(uploadedItems, {
        onlyIfMissing: false,
        respectDeletions: false,
        silent: true,
      });

      if (localFallbackCount > 0) {
        setLocalStorageNotice(
          lastFallbackReason ||
            'Google Drive is not connected for this session yet, so this file was saved on this device.'
        );
        showToast({
          type: 'success',
          title: 'Saved to Media Vault',
          message: `${uploadedItems.length} ${kind}${uploadedItems.length > 1 ? 's' : ''} saved on this device.`,
        });
      } else if (!wasCancelled && driveUploadedCount > 0) {
        setLocalStorageNotice('');
        showToast({
          type: 'success',
          title: 'Saved & Synced to Google Drive',
          message: `${driveUploadedCount} ${kind}${driveUploadedCount > 1 ? 's' : ''} saved in Saved Media and Google Drive.`,
        });
      } else if (!wasCancelled) {
        showToast({
          type: 'success',
          title: 'Saved to Media Vault',
          message: `${uploadedItems.length} ${kind}${uploadedItems.length > 1 ? 's' : ''} saved and synced.`,
        });
      }
    }
  };

  const handleSyncMediaToDrive = async (item: StudyMediaItem) => {
    if (item.sourceType !== 'file') return;
    setUploadError('');
    if (!getDriveAccessToken()) {
      const ok = await handleConnectDrive();
      if (!ok) return;
    }

    setSyncingMediaId(item.id);
    try {
      setUploadProgress({
        kind: item.kind,
        fileName: item.fileName,
        pct: 0,
        stage: 'drive',
        currentIndex: 1,
        totalFiles: 1,
      });

      const migrated = await syncLocalAttachmentToDrive(item, 'vault', {
        onProgress: (pct) => {
          setUploadProgress({
            kind: item.kind,
            fileName: item.fileName,
            pct,
            stage: 'drive',
            currentIndex: 1,
            totalFiles: 1,
          });
        },
      });

      updateStudyMediaItem(item.id, {
        storagePath: migrated.storagePath,
        downloadUrl: migrated.downloadUrl,
        storageLocation: migrated.storageLocation,
        uploadedAt: migrated.uploadedAt,
      });

      showToast({
        type: 'success',
        title: 'Synced to Google Drive',
        message: `"${item.fileName}" is now saved in your Google Drive and synced across devices.`,
      });
    } catch (err: unknown) {
      setUploadError(
        err instanceof Error ? err.message : `Could not sync "${item.fileName}" to Google Drive.`
      );
    } finally {
      setSyncingMediaId(null);
      setUploadProgress(null);
    }
  };

  const handleAddVideoLink = () => {
    setVideoLinkError('');
    const result = parseVideoLinkUrl(videoUrlInput, videoTitleInput);
    if ('error' in result) {
      setVideoLinkError(result.error);
      return;
    }

    const nowIso = new Date().toISOString();
    const displayTitle =
      result.title?.trim() ||
      (result.platform === 'youtube' ? 'YouTube Video' : 'Saved Video Link');

    const newItem: StudyMediaItem = {
      id: `media_vlink_${result.id}`,
      userId: user?.uid,
      sourceType: 'video_link',
      kind: 'video',
      title: displayTitle,
      fileName: displayTitle,
      mimeType: 'video/link',
      sizeBytes: 0,
      storagePath: '',
      downloadUrl: result.url,
      storageLocation: 'cloud',
      uploadedAt: nowIso,
      url: result.url,
      platform: result.platform,
      embedUrl: result.embedUrl,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    addStudyMediaItem(newItem);
    setVideoUrlInput('');
    setVideoTitleInput('');
  };

  const totalImagesCount = useMemo(
    () => studyMedia.filter((m) => m.kind === 'image').length,
    [studyMedia]
  );
  const totalDocsCount = useMemo(
    () => studyMedia.filter((m) => m.kind === 'document').length,
    [studyMedia]
  );
  const totalVideosCount = useMemo(
    () => studyMedia.filter((m) => m.kind === 'video').length,
    [studyMedia]
  );

  const filteredMedia = useMemo(() => {
    const q = mediaSearch.trim().toLowerCase();
    return studyMedia.filter((item) => {
      if (mediaFilter !== 'all' && item.kind !== mediaFilter) return false;
      if (q) {
        const hay = `${item.title || ''} ${item.fileName || ''} ${item.url || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [studyMedia, mediaFilter, mediaSearch]);

  const filteredImages = useMemo(
    () => filteredMedia.filter((m) => m.kind === 'image' && m.sourceType === 'file'),
    [filteredMedia]
  );
  const filteredDocuments = useMemo(
    () => filteredMedia.filter((m) => m.kind === 'document' && m.sourceType === 'file'),
    [filteredMedia]
  );
  const filteredUploadedVideos = useMemo(
    () => filteredMedia.filter((m) => m.kind === 'video' && m.sourceType === 'file'),
    [filteredMedia]
  );
  const filteredVideoLinks = useMemo(
    () => filteredMedia.filter((m) => m.sourceType === 'video_link'),
    [filteredMedia]
  );

  // =========================================================================
  // SECTION 2 STATE: WRITTEN NOTES (Pure text/Markdown notes, zero media coupling)
  // =========================================================================
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(() =>
    studyNotes.length > 0 ? studyNotes[0].id : null
  );
  const [draft, setDraft] = useState<NoteDraftState>(() => {
    if (studyNotes.length > 0) return buildDraftFromNote(studyNotes[0]);
    const base = createEmptyNoteDraft();
    if (typeof window !== 'undefined') {
      try {
        const raw = window.localStorage.getItem(`${DRAFT_STORAGE_PREFIX}new`);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') {
            return {
              ...base,
              title: typeof parsed.title === 'string' ? parsed.title : base.title,
              subject: typeof parsed.subject === 'string' ? parsed.subject : base.subject,
              contentMarkdown:
                typeof parsed.contentMarkdown === 'string'
                  ? parsed.contentMarkdown
                  : base.contentMarkdown,
              tags: Array.isArray(parsed.tags) ? parsed.tags : base.tags,
              isPinned: typeof parsed.isPinned === 'boolean' ? parsed.isPinned : base.isPinned,
              isFavorite:
                typeof parsed.isFavorite === 'boolean' ? parsed.isFavorite : base.isFavorite,
            };
          }
        }
      } catch {
        // Ignore corrupt new-note draft
      }
    }
    return base;
  });

  const [searchQuery, setSearchQuery] = useState('');
  const [subjectFilter, setSubjectFilter] = useState<string>('all');
  const [tagFilter, setTagFilter] = useState<string>('all');
  const [favoritesOnly, setFavoritesOnly] = useState<boolean>(false);
  const [sortBy, setSortBy] = useState<SortField>('updatedAt');

  const [editorMode, setEditorMode] = useState<EditorMode>('split');
  const [tagInput, setTagInput] = useState('');
  const [customSubjectMode, setCustomSubjectMode] = useState(false);
  const [customSubjectInput, setCustomSubjectInput] = useState('');

  const [noteToDeleteId, setNoteToDeleteId] = useState<string | null>(null);
  const [isDeletingNote, setIsDeletingNote] = useState(false);
  const [pendingNavigationAction, setPendingNavigationAction] = useState<(() => void) | null>(
    null
  );

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const draftRef = useRef<NoteDraftState>(draft);
  const userStartedNewNoteRef = useRef<boolean>(false);

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  const currentNoteSignature = makeNoteSignature({
    title: draft.title,
    subject: draft.subject,
    contentMarkdown: draft.contentMarkdown,
    tags: draft.tags,
    isPinned: draft.isPinned,
    isFavorite: draft.isFavorite,
  });
  const isNoteDirty = currentNoteSignature !== draft.savedSignature;

  const allSubjects = useMemo(() => {
    const set = new Set<string>(DEFAULT_STUDY_SUBJECTS);
    for (const n of studyNotes) {
      if (n.subject) set.add(n.subject);
    }
    if (draft.subject) set.add(draft.subject);
    return Array.from(set);
  }, [studyNotes, draft.subject]);

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const n of studyNotes) {
      for (const t of n.tags || []) {
        if (t) set.add(t);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [studyNotes]);

  const filteredNotes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return [...studyNotes]
      .filter((n) => {
        if (subjectFilter !== 'all' && n.subject !== subjectFilter) return false;
        if (tagFilter !== 'all' && !(n.tags || []).includes(tagFilter)) return false;
        if (favoritesOnly && !n.isFavorite) return false;
        if (q) {
          const inTitle = n.title.toLowerCase().includes(q);
          const inBody = n.contentMarkdown.toLowerCase().includes(q);
          const inTags = (n.tags || []).some((t) => t.toLowerCase().includes(q));
          const inSubj = n.subject.toLowerCase().includes(q);
          if (!inTitle && !inBody && !inTags && !inSubj) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
        const aTime = new Date(a[sortBy] || a.updatedAt).getTime();
        const bTime = new Date(b[sortBy] || b.updatedAt).getTime();
        return bTime - aTime;
      });
  }, [studyNotes, searchQuery, subjectFilter, tagFilter, favoritesOnly, sortBy]);

  // Sync selected note when studyNotes hydrate or update externally (never synchronous setState in effect)
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const current = draftRef.current;
      const currentSig = makeNoteSignature({
        title: current.title,
        subject: current.subject,
        contentMarkdown: current.contentMarkdown,
        tags: current.tags,
        isPinned: current.isPinned,
        isFavorite: current.isFavorite,
      });

      if (current.isNew) {
        const isUntouchedNewDraft =
          !userStartedNewNoteRef.current &&
          currentSig === current.savedSignature &&
          !current.title.trim() &&
          !current.contentMarkdown.trim() &&
          current.tags.length === 0;

        if (isUntouchedNewDraft && studyNotes.length > 0) {
          const firstNote = studyNotes[0];
          setSelectedNoteId(firstNote.id);
          setDraft(buildDraftFromNote(firstNote));
        }
        return;
      }

      const remoteMatch = studyNotes.find((n) => n.id === current.id);
      const currentClean = currentSig === current.savedSignature;

      if (!remoteMatch) {
        if (currentClean) {
          if (studyNotes.length > 0) {
            setSelectedNoteId(studyNotes[0].id);
            setDraft(buildDraftFromNote(studyNotes[0]));
          } else {
            setSelectedNoteId(null);
            setDraft(createEmptyNoteDraft());
          }
        }
        return;
      }

      if (currentClean) {
        const remoteDraft = buildDraftFromNote(remoteMatch);
        if (remoteDraft.savedSignature !== current.savedSignature) {
          setDraft(remoteDraft);
        }
      }
    }, 0);

    return () => {
      window.clearTimeout(timer);
    };
  }, [studyNotes, isNoteDirty]);

  // Autosave dirty note draft to localStorage
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const key = `${DRAFT_STORAGE_PREFIX}${draft.isNew ? 'new' : draft.id}`;
    if (isNoteDirty) {
      try {
        window.localStorage.setItem(
          key,
          JSON.stringify({
            title: draft.title,
            subject: draft.subject,
            contentMarkdown: draft.contentMarkdown,
            tags: draft.tags,
            isPinned: draft.isPinned,
            isFavorite: draft.isFavorite,
            updatedAt: Date.now(),
          })
        );
      } catch {
        // Ignore quota errors
      }
    } else {
      try {
        window.localStorage.removeItem(key);
      } catch {
        // Ignore storage errors
      }
    }
  }, [draft, isNoteDirty]);

  const guardDirtyNavigation = (action: () => void) => {
    if (isNoteDirty) {
      setPendingNavigationAction(() => action);
    } else {
      action();
    }
  };

  const openNote = (note: StudyNote) => {
    guardDirtyNavigation(() => {
      userStartedNewNoteRef.current = false;
      setSelectedNoteId(note.id);
      setCustomSubjectMode(false);
      let nextDraft = buildDraftFromNote(note);

      try {
        const raw = window.localStorage.getItem(`${DRAFT_STORAGE_PREFIX}${note.id}`);
        if (raw) {
          const parsed = JSON.parse(raw);
          const noteTime = new Date(note.updatedAt).getTime();
          if (parsed?.updatedAt && parsed.updatedAt > noteTime) {
            nextDraft = {
              ...nextDraft,
              title: parsed.title ?? nextDraft.title,
              subject: parsed.subject ?? nextDraft.subject,
              contentMarkdown: parsed.contentMarkdown ?? nextDraft.contentMarkdown,
              tags: Array.isArray(parsed.tags) ? parsed.tags : nextDraft.tags,
              isPinned:
                typeof parsed.isPinned === 'boolean' ? parsed.isPinned : nextDraft.isPinned,
              isFavorite:
                typeof parsed.isFavorite === 'boolean' ? parsed.isFavorite : nextDraft.isFavorite,
            };
          }
        }
      } catch {
        // Ignore corrupt draft
      }
      setDraft(nextDraft);
    });
  };

  const startNewNote = () => {
    switchSection('notes');
    guardDirtyNavigation(() => {
      userStartedNewNoteRef.current = true;
      setSelectedNoteId(null);
      setCustomSubjectMode(false);
      setCustomSubjectInput('');
      setDraft(createEmptyNoteDraft());
    });
  };

  const resolveNoteSubject = (fallbackSubject: string) =>
    customSubjectMode && customSubjectInput.trim()
      ? customSubjectInput.trim()
      : fallbackSubject.trim() || DEFAULT_NOTE_SUBJECT;

  const handleSaveNote = () => {
    const resolvedSubject = resolveNoteSubject(draft.subject);
    userStartedNewNoteRef.current = false;

    if (draft.isNew) {
      const created = createStudyNote({
        id: draft.id,
        title: draft.title.trim() || 'Untitled Note',
        subject: resolvedSubject,
        contentMarkdown: draft.contentMarkdown,
        tags: draft.tags,
        isPinned: draft.isPinned,
        isFavorite: draft.isFavorite,
        attachments: [],
        videoLinks: [],
      });
      try {
        window.localStorage.removeItem(`${DRAFT_STORAGE_PREFIX}new`);
      } catch {
        // noop
      }
      setSelectedNoteId(created.id);
      setDraft(buildDraftFromNote(created));
      setCustomSubjectMode(false);
      setCustomSubjectInput('');
    } else {
      const updated = updateStudyNote(draft.id, {
        title: draft.title.trim() || 'Untitled Note',
        subject: resolvedSubject,
        contentMarkdown: draft.contentMarkdown,
        tags: draft.tags,
        isPinned: draft.isPinned,
        isFavorite: draft.isFavorite,
      });
      try {
        window.localStorage.removeItem(`${DRAFT_STORAGE_PREFIX}${draft.id}`);
      } catch {
        // noop
      }
      if (updated) {
        setDraft(buildDraftFromNote(updated));
        showToast({
          type: 'success',
          title: 'Note Saved',
          message: `"${updated.title}" updated.`,
        });
      }
      setCustomSubjectMode(false);
      setCustomSubjectInput('');
    }
  };

  const applyMarkdownFormat = (prefix: string, suffix = '', placeholder = 'text') => {
    const el = textareaRef.current;
    if (!el) {
      setDraft((prev) => ({
        ...prev,
        contentMarkdown: `${prev.contentMarkdown}${prev.contentMarkdown ? '\n' : ''}${prefix}${placeholder}${suffix}`,
      }));
      return;
    }

    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    const val = el.value;
    const selected = val.slice(start, end) || placeholder;
    const nextText = val.slice(0, start) + prefix + selected + suffix + val.slice(end);
    setDraft((prev) => ({ ...prev, contentMarkdown: nextText }));

    window.requestAnimationFrame(() => {
      el.focus();
      const cursorStart = start + prefix.length;
      const cursorEnd = cursorStart + selected.length;
      el.setSelectionRange(cursorStart, cursorEnd);
    });
  };

  const handleAddTag = () => {
    const cleaned = tagInput.trim().replace(/^#/, '');
    if (!cleaned) return;
    if (!draft.tags.includes(cleaned)) {
      setDraft((prev) => ({ ...prev, tags: [...prev.tags, cleaned] }));
    }
    setTagInput('');
  };

  const wordCount = useMemo(() => {
    const trimmed = draft.contentMarkdown.trim();
    if (!trimmed) return 0;
    return trimmed.split(/\s+/).length;
  }, [draft.contentMarkdown]);

  return (
    <div className="space-y-5 pb-12 animate-in fade-in duration-200">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-3xl font-bold tracking-tight text-zinc-900 dark:text-zinc-50 flex items-center gap-2.5">
            {activeSection === 'media' ? (
              <Images className="w-6 h-6 sm:w-7 sm:h-7 text-sky-600 dark:text-sky-400 shrink-0" />
            ) : (
              <FileText className="w-6 h-6 sm:w-7 sm:h-7 text-sky-600 dark:text-sky-400 shrink-0" />
            )}
            <span>Notes &amp; Media</span>
          </h1>
          <p className="text-xs sm:text-sm text-zinc-500 dark:text-zinc-400 mt-1">
            {activeSection === 'media'
              ? 'Save and sync your photos, documents, uploaded videos, and video links independently.'
              : 'Write and organize Markdown notes separately from your Saved Media files.'}
          </p>
        </div>

        <div className="flex items-center gap-2 self-stretch sm:self-auto">
          {activeSection === 'notes' ? (
            <button
              type="button"
              onClick={startNewNote}
              className="w-full sm:w-auto inline-flex items-center justify-center gap-1.5 px-4 py-2.5 min-h-[44px] bg-sky-600 hover:bg-sky-500 text-white font-semibold text-xs sm:text-sm rounded-xl shadow-xs transition whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>New Note</span>
            </button>
          ) : user ? (
            <button
              type="button"
              onClick={() => refreshDriveLibrary(true)}
              disabled={driveLibraryLoading || connectingDrive || isRestoringDrive}
              className="w-full sm:w-auto inline-flex items-center justify-center gap-1.5 px-4 py-2.5 min-h-[44px] bg-sky-600 hover:bg-sky-500 text-white font-semibold text-xs sm:text-sm rounded-xl shadow-xs transition whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
            >
              {driveLibraryLoading || connectingDrive || isRestoringDrive ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <RefreshCw className="w-4 h-4" />
              )}
              <span>
                {isDriveConnected
                  ? 'Sync Google Drive'
                  : isRestoringDrive
                    ? 'Connecting Drive...'
                    : 'Resume Google Drive'}
              </span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => loginWithGoogle()}
              className="w-full sm:w-auto inline-flex items-center justify-center gap-1.5 px-4 py-2.5 min-h-[44px] bg-sky-600 hover:bg-sky-500 text-white font-semibold text-xs sm:text-sm rounded-xl shadow-xs transition whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Cloud className="w-4 h-4" />
              <span>Sign in with Gmail</span>
            </button>
          )}
        </div>
      </div>

      {/* Strict 2-Part Mode Switcher: Saved Media Vault vs Written Notes */}
      <div
        role="tablist"
        aria-label="Notes and Media Sections"
        className="grid grid-cols-2 gap-2 p-1.5 rounded-2xl bg-zinc-100/90 dark:bg-zinc-900 border border-zinc-200/80 dark:border-zinc-800"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeSection === 'media'}
          onClick={() => switchSection('media')}
          className={`flex items-center justify-center sm:justify-between gap-2 px-3 sm:px-4 py-2.5 min-h-[46px] rounded-xl text-xs sm:text-sm font-semibold transition cursor-pointer ${
            activeSection === 'media'
              ? 'bg-white dark:bg-zinc-800 text-zinc-950 dark:text-zinc-50 shadow-xs border border-zinc-200/70 dark:border-zinc-700'
              : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
          }`}
        >
          <span className="flex items-center gap-2 min-w-0">
            <Images
              className={`w-4 h-4 shrink-0 ${
                activeSection === 'media' ? 'text-sky-600 dark:text-sky-400' : 'text-zinc-400'
              }`}
            />
            <span className="truncate">Saved Media</span>
          </span>
          <span className="px-2 py-0.5 rounded-md bg-zinc-100 dark:bg-zinc-700/80 text-[11px] font-mono tabular-nums text-zinc-700 dark:text-zinc-200 shrink-0">
            {studyMedia.length}
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeSection === 'notes'}
          onClick={() => switchSection('notes')}
          className={`flex items-center justify-center sm:justify-between gap-2 px-3 sm:px-4 py-2.5 min-h-[46px] rounded-xl text-xs sm:text-sm font-semibold transition cursor-pointer ${
            activeSection === 'notes'
              ? 'bg-white dark:bg-zinc-800 text-zinc-950 dark:text-zinc-50 shadow-xs border border-zinc-200/70 dark:border-zinc-700'
              : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
          }`}
        >
          <span className="flex items-center gap-2 min-w-0">
            <FileText
              className={`w-4 h-4 shrink-0 ${
                activeSection === 'notes' ? 'text-sky-600 dark:text-sky-400' : 'text-zinc-400'
              }`}
            />
            <span className="truncate">Written Notes</span>
          </span>
          <span className="px-2 py-0.5 rounded-md bg-zinc-100 dark:bg-zinc-700/80 text-[11px] font-mono tabular-nums text-zinc-700 dark:text-zinc-200 shrink-0">
            {studyNotes.length}
          </span>
        </button>
      </div>

      {/* ================================================================= */}
      {/* VIEW 1: SAVED MEDIA VAULT (Photos, Documents, Videos, Video URLs) */}
      {/* ================================================================= */}
      {activeSection === 'media' && (
        <div className="space-y-5">
          {/* Google Drive Connection Status Banner */}
          {!user ? (
            <div className="p-3.5 rounded-2xl bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/60 text-xs text-amber-900 dark:text-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <span>
                <strong>Guest Mode:</strong> Uploaded photos, documents, and videos are saved locally on this device. Sign in with Gmail to auto-connect Google Drive and access your Saved Media on every device.
              </span>
              <button
                type="button"
                onClick={() => loginWithGoogle()}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-white dark:bg-zinc-900 border border-amber-300 dark:border-amber-700 text-zinc-900 dark:text-zinc-100 font-semibold hover:bg-amber-100/50 transition shrink-0 cursor-pointer"
              >
                <Cloud className="w-3.5 h-3.5 text-sky-600" />
                <span>Sign in with Google</span>
              </button>
            </div>
          ) : isDriveConnected ? (
            <div className="p-3.5 rounded-2xl bg-emerald-50/80 dark:bg-emerald-950/30 border border-emerald-200/80 dark:border-emerald-900/60 text-xs text-emerald-900 dark:text-emerald-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <span className="flex items-start sm:items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5 sm:mt-0" />
                <span>
                  <strong>Google Drive Connected</strong> — Photos, documents, and videos upload straight to your <strong>Life OS Study Media</strong> folder and stay visible here automatically.
                </span>
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setDriveLibraryOpen(true);
                    if (driveLibraryFiles.length === 0 && !driveLibraryLoading) {
                      refreshDriveLibrary(false);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white dark:bg-zinc-900 border border-emerald-300 dark:border-emerald-700 text-emerald-800 dark:text-emerald-200 font-semibold hover:bg-emerald-100/60 dark:hover:bg-emerald-900/40 transition cursor-pointer"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  <span>Drive Folder</span>
                  {missingFromVaultDriveFiles.length > 0 && (
                    <span className="px-1.5 py-0.5 rounded-md bg-sky-600 text-white text-[10px] font-bold leading-none">
                      {missingFromVaultDriveFiles.length}
                    </span>
                  )}
                </button>
              </div>
            </div>
          ) : isRestoringDrive ? (
            <div className="p-3.5 rounded-2xl bg-sky-50/70 dark:bg-sky-950/30 border border-sky-200/70 dark:border-sky-800/60 text-xs text-sky-900 dark:text-sky-200 flex items-center gap-2.5">
              <Loader2 className="w-4 h-4 text-sky-600 dark:text-sky-400 animate-spin shrink-0" />
              <span>
                Connecting automatically to your Gmail&apos;s <strong>Google Drive</strong>...
              </span>
            </div>
          ) : (
            <div className="p-3.5 rounded-2xl bg-sky-50/80 dark:bg-sky-950/30 border border-sky-200/80 dark:border-sky-800/70 text-xs text-sky-900 dark:text-sky-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <span className="flex items-start gap-2 leading-relaxed">
                <Cloud className="w-4 h-4 mt-0.5 shrink-0 text-sky-600 dark:text-sky-400" />
                <span>
                  Your browser paused automatic <strong>Google Drive</strong> renewal after this refresh. Tap <strong>Resume Google Drive</strong> once to re-link Drive sync with your Gmail for this tab (15 GB free).
                </span>
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setDriveLibraryOpen(true)}
                  className="px-3 py-1.5 rounded-xl bg-white dark:bg-zinc-900 border border-sky-300 dark:border-sky-700 text-sky-700 dark:text-sky-300 font-semibold hover:bg-sky-100/60 transition cursor-pointer"
                >
                  Drive Folder
                </button>
                <button
                  type="button"
                  onClick={handleConnectDrive}
                  disabled={connectingDrive}
                  className="inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white font-semibold transition shrink-0 cursor-pointer disabled:opacity-60"
                >
                  {connectingDrive ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5" />
                  )}
                  <span>Resume Google Drive</span>
                </button>
              </div>
            </div>
          )}

          {/* Upload & Video URL Bar Card */}
          <div className="bg-white dark:bg-zinc-900 rounded-2xl sm:rounded-3xl border border-zinc-200/80 dark:border-zinc-800 shadow-xs p-4 sm:p-5 space-y-4">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
              <div>
                <h2 className="text-sm sm:text-base font-bold text-zinc-900 dark:text-zinc-100">
                  Save Media for Future Reference
                </h2>
                <p className="text-[11px] sm:text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                  Photos (10 MB max), Documents (20 MB max), Videos (up to 150 MB via Google Drive / on device), or YouTube &amp; web video URLs.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/*,.jpg,.jpeg,.png,.webp,.gif,.heic,.heif"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const picked = e.target.files ? Array.from(e.target.files) : [];
                    e.target.value = '';
                    handleUploadMediaFiles(picked, 'image');
                  }}
                />
                <button
                  type="button"
                  onClick={() => imageInputRef.current?.click()}
                  disabled={Boolean(uploadProgress)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] rounded-xl bg-sky-50 dark:bg-sky-950/60 hover:bg-sky-100 dark:hover:bg-sky-900/60 border border-sky-200/80 dark:border-sky-800/70 text-xs font-semibold text-sky-700 dark:text-sky-300 transition cursor-pointer disabled:opacity-50"
                >
                  <ImageIcon className="w-3.5 h-3.5 text-sky-500" />
                  <span>Upload Photo</span>
                </button>

                <input
                  ref={docInputRef}
                  type="file"
                  accept=".pdf,.txt,.md,.doc,.docx,.ppt,.pptx,application/pdf,text/plain"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const picked = e.target.files ? Array.from(e.target.files) : [];
                    e.target.value = '';
                    handleUploadMediaFiles(picked, 'document');
                  }}
                />
                <button
                  type="button"
                  onClick={() => docInputRef.current?.click()}
                  disabled={Boolean(uploadProgress)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] rounded-xl bg-indigo-50 dark:bg-indigo-950/60 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 border border-indigo-200/80 dark:border-indigo-800/70 text-xs font-semibold text-indigo-700 dark:text-indigo-300 transition cursor-pointer disabled:opacity-50"
                >
                  <FileIcon className="w-3.5 h-3.5 text-indigo-500" />
                  <span>Upload Document</span>
                </button>

                <input
                  ref={videoInputRef}
                  type="file"
                  accept="video/*,.mp4,.webm,.mov,.m4v,.3gp,.3g2,.mkv,.avi,.ogv,.mpeg,.mpg"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const picked = e.target.files ? Array.from(e.target.files) : [];
                    e.target.value = '';
                    handleUploadMediaFiles(picked, 'video');
                  }}
                />
                <button
                  type="button"
                  onClick={() => videoInputRef.current?.click()}
                  disabled={Boolean(uploadProgress)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] rounded-xl bg-emerald-50 dark:bg-emerald-950/60 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 border border-emerald-200/80 dark:border-emerald-800/70 text-xs font-semibold text-emerald-700 dark:text-emerald-300 transition cursor-pointer disabled:opacity-50"
                >
                  <Upload className="w-3.5 h-3.5 text-emerald-500" />
                  <span>Upload Video</span>
                </button>
              </div>
            </div>

            {localStorageNotice && (
              <div className="p-2.5 rounded-xl bg-sky-50/80 dark:bg-sky-950/30 border border-sky-200/80 dark:border-sky-900/60 text-[11px] text-sky-900 dark:text-sky-200 flex items-start justify-between gap-2">
                <span className="flex items-start gap-1.5 leading-relaxed">
                  <HardDrive className="w-3.5 h-3.5 mt-0.5 shrink-0 text-sky-600 dark:text-sky-400" />
                  <span>
                    {localStorageNotice} Files marked <strong>This device</strong> stay saved here and can be synced anytime with the <strong>Sync to Drive</strong> button.
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setLocalStorageNotice('')}
                  aria-label="Dismiss notice"
                  className="text-sky-700 dark:text-sky-300 hover:opacity-75 cursor-pointer shrink-0"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {uploadProgress && (
              <div className="p-3 rounded-xl bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800 space-y-2">
                <div className="flex items-center justify-between gap-2 text-xs font-semibold text-sky-700 dark:text-sky-300">
                  <span className="flex items-center gap-1.5 min-w-0">
                    <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                    <span className="truncate">
                      {uploadProgress.stage === 'drive'
                        ? 'Uploading to Google Drive'
                        : uploadProgress.stage === 'local'
                          ? 'Saving on device'
                          : 'Uploading'}{' '}
                      {uploadProgress.kind}
                      {uploadProgress.totalFiles > 1
                        ? ` (${uploadProgress.currentIndex}/${uploadProgress.totalFiles})`
                        : ''}
                      : {uploadProgress.fileName}
                    </span>
                  </span>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="font-mono tabular-nums">{uploadProgress.pct}%</span>
                    <button
                      type="button"
                      onClick={handleCancelUpload}
                      className="px-2 py-0.5 rounded-md bg-white/80 dark:bg-zinc-900/80 border border-sky-300 dark:border-sky-700 text-[11px] font-semibold text-sky-800 dark:text-sky-200 hover:bg-rose-50 hover:border-rose-300 hover:text-rose-700 dark:hover:bg-rose-950/50 dark:hover:text-rose-300 transition cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
                <progress
                  value={uploadProgress.pct}
                  max={100}
                  aria-label={`Upload progress ${uploadProgress.pct}%`}
                  className="w-full h-1.5 rounded-full overflow-hidden accent-sky-600 [&::-webkit-progress-bar]:bg-sky-100 dark:[&::-webkit-progress-bar]:bg-sky-900 [&::-webkit-progress-value]:bg-sky-600 [&::-moz-progress-bar]:bg-sky-600"
                />
              </div>
            )}

            {uploadError && (
              <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300 flex items-start justify-between gap-2">
                <span>{uploadError}</span>
                <button
                  type="button"
                  onClick={() => setUploadError('')}
                  aria-label="Dismiss error"
                  className="hover:opacity-75 cursor-pointer shrink-0"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* Add Video URL Form */}
            <div className="p-3 rounded-2xl bg-zinc-50/80 dark:bg-zinc-800/40 border border-zinc-200/70 dark:border-zinc-800 space-y-2">
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="url"
                  value={videoUrlInput}
                  onChange={(e) => {
                    setVideoUrlInput(e.target.value);
                    if (videoLinkError) setVideoLinkError('');
                  }}
                  placeholder="Paste YouTube or external video URL (https://...)"
                  className="flex-1 px-3 py-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-xl text-xs text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
                <input
                  type="text"
                  value={videoTitleInput}
                  onChange={(e) => setVideoTitleInput(e.target.value)}
                  placeholder="Video title (optional)"
                  className="sm:w-48 px-3 py-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-xl text-xs text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
                <button
                  type="button"
                  onClick={handleAddVideoLink}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold hover:opacity-90 transition shrink-0 cursor-pointer"
                >
                  <Youtube className="w-3.5 h-3.5 text-rose-500" />
                  <span>Save Video URL</span>
                </button>
              </div>
              {videoLinkError && (
                <p className="text-[11px] text-rose-600 dark:text-rose-400 font-medium">
                  {videoLinkError}
                </p>
              )}
            </div>
          </div>

          {/* Media Library Filters & Search */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="grid grid-cols-4 sm:inline-flex items-center gap-1 p-1 rounded-xl bg-zinc-100 dark:bg-zinc-900 border border-zinc-200/80 dark:border-zinc-800">
              {(
                [
                  { id: 'all', label: 'All', count: studyMedia.length },
                  { id: 'image', label: 'Photos', count: totalImagesCount },
                  { id: 'document', label: 'Docs', count: totalDocsCount },
                  { id: 'video', label: 'Videos', count: totalVideosCount },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setMediaFilter(tab.id)}
                  className={`px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap flex items-center justify-center gap-1.5 ${
                    mediaFilter === tab.id
                      ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-50 shadow-2xs'
                      : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200'
                  }`}
                >
                  <span>{tab.label}</span>
                  <span className="font-mono tabular-nums text-[10px] text-zinc-400 dark:text-zinc-500">
                    {tab.count}
                  </span>
                </button>
              ))}
            </div>

            <div className="relative sm:w-64">
              <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={mediaSearch}
                onChange={(e) => setMediaSearch(e.target.value)}
                placeholder="Search saved files or videos..."
                className="w-full pl-8 pr-3 py-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl text-xs text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>
          </div>

          {/* Rendered Media Vault */}
          {filteredMedia.length === 0 ? (
            <div className="bg-white dark:bg-zinc-900 rounded-2xl sm:rounded-3xl border border-dashed border-zinc-300 dark:border-zinc-800 py-14 px-6 text-center space-y-3">
              <FolderOpen className="w-9 h-9 text-zinc-400 mx-auto opacity-70" />
              <div className="space-y-1 max-w-md mx-auto">
                <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  {studyMedia.length === 0
                    ? 'Your Saved Media Vault is Empty'
                    : 'No Saved Media Matches This Filter'}
                </h3>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed">
                  {studyMedia.length === 0
                    ? 'Upload photos, PDFs/documents, or videos above—or connect Google Drive to automatically load your Drive media. Nothing here is tied to individual written notes.'
                    : 'Try clearing your search or switching back to "All".'}
                </p>
              </div>
            </div>
          ) : (
            <div className="space-y-6">
              {/* Photos Grid */}
              {filteredImages.length > 0 && (
                <section className="bg-white dark:bg-zinc-900 rounded-2xl sm:rounded-3xl border border-zinc-200/80 dark:border-zinc-800 p-4 sm:p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-600 dark:text-zinc-300 flex items-center gap-1.5">
                      <ImageIcon className="w-3.5 h-3.5 text-sky-500" />
                      <span>Photos ({filteredImages.length})</span>
                    </h3>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
                    {filteredImages.map((item) => (
                      <StudyImageCard
                        key={item.id}
                        att={item}
                        onOpenLightbox={() => setLightboxMedia(item)}
                        onRemove={() => setMediaToDelete(item)}
                        onSyncToDrive={user ? () => handleSyncMediaToDrive(item) : undefined}
                        isSyncingToDrive={syncingMediaId === item.id}
                      />
                    ))}
                  </div>
                </section>
              )}

              {/* Documents List */}
              {filteredDocuments.length > 0 && (
                <section className="bg-white dark:bg-zinc-900 rounded-2xl sm:rounded-3xl border border-zinc-200/80 dark:border-zinc-800 p-4 sm:p-5 space-y-3">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-600 dark:text-zinc-300 flex items-center gap-1.5">
                    <FileIcon className="w-3.5 h-3.5 text-indigo-500" />
                    <span>Documents ({filteredDocuments.length})</span>
                  </h3>
                  <div className="space-y-2">
                    {filteredDocuments.map((item) => (
                      <StudyDocumentRow
                        key={item.id}
                        att={item}
                        onRemove={() => setMediaToDelete(item)}
                        onSyncToDrive={user ? () => handleSyncMediaToDrive(item) : undefined}
                        isSyncingToDrive={syncingMediaId === item.id}
                      />
                    ))}
                  </div>
                </section>
              )}

              {/* Uploaded Videos & Saved Video URLs */}
              {(filteredUploadedVideos.length > 0 || filteredVideoLinks.length > 0) && (
                <section className="bg-white dark:bg-zinc-900 rounded-2xl sm:rounded-3xl border border-zinc-200/80 dark:border-zinc-800 p-4 sm:p-5 space-y-3">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-600 dark:text-zinc-300 flex items-center gap-1.5">
                    <Video className="w-3.5 h-3.5 text-emerald-500" />
                    <span>
                      Videos ({filteredUploadedVideos.length + filteredVideoLinks.length})
                    </span>
                  </h3>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                    {filteredUploadedVideos.map((item) => (
                      <StudyVideoCard
                        key={item.id}
                        att={item}
                        onRemove={() => setMediaToDelete(item)}
                        onSyncToDrive={user ? () => handleSyncMediaToDrive(item) : undefined}
                        isSyncingToDrive={syncingMediaId === item.id}
                      />
                    ))}

                    {filteredVideoLinks.map((vlink) => (
                      <div
                        key={vlink.id}
                        className="p-3 rounded-2xl bg-zinc-50 dark:bg-zinc-800/40 border border-zinc-200/80 dark:border-zinc-800 space-y-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-zinc-800 dark:text-zinc-200 truncate flex items-center gap-1.5">
                            <Youtube className="w-3.5 h-3.5 text-rose-500 shrink-0" />
                            <span className="truncate">
                              {vlink.title ||
                                (vlink.platform === 'youtube'
                                  ? 'YouTube Reference'
                                  : 'External Video')}
                            </span>
                          </span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {vlink.url && (
                              <a
                                href={vlink.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-[11px] font-semibold text-sky-600 dark:text-sky-400 hover:underline flex items-center gap-0.5"
                              >
                                <ExternalLink className="w-3 h-3" />
                                <span>Open</span>
                              </a>
                            )}
                            <button
                              type="button"
                              onClick={() => setMediaToDelete(vlink)}
                              className="p-1 text-zinc-400 hover:text-rose-600 cursor-pointer"
                              aria-label={`Remove ${vlink.title || 'video link'}`}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                        {vlink.platform === 'youtube' && vlink.embedUrl ? (
                          <div className="aspect-video rounded-xl overflow-hidden bg-black">
                            <iframe
                              src={vlink.embedUrl}
                              title={vlink.title || 'YouTube Study Video'}
                              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                              allowFullScreen
                              className="w-full h-full border-0"
                            />
                          </div>
                        ) : (
                          <p className="text-[11px] text-zinc-500 dark:text-zinc-400 break-all">
                            {vlink.url || vlink.downloadUrl}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </div>
          )}
        </div>
      )}

      {/* ================================================================= */}
      {/* VIEW 2: WRITTEN NOTES (Pure Markdown Editor & Note Directory)     */}
      {/* ================================================================= */}
      {activeSection === 'notes' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Left Sidebar Directory (4 cols on desktop) */}
          <div className="lg:col-span-4 bg-white dark:bg-zinc-900 rounded-2xl sm:rounded-3xl border border-zinc-200/80 dark:border-zinc-800 shadow-xs p-3.5 sm:p-4 space-y-3">
            {/* Search */}
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search written notes, tags, subjects..."
                className="w-full pl-8 pr-3 py-2 bg-zinc-50 dark:bg-zinc-800/80 border border-zinc-200 dark:border-zinc-700 rounded-xl text-xs text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>

            {/* Subject, Sort, Favorites filters */}
            <div className="grid grid-cols-2 gap-2">
              <select
                value={subjectFilter}
                onChange={(e) => setSubjectFilter(e.target.value)}
                aria-label="Filter by subject"
                className="px-2.5 py-1.5 bg-zinc-50 dark:bg-zinc-800/80 border border-zinc-200 dark:border-zinc-700 rounded-xl text-xs font-medium text-zinc-700 dark:text-zinc-200"
              >
                <option value="all">All Subjects</option>
                {allSubjects.map((subj) => (
                  <option key={subj} value={subj}>
                    {subj}
                  </option>
                ))}
              </select>

              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as SortField)}
                aria-label="Sort notes by"
                className="px-2.5 py-1.5 bg-zinc-50 dark:bg-zinc-800/80 border border-zinc-200 dark:border-zinc-700 rounded-xl text-xs font-medium text-zinc-700 dark:text-zinc-200"
              >
                <option value="updatedAt">Sort: Updated</option>
                <option value="createdAt">Sort: Created</option>
              </select>
            </div>

            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setFavoritesOnly((prev) => !prev)}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition cursor-pointer ${
                  favoritesOnly
                    ? 'bg-amber-50 dark:bg-amber-950/50 border-amber-300 dark:border-amber-700 text-amber-700 dark:text-amber-300'
                    : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-400'
                }`}
              >
                <Star className={`w-3 h-3 ${favoritesOnly ? 'fill-amber-500 text-amber-500' : ''}`} />
                <span>Favourites</span>
              </button>

              <span className="text-[11px] font-mono tabular-nums text-zinc-400">
                {filteredNotes.length} {filteredNotes.length === 1 ? 'note' : 'notes'}
              </span>
            </div>

            {/* Interactive Tag filter strip */}
            {allTags.length > 0 && (
              <div className="flex items-center gap-1 overflow-x-auto no-scrollbar pb-0.5">
                <button
                  type="button"
                  onClick={() => setTagFilter('all')}
                  className={`px-2 py-0.5 rounded-md text-[11px] font-medium whitespace-nowrap transition cursor-pointer ${
                    tagFilter === 'all'
                      ? 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900'
                      : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400'
                  }`}
                >
                  All Tags
                </button>
                {allTags.map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setTagFilter(tagFilter === t ? 'all' : t)}
                    className={`px-2 py-0.5 rounded-md text-[11px] font-medium whitespace-nowrap transition cursor-pointer ${
                      tagFilter === t
                        ? 'bg-sky-600 text-white'
                        : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-700'
                    }`}
                  >
                    #{t}
                  </button>
                ))}
              </div>
            )}

            {/* Notes List */}
            <div className="space-y-1.5 max-h-[460px] overflow-y-auto pr-0.5">
              {filteredNotes.length === 0 ? (
                <div className="py-8 text-center text-xs text-zinc-400 dark:text-zinc-500">
                  <FolderOpen className="w-6 h-6 mx-auto mb-1.5 opacity-60" />
                  {studyNotes.length === 0 ? 'No written notes yet.' : 'No notes match current filters.'}
                </div>
              ) : (
                filteredNotes.map((note) => {
                  const isSelected = !draft.isNew && selectedNoteId === note.id;
                  return (
                    <button
                      key={note.id}
                      type="button"
                      onClick={() => openNote(note)}
                      className={`w-full text-left p-2.5 rounded-xl border transition cursor-pointer ${
                        isSelected
                          ? 'bg-sky-50 dark:bg-sky-950/60 border-sky-300 dark:border-sky-800 shadow-2xs'
                          : 'bg-zinc-50/60 dark:bg-zinc-800/40 border-zinc-200/70 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                          {note.title}
                        </p>
                        <div className="flex items-center gap-1 shrink-0">
                          {note.isPinned && <Pin className="w-3 h-3 text-sky-500" />}
                          {note.isFavorite && (
                            <Star className="w-3 h-3 text-amber-500 fill-amber-500" />
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 text-[10px] text-zinc-500 dark:text-zinc-400 mt-1 truncate">
                        <span className="font-semibold text-sky-600 dark:text-sky-400">
                          {note.subject || DEFAULT_NOTE_SUBJECT}
                        </span>
                        <span>·</span>
                        <span>{new Date(note.updatedAt).toLocaleDateString()}</span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* Right Editor & Preview Workspace (8 cols on desktop) */}
          <div className="lg:col-span-8 bg-white dark:bg-zinc-900 rounded-2xl sm:rounded-3xl border border-zinc-200/80 dark:border-zinc-800 shadow-xs p-4 sm:p-6 space-y-4">
            {/* Metadata Row */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-zinc-100 dark:border-zinc-800">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
                  {draft.isNew ? 'New Written Note' : 'Editing Note'}
                </span>
                {isNoteDirty ? (
                  <span className="text-[11px] font-semibold text-amber-600 dark:text-amber-400">
                    · Unsaved changes
                  </span>
                ) : (
                  !draft.isNew && (
                    <span className="text-[11px] text-emerald-600 dark:text-emerald-400 font-medium">
                      · Saved
                    </span>
                  )
                )}
                <span className="text-[11px] text-zinc-400 font-mono tabular-nums">
                  · {wordCount} {wordCount === 1 ? 'word' : 'words'}
                </span>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => setDraft((prev) => ({ ...prev, isPinned: !prev.isPinned }))}
                  aria-pressed={draft.isPinned}
                  className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer ${
                    draft.isPinned
                      ? 'bg-sky-50 dark:bg-sky-950/60 border-sky-300 dark:border-sky-800 text-sky-700 dark:text-sky-300'
                      : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-400'
                  }`}
                >
                  <Pin className="w-3.5 h-3.5" />
                  <span>{draft.isPinned ? 'Pinned' : 'Pin'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => setDraft((prev) => ({ ...prev, isFavorite: !prev.isFavorite }))}
                  aria-pressed={draft.isFavorite}
                  className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer ${
                    draft.isFavorite
                      ? 'bg-amber-50 dark:bg-amber-950/50 border-amber-300 dark:border-amber-800 text-amber-700 dark:text-amber-300'
                      : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-400'
                  }`}
                >
                  <Star
                    className={`w-3.5 h-3.5 ${draft.isFavorite ? 'fill-amber-500 text-amber-500' : ''}`}
                  />
                  <span>Favourite</span>
                </button>

                {!draft.isNew && (
                  <button
                    type="button"
                    onClick={() => setNoteToDeleteId(draft.id)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Delete</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={handleSaveNote}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold shadow-xs transition whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>Save Note</span>
                </button>
              </div>
            </div>

            {/* Title & Subject */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label className="block text-[11px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 mb-1">
                  Note Title
                </label>
                <input
                  type="text"
                  value={draft.title}
                  onChange={(e) => setDraft((prev) => ({ ...prev, title: e.target.value }))}
                  placeholder="e.g. Project Ideas, Formulas, Reading Summary..."
                  className="w-full px-3.5 py-2 bg-zinc-50 dark:bg-zinc-800/80 border border-zinc-200 dark:border-zinc-700 rounded-xl text-sm font-semibold text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-[11px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                    Subject / Category
                  </label>
                  <button
                    type="button"
                    onClick={() => setCustomSubjectMode((prev) => !prev)}
                    className="text-[11px] text-sky-600 dark:text-sky-400 hover:underline font-medium cursor-pointer"
                  >
                    {customSubjectMode ? 'Choose preset' : '+ Custom'}
                  </button>
                </div>
                {customSubjectMode ? (
                  <input
                    type="text"
                    value={customSubjectInput}
                    onChange={(e) => setCustomSubjectInput(e.target.value)}
                    placeholder="Enter subject name..."
                    className="w-full px-3 py-2 bg-zinc-50 dark:bg-zinc-800/80 border border-zinc-200 dark:border-zinc-700 rounded-xl text-xs font-medium text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                  />
                ) : (
                  <select
                    value={draft.subject}
                    onChange={(e) => setDraft((prev) => ({ ...prev, subject: e.target.value }))}
                    className="w-full px-3 py-2 bg-zinc-50 dark:bg-zinc-800/80 border border-zinc-200 dark:border-zinc-700 rounded-xl text-xs font-medium text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                  >
                    {allSubjects.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            {/* Tags Editor */}
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5">
                <Tag className="w-3.5 h-3.5 text-zinc-400" />
                <input
                  type="text"
                  value={tagInput}
                  onChange={(e) => setTagInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ',') {
                      e.preventDefault();
                      handleAddTag();
                    }
                  }}
                  placeholder="Add tag + Enter"
                  className="w-36 px-2.5 py-1 bg-zinc-50 dark:bg-zinc-800/80 border border-zinc-200 dark:border-zinc-700 rounded-lg text-xs text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
                <button
                  type="button"
                  onClick={handleAddTag}
                  className="px-2 py-1 text-xs font-semibold bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 rounded-lg text-zinc-700 dark:text-zinc-300 cursor-pointer"
                >
                  Add
                </button>
              </div>
              {draft.tags.map((tag) => (
                <span
                  key={tag}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 text-xs font-medium border border-sky-200/70 dark:border-sky-800/60"
                >
                  #{tag}
                  <button
                    type="button"
                    onClick={() =>
                      setDraft((prev) => ({
                        ...prev,
                        tags: prev.tags.filter((t) => t !== tag),
                      }))
                    }
                    aria-label={`Remove tag ${tag}`}
                    className="hover:text-rose-500 cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>

            {/* Formatting Toolbar & View Mode Switcher */}
            <div className="flex flex-wrap items-center justify-between gap-2 p-2 rounded-xl bg-zinc-50 dark:bg-zinc-800/50 border border-zinc-200/80 dark:border-zinc-800">
              <div className="flex items-center flex-wrap gap-0.5">
                {MARKDOWN_TOOLBAR_ACTIONS.map((btn) => {
                  const Icon = btn.icon;
                  return (
                    <button
                      key={btn.label}
                      type="button"
                      title={btn.label}
                      aria-label={btn.label}
                      onClick={() => applyMarkdownFormat(btn.prefix, btn.suffix, btn.placeholder)}
                      className="p-1.5 rounded-lg text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/70 dark:hover:bg-zinc-700 transition cursor-pointer"
                    >
                      <Icon className="w-3.5 h-3.5" />
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-1 bg-white dark:bg-zinc-900 p-0.5 rounded-lg border border-zinc-200 dark:border-zinc-700">
                {[
                  { id: 'write', label: 'Write', icon: Edit3 },
                  { id: 'split', label: 'Split', icon: Split },
                  { id: 'preview', label: 'Preview', icon: Eye },
                ].map((mode) => {
                  const Icon = mode.icon;
                  return (
                    <button
                      key={mode.id}
                      type="button"
                      onClick={() => setEditorMode(mode.id as EditorMode)}
                      className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold transition cursor-pointer ${
                        editorMode === mode.id
                          ? 'bg-sky-600 text-white'
                          : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200'
                      }`}
                    >
                      <Icon className="w-3 h-3" />
                      <span className="hidden sm:inline">{mode.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Markdown Editor & Live Preview */}
            <div
              className={`grid gap-4 ${
                editorMode === 'split' ? 'grid-cols-1 md:grid-cols-2' : 'grid-cols-1'
              }`}
            >
              {(editorMode === 'write' || editorMode === 'split') && (
                <textarea
                  ref={textareaRef}
                  rows={16}
                  value={draft.contentMarkdown}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, contentMarkdown: e.target.value }))
                  }
                  placeholder="# Write your notes here&#10;&#10;Capture key concepts, checklists (`- [ ]`), tables, or formulas..."
                  className="w-full min-h-[320px] p-3.5 bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700 rounded-2xl text-sm font-mono text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-sky-500 resize-y"
                />
              )}

              {(editorMode === 'preview' || editorMode === 'split') && (
                <div className="min-h-[320px] max-h-[520px] overflow-y-auto p-4 rounded-2xl bg-zinc-50/50 dark:bg-zinc-950/60 border border-zinc-200/80 dark:border-zinc-800">
                  <MarkdownPreview content={draft.contentMarkdown} />
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MODALS & CONFIRMATION DIALOGS                                     */}
      {/* ================================================================= */}

      {/* Google Drive Media Folder Inspection & Restore Modal */}
      {driveLibraryOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs"
          onClick={() => setDriveLibraryOpen(false)}
        >
          <div
            className="w-full max-w-2xl max-h-[85vh] bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl shadow-2xl flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 sm:px-5 py-3.5 border-b border-zinc-100 dark:border-zinc-800 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-sm sm:text-base font-bold text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
                  <Cloud className="w-4 h-4 text-sky-500 shrink-0" />
                  <span>Google Drive Study Media Folder</span>
                </h3>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
                  Files in your Google Drive &ldquo;Life OS Study Media&rdquo; folder
                </p>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => refreshDriveLibrary(false)}
                  disabled={driveLibraryLoading || connectingDrive}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 transition cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${driveLibraryLoading ? 'animate-spin' : ''}`} />
                  <span>Refresh</span>
                </button>
                <button
                  type="button"
                  onClick={() => setDriveLibraryOpen(false)}
                  aria-label="Close Google Drive library"
                  className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-3">
              {!isDriveConnected ? (
                <div className="p-6 text-center rounded-2xl bg-sky-50/70 dark:bg-sky-950/30 border border-sky-200 dark:border-sky-800 space-y-3">
                  <Cloud className="w-7 h-7 text-sky-600 dark:text-sky-400 mx-auto" />
                  <p className="text-xs text-sky-900 dark:text-sky-100">
                    Connect Google Drive to view and restore files saved in your Life OS Study Media folder.
                  </p>
                  <button
                    type="button"
                    onClick={() => refreshDriveLibrary(true)}
                    disabled={connectingDrive}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold transition cursor-pointer disabled:opacity-60"
                  >
                    {connectingDrive ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="w-3.5 h-3.5" />
                    )}
                    <span>Connect Google Drive</span>
                  </button>
                </div>
              ) : driveLibraryLoading ? (
                <div className="py-12 flex flex-col items-center justify-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                  <Loader2 className="w-5 h-5 animate-spin text-sky-500" />
                  <span>Scanning your Google Drive (Life OS Study Media)...</span>
                </div>
              ) : driveLibraryError ? (
                <div className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300 space-y-2">
                  <p>{driveLibraryError}</p>
                  <button
                    type="button"
                    onClick={() => refreshDriveLibrary(false)}
                    className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold cursor-pointer"
                  >
                    Try Again
                  </button>
                </div>
              ) : visibleDriveLibraryFiles.length === 0 ? (
                <div className="py-12 text-center text-xs text-zinc-500 dark:text-zinc-400 space-y-1">
                  <FolderOpen className="w-7 h-7 mx-auto opacity-50" />
                  <p>No files found in your Google Drive &ldquo;Life OS Study Media&rdquo; folder yet.</p>
                </div>
              ) : (
                <>
                  {missingFromVaultDriveFiles.length > 0 && (
                    <div className="p-3 rounded-xl bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                      <span className="text-sky-900 dark:text-sky-100">
                        <strong>{missingFromVaultDriveFiles.length}</strong>{' '}
                        {missingFromVaultDriveFiles.length === 1 ? 'file is' : 'files are'} not currently shown in Saved Media.
                      </span>
                      <button
                        type="button"
                        onClick={() => handleImportDriveFiles(missingFromVaultDriveFiles)}
                        disabled={importingDriveFiles}
                        className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white font-semibold transition shrink-0 cursor-pointer disabled:opacity-60"
                      >
                        {importingDriveFiles ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Plus className="w-3.5 h-3.5" />
                        )}
                        <span>Restore All ({missingFromVaultDriveFiles.length})</span>
                      </button>
                    </div>
                  )}

                  <div className="space-y-2">
                    {visibleDriveLibraryFiles.map((file) => {
                      const inVault = savedDriveFileIds.has(file.id);
                      const KindIcon =
                        file.kind === 'image'
                          ? ImageIcon
                          : file.kind === 'video'
                            ? Video
                            : FileIcon;
                      return (
                        <div
                          key={file.id}
                          className="p-2.5 sm:p-3 rounded-xl bg-zinc-50 dark:bg-zinc-800/50 border border-zinc-200/80 dark:border-zinc-800 flex items-center justify-between gap-2.5 text-xs"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div className="w-8 h-8 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 flex items-center justify-center shrink-0">
                              <KindIcon className="w-4 h-4 text-sky-500" />
                            </div>
                            <div className="min-w-0">
                              <p className="font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                                {file.name}
                              </p>
                              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                                {file.kind.toUpperCase()} · {formatFileSize(file.sizeBytes)}
                              </p>
                            </div>
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            <a
                              href={file.webViewLink}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="p-1.5 rounded-lg text-zinc-500 hover:text-sky-600 dark:hover:text-sky-400"
                              title="Open in Google Drive"
                              aria-label={`Open ${file.name} in Google Drive`}
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </a>

                            {inVault ? (
                              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-100/80 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 text-[11px] font-semibold">
                                <Check className="w-3 h-3" />
                                <span>In Vault</span>
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => handleImportDriveFiles([file])}
                                disabled={importingDriveFiles}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-semibold transition cursor-pointer disabled:opacity-60"
                              >
                                <Plus className="w-3 h-3" />
                                <span>Add to Vault</span>
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Image Lightbox Modal */}
      <StudyImageLightbox
        att={lightboxMedia}
        onClose={() => setLightboxMedia(null)}
      />

      {/* Unsaved Written Note Navigation Guard */}
      <ConfirmDialog
        isOpen={Boolean(pendingNavigationAction)}
        title="Discard Unsaved Note Changes?"
        message="You have unsaved edits in your current Written Note. Switching now will leave them unsaved."
        confirmText="Discard Changes"
        isDestructive
        onConfirm={() => {
          const fn = pendingNavigationAction;
          setPendingNavigationAction(null);
          if (fn) fn();
        }}
        onCancel={() => setPendingNavigationAction(null)}
      />

      {/* Delete Saved Media Guard (Mandatory explicit confirmation before deleting Drive files) */}
      {(() => {
        const target = mediaToDelete;
        const isFile = target?.sourceType === 'file';
        const isDriveFile = Boolean(
          target && isFile && isDriveAttachmentPath(target.storagePath)
        );
        const needsConnectForDriveDelete = isDriveFile && !isDriveConnected;
        const labelName = target?.title || target?.fileName || 'this item';

        return (
          <ConfirmDialog
            isOpen={Boolean(target)}
            isLoading={isDeletingMedia}
            title={
              isDriveFile
                ? needsConnectForDriveDelete
                  ? 'Remove Google Drive File?'
                  : 'Delete File from Google Drive?'
                : 'Remove from Saved Media?'
            }
            message={
              !target
                ? ''
                : isDriveFile
                  ? needsConnectForDriveDelete
                    ? `"${labelName}" is stored in your Google Drive, which isn't connected in this session yet. Connect Google Drive to delete it permanently from Drive too, or remove it from the app view only.`
                    : `This will permanently delete "${labelName}" from your Google Drive (Life OS Study Media) and remove it from Saved Media.`
                  : `Remove "${labelName}" from your Saved Media?`
            }
            confirmText={
              isDriveFile
                ? needsConnectForDriveDelete
                  ? 'Connect Drive & Delete'
                  : 'Delete from Drive'
                : 'Remove'
            }
            isDestructive
            secondaryAction={
              needsConnectForDriveDelete && target
                ? {
                    label: 'Remove from App Only',
                    variant: 'default',
                    onClick: async () => {
                      setIsDeletingMedia(true);
                      try {
                        await deleteStudyMediaItem(target.id, { deleteRemoteFile: false });
                        setMediaToDelete(null);
                      } finally {
                        setIsDeletingMedia(false);
                      }
                    },
                  }
                : undefined
            }
            onConfirm={async () => {
              if (!target) return;
              setIsDeletingMedia(true);
              try {
                if (needsConnectForDriveDelete) {
                  const ok = await handleConnectDrive();
                  if (!ok) return;
                }
                await deleteStudyMediaItem(target.id, { deleteRemoteFile: true });
                if (isDriveFile && getDriveAccessToken()) {
                  const deletedDriveId = extractDriveFileId(target.storagePath);
                  setDriveLibraryFiles((prev) =>
                    prev.filter((f) => f.id !== deletedDriveId)
                  );
                }
                setMediaToDelete(null);
              } catch (err: unknown) {
                setUploadError(
                  err instanceof Error ? err.message : `Could not delete "${labelName}".`
                );
              } finally {
                setIsDeletingMedia(false);
              }
            }}
            onCancel={() => {
              if (!isDeletingMedia) setMediaToDelete(null);
            }}
          />
        );
      })()}

      {/* Delete Written Note Guard (Never deletes Saved Media or Drive files) */}
      <ConfirmDialog
        isOpen={Boolean(noteToDeleteId)}
        isLoading={isDeletingNote}
        title="Delete Written Note?"
        message="This will permanently delete this written note. Any photos, documents, or videos in Saved Media and Google Drive remain untouched."
        confirmText="Delete Note"
        isDestructive
        onConfirm={async () => {
          const id = noteToDeleteId;
          if (!id) return;
          setIsDeletingNote(true);
          try {
            const remaining = studyNotes.filter((n) => n.id !== id);
            await deleteStudyNote(id);
            if (remaining.length > 0) {
              setSelectedNoteId(remaining[0].id);
              setDraft(buildDraftFromNote(remaining[0]));
            } else {
              setSelectedNoteId(null);
              setDraft(createEmptyNoteDraft());
            }
            setNoteToDeleteId(null);
          } finally {
            setIsDeletingNote(false);
          }
        }}
        onCancel={() => {
          if (!isDeletingNote) setNoteToDeleteId(null);
        }}
      />
    </div>
  );
}
