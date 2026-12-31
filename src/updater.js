// Installs a downloaded release over the running app and starts it again.
//
// The app can't replace its own files while it runs, so a small PowerShell
// helper does it: unpack -> tell the app it's ready -> wait for the app to close
// -> copy -> start the new version. The app only quits after the helper has said
// it's ready, so a failed update leaves you with the app still open and a reason.

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PWSH = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const PREFIX = 'ram-update';

const HELPER = `$ErrorActionPreference = 'Stop'
$dir = $PSScriptRoot
$c = Get-Content -LiteralPath (Join-Path $dir 'job.json') -Raw -Encoding UTF8 | ConvertFrom-Json
function Say($name, $text) {
  $t = Join-Path $dir "$name.tmp"
  [IO.File]::WriteAllText($t, $text)
  Move-Item -LiteralPath $t -Destination (Join-Path $dir $name) -Force
}
try {
  $new = Join-Path $dir 'new'
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::ExtractToDirectory($c.zip, $new)
  foreach ($need in @((Split-Path $c.exe -Leaf), 'resources\\app.asar')) {
    if (-not (Test-Path -LiteralPath (Join-Path $new $need))) { throw "the download is missing $need" }
  }
} catch { Say 'failed' $_.Exception.Message; exit 1 }
Say 'ready' 'ok'

# Only go on if the app says so; if it gave up on us, leave everything alone.
for ($i = 0; $i -lt 120 -and -not (Test-Path -LiteralPath (Join-Path $dir 'go')); $i++) { Start-Sleep -Milliseconds 250 }
if (-not (Test-Path -LiteralPath (Join-Path $dir 'go'))) { exit 1 }

# Wait for the app to close by itself; after 25s stop what is left of it.
$name = [IO.Path]::GetFileNameWithoutExtension($c.exe)
$running = { @(Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $c.exe }) }
$until = (Get-Date).AddSeconds(25)
while ((& $running).Count -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 250 }
& $running | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 700

$ErrorActionPreference = 'Continue'
& "$env:SystemRoot\\System32\\robocopy.exe" $new $c.dest /E /R:15 /W:1 /NFL /NDL /NJH /NP *> (Join-Path $dir 'copy.log')
$code = $LASTEXITCODE
$result = @{ version = $c.version; ok = ($code -lt 8); code = $code } | ConvertTo-Json -Compress
[IO.File]::WriteAllText($c.result, $result)
Start-Process -FilePath $c.exe -WorkingDirectory $c.dest
Remove-Item -LiteralPath $new, $c.zip -Recurse -Force -ErrorAction SilentlyContinue
`;

/** Fresh working folder; leftovers of earlier updates are removed. */
function makeWorkDir(root = os.tmpdir()) {
  try {
    for (const n of fs.readdirSync(root)) {
      if (n === PREFIX || n.startsWith(PREFIX + '-')) {
        try { fs.rmSync(path.join(root, n), { recursive: true, force: true }); } catch { /* still in use */ }
      }
    }
  } catch { /* ignore */ }
  return fs.mkdtempSync(path.join(root, PREFIX + '-'));
}

/** Streams url to file. Checks the size, and gives up if the download stalls. */
async function download(url, file, size, onProgress = () => {}) {
  const ctl = new AbortController();
  let stall;
  const alive = () => { clearTimeout(stall); stall = setTimeout(() => ctl.abort(), 60000); };
  alive();
  const out = fs.createWriteStream(file);
  const outClosed = new Promise((resolve, reject) => { out.on('close', resolve); out.on('error', reject); });
  outClosed.catch(() => {}); // reported by the awaits below
  let got = 0;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'RobloxAccountManagerV2' }, signal: ctl.signal });
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    const total = size || Number(res.headers.get('content-length')) || 0;
    let shown = -1;
    for await (const chunk of res.body) {
      alive();
      got += chunk.length;
      if (!out.write(chunk)) await Promise.race([new Promise(r => out.once('drain', r)), outClosed]);
      const pct = total ? Math.floor((got / total) * 100) : 0;
      if (pct !== shown) { shown = pct; onProgress(pct); }
    }
    out.end();
    await outClosed;
    if (total && got !== total) throw new Error('the download was cut off');
  } catch (e) {
    out.destroy();
    throw new Error(ctl.signal.aborted ? 'the download stopped responding' : e.message);
  } finally { clearTimeout(stall); }
}

