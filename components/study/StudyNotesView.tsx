'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLifeOS } from '@/context/LifeOSContext';
import {
  DEFAULT_STUDY_SUBJECTS,
  StudyNote,
  StudyNoteAttachment,
  StudyNoteVideoLink,
} from '@/lib/types';
import { parseVideoLinkUrl } from '@/lib/study-service';
import {
  uploadStudyAttachmentDetailed,
  deleteStudyAttachmentFile,
  syncLocalAttachmentToDrive,
  UploadCancelledError,
} from '@/lib/study-storage-service';
import { connectGoogleDrive, getDriveAccessToken } from '@/lib/firebase';
import { isDriveAttachmentPath } from '@/lib/study-drive-service';
import {
  StudyDocumentRow,
  StudyImageCard,
  StudyImageLightbox,
  StudyVideoCard,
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
} from 'lucide-react';

type EditorMode = 'split' | 'write' | 'preview';
type SortField = 'updatedAt' | 'createdAt';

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
  id: string; // existing id or pending new id
  isNew: boolean;
  title: string;
  subject: string;
  contentMarkdown: string;
  tags: string[];
  isPinned: boolean;
  isFavorite: boolean;
  attachments: StudyNoteAttachment[];
  videoLinks: StudyNoteVideoLink[];
  savedSignature: string;
}

const DRAFT_STORAGE_PREFIX = 'lifeos_study_note_draft_';

function makeSignature(d: Omit<NoteDraftState, 'savedSignature' | 'id' | 'isNew'>): string {
  return JSON.stringify({
    title: d.title,
    subject: d.subject,
    contentMarkdown: d.contentMarkdown,
    tags: d.tags,
    isPinned: d.isPinned,
    isFavorite: d.isFavorite,
    attachments: d.attachments.map((a) => a.id),
    videoLinks: d.videoLinks.map((v) => v.id),
  });
}

function buildDraftFromNote(note: StudyNote): NoteDraftState {
  const base = {
    title: note.title,
    subject: note.subject,
    contentMarkdown: note.contentMarkdown,
    tags: [...(note.tags || [])],
    isPinned: Boolean(note.isPinned),
    isFavorite: Boolean(note.isFavorite),
    attachments: [...(note.attachments || [])],
    videoLinks: [...(note.videoLinks || [])],
  };
  return {
    id: note.id,
    isNew: false,
    ...base,
    savedSignature: makeSignature(base),
  };
}

