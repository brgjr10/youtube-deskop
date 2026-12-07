const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, dialog, nativeTheme, shell, ipcMain, globalShortcut, screen } = require('electron');

// The glass theme lives beside this file so it can be edited without touching
// the launcher. Electron's insertCSS only applies to the document that is
// loaded at the time, so it has to be re-applied every time YouTube swaps the
// document out (its own SPA routing keeps the CSS alive in between).
const themePath = path.join(__dirname, 'youtube-glass.css');
const preloadPath = path.join(__dirname, 'preload.js');

// This window is YouTube in a frame, not a browser. Anything the page tries to
// open or navigate to outside the YouTube origins is refused, so no origin can
// present a second native window wearing this app's name, icon and glass chrome
// with no browser UI to tell it apart.
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);

const isYouTubeUrl = (url) => {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' && YOUTUBE_HOSTS.has(hostname);
  } catch {
    return false;
  }
};

// Signing in to YouTube means signing in to Google: the "Sign in" link points
// at accounts.google.com, Google answers there and hands the browser back to
// youtube.com/signin. A window that refuses Google's pages, or sends them to
// the system browser, can never hold an account - so Google's identity pages
// are the one thing outside YouTube that stays inside the app. https only, and
// only on a Google-owned host.
const GOOGLE_AUTH_HOSTS = new Set([
  'accounts.google.com',
  'accounts.youtube.com',
  'consent.google.com',
  'consent.youtube.com',
  'myaccount.google.com'
]);

// Google still serves some regional Accounts pages from a country domain, so
// accounts.google.co.uk has to be recognised as well. The country list is
// spelled out instead of being pattern-matched: a look-alike host such as
// accounts.google.evil.test is not a Google page and must not pass.
const REGIONAL_ACCOUNTS_HOSTS = new Set([
  'accounts.google.at', 'accounts.google.be', 'accounts.google.ca',
  'accounts.google.ch', 'accounts.google.co.in', 'accounts.google.co.jp',
  'accounts.google.co.nz', 'accounts.google.co.uk', 'accounts.google.co.za',
  'accounts.google.com.au', 'accounts.google.com.br', 'accounts.google.com.mx',
  'accounts.google.cz', 'accounts.google.de', 'accounts.google.dk',
  'accounts.google.es', 'accounts.google.fi', 'accounts.google.fr',
  'accounts.google.hu', 'accounts.google.ie', 'accounts.google.it',
  'accounts.google.nl', 'accounts.google.no', 'accounts.google.pl',
  'accounts.google.pt', 'accounts.google.ro', 'accounts.google.ru',
  'accounts.google.se', 'accounts.google.sg', 'accounts.google.tr'
]);

const isGoogleAuthUrl = (url) => {
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol !== 'https:') return false;
    return GOOGLE_AUTH_HOSTS.has(hostname) || REGIONAL_ACCOUNTS_HOSTS.has(hostname);
  } catch {
    return false;
  }
};

// DevTools stay reachable so the theme can be inspected and tuned in place
// instead of guessing from a screenshot - in development only. The packaged
// app ships without the preference and without the shortcut.
const isDev = !app.isPackaged;

let themeCache = null;
let themeFailureReported = false;

const readTheme = () => {
  if (themeCache !== null) return themeCache;

  try {
    themeCache = fs.readFileSync(themePath, 'utf8');
  } catch (error) {
    // A double-clicked .exe has no console attached, so an unreadable theme
    // would otherwise be a silent, unthemed YouTube with nothing to explain it.
    console.error(`Glass theme not loaded from ${themePath}: ${error.message}`);
    if (!themeFailureReported) {
      themeFailureReported = true;
      dialog.showErrorBox('YouTube Desktop', `The glass theme could not be read from:\n${themePath}\n\n${error.message}\n\nThe app will run without it.`);
    }
  }

  return themeCache;
};

// 68 KB of synchronous main-process I/O on every page load buys nothing. Cache it
// and let the dev-only live-edit workflow invalidate the cache instead, so an
// edit still shows up without restarting.
const watchTheme = () => {
  try {
    // persistent: false so a dev-only live-edit watcher is never what keeps the
    // process alive. Electron's own lifecycle holds the app open, and a persistent
    // fs.watch handle would otherwise stop the main process - and the test suite,
    // which loads this same module - from ever exiting.
    const watcher = fs.watch(themePath, { persistent: false }, () => {
      themeCache = null;
    });
    // watch() reports a late failure asynchronously, where the try/catch above
    // cannot see it. Without a listener that is an unhandled 'error' event.
    watcher.on('error', (error) => {
      console.warn(`Stopped watching ${themePath} for changes: ${error.message}`);
    });
  } catch (error) {
    console.warn(`Not watching ${themePath} for changes: ${error.message}`);
  }
};

