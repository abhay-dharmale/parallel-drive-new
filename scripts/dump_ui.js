const cp = require('child_process');

function dumpUI(device) {
  try {
    const xml = cp.execSync(`adb -s ${device} exec-out uiautomator dump /dev/tty`, { encoding: 'utf8', timeout: 5000 });
    const matches = [...xml.matchAll(/text="([^"]*)"[^>]*bounds="(\[[0-9,]+\]\[[0-9,]+\])"/g)];
    matches.filter(m => m[1]).forEach(m => console.log('TEXT:', m[1], 'BOUNDS:', m[2]));
    const descMatches = [...xml.matchAll(/content-desc="([^"]+)"[^>]*bounds="(\[[0-9,]+\]\[[0-9,]+\])"/g)];
    descMatches.forEach(m => console.log('DESC:', m[1], 'BOUNDS:', m[2]));
  } catch (err) {
    console.error('dumpUI error:', err.message);
  }
}

const target = process.argv[2] || 'emulator-5554';
dumpUI(target);
