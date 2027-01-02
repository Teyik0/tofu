import { dlopen } from "bun:ffi";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

const mac = process.platform === "darwin";
const windows = process.platform === "win32";
const session = resolve("session.log");
const shots = resolve("shots");
mkdirSync(shots, { recursive: true });
const serverLog = resolve("server.log");
writeFileSync(serverLog, "");
const failures = [];
const started = Date.now();
let resigned = false;
const redact = (text) =>
  String(text)
    .replaceAll(/"cookie"\s*:\s*"[^"]*"/gu, '"cookie":"…"')
    .replaceAll(/furin_desktop_[^"'\s;]+/gu, "furin_desktop_…");
const note = (text) => console.log(`PROBE ${process.platform} ${((Date.now() - started) / 1000).toFixed(0)} s | ${redact(text)}`);
const check = (name, ok, detail = "") => {
  const flat = redact(detail).replaceAll(/\s*\r?\n\s*/gu, " ; ");
  console.log(`PROBE ${ok ? "OK" : "FAIL"} ${name}${flat ? `: ${flat}` : ""}`);
  if (!ok) failures.push(name);
};
const run = (...command) => {
  const { exitCode, stderr, stdout } = Bun.spawnSync(command);
  return { exitCode, text: `${stdout}${stderr}`.trim() };
};
async function until(label, read, seconds) {
  const deadline = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await Bun.sleep(500);
  }
  throw new Error(`${label}: timed out, last ${last instanceof Error ? last.message : JSON.stringify(last)}`);
}

const local = process.env.LOCALAPPDATA ?? "";
const appRoot = mac ? "/Applications/Tofu.app/Contents" : join(local, "app.tofu.torrents", "stable", "app");
const launcher = () => (mac ? "/Applications/Tofu.app/Contents/MacOS/launcher" : join(appRoot, "bin", "launcher.exe"));
const versionPath = () => (mac ? "/Applications/Tofu.app/Contents/Resources/version.json" : join(appRoot, "Resources", "version.json"));
function readVersion() {
  const path = versionPath();
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}
const versionFile = () => {
  const root = mac ? "/Applications/Tofu.app/Contents" : join(local, "app.tofu.torrents");
  if (!existsSync(root)) return "";
  const found = [...new Bun.Glob("**/version.json").scanSync({ cwd: root, dot: true })].map((path) => join(root, path));
  return found
    .map((path) => {
      try {
        return `${path.slice(root.length)} ${readFileSync(path, "utf8").replaceAll(/\s+/gu, " ").slice(0, 220)}`;
      } catch {
        return `${path.slice(root.length)} (unreadable)`;
      }
    })
    .join(" ; ");
};
function patchBaseUrl(path, url) {
  const beforeText = readFileSync(path, "utf8");
  const before = JSON.parse(beforeText);
  const afterText = beforeText.replace(/("baseUrl"\s*:\s*")(?:[^"\\]|\\.)*(")/u, (_match, start, end) => `${start}${url}${end}`);
  if (afterText === beforeText) throw new Error(`baseUrl was not found in ${path}`);
  const after = JSON.parse(afterText);
  const strip = (value) => {
    const { baseUrl: _baseUrl, ...rest } = value;
    return rest;
  };
  if (JSON.stringify(strip(before)) !== JSON.stringify(strip(after))) throw new Error("more than baseUrl changed");
  if (after.baseUrl !== url) throw new Error(`baseUrl is ${after.baseUrl}, expected ${url}`);
  writeFileSync(path, afterText);
  return { after: after.baseUrl, before: before.baseUrl };
}

const ps = (mode) => run("powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", resolve("processes.ps1"), mode).text;
const macPids = () => run("sh", "-c", "(lsof -t /Applications/Tofu.app/Contents/MacOS/bun /Applications/Tofu.app/Contents/MacOS/launcher; pgrep -f Tofu.app/Contents) 2>/dev/null | sort -un | paste -sd, -").text.trim();
const macList = 'pids=$( (lsof -t /Applications/Tofu.app/Contents/MacOS/bun /Applications/Tofu.app/Contents/MacOS/launcher; pgrep -f Tofu.app/Contents) 2>/dev/null | sort -un | paste -sd, -); [ -n "$pids" ] && ps -o pid=,ppid=,command= -p $pids';
const processes = () => (mac ? (macPids() ? run("sh", "-c", macList).text : "") : ps("list"));
function processDetails() {
  if (mac) {
    const pids = macPids();
    if (!pids) return [];
    const { text } = run("ps", "-o", "pid=,lstart=,command=", "-p", pids);
    return text
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => {
        const parts = line.trim().split(/\s+/u);
        const pid = Number(parts[0]);
        const startedAt = Date.parse(parts.slice(1, 6).join(" "));
        const command = parts.slice(6).join(" ");
        const name = /\/Contents\/MacOS\/bun(?:\s|$)/u.test(command)
          ? "bun"
          : /\/Contents\/MacOS\/launcher(?:\s|$)/u.test(command)
            ? "launcher"
            : (command.split("/").pop() ?? command);
        return { command, exe: command, name, pid, startedAt };
      });
  }
  return ps("details")
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => {
      const [pid, name, exe, started] = line.split("|");
      return { command: exe, exe, name, pid: Number(pid), startedAt: Number(started) };
    });
}
async function quit() {
  if (mac) note(`quit: ${JSON.stringify(run("osascript", "-e", 'quit app id "app.tofu.torrents"'))}`);
  else ps("close");
  try {
    await until("quit", () => !processes(), 20);
    note("the app ended by itself");
  } catch {
    note(`the app is still there, it is ended: ${processes().split("\n").length} processes`);
    if (mac) run("sh", "-c", "kill -TERM $(lsof -t /Applications/Tofu.app/Contents/MacOS/bun /Applications/Tofu.app/Contents/MacOS/launcher 2>/dev/null)");
    else ps("kill");
    await until("end", () => !processes(), 30);
  }
}

