const fs = require('fs');

function parse(file) {
  if (!fs.existsSync(file)) return;
  const content = fs.readFileSync(file, 'utf8');
  console.log(`=== ${file} ===`);
  const regex = /<node[^>]*text="([^"]*)"[^>]*content-desc="([^"]*)"[^>]*bounds="([^"]*)"/g;
  let match;
  while ((match = regex.exec(content)) !== null) {
    const text = match[1];
    const desc = match[2];
    const bounds = match[3];
    if (text || desc) {
      console.log(`  [${bounds}] text="${text}" desc="${desc}"`);
    }
  }
}

const file = process.argv[2] || 'scripts/ui_5554.xml';
parse(file);


