const { app, BrowserWindow, dialog, ipcMain, shell, safeStorage } = require("electron");
const { createTailscaleSharing } = require('./tailscale.cjs');
const { createUpdater } = require('./updater.cjs');
const { invitationFromArgs, validInviteUrl } = require('./invitations.cjs');
const { createSyncBridge } = require('./sync-ipc.cjs');
const { createLog, availablePort, waitForReady, explain, confirmUnpackedApp } = require('./startup.cjs');
const { spawn } = require("node:child_process");
const { existsSync, readFileSync, statSync, writeFileSync, mkdirSync, openSync, closeSync, unlinkSync } = require("node:fs");
const { randomBytes } = require("node:crypto");
const { basename, dirname, join, resolve } = require("node:path");

let serverProcess = null;
let mainWindow = null;
let splashWindow = null;
let activeVaultPath = "";
let activeVaultIsCustom = false;
let localOrigin = '';
let pendingInvitation=invitationFromArgs(process.argv);
let sharing=null, updater=null;
let resolvedDataRoot = '';
let missingVaultPath = '';
let log = null;
let quitting = false, reopening = false;

function trustedFrame(event) {
  return Boolean(mainWindow && event.sender===mainWindow.webContents && event.senderFrame===mainWindow.webContents.mainFrame && localOrigin && new URL(event.senderFrame.url).origin===localOrigin);
}
function localHandle(channel,handler){ipcMain.handle(channel,async(event,...args)=>{if(!trustedFrame(event))throw new Error('Disponível somente no PentaMark deste PC.');return handler(...args);});}
function deliverInvitation(args) {
  const value=invitationFromArgs(args);if(!value)return;
  pendingInvitation=value;
  if(mainWindow&&!mainWindow.webContents.isLoading()&&mainWindow.webContents.getURL().startsWith(localOrigin+'/')){
    // Keep it until the renderer consumes it: the document can be loaded before
    // React has installed its listener.
    mainWindow.webContents.send('pentamark:invitation',value);
  }
}

function appRoot() {
  return app.isPackaged ? process.resourcesPath : resolve(__dirname, "..");
}

function canWriteDataDirectory(directory) {
  let probe = '';
  try {
    mkdirSync(directory, { recursive: true });
    probe = join(directory, `.pentamark-write-${process.pid}-${randomBytes(8).toString('hex')}`);
    const descriptor = openSync(probe, 'wx');
    closeSync(descriptor);
    unlinkSync(probe);
    probe = '';
    return true;
  } catch {
    return false;
  } finally {
    if (probe) { try { unlinkSync(probe); } catch { /* Preserve the original failure. */ } }
  }
}

function dataRoot() {
  if (resolvedDataRoot) return resolvedDataRoot;
  if (process.env.PENTAMARK_DATA_DIR) {
    const explicit = resolve(process.env.PENTAMARK_DATA_DIR);
    if (!canWriteDataDirectory(explicit)) throw new Error(`Sem permissão para gravar os dados do PentaMark em: ${explicit}`);
    return resolvedDataRoot = explicit;
  }
  const portableDirectory = process.env.PORTABLE_EXECUTABLE_DIR;
  const executableDirectory = dirname(process.execPath);
  const candidate = portableDirectory ? resolve(portableDirectory) : executableDirectory;
  const hasVault = existsSync(join(candidate, 'vault'));
  const hasConfig = existsSync(join(candidate, 'pentamark.config.json'));
  if (portableDirectory || hasVault || hasConfig) {
    if (canWriteDataDirectory(candidate)) return resolvedDataRoot = candidate;
    // Never silently abandon a real portable vault in favour of an empty one.
    if (hasVault) throw new Error(`Sem permissão para gravar o cofre em: ${candidate}. Mova o aplicativo e seu cofre para uma pasta do usuário.`);
  }
  const userDirectory = app.getPath('userData');
  if (!canWriteDataDirectory(userDirectory)) throw new Error(`Sem permissão para gravar os dados do PentaMark em: ${userDirectory}`);
  return resolvedDataRoot = userDirectory;
}

