const fs = require('fs');
const path = require('path');

const manifestPath = path.join(__dirname, '../assets/icons/manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

const lightDir = path.join(__dirname, '../assets/icons/light');
const darkDir = path.join(__dirname, '../assets/icons/dark');

const iconNames = manifest.icons.map(i => i.name);

let tsContent = `// Auto-generated from frontend/assets/icons/manifest.json
// Contains standalone SVG source for all ${iconNames.length} icons in light and dark variants.

export type IconName =
${iconNames.map(n => `  | '${n}'`).join('\n')};

export interface IconDefinition {
  label: string;
  light: string;
  dark: string;
}

export const ICON_REGISTRY: Record<IconName, IconDefinition> = {
`;

for (const icon of manifest.icons) {
  const lightSvg = fs.readFileSync(path.join(lightDir, `${icon.name}.svg`), 'utf8').trim();
  const darkSvg = fs.readFileSync(path.join(darkDir, `${icon.name}.svg`), 'utf8').trim();

  tsContent += `  '${icon.name}': {\n`;
  tsContent += `    label: ${JSON.stringify(icon.label)},\n`;
  tsContent += `    light: ${JSON.stringify(lightSvg)},\n`;
  tsContent += `    dark: ${JSON.stringify(darkSvg)},\n`;
  tsContent += `  },\n`;
}

tsContent += `};\n`;

const outPath = path.join(__dirname, '../src/components/iconRegistry.ts');
fs.writeFileSync(outPath, tsContent, 'utf8');
console.log(`Generated ${iconNames.length} icons in ${outPath}`);
