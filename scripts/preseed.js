const { execFileSync } = require('child_process');

function preseedDevice(device) {
  try {
    const owner = execFileSync('adb', ['-s', device, 'shell', 'stat', '-c', '%u:%g', '/data/data/com.abhaydharmale.paralleldrive'], { encoding: 'utf8' }).trim();
    execFileSync('adb', ['-s', device, 'shell', 'mkdir', '-p', '/data/data/com.abhaydharmale.paralleldrive/databases']);
    
    const sql = "CREATE TABLE IF NOT EXISTS catalystLocalStorage (key TEXT PRIMARY KEY, value TEXT); INSERT OR REPLACE INTO catalystLocalStorage (key, value) VALUES ('@parallel_drive_privacy_acknowledged_1', 'true');";
    execFileSync('adb', ['-s', device, 'shell', 'sqlite3', '/data/data/com.abhaydharmale.paralleldrive/databases/RKStorage'], {
      input: sql,
      encoding: 'utf8'
    });
    
    execFileSync('adb', ['-s', device, 'shell', 'chown', '-R', owner, '/data/data/com.abhaydharmale.paralleldrive/databases']);
    execFileSync('adb', ['-s', device, 'shell', 'chmod', '777', '/data/data/com.abhaydharmale.paralleldrive/databases']);
    execFileSync('adb', ['-s', device, 'shell', 'chmod', '777', '/data/data/com.abhaydharmale.paralleldrive/databases/RKStorage']);
    
    const check = execFileSync('adb', ['-s', device, 'shell', 'sqlite3', '/data/data/com.abhaydharmale.paralleldrive/databases/RKStorage'], { input: 'SELECT * FROM catalystLocalStorage;', encoding: 'utf8' });
    console.log(`[preseed] ${device} successfully configured:\n${check.trim()}`);
  } catch (err) {
    console.error(`[preseed error] ${device}:`, err.message);
  }
}

['emulator-5554', 'emulator-5556'].forEach(preseedDevice);
module.exports = { preseedDevice };