// An explicitly isolated profile must be selected before reading settings or
// acquiring the single-instance lock. Native validation uses a disposable one.
if (process.env.PENTAMARK_USER_DATA_DIR) {
  const profileDirectory = resolve(process.env.PENTAMARK_USER_DATA_DIR);
  if (!canWriteDataDirectory(profileDirectory)) throw new Error(`Sem permissão para gravar o perfil do PentaMark em: ${profileDirectory}`);
  app.setPath('userData', profileDirectory);
}

function defaultVaultDirectory() {
  return join(dataRoot(), "vault");
}

function desktopSettingsPath() {
  return join(app.getPath("userData"), "pentamark.desktop.json");
}

function savedVaultDirectory() {
  missingVaultPath = '';
  try {
    const settings = JSON.parse(readFileSync(desktopSettingsPath(), "utf8"));
    const storedPath = String(settings.vaultPath || "").trim();
    if (!storedPath) return "";
    const candidate = resolve(storedPath);
    if (candidate && existsSync(candidate) && statSync(candidate).isDirectory()) return candidate;
    missingVaultPath = candidate;
  } catch {
    // O cofre padrão continua disponível se a pasta escolhida sumir.
  }
  return "";
}

function rendererIsLocal(event) {
  try {
    const page = new URL(event.senderFrame.url);
    return page.hostname === "127.0.0.1" || page.hostname === "localhost";
  } catch {
    return false;
  }
}

function activeNotesDirectory() {
  return activeVaultIsCustom ? activeVaultPath : join(activeVaultPath, "notes");
}

function configuredNetwork(directory) {
  try {
    const config = JSON.parse(readFileSync(join(directory, "pentamark.config.json"), "utf8"));
    const port = Number(config.port);
    return { port: port >= 1024 && port <= 65535 ? port : 3417, bind: typeof config.bind === 'string' && config.bind ? config.bind : '0.0.0.0' };
  } catch {
    return { port: 3417, bind: '0.0.0.0' };
  }
}

function startServer(directory, vaultDirectory, customVault, port) {
  const serverPath = join(appRoot(), "local", "server.mjs");
  serverProcess = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      PENTAMARK_DESKTOP: "1",
      PENTAMARK_USER_DATA_DIR: app.getPath('userData'),
      PENTAMARK_DATA_DIR: directory,
      PENTAMARK_PORT: String(port),
      ...(customVault ? { PENTAMARK_VAULT_DIR: vaultDirectory } : {}),
    },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  serverProcess.stdout?.on("data", (chunk) => log.info(chunk));
  serverProcess.stderr?.on("data", (chunk) => log.error(chunk));
  serverProcess.on("exit", (code, signal) => log.info(`Serviço local encerrado: código ${code}, sinal ${signal}`));
}

const syncBridge = createSyncBridge({ getChild: () => serverProcess, trustedFrame,
  validationPath: join(appRoot(), 'local', 'sync', 'replica-validation.mjs'),
  pickImportFile: async () => { const result = await dialog.showOpenDialog(mainWindow, { title: 'Importar arquivo na cópia offline', properties: ['openFile'] }); return result.canceled ? null : result.filePaths[0]; },
  pickExportFile: async () => { const result = await dialog.showSaveDialog(mainWindow, { title: 'Exportar versão preservada', defaultPath: 'PentaMark-version', properties: ['showOverwriteConfirmation'] }); return result.canceled ? null : result.filePath; },
  pickExportDirectory: async () => { const result = await dialog.showOpenDialog(mainWindow, { title: 'Exportar réplica completa para uma pasta', properties: ['openDirectory', 'createDirectory'] }); return result.canceled ? null : result.filePaths[0]; },
});
ipcMain.handle('pentamark:sync', (event, command) => syncBridge.invoke(event, command));
app.on('will-quit', () => syncBridge.close());
app.on('quit', () => log?.info('Encerrado.'));