const shot = (name) => {
  const path = join(shots, `${process.platform}-${name}.png`);
  if (mac) run("screencapture", "-x", path);
  else run("powershell", "-NoProfile", "-Command", `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $i=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($i); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $i.Save('${path}')`);
  note(`picture ${name} ${existsSync(path) ? statSync(path).size : "missing"}`);
};
function shotRegion(name, x, y, width, height, scale = 1) {
  const path = join(shots, `${process.platform}-${name}.png`);
  if (!windows) return;
  const script = `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $src=New-Object System.Drawing.Bitmap ${width},${height}; $g=[System.Drawing.Graphics]::FromImage($src); $g.CopyFromScreen(${x},${y},0,0,(New-Object System.Drawing.Size ${width},${height})); $dst=New-Object System.Drawing.Bitmap ${width * scale},${height * scale}; $g2=[System.Drawing.Graphics]::FromImage($dst); $g2.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor; $g2.PixelOffsetMode=[System.Drawing.Drawing2D.PixelOffsetMode]::Half; $g2.DrawImage($src,0,0,${width * scale},${height * scale}); $dst.Save('${path}')`;
  run("powershell", "-NoProfile", "-Command", script);
  note(`picture ${name} ${existsSync(path) ? statSync(path).size : "missing"}`);
}

const wide = (text) => Buffer.from(`${text}\0`, "utf16le");
const user32 = windows
  ? dlopen("user32.dll", {
      FindWindowExW: { args: ["u64", "u64", "ptr", "ptr"], returns: "u64" },
      GetClassNameW: { args: ["u64", "ptr", "i32"], returns: "i32" },
      GetCursorPos: { args: ["ptr"], returns: "i32" },
      GetForegroundWindow: { args: [], returns: "u64" },
      GetMenu: { args: ["u64"], returns: "u64" },
      GetSystemMetrics: { args: ["i32"], returns: "i32" },
      GetWindowRect: { args: ["u64", "ptr"], returns: "i32" },
      GetWindowTextW: { args: ["u64", "ptr", "i32"], returns: "i32" },
      GetWindowThreadProcessId: { args: ["u64", "ptr"], returns: "u32" },
      IsWindowVisible: { args: ["u64"], returns: "i32" },
      SetCursorPos: { args: ["i32", "i32"], returns: "i32" },
      keybd_event: { args: ["u8", "u8", "u32", "u64"], returns: "void" },
      mouse_event: { args: ["u32", "u32", "u32", "u32", "u64"], returns: "void" },
    }).symbols
  : null;
