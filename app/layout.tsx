import type { Metadata, Viewport } from 'next';
import { Plus_Jakarta_Sans, JetBrains_Mono } from 'next/font/google';
import './globals.css'; // Global styles

const sansFont = Plus_Jakarta_Sans({
  subsets: ['latin'],
  variable: '--font-sans',
  display: 'swap',
});

const monoFont = JetBrains_Mono({
  subsets: ['latin'],
  variable: '--font-mono',
  display: 'swap',
});

export const viewport: Viewport = {
  themeColor: '#0284c7',
  width: 'device-width',
  initialScale: 1,
  maximumScale: 5,
  viewportFit: 'cover',
};

export const metadata: Metadata = {
  title: 'Life OS',
  description: 'Modern Habit, Daily To-Do, Goal Roadmap, Savings & Wealth Command Center, and Sleep & Circadian Tracker for daily planning, progress, and financial growth.',
  applicationName: 'LifeOS',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: 'LifeOS',
  },
  formatDetection: {
    telephone: false,
  },
  icons: {
    icon: [
      { url: '/favicon.png', sizes: '32x32', type: 'image/png' },
      { url: '/icon.svg', type: 'image/svg+xml' },
    ],
    apple: [
      { url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
    ],
  },
  manifest: '/manifest.webmanifest',
  openGraph: {
    title: 'Life OS',
    description: 'Modern Habit, Daily To-Do, Goal Roadmap, Savings & Wealth Command Center, and Sleep & Circadian Tracker for daily planning, progress, and financial growth.',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Life OS',
    description: 'Modern Habit, Daily To-Do, Goal Roadmap, Savings & Wealth Command Center, and Sleep & Circadian Tracker for daily planning, progress, and financial growth.',
  },
};

export default function RootLayout({children}: {children: React.ReactNode}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
        <script
          dangerouslySetInnerHTML={{
            __html: `
              (function() {
                try {
                  var installFetchAccessor = function(desc, sourceObj) {
                    if (!desc || !desc.get || desc.set) return false;
                    var origGetter = desc.get;
                    var customFetchVal;
                    var hasCustomFetch = false;
                    Object.defineProperty(window, 'fetch', {
                      configurable: true,
                      enumerable: !!desc.enumerable,
                      get: function() {
                        return hasCustomFetch ? customFetchVal : origGetter.call(sourceObj || window);
                      },
                      set: function(v) {
                        customFetchVal = v;
                        hasCustomFetch = true;
                      }
                    });
                    return true;
                  };

                  var fetchDesc = Object.getOwnPropertyDescriptor(window, 'fetch');
                  if (fetchDesc && fetchDesc.get && !fetchDesc.set && fetchDesc.configurable) {
                    installFetchAccessor(fetchDesc, window);
                  } else if (!fetchDesc) {
                    var proto = Object.getPrototypeOf ? Object.getPrototypeOf(window) : (typeof Window !== 'undefined' ? Window.prototype : null);
                    var protoFetchDesc = proto ? Object.getOwnPropertyDescriptor(proto, 'fetch') : null;
                    if (!protoFetchDesc && typeof Window !== 'undefined' && Window.prototype) {
                      protoFetchDesc = Object.getOwnPropertyDescriptor(Window.prototype, 'fetch');
                    }
                    if (protoFetchDesc && protoFetchDesc.get && !protoFetchDesc.set) {
                      installFetchAccessor(protoFetchDesc, window);
                    }
                  }
                } catch (e) {}
                try {
                  var isExtensionError = function(filename, stack) {
                    return (
                      (typeof filename === 'string' && filename.indexOf('chrome-extension://') === 0) ||
                      (typeof stack === 'string' && stack.indexOf('chrome-extension://') !== -1)
                    );
                  };
                  var triggerChunkRecovery = function() {
                    try {
                      var key = 'lifeos_chunk_reload_at';
                      var now = Date.now();
                      var last = Number(sessionStorage.getItem(key) || '0');
                      if (!last || now - last > 30000) {
                        sessionStorage.setItem(key, String(now));
                        window.location.reload();
                      }
                    } catch (e) {}
                  };
                  window.addEventListener('error', function(event) {
                    if (event && isExtensionError(event.filename, event.error && event.error.stack)) {
                      event.preventDefault();
                      if (typeof event.stopImmediatePropagation === 'function') {
                        event.stopImmediatePropagation();
                      }
                      return;
                    }
                    var msg = event && typeof event.message === 'string' ? event.message : '';
                    var file = event && typeof event.filename === 'string' ? event.filename : '';
                    var isNextChunkFile = file.indexOf('/_next/static/') !== -1;
                    var isStaleHtmlSyntax =
                      msg.indexOf("Unexpected token '<'") !== -1 ||
                      msg.indexOf('ChunkLoadError') !== -1 ||
                      msg.indexOf('Loading chunk') !== -1;
                    if (isStaleHtmlSyntax && (isNextChunkFile || file === '' || file.indexOf(window.location.origin) === 0)) {
                      event.preventDefault();
                      triggerChunkRecovery();
                    }
                  }, true);
                  window.addEventListener('unhandledrejection', function(event) {
                    var reason = event && event.reason;
                    var stack = reason && reason.stack;
                    if (isExtensionError('', stack)) {
                      event.preventDefault();
                      if (typeof event.stopImmediatePropagation === 'function') {
                        event.stopImmediatePropagation();
                      }
                      return;
                    }
                    var rMsg = reason && typeof reason.message === 'string' ? reason.message : '';
                    var rName = reason && typeof reason.name === 'string' ? reason.name : '';
                    if (
                      rName === 'ChunkLoadError' ||
                      rMsg.indexOf('Loading chunk') !== -1 ||
                      rMsg.indexOf('Failed to fetch dynamically imported module') !== -1
                    ) {
                      event.preventDefault();
                      triggerChunkRecovery();
                    }
                  }, true);
                } catch (e) {}
                try {
                  var settingsStr = localStorage.getItem('life_os_settings_v1');
                  var theme = 'light';
                  if (settingsStr) {
                    var parsed = JSON.parse(settingsStr);
                    if (parsed && parsed.theme) {
                      theme = parsed.theme;
                    }
                  }
                  if (theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
                    document.documentElement.classList.add('dark');
                    document.documentElement.style.colorScheme = 'dark';
                  } else {
                    document.documentElement.classList.remove('dark');
                    document.documentElement.style.colorScheme = 'light';
                  }
                } catch (e) {}

                if ('caches' in window) {
                  caches.keys().then(function(keys) {
                    keys.forEach(function(key) {
                      if (key !== 'lifeos-pwa-v3') {
                        caches.delete(key).catch(function() {});
                      }
                    });
                  }).catch(function() {});
                }

                if ('serviceWorker' in navigator) {
                  window.addEventListener('load', function() {
                    navigator.serviceWorker.register('/sw.js').then(function(reg) {
                      // Prompt immediate check for updated worker
                      reg.update().catch(function() {});
                      // Register Background Sync if supported
                      if ('sync' in reg) {
                        reg.sync.register('sync-lifeos-data').catch(function() {});
                      }
                    }).catch(function(err) {
                      console.warn('Service worker registration failed:', err);
                    });
                  });
                }
              })();
            `,
          }}
        />
      </head>
      <body
        suppressHydrationWarning
        className={`${sansFont.variable} ${monoFont.variable} font-sans antialiased selection:bg-sky-500 selection:text-white bg-zinc-50 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100 min-h-screen`}
      >
        {children}
      </body>
    </html>
  );
}
