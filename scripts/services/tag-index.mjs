/**
 * @fileoverview In-memory index of journal `IMAGE_DATA` entries; optional IndexedDB cache and debounced saves.
 */

import { MODULE_ID, FLAGS, DEFAULT_IMAGE_DATA, TAG_CATEGORY } from '../constants/index.mjs';
import { logger, getFlag } from '../utils/index.mjs';
import { getSourcePages, parseSourceId, SOURCE_TYPE } from '../utils/source.mjs';
import { derivePortraitUrl } from '../utils/filepicker.mjs';
import { indexCache } from '../utils/cache.mjs';
import { source } from './source.mjs';
import { tag } from './tag.mjs';

const CACHE_KEY = 'tag-index';
const CACHE_META_KEY = 'tag-index-meta';

/** Maps tags to image uuids and supports tag-group / URL queries. */
class TagIndexService {
  #tagToImages = new Map();
  #imageCache = new Map();
  #urlIndex = new Map();
  #initialized = false;
  #initPromise = null;
  #cacheDirty = false;
  #saveCacheTimer = null;

  /** Hydrate from IndexedDB when fingerprint matches, else scan all sources. */
  async initialize() {
    if (this.#initialized) return;
    if (this.#initPromise) return this.#initPromise;

    this.#initPromise = (async () => {
      const timer = logger.time('Tag index initialization');

      try {
        const sources = source.getDataSources();

        if (!sources || sources.length === 0) {
          logger.debug('No data sources for tag index');
          this.#initialized = true;
          return;
        }

        const loaded = await this.#tryLoadFromCache(sources);

        if (!loaded) {
          for (const sourceId of sources) {
            await this.#indexSource(sourceId);
          }
          await this.#saveToCache(sources);
        }

        this.#initialized = true;
        logger.info(`Indexed ${this.#imageCache.size} images with ${this.#tagToImages.size} unique tags`);
      } catch (error) {
        logger.error('Failed to initialize tag index:', error);
        throw error;
      } finally {
        this.#initPromise = null;
        timer.end();
      }
    })();

    return this.#initPromise;
  }

  /** Clear memory + IndexedDB cache and rebuild from sources. */
  async reindex() {
    if (this.#initPromise) {
      try {
        await this.#initPromise;
      } catch {
        // ignore prior init failure before full reindex
      }
    }
    if (this.#saveCacheTimer) {
      clearTimeout(this.#saveCacheTimer);
      this.#saveCacheTimer = null;
    }
    logger.info('Reindexing all sources...');
    this.#tagToImages.clear();
    this.#imageCache.clear();
    this.#urlIndex.clear();
    this.#initialized = false;
    this.#cacheDirty = false;
    await indexCache.delete(CACHE_KEY);
    await indexCache.delete(CACHE_META_KEY);
    await this.initialize();
  }

  /**
   * @param {string[]} sources
   * @returns {Promise<boolean>}
   */
  async #tryLoadFromCache(sources) {
    const opened = await indexCache.open();
    if (!opened) return false;

    try {
      const meta = await indexCache.get(CACHE_META_KEY);
      if (!meta) return false;

      const currentFingerprint = this.#buildFingerprint(sources);
      if (meta.fingerprint !== currentFingerprint) {
        logger.debug('Cache fingerprint mismatch, reindexing');
        return false;
      }

      const cached = await indexCache.get(CACHE_KEY);
      if (!cached || !Array.isArray(cached)) return false;

      const timer = logger.time('Loading from IndexedDB cache');

      for (const entry of cached) {
        this.#addImageToIndex(entry.uuid, entry, entry.sourceId);
      }

      timer.end();
      logger.info(`Loaded ${cached.length} images from cache`);
      return true;
    } catch (error) {
      logger.debug('Cache load failed:', error);
      return false;
    }
  }

