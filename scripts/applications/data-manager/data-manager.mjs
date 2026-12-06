/**
 * @fileoverview Tabbed UI for images, names, tags; optional picker mode for selecting indexed art.
 */

import { MODULE_ID, SETTINGS, PATHS, DOCS } from '../../constants/index.mjs';
import { TAB } from '../../constants/ui.mjs';
import { getSetting, setSetting } from '../../settings.mjs';
import { source } from '../../services/index.mjs';
import { BaseApplication } from '../base/base.mjs';

import { ImagesTab } from './images-tab.mjs';
import { NamesTab } from './names-tab.mjs';
import { TagsTab } from './tags-tab.mjs';

export class DataManager extends BaseApplication {
  static DEFAULT_OPTIONS = {
    id: `${MODULE_ID}-data-manager`,
    classes: ['cs-hero-box-data-manager-window'],
    window: {
      title: 'cs-hero-box.dataManager.title',
      resizable: false,
      minimizable: true,
    },
    position: {
      width: 'auto',
      height: 'auto',
    },
    actions: {
      switchTab: function(event, target) { this._onSwitchTab(event, target); },
      addImage: function() { this._onAddImage(); },
      importFromFolder: function() { this._onImportFromFolder(); },
      selectImage: function(event, target) { this._onSelectImage(event, target); },
      editSelected: function() { this._onEditSelected(); },
      deleteSelected: function() { this._onDeleteSelected(); },
      selectAll: function() { this._onSelectAll(); },
      addNameSet: function() { this._onAddNameSet(); },
      editNameSet: function(event, target) { this._onEditNameSet(event, target); },
      deleteNameSet: function(event, target) { this._onDeleteNameSet(event, target); },
      testGenerate: function(event, target) { this._onTestGenerate(event, target); },
      addTag: function() { this._onAddTag(); },
      editTag: function(event, target) { this._onEditTag(event, target); },
      deleteTag: function(event, target) { this._onDeleteTag(event, target); },
      toggleTag: function(event, target) { this._onToggleTag(event, target); },
      openImage: function(event, target) { this._onOpenImage(event, target); },
      confirmSelection: function() { this._onConfirmSelection(); },
      cancelSelection: function() { this._onCancelSelection(); },
      toggleTagGroup: function(event, target) { this._onToggleTagGroup(event, target); },
      toggleRoleGroupTree: function(event, target) { this._onToggleRoleGroupTree(event, target); },
      toggleTagTableGroup: function(event, target) { this._onToggleTagTableGroup(event, target); },
      openDataSources: function() { this._onOpenDataSources(); },
      createActorFromSelected: function() { this._onCreateActorFromSelected(); },
      refreshTagsFromNames: function() { this._onRefreshTagsFromNames(); },
      checkBrokenImages: function() { this._onCheckBrokenImages(); },
    },
  };

  static PARTS = {
    main: {
      template: `${PATHS.TEMPLATES}/data-manager/data-manager.hbs`,
    },
  };

  #activeTab = TAB.IMAGES;
  #selectedJournalId = null;
  #journalsCache = null;
  #pickerMode = false;
  #pickerCallback = null;
  #initialFilters = {};