function splashStatus(text) {
  if (!splashWindow || splashWindow.isDestroyed()) return;
  void splashWindow.webContents.executeJavaScript(`document.querySelector('[role=status]').textContent=${JSON.stringify(text)}`).catch(() => {});
}

function openSplash() {
  splashWindow = new BrowserWindow({
    width: 460, height: 320, frame: false, resizable: false, show: false,
    backgroundColor: "#090c0f", title: "Abrindo PentaMark",
    icon: join(appRoot(), "local-dist", "pentamark-window-icon.png"),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  splashWindow.once("ready-to-show", () => splashWindow?.show());
  splashWindow.on("closed", () => { splashWindow = null; });
  // Closing the splash before it finished loading is the normal, fast case.
  splashWindow.loadFile(join(__dirname, "splash.html")).catch(error => { if (splashWindow) log.error(error); });
}

/** A vault on a missing drive must not look like an empty, lost vault. */
async function selectVault() {
  for (;;) {
    const selected = savedVaultDirectory();
    if (selected || !missingVaultPath) return selected;
    log.error(`Cofre escolhido não encontrado: ${missingVaultPath}`);
    const { response } = await dialog.showMessageBox({
      type: "warning", title: "PentaMark", noLink: true, defaultId: 0, cancelId: 3,
      message: "A pasta do seu cofre não foi encontrada",
      detail: `${missingVaultPath}\n\nEla pode estar em um disco desconectado ou ter sido movida. Nada foi apagado pelo PentaMark.`,
      buttons: ["Tentar novamente", "Escolher outra pasta", "Abrir o cofre padrão", "Fechar"],
    });
    if (response === 0) continue;
    if (response === 2) return "";
    if (response === 3) return null;
    const picked = await dialog.showOpenDialog({ title: "Abrir cofre do PentaMark", buttonLabel: "Abrir este cofre", properties: ["openDirectory"] });
    if (picked.canceled || !picked.filePaths[0]) continue;
    writeFileSync(desktopSettingsPath(), `${JSON.stringify({ vaultPath: resolve(picked.filePaths[0]) }, null, 2)}\n`, "utf8");
  }
}

async function createWindow() {
  const started = Date.now();
  const mark = step => log.info(`${step} (+${Date.now() - started} ms)`);
  openSplash();
  const directory = dataRoot();
  const selectedVault = await selectVault();
  if (selectedVault === null) { app.quit(); return; }
  activeVaultIsCustom = Boolean(selectedVault);
  activeVaultPath = selectedVault || defaultVaultDirectory();
  const network = configuredNetwork(directory);
  const { port, reason } = await availablePort(network.port, network.bind);
  if (reason) log.info(`Porta ${network.port} indisponível (${reason}); usando ${port} nesta sessão.`);
  localOrigin=`http://127.0.0.1:${port}`;
  log.info(`Dados: ${directory} | Cofre: ${activeVaultPath} | Porta: ${port}`);
  sharing=createTailscaleSharing({app,safeStorage,shell,getPort:()=>port});
  updater=createUpdater({app,dataRoot,stopServer:async()=>{
    if(!serverProcess||serverProcess.exitCode!==null)return;
    const child=serverProcess;
    await new Promise(resolveStop=>{const timer=setTimeout(resolveStop,3000);child.once('exit',()=>{clearTimeout(timer);resolveStop();});child.kill();});
  }});
  startServer(directory, activeVaultPath, activeVaultIsCustom, port);
  const ready = waitForReady(serverProcess, { onSlow: () => {
    mark("O serviço local ainda está iniciando");
    splashStatus("O disco está ocupado. Ainda abrindo seu cofre…");
  } });
  // Create the main window while the local service starts, not after it.
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 920,
    minHeight: 620,
    show: false,
    backgroundColor: "#090c0f",
    title: "PentaMark",
    icon: join(appRoot(), "local-dist", "pentamark-window-icon.png"),
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: join(__dirname, "preload.cjs"),
    },
  });

  mainWindow.on("closed", () => { mainWindow = null; });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("render-process-gone", (_event, details) => log.error(`Janela encerrada pelo sistema: ${details.reason} (${details.exitCode})`));
  let shown = false;
  const show = () => {
    if (shown || !mainWindow || mainWindow.isDestroyed()) return;
    shown = true;
    mainWindow.show();
    splashWindow?.destroy();
    mark("Janela aberta");
    confirmUnpackedApp();
  };
  await ready;
  mark("Serviço local pronto");
  mainWindow.once("ready-to-show", show);
  // Closing the window while it finishes loading is not a startup failure.
  await mainWindow.loadURL(localOrigin).catch(error => { if (!shown) throw error; log.error(error); });
  // A failing graphics driver can suppress ready-to-show with a loaded page.
  setTimeout(show, 3000);
}

