import {
  MarkdownRenderChild,
  Modal,
  moment,
  Notice,
  normalizePath,
  Platform,
  Plugin,
  PluginSettingTab,
  requestUrl,
  requireApiVersion,
  // Obsidian 1.11.4+, only used behind requireApiVersion(); older versions keep the key in data.json.
  SecretComponent,
  Setting,
  setIcon,
  TFile,
} from 'obsidian';
import { asBarcode, errorCode, errorMessage, getUsdaFood } from './api.js';
import { TTLCache } from './cache.js';
import { makeCombo } from './combo.js';
import {
  DATE_KEY,
  dailyConfig,
  dateOfNote,
  fillTemplate,
  hasLogBlock,
  notePath,
  withLogBlock,
} from './daily.js';
import { calorieEstimate, exerciseFor } from './exercise.js';
import { displayName, makeCustomFood, nutrientsFor } from './food.js';
import { newFileLines, parseFoodFile, removeFood, upsertFood, withPortion } from './foodfile.js';
import { goalFor, guidanceFor, REFRESH_EVENT } from './guidance.js';
import { keyboardTop, scrollForField } from './keyboard.js';
import {
  appendEntry,
  DECIMALS,
  entriesFor,
  groupByMeal,
  mealForTime,
  newId,
  parseLog,
  parseMeals,
  removeEntry,
  totals,
  updateEntry,
} from './logcsv.js';
import { cachedSearch, RATE_LIMIT_COOLDOWN_MS } from './lookup.js';
import { estimateMaintenance, MIN_DAYS, WINDOW_DAYS } from './maintenance.js';
import { formatNumber } from './table.js';
import { normalizeUnit, toGrams, unitsFor } from './units.js';

/** @typedef {import('obsidian').App} App */
/** @typedef {import('./types').DailyConfig} DailyConfig */
/** @typedef {import('./types').DailyNoteOptions} DailyNoteOptions */
/** @typedef {import('./types').Food} Food */
/** @typedef {import('./types').Ingredient} Ingredient */
/** @typedef {import('./types').LogEntry} LogEntry */
/** @typedef {import('./types').Macro} Macro */
/** @typedef {import('./types').Nutrients} Nutrients */
/** @typedef {import('./types').PeriodicNotesSettings} PeriodicNotesSettings */
/** @typedef {import('./types').SearchResult} SearchResult */
/** @typedef {import('./types').Settings} Settings */

// What PortionModal hands back: the amount picked, and what it works out to.
/** @typedef {{ qty: number, unit: string, meal: string, grams: number, nutrients: Nutrients, food: Food }} PortionChoice */

/**
 * PortionModal's options; qty and unit are the starting amount.
 * @typedef {{ qty?: number | null, unit?: string, meal?: string, meals?: string[], submitText?: string, onSubmit: (choice: PortionChoice) => unknown, onChangeFood?: () => void }} PortionOptions
 */

// Parts of Obsidian outside its public API, read to find the daily-note
// settings and the plugins that offer day guidance.
/**
 * @typedef {{
 *   internalPlugins?: { getPluginById?: (id: string) => { enabled?: boolean, instance?: { options?: DailyNoteOptions } } | null },
 *   plugins?: {
 *     getPlugin?: (id: string) => { settings?: PeriodicNotesSettings } | null,
 *     plugins?: Record<string, { api?: { calTrackDay?: unknown } } | undefined>,
 *   },
 * }} PrivateApp
 */

/**
 * @param {App} app
 * @returns {PrivateApp}
 */
const privateApp = (app) => /** @type {PrivateApp} */ (/** @type {unknown} */ (app));

// ─── Settings ─────────────────────────────────────────────────────────────────

/** @type {Settings} */
const DEFAULT_SETTINGS = {
  usdaApiKey: '', // plain-text key, for Obsidian without SecretStorage; blank → DEMO_KEY
  usdaKeySecret: '', // name of the secret holding the key in Obsidian's keychain (1.11.4+)
  useUsda: true,
  useOff: true,
  macros: true, // show Protein / Carbs / Fat columns in daily logs
  dailyGoal: 0, // kcal; 0 = no Goal / Remaining rows
  maintenanceGoal: 0, // kcal; the goal on days another plugin says not to diet (0 = off)
  dayGuidance: true, // ask other plugins for day guidance (see guidance.js)
  exercise: true, // show calories burned from activity notes, and add the active part back to Remaining
  foodsFile: 'Cal Track/Foods.md', // your own food database, a note in the vault
  logFile: 'Cal Track/log.csv', // the food log: one row per food eaten
  meals: 'Breakfast, Lunch, Dinner, Snack', // offered when logging; blank = no meal labels
};

const today = () => moment().format(DATE_KEY);

const USDA_SIGNUP_URL = 'https://fdc.nal.usda.gov/api-key-signup';

// The keychain name used when moving a plain-text key over.
const USDA_SECRET = 'cal-track-usda-api-key';

const MAX_RECENT = 30;
const MAX_SAVED = 300;

// One list of settings, rendered two ways: as declarative definitions on
// Obsidian 1.13+ (getSettingDefinitions, which also puts them in Obsidian's
// settings search), and row by row by display() on older versions. Each row's
// render() adds its controls to the Setting it's given; changes are saved
// with saveAll(), as data.json also holds the remembered foods.
/**
 * @typedef {{ name: string, desc?: string, visible?: () => boolean, render?: (setting: Setting) => void }} SettingRow
 * @typedef {{ heading: string, rows: SettingRow[] }} SettingSection
 */

const SETTINGS_INTRO =
  'Everything you eat is kept in one CSV file, a row per food. Each daily note shows ' +
  "that day's foods and totals in a cal-track block, added for you the first time you log.";

class CalTrackSettingTab extends PluginSettingTab {
  /** @type {CalTrackPlugin} */
  plugin;

  /**
   * @param {App} app
   * @param {CalTrackPlugin} plugin
   */
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  // Obsidian 1.13+ renders these, and skips display().
  getSettingDefinitions() {
    return [
      { name: 'How it works', desc: SETTINGS_INTRO },
      ...this.sections().map(({ heading, rows }) => ({
        type: /** @type {const} */ ('group'),
        heading,
        items: rows.map(({ name, desc, visible, render }) => ({ name, desc, visible, render })),
      })),
    ];
  }

  // Older Obsidian: the same rows, built by hand.
  display() {
    this.renderRows();
  }

