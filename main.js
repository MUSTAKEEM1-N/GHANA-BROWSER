const { app, BrowserWindow, WebContentsView, ipcMain, session, shell } = require("electron");
const path = require("path");
const { pathToFileURL } = require("url");
const fs = require("fs");
const crypto = require("crypto");

const SEARCH_HOME = "https://ghana-search.onrender.com";
const NEW_TAB_URL = pathToFileURL(path.join(__dirname, "newtab.html")).toString();
const CHROME_HEIGHT = 194;

let mainWindow;
let tabs = [];
let activeTabId = null;
let browserOverlayOpen = false;
let bookmarks = [];
let historyItems = [];
let downloads = [];
const hookedDownloadSessions = new Set();

const dataDir = () => app.getPath("userData");
const dataFile = (name) => path.join(dataDir(), name);

function readJson(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(dataFile(name), "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(name, value) {
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    fs.writeFileSync(dataFile(name), JSON.stringify(value, null, 2), "utf8");
  } catch (error) {
    console.error(`Could not save ${name}:`, error);
  }
}

function sendToChrome(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function safeHttpUrl(raw) {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  const value = raw.trim();
  if (!value) return null;

  let url;
  try {
    if (/\s/.test(value) || (!value.includes(".") && !/^https?:\/\//i.test(value))) {
      url = new URL(`${SEARCH_HOME}/?q=${encodeURIComponent(value)}`);
    } else {
      url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    }
  } catch {
    return null;
  }

  if (!["http:", "https:"].includes(url.protocol)) return null;
  return url.toString();
}

function activeTab() {
  return tabs.find((tab) => tab.id === activeTabId) || null;
}

function visibleUrl(wc) {
  const current = wc.getURL() || "";
  return current.startsWith(NEW_TAB_URL) ? "" : current;
}

function tabSummary(tab) {
  const wc = tab.view.webContents;
  return {
    id: tab.id,
    title: tab.title || wc.getTitle() || "New Tab",
    url: visibleUrl(wc),
    loading: wc.isLoading(),
    private: tab.private
  };
}

function publishTabs() {
  sendToChrome("browser:tabs-updated", {
    tabs: tabs.map(tabSummary),
    activeTabId
  });
  const tab = activeTab();
  if (tab) {
    const wc = tab.view.webContents;
    sendToChrome("browser:page-state", {
      id: tab.id,
      title: tab.title || wc.getTitle() || "GHANA BROWSER",
      url: visibleUrl(wc),
      canGoBack: wc.canGoBack(),
      canGoForward: wc.canGoForward(),
      loading: wc.isLoading(),
      private: tab.private
    });
  }
}

function addHistory(url, title, isPrivate) {
  if (isPrivate || !url || !/^https?:/i.test(url)) return;
  historyItems.unshift({ url, title: title || url, visitedAt: new Date().toISOString() });
  historyItems = historyItems.slice(0, 500);
  writeJson("history.json", historyItems);
  sendToChrome("browser:history-updated", historyItems);
}

function layoutViews() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const [width, height] = mainWindow.getContentSize();
  for (const tab of tabs) {
    if (tab.id === activeTabId) {
      tab.view.setBounds({
        x: 0,
        y: CHROME_HEIGHT,
        width,
        height: Math.max(100, height - CHROME_HEIGHT)
      });
      tab.view.setVisible(!browserOverlayOpen);
    } else {
      tab.view.setVisible(false);
    }
  }
}

function attachTabEvents(tab) {
  const wc = tab.view.webContents;

  wc.on("page-title-updated", (_event, title) => {
    tab.title = title;
    publishTabs();
  });

  wc.on("did-navigate", (_event, url) => {
    tab.title = wc.getTitle() || url;
    addHistory(url, tab.title, tab.private);
    publishTabs();
  });

  wc.on("did-navigate-in-page", () => publishTabs());
  wc.on("did-start-loading", () => publishTabs());
  wc.on("did-stop-loading", () => publishTabs());

  wc.setWindowOpenHandler(({ url }) => {
    const safe = safeHttpUrl(url);
    if (safe) createTab(safe, tab.private);
    return { action: "deny" };
  });

  wc.on("will-navigate", (event, url) => {
    try {
      const parsed = new URL(url);
      if (!["http:", "https:", "file:"].includes(parsed.protocol)) event.preventDefault();
    } catch {
      event.preventDefault();
    }
  });

  wc.on("will-redirect", (event, url) => {
    try {
      const parsed = new URL(url);
      if (!["http:", "https:"].includes(parsed.protocol)) event.preventDefault();
    } catch {
      event.preventDefault();
    }
  });

  attachDownloadEvents(wc.session);
}

function attachDownloadEvents(downloadSession) {
  if (hookedDownloadSessions.has(downloadSession)) return;
  hookedDownloadSessions.add(downloadSession);

  downloadSession.on("will-download", (_event, item) => {
    const download = {
      id: crypto.randomUUID(),
      filename: item.getFilename(),
      url: item.getURL(),
      savePath: item.getSavePath(),
      state: "downloading",
      received: 0,
      total: item.getTotalBytes()
    };
    downloads.unshift(download);
    const update = () => {
      download.received = item.getReceivedBytes();
      download.total = item.getTotalBytes();
      download.savePath = item.getSavePath();
      sendToChrome("browser:downloads-updated", downloads);
    };
    item.on("updated", (_event, state) => {
      if (state === "interrupted") download.state = "interrupted";
      update();
    });
    item.once("done", (_event, state) => {
      download.state = state;
      download.savePath = item.getSavePath();
      update();
    });
    update();
  });
}

function createTab(rawUrl = SEARCH_HOME, isPrivate = false) {
  // Every new browser tab, including requests for the old custom New Tab page,
  // now opens the live GHANA SEARCH homepage.
  const requestedUrl =
    !rawUrl || rawUrl === "newtab" || rawUrl === NEW_TAB_URL
      ? SEARCH_HOME
      : rawUrl;
  const url = safeHttpUrl(requestedUrl) || SEARCH_HOME;
  const partition = isPrivate ? `incognito-${crypto.randomUUID()}` : "persist:ghana-browser";
  const view = new WebContentsView({
    webPreferences: {
      partition,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  });

  const tab = {
    id: crypto.randomUUID(),
    view,
    title: isPrivate ? "Private tab" : "GHANA SEARCH",
    private: isPrivate
  };

  tabs.push(tab);
  mainWindow.contentView.addChildView(view);
  attachTabEvents(tab);
  activeTabId = tab.id;
  layoutViews();
  view.webContents.loadURL(url).catch((error) => console.error("Navigation error:", error));
  publishTabs();
  return tab.id;
}

function closeTab(id) {
  const index = tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return;
  const [tab] = tabs.splice(index, 1);
  mainWindow.contentView.removeChildView(tab.view);
  tab.view.webContents.close();

  if (tabs.length === 0) {
    createTab(SEARCH_HOME, false);
    return;
  }
  if (activeTabId === id) {
    activeTabId = tabs[Math.max(0, index - 1)].id;
  }
  layoutViews();
  publishTabs();
}

function activateTab(id) {
  if (!tabs.some((tab) => tab.id === id)) return;
  activeTabId = id;
  layoutViews();
  publishTabs();
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 620,
    title: "GHANA BROWSER",
    backgroundColor: "#111111",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.loadFile("index.html");
  mainWindow.webContents.once("did-finish-load", () => {
    createTab(SEARCH_HOME, false);
    sendToChrome("browser:bookmarks-updated", bookmarks);
    sendToChrome("browser:history-updated", historyItems);
    sendToChrome("browser:downloads-updated", downloads);
  });

  mainWindow.on("resize", layoutViews);
  mainWindow.on("closed", () => {
    for (const tab of tabs) {
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
    }
    tabs = [];
    mainWindow = null;
  });
}

ipcMain.handle("browser:overlay:set", (_event, isOpen) => {
  browserOverlayOpen = Boolean(isOpen);
  layoutViews();
  return true;
});

ipcMain.handle("browser:tabs:get", () => ({
  tabs: tabs.map(tabSummary),
  activeTabId
}));
ipcMain.handle("browser:tabs:new", (_event, options = {}) =>
  createTab(options.url || SEARCH_HOME, Boolean(options.private))
);
ipcMain.handle("browser:tabs:activate", (_event, id) => activateTab(id));
ipcMain.handle("browser:tabs:close", (_event, id) => closeTab(id));

ipcMain.handle("browser:navigate", async (_event, address) => {
  const tab = activeTab();
  const url = safeHttpUrl(address);
  if (!tab || !url) return false;
  try {
    await tab.view.webContents.loadURL(url);
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle("browser:back", () => {
  const wc = activeTab()?.view.webContents;
  if (wc?.canGoBack()) wc.goBack();
});
ipcMain.handle("browser:forward", () => {
  const wc = activeTab()?.view.webContents;
  if (wc?.canGoForward()) wc.goForward();
});
ipcMain.handle("browser:reload", () => activeTab()?.view.webContents.reload());
ipcMain.handle("browser:home", () => activeTab()?.view.webContents.loadURL(SEARCH_HOME));

ipcMain.handle("browser:bookmarks:get", () => bookmarks);
ipcMain.handle("browser:bookmarks:add", (_event, item) => {
  if (!item || typeof item.url !== "string" || !/^https?:/i.test(item.url)) return bookmarks;
  if (!bookmarks.some((bookmark) => bookmark.url === item.url)) {
    bookmarks.unshift({ title: String(item.title || item.url).slice(0, 200), url: item.url });
    writeJson("bookmarks.json", bookmarks);
  }
  sendToChrome("browser:bookmarks-updated", bookmarks);
  return bookmarks;
});
ipcMain.handle("browser:bookmarks:remove", (_event, url) => {
  bookmarks = bookmarks.filter((item) => item.url !== url);
  writeJson("bookmarks.json", bookmarks);
  sendToChrome("browser:bookmarks-updated", bookmarks);
  return bookmarks;
});

ipcMain.handle("browser:history:get", () => historyItems);
ipcMain.handle("browser:history:clear", () => {
  historyItems = [];
  writeJson("history.json", historyItems);
  sendToChrome("browser:history-updated", historyItems);
  return true;
});
ipcMain.handle("browser:downloads:get", () => downloads);
ipcMain.handle("browser:downloads:open", async (_event, savePath) => {
  if (typeof savePath !== "string" || !savePath) return false;
  const error = await shell.openPath(savePath);
  return !error;
});
ipcMain.handle("browser:downloads:folder", () => shell.openPath(app.getPath("downloads")));

app.whenReady().then(() => {
  bookmarks = readJson("bookmarks.json", []);
  historyItems = readJson("history.json", []);
  createMainWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
