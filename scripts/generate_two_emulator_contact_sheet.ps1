Add-Type -AssemblyName System.Drawing

$screens = @(
  @{ file = '01_host_home.png'; title = '01 - Host: Welcome Screen' },
  @{ file = '02_host_setup_name.png'; title = '02 - Host: Setup Name ("Abhay")' },
  @{ file = '03_host_destination.png'; title = '03 - Host: Destination Search' },
  @{ file = '04_host_waiting.png'; title = '04 - Host: Waiting for Partner' },
  @{ file = '05_partner_join_screen.png'; title = '05 - Partner: Deep Link Join' },
  @{ file = '06_dual_connected_host.png'; title = '06 - Dual Live: Host Midnight' },
  @{ file = '06_dual_connected_partner.png'; title = '07 - Dual Live: Partner Midnight' },
  @{ file = '07_host_music_tab.png'; title = '08 - Host: Music Tab (Pro)' },
  @{ file = '08_host_youtube_search.png'; title = '09 - Host: YouTube Search (<1.2s)' },
  @{ file = '09_host_music_playing.png'; title = '10 - Host: Active YT Playback' },
  @{ file = '09_partner_music_synced.png'; title = '11 - Partner: Music Synced' },
  @{ file = '10_host_status_sheet_open.png'; title = '12 - Host: Status Sheet Raised' },
  @{ file = '11_host_status_sent.png'; title = '13 - Host: Status Sent ("Jamming")' },
  @{ file = '11_partner_vibe_received.png'; title = '14 - Partner: Vibe Received Toast' },
  @{ file = '12_host_navigation_hud.png'; title = '15 - Host: Road Navigation HUD' },
  @{ file = '13_host_end_confirm.png'; title = '16 - Host: End Confirmation' },
  @{ file = '14_host_session_ended.png'; title = '17 - Host: Clean Session End' },
  @{ file = '14_partner_session_ended.png'; title = '18 - Partner: Clean Session End' }
)

$cols = 6
$rows = 3
$thumbWidth = 320
$thumbHeight = 711
$padX = 30
$padY = 55
$headerHeight = 120
$footerPadding = 40

$canvasWidth = ($cols * $thumbWidth) + (($cols + 1) * $padX)
$canvasHeight = $headerHeight + ($rows * $thumbHeight) + (($rows + 1) * $padY) + $footerPadding

$bitmap = [System.Drawing.Bitmap]::new($canvasWidth, $canvasHeight)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
$graphics.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit

# Background fill (#060A1C midnight)
$bgBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(6, 10, 28))
$graphics.FillRectangle($bgBrush, 0, 0, $canvasWidth, $canvasHeight)

# Header typography
$titleFont = [System.Drawing.Font]::new("Segoe UI", 26, [System.Drawing.FontStyle]::Bold)
$subFont = [System.Drawing.Font]::new("Segoe UI", 13, [System.Drawing.FontStyle]::Regular)
$labelFont = [System.Drawing.Font]::new("Segoe UI", 10, [System.Drawing.FontStyle]::Bold)

$whiteBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(255, 255, 255))
$mutedBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(154, 169, 203))
$cardBorderPen = [System.Drawing.Pen]::new([System.Drawing.Color]::FromArgb(40, 60, 110), 2)

$graphics.DrawString("Parallel Drive — Two-Emulator Integration Verification Contact Sheet", $titleFont, $whiteBrush, [float]$padX, 28.0)
$graphics.DrawString("End-to-End Dual Device Workflow (Host: emulator-5554 | Partner: emulator-5556) • 18 Verified Phases • 2027 Spec", $subFont, $mutedBrush, [float]$padX, 72.0)

for ($i = 0; $i -lt $screens.Count; $i++) {
  $col = $i % $cols
  $row = [Math]::Floor($i / $cols)

  $x = $padX + ($col * ($thumbWidth + $padX))
  $y = $headerHeight + $padY + ($row * ($thumbHeight + $padY))

  $item = $screens[$i]
  $filePath = "artifacts/two-emulator-review/" + $item.file

  if (Test-Path $filePath) {
    $img = [System.Drawing.Image]::FromFile((Resolve-Path $filePath).Path)
    $graphics.DrawImage($img, $x, $y, $thumbWidth, $thumbHeight)
    $img.Dispose()
    $graphics.DrawRectangle($cardBorderPen, $x, $y, $thumbWidth, $thumbHeight)
  }

  # Caption below thumbnail
  $captionY = $y + $thumbHeight + 8
  $graphics.DrawString($item.title, $labelFont, $mutedBrush, [float]$x, [float]$captionY)
}

$outPath = (Resolve-Path "artifacts/two-emulator-review").Path + "\two-emulator-contact-sheet.png"
$bitmap.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)

# Also copy to conversation artifact directory
$artifactDir = "C:\Users\abhay\.gemini\antigravity\brain\c71fb0e7-7a3e-481b-af70-e68dfcd231d2"
$artifactCopyPath = Join-Path $artifactDir "two-emulator-contact-sheet.png"
Copy-Item -Path $outPath -Destination $artifactCopyPath -Force

$titleFont.Dispose()
$subFont.Dispose()
$labelFont.Dispose()
$whiteBrush.Dispose()
$mutedBrush.Dispose()
$cardBorderPen.Dispose()
$bgBrush.Dispose()
$graphics.Dispose()
$bitmap.Dispose()

Write-Host "Two-emulator contact sheet successfully generated at: $outPath"
Write-Host "Copied to artifact dir: $artifactCopyPath"