  renderRows() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('p', { cls: 'setting-item-description', text: SETTINGS_INTRO });
    for (const { heading, rows } of this.sections()) {
      new Setting(containerEl).setName(heading).setHeading();
      for (const row of rows) {
        if (row.visible && !row.visible()) continue;
        const setting = new Setting(containerEl).setName(row.name);
        if (row.desc) setting.setDesc(row.desc);
        row.render?.(setting);
      }
    }
  }

  // Rebuilds the tab after a change that shows, hides or rewords rows.
  refresh() {
    if (requireApiVersion('1.13.0')) this.update();
    else this.renderRows();
  }

  /** @returns {SettingSection[]} */
  sections() {
    const s = this.plugin.settings;
    const save = () => this.plugin.saveAll();
    // Worked out again each time a row renders: Obsidian may build the
    // definitions once, when the plugin loads.
    const dailyNotesDesc = () => {
      const config = this.plugin.dailyConfig();
      return config
        ? `Today's note: ${notePath(config, moment())}. Folder, date format and template come ` +
            'from your Periodic Notes or Daily notes settings.'
        : "Not set up. Turn on daily notes in the Periodic Notes plugin or Obsidian's core daily notes plugin. Cal Track logs into daily notes.";
    };
    const recentDesc = () =>
      `${Object.keys(this.plugin.foods).length} looked-up foods are remembered so they can be ` +
      're-added and adjusted without a network lookup. My foods are not affected.';
    return [
      {
        heading: 'Food log',
        rows: [
          {
            name: 'Daily notes',
            desc: dailyNotesDesc(),
            render: (setting) => setting.setDesc(dailyNotesDesc()),
          },
          {
            name: 'Food log file',
            desc: 'A CSV file you can also open in a spreadsheet. Columns: id, date, time, food, qty, unit, kcal, protein, carbs, fat.',
            render: (setting) =>
              setting.addText((t) =>
                t
                  .setPlaceholder(DEFAULT_SETTINGS.logFile)
                  .setValue(s.logFile)
                  .onChange(async (v) => {
                    s.logFile = v.trim() || DEFAULT_SETTINGS.logFile;
                    await save();
                    this.plugin.logChanged();
                  }),
              ),
          },
        ],
      },
      {
        heading: 'Food databases',
        rows: [
          {
            name: 'USDA FoodData Central',
            desc: 'Best for generic foods (banana, chicken breast) and many US brands.',
            render: (setting) =>
              setting.addToggle((t) =>
                t.setValue(s.useUsda).onChange(async (v) => {
                  s.useUsda = v;
                  await save();
                }),
              ),
          },
          {
            name: 'USDA API key',
            desc: 'Optional. Without one the shared DEMO_KEY is used, which allows only about 10 lookups an hour.',
            render: (setting) => this.usdaKeySetting(setting),
          },
          {
            // A key saved before the keychain existed: move it, one click.
            name: 'Move your key to the keychain',
            desc:
              "Your USDA key is saved in plain text in this vault's data.json. Moving it removes it " +
              'from data.json, so other devices need it set in their own keychain.',
            visible: () => this.plugin.hasKeychain() && Boolean(s.usdaApiKey) && !s.usdaKeySecret,
            render: (setting) =>
              setting.addButton((b) =>
                b
                  .setButtonText('Move')
                  .setCta()
                  .onClick(async () => {
                    if (requireApiVersion('1.11.4')) {
                      this.plugin.app.secretStorage.setSecret(USDA_SECRET, s.usdaApiKey);
                      s.usdaKeySecret = USDA_SECRET;
                      s.usdaApiKey = '';
                      await save();
                      this.refresh();
                    }
                  }),
              ),
          },
          {
            name: 'Open Food Facts',
            desc: 'Crowd-sourced packaged foods from around the world. No key needed.',
            render: (setting) =>
              setting.addToggle((t) =>
                t.setValue(s.useOff).onChange(async (v) => {
                  s.useOff = v;
                  await save();
                }),
              ),
          },
        ],
      },
      {
        heading: 'My foods',
        rows: [
          {
            name: 'My foods note',
            desc:
              'Custom foods and saved portions live in this note, searched before the online databases. ' +
              'It is a normal table you can edit by hand.',
            render: (setting) =>
              setting
                .addText((t) =>
                  t
                    .setPlaceholder(DEFAULT_SETTINGS.foodsFile)
                    .setValue(s.foodsFile)
                    .onChange(async (v) => {
                      s.foodsFile = v.trim() || DEFAULT_SETTINGS.foodsFile;
                      this.plugin.myFoods = null;
                      await save();
                    }),
                )
                .addButton((b) => b.setButtonText('Open').onClick(() => this.plugin.openMyFoods())),
          },
        ],
      },
      {
        heading: 'Daily log',
        rows: [
          {
            name: 'Macro columns',
            desc: 'Show protein, carbs and fat columns.',
            render: (setting) =>
              setting.addToggle((t) =>
                t.setValue(s.macros).onChange(async (v) => {
                  s.macros = v;
                  await save();
                  this.plugin.logChanged();
                }),
              ),
          },
          {
            name: 'Daily calorie goal',
            desc: 'Adds goal and remaining rows. Leave at 0 for none.',
            render: (setting) =>
              setting.addText((t) => {
                t.inputEl.type = 'number';
                t.setValue(String(s.dailyGoal || 0)).onChange(async (v) => {
                  const n = Number(v);
                  s.dailyGoal = Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
                  await save();
                  this.plugin.logChanged();
                });
              }),
          },
          {
            name: 'Guidance from other plugins',
            desc:
              'Let other plugins, such as a training plan, add a note to a day and mark it as a day not to diet. ' +
              'On those days the goal is your maintenance calories.',
            render: (setting) =>
              setting.addToggle((t) =>
                t.setValue(s.dayGuidance).onChange(async (v) => {
                  s.dayGuidance = v;
                  await save();
                  this.plugin.logChanged();
                }),
              ),
          },
          {
            name: 'Maintenance calories (before exercise)',
            desc:
              'What keeps your weight steady, not counting logged workouts: Remaining adds those back, as with the daily goal. ' +
              'The goal on days another plugin marks as not to diet. Leave at 0 to keep the daily goal and only show the notes.',
            render: (setting) =>
              setting
                .addText((t) => {
                  t.inputEl.type = 'number';
                  t.setValue(String(s.maintenanceGoal || 0)).onChange(async (v) => {
                    const n = Number(v);
                    s.maintenanceGoal = Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
                    await save();
                    this.plugin.logChanged();
                  });
                })
                .addButton((b) =>
                  b.setButtonText('Suggest').onClick(() =>
                    new MaintenanceModal(this.plugin, async (kcal) => {
                      s.maintenanceGoal = kcal;
                      await save();
                      this.plugin.logChanged();
                      this.refresh();
                    }).open(),
                  ),
                ),
          },
          {
            name: 'Exercise',
            desc:
              'Shows calories burned, and Net (eaten less active calories), from activity notes with estimated_calories and active_calories ' +
              'properties, such as Physical Activity Importer writes, on the day of their start_date. ' +
              'With a goal, the active calories (burned above resting) are added back to Remaining.',
            render: (setting) =>
              setting.addToggle((t) =>
                t.setValue(s.exercise).onChange(async (v) => {
                  s.exercise = v;
                  await save();
                  this.plugin.logChanged();
                }),
              ),
          },
          {
            name: 'Meals',
            desc:
              'Labels you can give each food, separated by commas, in the order the daily log shows them. ' +
              'Leave blank to log without meals.',
            render: (setting) =>
              setting.addText((t) =>
                t
                  .setPlaceholder(DEFAULT_SETTINGS.meals)
                  .setValue(s.meals)
                  .onChange(async (v) => {
                    s.meals = v;
                    await save();
                    this.plugin.logChanged();
                  }),
              ),
          },
        ],
      },
      {
        heading: 'Recent foods',
        rows: [
          {
            name: 'Clear recent foods',
            desc: recentDesc(),
            render: (setting) =>
              setting.setDesc(recentDesc()).addButton((b) =>
                b
                  .setButtonText('Clear')
                  .setWarning()
                  .onClick(async () => {
                    this.plugin.foods = {};
                    this.plugin.recent = [];
                    await save();
                    this.refresh();
                  }),
              ),
          },
        ],
      },
    ];
  }

  // In Obsidian's keychain when it has one (Settings → Keychain), so the key
  // isn't sitting in data.json; otherwise a plain text field as before.
  /** @param {Setting} setting */
  usdaKeySetting(setting) {
    const s = this.plugin.settings;
    const save = () => this.plugin.saveAll();
    // A DEMO_KEY cooldown doesn't apply to a newly-added personal key.
    const keyChanged = () => delete this.plugin.rateLimitCooldowns.USDA;
    // Description with a clickable signup link, plus any extra sentences.
    /** @param {string[]} extra */
    const about = (...extra) =>
      createFragment((f) => {
        f.appendText(
          'Optional. Without one the shared DEMO_KEY is used, which allows only about 10 lookups an hour. ',
        );
        f.createEl('a', { text: 'Get a free key', href: USDA_SIGNUP_URL });
        f.appendText(' — it takes about a minute.');
        for (const text of extra) f.appendText(` ${text}`);
      });

    // requireApiVersion() must guard the keychain APIs directly, or Obsidian's
    // review flags them as newer than minAppVersion.
    if (requireApiVersion('1.11.4') && this.plugin.hasKeychain()) {
      const missing = s.usdaKeySecret && !this.plugin.app.secretStorage.getSecret(s.usdaKeySecret);
      setting
        .setDesc(
          about(
            "Kept in Obsidian's keychain on this device, not synced: set it once on each device.",
            ...(missing ? [`The secret "${s.usdaKeySecret}" isn't set on this device yet.`] : []),
          ),
        )
        .addComponent((el) =>
          new SecretComponent(this.app, el).setValue(s.usdaKeySecret).onChange(async (name) => {
            s.usdaKeySecret = name;
            // The key now lives in the keychain; don't leave a copy in data.json.
            if (name) s.usdaApiKey = '';
            keyChanged();
            await save();
            this.refresh();
          }),
        );
      return;
    }

    setting.setDesc(about()).addText((t) =>
      t
        .setPlaceholder('DEMO_KEY')
        .setValue(s.usdaApiKey)
        .onChange(async (v) => {
          s.usdaApiKey = v.trim();
          keyChanged();
          await save();
        }),
    );
  }
}

// ─── Modals ───────────────────────────────────────────────────────────────────

/**
 * @param {Nutrients} n
 * @param {number | null} grams
 */
function summarize(n, grams) {
  const parts = [`${formatNumber(n.kcal, 0) || '?'} kcal`];
  if (n.protein !== null) parts.push(`P ${formatNumber(n.protein, 1)} g`);
  if (n.carbs !== null) parts.push(`C ${formatNumber(n.carbs, 1)} g`);
  if (n.fat !== null) parts.push(`F ${formatNumber(n.fat, 1)} g`);
  return grams === null
    ? parts.join(' · ')
    : `${parts.join(' · ')}  (≈ ${formatNumber(grams, 0)} g)`;
}

// ─── Mobile keyboard ──────────────────────────────────────────────────────────
//
// On phones the on-screen keyboard covers the bottom of the screen, often
// without the page getting shorter or the visual viewport saying so (Obsidian
// on iOS), so fields low in a modal end up under it. While a field has focus,
// the modal gets room below its content and the field is scrolled to the top
// of the modal, above where the keyboard sits. Where the visual viewport does
// report the keyboard (--cal-track-keyboard), the modal also stays above it.

/** @param {HTMLElement} el */
const scrolls = (el) =>
  el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY);

const TYPING_FIELDS = 'input:not([type="checkbox"]):not([type="radio"]), textarea';

/**
 * @param {Modal} modal
 * @returns {() => void} undo
 */
