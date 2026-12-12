param(
    [string]$ScreenshotPath = "C:\Users\Administrador\.gemini\antigravity\brain\944574f3-0df4-452b-a32f-0b7b8d00777c\e2e_kitchen_sink_live.png",
    [string]$ExePath = "",
    [string]$FixturePath = "",
    [int]$McpPort = 9244,
    [string]$McpToken = "e2e-bareui-token",
    [int]$TimeoutSeconds = 30
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..")).Path
if ([string]::IsNullOrWhiteSpace($ExePath)) {
    $ExePath = Join-Path $RepoRoot "Build\release\bin\LadybirdBareUI.exe"
}
if ([string]::IsNullOrWhiteSpace($FixturePath)) {
    $FixturePath = Join-Path $PSScriptRoot "fixtures\kitchen_sink.html"
}

if (-not (Test-Path $ExePath)) {
    throw "LadybirdBareUI.exe not found at: $ExePath"
}
if (-not (Test-Path $FixturePath)) {
    throw "Kitchen sink fixture not found at: $FixturePath"
}

$ScreenshotDir = Split-Path -Parent $ScreenshotPath
if (-not [string]::IsNullOrWhiteSpace($ScreenshotDir) -and -not (Test-Path $ScreenshotDir)) {
    New-Item -ItemType Directory -Path $ScreenshotDir -Force | Out-Null
}

# Compile C# Win32 + HttpListener helper once per PowerShell session.
if (-not ("BareUIE2E.Win32AndHttpHelper" -as [type])) {
    Add-Type -ReferencedAssemblies @("System.Drawing", "System.Net") -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace BareUIE2E
{
    public sealed class CaptureResult
    {
        public int Width { get; set; }
        public int Height { get; set; }
        public int ContentUniqueColors { get; set; }
        public int TotalUniqueColors { get; set; }
        public string OutputPath { get; set; }
    }

    public sealed class FixtureHttpServer : IDisposable
    {
        private readonly HttpListener _listener;
        private readonly Thread _thread;
        private readonly byte[] _htmlBytes;
        private volatile bool _stopped;

        public int Port { get; private set; }
        public string BaseUrl { get; private set; }
        public string FixtureUrl { get; private set; }

        public FixtureHttpServer(string htmlFilePath)
        {
            _htmlBytes = File.ReadAllBytes(htmlFilePath);
            for (int attempt = 0; attempt < 5; attempt++)
            {
                var tcp = new TcpListener(IPAddress.Loopback, 0);
                tcp.Start();
                int port = ((IPEndPoint)tcp.LocalEndpoint).Port;
                tcp.Stop();

                var listener = new HttpListener();
                string prefix = string.Format("http://127.0.0.1:{0}/", port);
                listener.Prefixes.Add(prefix);
                try
                {
                    listener.Start();
                    _listener = listener;
                    Port = port;
                    BaseUrl = prefix;
                    FixtureUrl = prefix + "kitchen_sink.html";
                    break;
                }
                catch
                {
                    try { listener.Close(); } catch { }
                    if (attempt == 4) throw;
                }
            }

            _thread = new Thread(ServeLoop);
            _thread.IsBackground = true;
            _thread.Start();
        }

        private void ServeLoop()
        {
            while (!_stopped)
            {
                HttpListenerContext ctx = null;
                try
                {
                    ctx = _listener.GetContext();
                }
                catch
                {
                    if (_stopped) break;
                    continue;
                }

                try
                {
                    string path = ctx.Request.Url != null ? ctx.Request.Url.AbsolutePath : "/";
                    if (path == "/" || path == "/kitchen_sink.html")
                    {
                        ctx.Response.StatusCode = 200;
                        ctx.Response.ContentType = "text/html; charset=utf-8";
                        ctx.Response.AddHeader("Cache-Control", "no-store");
                        ctx.Response.ContentLength64 = _htmlBytes.Length;
                        ctx.Response.OutputStream.Write(_htmlBytes, 0, _htmlBytes.Length);
                    }
                    else if (path == "/favicon.ico")
                    {
                        ctx.Response.StatusCode = 204;
                    }
                    else
                    {
                        byte[] notFound = Encoding.UTF8.GetBytes("Not Found");
                        ctx.Response.StatusCode = 404;
                        ctx.Response.ContentType = "text/plain; charset=utf-8";
                        ctx.Response.ContentLength64 = notFound.Length;
                        ctx.Response.OutputStream.Write(notFound, 0, notFound.Length);
                    }
                }
                catch
                {
                    // Ignore transient client disconnects during shutdown.
                }
                finally
                {
                    try { if (ctx != null) ctx.Response.Close(); } catch { }
                }
            }
        }

        public void Dispose()
        {
            _stopped = true;
            try { if (_listener != null) _listener.Stop(); } catch { }
            try { if (_listener != null) _listener.Close(); } catch { }
            try { if (_thread != null && _thread.IsAlive) _thread.Join(1000); } catch { }
        }
    }

    public static class Win32AndHttpHelper
    {
        private const uint PW_RENDERFULLCONTENT = 0x00000002;

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowTextLengthW(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll")]
        private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        public static IntPtr FindMainWindow(int processId)
        {
            IntPtr best = IntPtr.Zero;
            int bestArea = 0;

            EnumWindows((hWnd, lParam) =>
            {
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if (pid != (uint)processId) return true;
                if (!IsWindowVisible(hWnd)) return true;

                RECT rect;
                if (!GetWindowRect(hWnd, out rect)) return true;
                int w = rect.Right - rect.Left;
                int h = rect.Bottom - rect.Top;
                if (w < 200 || h < 200) return true;

                int area = w * h;
                if (area > bestArea)
                {
                    bestArea = area;
                    best = hWnd;
                }
                return true;
            }, IntPtr.Zero);

            return best;
        }

        public static string GetWindowTitle(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero) return string.Empty;
            int len = GetWindowTextLengthW(hWnd);
            if (len <= 0) return string.Empty;
            var sb = new StringBuilder(len + 1);
            GetWindowTextW(hWnd, sb, sb.Capacity);
            return sb.ToString();
        }

        public static CaptureResult CaptureWindow(IntPtr hWnd, string outputPath)
        {
            if (hWnd == IntPtr.Zero)
                throw new InvalidOperationException("Window handle is zero");

            RECT rect;
            if (!GetWindowRect(hWnd, out rect))
                throw new InvalidOperationException("GetWindowRect failed");

            int width = rect.Right - rect.Left;
            int height = rect.Bottom - rect.Top;
            if (width <= 0 || height <= 0)
                throw new InvalidOperationException(string.Format("Invalid window size: {0}x{1}", width, height));

            using (var bmp = new Bitmap(width, height, PixelFormat.Format32bppArgb))
            {
                using (var g = Graphics.FromImage(bmp))
                {
                    IntPtr hdc = g.GetHdc();
                    try
                    {
                        bool ok = PrintWindow(hWnd, hdc, PW_RENDERFULLCONTENT);
                        if (!ok)
                        {
                            ok = PrintWindow(hWnd, hdc, 0);
                        }
                        if (!ok)
                        {
                            throw new InvalidOperationException("PrintWindow failed");
                        }
                    }
                    finally
                    {
                        g.ReleaseHdc(hdc);
                    }
                }

                bmp.Save(outputPath, ImageFormat.Png);

                var totalColors = new HashSet<int>();
                var contentColors = new HashSet<int>();

                int xStart = Math.Min(width - 1, 20);
                int xEnd = Math.Max(xStart + 1, width - 20);
                int yStart = Math.Min(height - 1, 80);
                int yEnd = Math.Max(yStart + 1, height - 40);

                for (int y = 0; y < height; y += 2)
                {
                    for (int x = 0; x < width; x += 2)
                    {
                        int rgb = bmp.GetPixel(x, y).ToArgb() & 0x00FFFFFF;
                        totalColors.Add(rgb);
                        if (x >= xStart && x < xEnd && y >= yStart && y < yEnd)
                        {
                            contentColors.Add(rgb);
                        }
                    }
                }

                return new CaptureResult
                {
                    Width = width,
                    Height = height,
                    ContentUniqueColors = contentColors.Count,
                    TotalUniqueColors = totalColors.Count,
                    OutputPath = outputPath
                };
            }
        }
    }
}
"@
}

function Assert-True {
    param(
        [bool]$Condition,
        [string]$Message
    )
    if (-not $Condition) {
        throw "ASSERTION FAILED: $Message"
    }
}

function Invoke-McpHttp {
    param(
        [string]$Endpoint,
        [string]$Token,
        [string]$SessionId,
        [hashtable]$Body
    )

    $jsonBody = $Body | ConvertTo-Json -Depth 12 -Compress
    $req = [System.Net.HttpWebRequest]::Create($Endpoint)
    $req.Method = "POST"
    $req.ContentType = "application/json; charset=utf-8"
    $req.Accept = "application/json, text/event-stream"
    $req.Timeout = 30000
    $req.Headers.Add("Authorization", "Bearer $Token")
    if (-not [string]::IsNullOrWhiteSpace($SessionId)) {
        $req.Headers.Add("Mcp-Session-Id", $SessionId)
    }

    $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($jsonBody)
    $req.ContentLength = $bodyBytes.Length
    $reqStream = $req.GetRequestStream()
    try {
        $reqStream.Write($bodyBytes, 0, $bodyBytes.Length)
    }
    finally {
        $reqStream.Dispose()
    }

    $resp = $null
    try {
        $resp = [System.Net.HttpWebResponse]$req.GetResponse()
        $statusCode = [int]$resp.StatusCode
        $respSessionId = $resp.Headers["Mcp-Session-Id"]
        $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
        $rawText = $reader.ReadToEnd()
        $reader.Dispose()

        $parsed = $null
        if (-not [string]::IsNullOrWhiteSpace($rawText)) {
            $parsed = $rawText | ConvertFrom-Json
        }
        return [pscustomobject]@{
            StatusCode = $statusCode
            SessionId  = $respSessionId
            Raw        = $rawText
            Json       = $parsed
        }
    }
    catch [System.Net.WebException] {
        if ($_.Exception.Response) {
            $errResp = [System.Net.HttpWebResponse]$_.Exception.Response
            $errReader = New-Object System.IO.StreamReader($errResp.GetResponseStream(), [System.Text.Encoding]::UTF8)
            $errBody = $errReader.ReadToEnd()
            $errReader.Dispose()
            throw "MCP HTTP error $([int]$errResp.StatusCode): $errBody"
        }
        throw
    }
    finally {
        if ($resp) { $resp.Dispose() }
    }
}

$script:NextRpcId = 1
function Invoke-McpTool {
    param(
        [string]$Endpoint,
        [string]$Token,
        [string]$SessionId,
        [string]$ToolName,
        [hashtable]$Arguments = @{}
    )

    $rpcId = $script:NextRpcId++
    $res = Invoke-McpHttp -Endpoint $Endpoint -Token $Token -SessionId $SessionId -Body @{
        jsonrpc = "2.0"
        id      = $rpcId
        method  = "tools/call"
        params  = @{
            name      = $ToolName
            arguments = $Arguments
        }
    }

    Assert-True ($res.StatusCode -eq 200) "tools/call '$ToolName' returned HTTP $($res.StatusCode)"
    Assert-True ($null -eq $res.Json.error) "tools/call '$ToolName' returned JSON-RPC error: $($res.Raw)"
    $toolResult = $res.Json.result
    Assert-True ($null -ne $toolResult) "tools/call '$ToolName' missing result"
    Assert-True (-not [bool]$toolResult.isError) "tools/call '$ToolName' returned isError=true: $($res.Raw)"

    $textBlock = $toolResult.content | Where-Object { $_.type -eq "text" } | Select-Object -First 1
    if ($textBlock -and -not [string]::IsNullOrWhiteSpace($textBlock.text)) {
        try {
            return ($textBlock.text | ConvertFrom-Json)
        }
        catch {
            return $textBlock.text
        }
    }
    return $toolResult
}

$server = $null
$proc = $null
$prevLadybirdSourceDir = $env:LADYBIRD_SOURCE_DIR
$mcpEndpoint = "http://127.0.0.1:$McpPort/mcp"

try {
    $server = New-Object BareUIE2E.FixtureHttpServer($FixturePath)
    $fixtureUrl = $server.FixtureUrl
    Write-Host "[1/11] Local HTTP fixture server listening at $fixtureUrl"

    $env:LADYBIRD_SOURCE_DIR = $RepoRoot
    $argList = @(
        "--temporary-profile",
        "--mcp=$McpPort",
        "--mcp-token=$McpToken",
        "--mcp-allow-private-network",
        "--mcp-allow-eval-js",
        $fixtureUrl
    )

    Write-Host "[2/11] Launching $ExePath $($argList -join ' ')"
    $proc = Start-Process -FilePath $ExePath -ArgumentList $argList -WorkingDirectory $RepoRoot -PassThru

    # Poll until MCP endpoint responds to initialize.
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $initResp = $null
    while ((Get-Date) -lt $deadline) {
        if ($proc.HasExited) {
            throw "LadybirdBareUI.exe exited prematurely with code $($proc.ExitCode)"
        }
        try {
            $initResp = Invoke-McpHttp -Endpoint $mcpEndpoint -Token $McpToken -SessionId "" -Body @{
                jsonrpc = "2.0"
                id      = ($script:NextRpcId++)
                method  = "initialize"
                params  = @{
                    protocolVersion = "2025-03-26"
                    capabilities    = @{}
                    clientInfo      = @{
                        name    = "bareui-e2e"
                        version = "1.0.0"
                    }
                }
            }
            if ($initResp.StatusCode -eq 200) { break }
        }
        catch {
            Start-Sleep -Milliseconds 300
        }
    }

    Assert-True ($null -ne $initResp -and $initResp.StatusCode -eq 200) "Timed out waiting for MCP server on $mcpEndpoint"
    $sessionId = $initResp.SessionId
    Assert-True (-not [string]::IsNullOrWhiteSpace($sessionId)) "MCP initialize did not return Mcp-Session-Id header"
    Assert-True ($initResp.Json.result.serverInfo.name -eq "ladybird-mcp") "Unexpected serverInfo.name: $($initResp.Json.result.serverInfo.name)"
    Write-Host "[3/11] MCP initialize succeeded (session=$sessionId, protocol=$($initResp.Json.result.protocolVersion))"

    # Send notifications/initialized (JSON-RPC notification -> 202 Accepted)
    $notifResp = Invoke-McpHttp -Endpoint $mcpEndpoint -Token $McpToken -SessionId $sessionId -Body @{
        jsonrpc = "2.0"
        method  = "notifications/initialized"
        params  = @{}
    }
    Assert-True ($notifResp.StatusCode -eq 202) "notifications/initialized expected 202, got $($notifResp.StatusCode)"

    # tools/list
    $toolsListResp = Invoke-McpHttp -Endpoint $mcpEndpoint -Token $McpToken -SessionId $sessionId -Body @{
        jsonrpc = "2.0"
        id      = ($script:NextRpcId++)
        method  = "tools/list"
        params  = @{}
    }
    Assert-True ($toolsListResp.StatusCode -eq 200) "tools/list failed"
    $toolCount = @($toolsListResp.Json.result.tools).Count
    Assert-True ($toolCount -ge 70) "Expected >= 70 MCP tools, got $toolCount"
    Write-Host "[4/11] tools/list returned $toolCount tools (>= 70)"

    # list_containers & create_container
    $containersBefore = Invoke-McpTool -Endpoint $mcpEndpoint -Token $McpToken -SessionId $sessionId -ToolName "list_containers"
    Assert-True (@($containersBefore.containers).Count -ge 1) "list_containers returned empty list"

    $createdContainer = Invoke-McpTool -Endpoint $mcpEndpoint -Token $McpToken -SessionId $sessionId -ToolName "create_container" -Arguments @{
        name  = "E2E Isolated"
        color = "#10b981"
        id    = "e2e-isolated"
    }
    Assert-True ([bool]$createdContainer.created) "create_container did not return created=true"
    Assert-True ($createdContainer.container.id -eq "e2e-isolated") "create_container returned unexpected id: $($createdContainer.container.id)"

    $containersAfter = Invoke-McpTool -Endpoint $mcpEndpoint -Token $McpToken -SessionId $sessionId -ToolName "list_containers"
    $hasNewContainer = @($containersAfter.containers | Where-Object { $_.id -eq "e2e-isolated" }).Count -eq 1
    Assert-True $hasNewContainer "Newly created container 'e2e-isolated' missing from list_containers"
    Write-Host "[5/11] list_containers & create_container verified (containers=$(@($containersAfter.containers).Count))"

    # open_tab (ephemeral isolated tab + custom container tab for switch_tab coverage)
    $isolatedTab = Invoke-McpTool -Endpoint $mcpEndpoint -Token $McpToken -SessionId $sessionId -ToolName "open_tab" -Arguments @{
        url           = $fixtureUrl
        activate      = $true
        wait_for_load = $true
    }
    $isolatedTabId = [int64]$isolatedTab.tab_id
    Assert-True ($isolatedTabId -gt 0) "open_tab returned invalid isolated tab_id"

    $customTab = Invoke-McpTool -Endpoint $mcpEndpoint -Token $McpToken -SessionId $sessionId -ToolName "open_tab" -Arguments @{
        url           = $fixtureUrl
        activate      = $false
        wait_for_load = $true
        container_id  = "e2e-isolated"
    }
    $customTabId = [int64]$customTab.tab_id
    Assert-True ($customTabId -gt 0 -and $customTabId -ne $isolatedTabId) "open_tab returned invalid custom container tab_id"
    Write-Host "[6/11] open_tab verified (isolated_tab=$isolatedTabId, custom_tab=$customTabId)"

    # list_tabs & switch_tab
    $tabsRes = Invoke-McpTool -Endpoint $mcpEndpoint -Token $McpToken -SessionId $sessionId -ToolName "list_tabs"
    $tabIds = @($tabsRes.tabs | ForEach-Object { [int64]$_.id })
    Assert-True ($tabIds -contains $isolatedTabId) "list_tabs missing isolatedTabId=$isolatedTabId"
    Assert-True ($tabIds -contains $customTabId) "list_tabs missing customTabId=$customTabId"

    $sw1 = Invoke-McpTool -Endpoint $mcpEndpoint -Token $McpToken -SessionId $sessionId -ToolName "switch_tab" -Arguments @{ tab_id = $customTabId }
    Assert-True ([bool]$sw1.switched) "switch_tab to $customTabId failed"
    $sw2 = Invoke-McpTool -Endpoint $mcpEndpoint -Token $McpToken -SessionId $sessionId -ToolName "switch_tab" -Arguments @{ tab_id = $isolatedTabId }
    Assert-True ([bool]$sw2.switched) "switch_tab back to $isolatedTabId failed"
    Write-Host "[7/11] list_tabs (count=$($tabIds.Count)) & switch_tab verified"

    # get_page_snapshot
    $snapshot = Invoke-McpTool -Endpoint $mcpEndpoint -Token $McpToken -SessionId $sessionId -ToolName "get_page_snapshot" -Arguments @{
        tab_id       = $isolatedTabId
        include_text = $true
    }
    $elements = @($snapshot.elements)
    Assert-True ($elements.Count -ge 8) "Expected >= 8 interactive elements in snapshot, got $($elements.Count)"
    $refsOk = ($elements | Where-Object { $_.ref -match '^@e\d+$' }).Count
    Assert-True ($refsOk -eq $elements.Count) "Not all snapshot elements had @eN refs"

    $textInputEl = $elements | Where-Object { $_.id -eq "text-input" } | Select-Object -First 1
    $testLinkEl = $elements | Where-Object { $_.id -eq "test-link" } | Select-Object -First 1
    $selectEl = $elements | Where-Object { $_.id -eq "category-select" } | Select-Object -First 1
    $colorEl = $elements | Where-Object { $_.id -eq "color-input" } | Select-Object -First 1
    $dateEl = $elements | Where-Object { $_.id -eq "date-input" } | Select-Object -First 1
    $fileEl = $elements | Where-Object { $_.id -eq "file-input" } | Select-Object -First 1
    $alertEl = $elements | Where-Object { $_.id -eq "alert-btn" } | Select-Object -First 1
    $confirmEl = $elements | Where-Object { $_.id -eq "confirm-btn" } | Select-Object -First 1
    $promptEl = $elements | Where-Object { $_.id -eq "prompt-btn" } | Select-Object -First 1

    Assert-True ($null -ne $textInputEl) "Snapshot missing #text-input"
    Assert-True ($null -ne $testLinkEl) "Snapshot missing #test-link"
    Assert-True ($null -ne $selectEl) "Snapshot missing #category-select"
    Assert-True ($null -ne $colorEl) "Snapshot missing #color-input"
    Assert-True ($null -ne $dateEl) "Snapshot missing #date-input"
    Assert-True ($null -ne $fileEl) "Snapshot missing #file-input"
    Assert-True ($null -ne $alertEl -and $null -ne $confirmEl -and $null -ne $promptEl) "Snapshot missing dialog trigger buttons"
    Write-Host "[8/11] get_page_snapshot verified ($($elements.Count) refs: text=$($textInputEl.ref), link=$($testLinkEl.ref), select=$($selectEl.ref), color=$($colorEl.ref), date=$($dateEl.ref), file=$($fileEl.ref))"

    # type_text & click
    $null = Invoke-McpTool -Endpoint $mcpEndpoint -Token $McpToken -SessionId $sessionId -ToolName "type_text" -Arguments @{
        tab_id = $isolatedTabId
        ref    = [string]$textInputEl.ref
        text   = "BareUI E2E Verified"
        clear  = $true
    }
    $null = Invoke-McpTool -Endpoint $mcpEndpoint -Token $McpToken -SessionId $sessionId -ToolName "click" -Arguments @{
        tab_id = $isolatedTabId
        ref    = [string]$testLinkEl.ref
    }

    # eval_js
    $evalRes = Invoke-McpTool -Endpoint $mcpEndpoint -Token $McpToken -SessionId $sessionId -ToolName "eval_js" -Arguments @{
        tab_id = $isolatedTabId
        script = "return { title: document.title, inputValue: document.getElementById('text-input').value, statusText: document.getElementById('status-output').textContent, searchCount: document.querySelectorAll('.search-token').length };"
    }
    $evalVal = $evalRes.value
    Assert-True ($evalVal.title -eq "BareUI Kitchen Sink Fixture") "eval_js unexpected title: $($evalVal.title)"
    Assert-True ($evalVal.inputValue -eq "BareUI E2E Verified") "eval_js unexpected inputValue: $($evalVal.inputValue)"
    Assert-True ($evalVal.statusText -eq "status: test-link-clicked") "eval_js unexpected statusText: $($evalVal.statusText)"
    Assert-True ([int]$evalVal.searchCount -eq 4) "eval_js unexpected searchCount: $($evalVal.searchCount)"
    Write-Host "[9/11] type_text, click & eval_js verified (input='$($evalVal.inputValue)', status='$($evalVal.statusText)', searchMatches=$($evalVal.searchCount))"

    # Win32 window title check + PrintWindow screenshot
    $hwnd = [IntPtr]::Zero
    $winTitle = ""
    $winDeadline = (Get-Date).AddSeconds(10)
    while ((Get-Date) -lt $winDeadline) {
        $hwnd = [BareUIE2E.Win32AndHttpHelper]::FindMainWindow($proc.Id)
        if ($hwnd -ne [IntPtr]::Zero) {
            $winTitle = [BareUIE2E.Win32AndHttpHelper]::GetWindowTitle($hwnd)
            if ($winTitle -like "*BareUI Kitchen Sink Fixture*Ladybird (BareUI)*") {
                break
            }
        }
        Start-Sleep -Milliseconds 250
    }
    Assert-True ($hwnd -ne [IntPtr]::Zero) "Failed to locate live Win32 window for PID $($proc.Id)"
    Assert-True ($winTitle -like "*BareUI Kitchen Sink Fixture*") "Window title did not update to fixture title (actual: '$winTitle')"

    # Allow one render tick after DOM interaction before capturing PrintWindow.
    Start-Sleep -Milliseconds 400
    $capture = [BareUIE2E.Win32AndHttpHelper]::CaptureWindow($hwnd, $ScreenshotPath)
    Assert-True (Test-Path $ScreenshotPath) "Screenshot file not created: $ScreenshotPath"
    $fileLen = (Get-Item $ScreenshotPath).Length
    Assert-True ($fileLen -gt 1024) "Screenshot PNG unexpectedly small ($fileLen bytes)"
    Assert-True ($capture.ContentUniqueColors -ge 10) "Rendered window appears blank/monochrome (CONTENT_UNIQUE_COLORS=$($capture.ContentUniqueColors))"
    Write-Host "[10/11] Win32 window verified ('$winTitle') & PrintWindow captured $($capture.Width)x$($capture.Height) ($fileLen bytes), CONTENT_UNIQUE_COLORS=$($capture.ContentUniqueColors)"

    # close_tab for both MCP-opened tabs
    $close1 = Invoke-McpTool -Endpoint $mcpEndpoint -Token $McpToken -SessionId $sessionId -ToolName "close_tab" -Arguments @{ tab_id = $customTabId }
    Assert-True ([bool]$close1.closed) "close_tab failed for customTabId=$customTabId"
    $close2 = Invoke-McpTool -Endpoint $mcpEndpoint -Token $McpToken -SessionId $sessionId -ToolName "close_tab" -Arguments @{ tab_id = $isolatedTabId }
    Assert-True ([bool]$close2.closed) "close_tab failed for isolatedTabId=$isolatedTabId"

    $tabsAfterClose = Invoke-McpTool -Endpoint $mcpEndpoint -Token $McpToken -SessionId $sessionId -ToolName "list_tabs"
    $remainingIds = @($tabsAfterClose.tabs | ForEach-Object { [int64]$_.id })
    Assert-True (-not ($remainingIds -contains $isolatedTabId)) "isolatedTabId still present after close_tab"
    Assert-True (-not ($remainingIds -contains $customTabId)) "customTabId still present after close_tab"
    Write-Host "[11/11] close_tab verified (remaining_mcp_tabs=$($remainingIds.Count))"

    Write-Host "E2E_PASS: All LadybirdBareUI MCP & Win32 render assertions passed."
    Write-Host "CONTENT_UNIQUE_COLORS=$($capture.ContentUniqueColors)"
    Write-Host "SCREENSHOT_PATH=$ScreenshotPath"
}
finally {
    if ($null -ne $proc) {
        $childPids = @()
        try {
            $childPids = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($proc.Id)" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ProcessId)
        }
        catch { }

        try {
            if (-not $proc.HasExited) {
                $null = $proc.CloseMainWindow()
                if (-not $proc.WaitForExit(2000)) {
                    $proc.Kill()
                    $null = $proc.WaitForExit(3000)
                }
            }
        }
        catch {
            try { if (-not $proc.HasExited) { $proc.Kill() } } catch { }
        }

        foreach ($cpid in $childPids) {
            try {
                $child = Get-Process -Id $cpid -ErrorAction SilentlyContinue
                if ($child -and -not $child.HasExited) {
                    $child.Kill()
                    $null = $child.WaitForExit(2000)
                }
            }
            catch { }
        }
    }

    if ($null -ne $server) {
        try { $server.Dispose() } catch { }
    }

    if ($null -eq $prevLadybirdSourceDir) {
        Remove-Item Env:LADYBIRD_SOURCE_DIR -ErrorAction SilentlyContinue
    } else {
        $env:LADYBIRD_SOURCE_DIR = $prevLadybirdSourceDir
    }
}
