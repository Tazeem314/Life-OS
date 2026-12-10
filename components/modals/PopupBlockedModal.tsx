'use client';

import React, { useState } from 'react';
import { useLifeOS } from '@/context/LifeOSContext';
import { connectGoogleDrive } from '@/lib/firebase';
import { AlertCircle, ExternalLink, RefreshCw, X } from 'lucide-react';

export function PopupBlockedModal() {
  const { popupBlockedMode, clearPopupBlocked, loginWithGoogle, showToast } = useLifeOS();
  const [retrying, setRetrying] = useState(false);

  if (!popupBlockedMode) return null;

  const isInIframe = typeof window !== 'undefined' && window.self !== window.top;
  const currentUrl = typeof window !== 'undefined' ? window.location.href : '/';
  const isDriveMode = popupBlockedMode === 'drive';

  const handleRetry = () => {
    if (isDriveMode) {
      const promise = connectGoogleDrive();
      setRetrying(true);
      promise
        .then(() => {
          clearPopupBlocked();
          showToast({
            type: 'success',
            title: 'Google Drive Connected',
            message: 'Photos, documents, and videos are now linked to your Google Drive.',
          });
        })
        .catch(() => {
          // Keep modal visible if blocked again
        })
        .finally(() => {
          setRetrying(false);
        });
      return;
    }

    clearPopupBlocked();
    loginWithGoogle();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs"
      onClick={clearPopupBlocked}
    >
      <div
        className="w-full max-w-md bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl shadow-2xl p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-amber-100 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <AlertCircle className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-bold text-zinc-900 dark:text-zinc-100">
                Browser Blocked Pop-up Window
              </h3>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                {isDriveMode
                  ? 'Needed once to connect Google Drive'
                  : 'Needed to sign in with your Gmail account'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={clearPopupBlocked}
            aria-label="Close pop-up helper"
            className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="text-xs text-zinc-600 dark:text-zinc-300 space-y-2 leading-relaxed">
          <p>
            {isInIframe
              ? 'You are viewing the app inside an embedded preview window, and your browser blocked the Google sign-in pop-up.'
              : 'Your browser blocked the Google sign-in pop-up window.'}
          </p>
          <ul className="list-disc pl-4 space-y-1 text-[11px] text-zinc-500 dark:text-zinc-400">
            <li>
              <strong>Fastest fix:</strong> Tap <strong>Open App in New Tab</strong> below and sign in there.
            </li>
            <li>
              Or allow <strong>Pop-ups &amp; redirects</strong> for this site in your browser settings, then tap <strong>Try Again</strong>.
            </li>
          </ul>
        </div>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={handleRetry}
            disabled={retrying}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-100 text-xs font-semibold transition cursor-pointer disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${retrying ? 'animate-spin' : ''}`} />
            <span>Try Pop-up Again</span>
          </button>

          <a
            href={currentUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={clearPopupBlocked}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold shadow-xs transition"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span>Open App in New Tab</span>
          </a>
        </div>
      </div>
    </div>
  );
}
