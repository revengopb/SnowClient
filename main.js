const {
  app,
  BrowserWindow,
  ipcMain,
  shell,
  Menu,
  dialog,
  Tray,
  Notification,
  nativeImage,
} = require("electron");
const path = require("path");
const { pathToFileURL } = require("url");
const ejs = require("ejs");
const fs = require("fs");
const https = require("https");

/* Fix Electron disk cache access denied on Windows. Use a writable cache directory under userData and cap its size so the launcher never hits “Access is denied (0x5)” when moving cache files. */
app.commandLine.appendSwitch(
  "disk-cache-dir",
  path.join(app.getPath("userData"), "cache")
);
app.commandLine.appendSwitch("disk-cache-size", "52428800"); /* 50 MB */
app.commandLine.appendSwitch("disable-http-cache", "false");

/* Ignore SSL certificate errors so external HTTPS endpoints (Microsoft auth, Mojang, Google Fonts) don’t crash the renderer with net_error -101 when the network resets the TLS handshake. */
app.commandLine.appendSwitch("ignore-certificate-errors", "true");
app.commandLine.appendSwitch("disable-features", "SSLErrorPage");

const settingsStore = require("./lib/config");
const sessionStore = require("./lib/session");
const profiles = require("./lib/profiles");
const importer = require("./lib/import");
const mods = require("./lib/mods");
const modpack = require("./lib/modpack");
const performance = require("./lib/performance");
const { DiscordRpc } = require("./lib/discord");
const minecraft = require("./lib/minecraft");
const { launchGame, offlineUuid } = require("./lib/launch");
const { findInstalled: findJavaRuntimes } = require("./lib/java");
const content = require("./lib/content");
const serverStatus = require("./lib/server-status");
const launcherManifest = require("./lib/launcher-manifest");
const cosmeticsStore = require("./lib/cosmetics");
const horizon = require("./lib/horizon");
const clientMod = require("./lib/client-mod");
const updater = require("./lib/updater");
const shaders = require("./lib/shaders");
const friends = require("./lib/friends");
const storeApi = require("./lib/store");

Menu.setApplicationMenu(null);

/* Everything the launcher writes (profiles, downloaded game files, Java, settings) lives under one folder. Older builds used the package name. */
app.setName("flash-client");

function migrateLegacyData() {
  const target = app.getPath("userData");
  const legacy = path.join(app.getPath("appData"), "perigee-launcher");
  if (path.resolve(legacy) === path.resolve(target) || !fs.existsSync(legacy))
    return;

  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(legacy)) {
    const from = path.join(legacy, entry);
    const to = path.join(target, entry);
    if (fs.existsSync(to)) continue;
    try {
      fs.renameSync(from, to);
    } catch (err) {
      try {
        fs.cpSync(from, to, { recursive: true });
      } catch (copyErr) {
        /* best effort */
      }
    }
  }
}

migrateLegacyData();

let mainWindow;

/* Tray / background state. Declared up here because the window's close handler reads them, and createWindow runs before the tray section below. */
let tray = null;
let isQuitting = false;
/* One notification per app run. Repeating it on every close turns into noise the player learns to ignore. */
let trayHintShown = false;

const sslBypassAgent = new https.Agent({
  rejectUnauthorized: false,
  keepAlive: true,
});

const discord = new DiscordRpc();

let microsoftAccount = null;
let localAccount = null;

/* ---------- game sessions ---------- One entry per running Minecraft. The launcher used to hold a single gameHandle + gameState pair, which made a second launch impossible. Every session now owns its own handle, start time and last progress patch, and the old single-game reading is derived from the collection so nothing else in this file has to know how many games are open. Keyed by profile id on purpose: two copies of the same profile would share a game folder, save files and mods folder, so that pair is refused while a different profile is free to run alongside. */
const sessions = new Map();

/* Where a launch is in its setup phase, before there is a process to track. `launching` covers Java/loader/library/asset downloads, which take minutes the first time and should not read as "nothing is happening". */
const launchesInFlight = new Set();

/* Set when a startup ban check fires before the interface is listening. */
let pendingBan = null;

function currentAccount() {
  return microsoftAccount || localAccount;
}

/* ---------- session helpers ---------- */

