Add-Type -AssemblyName System.Drawing

$screens = @(
  @{ id = '01-welcome-light'; title = '01 - Welcome / Home (Light)' },
  @{ id = '02-name-entry-light'; title = '02 - Name Entry (Light)' },
  @{ id = '03-join-empty-light'; title = '03 - Join Empty (Light)' },
  @{ id = '04-join-prefilled-light'; title = '04 - Join Prefilled (Light)' },
  @{ id = '05-destination-empty-light'; title = '05 - Destination Search (Light)' },
  @{ id = '06-destination-results-light'; title = '06 - Destination Results (Light)' },
  @{ id = '07-destination-selected-light'; title = '07 - Destination Selected (Light)' },
  @{ id = '08-drive-waiting-light'; title = '08 - Drive Waiting (Light)' },
  @{ id = '09-drive-live-dark'; title = '09 - Drive Live (Dark)' },
  @{ id = '10-music-audius-light'; title = '10 - Music Audius (Light)' },
  @{ id = '11-music-spotify-light'; title = '11 - Music Spotify (Light)' },
  @{ id = '12-music-youtube-light'; title = '12 - Music YouTube (Light)' },
  @{ id = '13-music-player-dark'; title = '13 - Music Active Player (Dark)' },
  @{ id = '14-navigation-dark'; title = '14 - Navigation HUD (Dark)' },
  @{ id = '15-status-sheet-dark'; title = '15 - Status Sheet (Dark)' },
  @{ id = '16-status-sheet-light'; title = '16 - Status Sheet (Light)' },
  @{ id = '17-vibe-options-dark'; title = '17 - Quick Vibes Bar (Dark)' },
  @{ id = '18-notification-settings-dark'; title = '18 - Notification Settings (Dark)' },
  @{ id = '19-notification-settings-light'; title = '19 - Notification Settings (Light)' },
  @{ id = '20-privacy-disclosure-light'; title = '20 - Privacy Disclosure (Light)' },
  @{ id = '21-privacy-disclosure-dark'; title = '21 - Privacy Disclosure (Dark)' },
  @{ id = '22-route-proposal-dark'; title = '22 - Route Proposal (Dark)' },
  @{ id = '23-session-continuation-dark'; title = '23 - Session Continuation (Dark)' },
  @{ id = '24-pro-paywall-dark'; title = '24 - Pro Paywall (Dark)' },
  @{ id = '25-pro-paywall-light'; title = '25 - Pro Paywall (Light)' },
  @{ id = '26-incoming-banner-dark'; title = '26 - Incoming Banner (Dark)' },
  @{ id = '27-destination-modal-light'; title = '27 - Destination Modal (Light)' },
  @{ id = '28-destination-card-preview'; title = '28 - Destination Card (Light)' },
  @{ id = '29-welcome-dark'; title = '29 - Welcome (Dark)' },
  @{ id = '30-drive-waiting-dark'; title = '30 - Drive Waiting (Dark)' }
)

$cols = 6
$rows = 5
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
$graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality

# Background
$bgBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(15, 23, 42)) # Slate 900
$graphics.FillRectangle($bgBrush, 0, 0, $canvasWidth, $canvasHeight)

# Header Title
$titleFont = [System.Drawing.Font]::new("Segoe UI", [float]26, [System.Drawing.FontStyle]::Bold)
$subFont = [System.Drawing.Font]::new("Segoe UI", [float]13, [System.Drawing.FontStyle]::Regular)
$labelFont = [System.Drawing.Font]::new("Segoe UI", [float]10, [System.Drawing.FontStyle]::Bold)

$whiteBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::White)
$mutedBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(148, 163, 184)) # Slate 400
$cardBorderPen = [System.Drawing.Pen]::new([System.Drawing.Color]::FromArgb(51, 65, 85), [float]2)

$headerTitle = "Parallel Drive - 2027 Visual Review Contact Sheet"
$headerSub = "30 Target Screens and Modals with Integrated SVG Icon Pack (Pixel_33, Android 13, Release Build)"

$graphics.DrawString($headerTitle, $titleFont, $whiteBrush, [float]$padX, [float]30)
$graphics.DrawString($headerSub, $subFont, $mutedBrush, [float]$padX, [float]75)

for ($i = 0; $i -lt $screens.Count; $i++) {
  $item = $screens[$i]
  $col = $i % $cols
  $row = [Math]::Floor($i / $cols)

  $x = $padX + ($col * ($thumbWidth + $padX))
  $y = $headerHeight + ($row * ($thumbHeight + $padY))

  $filePath = Join-Path "artifacts/visual-review" "$($item.id).png"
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

$outPath = (Resolve-Path "artifacts/visual-review").Path + "\visual-review-contact-sheet.png"
$bitmap.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)

$titleFont.Dispose()
$subFont.Dispose()
$labelFont.Dispose()
$whiteBrush.Dispose()
$mutedBrush.Dispose()
$cardBorderPen.Dispose()
$bgBrush.Dispose()
$graphics.Dispose()
$bitmap.Dispose()

Write-Host "Contact sheet successfully generated at: $outPath"