app.setName("PentaMark");
localHandle('pentamark:tailscale-status',()=>sharing.status());
localHandle('pentamark:tailscale-save-key',key=>sharing.saveKey(key));
localHandle('pentamark:tailscale-forget-key',()=>sharing.forgetKey());
localHandle('pentamark:tailscale-invite',()=>sharing.createInvite());
localHandle('pentamark:tailscale-setup',step=>sharing.openSetup(step));
localHandle('pentamark:invitation-consume',()=>{const value=pendingInvitation;pendingInvitation=null;return value;});
localHandle('pentamark:invitation-open',async url=>{if(!validInviteUrl(url))throw new Error('Convite inválido.');await shell.openExternal(url);});
localHandle('pentamark:update-status',()=>updater.getStatus());
localHandle('pentamark:update-check',()=>updater.check());
localHandle('pentamark:update-download',()=>updater.download());
localHandle('pentamark:update-install',()=>updater.install());
ipcMain.handle("pentamark:get-profile", () => {
  try {
    const profile = JSON.parse(readFileSync(join(dataRoot(), "pentamark.profile.json"), "utf8"));
    return { name: String(profile.name || "").slice(0, 60), avatar: String(profile.avatar || "").slice(0, 150_000) };
  } catch {
    return { name: "", avatar: "" };
  }
});
ipcMain.handle("pentamark:set-profile", (_event, profile) => {
  try {
    const name = String(profile?.name || "").trim().replace(/[\r\n\t]/g, " ").slice(0, 60);
    const avatarValue = String(profile?.avatar || "");
    const avatar = /^data:image\/(?:png|jpeg|webp);base64,/i.test(avatarValue) && avatarValue.length <= 150_000 ? avatarValue : "";
    writeFileSync(join(dataRoot(), "pentamark.profile.json"), `${JSON.stringify({ name, avatar }, null, 2)}\n`, "utf8");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("pentamark:get-vault", (event) => {
  if (!rendererIsLocal(event)) return { ok: false, error: "Disponível apenas no host" };
  return { ok: true, path: activeVaultPath, name: basename(activeVaultPath), custom: activeVaultIsCustom };
});
ipcMain.handle("pentamark:choose-vault", async (event) => {
  try {
    if (!rendererIsLocal(event)) return { ok: false, error: "Disponível apenas no host" };
    const selected = await dialog.showOpenDialog(mainWindow, {
      title: "Abrir cofre do PentaMark",
      defaultPath: activeVaultPath,
      buttonLabel: "Abrir este cofre",
      properties: ["openDirectory", "createDirectory"],
    });
    if (selected.canceled || !selected.filePaths[0]) return { ok: true, canceled: true };
    const chosen = resolve(selected.filePaths[0]);
    const useDefaultLayout = chosen === resolve(defaultVaultDirectory());
    writeFileSync(desktopSettingsPath(), `${JSON.stringify({ vaultPath: useDefaultLayout ? "" : chosen }, null, 2)}\n`, "utf8");
    setTimeout(() => {
      app.relaunch();
      app.exit(0);
    }, 220);
    return { ok: true, path: chosen, restarting: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
ipcMain.handle("pentamark:show-vault", async (event) => {
  try {
    if (!rendererIsLocal(event)) return { ok: false, error: "Disponível apenas no host" };
    const error = await shell.openPath(activeVaultPath);
    return error ? { ok: false, error } : { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
function validatedVaultItem(kind, relativePath) {
  if (kind !== "note" && kind !== "folder" && kind !== "asset") throw new Error("Tipo de item inválido");
  const normalized = String(relativePath || "").replaceAll("\\", "/").replace(/^\/+/, "");
  if (!normalized || normalized.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Caminho inválido");
  const directory = resolve(kind === "asset" ? activeVaultPath : activeNotesDirectory());
  const absolute = resolve(directory, normalized);
  if (!absolute.startsWith(`${directory}\\`) && !absolute.startsWith(`${directory}/`)) throw new Error("Caminho inválido");
  if (!existsSync(absolute)) throw new Error("O item não existe mais");
  const relative = activeVaultIsCustom || kind === "asset" ? normalized : `notes/${normalized}`;
  return { absolute, relative };
}
ipcMain.handle("pentamark:resolve-item-path", (event, kind, relativePath) => {
  try {
    if (!rendererIsLocal(event)) return {ok:false,error:"Disponível apenas no Desktop local"};
    const {absolute,relative} = validatedVaultItem(kind,relativePath);
    return {ok:true,absolute,relative};
  } catch(error) {return {ok:false,error:error instanceof Error ? error.message : String(error)};}
});
ipcMain.handle("pentamark:show-item", async (event, kind, relativePath) => {
  try {
    if (!rendererIsLocal(event)) return { ok: false, error: "Disponível apenas no cofre local do host" };
    const {absolute: target} = validatedVaultItem(kind, relativePath);
    if (kind === "folder") {
      const error = await shell.openPath(target);
      return error ? { ok: false, error } : { ok: true };
    }
    shell.showItemInFolder(target);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();
app.on("second-instance", (_event,argv) => {
  deliverInvitation(argv);
  // Opened again while the previous window is still closing on a slow disk: the
  // new process has already given up, so this one must reopen the app.
  if (quitting) { if (!reopening) { reopening = true; app.relaunch(); log?.info('Reabrindo após o encerramento.'); } return; }
  if (!mainWindow || !mainWindow.isVisible()) { splashWindow?.focus(); return; }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});
app.on('open-url',(event,url)=>{event.preventDefault();deliverInvitation([url]);});
if(app.isPackaged&&process.platform==='win32') app.setAsDefaultProtocolClient('pentamark',process.env.PORTABLE_EXECUTABLE_FILE||process.execPath);
async function startupFailed(error) {
  failing = true;
  log.error(error);
  splashWindow?.destroy();
  mainWindow?.destroy();
  const { response } = await dialog.showMessageBox({
    type: "error", title: "PentaMark não iniciou", noLink: true, defaultId: 0, cancelId: 1,
    message: "O PentaMark não conseguiu abrir",
    detail: `${explain(error)}\n\nSuas notas não foram alteradas.\nRegistro: ${log.path}`,
    buttons: ["Mostrar registro", "Fechar"],
  });
  if (response === 0) shell.showItemInFolder(log.path);
  app.quit();
}
if (hasSingleInstanceLock) {
  log = createLog(join(app.getPath('userData'), 'logs'));
  log.info(`PentaMark ${app.getVersion()} | Electron ${process.versions.electron} | Windows ${process.getSystemVersion()}`);
  process.on('uncaughtException', error => log.error(error));
  process.on('unhandledRejection', error => log.error(error));
  app.on('child-process-gone', (_event, details) => log.error(`Processo ${details.type} encerrado: ${details.reason} (${details.exitCode})`));
  app.whenReady().then(createWindow).catch(startupFailed);
}

let failing = false;
app.on("window-all-closed", () => { if (!failing) app.quit(); });
app.on("before-quit", () => {
  quitting = true;
  log?.info("Encerrando.");
  if (serverProcess && serverProcess.exitCode === null) serverProcess.kill();
});