  /** @param {string[]} sources */
  async #saveToCache(sources) {
    try {
      const opened = await indexCache.open();
      if (!opened) return;

      const entries = [];
      for (const img of this.#imageCache.values()) {
        entries.push({
          uuid: img.uuid,
          tokenUrl: img.tokenUrl,
          portraitUrl: img.portraitUrl,
          scale: img.scale,
          tags: img.tags,
          dynamicRing: img.dynamicRing,
          sourceId: img.sourceId,
        });
      }

      await indexCache.set(CACHE_KEY, entries);
      await indexCache.set(CACHE_META_KEY, {
        fingerprint: this.#buildFingerprint(sources),
        timestamp: Date.now(),
        count: entries.length,
      });

      logger.debug(`Saved ${entries.length} images to cache`);
    } catch (error) {
      logger.debug('Cache save failed:', error);
    }
  }

  /**
   * Build non-mutating cache fingerprint including source priority order, locale, module/pack versions, and world journal stamps.
   * @param {string[]} sources
   */
  #buildFingerprint(sources) {
    const moduleVersion = game.modules.get(MODULE_ID)?.version ?? '0';
    const lang = game.i18n?.lang ?? 'en';
    const sourceStamps = sources.map(sourceId => {
      const parsed = parseSourceId(sourceId);
      if (parsed.type === SOURCE_TYPE.COMPENDIUM) {
        const pack = game.packs.get(parsed.packId);
        const pkgVersion = pack?.metadata?.packageType === 'module'
          ? (game.modules.get(pack.metadata.packageName)?.version ?? '')
          : '';
        const size = pack?.index?.size ?? '';
        return `${sourceId}@${pkgVersion}:${size}`;
      }
      const journal = fromUuidSync(sourceId);
      const pageCount = journal?.pages?.size ?? 0;
      const modified = journal?._stats?.modifiedTime ?? 0;
      return `${sourceId}#${pageCount}:${modified}`;
    });

    return [game.world.id, lang, moduleVersion, ...sourceStamps].join('|');
  }

  /** Debounce persisting index to IndexedDB after mutations. */
  #markCacheDirty() {
    this.#cacheDirty = true;
    if (this.#saveCacheTimer) {
      clearTimeout(this.#saveCacheTimer);
    }
    this.#saveCacheTimer = setTimeout(() => {
      this.#saveCacheTimer = null;
      if (this.#cacheDirty) {
        this.#cacheDirty = false;
        const sources = source.getDataSources();
        this.#saveToCache(sources);
      }
    }, 2000);
  }

  /**
   * @param {string} uuid Journal page uuid.
   * @param {object|null} newImageData `IMAGE_DATA` shape or null to remove.
   */
  updateImage(uuid, newImageData) {
    if (!this.#initialized) return;
    const prevSourceId = this.#imageCache.get(uuid)?.sourceId ?? null;
    this.#removeImageInternal(uuid);
    if (newImageData) {
      this.#addImageToIndex(uuid, newImageData, newImageData.sourceId ?? prevSourceId);
    }
    this.#markCacheDirty();
  }

  /**
   * @param {{ uuid: string, imageData: object|null }[]} updates
   */
  updateImages(updates) {
    if (!this.#initialized) return;
    for (const { uuid, imageData } of updates) {
      const prevSourceId = this.#imageCache.get(uuid)?.sourceId ?? null;
      this.#removeImageInternal(uuid);
      if (imageData) {
        this.#addImageToIndex(uuid, imageData, imageData.sourceId ?? prevSourceId);
      }
    }
    this.#markCacheDirty();
  }

  /**
   * @param {string} uuid
   * @param {string[]} newTags
   */
  updateImageTags(uuid, newTags) {
    if (!this.#initialized) return;
    const existing = this.#imageCache.get(uuid);
    if (!existing) return;

    for (const tagId of existing.tags) {
      const imageSet = this.#tagToImages.get(tagId);
      if (imageSet) {
        imageSet.delete(uuid);
        if (imageSet.size === 0) this.#tagToImages.delete(tagId);
      }
    }

    existing.tags = newTags;
    existing.searchString = this.#buildSearchString(existing.tokenUrl, existing.portraitUrl, newTags);

    for (const tagId of newTags) {
      if (!this.#tagToImages.has(tagId)) this.#tagToImages.set(tagId, new Set());
      this.#tagToImages.get(tagId).add(uuid);
    }
    this.#markCacheDirty();
  }

  /**
   * @param {{ uuid: string, imageData: object }[]} images
   * @param {string|null} [sourceId]
   */
  bulkAddImages(images, sourceId = null) {
    if (!this.#initialized) return;
    for (const { uuid, imageData } of images) {
      if (this.#imageCache.has(uuid)) this.#removeImageInternal(uuid);
      this.#addImageToIndex(uuid, imageData, sourceId);
    }
    this.#markCacheDirty();
  }

  /** @param {string} uuid */
  removeImage(uuid) {
    if (!this.#initialized) return;
    this.#removeImageInternal(uuid);
    this.#markCacheDirty();
  }

  /** @param {string[]} uuids */
  removeImages(uuids) {
    if (!this.#initialized) return;
    for (const uuid of uuids) this.#removeImageInternal(uuid);
    this.#markCacheDirty();
  }

  /**
   * @param {string} uuid
   * @param {object} imageData
   * @param {string|null} [sourceId]
   */
  addImage(uuid, imageData, sourceId = null) {
    if (!this.#initialized) return;
    if (this.#imageCache.has(uuid)) this.#removeImageInternal(uuid);
    this.#addImageToIndex(uuid, imageData, sourceId);
    this.#markCacheDirty();
  }

  /** Remove one image from tag sets and URL index. */
  #removeImageInternal(uuid) {
    const existing = this.#imageCache.get(uuid);
    if (!existing) return;

    for (const tagId of existing.tags) {
      const imageSet = this.#tagToImages.get(tagId);
      if (imageSet) {
        imageSet.delete(uuid);
        if (imageSet.size === 0) this.#tagToImages.delete(tagId);
      }
    }

    if (existing.tokenUrl && this.#urlIndex.get(existing.tokenUrl)?.uuid === uuid) {
      this.#urlIndex.delete(existing.tokenUrl);
    }
    if (existing.portraitUrl && existing.portraitUrl !== existing.tokenUrl && this.#urlIndex.get(existing.portraitUrl)?.uuid === uuid) {
      this.#urlIndex.delete(existing.portraitUrl);
    }

    this.#imageCache.delete(uuid);
  }

  /**
   * @param {string} pageUuid
   * @returns {string} Parent journal uuid.
   */
  getJournalUuid(pageUuid) {
    const existing = this.#imageCache.get(pageUuid);
    if (existing?.journalUuid) return existing.journalUuid;
    const parts = pageUuid.split('.');
    return parts.slice(0, -1).join('.');
  }

  /**
   * @param {string} pageUuid
   * @returns {string} Embedded page document id.
   */
  getPageId(pageUuid) {
    const parts = pageUuid.split('.');
    return parts[parts.length - 1];
  }

  /** @returns {Map<string, object>} */
  getAllImages() {
    return this.#imageCache;
  }

  /** @returns {object[]} */
  getAllImagesArray() {
    return Array.from(this.#imageCache.values());
  }

  /**
   * @param {string} tokenUrl
   * @param {string} portraitUrl
   * @param {string[]} tags
   * @returns {string}
   */
  #buildSearchString(tokenUrl, portraitUrl, tags) {
    const tagLabels = tags.map(t => tag.getLabel(t));
    return [tokenUrl, portraitUrl, ...tags, ...tagLabels].join(' ').toLowerCase();
  }

  /**
   * @param {string} uuid Page uuid.
   * @param {object} imageData `IMAGE_DATA` flag body.
   * @param {string|null} [sourceId]
   */
  #addImageToIndex(uuid, imageData, sourceId = null) {
    const tokenUrl = imageData.tokenUrl || imageData.url || '';
    const portraitUrl = imageData.portraitUrl || derivePortraitUrl(tokenUrl);
    const tags = Array.isArray(imageData.tags) ? imageData.tags : [];

    const parts = uuid.split('.');
    const journalUuid = parts.slice(0, -1).join('.');

    const indexedImage = {
      uuid,
      journalUuid,
      tokenUrl,
      portraitUrl,
      scale: imageData.scale ?? DEFAULT_IMAGE_DATA.scale,
      tags,
      dynamicRing: imageData.dynamicRing ?? DEFAULT_IMAGE_DATA.dynamicRing,
      sourceId,
      searchString: this.#buildSearchString(tokenUrl, portraitUrl, tags),
      fileName: (portraitUrl || tokenUrl).split('/').pop(),
    };

    this.#imageCache.set(uuid, indexedImage);

    if (tokenUrl) this.#urlIndex.set(tokenUrl, indexedImage);
    if (portraitUrl && portraitUrl !== tokenUrl) this.#urlIndex.set(portraitUrl, indexedImage);

    for (const tagId of tags) {
      if (!this.#tagToImages.has(tagId)) this.#tagToImages.set(tagId, new Set());
      this.#tagToImages.get(tagId).add(uuid);
    }
  }

  /**
   * Resolve image uuids for a tag, expanding `roleGroup` tags to include their child roles.
   * @param {string} tagId
   * @returns {Set<string>|null}
   */
  #getUuidsForTag(tagId) {
    const tagData = tag.get(tagId);
    if (tagData?.category === TAG_CATEGORY.ROLE_GROUP) {
      const union = new Set(this.#tagToImages.get(tagId) ?? []);
      for (const childRole of tag.getRoles(tagId)) {
        const childUuids = this.#tagToImages.get(childRole.id);
        if (childUuids) {
          for (const uuid of childUuids) union.add(uuid);
        }
      }
      return union;
    }
    return this.#tagToImages.get(tagId) ?? null;
  }

  /**
   * AND semantics: image must include every listed tag.
   * @param {string[]} requiredTags Empty = all images.
   * @returns {object[]}
   */
  findByTags(requiredTags) {
    if (!this.#initialized) {
      logger.warn('Tag index not initialized');
      return [];
    }

    if (!requiredTags?.length) return this.getAllImagesArray();

    let resultUuids = null;

    for (const tagId of requiredTags) {
      const imagesWithTag = this.#getUuidsForTag(tagId);
      if (!imagesWithTag?.size) return [];

      resultUuids = resultUuids
        ? this.#intersect(resultUuids, imagesWithTag)
        : new Set(imagesWithTag);

      if (!resultUuids.size) return [];
    }

    return Array.from(resultUuids).map(uuid => this.#imageCache.get(uuid)).filter(Boolean);
  }

  /**
   * OR within each non-empty group, AND across groups.
   * @param {Record<string, string[]>} tagGroups
   * @returns {object[]}
   */
  findByTagGroups(tagGroups) {
    if (!this.#initialized) {
      logger.warn('Tag index not initialized');
      return [];
    }

    const activeGroups = Object.entries(tagGroups).filter(([_, tags]) => tags?.length > 0);
    if (activeGroups.length === 0) return this.getAllImagesArray();

    let resultUuids = null;

    for (const [_, tags] of activeGroups) {
      const categoryUuids = new Set();
      for (const tagId of tags) {
        const imagesWithTag = this.#getUuidsForTag(tagId);
        if (imagesWithTag) {
          for (const uuid of imagesWithTag) categoryUuids.add(uuid);
        }
      }
      if (categoryUuids.size === 0) return [];

      resultUuids = resultUuids ? this.#intersect(resultUuids, categoryUuids) : categoryUuids;
      if (!resultUuids.size) return [];
    }

    return Array.from(resultUuids).map(uuid => this.#imageCache.get(uuid)).filter(Boolean);
  }

  /** @param {string} url */
  findByUrl(url) {
    if (!this.#initialized || !url) return null;
    return this.#urlIndex.get(url) ?? null;
  }

  /** @param {string} uuid */
  getByUuid(uuid) {
    if (!this.#initialized) return null;
    return this.#imageCache.get(uuid) ?? null;
  }

  /** @returns {string[]} */
  getAllTags() {
    return Array.from(this.#tagToImages.keys()).sort();
  }

  /** @returns {{ totalImages: number, totalTags: number, tagCounts: Map<string, number> }} */
  getStats() {
    const tagCounts = new Map();
    for (const [tagId, uuids] of this.#tagToImages) {
      tagCounts.set(tagId, uuids.size);
    }
    for (const group of tag.getRoleGroups()) {
      const uuids = this.#getUuidsForTag(group.id);
      if (uuids?.size) tagCounts.set(group.id, uuids.size);
    }
    return {
      totalImages: this.#imageCache.size,
      totalTags: this.#tagToImages.size,
      tagCounts,
    };
  }

  /** True after `initialize()` finished (including empty-source short path). */
  get isInitialized() {
    return this.#initialized;
  }

  /** @param {string} sourceId */
  async #indexSource(sourceId) {
    const timer = logger.time(`Indexing source: ${sourceId}`);
    try {
      const pages = await getSourcePages(sourceId);
      for (const page of pages) this.#indexPage(page, sourceId);
    } catch (error) {
      logger.warn(`Failed to index source: ${sourceId}`, error);
    } finally {
      timer.end();
    }
  }

  /** @param {JournalEntryPage} page */
  #indexPage(page, sourceId) {
    const imageData = getFlag(page, FLAGS.IMAGE_DATA);
    if (!imageData?.tokenUrl && !imageData?.url) return;
    this.#addImageToIndex(page.uuid, imageData, sourceId);
  }

  /** @param {Set<string>} setA @param {Set<string>} setB */
  #intersect(setA, setB) {
    const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
    const result = new Set();
    for (const item of smaller) {
      if (larger.has(item)) result.add(item);
    }
    return result;
  }
}

/** Singleton tag index. */
export const tagIndex = new TagIndexService();