function fitAboveKeyboard(modal) {
  if (!Platform.isMobile) return () => {};
  const { containerEl, modalEl } = modal;
  containerEl.addClass('cal-track-modal-container');
  const vv = window.visualViewport;
  const fit = () => {
    const covered = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
    containerEl.setCssProps({ '--cal-track-keyboard': `${Math.round(covered)}px` });
  };
  /** @type {number[]} */
  let timers = [];
  /** @type {number | undefined} */
  let viewportTimer;
  // Whether the first check after focus has run.
  let settled = false;
  const clearTimers = () => {
    for (const t of timers) window.clearTimeout(t);
    timers = [];
    window.clearTimeout(viewportTimer);
  };
  /** @param {FocusEvent} e */
  const onFocus = (e) => {
    const el = e.target;
    if (!(el instanceof HTMLElement) || !el.matches(TYPING_FIELDS)) return;
    // Once the keyboard is up and the modal has finished sliding in (both
    // animate), add room below the content only for a field the keyboard
    // covers, and bring it up. A field clear of the keyboard (the search box,
    // a portion's amount) gets no room, so iOS has nothing to scroll it away
    // into. Deciding at focus would measure a modal that's still sliding in,
    // where every field looks low.
    clearTimers();
    settled = false;
    timers = [
      window.setTimeout(() => {
        fit();
        const { field, keyboard } = measure(el);
        modalEl.toggleClass('cal-track-typing', field.bottom > keyboard);
        bringIntoView(el);
        settled = true;
      }, 300),
      // iOS can still be scrolling or panning the screen after that, most of
      // all for the last field (Fat in Custom food), which has nothing below
      // it to scroll into until the room is added. Check again.
      window.setTimeout(() => keepInView(el), 700),
      window.setTimeout(() => keepInView(el), 1200),
    ];
  };
  // After the first check: keeps the focused field between the top of the
  // screen and the keyboard. Room is only ever added here, never taken away,
  // since taking it away would drop a field that was just scrolled up.
  /** @param {HTMLElement} el */
  const keepInView = (el) => {
    if (activeDocument.activeElement !== el) return;
    fit();
    const { field, keyboard } = measure(el);
    if (field.bottom > keyboard) modalEl.addClass('cal-track-typing');
    bringIntoView(el);
  };
  // The keyboard opening, closing or changing height, or iOS panning the
  // screen, after the first check: check the focused field again.
  const onViewport = () => {
    fit();
    if (!settled) return;
    window.clearTimeout(viewportTimer);
    viewportTimer = window.setTimeout(() => {
      const active = activeDocument.activeElement;
      if (
        active instanceof HTMLElement &&
        modalEl.contains(active) &&
        active.matches(TYPING_FIELDS)
      )
        keepInView(active);
    }, 150);
  };
  /** @param {HTMLElement} el */
  const measure = (el) => {
    const viewTop = vv?.offsetTop ?? 0;
    const keyboard = keyboardTop({
      innerHeight: window.innerHeight,
      viewTop,
      viewHeight: vv?.height ?? window.innerHeight,
    });
    return { field: el.getBoundingClientRect(), viewTop, keyboard };
  };
  // Scrolls only the modal's own scrolling area. scrollIntoView would also
  // scroll Obsidian's page behind it, pushing the whole modal (and its close
  // button) up under the status bar. The target is worked out from where the
  // field is now, so checking again during a smooth scroll aims at the same
  // place rather than scrolling twice as far.
  /** @param {HTMLElement} el */
  const bringIntoView = (el) => {
    if (activeDocument.activeElement !== el) return;
    let box = el.parentElement;
    while (box && box !== modalEl && !scrolls(box)) box = box.parentElement;
    const area = box && modalEl.contains(box) ? box : modalEl;
    const { field, viewTop, keyboard } = measure(el);
    const offset = scrollForField({
      fieldTop: field.top,
      fieldBottom: field.bottom,
      areaTop: area.getBoundingClientRect().top,
      viewTop,
      keyboardTop: keyboard,
    });
    if (offset) area.scrollTo({ top: area.scrollTop + offset, behavior: 'smooth' });
  };
  // Focus moving from one field to the next fires focusout then focusin, so
  // wait a moment before deciding the keyboard is gone.
  const onBlur = () => {
    window.setTimeout(() => {
      const active = activeDocument.activeElement;
      if (
        !(
          active instanceof HTMLElement &&
          modalEl.contains(active) &&
          active.matches(TYPING_FIELDS)
        )
      )
        modalEl.removeClass('cal-track-typing');
    }, 50);
  };
  vv?.addEventListener('resize', onViewport);
  vv?.addEventListener('scroll', onViewport);
  modalEl.addEventListener('focusin', onFocus);
  modalEl.addEventListener('focusout', onBlur);
  fit();
  return () => {
    clearTimers();
    vv?.removeEventListener('resize', onViewport);
    vv?.removeEventListener('scroll', onViewport);
    modalEl.removeEventListener('focusin', onFocus);
    modalEl.removeEventListener('focusout', onBlur);
  };
}

// The base for this plugin's modals.
class CalTrackModal extends Modal {
  open() {
    super.open();
    this.unfit = fitAboveKeyboard(this);
  }

  close() {
    this.unfit?.();
    this.unfit = undefined;
    super.close();
  }
}

/** @type {Record<string, string>} */
const SOURCE_LABELS = { usda: 'USDA', off: 'OFF', custom: 'Mine', local: 'Mine' };

class FoodSearchModal extends CalTrackModal {
  /**
   * @param {CalTrackPlugin} plugin
   * @param {{ query?: string, onChoose: (food: Food) => unknown, allowCombo?: boolean }} options
   */
  constructor(plugin, { query = '', onChoose, allowCombo = true }) {
    super(plugin.app);
    this.plugin = plugin;
    this.query = query;
    this.onChoose = onChoose;
    this.allowCombo = allowCombo;
    this.searchSeq = 0;
    /** @type {number | undefined} */
    this.timer = undefined;
    /** @type {Food[]} */
    this.mine = [];
    // Online results shown so far, and the paging state for "More results".
    /** @type {Food[]} */
    this.results = [];
    /** @type {string | null} */
    this.resultsBarcode = null;
    this.page = 1;
    /** @type {string[]} */
    this.more = [];
  }

  onOpen() {
    const { contentEl } = this;
    this.titleEl.setText('Look up food');
    this.modalEl.addClass('cal-track-search-modal');
    contentEl.addClass('cal-track-search');

    const row = contentEl.createDiv({ cls: 'cal-track-search-row' });
    this.input = row.createEl('input', {
      type: 'search',
      placeholder: 'Food name or barcode (UPC)',
      value: this.query,
    });
    this.input.addEventListener('input', () => this.onType());
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.search();
      }
    });
    // Narrows the search to one brand or company; with no food name, it
    // lists that brand's products.
    this.brandInput = row.createEl('input', {
      type: 'search',
      cls: 'cal-track-brand',
      placeholder: 'Brand or company (optional)',
    });
    this.brandInput.addEventListener('input', () => this.onType());
    this.brandInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.search();
      }
    });
    const searchBtn = row.createEl('button', { cls: 'mod-cta', text: 'Search' });
    searchBtn.addEventListener('click', () => this.search());
    const custom = row.createEl('button', { text: 'Custom food' });
    custom.title = 'Enter a food from its nutrition label';
    custom.addEventListener('click', () => this.addCustom());
    if (this.allowCombo) {
      const combo = row.createEl('button', { text: 'New combo' });
      combo.title = 'Save several foods as one, such as your usual breakfast or a recipe';
      combo.addEventListener('click', () => {
        this.close();
        new ComboModal(this.plugin, { onSave: (food) => this.onChoose(food) }).open();
      });
    }

    this.status = contentEl.createDiv({ cls: 'cal-track-status' });
    this.list = contentEl.createDiv({ cls: 'cal-track-results' });

    this.renderLocal();
    this.plugin.getMyFoods().then((foods) => {
      this.mine = foods;
      if (this.list) this.renderLocal();
    });
    if (this.query.trim().length >= 2) this.search();
    window.setTimeout(() => this.input.focus(), 0);
  }

  onClose() {
    window.clearTimeout(this.timer);
    this.searchSeq++;
    this.contentEl.empty();
  }

  // Typing filters My foods and Recent only. Online searches run on Enter or
  // the Search button: Open Food Facts allows 10 searches a minute and asks
  // apps not to search as you type, and USDA's DEMO_KEY allows about 10 an hour.
  onType() {
    window.clearTimeout(this.timer);
    this.searchSeq++; // results for the old text no longer apply
    this.results = [];
    this.more = [];
    this.renderLocal();
    const q = this.input.value.trim();
    const brand = this.brandInput.value.trim();
    const { useUsda, useOff } = this.plugin.settings;
    // A complete UPC-A / EAN-13 is a single product lookup, not a search, so
    // it runs as soon as the number is in.
    if (!brand && /^\d{12,13}$/.test(q.replace(/[\s-]/g, ''))) {
      this.timer = window.setTimeout(() => this.search(), 300);
      return;
    }
    let hint = '';
    if ((q.length >= 2 || brand.length >= 2) && (useUsda || useOff))
      hint =
        !brand && asBarcode(q)
          ? 'Press Enter to look up this barcode.'
          : 'Press Enter to search online.';
    this.status.setText(hint);
  }

  // My foods first (all matches), then recently looked-up foods that aren't
  // also in My foods.
  renderLocal() {
    this.list.empty();
    const q = this.input.value.trim().toLowerCase();
    const brand = this.brandInput.value.trim().toLowerCase();
    const words = q.split(/\s+/).filter(Boolean);
    /** @param {Food} f */
    const match = (f) =>
      words.every((w) => displayName(f).toLowerCase().includes(w)) &&
      (!brand || f.brand.toLowerCase().includes(brand));
    const mine = this.mine.filter(match);
    const mineKeys = new Set(this.mine.map((f) => displayName(f).toLowerCase()));
    const recent = this.plugin
      .savedFoods()
      .filter((f) => match(f) && !mineKeys.has(displayName(f).toLowerCase()))
      .slice(0, q ? 6 : 10);
    if (mine.length) {
      this.list.createDiv({ cls: 'cal-track-section', text: 'My foods' });
      for (const f of mine) this.renderItem(f);
    }
    if (recent.length) {
      this.list.createDiv({ cls: 'cal-track-section', text: 'Recent' });
      for (const f of recent) this.renderItem(f);
    }
    this.renderResults();
  }

  // A new search starts at page 1; "More results" adds the next page from
  // the sources that have one.
  async search(nextPage = false) {
    window.clearTimeout(this.timer);
    const q = this.input.value.trim();
    const brand = this.brandInput.value.trim();
    if (q.length < 2 && brand.length < 2) {
      this.status.setText('');
      return;
    }
    const s = this.plugin.settings;
    if (!s.useUsda && !s.useOff) {
      this.status.setText('Both online databases are off in settings — only your foods are shown.');
      return;
    }
    const page = nextPage ? this.page + 1 : 1;
    const sources = nextPage ? this.more : undefined;
    const seq = ++this.searchSeq;
    if (nextPage) this.moreBtn?.setText('Loading…');
    else this.status.setText(!brand && asBarcode(q) ? 'Looking up barcode…' : 'Searching…');
    const { foods, errors, barcode, more } = await this.plugin.lookupFoods(q, {
      page,
      brand,
      sources,
    });
    if (seq !== this.searchSeq) return; // superseded by newer typing / search, or closed
    this.page = page;
    this.more = more;
    const seen = new Set(nextPage ? this.results.map((f) => f.id) : []);
    this.results = [...(nextPage ? this.results : []), ...foods.filter((f) => !seen.has(f.id))];
    this.resultsBarcode = barcode;
    const top = this.list.scrollTop;
    this.renderLocal();
    if (nextPage) this.list.scrollTop = top;
    if (barcode && !foods.length) {
      this.status.setText('');
      this.renderBarcodeMiss(barcode, errors);
      return;
    }
    const none = this.results.length ? '' : 'No matches.';
    this.status.setText(errors.length ? errors.join(' · ') : none);
  }

  renderResults() {
    this.moreBtn = undefined;
    if (!this.results.length) return;
    this.list.createDiv({
      cls: 'cal-track-section',
      text: this.resultsBarcode ? `Barcode ${this.resultsBarcode}` : 'Search results',
    });
    for (const f of this.results) this.renderItem(f);
    if (this.more.length) {
      const btn = this.list.createEl('button', { cls: 'cal-track-more', text: 'More results' });
      btn.addEventListener('click', () => this.search(true));
      this.moreBtn = btn;
    }
  }

  // A barcode with no product: say plainly what was checked, what couldn't
  // be (and why), and offer to enter the food from its label.
  /**
   * @param {string} barcode
   * @param {string[]} errors
   */
  renderBarcodeMiss(barcode, errors) {
    const { useUsda, useOff } = this.plugin.settings;
    const enabled = [useUsda && 'USDA', useOff && 'Open Food Facts'].filter(Boolean);
    const failed = enabled.filter((src) => errors.some((e) => e.startsWith(`${src}:`)));
    const checked = enabled.filter((src) => !failed.includes(src));

    const box = this.list.createDiv({ cls: 'cal-track-miss' });
    this.list.prepend(box); // above My foods / Recent
    box.createDiv({
      cls: 'cal-track-miss-title',
      text: checked.length
        ? `No product found for barcode ${barcode}`
        : `Couldn't look up barcode ${barcode}`,
    });
    if (checked.length) box.createDiv({ text: `Not in ${checked.join(' or ')}.` });
    for (const e of errors) box.createDiv({ cls: 'cal-track-miss-error', text: e });
    box.createDiv({
      text: checked.length
        ? 'Check the number, or add the food from its nutrition label.'
        : 'Try again in a few minutes, or add the food from its nutrition label.',
    });
    const add = box.createEl('button', { cls: 'mod-cta', text: 'Add from label' });
    add.addEventListener('click', () => this.addCustom());
  }

  // A barcode isn't a food name, so the label form starts blank for one.
  addCustom() {
    const typed = this.input.value.trim();
    this.close();
    new CustomFoodModal(this.plugin, {
      name: asBarcode(typed) ? '' : typed,
      onSave: (food) => this.onChoose(food),
    }).open();
  }

  /** @param {Food} food */
  renderItem(food) {
    const item = this.list.createDiv({ cls: 'cal-track-item' });
    const main = item.createDiv({ cls: 'cal-track-item-main' });
    main.createSpan({ cls: 'cal-track-item-name', text: food.name });
    if (food.brand) main.createSpan({ cls: 'cal-track-item-brand', text: food.brand });
    const meta = item.createDiv({ cls: 'cal-track-item-meta' });
    const kcal = formatNumber(food.per100g.kcal, 0);
    meta.createSpan({ text: food.noMass ? `${kcal} kcal / serving` : `${kcal} kcal / 100 g` });
    meta.createSpan({
      cls: 'cal-track-badge',
      text: food.ingredients?.length ? 'Combo' : SOURCE_LABELS[food.source] || food.source,
    });
    item.addEventListener('click', () => this.choose(food));
  }

  /** @param {Food} food */
  async choose(food) {
    // Search hits without household portions only offer g/oz; the full record
    // usually has "1 medium", "1 cup", etc. getFullPortions() is a no-op for
    // anything that doesn't need it, so only show a status message when this
    // will actually hit the network (not cached from a previous lookup).
    const willFetch =
      food.source === 'usda' &&
      food.portions.length === 0 &&
      !this.plugin.portionCache.get(food.id);
    if (willFetch) this.status.setText('Loading portions…');
    const portions = await this.plugin.getFullPortions(food);
    const chosen = portions.length ? { ...food, portions } : food;
    this.close();
    this.onChoose(chosen);
  }
}

