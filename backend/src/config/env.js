import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const configDir = path.dirname(fileURLToPath(import.meta.url));
export const backendRoot = path.resolve(configDir, '../..');
export const projectRoot = path.resolve(backendRoot, '..');
export const collectorRoot = path.resolve(projectRoot, 'collector');

dotenv.config({ path: path.join(backendRoot, '.env') });
dotenv.config({ path: path.join(collectorRoot, '.env') });
