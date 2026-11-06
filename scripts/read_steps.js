const fs = require('fs');
const readline = require('readline');

async function processLineByLine() {
  const fileStream = fs.createReadStream('C:/Users/abhay/.gemini/antigravity/brain/c71fb0e7-7a3e-481b-af70-e68dfcd231d2/.system_generated/logs/transcript_full.jsonl');
  const rl = readline.createInterface({
    input: fileStream,
    crlfDelay: Infinity
  });

  for await (const line of rl) {
    if (line.includes('"step_index":1668') || line.includes('"step_index":1688')) {
      const obj = JSON.parse(line);
      console.log('step:', obj.step_index, 'tool_calls:', JSON.stringify(obj.tool_calls));
    }
  }
}

processLineByLine();

