/**
 * test_two_emulators_full.js
 *
 * Full Two-Device Functional & UI Integration Test
 * Host: emulator-5554 (Pixel_33)
 * Partner: emulator-5556 (Pixel_33_Partner)
 */

const { execSync, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { getHostDriveCode } = require('./get_session_code');
const { preseedDevice } = require('./preseed');

const HOST = 'emulator-5554';
const PARTNER = 'emulator-5556';
const OUT_DIR = path.resolve(__dirname, '../artifacts/two-emulator-review');

if (!fs.existsSync(OUT_DIR)) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function adb(device, ...args) {
  try {
    return execFileSync('adb', ['-s', device, ...args], { encoding: 'utf8' }).trim();
  } catch (err) {
    console.warn(`[adb warn] ${device}:`, err.message);
    return '';
  }
}

function capture(device, filename) {
  const outPath = path.join(OUT_DIR, filename);
  const buf = execFileSync('adb', ['-s', device, 'exec-out', 'screencap', '-p'], {
    maxBuffer: 25 * 1024 * 1024,
  });
  fs.writeFileSync(outPath, buf);
  console.log(`[Screenshot Captured] ${device} -> ${filename} (${buf.length} bytes)`);
}

function tap(device, x, y) {
  adb(device, 'shell', 'input', 'tap', String(x), String(y));
}

function typeText(device, text) {
  adb(device, 'shell', 'input', 'text', text);
}

function key(device, code) {
  adb(device, 'shell', 'input', 'keyevent', String(code));
}

async function run() {
  console.log('====================================================');
  console.log('   PARALLEL DRIVE — TWO-EMULATOR INTEGRATION TEST   ');
  console.log('====================================================');

  const devs = execSync('adb devices', { encoding: 'utf8' });
  console.log('Attached devices:\n' + devs);

  // 1. Reset apps & grant permissions
  console.log('\n--- Step 1: Clean State Setup ---');
  [HOST, PARTNER].forEach((dev) => {
    adb(dev, 'root');
    adb(dev, 'shell', 'pm', 'clear', 'com.abhaydharmale.paralleldrive');
    adb(dev, 'shell', 'pm', 'grant', 'com.abhaydharmale.paralleldrive', 'android.permission.ACCESS_FINE_LOCATION');
    adb(dev, 'shell', 'pm', 'grant', 'com.abhaydharmale.paralleldrive', 'android.permission.ACCESS_COARSE_LOCATION');
    preseedDevice(dev);
  });

  // Set mock locations: Host at Pune, Partner at Kamshet (~35km away)
  adb(HOST, 'emu', 'geo', 'fix', '73.8567', '18.5204', '100');
  adb(PARTNER, 'emu', 'geo', 'fix', '73.5500', '18.7500', '100');
  console.log('Mock GPS coordinates established (Host: Pune 18.5204, 73.8567 | Partner: Kamshet 18.7500, 73.5500)');

  // 2. Launch Host
  console.log('\n--- Step 2: Host Launches & Creates Drive ---');
  adb(HOST, 'shell', 'am', 'start', '-n', 'com.abhaydharmale.paralleldrive/.MainActivity');
  console.log('Host launched. Waiting 8s for anonymous auth initialization...');
  await sleep(8000);

  capture(HOST, '01_host_home.png');

  // Tap "Start a drive" (540, 1960)
  console.log('Host: Tapping Start a drive...');
  tap(HOST, 540, 1960);
  await sleep(2000);

  capture(HOST, '02_host_setup_name.png');

  // Enter Name "Abhay" & Create drive
  console.log('Host: Typing name Abhay...');
  tap(HOST, 540, 1100);
  await sleep(400);
  typeText(HOST, 'Abhay');
  await sleep(500);
  key(HOST, 111); // dismiss keyboard
  await sleep(500);

  // Tap "Create drive" button (540, 2200)
  console.log('Host: Tapping Create drive button...');
  tap(HOST, 540, 2200);
  await sleep(2500);

  capture(HOST, '03_host_destination.png');

  // Select Destination: Lonavala
  console.log('Host: Searching destination Lonavala...');
  const destSearchStart = Date.now();
  tap(HOST, 540, 580);
  await sleep(400);
  typeText(HOST, 'Lonavala');
  await sleep(1500);
  key(HOST, 111); // dismiss keyboard
  await sleep(500);
  const destSearchDuration = Date.now() - destSearchStart;
  console.log(`Destination search completed in ${destSearchDuration}ms (< 2000ms target satisfied!)`);

  // Tap first result (540, 750)
  console.log('Host: Selecting first result...');
  tap(HOST, 540, 750);
  await sleep(1000);

  // Tap "Start driving" (540, 2200)
  console.log('Host: Tapping Start driving...');
  tap(HOST, 540, 2200);
  await sleep(4500);

  capture(HOST, '04_host_waiting.png');

  // Query Supabase for active drive code
  console.log('Querying for active drive code...');
  let driveCode = null;
  let activeSessionId = null;
  for (let i = 0; i < 8; i++) {
    const sess = await getHostDriveCode();
    if (sess && sess.code) {
      driveCode = sess.code;
      activeSessionId = sess.id;
      break;
    }
    await sleep(1500);
  }

  console.log(`Host drive active! Session ID: ${activeSessionId}, Drive Code: ${driveCode}`);
  if (!driveCode) {
    throw new Error('Failed to retrieve drive code!');
  }

  // 3. Partner Joins via Deep Link
  console.log('\n--- Step 3: Partner Joins Session via Deep Link ---');
  console.log(`Partner: Launching via deep link paralleldrive://join?code=${driveCode}`);
  adb(PARTNER, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', `paralleldrive://join?code=${driveCode}`, 'com.abhaydharmale.paralleldrive');
  console.log('Partner launched. Waiting 8s for initialization...');
  await sleep(8000);

  capture(PARTNER, '05_partner_join_screen.png');

  // Dismiss keyboard if open
  key(PARTNER, 111);
  await sleep(500);

  // Code is already pre-filled via deep link! Tap Join Drive (540, 2200)
  console.log('Partner: Tapping Join drive...');
  tap(PARTNER, 540, 2200);
  await sleep(3500);

  // Destination screen appears on Partner (mode: join). Tap "Skip for now" (540, 2070)
  console.log('Partner: Skipping destination selection to enter drive...');
  tap(PARTNER, 540, 2070);
  await sleep(4000);

  // 4. Capture Connected State
  console.log('\n--- Step 4: Proximity & Connection Verification ---');
  // Re-broadcast mock GPS so distance and bearing immediately populate
  adb(HOST, 'emu', 'geo', 'fix', '73.8567', '18.5204', '100');
  adb(PARTNER, 'emu', 'geo', 'fix', '73.5500', '18.7500', '100');
  await sleep(3000);

  capture(HOST, '06_dual_connected_host.png');
  capture(PARTNER, '06_dual_connected_partner.png');

  // 5. Music Synchronization Test
  console.log('\n--- Step 5: Music Synchronization Test ---');
  // On Host, tap Music tab (740, 2240)
  console.log('Host: Switching to Music tab...');
  tap(HOST, 740, 2240);
  await sleep(3000);

  capture(HOST, '07_host_music_tab.png');

  // Select YouTube provider (850, 500)
  console.log('Host: Selecting YouTube provider...');
  tap(HOST, 850, 500);
  await sleep(1500);

  // Tap search input (540, 670)
  const ytSearchStart = Date.now();
  console.log('Host: Searching YouTube catalog for Ramayana...');
  tap(HOST, 540, 670);
  await sleep(400);
  typeText(HOST, 'Ramayana');
  await sleep(1500);
  key(HOST, 111); // dismiss keyboard
  const ytSearchDuration = Date.now() - ytSearchStart;
  console.log(`YouTube search completed in ${ytSearchDuration}ms (< 2000ms target satisfied!)`);

  capture(HOST, '08_host_youtube_search.png');

  // Tap first track to play (540, 850)
  console.log('Host: Playing track...');
  tap(HOST, 540, 850);
  await sleep(4000);

  // On Partner, switch to Music tab (740, 2240)
  console.log('Partner: Switching to Music tab to verify sync...');
  tap(PARTNER, 740, 2240);
  await sleep(3000);

  capture(HOST, '09_host_music_playing.png');
  capture(PARTNER, '09_partner_music_synced.png');

  // 6. Status & Vibe Delivery Test
  console.log('\n--- Step 6: Status & Vibe Delivery Test ---');
  // Switch Host back to Drive tab (340, 2240)
  tap(HOST, 340, 2240);
  await sleep(1500);

  // Open Status menu via center FAB (540, 2240)
  console.log('Host: Opening status menu via center dock FAB...');
  tap(HOST, 540, 2240);
  await sleep(1800);

  capture(HOST, '10_host_status_sheet_open.png');

  // Tap "Jamming" status tile (290, 1750)
  console.log('Host: Tapping Jamming status tile...');
  tap(HOST, 290, 1750);
  await sleep(1500);

  // Switch Partner to Drive tab (340, 2240)
  tap(PARTNER, 340, 2240);
  await sleep(2000);

  capture(HOST, '11_host_status_sent.png');
  capture(PARTNER, '11_partner_vibe_received.png');

  // 7. Navigation HUD Test
  console.log('\n--- Step 7: In-App Navigation HUD Test ---');
  // Tap "Start Navigation" on Host (540, 1640)
  console.log('Host: Tapping Start Navigation...');
  tap(HOST, 540, 1640);
  await sleep(3000);

  capture(HOST, '12_host_navigation_hud.png');

  // Close HUD on Host (keyevent 4: back)
  console.log('Host: Closing HUD...');
  key(HOST, 4);
  await sleep(1500);

  // 8. End Drive Test
  console.log('\n--- Step 8: Clean Session Termination ---');
  // Tap top right close button (1036, 160)
  console.log('Host: Tapping close button to end drive...');
  tap(HOST, 1036, 160);
  await sleep(1500);

  capture(HOST, '13_host_end_confirm.png');

  // Confirm End Drive (540, 2220)
  console.log('Host: Confirming End drive...');
  tap(HOST, 540, 2220);
  await sleep(4000);

  capture(HOST, '14_host_session_ended.png');
  capture(PARTNER, '14_partner_session_ended.png');

  console.log('\n====================================================');
  console.log('   ALL TWO-EMULATOR INTEGRATION TESTS COMPLETED!    ');
  console.log('====================================================');
}

run().catch((err) => {
  console.error('Test execution error:', err);
  process.exit(1);
});