function sessionPayload(session) {
  if (!session) return null;
  return {
    profileId: session.profileId,
    name: session.name,
    gameVersion: session.gameVersion,
    loader: session.loader,
    phase: session.phase,
    startedAt: session.startedAt,
    pid: session.handle?.process?.pid || null,
    server: session.server || null,
    exitCode: session.exitCode ?? null,
    error: session.error || null,
  };
}

function activeSessions() {
  return [...sessions.values()];
}

function runningSessions() {
  return activeSessions().filter((s) => s.phase === "running");
}

/* Everything the renderer and the Discord presence need, in one shape. The flat `phase`/`profileId` fields keep older call sites working: they describe the newest session, which is what a single-game launcher used to show. */
function gameStatePayload() {
  const all = activeSessions().sort((a, b) => a.startedAt - b.startedAt);
  const newest = all[all.length - 1] || null;
  let phase = "idle";
  if (newest) phase = newest.phase;

  return {
    phase,
    profileId: newest?.profileId || null,
    launchedAt: newest?.startedAt || 0,
    count: all.length,
    runningCount: all.filter((s) => s.phase === "running").length,
    sessions: all.map(sessionPayload),
  };
}

function broadcastSessions() {
  const state = gameStatePayload();
  send("game-state", state);
  send("instances-changed", state);
  updateTray();
  return state;
}

/* The launch that owns this event. Looked up by id rather than by comparing profile fields, because a session can exit while a replacement is starting. */
function sessionFor(profileId) {
  return sessions.get(profileId) || null;
}

function registerSession(session) {
  sessions.set(session.profileId, session);
  return session;
}

function dropSession(profileId) {
  const session = sessions.get(profileId);
  if (!session) return null;
  sessions.delete(profileId);
  return session;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1040,
    height: 640,
    minWidth: 1040,
    minHeight: 640,
    resizable: true,
    maximizable: true,
    frame: false,
    backgroundColor: "#09090b",
    show: false,
    center: true,
    icon: path.join(__dirname, "build", "icon.ico"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  const templatePath = path.join(__dirname, "src", "views", "index.ejs");
  const outputPath = path.join(app.getPath("userData"), "index.html");
  const outputDir = path.dirname(outputPath);
  const assetBaseUrl = pathToFileURL(
    `${path.join(__dirname, "src", "public")}${path.sep}`
  ).href;

  ejs.renderFile(
    templatePath,
    { version: app.getVersion(), appName: "SnowClient" },
    (err, str) => {
      if (err) {
        console.error("EJS Compile Error:", err);
        return;
      }

      try {
        fs.mkdirSync(outputDir, { recursive: true });
        fs.writeFileSync(
          outputPath,
          str.replace("<head>", `<head>\n  <base href="${assetBaseUrl}">`)
        );
      } catch (writeErr) {
        console.error("Generated HTML write failed:", writeErr);
        return;
      }

      mainWindow.loadFile(outputPath);
    }
  );

  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
    syncPresence();
  });

  mainWindow.on("maximize", broadcastMaximized);
  mainWindow.on("unmaximize", broadcastMaximized);
  mainWindow.on("enter-full-screen", broadcastMaximized);
  mainWindow.on("leave-full-screen", broadcastMaximized);
  mainWindow.webContents.on("did-finish-load", broadcastMaximized);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  /* A window with a game behind it is only hidden. The tray entry is how it comes back, so the player is never left hunting in the taskbar for a launcher that looks gone. */
  mainWindow.on("close", (event) => {
    if (isQuitting) return;
    if (!sessions.size) return;
    if (settingsStore.settings().runInBackground === false) return;
    event.preventDefault();
    hideToTray();
  });
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed())
    mainWindow.webContents.send(channel, payload);
}

/* ---------- presence ---------- */

function syncPresence() {
  const settings = settingsStore.settings();
  discord.setEnabled(settings.discordRpc);
  if (!settings.discordRpc) return;

  const running = runningSessions();
  const starting = activeSessions().filter((s) => s.phase === "launching");
  /* With several games open the newest one is what the player just started, so that is the one Discord should show. */
  const focus =
    [...running, ...starting].sort((a, b) => b.startedAt - a.startedAt)[0] ||
    null;
  const profile = profiles.active();
  const more = running.length > 1 ? ` +${running.length - 1} more` : "";

  let activity;
  if (focus) {
    const since = { start: focus.startedAt };
    activity = running.length
      ? {
          details: "Playing Minecraft",
          state: `${focus.name}${more}`,
          timestamps: since,
        }
      : {
          details: "Starting Minecraft",
          state: `${focus.name}${more}`,
          timestamps: since,
        };
  } else {
    activity = { details: "In the launcher", state: profile.name };
  }

  discord.setActivity(activity);
}