// YouTube hands back a fresh document on every hard navigation, so each one
// needs the theme exactly once - the marker attribute is how a repeat is told
// apart from a new document.
const THEME_MARKER = 'data-ytdeskop-themed';

// Button injected into YouTube's DOM to trigger PiP (fallback if global shortcut
// is intercepted by the window manager on Linux).
const PIP_BUTTON_CSS = `
  #ytdeskop-pip-button {
    position: fixed;
    bottom: 16px;
    right: 16px;
    z-index: 2147483647;
    background: #1a73e8;
    color: #fff;
    border: none;
    border-radius: 12px;
    width: 48px;
    height: 48px;
    cursor: pointer;
    font-family: Roboto, Arial, sans-serif;
    font-size: 11px;
    font-weight: 500;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
    box-shadow: 0 2px 8px rgba(0,0,0,0.3);
  }
  #ytdeskop-pip-button svg { width: 20px; height: 20px; fill: currentColor; }
  #ytdeskop-pip-button:hover { background: #1557b0; transform: translateY(-1px); }
`;

const PIP_BUTTON_HTML = `
  <button id="ytdeskop-pip-button" title="Picture in Picture (Ctrl+Shift+P)">
    <svg viewBox="0 0 24 24"><path d="M3 5h6v2H3V5zm0 14h6v2H3v-2zm17.33-9.33L5 12v4c0 5.55 4.45 10 10 10s10-4.45 10-10v-4c-2.76-2.76-7.24-2.77-10-2.77zM3 12c0-1.1.9-2 2-2h7v12H3C1.9 24 1 23.1 1 22v-4c0-.9.9-2 2-2z"/></svg>
    PiP
  </button>
`;

// Serialised so two loads landing back to back cannot both read the document as
// unthemed before either has written the marker.
let themeQueue = Promise.resolve();

const themeDocument = async (contents) => {
  const alreadyThemed = await contents.executeJavaScript(
    `document.documentElement.hasAttribute(${JSON.stringify(THEME_MARKER)})`
  ).catch(() => false);
  if (alreadyThemed) return;

  const theme = readTheme();
  if (!theme) return;

  await contents.insertCSS(theme).catch((error) => {
    console.error(`Glass theme injection failed: ${error.message}`);
  });

  // Inject a PiP button so users can toggle picture-in-picture even when the
  // global shortcut is intercepted by the window manager on Linux.
  await contents.executeJavaScript(`
    (() => {
      if (document.getElementById('ytdeskop-pip-button')) return;
      
      // Create Trusted Types policy to allow innerHTML
      let policy = null;
      if (window.trustedTypes && typeof window.trustedTypes.createPolicy === 'function') {
        try {
          policy = window.trustedTypes.createPolicy('ytdeskop', {
            createHTML: (html) => html
          });
        } catch (e) {}
      }
      
      const style = document.createElement('style');
      style.textContent = ${JSON.stringify(PIP_BUTTON_CSS)};
      document.documentElement.appendChild(style);
      
      // Create button element programmatically instead of using innerHTML
      const btn = document.createElement('button');
      btn.id = 'ytdeskop-pip-button';
      btn.title = 'Picture in Picture (Ctrl+Shift+P)';
      const pipHtml = ${JSON.stringify(PIP_BUTTON_HTML)};
      btn.innerHTML = (policy && typeof policy.createHTML === 'function') ? policy.createHTML(pipHtml) : pipHtml;
      document.body.appendChild(btn);

      // Click handler for the PiP button
      btn.addEventListener('click', () => {
        if (window.ytdAPI && window.ytdAPI.togglePip) {
          window.ytdAPI.togglePip();
        }
      });
    })()
  `).catch((error) => {
    console.error(`PiP button injection failed: ${error.message}`);
    console.error(`PiP button injection stack: ${error.stack}`);
  });

  await contents.executeJavaScript(
    `document.documentElement.setAttribute(${JSON.stringify(THEME_MARKER)}, '')`
  ).catch((error) => {
    console.error(`Glass theme marker could not be set: ${error.message}`);
  });
};

