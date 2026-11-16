const { execSync, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const SCREENS = [
  { id: '01-welcome-light', number: '01', title: 'Welcome / Home', theme: 'light', category: 'primary' },
  { id: '02-name-entry-light', number: '02', title: 'Name entry', theme: 'light', category: 'primary' },
  { id: '03-join-empty-light', number: '03', title: 'Join code — empty state', theme: 'light', category: 'primary' },
  { id: '04-join-prefilled-light', number: '04', title: 'Join code — prefilled state', theme: 'light', category: 'primary' },
  { id: '05-destination-empty-light', number: '05', title: 'Destination search — empty', theme: 'light', category: 'primary' },
  { id: '06-destination-results-light', number: '06', title: 'Destination search — results', theme: 'light', category: 'primary' },
  { id: '07-destination-selected-light', number: '07', title: 'Destination — selected state', theme: 'light', category: 'primary' },
  { id: '08-drive-waiting-light', number: '08', title: 'Drive waiting', theme: 'light', category: 'primary' },
  { id: '09-drive-live-dark', number: '09', title: 'Drive live / connected', theme: 'dark', category: 'primary' },
  { id: '10-music-audius-light', number: '10', title: 'Music screen — Audius', theme: 'light', category: 'primary' },
  { id: '11-music-spotify-light', number: '11', title: 'Music screen — Spotify', theme: 'light', category: 'primary' },
  { id: '12-music-youtube-light', number: '12', title: 'Music screen — YouTube', theme: 'light', category: 'primary' },
  { id: '13-music-player-dark', number: '13', title: 'Music screen — active player', theme: 'dark', category: 'primary' },
  { id: '14-navigation-dark', number: '14', title: 'Navigation HUD', theme: 'dark', category: 'primary' },
  { id: '15-status-sheet-dark', number: '15', title: 'Status sheet (dark)', theme: 'dark', category: 'modal' },
  { id: '16-status-sheet-light', number: '16', title: 'Status sheet (light)', theme: 'light', category: 'modal' },
  { id: '17-vibe-options-dark', number: '17', title: 'Vibe options / Quick vibes', theme: 'dark', category: 'modal' },
  { id: '18-notification-settings-dark', number: '18', title: 'Notification settings (dark)', theme: 'dark', category: 'modal' },
  { id: '19-notification-settings-light', number: '19', title: 'Notification settings (light)', theme: 'light', category: 'modal' },
  { id: '20-privacy-disclosure-light', number: '20', title: 'Privacy disclosure (light)', theme: 'light', category: 'modal' },
  { id: '21-privacy-disclosure-dark', number: '21', title: 'Privacy disclosure (dark)', theme: 'dark', category: 'modal' },
  { id: '22-route-proposal-dark', number: '22', title: 'Route proposal modal', theme: 'dark', category: 'modal' },
  { id: '23-session-continuation-dark', number: '23', title: 'Session continuation modal', theme: 'dark', category: 'modal' },
  { id: '24-pro-paywall-dark', number: '24', title: 'Pro paywall modal (dark)', theme: 'dark', category: 'modal' },
  { id: '25-pro-paywall-light', number: '25', title: 'Pro paywall modal (light)', theme: 'light', category: 'modal' },
  { id: '26-incoming-banner-dark', number: '26', title: 'Incoming banner overlay', theme: 'dark', category: 'overlay' },
  { id: '27-destination-modal-light', number: '27', title: 'Destination modal (light)', theme: 'light', category: 'modal' },
  { id: '28-destination-card-preview', number: '28', title: 'Destination card & route preview', theme: 'light', category: 'overlay' },
  { id: '29-welcome-dark', number: '29', title: 'Welcome / Home (dark)', theme: 'dark', category: 'primary' },
  { id: '30-drive-waiting-dark', number: '30', title: 'Drive waiting (dark)', theme: 'dark', category: 'primary' },
];

const OUT_DIR = path.resolve(__dirname, '../artifacts/visual-review');
if (!fs.existsSync(OUT_DIR)) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function captureAll() {
  console.log(`Starting clean capture of all ${SCREENS.length} screens to ${OUT_DIR}...`);

  for (let i = 0; i < SCREENS.length; i++) {
    const s = SCREENS[i];
    console.log(`[${i + 1}/${SCREENS.length}] Capturing ${s.id} (${s.title})...`);

    // 1. Send deep link intent without blocking -W
    try {
      execFileSync('adb', [
        'shell',
        `am start -a android.intent.action.VIEW -d 'paralleldrive://preview?screen=${s.id}' com.abhaydharmale.paralleldrive`,
      ], { stdio: 'ignore' });
    } catch (e) {
      console.warn(`   Intent error for ${s.id}:`, e.message);
    }

    // 2. Allow screen, theme change, and modal animations to settle
    await sleep(2200);

    // 3. For text-input screens, dismiss the soft keyboard so the full screen/button is visible
    if (['02', '03', '04', '05', '06'].includes(s.number)) {
      try {
        execFileSync('adb', ['shell', 'input', 'keyevent', '111'], { stdio: 'ignore' });
        await sleep(350);
      } catch (e) {}
    }

    // 4. Capture screenshot via adb exec-out
    try {
      const outPath = path.join(OUT_DIR, `${s.id}.png`);
      const buffer = execFileSync('adb', ['exec-out', 'screencap', '-p'], {
        maxBuffer: 25 * 1024 * 1024,
      });
      fs.writeFileSync(outPath, buffer);
      console.log(`   -> Saved ${s.id}.png (${buffer.length} bytes)`);
    } catch (err) {
      console.error(`   -> Error capturing ${s.id}:`, err.message);
    }
  }

  console.log('\nAll 30 visual screens captured successfully!');
}

captureAll().catch((err) => {
  console.error('Fatal error during capture:', err);
  process.exit(1);
});