  #tabs = {
    [TAB.IMAGES]: new ImagesTab(this),
    [TAB.NAMES]: new NamesTab(this),
    [TAB.TAGS]: new TagsTab(this),
  };

  /**
   * @param {{ pickerMode?: boolean, onSelect?: function(object[]): void, initialFilters?: object }} [options]
   */
  constructor(options = {}) {
    const pickerMode = options.pickerMode ?? false;
    super({
      id: pickerMode ? `${MODULE_ID}-image-picker` : `${MODULE_ID}-data-manager`,
      classes: pickerMode ? ['cs-hero-box-data-manager-window', 'picker-mode'] : ['cs-hero-box-data-manager-window'],
    });

    this.#pickerMode = pickerMode;
    this.#pickerCallback = options.onSelect ?? null;
    this.#initialFilters = options.initialFilters ?? {};

    if (this.#pickerMode) {
      this.#activeTab = TAB.IMAGES;
      this.#tabs[TAB.IMAGES].applyInitialFilters(this.#initialFilters);
    }

    this.#initializeDefaultJournal();
    this.#prefetchModules();
  }

  /**
   * Open Data Manager in picker mode; resolves with selected image uuids or `null` if cancelled.
   * @param {object} [options]
   * @returns {Promise<string[]|null>}
   */
  static async pick(options = {}) {
    const { createSingleResolvePromise } = await import('../../utils/promise.mjs');
    const { promise, resolve } = createSingleResolvePromise();

    const app = new DataManager({
      pickerMode: true,
      ...options,
      onSelect: (uuids) => resolve(uuids),
    });

    const originalClose = app.close.bind(app);
    app.close = async (opts = {}) => {
      await originalClose(opts);
      resolve(null);
    };

    app.render({ force: true });
    return promise;
  }

  /** @returns {string} Localized window title for picker vs manager mode. */
  get title() {
    return this.#pickerMode
      ? game.i18n.localize('cs-hero-box.imagePicker.title')
      : game.i18n.localize('cs-hero-box.dataManager.title');
  }

  get selectedJournalId() { return this.#selectedJournalId; }
  get pickerMode() { return this.#pickerMode; }

  /** Binds search, journal select, header button; delegates tab `onRender`. */
  _onRender(context, options) {
    super._onRender(context, options);
    this.#bindSearchInput();
    this.#bindSelectInputs();
    this.#addSettingsButton();
    this.#tabs[this.#activeTab].onRender();
  }

  /** Tears down the images tab (virtual scroll, worker) before base close. */
  _onClose(options) {
    this.#tabs[TAB.IMAGES].destroy();
    this.#removeOrphanedPopup();
    return super._onClose(options);
  }

  /** @returns {Promise<object>} */
  async _prepareContext(options) {
    const journals = this.#getJournals();

    const context = {
      activeTab: this.#activeTab,
      isImagesTab: this.#activeTab === TAB.IMAGES,
      isNamesTab: this.#activeTab === TAB.NAMES,
      isTagsTab: this.#activeTab === TAB.TAGS,
      journals,
      selectedJournalId: this.#selectedJournalId,
      searchQuery: this.#tabs[this.#activeTab].searchQuery,
      pickerMode: this.#pickerMode,
      hasFilters: this.#tabs[this.#activeTab].hasFilters,
      contentPacksHintHtml: game.i18n.format('cs-hero-box.docs.contentPacksHint', { url: DOCS.CONTENT_PACKS_WIKI }),
    };

    const tabContext = await this.#tabs[this.#activeTab].prepareContext();
    return { ...context, ...tabContext };
  }

  /** @returns {object[]} */
  #getJournals() {
    if (this.#journalsCache) return this.#journalsCache;
    this.#journalsCache = source.getWritableJournals();
    return this.#journalsCache;
  }

  /** Sets `#selectedJournalId` from setting or first writable journal. */
  #initializeDefaultJournal() {
    const lastSelected = getSetting(SETTINGS.LAST_SELECTED_JOURNAL);
    const journals = this.#getJournals();

    if (lastSelected && journals.some(j => j.id === lastSelected)) {
      this.#selectedJournalId = lastSelected;
    } else if (journals.length > 0) {
      this.#selectedJournalId = journals[0].id;
    }
  }

  /** Idle-loads heavy dialog modules for snappier first open. */
  #prefetchModules() {
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(() => {
        import('../editor/editor.mjs');
        import('../import-image/image-import.mjs');
        import('../data-sources/data-sources.mjs');
        import('../actor-config/actor-config.mjs');
      }, { timeout: 5000 });
    }
  }

  /** Debounced search input bound to active tab. */
  #bindSearchInput() {
    const searchInput = this.querySelector('.cs-hero-box-data-manager__search');
    if (!searchInput) return;

    searchInput.value = this.#tabs[this.#activeTab].searchQuery;

    this.addDebouncedEvent(searchInput, 'input', (e) => {
      this.#tabs[this.#activeTab].setSearchQuery(e.target.value.toLowerCase());
      this.render();
    }, 300);
  }

  /** Journal dropdown; persists `LAST_SELECTED_JOURNAL`. */
  #bindSelectInputs() {
    const journalSelect = this.querySelector('.cs-hero-box-data-manager__journal-select');
    if (journalSelect) {
      this.addEvent(journalSelect, 'change', (e) => {
        this.#selectedJournalId = e.target.value || null;
        if (this.#selectedJournalId) {
          setSetting(SETTINGS.LAST_SELECTED_JOURNAL, this.#selectedJournalId);
        }
        this.render();
      });
    }
  }

  /** Injects data-sources header control (non-picker). */
  #addSettingsButton() {
    if (this.#pickerMode) return;

    const header = this.element.querySelector('.window-header');
    if (!header) return;

    const existingBtn = header.querySelector('.cs-hero-box-settings-btn');
    if (existingBtn) return;

    const closeBtn = header.querySelector('.header-control.close') ?? header.querySelector('button[data-action="close"]');
    if (!closeBtn) return;

    const settingsBtn = document.createElement('button');
    settingsBtn.type = 'button';
    settingsBtn.className = 'header-control cs-hero-box-settings-btn';
    settingsBtn.dataset.action = 'openDataSources';
    settingsBtn.dataset.tooltip = game.i18n.localize('cs-hero-box.settings.dataSources.name');
    settingsBtn.innerHTML = '<i class="fas fa-cog"></i>';

    closeBtn.insertAdjacentElement('beforebegin', settingsBtn);
  }

  /** Switches tab; resets non-images tab state. */
  _onSwitchTab(event, target) {
    if (this.#pickerMode) return;
    const newTab = target.dataset.tab;
    if (newTab === this.#activeTab) return;

    this.#activeTab = newTab;

    if (newTab !== TAB.IMAGES) {
      this.#tabs[newTab].reset();
    }

    this.render();
  }

  /** @returns {Promise<void>} */
  async _onOpenDataSources() {
    const { DataSources } = await import('../data-sources/data-sources.mjs');
    const existing = foundry.applications.instances.get(`${MODULE_ID}-data-sources`);
    if (existing) {
      existing.bringToFront();
      return;
    }
    const app = new DataSources();
    app.render({ force: true });
  }

  _onRefreshTagsFromNames() { this.#tabs[TAB.IMAGES].onRefreshTagsFromNames(); }
  _onCheckBrokenImages() { this.#tabs[TAB.IMAGES].onCheckBrokenImages(); }

  _onAddImage() { this.#tabs[TAB.IMAGES].onAddImage(); }
  _onImportFromFolder() { this.#tabs[TAB.IMAGES].onImportFromFolder(); }
  _onSelectImage(e, t) { this.#tabs[TAB.IMAGES].onSelectImage(e, t); }
  _onEditSelected() { this.#tabs[TAB.IMAGES].onEditSelected(); }
  _onDeleteSelected() { this.#tabs[TAB.IMAGES].onDeleteSelected(); }
  _onSelectAll() { this.#tabs[TAB.IMAGES].onSelectAll(); }
  _onOpenImage(e, t) { this.#tabs[TAB.IMAGES].onOpenImage(e, t); }
  _onCreateActorFromSelected() { this.#tabs[TAB.IMAGES].onCreateActorFromSelected(); }

  /** Picker: invoke callback with selection and close. */
  _onConfirmSelection() {
    const uuids = this.#tabs[TAB.IMAGES].getSelectedUuids();
    if (this.#pickerCallback) this.#pickerCallback(uuids);
    this.close();
  }

  /** Picker: close without confirming. */
  _onCancelSelection() { this.close(); }

  _onAddNameSet() { this.#tabs[TAB.NAMES].onAddNameSet(); }
  _onEditNameSet(e, t) { this.#tabs[TAB.NAMES].onEditNameSet(e, t); }
  _onDeleteNameSet(e, t) { this.#tabs[TAB.NAMES].onDeleteNameSet(e, t); }
  _onTestGenerate(e, t) { this.#tabs[TAB.NAMES].onTestGenerate(e, t); }

  _onAddTag() { this.#tabs[TAB.TAGS].onAddTag(); }
  _onEditTag(e, t) { this.#tabs[TAB.TAGS].onEditTag(e, t); }
  _onDeleteTag(e, t) { this.#tabs[TAB.TAGS].onDeleteTag(e, t); }

  _onToggleTag(e, t) { this.#tabs[this.#activeTab].onToggleTag(e, t); }
  _onToggleTagGroup(e, t) { this.#tabs[this.#activeTab].onToggleTagGroup(e, t); }
  _onToggleRoleGroupTree(e, t) { this.#tabs[this.#activeTab].onToggleRoleGroupTree?.(e, t); }
  _onToggleTagTableGroup(e, t) { this.#tabs[TAB.TAGS].onToggleTagTableGroup(e, t); }

  #removeOrphanedPopup() {
    const popup = document.querySelector('.cs-hero-box-card-popup');
    if (popup) {
      popup.remove();
    }
  }

  refreshAllTabs() {
    for (const tabInstance of Object.values(this.#tabs)) {
      if (typeof tabInstance.invalidateCache === 'function') {
        tabInstance.invalidateCache();
      }
    }
    this.#journalsCache = null;
    this.render();
  }
}