import { promises as fs } from 'fs';
import path from 'path';
import { config } from '../config.js';
import { logger } from '../logger.js';

const METADATA_FILE = 'metadata.json';
const MODEL_SUBDIR = 'model';

const ensureDirectory = async (dirPath) => {
  await fs.mkdir(dirPath, { recursive: true });
  return dirPath;
};

const itemDir = (itemId) => path.join(config.storage.modelDir, itemId.toString());
const metadataPath = (itemId) => path.join(itemDir(itemId), METADATA_FILE);
const modelPath = (itemId) => `file://${path.join(itemDir(itemId), MODEL_SUBDIR)}`;

export const modelRepository = {
  async ensureBaseDir() {
    await ensureDirectory(config.storage.modelDir);
  },

  async prepareItemDir(itemId) {
    return ensureDirectory(itemDir(itemId));
  },

  async writeMetadata(itemId, metadata) {
    await this.prepareItemDir(itemId);
    const filePath = metadataPath(itemId);
    await fs.writeFile(filePath, JSON.stringify(metadata, null, 2), 'utf-8');
  },

  async readMetadata(itemId) {
    const filePath = metadataPath(itemId);
    try {
      const raw = await fs.readFile(filePath, 'utf-8');
      return JSON.parse(raw);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        logger.warn('Не удалось прочитать metadata для item %s: %s', itemId, error.message);
      }
      return null;
    }
  },

  async hasModel(itemId) {
    try {
      await fs.access(metadataPath(itemId));
      return true;
    } catch (error) {
      return false;
    }
  },

  getModelUri(itemId) {
    return modelPath(itemId);
  }
};