const applyTheme = (contents) => {
  themeQueue = themeQueue.then(() => themeDocument(contents)).catch((error) => {
    console.error(`Glass theme not applied: ${error.message}`);
  });
  return themeQueue;
};

const registerDevToolsShortcut = (win) => {
  win.webContents.on('before-input-event', (event, input) => {
    const isToggle = input.key === 'F12'
      || (input.control && input.shift && ['i', 'j'].includes(input.key.toLowerCase()));

    if (!isToggle) return;

    event.preventDefault();
    win.webContents.toggleDevTools();
  });
};

// YouTube legitimately uses the camera and mic for uploads and
// picture-in-picture, so those stay allowed. Geolocation, notifications and the
// rest are denied instead of raising a native prompt inside a window the user
// has no reason to distrust.
const ALLOWED_PERMISSIONS = new Set(['media', 'fullscreen', 'clipboard-sanitized-write']);

const gatePermissions = (session) => {
  session.setPermissionRequestHandler((_contents, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission));
  });
  session.setPermissionCheckHandler((_contents, permission) =>
    ALLOWED_PERMISSIONS.has(permission));
};

// YouTube's own markup needs a wide script-src, so this is deliberately a
// conservative policy: it keeps today's behaviour and closes the plugin and
// base-tag holes. frame-ancestors is left out on purpose - the window is always
// a top-level frame, and the header would also apply to YouTube's own embedded
// frames.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: https:",
  "object-src 'none'",
  "base-uri 'self'"
].join('; ');

const applyContentSecurityPolicy = (session) => {
  session.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [CONTENT_SECURITY_POLICY]
      }
    });
  });
};

// Chromium reads Windows icon resources on Windows and nothing else. Handing
// it an .ico on Linux or macOS leaves the window with the generic Electron
// glyph, so those platforms get the PNG that was traced out of the same mark.
const iconPath = process.platform === 'win32'
  ? path.join(__dirname, 'youtube.ico')
  : path.join(__dirname, 'assets', 'youtube-desktop.png');

// --- Picture-in-Picture (PiP) support ---

// Global PiP window state
let pipWindow = null;
let mainWindow = null;

// Extract YouTube video ID from a URL
const extractVideoId = (url) => {
  try {
    const u = new URL(url);
    if (u.hostname === 'youtu.be') return u.pathname.slice(1);
    if (u.hostname.includes('youtube.com')) {
      if (u.pathname === '/watch') return u.searchParams.get('v');
      if (u.pathname.startsWith('/embed/')) return u.pathname.split('/')[2];
      if (u.pathname.startsWith('/v/')) return u.pathname.split('/')[2];
    }
  } catch {
    return null;
  }
  return null;
};

// Get current video info from the main YouTube page
const getVideoInfo = async (win) => {
  const contents = win.webContents;
  try {
    const info = await contents.executeJavaScript(`
      (() => {
        // YouTube's modern player uses multiple strategies
        // 1. Look for the main video element in the player
        const player = document.querySelector('#movie_player, .html5-video-player');
        let video = player?.querySelector('video');
        
        // 2. If not in player, search for any video element with src or currentSrc
        if (!video) {
          const videos = document.querySelectorAll('video');
          for (const v of videos) {
            if (v.src || v.currentSrc || v.readyState > 0) {
              video = v;
              break;
            }
          }
        }
        
        // 3. Fallback: first video element
        if (!video) {
          video = document.querySelector('video');
        }
        
        // 4. Check YouTube's internal player API
        if (!video && window.ytplayer && window.ytplayer.getVideoEmbedCode) {
          // Try to get from ytplayer
        }
        
        if (!video) {
          console.log('No video element found');
          return null;
        }
        
        let videoId = null;
        const url = window.location.href;
        
        // Try to get video ID from URL
        const urlMatch = url.match(/[?&]v=([^&]+)/) || url.match(/youtu\.be\/([^?&]+)/) || url.match(/\/embed\/([^?&]+)/);
        if (urlMatch) videoId = urlMatch[1];
        
        // Also try to get from video data attributes
        if (!videoId) {
          const match = video.getAttribute('data-video-id') || video.getAttribute('data-yt-id');
          if (match) videoId = match;
        }
        
        // Try YouTube's player API for video ID
        if (!videoId && player && player.getVideoData) {
          try {
            const data = player.getVideoData();
            if (data && data.video_id) videoId = data.video_id;
          } catch (e) {}
        }
        
        // Try YouTube's global player reference
        if (!videoId && window.ytInitialData) {
          try {
            const data = window.ytInitialData;
            // Navigate ytInitialData structure for video ID
            const contents = data?.contents?.twoColumnWatchNextResults?.results?.results?.contents;
            if (contents) {
              for (const item of contents) {
                if (item?.videoPrimaryInfoRenderer) {
                  videoId = item.videoPrimaryInfoRenderer?.videoActions?.menuRenderer?.topLevelButtons?.[0]?.buttonRenderer?.navigationEndpoint?.watchEndpoint?.videoId;
                  if (videoId) break;
                }
              }
            }
          } catch (e) {}
        }
        
        console.log('Found video:', { videoId, currentTime: video.currentTime, paused: video.paused, duration: video.duration });
        
        return {
          videoId,
          currentTime: video.currentTime,
          paused: video.paused,
          duration: video.duration
        };
      })()
    `);
    return info;
  } catch (error) {
    console.error('Failed to get video info:', error);
    return null;
  }
};