class PortionModal extends CalTrackModal {
  /**
   * @param {CalTrackPlugin} plugin
   * @param {Food} food
   * @param {PortionOptions} opts
   */
  constructor(plugin, food, opts) {
    const {
      qty = 1,
      unit,
      meal = '',
      meals = [],
      submitText = 'Add',
      onSubmit,
      onChangeFood,
    } = opts;
    super(plugin.app);
    this.plugin = plugin;
    this.opts = opts;
    this.food = food;
    /** @type {number | string | null} as typed */
    this.qty = qty;
    // Match the setting's spelling ("breakfast" typed by hand → "Breakfast"), and
    // keep a meal that's no longer in the setting so editing a food doesn't drop it.
    const known = meal && meals.find((m) => m.toLowerCase() === meal.toLowerCase());
    this.meal = known || meal;
    this.meals = meal && !known ? [...meals, meal] : meals;
    this.units = unitsFor(food);
    const wanted = normalizeUnit(unit);
    this.unit = this.units.includes(wanted) ? wanted : this.units[0];
    this.submitText = submitText;
    this.onSubmit = onSubmit;
    this.onChangeFood = onChangeFood;
  }

  onOpen() {
    const { contentEl } = this;
    this.titleEl.setText(displayName(this.food));
    contentEl.addClass('cal-track-portion');

    const row = contentEl.createDiv({ cls: 'cal-track-portion-row' });
    const qty = row.createEl('input', { type: 'number', value: String(this.qty) });
    qty.setAttr('step', 'any');
    qty.setAttr('min', '0');
    qty.setAttr('inputmode', 'decimal');
    qty.addEventListener('input', () => {
      this.qty = qty.value;
      this.update();
    });
    qty.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.submit();
      }
    });

    const select = row.createEl('select', { cls: 'dropdown' });
    for (const u of this.units) select.createEl('option', { value: u, text: u });
    select.value = this.unit;
    select.addEventListener('change', () => {
      this.unit = select.value;
      this.update();
    });

    this.select = select;
    if (this.meals.length) {
      const mealSelect = row.createEl('select', { cls: 'dropdown cal-track-meal' });
      mealSelect.createEl('option', { value: '', text: 'No meal' });
      for (const m of this.meals) mealSelect.createEl('option', { value: m, text: m });
      mealSelect.value = this.meal;
      mealSelect.addEventListener('change', () => {
        this.meal = mealSelect.value;
      });
    }
    this.preview = contentEl.createDiv({ cls: 'cal-track-preview' });
    this.renderSaveRow(contentEl);

    const buttons = contentEl.createDiv({ cls: 'modal-button-container' });
    if (this.onChangeFood) {
      buttons.createEl('button', { text: 'Different food…' }).addEventListener('click', () => {
        this.close();
        this.onChangeFood();
      });
    }
    this.submitBtn = buttons.createEl('button', { cls: 'mod-cta', text: this.submitText });
    this.submitBtn.addEventListener('click', () => this.submit());

    this.update();
    window.setTimeout(() => qty.select(), 0);
  }

  onClose() {
    this.contentEl.empty();
  }

  // "Save as portion…" stores the current amount under a name ("my bowl")
  // on this food in My foods; "Save to My foods" keeps an online food there.
  /** @param {HTMLElement} contentEl */
  renderSaveRow(contentEl) {
    const wrap = contentEl.createDiv({ cls: 'cal-track-save' });
    const links = wrap.createDiv({ cls: 'cal-track-save-links' });
    const form = wrap.createDiv({ cls: 'cal-track-save-form' });
    form.hide();

    const portionBtn = links.createEl('button', {
      cls: 'cal-track-link',
      text: 'Save as portion…',
    });
    portionBtn.title = 'Name this amount (e.g. "my bowl") so you can pick it as a unit next time';
    portionBtn.addEventListener('click', () => {
      form.show();
      name.focus();
    });
    if (this.food.ingredients?.length) {
      const editBtn = links.createEl('button', { cls: 'cal-track-link', text: 'Edit combo…' });
      editBtn.addEventListener('click', () => {
        this.close();
        new ComboModal(this.plugin, {
          combo: this.food,
          // Back to this picker, for the edited combo.
          onSave: (food) => this.plugin.askPortion(food, this.opts),
        }).open();
      });
    }
    if (this.food.source !== 'local') {
      const keepBtn = links.createEl('button', { cls: 'cal-track-link', text: 'Save to my foods' });
      keepBtn.addEventListener('click', async () => {
        await this.adoptSaved(await this.plugin.saveMyFood(this.food));
        keepBtn.remove();
        new Notice(`Saved ${displayName(this.food)} to my foods`);
      });
    }

    const name = form.createEl('input', {
      type: 'text',
      placeholder: 'Portion name, e.g. my bowl',
    });
    const save = form.createEl('button', { cls: 'mod-cta', text: 'Save' });
    const doSave = async () => {
      const label = name.value.trim();
      const updated = label && withPortion(this.food, label, this.qty, this.unit);
      if (!updated) {
        new Notice('Enter a name and a quantity first.');
        return;
      }
      await this.adoptSaved(await this.plugin.saveMyFood(updated));
      this.qty = 1;
      this.unit = normalizeUnit(label);
      this.refreshUnits();
      name.value = '';
      form.hide();
      new Notice(`Saved "${this.unit}" for ${displayName(this.food)}`);
    };
    save.addEventListener('click', doSave);
    name.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        doSave();
      }
    });
  }

  // Switch to the My foods copy so later saves update that row.
  /** @param {Food | null} saved */
  async adoptSaved(saved) {
    if (saved) this.food = saved;
    this.units = unitsFor(this.food);
  }

  refreshUnits() {
    this.select.empty();
    for (const u of this.units) this.select.createEl('option', { value: u, text: u });
    this.select.value = this.units.includes(this.unit) ? this.unit : this.units[0];
    this.unit = this.select.value;
    const qty = this.contentEl.querySelector('.cal-track-portion-row input');
    if (qty) qty.value = String(this.qty);
    this.update();
  }

  compute() {
    const grams = toGrams(this.food, this.qty, this.unit);
    return { grams, nutrients: nutrientsFor(this.food, grams) };
  }

  update() {
    const { grams, nutrients } = this.compute();
    const ok = grams !== null && Number(this.qty) > 0;
    this.preview.setText(
      ok ? summarize(nutrients, this.food.noMass ? null : grams) : 'Enter a quantity',
    );
    this.submitBtn.disabled = !ok;
  }

  submit() {
    const { grams, nutrients } = this.compute();
    if (grams === null || !(Number(this.qty) > 0)) return;
    this.close();
    this.onSubmit({
      qty: Number(this.qty),
      unit: this.unit,
      meal: this.meal,
      grams,
      nutrients,
      food: this.food,
    });
  }
}

/** @typedef {'name' | 'servingAmount' | 'servingUnit' | 'servingGrams' | Macro} LabelField */