function createEmptyDraft(): NoteDraftState {
  const pendingId = `note_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const base = {
    title: '',
    subject: 'Mathematics',
    contentMarkdown: '',
    tags: [] as string[],
    isPinned: false,
    isFavorite: false,
    attachments: [] as StudyNoteAttachment[],
    videoLinks: [] as StudyNoteVideoLink[],
  };
  return {
    id: pendingId,
    isNew: true,
    ...base,
    savedSignature: makeSignature(base),
  };
}

export function StudyNotesView() {
  const {
    user,
    loginWithGoogle,
    studyNotes,
    createStudyNote,
    updateStudyNote,
    deleteStudyNote,
    showToast,
  } = useLifeOS();

  const isDriveConnected = useDriveTokenState();
  const [connectingDrive, setConnectingDrive] = useState(false);
  const [syncingAttachmentId, setSyncingAttachmentId] = useState<string | null>(null);

  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(() =>
    studyNotes.length > 0 ? studyNotes[0].id : null
  );
  const [draft, setDraft] = useState<NoteDraftState>(() => {
    if (studyNotes.length > 0) return buildDraftFromNote(studyNotes[0]);
    return createEmptyDraft();
  });

  // List filters
  const [searchQuery, setSearchQuery] = useState('');
  const [subjectFilter, setSubjectFilter] = useState<string>('all');
  const [tagFilter, setTagFilter] = useState<string>('all');
  const [favoritesOnly, setFavoritesOnly] = useState<boolean>(false);
  const [sortBy, setSortBy] = useState<SortField>('updatedAt');

  // Editor controls
  const [editorMode, setEditorMode] = useState<EditorMode>('split');
  const [tagInput, setTagInput] = useState('');
  const [customSubjectMode, setCustomSubjectMode] = useState(false);
  const [customSubjectInput, setCustomSubjectInput] = useState('');

  // Attachment & Video upload states
  const [uploadProgress, setUploadProgress] = useState<{
    kind: 'image' | 'document' | 'video';
    fileName: string;
    pct: number;
    stage: 'drive' | 'cloud' | 'local';
    currentIndex: number;
    totalFiles: number;
  } | null>(null);
  const [uploadError, setUploadError] = useState<string>('');
  const [localStorageNotice, setLocalStorageNotice] = useState<string>('');
  const [videoUrlInput, setVideoUrlInput] = useState('');
  const [videoTitleInput, setVideoTitleInput] = useState('');
  const [videoLinkError, setVideoLinkError] = useState('');
  const [lightboxImage, setLightboxImage] = useState<StudyNoteAttachment | null>(null);

  // Dialog guards
  const [noteToDeleteId, setNoteToDeleteId] = useState<string | null>(null);
  const [isDeletingNote, setIsDeletingNote] = useState(false);
  const [attachmentToDelete, setAttachmentToDelete] = useState<StudyNoteAttachment | null>(null);
  const [isDeletingAttachment, setIsDeletingAttachment] = useState(false);
  const [pendingNavigationAction, setPendingNavigationAction] = useState<(() => void) | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const docInputRef = useRef<HTMLInputElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const draftRef = useRef<NoteDraftState>(draft);
  const studyNotesRef = useRef<StudyNote[]>(studyNotes);

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useEffect(() => {
    studyNotesRef.current = studyNotes;
  }, [studyNotes]);

  useEffect(() => {
    return () => {
      uploadAbortRef.current?.abort();
    };
  }, []);

  const currentSignature = makeSignature({
    title: draft.title,
    subject: draft.subject,
    contentMarkdown: draft.contentMarkdown,
    tags: draft.tags,
    isPinned: draft.isPinned,
    isFavorite: draft.isFavorite,
    attachments: draft.attachments,
    videoLinks: draft.videoLinks,
  });
  const isDirty = currentSignature !== draft.savedSignature;

  // All available subjects (default + user custom subjects)
  const allSubjects = useMemo(() => {
    const set = new Set<string>(DEFAULT_STUDY_SUBJECTS);
    for (const n of studyNotes) {
      if (n.subject) set.add(n.subject);
    }
    if (draft.subject) set.add(draft.subject);
    return Array.from(set);
  }, [studyNotes, draft.subject]);

  // All tags across notes
  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const n of studyNotes) {
      for (const t of n.tags || []) {
        if (t) set.add(t);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [studyNotes]);

  // Filter & sort notes list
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

  // Autosave dirty draft to localStorage
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const key = `${DRAFT_STORAGE_PREFIX}${draft.isNew ? 'new' : draft.id}`;
    if (isDirty) {
      try {
        window.localStorage.setItem(
          key,
          JSON.stringify({
            title: draft.title,
            subject: draft.subject,
            contentMarkdown: draft.contentMarkdown,
            tags: draft.tags,
            updatedAt: Date.now(),
          })
        );
      } catch {
        // Ignore quota errors
      }
    }
  }, [draft, isDirty]);

  const guardDirtyNavigation = (action: () => void) => {
    if (isDirty) {
      setPendingNavigationAction(() => action);
    } else {
      action();
    }
  };

  const openNote = (note: StudyNote) => {
    guardDirtyNavigation(() => {
      setSelectedNoteId(note.id);
      setCustomSubjectMode(false);
      setUploadError('');
      setVideoLinkError('');
      let nextDraft = buildDraftFromNote(note);

      // Restore unsaved local draft if present and newer than note.updatedAt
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
    guardDirtyNavigation(() => {
      setSelectedNoteId(null);
      setCustomSubjectMode(false);
      setUploadError('');
      setVideoLinkError('');
      setDraft(createEmptyDraft());
    });
  };

  const handleSaveNote = () => {
    const resolvedSubject =
      customSubjectMode && customSubjectInput.trim()
        ? customSubjectInput.trim()
        : draft.subject.trim() || 'Other';

    if (draft.isNew) {
      const created = createStudyNote({
        id: draft.id,
        title: draft.title.trim() || 'Untitled Study Note',
        subject: resolvedSubject,
        contentMarkdown: draft.contentMarkdown,
        tags: draft.tags,
        isPinned: draft.isPinned,
        isFavorite: draft.isFavorite,
        attachments: draft.attachments,
        videoLinks: draft.videoLinks,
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
        title: draft.title.trim() || 'Untitled Study Note',
        subject: resolvedSubject,
        contentMarkdown: draft.contentMarkdown,
        tags: draft.tags,
        isPinned: draft.isPinned,
        isFavorite: draft.isFavorite,
        attachments: draft.attachments,
        videoLinks: draft.videoLinks,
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
          title: 'Study Note Saved',
          message: `"${updated.title}" updated.`,
        });
      }
      setCustomSubjectMode(false);
      setCustomSubjectInput('');
    }
  };

  // Helper to mutate an attachment/video immediately on persisted notes (so uploads are durable)
  const syncMediaToSavedNote = (
    nextAttachments: StudyNoteAttachment[],
    nextVideoLinks: StudyNoteVideoLink[]
  ) => {
    if (!draft.isNew) {
      updateStudyNote(draft.id, {
        attachments: nextAttachments,
        videoLinks: nextVideoLinks,
      });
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

  const handleConnectDrive = async (): Promise<boolean> => {
    setConnectingDrive(true);
    setUploadError('');
    try {
      await connectGoogleDrive();
      setLocalStorageNotice('');
      showToast({
        type: 'success',
        title: 'Google Drive Connected',
        message: 'Uploaded photos, documents, and videos will now sync automatically across your devices.',
      });
      return true;
    } catch (err: unknown) {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'auth/popup-closed-by-user') {
        showToast({
          type: 'info',
          title: 'Google Drive Cancelled',
          message: 'Google Drive sign-in popup was closed before completing.',
        });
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
  };

  const handleUploadFiles = async (
    pickedFiles: File[],
    kind: 'image' | 'document' | 'video'
  ) => {
    if (!pickedFiles || pickedFiles.length === 0) return;
    setUploadError('');

    const targetNoteId = draftRef.current.id;
    const targetIsNew = draftRef.current.isNew;

    const controller = new AbortController();
    uploadAbortRef.current = controller;

    const uploadedList: StudyNoteAttachment[] = [];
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
          targetNoteId,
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
        uploadedList.push(attachment);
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
            ? `Could not attach "${file.name}". Please try again.`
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

    if (uploadedList.length > 0) {
      if (!targetIsNew) {
        const savedNote = studyNotesRef.current.find((n) => n.id === targetNoteId);
        const baseAttachments =
          savedNote?.attachments ??
          (draftRef.current.id === targetNoteId ? draftRef.current.attachments : []);
        const mergedAttachments = [...baseAttachments, ...uploadedList];
        updateStudyNote(targetNoteId, { attachments: mergedAttachments });

        setDraft((prev) => {
          if (prev.id !== targetNoteId) return prev;
          const next = { ...prev, attachments: mergedAttachments };
          return {
            ...next,
            savedSignature: makeSignature({
              title: prev.title,
              subject: prev.subject,
              contentMarkdown: prev.contentMarkdown,
              tags: prev.tags,
              isPinned: prev.isPinned,
              isFavorite: prev.isFavorite,
              attachments: mergedAttachments,
              videoLinks: prev.videoLinks,
            }),
          };
        });
      } else {
        setDraft((prev) => {
          if (prev.id !== targetNoteId) return prev;
          return {
            ...prev,
            attachments: [...prev.attachments, ...uploadedList],
          };
        });
      }

      if (localFallbackCount > 0) {
        setLocalStorageNotice(
          lastFallbackReason ||
            'Google Drive is not connected for this session yet, so this file was saved on this device.'
        );
        showToast({
          type: 'success',
          title: 'Saved on This Device',
          message: `${uploadedList.length} ${kind}${uploadedList.length > 1 ? 's' : ''} attached and ready to play on this device.`,
        });
      } else if (!wasCancelled && driveUploadedCount > 0) {
        setLocalStorageNotice('');
        showToast({
          type: 'success',
          title: 'Synced to Google Drive',
          message: `${driveUploadedCount} ${kind}${driveUploadedCount > 1 ? 's' : ''} saved in your Google Drive (Life OS Study Media).`,
        });
      } else if (!wasCancelled) {
        showToast({
          type: 'success',
          title: 'File Uploaded',
          message: `${uploadedList.length} ${kind}${uploadedList.length > 1 ? 's' : ''} uploaded and synced to cloud.`,
        });
      }
    }
  };

  const handleSyncAttachmentToDrive = async (att: StudyNoteAttachment) => {
    setUploadError('');
    if (!getDriveAccessToken()) {
      const ok = await handleConnectDrive();
      if (!ok) return;
    }

    const targetNoteId = draftRef.current.id;
    const targetIsNew = draftRef.current.isNew;
    setSyncingAttachmentId(att.id);
    try {
      setUploadProgress({
        kind: att.kind,
        fileName: att.fileName,
        pct: 0,
        stage: 'drive',
        currentIndex: 1,
        totalFiles: 1,
      });

      const migrated = await syncLocalAttachmentToDrive(att, targetNoteId, {
        onProgress: (pct) => {
          setUploadProgress({
            kind: att.kind,
            fileName: att.fileName,
            pct,
            stage: 'drive',
            currentIndex: 1,
            totalFiles: 1,
          });
        },
      });

      if (!targetIsNew) {
        const savedNote = studyNotesRef.current.find((n) => n.id === targetNoteId);
        const baseAttachments =
          savedNote?.attachments ??
          (draftRef.current.id === targetNoteId ? draftRef.current.attachments : []);
        const nextAttachments = baseAttachments.map((a) => (a.id === att.id ? migrated : a));
        updateStudyNote(targetNoteId, { attachments: nextAttachments });
        setDraft((prev) => {
          if (prev.id !== targetNoteId) return prev;
          return {
            ...prev,
            attachments: nextAttachments,
            savedSignature: makeSignature({
              title: prev.title,
              subject: prev.subject,
              contentMarkdown: prev.contentMarkdown,
              tags: prev.tags,
              isPinned: prev.isPinned,
              isFavorite: prev.isFavorite,
              attachments: nextAttachments,
              videoLinks: prev.videoLinks,
            }),
          };
        });
      } else {
        setDraft((prev) => {
          if (prev.id !== targetNoteId) return prev;
          return {
            ...prev,
            attachments: prev.attachments.map((a) => (a.id === att.id ? migrated : a)),
          };
        });
      }

      showToast({
        type: 'success',
        title: 'Synced to Google Drive',
        message: `"${att.fileName}" is now saved in your Google Drive and synced across devices.`,
      });
    } catch (err: unknown) {
      setUploadError(
        err instanceof Error ? err.message : `Could not sync "${att.fileName}" to Google Drive.`
      );
    } finally {
      setSyncingAttachmentId(null);
      setUploadProgress(null);
    }
  };

  const executeRemoveAttachment = async (
    att: StudyNoteAttachment,
    deleteRemoteFile = true
  ) => {
    const current = draftRef.current;
    const nextAttachments = current.attachments.filter((a) => a.id !== att.id);
    setDraft((prev) => {
      if (prev.id !== current.id) return prev;
      return {
        ...prev,
        attachments: prev.attachments.filter((a) => a.id !== att.id),
      };
    });
    if (!current.isNew) {
      updateStudyNote(current.id, {
        attachments: nextAttachments,
        videoLinks: current.videoLinks,
      });
    }
    if (deleteRemoteFile) {
      await deleteStudyAttachmentFile(att.storagePath);
    }
  };

  const handleRequestRemoveAttachment = (att: StudyNoteAttachment) => {
    setAttachmentToDelete(att);
  };

  const handleAddVideoLink = () => {
    setVideoLinkError('');
    const result = parseVideoLinkUrl(videoUrlInput, videoTitleInput);
    if ('error' in result) {
      setVideoLinkError(result.error);
      return;
    }
    const nextLinks = [...draft.videoLinks, result];
    setDraft((prev) => ({ ...prev, videoLinks: nextLinks }));
    syncMediaToSavedNote(draft.attachments, nextLinks);
    setVideoUrlInput('');
    setVideoTitleInput('');
  };

  const handleRemoveVideoLink = (id: string) => {
    const nextLinks = draft.videoLinks.filter((v) => v.id !== id);
    setDraft((prev) => ({ ...prev, videoLinks: nextLinks }));
    syncMediaToSavedNote(draft.attachments, nextLinks);
  };

  const imageAttachments = draft.attachments.filter((a) => a.kind === 'image');
  const documentAttachments = draft.attachments.filter((a) => a.kind === 'document');
  const videoAttachments = draft.attachments.filter((a) => a.kind === 'video');

  return (
    <div className="space-y-5 pb-12 animate-in fade-in duration-200">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-3xl font-bold tracking-tight text-zinc-900 dark:text-zinc-50 flex items-center gap-2.5">
            <FileText className="w-6 h-6 sm:w-7 sm:h-7 text-sky-600 dark:text-sky-400 shrink-0" />
            <span>Study Notes</span>
          </h1>
          <p className="text-xs sm:text-sm text-zinc-500 dark:text-zinc-400 mt-1">
            Rich Markdown study notes by subject with images, documents, and video references
          </p>
        </div>

        <button
          type="button"
          onClick={startNewNote}
          className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 min-h-[44px] bg-sky-600 hover:bg-sky-500 text-white font-semibold text-xs sm:text-sm rounded-xl shadow-xs transition self-stretch sm:self-auto whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="w-4 h-4" />
          <span>New Note</span>
        </button>
      </div>

      {/* Main Split Workspace: Notes Directory + Editor */}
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
              placeholder="Search notes, tags, subjects..."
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
                {studyNotes.length === 0 ? 'No study notes yet.' : 'No notes match current filters.'}
              </div>
            ) : (
              filteredNotes.map((note) => {
                const isSelected = !draft.isNew && draft.id === note.id;
                const mediaCount = (note.attachments?.length || 0) + (note.videoLinks?.length || 0);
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
                        {note.isFavorite && <Star className="w-3 h-3 text-amber-500 fill-amber-500" />}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 text-[10px] text-zinc-500 dark:text-zinc-400 mt-1 truncate">
                      <span className="font-semibold text-sky-600 dark:text-sky-400">
                        {note.subject}
                      </span>
                      <span>·</span>
                      <span>{new Date(note.updatedAt).toLocaleDateString()}</span>
                      {mediaCount > 0 && (
                        <>
                          <span>·</span>
                          <span>{mediaCount} media</span>
                        </>
                      )}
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
                {draft.isNew ? 'New Study Note' : 'Editing Note'}
              </span>
              {isDirty ? (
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
                <Star className={`w-3.5 h-3.5 ${draft.isFavorite ? 'fill-amber-500 text-amber-500' : ''}`} />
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
                placeholder="e.g. Electrostatics — Gauss's Law Summary"
                className="w-full px-3.5 py-2 bg-zinc-50 dark:bg-zinc-800/80 border border-zinc-200 dark:border-zinc-700 rounded-xl text-sm font-semibold text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-[11px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                  Subject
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
                rows={14}
                value={draft.contentMarkdown}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, contentMarkdown: e.target.value }))
                }
                placeholder="# Formula Sheet & Key Concepts&#10;&#10;Write in Markdown with **bold**, checklists (`- [ ]`), tables, or formulas..."
                className="w-full min-h-[280px] p-3.5 bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700 rounded-2xl text-sm font-mono text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-sky-500 resize-y"
              />
            )}

            {(editorMode === 'preview' || editorMode === 'split') && (
              <div className="min-h-[280px] max-h-[480px] overflow-y-auto p-4 rounded-2xl bg-zinc-50/50 dark:bg-zinc-950/60 border border-zinc-200/80 dark:border-zinc-800">
                <MarkdownPreview content={draft.contentMarkdown} />
              </div>
            )}
          </div>

          {/* Media, Attachments & Video Section */}
          <div className="pt-4 border-t border-zinc-100 dark:border-zinc-800 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-700 dark:text-zinc-300">
                  Attachments &amp; Video References
                </h3>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                  Images (10 MB max), Documents (20 MB max), Videos (up to 150 MB via Google Drive / on device), or YouTube / Web Video URLs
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
                    handleUploadFiles(picked, 'image');
                  }}
                />
                <button
                  type="button"
                  onClick={() => imageInputRef.current?.click()}
                  disabled={Boolean(uploadProgress)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 transition cursor-pointer disabled:opacity-50"
                >
                  <ImageIcon className="w-3.5 h-3.5 text-sky-500" />
                  <span>Image</span>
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
                    handleUploadFiles(picked, 'document');
                  }}
                />
                <button
                  type="button"
                  onClick={() => docInputRef.current?.click()}
                  disabled={Boolean(uploadProgress)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 transition cursor-pointer disabled:opacity-50"
                >
                  <FileIcon className="w-3.5 h-3.5 text-indigo-500" />
                  <span>Document</span>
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
                    handleUploadFiles(picked, 'video');
                  }}
                />
                <button
                  type="button"
                  onClick={() => videoInputRef.current?.click()}
                  disabled={Boolean(uploadProgress)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 transition cursor-pointer disabled:opacity-50"
                >
                  <Upload className="w-3.5 h-3.5 text-emerald-500" />
                  <span>Upload Video</span>
                </button>
              </div>
            </div>

            {!user ? (
              <div className="p-2.5 rounded-xl bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/60 text-[11px] text-amber-800 dark:text-amber-300 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <span>
                  Guest mode: uploaded images, documents, and videos are stored locally on this device. Sign in with Google to sync notes &amp; Google Drive media across devices.
                </span>
                <button
                  type="button"
                  onClick={() => loginWithGoogle()}
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-900 border border-amber-300 dark:border-amber-700 text-zinc-900 dark:text-zinc-100 font-semibold hover:bg-amber-100/50 transition shrink-0 cursor-pointer"
                >
                  <Cloud className="w-3.5 h-3.5 text-sky-600" />
                  <span>Sign in with Google</span>
                </button>
              </div>
            ) : isDriveConnected ? (
              <div className="p-2.5 rounded-xl bg-emerald-50/80 dark:bg-emerald-950/30 border border-emerald-200/80 dark:border-emerald-900/60 text-[11px] text-emerald-900 dark:text-emerald-200 flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span>
                    <strong>Google Drive connected</strong> — photos, documents, and videos sync automatically to your <strong>Life OS Study Media</strong> folder.
                  </span>
                </span>
              </div>
            ) : (
              <div className="p-2.5 rounded-xl bg-sky-50/80 dark:bg-sky-950/30 border border-sky-200/80 dark:border-sky-800/70 text-[11px] text-sky-900 dark:text-sky-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <span className="flex items-start gap-1.5 leading-relaxed">
                  <Cloud className="w-3.5 h-3.5 mt-0.5 shrink-0 text-sky-600 dark:text-sky-400" />
                  <span>
                    Connect <strong>Google Drive</strong> for this session to automatically sync uploaded photos, documents, and videos across all your devices (15 GB free).
                  </span>
                </span>
                <button
                  type="button"
                  onClick={handleConnectDrive}
                  disabled={connectingDrive}
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold transition shrink-0 cursor-pointer disabled:opacity-60"
                >
                  {connectingDrive ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5" />
                  )}
                  <span>Connect Google Drive</span>
                </button>
              </div>
            )}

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
                          ? 'Saving'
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
                  className="flex-1 px-3 py-1.5 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg text-xs text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
                <input
                  type="text"
                  value={videoTitleInput}
                  onChange={(e) => setVideoTitleInput(e.target.value)}
                  placeholder="Video title (optional)"
                  className="sm:w-44 px-3 py-1.5 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg text-xs text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
                <button
                  type="button"
                  onClick={handleAddVideoLink}
                  className="inline-flex items-center justify-center gap-1 px-3.5 py-1.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold hover:opacity-90 transition shrink-0 cursor-pointer"
                >
                  <Youtube className="w-3.5 h-3.5 text-rose-500" />
                  <span>Add Video URL</span>
                </button>
              </div>
              {videoLinkError && (
                <p className="text-[11px] text-rose-600 dark:text-rose-400 font-medium">
                  {videoLinkError}
                </p>
              )}
            </div>

            {/* Rendered Images Gallery */}
            {imageAttachments.length > 0 && (
              <div className="space-y-2">
                <h4 className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                  Images ({imageAttachments.length})
                </h4>
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2.5">
                  {imageAttachments.map((att) => (
                    <StudyImageCard
                      key={att.id}
                      att={att}
                      onOpenLightbox={setLightboxImage}
                      onRemove={handleRequestRemoveAttachment}
                      onSyncToDrive={user ? handleSyncAttachmentToDrive : undefined}
                      isSyncingToDrive={syncingAttachmentId === att.id}
                    />
                  ))}
                </div>
              </div>
            )}

            {/* Rendered Documents List */}
            {documentAttachments.length > 0 && (
              <div className="space-y-2">
                <h4 className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                  Documents ({documentAttachments.length})
                </h4>
                <div className="space-y-1.5">
                  {documentAttachments.map((att) => (
                    <StudyDocumentRow
                      key={att.id}
                      att={att}
                      onRemove={handleRequestRemoveAttachment}
                      onSyncToDrive={user ? handleSyncAttachmentToDrive : undefined}
                      isSyncingToDrive={syncingAttachmentId === att.id}
                    />
                  ))}
                </div>
              </div>
            )}

            {/* Rendered Uploaded Videos + Video URLs */}
            {(videoAttachments.length > 0 || draft.videoLinks.length > 0) && (
              <div className="space-y-3">
                <h4 className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                  Videos ({videoAttachments.length + draft.videoLinks.length})
                </h4>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {draft.videoLinks.map((vlink) => (
                    <div
                      key={vlink.id}
                      className="p-3 rounded-2xl bg-zinc-50 dark:bg-zinc-800/40 border border-zinc-200/80 dark:border-zinc-800 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-zinc-800 dark:text-zinc-200 truncate flex items-center gap-1.5">
                          <Youtube className="w-3.5 h-3.5 text-rose-500 shrink-0" />
                          {vlink.title || (vlink.platform === 'youtube' ? 'YouTube Reference' : 'External Video')}
                        </span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <a
                            href={vlink.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-[11px] font-semibold text-sky-600 dark:text-sky-400 hover:underline flex items-center gap-0.5"
                          >
                            <ExternalLink className="w-3 h-3" />
                            <span>Open</span>
                          </a>
                          <button
                            type="button"
                            onClick={() => handleRemoveVideoLink(vlink.id)}
                            className="p-1 text-zinc-400 hover:text-rose-600 cursor-pointer"
                            aria-label="Remove video link"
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
                          {vlink.url}
                        </p>
                      )}
                    </div>
                  ))}

                  {videoAttachments.map((att) => (
                    <StudyVideoCard
                      key={att.id}
                      att={att}
                      onRemove={handleRequestRemoveAttachment}
                      onSyncToDrive={user ? handleSyncAttachmentToDrive : undefined}
                      isSyncingToDrive={syncingAttachmentId === att.id}
                    />
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Image Lightbox Modal */}
      <StudyImageLightbox att={lightboxImage} onClose={() => setLightboxImage(null)} />

      {/* Unsaved Changes Navigation Guard */}
      <ConfirmDialog
        isOpen={Boolean(pendingNavigationAction)}
        title="Discard Unsaved Note Changes?"
        message="You have unsaved edits in your current Study Note. Switching now will leave them unsaved."
        confirmText="Discard Changes"
        isDestructive
        onConfirm={() => {
          const fn = pendingNavigationAction;
          setPendingNavigationAction(null);
          if (fn) fn();
        }}
        onCancel={() => setPendingNavigationAction(null)}
      />

      {/* Delete Single Attachment Guard (Mandatory explicit confirmation for Google Drive deletions) */}
      {(() => {
        const target = attachmentToDelete;
        const isDriveFile = Boolean(target && isDriveAttachmentPath(target.storagePath));
        const needsConnectForDriveDelete = isDriveFile && !isDriveConnected;
        return (
          <ConfirmDialog
            isOpen={Boolean(target)}
            isLoading={isDeletingAttachment}
            title={
              isDriveFile
                ? needsConnectForDriveDelete
                  ? 'Remove Google Drive File?'
                  : 'Delete File from Google Drive?'
                : 'Delete Attachment?'
            }
            message={
              !target
                ? ''
                : isDriveFile
                  ? needsConnectForDriveDelete
                    ? `"${target.fileName}" is stored in your Google Drive, which isn't connected in this session yet. Connect Google Drive to permanently delete it from Drive too, or detach it from this note only.`
                    : `This will permanently delete "${target.fileName}" from your Google Drive (Life OS Study Media) and remove it from this study note.`
                  : `Remove "${target.fileName}" from this study note?`
            }
            confirmText={
              isDriveFile
                ? needsConnectForDriveDelete
                  ? 'Connect Drive & Delete'
                  : 'Delete from Drive'
                : 'Delete File'
            }
            isDestructive
            secondaryAction={
              needsConnectForDriveDelete && target
                ? {
                    label: 'Detach from Note Only',
                    variant: 'default',
                    onClick: async () => {
                      setIsDeletingAttachment(true);
                      try {
                        await executeRemoveAttachment(target, false);
                        setAttachmentToDelete(null);
                      } finally {
                        setIsDeletingAttachment(false);
                      }
                    },
                  }
                : undefined
            }
            onConfirm={async () => {
              if (!target) return;
              setIsDeletingAttachment(true);
              try {
                if (needsConnectForDriveDelete) {
                  const ok = await handleConnectDrive();
                  if (!ok) return;
                }
                await executeRemoveAttachment(target, true);
                setAttachmentToDelete(null);
              } catch (err: unknown) {
                setUploadError(
                  err instanceof Error ? err.message : `Could not delete "${target.fileName}".`
                );
              } finally {
                setIsDeletingAttachment(false);
              }
            }}
            onCancel={() => {
              if (!isDeletingAttachment) setAttachmentToDelete(null);
            }}
          />
        );
      })()}

      {/* Delete Note Guard */}
      {(() => {
        const noteToDelete = noteToDeleteId
          ? studyNotes.find((n) => n.id === noteToDeleteId) || null
          : null;
        const driveFiles = (noteToDelete?.attachments || []).filter((a) =>
          isDriveAttachmentPath(a.storagePath)
        );
        const needsConnectForDriveDelete = driveFiles.length > 0 && !isDriveConnected;
        const filePreviewList = driveFiles
          .slice(0, 3)
          .map((f) => f.fileName)
          .join(', ');

        const finalizeDeleteNote = async (id: string) => {
          const remaining = studyNotes.filter((n) => n.id !== id);
          await deleteStudyNote(id);
          if (remaining.length > 0) {
            setSelectedNoteId(remaining[0].id);
            setDraft(buildDraftFromNote(remaining[0]));
          } else {
            setSelectedNoteId(null);
            setDraft(createEmptyDraft());
          }
        };

        return (
          <ConfirmDialog
            isOpen={Boolean(noteToDeleteId)}
            isLoading={isDeletingNote}
            title={
              driveFiles.length > 0
                ? 'Delete Study Note & Google Drive Files?'
                : 'Delete Study Note?'
            }
            message={
              driveFiles.length > 0
                ? needsConnectForDriveDelete
                  ? `This note includes ${driveFiles.length} file${driveFiles.length > 1 ? 's' : ''} in Google Drive (${filePreviewList}${driveFiles.length > 3 ? ', ...' : ''}). Connect Google Drive to delete those files from Drive too, or delete the note only.`
                  : `This will permanently delete "${noteToDelete?.title || 'this note'}" and delete ${driveFiles.length} file${driveFiles.length > 1 ? 's' : ''} from your Google Drive (${filePreviewList}${driveFiles.length > 3 ? ', ...' : ''}).`
                : 'This will permanently delete this study note and any attached files.'
            }
            confirmText={
              needsConnectForDriveDelete ? 'Connect Drive & Delete All' : 'Delete Note'
            }
            isDestructive
            secondaryAction={
              needsConnectForDriveDelete && noteToDeleteId
                ? {
                    label: 'Delete Note Only (Keep Drive Files)',
                    variant: 'destructive',
                    onClick: async () => {
                      const id = noteToDeleteId;
                      setIsDeletingNote(true);
                      try {
                        await finalizeDeleteNote(id);
                        setNoteToDeleteId(null);
                      } finally {
                        setIsDeletingNote(false);
                      }
                    },
                  }
                : undefined
            }
            onConfirm={async () => {
              const id = noteToDeleteId;
              if (!id) return;
              setIsDeletingNote(true);
              try {
                if (needsConnectForDriveDelete) {
                  const ok = await handleConnectDrive();
                  if (!ok) return;
                }
                await finalizeDeleteNote(id);
                setNoteToDeleteId(null);
              } catch (err: unknown) {
                setUploadError(
                  err instanceof Error ? err.message : 'Could not complete note deletion.'
                );
              } finally {
                setIsDeletingNote(false);
              }
            }}
            onCancel={() => {
              if (!isDeletingNote) setNoteToDeleteId(null);
            }}
          />
        );
      })()}
    </div>
  );
}