// Create PiP window
const createPipWindow = (videoId, seekTime = 0) => {
  if (pipWindow) {
    pipWindow.close();
    pipWindow = null;
  }

  const pipWin = new BrowserWindow({
    width: 480,
    height: 270,
    minWidth: 320,
    minHeight: 180,
    alwaysOnTop: true,
    frame: false,
    skipTaskbar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'pip-preload.js')
    },
  });

pipWin.loadFile(path.join(__dirname, 'pip.html'), {
    search: `?videoId=${encodeURIComponent(videoId)}&seekTime=${Math.floor(seekTime)}`
}).catch((error) => {
    console.error('Failed to load PiP window:', error);
    pipWin.destroy();
    pipWindow = null;
});

  pipWin.on('closed', () => {
    pipWindow = null;
    // Sync final state back to main window
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('pip-closed');
    }
  });

  pipWindow = pipWin;
  return pipWin;
};

// Toggle PiP - open or close
const togglePip = async (win) => {
  try {
    if (!win || win.isDestroyed()) {
      console.warn('togglePip called with invalid window');
      return;
    }

    if (pipWindow) {
      pipWindow.close();
      pipWindow = null;
      return;
    }

    const info = await getVideoInfo(win);
    if (!info || !info.videoId) {
      dialog.showErrorBox('YouTube Desktop', 'Could not find a video to picture-in-picture.\n\nMake sure a video is playing or paused.');
      return;
    }

    const pipWin = createPipWindow(info.videoId, Math.floor(info.currentTime));

    // If video was paused, pause the PiP window too
    if (info.paused && pipWin) {
      pipWin.webContents.once('did-finish-load', () => {
        pipWin.webContents.send('pip-command', { type: 'pause' });
      });
    }
  } catch (error) {
    console.error(`togglePip error: ${error.message}`);
    dialog.showErrorBox('YouTube Desktop', `Picture-in-picture failed: ${error.message}`);
  }
};

// --- Windowed Fullscreen (Cinema Mode) support ---
let windowedFullscreenState = false;

// Toggle windowed fullscreen
const toggleWindowedFullscreen = async (win) => {
  try {
    if (!win || win.isDestroyed()) {
      console.warn('toggleWindowedFullscreen called with invalid window');
      return;
    }

    windowedFullscreenState = !windowedFullscreenState;

    await win.webContents.executeJavaScript(`
      (() => {
        document.documentElement.toggleAttribute('windowed-fullscreen', ${windowedFullscreenState});
        const indicator = document.getElementById('ytdeskop-windowed-fs-indicator');
        if (indicator) indicator.remove();
        
        if (${windowedFullscreenState}) {
          const div = document.createElement('div');
          div.id = 'ytdeskop-windowed-fs-indicator';
          div.textContent = 'Windowed Fullscreen (Press Ctrl+Shift+F to exit)';
          document.body.appendChild(div);
          setTimeout(() => div.remove(), 3000);
        }
      })()
    `).catch((error) => {
      console.error(`Windowed fullscreen toggle failed: ${error.message}`);
    });

    // Also send IPC event for any listeners
    win.webContents.send('windowed-fullscreen-changed', windowedFullscreenState);
  } catch (error) {
    console.error(`toggleWindowedFullscreen error: ${error.message}`);
  }
};