class CustomFoodModal extends CalTrackModal {
  /**
   * @param {CalTrackPlugin} plugin
   * @param {{ name?: string, onSave: (food: Food) => unknown }} options
   */
  constructor(plugin, { name = '', onSave }) {
    super(plugin.app);
    this.plugin = plugin;
    /** @type {Partial<Record<LabelField, string>>} the form, as typed */
    this.values = { name, servingAmount: '1', servingUnit: 'serving', servingGrams: '' };
    this.onSave = onSave;
  }

  onOpen() {
    const { contentEl } = this;
    this.titleEl.setText('Custom food');
    contentEl.createEl('p', {
      cls: 'setting-item-description',
      text: 'Copy the numbers from the nutrition label. Saved to my foods for next time.',
    });

    /**
     * @param {string} name
     * @param {LabelField} key
     * @param {{ desc?: string, placeholder?: string, number?: boolean }} [opts]
     */
    const field = (name, key, opts = {}) =>
      new Setting(contentEl)
        .setName(name)
        .setDesc(opts.desc || '')
        .addText((t) => {
          if (opts.number) {
            t.inputEl.type = 'number';
            t.inputEl.setAttr('step', 'any');
            t.inputEl.setAttr('inputmode', 'decimal');
          }
          t.setPlaceholder(opts.placeholder || '')
            .setValue(this.values[key] || '')
            .onChange((v) => {
              this.values[key] = v;
            });
        });

    field('Name', 'name', { placeholder: 'Protein bar' });
    field('Serving amount', 'servingAmount', { number: true });
    field('Serving unit', 'servingUnit', { placeholder: 'serving, bar, g, cup…' });
    field('Serving weight (g)', 'servingGrams', {
      number: true,
      desc: 'Optional, but lets you log it in grams or ounces too.',
    });
    field('Calories (kcal)', 'kcal', { number: true });
    field('Protein (g)', 'protein', { number: true });
    field('Carbs (g)', 'carbs', { number: true });
    field('Fat (g)', 'fat', { number: true });

    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText('Save')
        .setCta()
        .onClick(() => {
          const v = this.values;
          if (
            !v.name?.trim() ||
            v.kcal === undefined ||
            v.kcal === '' ||
            !Number.isFinite(Number(v.kcal))
          ) {
            new Notice('A name and calories are required.');
            return;
          }
          this.close();
          this.plugin.saveMyFood(makeCustomFood(v)).then((food) => this.onSave(food));
        }),
    );
  }

  onClose() {
    this.contentEl.empty();
  }
}

// Suggests maintenance calories from the last few weeks of the log and
// activity notes (see maintenance.js), with an optional weight change.
class MaintenanceModal extends CalTrackModal {
  /**
   * @param {CalTrackPlugin} plugin
   * @param {(kcal: number) => unknown} onUse
   */
  constructor(plugin, onUse) {
    super(plugin.app);
    this.plugin = plugin;
    this.onUse = onUse;
    this.weightChange = 0;
    /** @type {'kg' | 'lb'} */
    this.unit = 'kg';
    /** @type {import('./maintenance.js').LoggedDay[]} */
    this.days = [];
  }

  async onOpen() {
    const { contentEl } = this;
    this.titleEl.setText('Suggest maintenance calories');
    contentEl.createEl('p', {
      cls: 'setting-item-description',
      text:
        `From the last ${WINDOW_DAYS} days: what you ate a day on average, less the active calories of ` +
        'logged workouts. Only days with food logged count.',
    });
    new Setting(contentEl)
      .setName(`Weight change over the last ${WINDOW_DAYS} days`)
      .setDesc('Negative for weight lost. Leave at 0 if your weight held steady.')
      .addText((t) => {
        t.inputEl.type = 'number';
        t.inputEl.setAttr('step', 'any');
        t.inputEl.setAttr('inputmode', 'decimal');
        t.setValue('0').onChange((v) => {
          const n = Number(v);
          this.weightChange = Number.isFinite(n) ? n : 0;
          this.show();
        });
      })
      .addDropdown((d) =>
        d
          .addOptions({ kg: 'kg', lb: 'lb' })
          .setValue(this.unit)
          .onChange((v) => {
            this.unit = v === 'lb' ? 'lb' : 'kg';
            this.show();
          }),
      );
    this.resultEl = contentEl.createDiv({ cls: 'cal-track-preview' });
    contentEl.createEl('p', {
      cls: 'setting-item-description',
      text:
        "Days you only logged part of, and workouts without calorie estimates, make this too low. It's a starting " +
        'point: check it against your weight over the next few weeks.',
    });
    new Setting(contentEl).addButton((b) => {
      this.useButton = b;
      b.setButtonText('Use this')
        .setCta()
        .onClick(() => {
          const e = this.estimate();
          if (!e) return;
          this.close();
          this.onUse(e.maintenance);
        });
    });
    this.resultEl.setText('Reading your log…');
    this.days = await this.plugin.recentLoggedDays();
    this.show();
  }

  estimate() {
    return estimateMaintenance(this.days, { weightChange: this.weightChange, unit: this.unit });
  }

