const fs = require('fs');
const path = require('path');

const files = [
  'dist/cli/vibe.js',
  'dist/cli/vibe-cli.js',
  'dist/cli/vibe-tui.js',
];

for (const file of files) {
  const filePath = path.join(process.cwd(), file);
  if (fs.existsSync(filePath)) {
    let content = fs.readFileSync(filePath, 'utf-8');
    if (!content.startsWith('#!/usr/bin/env node')) {
      content = '#!/usr/bin/env node\n' + content;
      fs.writeFileSync(filePath, content, 'utf-8');
      console.log(`Added shebang to ${file}`);
    }
    fs.chmodSync(filePath, 0o755);
  }
}