// --- Floating Settings Menu support ---
const SETTINGS_BUTTON_HTML = `<svg viewBox="0 0 24 24"><path d="M19.14 12.94c.04-.31.06-.63.06-.94 0-.31-.02-.63-.06-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.59-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.56.24-1.09.56-1.59.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94l-2.03 1.58c-.12.21-.08.47.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.56.38 1.09.7 1.59.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .43-.17-.47.41l.36 2.54c.56-.24 1.09-.56-1.59.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.2-.14.23-.41.12-.61l-2.03-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z"/></svg>`;

const SETTINGS_PANEL_HTML = `
  <header>
    <h3>Settings</h3>
    <button id="ytdeskop-settings-close" aria-label="Close">×</button>
  </header>
  <section>
    <div class="setting-group">
      <span class="setting-label">Video</span>
      <div class="setting-item">
        <div class="setting-info">
          <span class="setting-title">Windowed Fullscreen</span>
          <span class="setting-description">Cinema mode within the app window</span>
        </div>
        <button class="ytdeskop-toggle" id="ytdeskop-toggle-windowed-fs" aria-label="Toggle windowed fullscreen"></button>
      </div>
      <div class="setting-item">
        <div class="setting-info">
          <span class="setting-title">Auto HD</span>
          <span class="setting-description">Always play at highest quality</span>
        </div>
        <button class="ytdeskop-toggle" id="ytdeskop-toggle-auto-hd" aria-label="Toggle auto HD"></button>
      </div>
      <div class="setting-item">
        <div class="setting-info">
          <span class="setting-title">Theatre Mode</span>
          <span class="setting-description">Default to theatre mode on watch pages</span>
        </div>
        <button class="ytdeskop-toggle" id="ytdeskop-toggle-theatre" aria-label="Toggle theatre mode"></button>
      </div>
    </div>
    <div class="setting-group">
      <span class="setting-label">Interface</span>
      <div class="setting-item">
        <div class="setting-info">
          <span class="setting-title">Compact Mode</span>
          <span class="setting-description">Reduce spacing for more content</span>
        </div>
        <button class="ytdeskop-toggle" id="ytdeskop-toggle-compact" aria-label="Toggle compact mode"></button>
      </div>
      <div class="setting-item">
        <div class="setting-info">
          <span class="setting-title">Hide Shorts</span>
          <span class="setting-description">Remove Shorts from home feed</span>
        </div>
        <button class="ytdeskop-toggle" id="ytdeskop-toggle-hide-shorts" aria-label="Toggle hide shorts"></button>
      </div>
    </div>
    <div class="setting-group">
      <span class="setting-label">Playback</span>
      <div class="setting-item">
        <div class="setting-info">
          <span class="setting-title">Default Speed</span>
          <span class="setting-description">Set default playback speed</span>
        </div>
        <select class="ytdeskop-select" id="ytdeskop-select-speed">
          <option value="0.25">0.25x</option>
          <option value="0.5">0.5x</option>
          <option value="0.75">0.75x</option>
          <option value="1" selected>1x (Normal)</option>
          <option value="1.25">1.25x</option>
          <option value="1.5">1.5x</option>
          <option value="1.75">1.75x</option>
          <option value="2">2x</option>
        </select>
      </div>
      <div class="setting-item">
        <div class="setting-info">
          <span class="setting-title">Auto-play Next</span>
          <span class="setting-description">Automatically play next video</span>
        </div>
        <button class="ytdeskop-toggle" id="ytdeskop-toggle-autoplay" aria-label="Toggle autoplay"></button>
      </div>
    </div>
    <div class="setting-group">
      <span class="setting-label">Shortcuts</span>
      <div class="setting-item">
        <span class="setting-title">Toggle Windowed FS</span>
        <span class="ytdeskop-shortcut"><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd></span>
      </div>
      <div class="setting-item">
        <span class="setting-title">Picture-in-Picture</span>
        <span class="ytdeskop-shortcut"><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd></span>
      </div>
      <div class="setting-item">
        <span class="setting-title">Open Settings</span>
        <span class="ytdeskop-shortcut"><kbd>Ctrl</kbd>+<kbd>,</kbd></span>
      </div>
      <div class="setting-item">
        <span class="setting-title">Focus Search</span>
        <span class="ytdeskop-shortcut"><kbd>/</kbd></span>
      </div>
    </div>
  </section>
`;