function describeWindow(hwnd) {
  if (!hwnd) return "0";
  const cls = Buffer.alloc(128);
  const title = Buffer.alloc(256);
  user32.GetClassNameW(hwnd, cls, 64);
  user32.GetWindowTextW(hwnd, title, 128);
  const text = (buffer) => buffer.toString("utf16le").split("\0")[0];
  return `${hwnd} ${text(cls)} "${text(title)}"`;
}
function findTofuWindow() {
  if (!windows) return undefined;
  let after = 0n;
  do {
    after = user32.FindWindowExW(0n, after, null, wide("Tofu")) ?? 0n;
    if (after && user32.IsWindowVisible(after)) return after;
  } while (after);
  return undefined;
}
async function clickReal(x, y, right = false) {
  x = Math.round(x);
  y = Math.round(y);
  const width = user32.GetSystemMetrics(0);
  const height = user32.GetSystemMetrics(1);
  user32.mouse_event(0x8001, Math.round((x * 65535) / Math.max(1, width - 1)), Math.round((y * 65535) / Math.max(1, height - 1)), 0, 0n);
  await Bun.sleep(350);
  const point = new Int32Array(2);
  user32.GetCursorPos(point);
  if (Math.abs(point[0] - x) > 2 || Math.abs(point[1] - y) > 2) {
    user32.SetCursorPos(x, y);
    await Bun.sleep(200);
    user32.GetCursorPos(point);
  }
  note(`clickReal ${x},${y}: cursor ${point[0]},${point[1]}, foreground ${describeWindow(user32.GetForegroundWindow())}`);
  user32.mouse_event(right ? 8 : 2, 0, 0, 0, 0n);
  await Bun.sleep(140);
  user32.mouse_event(right ? 16 : 4, 0, 0, 0, 0n);
  await Bun.sleep(500);
}
function moveMouse(x, y) {
  if (!windows) return;
  const width = user32.GetSystemMetrics(0);
  const height = user32.GetSystemMetrics(1);
  user32.mouse_event(0x8001, Math.round((x * 65535) / Math.max(1, width - 1)), Math.round((y * 65535) / Math.max(1, height - 1)), 0, 0n);
}
function trayButtonsUia() {
  const script = `$ErrorActionPreference='SilentlyContinue'; Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes; $explorer=Get-Process explorer | Select-Object -First 1; if(-not $explorer){ exit }; $root=[System.Windows.Automation.AutomationElement]::RootElement; $pcond=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty,$explorer.Id); $wins=$root.FindAll([System.Windows.Automation.TreeScope]::Children,$pcond); $bcond=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Button); foreach($w in $wins){ try{ $wc=$w.Current.ClassName; $buttons=$w.FindAll([System.Windows.Automation.TreeScope]::Descendants,$bcond); foreach($b in $buttons){ try{ $r=$b.Current.BoundingRectangle; if($r.Width -gt 0 -and $r.Height -gt 0){ "{0}|{1}|{2}|{3}|{4}|{5}|{6}|{7}" -f $wc,$b.Current.Name,$b.Current.AutomationId,[int]$r.X,[int]$r.Y,[int]$r.Width,[int]$r.Height,$b.Current.IsOffscreen } }catch{} } }catch{} }`;
  return run("powershell", "-NoProfile", "-Command", script)
    .text.split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => {
      const [winClass, name, automationId, x, y, w, h, offscreen] = line.split("|");
      return { automationId, h: Number(h), name, offscreen, w: Number(w), winClass, x: Number(x), y: Number(y) };
    });
}
function describeTrayButton(button) {
  return `${button.name || "(none)"}[${button.automationId || ""}]@${button.x},${button.y},${button.w}x${button.h}`;
}
async function openOverflow() {
  for (let attempt = 0; attempt < 10; attempt++) {
    const buttons = trayButtonsUia();
    const overflow = buttons.filter((button) => /Overflow/iu.test(button.winClass) && button.w > 0 && button.h > 0);
    if (overflow.length > 0) return { buttons, overflow };
    const chevron = buttons.find((button) => /hidden icon|Notification Chevron|NotificationChevron/iu.test(button.name) && button.w > 0 && button.h > 0);
    if (!chevron) {
      await Bun.sleep(300);
      continue;
    }
    const cx = Math.round(chevron.x + chevron.w / 2);
    const cy = Math.round(chevron.y + chevron.h / 2);
    note(`opening the tray overflow with ${chevron.name} at ${cx},${cy}`);
    await clickReal(cx, cy);
    await Bun.sleep(900);
  }
  throw new Error("the tray overflow did not open");
}
async function closeOverflow() {
  const buttons = trayButtonsUia();
  if (!buttons.some((button) => /Overflow/iu.test(button.winClass) && button.w > 0)) return;
  user32.keybd_event(27, 0, 0, 0n);
  user32.keybd_event(27, 0, 2, 0n);
  await Bun.sleep(400);
  const after = trayButtonsUia();
  if (after.some((button) => /Overflow/iu.test(button.winClass) && button.w > 0)) {
    const chevron = after.find((button) => /hidden icon|Notification Chevron|NotificationChevron/iu.test(button.name) && button.w > 0);
    if (chevron) {
      await clickReal(chevron.x + chevron.w / 2, chevron.y + chevron.h / 2);
      await Bun.sleep(400);
    }
  }
}
function trayTofuButtons() {
  const buttons = trayButtonsUia();
  const tofu = buttons.filter((button) => button.w > 0 && button.h > 0 && /^tofu$/iu.test(button.name.trim()) && (/Overflow/iu.test(button.winClass) || (button.winClass === "Shell_TrayWnd" && button.x >= 780 && button.y >= 720)));
  const unnamed = buttons.filter((button) => /Overflow/iu.test(button.winClass) && button.w > 0 && button.h > 0 && !button.name.trim());
  return { tofu, unnamed };
}