  show() {
    if (!this.resultEl) return;
    const e = this.estimate();
    this.useButton?.setDisabled(!e);
    this.resultEl.empty();
    if (!e) {
      this.resultEl.setText(
        `${this.days.length} of the last ${WINDOW_DAYS} days have food logged; at least ${MIN_DAYS} are needed.`,
      );
      return;
    }
    const line = (/** @type {string} */ text) => this.resultEl?.createDiv({ text });
    line(`${e.days} days logged`);
    line(`Eaten: ${formatNumber(e.intake, 0)} kcal a day`);
    line(`Active (workouts): ${formatNumber(e.active, 0)} kcal a day`);
    if (e.adjust)
      line(`Weight change: ${e.adjust > 0 ? '+' : ''}${formatNumber(e.adjust, 0)} kcal a day`);
    this.resultEl.createDiv({
      cls: 'cal-track-suggested',
      text: `Suggested: ${formatNumber(e.maintenance, 0)} kcal`,
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

// Several foods saved as one My foods entry: your usual breakfast, or a recipe
// that makes several servings. Logged as a single row (see combo.js).
/** @typedef {{ food: Food, qty: number, unit: string, grams: number, nutrients: Nutrients }} FoundItem */
/** @typedef {FoundItem | { missing: Ingredient }} ComboItem */

/**
 * @param {ComboItem} it
 * @returns {it is FoundItem}
 */
const isFound = (it) => !('missing' in it);

class ComboModal extends CalTrackModal {
  /**
   * @param {CalTrackPlugin} plugin
   * @param {{ combo?: Food | null, onSave?: (food: Food) => unknown }} options
   */
  constructor(plugin, { combo = null, onSave }) {
    super(plugin.app);
    this.plugin = plugin;
    this.original = combo;
    this.name = combo?.name ?? '';
    this.servings = combo?.servings ?? 1;
    // { food, qty, unit, grams, nutrients }, or { missing: { name, qty, unit } }
    // for an ingredient that can't be found any more.
    /** @type {ComboItem[]} */
    this.items = [];
    this.onSave = onSave;
  }

  async onOpen() {
    const { contentEl } = this;
    this.titleEl.setText(this.original ? 'Edit combo' : 'New combo');
    contentEl.addClass('cal-track-combo');
    contentEl.createEl('p', {
      cls: 'setting-item-description',
      text: "Several foods saved as one. It's added to my foods and logged as a single row.",
    });

    new Setting(contentEl).setName('Name').addText((t) =>
      t
        .setPlaceholder('My usual breakfast')
        .setValue(this.name)
        .onChange((v) => {
          this.name = v;
        }),
    );
    new Setting(contentEl)
      .setName('Servings')
      .setDesc(
        'How many servings this makes: 1 for a single meal, or more for a recipe, like 6 for a pot of chili.',
      )
      .addText((t) => {
        t.inputEl.type = 'number';
        t.inputEl.setAttr('min', '1');
        t.inputEl.setAttr('step', 'any');
        t.setValue(String(this.servings)).onChange((v) => {
          this.servings = Number(v);
          this.renderTotals();
        });
      });

    this.listEl = contentEl.createDiv({ cls: 'cal-track-combo-items' });
    const add = contentEl.createEl('button', { text: 'Add food' });
    add.addEventListener('click', () => this.pick());
    this.totalsEl = contentEl.createDiv({ cls: 'cal-track-preview' });

    const buttons = contentEl.createDiv({ cls: 'modal-button-container' });
    buttons
      .createEl('button', { cls: 'mod-cta', text: 'Save' })
      .addEventListener('click', () => this.save());

    if (this.original) await this.loadIngredients();
    this.render();
  }

  onClose() {
    this.contentEl.empty();
  }

  /**
   * @param {Food} food
   * @param {number} qty
   * @param {string} unit
   * @param {number} grams
   * @returns {ComboItem}
   */
  item(food, qty, unit, grams) {
    return { food, qty, unit, grams, nutrients: nutrientsFor(food, grams) };
  }

  async loadIngredients() {
    for (const ing of this.original.ingredients) {
      const food = await this.plugin.findFood(ing.name);
      const grams = food ? toGrams(food, ing.qty, ing.unit) : null;
      this.items.push(grams > 0 ? this.item(food, ing.qty, ing.unit, grams) : { missing: ing });
    }
  }

  // Add a food (index undefined), or replace the one at index.
  /**
   * @param {number} [index]
   * @param {string} [query]
   */
  pick(index, query) {
    this.plugin.pickFood({
      query,
      allowCombo: false,
      onFood: (food) => this.askAmount(food, index),
    });
  }

  /**
   * @param {Food} food
   * @param {number} [index]
   * @param {{ qty: number, unit: string }} [current]
   */
  askAmount(food, index, current) {
    this.plugin.askPortion(food, {
      qty: current?.qty,
      unit: current?.unit,
      submitText: index === undefined ? 'Add' : 'Update',
      onSubmit: (p) => {
        const item = this.item(food, p.qty, p.unit, p.grams);
        if (index === undefined) this.items.push(item);
        else this.items[index] = item;
        this.render();
      },
    });
  }

  render() {
    this.listEl.empty();
    if (!this.items.length) {
      this.listEl.createDiv({ cls: 'cal-track-empty', text: 'No foods yet.' });
    }
    this.items.forEach((it, i) => {
      const row = this.listEl.createDiv({ cls: 'cal-track-combo-item' });
      const main = row.createDiv({ cls: 'cal-track-item-main' });
      if (!isFound(it)) {
        main.createSpan({ text: it.missing.name });
        main.createSpan({
          cls: 'cal-track-miss-error',
          text: `${formatNumber(it.missing.qty, 2)} ${it.missing.unit} — not found, look it up again`,
        });
        iconButton(row, 'search', 'Look up again', () => this.pick(i, it.missing.name));
      } else {
        main.createSpan({ text: displayName(it.food) });
        main.createSpan({
          cls: 'cal-track-item-brand',
          text: `${formatNumber(it.qty, 2)} ${it.unit} · ${formatNumber(it.nutrients.kcal, 0)} kcal`,
        });
        iconButton(row, 'pencil', 'Change amount', () => this.askAmount(it.food, i, it));
      }
      iconButton(row, 'trash', 'Remove', () => {
        this.items.splice(i, 1);
        this.render();
      });
    });
    this.renderTotals();
  }

  combo() {
    const found = this.items.filter(isFound);
    return makeCombo({
      name: this.name.trim() || 'Combo',
      items: found.map((it) => ({ ...it, name: displayName(it.food) })),
      servings: this.servings,
    });
  }

  renderTotals() {
    const food = this.combo();
    if (!food) {
      this.totalsEl.setText('');
      return;
    }
    const grams = toGrams(food, 1, 'serving');
    const text = summarize(nutrientsFor(food, grams), food.noMass ? null : grams);
    this.totalsEl.setText(food.servings !== 1 ? `Per serving: ${text}` : text);
  }

  async save() {
    const name = this.name.trim();
    if (!name) {
      new Notice('Give the combo a name.');
      return;
    }
    if (!this.items.every(isFound)) {
      new Notice("Look up or remove the foods that weren't found first.");
      return;
    }
    const food = this.combo();
    if (!food) {
      new Notice('Add at least one food with calories.');
      return;
    }
    const key = name.toLowerCase();
    const renamed = this.original && this.original.name.toLowerCase() !== key;
    if (!this.original || renamed) {
      const mine = await this.plugin.getMyFoods();
      if (mine.some((f) => displayName(f).toLowerCase() === key)) {
        new Notice(`My foods already has "${name}". Pick another name.`);
        return;
      }
    }
    this.close();
    if (renamed) await this.plugin.removeMyFood(this.original.name);
    const saved = await this.plugin.saveMyFood(food);
    new Notice(`Saved ${name} to my foods`);
    this.onSave?.(saved);
  }
}

// ─── Daily log block ──────────────────────────────────────────────────────────

/** @type {Record<Macro, string>} */
const LABELS = { kcal: 'kcal', protein: 'Protein', carbs: 'Carbs', fat: 'Fat' };

/**
 * @param {HTMLElement} parent
 * @param {string} icon
 * @param {string} label
 * @param {() => unknown} onClick
 */
function iconButton(parent, icon, label, onClick) {
  const b = parent.createEl('button', {
    cls: 'clickable-icon cal-track-icon',
    attr: { 'aria-label': label },
  });
  setIcon(b, icon);
  b.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  return b;
}

// A ```cal-track``` block in a daily note: that day's rows from the food log,
// with totals, re-rendered whenever the log changes.
class DailyLogView extends MarkdownRenderChild {
  /**
   * @param {CalTrackPlugin} plugin
   * @param {HTMLElement} el
   * @param {string} date
   */
  constructor(plugin, el, date) {
    super(el);
    this.plugin = plugin;
    this.date = date; // YYYY-MM-DD
    this.seq = 0;
  }

  onload() {
    this.plugin.views.add(this);
    this.render();
  }

  onunload() {
    this.plugin.views.delete(this);
  }

  async render() {
    const seq = ++this.seq;
    const entries = entriesFor(await this.plugin.getLog(), this.date);
    const guidance = await this.plugin.dayGuidance(this.date);
    if (seq !== this.seq) return; // a newer render started while this one read the log
    const { macros, dailyGoal, maintenanceGoal, exercise: showExercise } = this.plugin.settings;
    const { goal, maintain } = goalFor(dailyGoal, maintenanceGoal, guidance);
    /** @type {Macro[]} */
    const keys = macros ? ['kcal', 'protein', 'carbs', 'fat'] : ['kcal'];
    const el = this.containerEl;
    el.empty();
    el.addClass('cal-track-log');

    const table = el.createEl('table');
    const head = table.createEl('thead').createEl('tr');
    head.createEl('th', { text: 'Food' });
    head.createEl('th', { text: 'Qty' });
    for (const k of keys) head.createEl('th', { text: LABELS[k], cls: 'cal-track-num' });
    head.createEl('th');

    const body = table.createEl('tbody');
    const meals = this.plugin.mealList();
    // Grouped under meal headings with subtotals once any food has a meal.
    const groups = entries.some((e) => e.meal)
      ? groupByMeal(entries, meals)
      : [{ meal: null, entries }];
    for (const group of groups) {
      if (group.meal !== null) this.renderMealRow(body, group, keys, meals);
      for (const e of group.entries) this.renderEntry(body, e, keys);
    }
    if (!entries.length) {
      body.createEl('tr').createEl('td', {
        text: 'Nothing logged yet.',
        cls: 'cal-track-empty',
        attr: { colspan: keys.length + 3 },
      });
    }

    const foot = table.createEl('tfoot');
    const sum = totals(entries);
    /**
     * @param {string} label
     * @param {Partial<Record<Macro, string>>} values
     */
    const summary = (label, values) => {
      const tr = foot.createEl('tr');
      tr.createEl('th', { text: label });
      tr.createEl('td');
      for (const k of keys) tr.createEl('td', { text: values[k] ?? '', cls: 'cal-track-num' });
      tr.createEl('td');
    };
    summary(
      'Total',
      Object.fromEntries(keys.map((k) => [k, formatNumber(sum[k] ?? 0, DECIMALS[k])])),
    );
    const exercise = showExercise ? this.plugin.exerciseFor(this.date) : null;
    if (exercise?.activities.length) {
      this.renderExerciseRow(foot, exercise, keys);
      // What you ate less what exercise added: the day's net intake.
      summary('Net', { kcal: formatNumber((sum.kcal ?? 0) - exercise.active, 0) });
    }
    if (goal > 0) {
      summary(maintain ? 'Goal (maintain)' : 'Goal', { kcal: String(goal) });
      summary('Remaining', {
        kcal: formatNumber(goal - (sum.kcal ?? 0) + (exercise?.active ?? 0), 0),
      });
    }
    for (const note of guidance?.notes ?? [])
      el.createDiv({ cls: 'cal-track-guidance', text: note });

    const add = el.createEl('button', { text: 'Add food', cls: 'cal-track-add' });
    setIcon(add.createSpan({ cls: 'cal-track-add-icon' }), 'plus');
    add.addEventListener('click', () => this.plugin.addFood(this.date));
  }

  // Calories burned, with the active part (what's added back to Remaining)
  // and which activities they're from.
  /**
   * @param {HTMLElement} foot
   * @param {import('./exercise.js').Exercise} exercise
   * @param {Macro[]} keys
   */
  renderExerciseRow(foot, { kcal, active, activities }, keys) {
    const tr = foot.createEl('tr', { cls: 'cal-track-exercise-row' });
    tr.createEl('th', { text: 'Exercise' });
    tr.createEl('td', {
      text: activities.length === 1 ? activities[0].name : `${activities.length} activities`,
      cls: 'cal-track-exercise-names',
      attr: { title: activities.map((a) => a.name).join('\n') },
    });
    const cell = tr.createEl('td', { text: formatNumber(kcal, 0), cls: 'cal-track-num' });
    cell.createSpan({
      text: ` (${formatNumber(active, 0)} active)`,
      cls: 'cal-track-exercise-active',
    });
    for (let i = 1; i < keys.length; i++) tr.createEl('td');
    tr.createEl('td');
  }

  /**
   * @param {HTMLElement} body
   * @param {{ meal: string, entries: LogEntry[] }} group
   * @param {Macro[]} keys
   * @param {string[]} meals
   */
  renderMealRow(body, { meal, entries }, keys, meals) {
    const tr = body.createEl('tr', { cls: 'cal-track-meal-row' });
    tr.createEl('th', { text: meal || 'No meal', attr: { colspan: 2 } });
    const sum = totals(entries);
    for (const k of keys)
      tr.createEl('td', { text: formatNumber(sum[k] ?? 0, DECIMALS[k]), cls: 'cal-track-num' });
    const actions = tr.createEl('td', { cls: 'cal-track-actions' });
    if (meal && meals.includes(meal))
      iconButton(actions, 'plus', `Add to ${meal}`, () => this.plugin.addFood(this.date, meal));
  }

  /**
   * @param {HTMLElement} body
   * @param {LogEntry} e
   * @param {Macro[]} keys
   */
  renderEntry(body, e, keys) {
    const tr = body.createEl('tr');
    tr.createEl('td', { text: e.food });
    tr.createEl('td', { text: `${formatNumber(e.qty, 2)} ${e.unit}`.trim() });
    for (const k of keys)
      tr.createEl('td', { text: formatNumber(e[k], DECIMALS[k]), cls: 'cal-track-num' });
    const actions = tr.createEl('td', { cls: 'cal-track-actions' });
    iconButton(actions, 'pencil', 'Adjust', () => this.plugin.adjustEntry(e));
    iconButton(actions, 'trash', 'Remove', () => this.plugin.removeLogEntry(e));
  }
}

/**
 * @param {HTMLElement} el
 * @param {string} text
 */
function blockMessage(el, text) {
  el.createDiv({ cls: 'cal-track-log cal-track-empty', text });
}

// ─── Plugin ───────────────────────────────────────────────────────────────────

class CalTrackPlugin extends Plugin {
  /** @type {Settings} */
  settings = { ...DEFAULT_SETTINGS };
  // Looked-up foods by lowercased display name, and the most recent keys.
  /** @type {Record<string, Food>} */
  foods = {};
  /** @type {string[]} */
  recent = [];
  // Parsed My foods note and food log; null until read, or after a change.
  /** @type {Food[] | null} */
  myFoods = null;
  /** @type {LogEntry[] | null} */
  log = null;
  // In-memory only — cleared on reload. They only ever save a network
  // call, never hold data of their own, so nothing is lost by that.
  /** @type {TTLCache<SearchResult>} */
  searchCache = new TTLCache({ ttlMs: 10 * 60 * 1000, maxEntries: 60 });
  /** @type {TTLCache<import('./types').Portion[]>} */
  portionCache = new TTLCache({ ttlMs: 60 * 60 * 1000, maxEntries: 60 });
  /** @type {Record<string, number>} */
  rateLimitCooldowns = {};
  /** @type {Set<DailyLogView>} */
  views = new Set();
  // Activity notes counted as exercise, so their deletion or renaming
  // updates the daily logs that showed them.
  /** @type {Set<string>} */
  exercisePaths = new Set();

  async onload() {
    await this.loadAll();
    this.addSettingTab(new CalTrackSettingTab(this.app, this));

    // From the command or ribbon, logging ends on today's note so you see it.
    this.addRibbonIcon('utensils', 'Add food to today', () =>
      this.addFood(today(), undefined, { open: true }),
    );

    this.addCommand({
      id: 'add-food',
      name: 'Add food to today',
      icon: 'utensils',
      callback: () => this.addFood(today(), undefined, { open: true }),
    });

    this.addCommand({
      id: 'open-today',
      name: "Open today's food log",
      icon: 'calendar',
      callback: () => this.openDailyNote(today()),
    });

    this.addCommand({
      id: 'new-combo',
      name: 'New combo (several foods as one)',
      callback: () => new ComboModal(this, {}).open(),
    });

    this.addCommand({
      id: 'open-my-foods',
      name: 'Open my foods',
      callback: () => this.openMyFoods(),
    });

    // The block's date: a `date: YYYY-MM-DD` line in it, else the daily note it's in.
    this.registerMarkdownCodeBlockProcessor('cal-track', (source, el, ctx) => {
      const given = source.match(/^\s*date:\s*(\S+)/m)?.[1];
      let date = given ? moment(given, DATE_KEY, true) : null;
      if (!date) {
        const config = this.dailyConfig();
        if (!config) {
          blockMessage(
            el,
            "Cal Track: turn on daily notes (Periodic Notes or Obsidian's Daily notes) to see this day's food log.",
          );
          return;
        }
        date = dateOfNote(config, ctx.sourcePath, (text, format) => moment(text, format, true));
      }
      if (!date?.isValid()) {
        blockMessage(
          el,
          'Cal Track: this block shows a day\'s food log. Put it in a daily note, or add a line like "date: 2026-10-15".',
        );
        return;
      }
      ctx.addChild(new DailyLogView(this, el, date.format(DATE_KEY)));
    });

    // Hand edits to My foods take effect on the next search; changes to the
    // food log (hand edits, sync) show up in every open daily log right away.
    /**
     * @param {import('obsidian').TAbstractFile} file
     * @param {string} [oldPath]
     */
    const onChange = (file, oldPath) => {
      const paths = [file?.path, oldPath];
      if (paths.includes(this.foodsPath())) this.myFoods = null;
      if (paths.includes(this.logPath())) this.logChanged();
    };
    this.registerEvent(this.app.vault.on('modify', onChange));
    this.registerEvent(this.app.vault.on('delete', onChange));
    this.registerEvent(this.app.vault.on('create', onChange));
    this.registerEvent(this.app.vault.on('rename', onChange));

    // Activity notes (e.g. new imports, or edited calories) update the
    // Exercise row of every open daily log.
    this.registerEvent(
      this.app.metadataCache.on('changed', (file, _data, cache) => {
        if (calorieEstimate(cache.frontmatter) || this.exercisePaths.has(file.path))
          this.logChanged();
      }),
    );
    /**
     * @param {import('obsidian').TAbstractFile} file
     * @param {string} [oldPath]
     */
    const onActivityGone = (file, oldPath) => {
      if (this.exercisePaths.has(file.path) || (oldPath && this.exercisePaths.has(oldPath)))
        this.logChanged();
    };
    this.registerEvent(this.app.vault.on('delete', onActivityGone));
    this.registerEvent(this.app.vault.on('rename', onActivityGone));

    // A plugin whose day guidance changed (see guidance.js) asks for a re-render.
    this.registerEvent(
      this.app.workspace.on(REFRESH_EVENT, () => {
        if (this.settings.dayGuidance) this.logChanged();
      }),
    );
  }

  // Guidance for a day from any enabled plugin whose api has calTrackDay(date).
  // Cal Track doesn't look for particular plugins; see guidance.js.
  /** @param {string} date YYYY-MM-DD */
  async dayGuidance(date) {
    if (!this.settings.dayGuidance) return null;
    /** @type {Array<(date: string) => unknown>} */
    const providers = [];
    for (const plugin of Object.values(privateApp(this.app).plugins?.plugins ?? {})) {
      const api = plugin?.api;
      const day = api?.calTrackDay;
      if (typeof day === 'function') providers.push((d) => day.call(api, d));
    }
    return providers.length ? guidanceFor(providers, date) : null;
  }

  // Each note's path and properties, for finding activities.
  noteProperties() {
    return this.app.vault.getMarkdownFiles().map((file) => ({
      path: file.path,
      frontmatter: this.app.metadataCache.getFileCache(file)?.frontmatter,
    }));
  }

  // Days with food logged in the WINDOW_DAYS before today, with what was
  // eaten and the active calories of logged workouts (for MaintenanceModal).
  async recentLoggedDays() {
    const log = await this.getLog();
    const notes = this.noteProperties();
    /** @type {import('./maintenance.js').LoggedDay[]} */
    const days = [];
    for (let i = 1; i <= WINDOW_DAYS; i++) {
      const date = moment().subtract(i, 'days').format(DATE_KEY);
      const kcal = totals(entriesFor(log, date)).kcal ?? 0;
      if (kcal > 0) days.push({ kcal, active: this.exerciseFor(date, notes).active });
    }
    return days;
  }

  // The day's exercise, from the properties of activity notes.
  /**
   * @param {string} date YYYY-MM-DD
   * @param {ReturnType<CalTrackPlugin['noteProperties']>} [notes]
   */
  exerciseFor(date, notes = this.noteProperties()) {
    const exercise = exerciseFor(notes, date, (startDate) => {
      if (startDate === null || startDate === undefined || startDate === '') return null;
      const m = moment(String(startDate), moment.ISO_8601, true);
      return m.isValid() ? m.format(DATE_KEY) : null;
    });
    for (const a of exercise.activities) this.exercisePaths.add(a.path);
    return exercise;
  }

  // ── Persistence ──

  async loadAll() {
    /** @type {unknown} */
    const saved = await this.loadData();
    const data =
      /** @type {{ settings?: Partial<Settings>, foods?: Record<string, Food>, recent?: string[] } | null} */ (
        saved
      );
    this.settings = { ...DEFAULT_SETTINGS, ...data?.settings };
    this.foods = data?.foods || {};
    this.recent = data?.recent || [];
  }

  async saveAll() {
    await this.saveData({ settings: this.settings, foods: this.foods, recent: this.recent });
  }

  // Obsidian (1.5.7+) calls this when data.json changes on disk, e.g. synced
  // from another device. Reload it so this device shows the synced recent
  // foods and settings, and so its next save doesn't write back a stale copy.
  // The settings may point at a different My foods or log file, so drop those
  // and redraw the open daily logs.
  async onExternalSettingsChange() {
    await this.loadAll();
    this.myFoods = null;
    this.logChanged();
  }

  // ── Food lookups (cached, rate-limit aware — see lookup.js) ──

  hasKeychain() {
    return requireApiVersion('1.11.4') && Boolean(this.app.secretStorage);
  }

  // The keychain secret when one is chosen, else the plain-text key; '' → DEMO_KEY.
  usdaKey() {
    const name = this.settings.usdaKeySecret;
    if (requireApiVersion('1.11.4') && name && this.app.secretStorage) {
      return this.app.secretStorage.getSecret(name) || '';
    }
    return this.settings.usdaApiKey || '';
  }

  // sources: only these ('USDA', 'Open Food Facts'), for a next page.
  /**
   * @param {string} query
   * @param {{ page?: number, brand?: string, sources?: string[] }} [options]
   */
  async lookupFoods(query, { page = 1, brand = '', sources } = {}) {
    const settings = { ...this.settings, usdaApiKey: this.usdaKey() };
    if (sources) {
      settings.useUsda &&= sources.includes('USDA');
      settings.useOff &&= sources.includes('Open Food Facts');
    }
    return cachedSearch({
      request: requestUrl,
      cache: this.searchCache,
      cooldowns: this.rateLimitCooldowns,
      settings,
      query,
      page,
      brand,
    });
  }

  // A USDA search hit without household portions ("1 medium", "1 cup") needs
  // one more request for the full record, which usually has them. Cached per
  // food id — it's the same answer every time, so there's no reason to pay
  // for that extra request twice.
  /** @param {Food} food */
  async getFullPortions(food) {
    if (food.source !== 'usda' || food.portions.length) return food.portions;
    const cached = this.portionCache.get(food.id);
    if (cached) return cached;
    try {
      const full = await getUsdaFood(requestUrl, food.id.slice(5), this.usdaKey());
      if (full.per100g.kcal === null) return food.portions;
      this.portionCache.set(food.id, full.portions);
      return full.portions;
    } catch (e) {
      if (errorCode(e) === 'rate_limited')
        this.rateLimitCooldowns.USDA = Date.now() + RATE_LIMIT_COOLDOWN_MS;
      return food.portions; // fall back to mass units only
    }
  }

  // Foods are keyed by the name written into the table, so a row can be
  // matched back to its nutrition data when it's adjusted later.
  /** @param {Food} food */
  async rememberFood(food) {
    const key = displayName(food).toLowerCase();
    this.foods[key] = food;
    this.recent = [key, ...this.recent.filter((k) => k !== key)].slice(0, MAX_RECENT);
    const keys = Object.keys(this.foods);
    if (keys.length > MAX_SAVED) {
      const keep = new Set(this.recent);
      for (const k of keys) {
        if (Object.keys(this.foods).length <= MAX_SAVED) break;
        if (!keep.has(k)) delete this.foods[k];
      }
    }
    await this.saveAll();
  }

  // ── My foods (a note in the vault) ──

  foodsPath() {
    return normalizePath(this.settings.foodsFile || DEFAULT_SETTINGS.foodsFile);
  }

  async getMyFoods() {
    if (this.myFoods) return this.myFoods;
    const file = this.app.vault.getAbstractFileByPath(this.foodsPath());
    this.myFoods =
      file instanceof TFile ? parseFoodFile(await this.app.vault.cachedRead(file)) : [];
    return this.myFoods;
  }

  // Writes the food into My foods (adding or replacing its row) and returns
  // the copy as read back from the note.
  /**
   * @param {Food} food
   * @returns {Promise<Food>}
   */
  async saveMyFood(food) {
    const path = this.foodsPath();
    let file = this.app.vault.getAbstractFileByPath(path);
    try {
      if (file instanceof TFile) {
        await this.app.vault.process(file, (text) => upsertFood(text, food));
      } else {
        await this.ensureFolderFor(path);
        file = await this.app.vault.create(path, upsertFood('', food));
      }
    } catch (e) {
      new Notice(`Couldn't save to ${path}: ${errorMessage(e)}`);
      return food;
    }
    this.myFoods = null;
    const key = displayName(food).toLowerCase();
    const saved =
      (await this.getMyFoods()).find((f) => displayName(f).toLowerCase() === key) || food;
    await this.rememberFood(saved);
    return saved;
  }

  /** @param {string} name */
  async removeMyFood(name) {
    const file = this.app.vault.getAbstractFileByPath(this.foodsPath());
    if (!(file instanceof TFile)) return;
    await this.app.vault.process(file, (text) => removeFood(text, name));
    this.myFoods = null;
  }

  async openMyFoods() {
    const path = this.foodsPath();
    let file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      await this.ensureFolderFor(path);
      file = await this.app.vault.create(path, `${newFileLines().join('\n')}\n`);
    }
    await this.app.workspace.getLeaf(true).openFile(file);
  }

  /** @param {string} path */
  async ensureFolderFor(path) {
    const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    if (folder && !this.app.vault.getAbstractFileByPath(folder))
      await this.app.vault.createFolder(folder);
  }

  // ── Food log (a CSV file in the vault) ──

  logPath() {
    return normalizePath(this.settings.logFile || DEFAULT_SETTINGS.logFile);
  }

  async getLog() {
    if (this.log) return this.log;
    const file = this.app.vault.getAbstractFileByPath(this.logPath());
    this.log = file instanceof TFile ? parseLog(await this.app.vault.cachedRead(file)) : [];
    return this.log;
  }

  logChanged() {
    this.log = null;
    for (const view of this.views) view.render();
  }

  // Read-modify-write of the whole file in one step, so two quick edits can't
  // overwrite each other.
  /** @param {(text: string) => string} change */
  async editLog(change) {
    const path = this.logPath();
    try {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) {
        await this.app.vault.process(file, change);
      } else {
        await this.ensureFolderFor(path);
        await this.app.vault.create(path, change(''));
      }
    } catch (e) {
      new Notice(`Couldn't write ${path}: ${errorMessage(e)}`);
      return false;
    }
    this.logChanged();
    return true;
  }

  // ── Daily notes (Periodic Notes plugin, or core Daily notes) ──

  dailyConfig() {
    const app = privateApp(this.app);
    const core = app.internalPlugins?.getPluginById?.('daily-notes');
    return dailyConfig({
      // getPlugin only returns enabled plugins.
      periodicNotes: app.plugins?.getPlugin?.('periodic-notes')?.settings ?? null,
      coreDailyNotes: core?.enabled ? (core.instance?.options ?? {}) : null,
    });
  }

  /**
   * @param {DailyConfig} config
   * @param {import('moment').Moment} date
   */
  async dailyTemplate(config, date) {
    if (!config.template) return '';
    const file = this.app.metadataCache.getFirstLinkpathDest(normalizePath(config.template), '');
    if (!(file instanceof TFile)) {
      new Notice(`Couldn't find your daily note template, ${config.template}.`);
      return '';
    }
    const text = await this.app.vault.cachedRead(file);
    return fillTemplate(text, { format: config.format, date, now: moment() });
  }

  // The daily note for a date, with a cal-track block in it: created from your
  // template if it doesn't exist, the block added if it's missing.
  /**
   * @param {string} dateKey
   * @returns {Promise<TFile | null>}
   */
  async ensureDailyNote(dateKey) {
    const config = this.dailyConfig();
    if (!config) return null;
    const date = moment(dateKey, DATE_KEY, true);
    const path = normalizePath(notePath(config, date));
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) {
      if (!hasLogBlock(await this.app.vault.cachedRead(file)))
        await this.app.vault.process(file, withLogBlock);
      return file;
    }
    const text = await this.dailyTemplate(config, date);
    await this.ensureFolderFor(path);
    return this.app.vault.create(path, withLogBlock(text));
  }

  /** @param {string} dateKey */
  async openDailyNote(dateKey) {
    if (!this.requireDailyNotes()) return;
    try {
      const file = await this.ensureDailyNote(dateKey);
      if (file) await this.app.workspace.getLeaf(false).openFile(file);
    } catch (e) {
      new Notice(`Couldn't open the daily note: ${errorMessage(e)}`);
    }
  }

  requireDailyNotes() {
    if (this.dailyConfig()) return true;
    new Notice(
      "Cal Track logs into daily notes. Turn them on in the Periodic Notes plugin or Obsidian's core daily notes plugin.",
      8000,
    );
    return false;
  }

  // My foods win over the recent-lookups cache.
  /**
   * @param {string} name
   * @returns {Promise<Food | null>}
   */
  async findFood(name) {
    const key = name.toLowerCase();
    const mine = (await this.getMyFoods()).find((f) => displayName(f).toLowerCase() === key);
    return mine || this.foods[key] || null;
  }

  savedFoods() {
    const recent = this.recent.map((k) => this.foods[k]).filter(Boolean);
    const rest = Object.keys(this.foods)
      .filter((k) => !this.recent.includes(k))
      .map((k) => this.foods[k]);
    return [...recent, ...rest];
  }

  /**
   * @param {Food} food
   * @param {Pick<PortionChoice, 'qty' | 'unit' | 'nutrients'>} portion
   */
  rowValues(food, { qty, unit, nutrients }) {
    return { food: displayName(food), qty, unit, ...nutrients };
  }

  /** @param {{ query?: string, onFood: (food: Food) => unknown, allowCombo?: boolean }} options */
  pickFood({ query, onFood, allowCombo }) {
    new FoodSearchModal(this, {
      query,
      allowCombo,
      onChoose: async (food) => {
        await this.rememberFood(food);
        onFood(food);
      },
    }).open();
  }

  /**
   * @param {Food} food
   * @param {PortionOptions} opts
   */
  askPortion(food, opts) {
    const unit = opts.unit || (food.portions[0]?.unit ?? 'g');
    const qty = opts.qty ?? (normalizeUnit(unit) === 'g' ? 100 : 1);
    new PortionModal(this, food, { ...opts, unit, qty }).open();
  }

  // ── Actions ──

  mealList() {
    return parseMeals(this.settings.meals);
  }

  // meal: preselected in the picker. Without one, today's foods get a guess
  // from the time of day; other days start with no meal.
  // open: show the day's note afterwards (unless it's already the open note).
  /**
   * @param {string} dateKey
   * @param {string} [meal]
   * @param {{ open?: boolean }} [options]
   */
  addFood(dateKey, meal, { open = false } = {}) {
    if (!this.requireDailyNotes()) return;
    const meals = this.mealList();
    const guess = dateKey === today() ? mealForTime(meals, moment().format('HH:mm')) : '';
    this.pickFood({
      onFood: (food) =>
        this.askPortion(food, {
          meals,
          meal: meal ?? guess,
          submitText: 'Add',
          onSubmit: (p) => this.logFood(dateKey, food, p, { open }),
        }),
    });
  }

  /**
   * @param {string} dateKey
   * @param {Food} food
   * @param {PortionChoice} portion
   * @param {{ open?: boolean }} [options]
   */
  async logFood(dateKey, food, portion, { open = false } = {}) {
    /** @type {LogEntry} */
    const entry = {
      id: newId(),
      date: dateKey,
      time: moment().format('HH:mm'),
      meal: portion.meal || '',
      ...this.rowValues(food, portion),
    };
    if (!(await this.editLog((text) => appendEntry(text, entry)))) return;
    try {
      const file = await this.ensureDailyNote(dateKey);
      new Notice(`Added ${entry.food} to ${file?.basename ?? dateKey}`);
      if (open && file && this.app.workspace.getActiveFile() !== file)
        await this.app.workspace.getLeaf(false).openFile(file);
    } catch (e) {
      new Notice(`Logged ${entry.food}, but couldn't create the daily note: ${errorMessage(e)}`);
    }
  }

  /** @param {LogEntry} entry */
  async adjustEntry(entry) {
    /**
     * @param {Food} food
     * @param {PortionChoice} portion
     */
    const replace = (food, portion) =>
      this.editLog((text) =>
        updateEntry(text, entry.id, { ...this.rowValues(food, portion), meal: portion.meal || '' }),
      );
    const opts = {
      qty: entry.qty ?? undefined,
      unit: entry.unit || undefined,
      meal: entry.meal,
      meals: this.mealList(),
      submitText: 'Update',
    };
    const search = () =>
      this.pickFood({
        query: entry.food,
        onFood: (food) => this.askPortion(food, { ...opts, onSubmit: (p) => replace(food, p) }),
      });

    const food = await this.findFood(entry.food);
    if (!food) {
      // Typed by hand or recent foods were cleared — look it up again.
      search();
      return;
    }
    this.askPortion(food, { ...opts, onSubmit: (p) => replace(food, p), onChangeFood: search });
  }

  /** @param {LogEntry} entry */
  async removeLogEntry(entry) {
    if (await this.editLog((text) => removeEntry(text, entry.id)))
      new Notice(`Removed ${entry.food}`);
  }
}

export default CalTrackPlugin;