const injectSettingsMenu = async (win) => {
  try {
    if (!win || win.isDestroyed()) return;

    // First test with a simple injection
    await win.webContents.executeJavaScript(`console.log('Settings injection test'); document.body.setAttribute('data-settings-test', 'ok');`).catch((error) => {
      console.error(`Settings simple test failed: ${error.message}`);
    });

    await win.webContents.executeJavaScript(`
      (() => {
        if (document.getElementById('ytdeskop-settings-button')) return;
        
        // Create Trusted Types policy to allow innerHTML
        let policy = null;
        if (window.trustedTypes && typeof window.trustedTypes.createPolicy === 'function') {
          try {
            policy = window.trustedTypes.createPolicy('ytdeskop', {
              createHTML: (html) => html
            });
          } catch (e) {}
        }

        // Settings button
        const btn = document.createElement('button');
        btn.id = 'ytdeskop-settings-button';
        btn.title = 'Settings (Ctrl+,)';
        const btnHtml = ${JSON.stringify(SETTINGS_BUTTON_HTML)};
        btn.innerHTML = (policy && typeof policy.createHTML === 'function') ? policy.createHTML(btnHtml) : btnHtml;

        // Settings panel
        const panel = document.createElement('div');
        panel.id = 'ytdeskop-settings-panel';
        const panelHtml = ${JSON.stringify(SETTINGS_PANEL_HTML)};
        panel.innerHTML = (policy && typeof policy.createHTML === 'function') ? policy.createHTML(panelHtml) : panelHtml;

        document.body.appendChild(btn);
        document.body.appendChild(panel);

        // Toggle panel
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          panel.classList.toggle('open');
        });

        // Close panel
        panel.querySelector('#ytdeskop-settings-close').addEventListener('click', () => {
          panel.classList.remove('open');
        });

        // Close on outside click
        document.addEventListener('click', (e) => {
          if (!panel.contains(e.target) && e.target !== btn) {
            panel.classList.remove('open');
          }
        });

        // Windowed fullscreen toggle
        panel.querySelector('#ytdeskop-toggle-windowed-fs').addEventListener('click', (e) => {
          e.target.classList.toggle('active');
          if (window.ytdAPI && window.ytdAPI.toggleWindowedFullscreen) {
            window.ytdAPI.toggleWindowedFullscreen();
          }
        });

        // Sync windowed fullscreen state
        const syncWindowedFS = () => {
          const toggle = panel.querySelector('#ytdeskop-toggle-windowed-fs');
          if (document.documentElement.hasAttribute('windowed-fullscreen')) {
            toggle.classList.add('active');
          } else {
            toggle.classList.remove('active');
          }
        };
        syncWindowedFS();

        // Compact mode toggle
        panel.querySelector('#ytdeskop-toggle-compact').addEventListener('click', (e) => {
          e.target.classList.toggle('active');
          document.documentElement.toggleAttribute('ytdeskop-compact', e.target.classList.contains('active'));
        });

        // Hide shorts toggle
        panel.querySelector('#ytdeskop-toggle-hide-shorts').addEventListener('click', (e) => {
          e.target.classList.toggle('active');
          document.documentElement.toggleAttribute('ytdeskop-hide-shorts', e.target.classList.contains('active'));
        });

        // Theatre mode toggle
        panel.querySelector('#ytdeskop-toggle-theatre').addEventListener('click', (e) => {
          e.target.classList.toggle('active');
          if (window.ytdAPI && window.ytdAPI.toggleTheatre) {
            window.ytdAPI.toggleTheatre();
          }
        });

        // Speed selector
        panel.querySelector('#ytdeskop-select-speed').addEventListener('change', (e) => {
          if (window.ytdAPI && window.ytdAPI.setPlaybackSpeed) {
            window.ytdAPI.setPlaybackSpeed(parseFloat(e.target.value));
          }
        });

        // Keyboard shortcuts
        document.addEventListener('keydown', (e) => {
          // Ctrl+Shift+F - Windowed fullscreen
          if (e.key.toLowerCase() === 'f' && (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey) {
            const target = e.target;
            const isInput = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable;
            if (!isInput) {
              e.preventDefault();
              if (window.ytdAPI && window.ytdAPI.toggleWindowedFullscreen) {
                window.ytdAPI.toggleWindowedFullscreen();
              }
            }
          }
          // Ctrl+, - Settings
          if (e.key === ',' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            panel.classList.toggle('open');
          }
        });

        // Expose API for main process
        window.ytdeskopSettings = {
          setCompact: (enabled) => {
            document.documentElement.toggleAttribute('ytdeskop-compact', enabled);
            const toggle = panel.querySelector('#ytdeskop-toggle-compact');
            if (enabled) toggle.classList.add('active');
            else toggle.classList.remove('active');
          },
          setHideShorts: (enabled) => {
            document.documentElement.toggleAttribute('ytdeskop-hide-shorts', enabled);
            const toggle = panel.querySelector('#ytdeskop-toggle-hide-shorts');
            if (enabled) toggle.classList.add('active');
            else toggle.classList.remove('active');
          }
        };
      })()
    `).catch((error) => {
      console.error(`Settings menu injection failed: ${error.message}`);
      console.error(`Settings menu injection stack: ${error.stack}`);
    });
  } catch (error) {
    console.error(`injectSettingsMenu error: ${error.message}`);
    console.error(`injectSettingsMenu stack: ${error.stack}`);
  }
};

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 720,
    icon: iconPath,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      devTools: isDev,
      preload: preloadPath
    }
  });

  mainWindow = win;

  if (isDev) registerDevToolsShortcut(win);

  gatePermissions(win.webContents.session);
  applyContentSecurityPolicy(win.webContents.session);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isYouTubeUrl(url)) return { action: 'allow' };
    if (isGoogleAuthUrl(url)) return { action: 'allow' };
    if (url.startsWith('https://') || url.startsWith('http://')) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (isYouTubeUrl(url)) return;
    if (isGoogleAuthUrl(url)) return;
    console.warn(`Blocked navigation away from YouTube: ${url}`);
    event.preventDefault();
  });

  win.webContents.on('did-create-window', (_event, authWindow, details) => {
    if (!isGoogleAuthUrl(details?.url ?? '')) return;

    let signedIn = false;

    authWindow.setTitle('Sign in to YouTube');
    authWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    authWindow.webContents.on('will-navigate', (navEvent, url) => {
      if (isYouTubeUrl(url) || isGoogleAuthUrl(url)) return;
      console.warn(`Blocked navigation in the sign-in window: ${url}`);
      navEvent.preventDefault();
    });
    authWindow.webContents.on('did-navigate', (_navEvent, url) => {
      if (!isYouTubeUrl(url)) return;
      signedIn = true;
      authWindow.close();
    });
    authWindow.on('closed', () => {
      if (!signedIn || win.isDestroyed()) return;
      win.webContents.reload();
    });
  });

  win.webContents.on('did-finish-load', async () => {
    if (!isYouTubeUrl(win.webContents.getURL())) return;
    applyTheme(win.webContents);
  });

  // Inject settings menu on dom-ready to ensure DOM is fully constructed
  win.webContents.on('dom-ready', async () => {
    if (!isYouTubeUrl(win.webContents.getURL())) return;
    // Small delay to ensure YouTube's SPA has rendered
    setTimeout(() => injectSettingsMenu(win), 500);
  });

  // Handle window close - close PiP window too
  win.on('closed', () => {
    if (pipWindow) {
      pipWindow.close();
      pipWindow = null;
    }
    mainWindow = null;
  });

  win.loadURL('https://youtube.com').catch((error) => {
    console.error(`Could not load YouTube: ${error.message}`);
    dialog.showErrorBox('YouTube Desktop', `Could not reach youtube.com.\n\n${error.message}`);
  });
}