let origin = "";
let cookie = "";
async function connect() {
  const known = existsSync(session)
    ? readFileSync(session, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .flatMap((line) => {
          try {
            return [JSON.parse(line)];
          } catch {
            return [];
          }
        })
    : [];
  for (const { cookie: value, host } of known.filter((line) => line.cookie).toReversed()) {
    const answer = await fetch(`http://${host}/api/updates`, { headers: { cookie: value }, signal: AbortSignal.timeout(3000) }).catch(() => null);
    if (answer?.ok) {
      origin = `http://${host}`;
      cookie = value;
      return await answer.json();
    }
  }
  return null;
}
async function call(method, path, body) {
  const response = await fetch(`${origin}/api${path}`, {
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    method,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${redact(text).slice(0, 300)}`);
  if (!text) return null;
  return response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text.length;
}
function launch(direct = false) {
  rmSync(session, { force: true });
  const path = launcher();
  const hook = resolve("hook.js").replaceAll("\\", "/");
  const command = direct ? [join(dirname(path), mac ? "bun" : "bun.exe"), "--preload", hook, join("..", "Resources", "main.js")] : [path];
  note(`start ${command.join(" ")}`);
  Bun.spawn(command, {
    cwd: dirname(path),
    env: { ...process.env, BUN_OPTIONS: `--preload ${hook}`, TOFU_PROBE_SESSION: session },
    stderr: Bun.file("app.err"),
    stdin: "ignore",
    stdout: Bun.file("app.out"),
  }).unref();
}
async function launchAndConnect(label, seconds = 45, allowResign = false) {
  launch();
  try {
    return await until(label, connect, allowResign ? 20 : seconds);
  } catch (error) {
    note(`hook: ${existsSync(session) ? readFileSync(session, "utf8") : "never loaded"}`);
    note(`no session through the launcher (${error.message}); processes:\n${processes()}\n${mac ? run("sh", "-c", "ps -axo pid=,ppid=,command= | grep -iE 'bun|launcher|tofu' | grep -v grep | cut -c1-250").text : ps("all")}`);
    if (allowResign && mac && !processes()) {
      const re = run("codesign", "--force", "--deep", "-s", "-", "/Applications/Tofu.app");
      resigned = true;
      note(`the app did not start after changing version.json; signed it again with codesign --force --deep -s - /Applications/Tofu.app: exit ${re.exitCode} ${re.text.slice(-200)}`);
      launch();
      return await until(`${label} after signing it again`, connect, seconds);
    }
    await quit();
    launch(true);
    return await until(`${label} without the launcher`, connect, 60);
  }
}
const library = async () =>
  JSON.stringify((await call("GET", "/state")).torrents.map(({ error, id, name, progress, status, storageIssue }) => ({ error, id, name, progress, status, storageIssue })).toSorted((a, b) => a.name.localeCompare(b.name)));
const data = join(homedir(), "Downloads", "Tofu");
const filesSnapshot = () =>
  readdirSync(data, { recursive: true })
    .map(String)
    .toSorted()
    .filter((name) => statSync(join(data, name)).isFile() && !name.includes(".zigtorrent"))
    .map((name) => {
      const path = join(data, name);
      const stat = statSync(path);
      return { hash: new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex"), modified: stat.mtimeMs, name };
    });
const describeFiles = (list) => list.map((file) => `${file.name} ${file.hash.slice(0, 16)} ${new Date(file.modified).toISOString()}`).join("; ");
function findPackageDir() {
  const root = resolve(process.env.NEW_DIR ?? "new");
  const own = mac ? "stable-macos-arm64-update.json" : "stable-win-x64-update.json";
  if (existsSync(join(root, own))) return root;
  const matches = [...new Bun.Glob(`**/${own}`).scanSync({ cwd: root, dot: true })].map((path) => dirname(join(root, path)));
  return matches[0] ?? root;
}

let server;
const requests = [];
try {
  const newDir = findPackageDir();
  const prefix = mac ? "stable-macos-arm64" : "stable-win-x64";
  const expectedManifest = JSON.parse(readFileSync(join(newDir, `${prefix}-update.json`), "utf8"));
  const expectedChecksum = JSON.parse(readFileSync(join(newDir, `${prefix}-checksum.json`), "utf8"));
  note(`0.7.0 package folder ${newDir}: ${readdirSync(newDir).toSorted().join(", ")}`);
  note(`0.7.0 package manifest: ${JSON.stringify(expectedManifest)}`);
  note(`0.7.0 package checksum: ${JSON.stringify(expectedChecksum)}`);
  if (expectedManifest.version !== "0.7.0" || expectedManifest.identifier !== "app.tofu.torrents" || expectedManifest.channel !== "stable") throw new Error(`unexpected packages manifest: ${JSON.stringify(expectedManifest)}`);

  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const method = request.method;
      const range = request.headers.get("range") ?? "";
      const headers = new Headers({ "accept-ranges": "bytes" });
      let status = 404;
      let bytes = 0;
      let body = null;
      let filename = "";
      if (!["GET", "HEAD"].includes(method)) {
        status = 405;
        const text = "Method Not Allowed";
        headers.set("content-length", String(text.length));
        if (method !== "HEAD") body = text;
      } else {
        let relativePath = "";
        try {
          relativePath = decodeURIComponent(url.pathname).replace(/^\/+/u, "");
        } catch {
          relativePath = "";
        }
        const file = resolve(newDir, relativePath);
        const rel = relative(newDir, file);
        filename = basename(relativePath);
        const inside = Boolean(relativePath) && Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
        if (inside && existsSync(file) && statSync(file).isFile()) {
          const size = statSync(file).size;
          headers.set("content-type", file.endsWith(".json") ? "application/json" : "application/octet-stream");
          if (range) {
            const match = /^bytes=(\d*)-(\d*)$/iu.exec(range.trim());
            if (!match || (match[1] === "" && match[2] === "")) {
              status = 416;
              headers.set("content-range", `bytes */${size}`);
              headers.set("content-length", "0");
            } else {
              let start = match[1] === "" ? size - Number(match[2]) : Number(match[1]);
              const end = match[1] === "" || match[2] === "" ? size - 1 : Math.min(size - 1, Number(match[2]));
              if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || end < start) {
                status = 416;
                headers.set("content-range", `bytes */${size}`);
                headers.set("content-length", "0");
              } else {
                start = Math.max(0, start);
                status = 206;
                bytes = end - start + 1;
                headers.set("content-range", `bytes ${start}-${end}/${size}`);
                headers.set("content-length", String(bytes));
                if (method !== "HEAD") body = Bun.file(file).slice(start, end + 1);
              }
            }
          } else {
            status = 200;
            bytes = size;
            headers.set("content-length", String(size));
            if (method !== "HEAD") body = Bun.file(file);
          }
        } else {
          const text = "Not Found";
          status = 404;
          headers.set("content-length", String(text.length));
          if (method !== "HEAD") body = text;
        }
      }
      const line = `${method} ${url.pathname}${url.search}${range ? ` range=${range}` : ""} -> ${status} (${bytes} bytes)`;
      requests.push({ bytes, filename, method, name: filename, pathname: url.pathname, range, search: url.search, status });
      appendFileSync(serverLog, `${line}\n`);
      note(`local server ${line}`);
      return new Response(body, { headers, status });
    },
  });
  const port = server.port;
  if (!Number.isInteger(port) || port <= 0) throw new Error(`local server has no port: ${port}`);
  const baseUrl = `http://127.0.0.1:${port}`;
  note(`local server on ${baseUrl} serving ${newDir}`);

  if (!mac) {
    await until("installer", () => versionFile() && existsSync(launcher()), 90);
    await Bun.sleep(10_000);
    shot("0-installer");
    run("powershell", "-NoProfile", "-Command", "Get-Process | Where-Object { $_.MainWindowTitle -eq 'Tofu Setup' } | ForEach-Object { [void]$_.CloseMainWindow() }");
    await Bun.sleep(3000);
    if (!processes()) {
      const path = launcher();
      Bun.spawn([path], { cwd: dirname(path), stderr: "ignore", stdin: "ignore", stdout: "ignore" }).unref();
    }
  }
  await until("first start", processes, 90);
  await Bun.sleep(20_000);
  note(`first plain start, processes:\n${processes()}`);
  if (!mac) note(`every process:\n${ps("all")}`);
  note(`installed: ${versionFile()}`);
  shot("1-first-start");
  if (mac) {
    const lines = processes().split("\n").map((line) => line.trim().split(/\s+/u));
    const parents = new Set(lines.filter(([, , command]) => command.endsWith("/bun")).map(([, parent]) => parent));
    for (const [pid, , command] of lines) {
      if (command.endsWith("/launcher") && !parents.has(pid)) {
        note(`the installer window is still open, it is closed: ${pid}`);
        run("kill", "-9", pid);
      }
    }
    await Bun.sleep(2000);
    note(`after the installer, processes:\n${processes()}`);
  }
  await quit();

  const installedBefore = readVersion();
  if (!installedBefore) throw new Error(`no installed version.json at ${versionPath()}`);
  if (installedBefore.version !== "0.6.5") throw new Error(`expected 0.6.5 before the update, found ${JSON.stringify(installedBefore)}`);
  const publishedBaseUrl = installedBefore.baseUrl;
  const patched = patchBaseUrl(versionPath(), baseUrl);
  note(`changed ONLY baseUrl in ${versionPath()}: ${patched.before} -> ${patched.after}; version.json now ${readFileSync(versionPath(), "utf8")}`);

  const before = await launchAndConnect("session of 0.6.5", 45, mac);
  const telemetry = await call("PUT", "/telemetry", { enabled: false });
  note(`telemetry right after the first start: ${JSON.stringify(telemetry)}`);
  check("the installed app is the published 0.6.5 with automatic updates", before.currentVersion === "0.6.5" && before.automatic === true, JSON.stringify(before));

  mkdirSync(join(data, "Season"), { recursive: true });
  writeFileSync(join(data, "Film.mkv"), randomBytes(48 * 1024 * 1024));
  for (const name of ["1.mkv", "2.mkv"]) writeFileSync(join(data, "Season", name), randomBytes(5 * 1024 * 1024));
  for (const path of ["Film.mkv", "Season"]) await call("POST", "/torrent-creation", { comment: "", path: join(data, path), pieceSize: "auto", private: false, startSeeding: true, trackers: [] });
  await until("library seeds", async () => (await call("GET", "/state")).torrents.filter(({ status }) => status === "seeding").length === 2, 60);
  await Bun.sleep(12_000);
  const books = await library();
  const filesBefore = filesSnapshot();
  note(`library of 0.6.5: ${books}`);
  shot("2-before-the-update");

  if (!mac) {
    await openOverflow();
    await Bun.sleep(800);
    shotRegion("tray-hidden-icons-before-update", 640, 540, 384, 228, 1);
    note(`0.6.5 tray area buttons: ${trayButtonsUia().filter((button) => button.w > 0 && button.h > 0 && /Overflow|Shell_TrayWnd/iu.test(button.winClass)).map(describeTrayButton).join(" ; ")}`);
    await closeOverflow();
  }

  const found = await call("POST", "/updates/check");
  check("0.6.5 finds 0.7.0", found.status === "available" && found.latestVersion === "0.7.0", JSON.stringify(found));
  const preparing = Date.now();
  await call("POST", "/updates/prepare");
  const prepared = await until(
    "download",
    async () => {
      const now = await call("GET", "/updates");
      return now.status !== "downloading" && now;
    },
    600,
  );
  check("the update downloads", prepared.status === "ready", `${JSON.stringify(prepared)} in ${Date.now() - preparing} ms`);
  shot("3-ready");

  const oldDetails = processDetails();
  const oldPids = new Set(oldDetails.map((entry) => entry.pid));
  const oldBunPid = oldDetails.find((entry) => /^bun(\.exe)?$/iu.test(entry.name))?.pid;
  note(`processes before install: ${oldDetails.map((entry) => `${entry.pid}:${entry.name}@${entry.startedAt}`).join(", ")}`);
  const installing = Date.now();
  const installStarted = installing - 2000;
  await call("POST", "/updates/install");
  await until(
    "replaced by 0.7.0",
    () => {
      const version = readVersion();
      const current = processDetails();
      const newBun = current.find((entry) => /^bun(\.exe)?$/iu.test(entry.name) && !oldPids.has(entry.pid) && entry.startedAt >= installStarted);
      return version?.version === "0.7.0" && newBun;
    },
    300,
  );
  note(`0.7.0 installed and started by the update after ${Date.now() - installing} ms: ${versionFile()}`);
  await Bun.sleep(25_000);

  const updatedVersion = readVersion();
  const runningDetails = processDetails();
  const newBuns = runningDetails.filter((entry) => /^bun(\.exe)?$/iu.test(entry.name) && !oldPids.has(entry.pid) && entry.startedAt >= installStarted);
  const oldBunGone = !oldBunPid || !runningDetails.some((entry) => entry.pid === oldBunPid);
  note(`processes after the update: ${runningDetails.map((entry) => `${entry.pid}:${entry.name}@${entry.startedAt}`).join(", ")}`);
  check(
    "the running app is 0.7.0, started by the update itself",
    updatedVersion?.version === "0.7.0" && newBuns.length > 0 && oldBunGone,
    `version.json ${JSON.stringify(updatedVersion)}; new bun [${newBuns.map((entry) => `${entry.pid}@${entry.startedAt}`).join(", ")}]; old main bun ${oldBunPid} gone ${oldBunGone}; processes [${runningDetails.map((entry) => `${entry.pid}:${entry.name}`).join(", ")}]`,
  );
  const liveVersion = readVersion();
  check(
    "version.json is that of 0.7.0",
    Boolean(liveVersion) && liveVersion.version === expectedManifest.version && liveVersion.hash === expectedManifest.hash && liveVersion.identifier === expectedManifest.identifier && liveVersion.channel === expectedManifest.channel && liveVersion.baseUrl === publishedBaseUrl,
    `live ${JSON.stringify(liveVersion)}; expected version ${expectedManifest.version}, hash ${expectedManifest.hash}, baseUrl restored to ${publishedBaseUrl}; patched URL was ${baseUrl}`,
  );
  note(`all version.json files: ${versionFile()}`);

  const servedNames = new Set(requests.filter((entry) => entry.status === 200 || entry.status === 206).map((entry) => entry.name));
  const archiveName = expectedManifest.artifact?.file ?? "";
  const patches = [...new Bun.Glob(`${prefix}-*.patch`).scanSync({ cwd: newDir })];
  const askedManifest = servedNames.has(`${prefix}-update.json`);
  const askedChecksum = servedNames.has(`${prefix}-checksum.json`);
  const askedArchive = Boolean(archiveName) && servedNames.has(archiveName);
  const askedPatch = patches.some((name) => servedNames.has(name));
  note(`local server request log:\n${readFileSync(serverLog, "utf8").trim() || "(none)"}`);
  check(
    "the log of the local server shows which files were asked for",
    askedManifest && (askedArchive || askedPatch),
    `manifest ${prefix}-update.json ${askedManifest}; checksum ${prefix}-checksum.json ${askedChecksum}; archive ${archiveName} ${askedArchive}; patch ${patches.join(",") || "none"} ${askedPatch}; asked [${[...servedNames].join(", ")}]`,
  );

  const itself = await connect();
  note(`session of the restarted app: ${itself ? JSON.stringify(itself) : "not known, it started without the hook"}`);
  if (itself) {
    await until("library right after the update", async () => (await library()) === books, 60).catch(() => undefined);
    check("library right after the update", (await library()) === books, await library());
  }

  if (windows) {
    const updatedWindow = await until("window of 0.7.0", findTofuWindow, 60).catch((error) => {
      note(`no visible Tofu window after the update: ${error.message}`);
      return undefined;
    });
    const menu = updatedWindow ? user32.GetMenu(updatedWindow) : null;
    const rect = new Int32Array(4);
    if (updatedWindow) user32.GetWindowRect(updatedWindow, rect);
    check("the window has no menu bar (GetMenu is 0)", Boolean(updatedWindow) && menu === 0n, `window ${updatedWindow ? describeWindow(updatedWindow) : "none"}, GetMenu ${menu === null ? "not queried" : String(menu)}, rect ${updatedWindow ? [...rect].join() : "none"}`);
    if (updatedWindow) await Bun.sleep(1500);
    const icoPath = join(dirname(launcher()), "..", "Resources", "app", "bun", "tray-icon.ico");
    check("Resources\\app\\bun\\tray-icon.ico exists and is not empty", existsSync(icoPath) && statSync(icoPath).size > 0, `${icoPath} ${existsSync(icoPath) ? statSync(icoPath).size : "missing"} bytes`);
    await openOverflow();
    await Bun.sleep(800);
    shotRegion("tray-hidden-icons-after-update", 640, 540, 384, 228, 1);
    note(`0.7.0 tray area buttons: ${trayButtonsUia().filter((button) => button.w > 0 && button.h > 0 && /Overflow|Shell_TrayWnd/iu.test(button.winClass)).map(describeTrayButton).join(" ; ")}`);
    const beforeHover = trayTofuButtons();
    if (beforeHover.tofu[0]) {
      const target = beforeHover.tofu[0];
      moveMouse(Math.round(target.x + target.w / 2), Math.round(target.y + target.h / 2));
      await Bun.sleep(1000);
    } else note("no Tofu tray icon found to hover");
    const afterHover = trayTofuButtons();
    note(`tray Tofu icons before hover: [${beforeHover.tofu.map(describeTrayButton).join(" ; ")}]; after hover: [${afterHover.tofu.map(describeTrayButton).join(" ; ")}]; unnamed overflow buttons ${beforeHover.unnamed.length}/${afterHover.unnamed.length}`);
    check(
      "exactly one Tofu tray icon near the clock and it stays after hover",
      beforeHover.tofu.length === 1 && afterHover.tofu.length === 1 && beforeHover.unnamed.length === 0 && afterHover.unnamed.length === 0,
      `before hover ${beforeHover.tofu.length}, after hover ${afterHover.tofu.length}, unnamed overflow ${beforeHover.unnamed.length}/${afterHover.unnamed.length}`,
    );
    await closeOverflow();
    shot("4-after-the-update");
  }
  if (mac) {
    const signed = run("codesign", "--verify", "--deep", "--strict", "--verbose=2", "/Applications/Tofu.app");
    check("signature of the updated app", signed.exitCode === 0, signed.text.slice(-300));
    shot("4-after-the-update");
  }

  await quit();
  launch();
  let now;
  try {
    now = await until("session of 0.7.0", connect, 45);
  } catch (error) {
    note(`hook: ${existsSync(session) ? readFileSync(session, "utf8") : "never loaded"}`);
    note(`no session through the launcher (${error.message}); processes:\n${processes()}`);
    await quit();
    launch(true);
    now = await until("session of 0.7.0 without the launcher", connect, 60);
  }
  const telemetryAgain = await call("PUT", "/telemetry", { enabled: false });
  note(`telemetry after the second start: ${JSON.stringify(telemetryAgain)}`);
  check("after a quit and a second start: still 0.7.0", now.currentVersion === "0.7.0", JSON.stringify(now));
  await until("library", async () => (await library()) === books, 60).catch(() => undefined);
  const afterLibrary = await library();
  check("the library is the same and seeds", afterLibrary === books, afterLibrary);
  const afterFiles = filesSnapshot();
  check("no file of it changed (hash and date)", JSON.stringify(afterFiles) === JSON.stringify(filesBefore), describeFiles(afterFiles));
  check("after a quit and a second start: still 0.7.0, same library", now.currentVersion === "0.7.0" && afterLibrary === books, `version ${now.currentVersion}; library ${afterLibrary}`);
  shot("5-second-start");
} catch (error) {
  check("the whole run", false, error?.stack ?? error?.message ?? String(error));
  note(`installed: ${versionFile()}`);
  note(`processes:\n${processes()}`);
  if (!mac) note(`every process:\n${ps("all")}`);
  shot("failure");
  note(`local server request log:\n${existsSync(serverLog) ? readFileSync(serverLog, "utf8").trim() || "(none)" : "(missing)"}`);
  for (const file of ["app.err", "app.out"]) if (existsSync(file)) console.log(`PROBE ${file}: ${redact(readFileSync(file, "utf8")).slice(-3000)}`);
  if (mac) console.log(redact(run("sh", "-c", "tail -60 ~/Library/Application\\ Support/Tofu/logs/* 2>/dev/null").text.slice(-4000)));
}
if (mac) run("sh", "-c", "kill -TERM $(lsof -t /Applications/Tofu.app/Contents/MacOS/bun /Applications/Tofu.app/Contents/MacOS/launcher 2>/dev/null)");
if (server) {
  try {
    await server.stop(true);
  } catch {
    server.stop();
  }
}
note(`resigned the macOS app with codesign after changing version.json: ${resigned}`);
console.log(failures.length ? `PROBE FAILED ${failures.join(", ")}` : "PROBE everything passed");
process.exit(failures.length ? 1 : 0);