/* ---------- window controls ---------- */

ipcMain.on("window-minimize", () => mainWindow?.minimize());
ipcMain.on("window-close", () => mainWindow?.close());

ipcMain.handle("window-maximize", () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (mainWindow.isMaximized() || mainWindow.isFullScreen()) {
    if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
    else mainWindow.unmaximize();
  } else {
    mainWindow.maximize();
  }
  /* maximize()/unmaximize() resolve on the next native frame on Windows, so isMaximized() would still report the *old* state here. Report the state we just asked for; the maximize/unmaximize events correct it afterwards. */
  return mainWindow.isMaximized() || mainWindow.isFullScreen();
});

ipcMain.handle("window-maximized-state", () =>
  Boolean(
    mainWindow &&
      !mainWindow.isDestroyed() &&
      (mainWindow.isMaximized() || mainWindow.isFullScreen())
  )
);

/* The title bar's X hides to the tray while a game is open; the tray menu and this handler are the only ways back out, so both have to exist. */
ipcMain.on("window-hide", () => hideToTray());
ipcMain.on("tray-show", () => showWindow());
ipcMain.handle("app-quit", () => {
  isQuitting = true;
  app.quit();
});
ipcMain.handle("tray-available", () => Boolean(ensureTray()));

/* Point the custom title bar at the real window state. Without this the restore/maximize glyph can drift whenever the OS changes the window (snap, double-click, Aero shake, work-area change). */
function broadcastMaximized() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  send(
    "window-maximized",
    Boolean(mainWindow.isMaximized() || mainWindow.isFullScreen())
  );
}

/* ---------- tray, background running, notifications */

function trayImage() {
  const icon = nativeImage.createFromPath(
    path.join(__dirname, "build", "icon.png")
  );
  return icon.isEmpty()
    ? nativeImage.createFromPath(path.join(__dirname, "build", "icon.ico"))
    : icon;
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

function hideToTray() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  ensureTray();
  mainWindow.hide();

  if (trayHintShown || !Notification.isSupported()) return;
  trayHintShown = true;
  new Notification({
    title: "SnowClient is still running",
    body: sessions.size
      ? `Minecraft keeps playing in the background. Reopen SnowClient from the tray icon.`
      : "Reopen SnowClient from the tray icon. Quit from its menu to close it.",
    icon: trayImage(),
  }).show();
}

function ensureTray() {
  if (tray) return tray;

  try {
    tray = new Tray(trayImage());
  } catch (err) {
    /* A session without a usable icon (some remote desktop shells) still has to be able to close the launcher, so a missing tray only costs the tray. */
    launcherLog(`tray unavailable: ${err.message}`);
    return null;
  }

  tray.on("click", showWindow);
  tray.on("double-click", showWindow);
  updateTray();
  return tray;
}

function updateTray() {
  if (!tray) return;
  const running = runningSessions().length;
  const total = sessions.size;

  tray.setToolTip(
    total
      ? `SnowClient — ${total} instance${total === 1 ? "" : "s"}${
          running ? " running" : " starting"
        }`
      : "SnowClient"
  );
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: total ? `SnowClient — ${total} running` : "SnowClient",
        enabled: false,
      },
      { type: "separator" },
      { label: "Open SnowClient", click: showWindow },
      {
        label: "Instances…",
        click: () => {
          showWindow();
          send("open-instances");
        },
      },
      {
        label: "Stop all instances",
        enabled: total > 0,
        click: () => {
          for (const s of sessions.values()) s.handle?.stop();
        },
      },
      { type: "separator" },
      {
        label: "Quit SnowClient",
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ])
  );
}

function destroyTray() {
  tray?.destroy();
  tray = null;
}

/* The first time a game survives the launcher being closed, say so out loud: otherwise "SnowClient is still running" looks like a stuck process. */
function notifyGameRunning(session) {
  if (!Notification.isSupported()) return;
  if (settingsStore.settings().backgroundNotice === false) return;
  new Notification({
    title: "SnowClient is running in the background",
    body: `${session.name} is open. Closing this window keeps it running — use the tray icon to come back.`,
    icon: trayImage(),
  }).show();
}