// The theme paints a dark page, so pin the renderer to dark instead of
// depending on the OS theme or the YouTube appearance setting.
// IPC handlers (guarded for test environments without ipcMain)
if (ipcMain) {
  ipcMain.on('pip-action', (_event, action) => {
    if (!pipWindow || pipWindow.isDestroyed()) return;

    switch (action.type) {
      case 'load-video':
        pipWindow.webContents.send('pip-command', {
          type: 'load-video',
          videoId: action.videoId,
          seekTime: action.seekTime || 0
        });
        break;
      case 'play':
        pipWindow.webContents.send('pip-command', { type: 'play' });
        break;
      case 'pause':
        pipWindow.webContents.send('pip-command', { type: 'pause' });
        break;
      case 'seek-to':
        pipWindow.webContents.send('pip-command', { type: 'seek-to', time: action.time });
        break;
    }
  });

  ipcMain.on('pip-toggle', (event) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      togglePip(mainWindow);
    }
  });

  ipcMain.on('windowed-fullscreen-toggle', (event) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      toggleWindowedFullscreen(mainWindow);
    }
  });

  ipcMain.on('toggle-theatre', (event) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.executeJavaScript(`
        (() => {
          const btn = document.querySelector('.ytp-size-button, [aria-label*="Theatre"], [aria-label*="theatre"]');
          if (btn) btn.click();
        })()
      `).catch(() => {});
    }
  });

  ipcMain.on('set-playback-speed', (event, speed) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.executeJavaScript(`
        (() => {
          const video = document.querySelector('video');
          if (video) video.playbackRate = ${speed};
        })()
      `).catch(() => {});
    }
  });
}