/**
 * Starts the helper and resolves once it has unpacked the update and is waiting
 * for the app to close (quit right after). Rejects (nothing changed) if it can't get that far.
 */
async function startInstall({ dir, zip, dest, exe, version, result, timeoutMs = 180000 }) {
  // Find out now, not after the app has closed, if this folder can't be written.
  const probe = path.join(dest, `.write-test-${process.pid}`);
  try { fs.writeFileSync(probe, ''); fs.unlinkSync(probe); }
  catch { throw new Error(`Windows doesn't let the app change its own folder (${dest}). Move the app folder somewhere like Downloads or Documents and try again.`); }

  const helper = path.join(dir, 'install.ps1');
  fs.writeFileSync(helper, '\ufeff' + HELPER, 'utf8'); // BOM: PowerShell 5 needs it for UTF-8
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ zip, dest, exe, version, result }), 'utf8');

  // Two steps on purpose. PowerShell quits without running anything when Node
  // starts it "detached", and a normal child is killed together with the app. So
  // a normal child starts the helper through Windows, which then stands alone.
  const start = "Start-Process -FilePath $env:RAM_PS -WindowStyle Hidden -ArgumentList ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"' + $env:RAM_HELPER + '\"')";
  await new Promise((resolve, reject) => {
    execFile(PWSH, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', start],
      { windowsHide: true, timeout: 30000, env: { ...process.env, RAM_PS: PWSH, RAM_HELPER: helper } },
      (err, _o, stderr) => (err ? reject(new Error(`the installer could not start: ${(stderr || err.message).trim().slice(0, 200)}`)) : resolve()));
  });

  for (const until = Date.now() + timeoutMs; Date.now() < until;) {
    if (fs.existsSync(path.join(dir, 'ready'))) { fs.writeFileSync(path.join(dir, 'go'), ''); return; }
    if (fs.existsSync(path.join(dir, 'failed'))) throw new Error(fs.readFileSync(path.join(dir, 'failed'), 'utf8').trim());
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('the installer did not respond (an antivirus may be blocking it)');
}

/** What the last install ended with ({ version, ok, code }), once; null if none. */
function takeResult(file) {
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.unlinkSync(file);
    return r;
  } catch { return null; }
}

// Copies of this app running from another folder. The other "Roblox Account
// Manager" (ic3w0lf's) has the same exe name but no app.asar, so it never matches.
const FIND_OTHERS = `$ErrorActionPreference = 'SilentlyContinue'
$others = Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($env:RAM_EXE)) | Where-Object {
  $_.Path -and $_.Path -ne $env:RAM_EXE -and (Test-Path -LiteralPath (Join-Path (Split-Path $_.Path) 'resources\\app.asar')) }
`;

function runPs(script, exe) {
  return new Promise((resolve, reject) => {
    execFile(PWSH, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 30000, env: { ...process.env, RAM_EXE: exe } },
      (err, out, stderr) => (err ? reject(new Error((stderr || err.message).trim().slice(0, 200))) : resolve(out.trim())));
  });
}

/** Version of the copy that is running from another folder, or '' if there is none. */
function otherCopyVersion(exe) {
  return runPs(`${FIND_OTHERS}@($others | ForEach-Object { [Diagnostics.FileVersionInfo]::GetVersionInfo($_.Path).ProductVersion })[0]
exit 0`, exe);
}

/** Closes the copies running from another folder. True once they are gone. */
async function closeOtherCopies(exe) {
  const left = await runPs(`${FIND_OTHERS}$others | Stop-Process -Force
$others | Wait-Process -Timeout 10
@($others | Where-Object { -not $_.HasExited }).Count
exit 0`, exe);
  return left === '0';
}

module.exports = { makeWorkDir, download, startInstall, takeResult, otherCopyVersion, closeOtherCopies };