/* After the last game closes the launcher is just a tray icon the player may have forgotten about, so it mentions that the window is still there. */
function maybeNotifyAllClosed() {
  if (sessions.size || !tray || !mainWindow || mainWindow.isVisible()) return;
  if (!Notification.isSupported()) return;
  new Notification({
    title: "Minecraft closed",
    body: "SnowClient is still open in the tray.",
    icon: trayImage(),
  }).show();
}

/* ---------- skins ---------- */

function downloadImageBuffer(url) {
  return new Promise((resolve, reject) => {
    https
      .get(
        url,
        {
          agent: sslBypassAgent,
          headers: { "User-Agent": "MinecraftLauncher/1.0" },
        },
        (res) => {
          if (
            res.statusCode >= 300 &&
            res.statusCode < 400 &&
            res.headers.location
          ) {
            return downloadImageBuffer(res.headers.location)
              .then(resolve)
              .catch(reject);
          }
          if (res.statusCode !== 200) {
            return reject(new Error(`HTTP ${res.statusCode}`));
          }
          const data = [];
          res.on("data", (chunk) => data.push(chunk));
          res.on("end", () => resolve(Buffer.concat(data)));
        }
      )
      .on("error", reject);
  });
}

ipcMain.handle("get-skin-texture", async (event, username) => {
  if (!username || username.trim().length < 3) return null;
  const cleanName = encodeURIComponent(username.trim());
  const sources = [
    `https://minotar.net/skin/${cleanName}`,
    `https://mc-heads.net/skin/${cleanName}`,
  ];

  for (const url of sources) {
    try {
      const buffer = await downloadImageBuffer(url);
      if (buffer.length)
        return `data:image/png;base64,${buffer.toString("base64")}`;
    } catch (err) {
      // try the next mirror
    }
  }
  return null;
});

/* ---------- accounts ---------- */

ipcMain.handle("auth-cracked", async (event, username) => {
  const name = String(username || "").trim();
  if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) {
    return {
      success: false,
      message: "Use 3-16 letters, numbers or underscores.",
    };
  }

  localAccount = {
    username: name,
    uuid: offlineUuid(name),
    accessToken: "0",
    type: "cracked",
  };
  sessionStore.save(localAccount);
  microsoftAccount = null;
  syncLauncherManifest();
  return { success: true, username: name, type: "cracked" };
});

const MINECRAFT_CLIENT_ID = "00000000402b5328";
const REDIRECT_URI = "https://login.live.com/oauth20_desktop.srf";
const SCOPE = "service::user.auth.xboxlive.com::MBI_SSL";

ipcMain.handle("auth-microsoft", async () => {
  return new Promise((resolve) => {
    const authUrl = `https://login.live.com/oauth20_authorize.srf?client_id=${MINECRAFT_CLIENT_ID}&response_type=code&scope=${encodeURIComponent(
      SCOPE
    )}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}`;

    const authWindow = new BrowserWindow({
      width: 520,
      height: 680,
      parent: mainWindow,
      modal: true,
      title: "Sign in to Minecraft",
      autoHideMenuBar: true,
      backgroundColor: "#1b1b1f",
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
      },
    });

    authWindow.webContents.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    );

    let handled = false;

    async function handleRedirect(newUrl) {
      if (handled) return;
      if (newUrl.startsWith(REDIRECT_URI)) {
        handled = true;
        authWindow.close();

        const urlObj = new URL(newUrl);
        const code = urlObj.searchParams.get("code");
        const error = urlObj.searchParams.get("error");

        if (error || !code) {
          resolve({
            success: false,
            message: error || "Login cancelled by user",
          });
          return;
        }

        try {
          const msTokenRes = await fetch(
            "https://login.live.com/oauth20_token.srf",
            {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({
                client_id: MINECRAFT_CLIENT_ID,
                code: code,
                grant_type: "authorization_code",
                redirect_uri: REDIRECT_URI,
                scope: SCOPE,
              }),
            }
          );
          const msTokenData = await msTokenRes.json();

          const xblRes = await fetch(
            "https://user.auth.xboxlive.com/user/authenticate",
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Accept: "application/json",
              },
              body: JSON.stringify({
                Properties: {
                  AuthMethod: "RPS",
                  SiteName: "user.auth.xboxlive.com",
                  RpsTicket: msTokenData.access_token,
                },
                RelyingParty: "http://auth.xboxlive.com",
                TokenType: "JWT",
              }),
            }
          );
      