nativeTheme.themeSource = 'dark';

if (isDev) watchTheme();

// Set YOUTUBE_APP_DEBUG_PORT to expose the DevTools protocol (for an external
// inspector or an automated styling check); off by default.
const debugPortSetting = process.env.YOUTUBE_APP_DEBUG_PORT;
if (debugPortSetting) {
  // Number(), not parseInt(): parseInt accepts a trailing garbage suffix, which
  // would hand Chromium a port nobody asked for.
  const debugPort = Number(debugPortSetting);
  if (Number.isInteger(debugPort) && debugPort >= 1024 && debugPort <= 65535) {
    app.commandLine.appendSwitch('remote-debugging-port', String(debugPort));
  } else {
    console.warn(`Ignoring YOUTUBE_APP_DEBUG_PORT="${debugPortSetting}": expected an integer from 1024 to 65535.`);
  }
}

// A second launch would open another full renderer and another YouTube session,
// so focus the window that is already running instead.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows();
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.whenReady().then(() => {
    createWindow();
    // Register global shortcut for PiP (Ctrl+Shift+P)
    if (globalShortcut) {
      try {
        const registered = globalShortcut.register('Control+Shift+P', () => {
          try {
            if (mainWindow) togglePip(mainWindow);
            else console.warn('PiP shortcut fired but mainWindow is null');
          } catch (error) {
            console.error(`PiP shortcut error: ${error.message}`);
          }
        });
        if (!registered) {
          console.warn('Failed to register Ctrl+Shift+P global shortcut (may conflict with another app)');
        } else {
          console.log('PiP shortcut Ctrl+Shift+P registered');
        }
      } catch (error) {
        console.error(`Failed to register PiP shortcut: ${error.message}`);
      }

      // Register global shortcut for Windowed Fullscreen (Ctrl+Shift+F)
      // Using Ctrl+Shift+F instead of F to avoid conflict with YouTube's native fullscreen
      try {
        const registered = globalShortcut.register('Control+Shift+F', () => {
          try {
            if (mainWindow) toggleWindowedFullscreen(mainWindow);
            else console.warn('Windowed fullscreen shortcut fired but mainWindow is null');
          } catch (error) {
            console.error(`Windowed fullscreen shortcut error: ${error.message}`);
          }
        });
        if (!registered) {
          console.warn('Failed to register Ctrl+Shift+F global shortcut (may conflict with another app)');
        } else {
          console.log('Windowed fullscreen shortcut Ctrl+Shift+F registered');
        }
      } catch (error) {
        console.error(`Failed to register windowed fullscreen shortcut: ${error.message}`);
      }

      // Register global shortcut for Settings (Ctrl+,)
      try {
        const registered = globalShortcut.register('Control+,', () => {
          try {
            if (mainWindow) {
              mainWindow.webContents.executeJavaScript(`
                (() => {
                  const panel = document.getElementById('ytdeskop-settings-panel');
                  if (panel) panel.classList.toggle('open');
                })()
              `).catch(() => {});
            }
            else console.warn('Settings shortcut fired but mainWindow is null');
          } catch (error) {
            console.error(`Settings shortcut error: ${error.message}`);
          }
        });
        if (!registered) {
          console.warn('Failed to register Ctrl+, global shortcut (may conflict with another app)');
        } else {
          console.log('Settings shortcut Ctrl+, registered');
        }
      } catch (error) {
        console.error(`Failed to register settings shortcut: ${error.message}`);
      }
    }
  }).catch((error) => {
    console.error(`Startup failed: ${error.message}`);
    dialog.showErrorBox('YouTube Desktop', `The app failed to start.\n\n${error.message}`);
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// macOS keeps the process alive with no windows, so the dock icon has to be
// able to bring one back.
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});