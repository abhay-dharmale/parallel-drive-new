const cp = require('child_process');

async function testCreate() {
  const raw = cp.execSync('adb -s emulator-5554 shell "sqlite3 /data/data/com.abhaydharmale.paralleldrive/databases/RKStorage \\"SELECT value FROM catalystLocalStorage WHERE key LIKE \'%auth-token%\';\\""', { encoding: 'utf8' });
  const token = JSON.parse(raw.trim()).access_token;
  console.log('Got token:', token.substring(0, 20) + '...');
  
  const res = await fetch('https://parallel-drive-new.vercel.app/api/sessions/create', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + token
    },
    body: JSON.stringify({ displayName: 'Abhay' })
  });

  console.log('Status:', res.status);
  const text = await res.text();
  console.log('Body:', text);
}

testCreate().catch(console.error);
