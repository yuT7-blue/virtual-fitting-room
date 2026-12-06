import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, extname } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
export const demoAvailable = process.env.NODE_ENV !== 'production';
export const publicAssets = new Map<string, string>();

type CatalogEntry = {
  id: string; styleId: string; name: string; color: string; file: string;
  version: string; enabled: boolean; scope: 'local' | 'release'; source: string; sourceUrl: string;
};

const entries: CatalogEntry[] = JSON.parse(readFileSync(join(root, 'catalog/garments.json'), 'utf8'));
export const garments = entries.filter(item => item.enabled && (demoAvailable || item.scope === 'release'))
  .map(({file, enabled, scope, ...item}) => {
    const image = `/assets/${item.id}-${item.version}${extname(file)}`;
    publicAssets.set(image, join(root, file));
    return { ...item, image };
  });

if (demoAvailable) {
  publicAssets.set('/assets/demo-result.png', join(root, '试衣素材/三色试穿对照.png'));
  publicAssets.set('/assets/demo-person.jpg', join(root, '试衣素材/正面试衣人像.jpg'));
}
