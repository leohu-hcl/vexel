import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const chromeCandidates = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];
const chrome = chromeCandidates.find((p) => existsSync(p));
if (!chrome) {
  console.error('No Chrome/Edge found');
  process.exit(1);
}

const dir = resolve('d:/_work/github/file-storage/taste/style-exploration');
const htmlUrl = pathToFileURL(resolve(dir, 'index.html')).href;

const shots = [
  { query: 'shot=1', file: 'style-1-linear-dark.png', size: '1440,900' },
  { query: 'shot=2', file: 'style-2-figma-canvas.png', size: '1440,900' },
  { query: 'shot=3', file: 'style-3-raycast-glass.png', size: '1440,900' },
  { query: 'shot=4', file: 'style-4-swiss-industrial.png', size: '1440,900' },
  { query: 'shot=grid', file: 'style-comparison-4up.png', size: '1920,1200' },
];

for (const s of shots) {
  const out = resolve(dir, s.file);
  const url = `${htmlUrl}?${s.query}`;
  const res = spawnSync(
    chrome,
    [
      '--headless=new',
      '--disable-gpu-sandbox',
      '--hide-scrollbars',
      '--force-device-scale-factor=2',
      `--window-size=${s.size}`,
      '--virtual-time-budget=2000',
      `--screenshot=${out}`,
      url,
    ],
    { encoding: 'utf8' }
  );
  if (res.status !== 0 || !existsSync(out)) {
    console.error(`Failed ${s.file}:`, res.stderr || res.stdout);
    process.exit(1);
  }
  console.log(`Rendered: ${s.file}`);
}
