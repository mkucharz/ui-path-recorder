/**
 * Plan loading, validation, and `${var}` expansion.
 *
 * A plan is data, so a mistyped key is invisible: `{"clickk": "#go"}` is a step
 * that does nothing and a plan that reports success. Everything here exists to
 * turn that class of mistake into a message naming the key, before a browser
 * opens.
 */
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { MAX_CAPTION_CHARS } from './captions.mjs';
import { DEFAULT_RATE, DEFAULT_TAIL_MS, ENGINES, FIT_MODES, MAX_SAY_CHARS, narrationCopyWarnings } from './narration.mjs';
import {
  CARD_KEYS,
  MAX_CARD_BULLETS,
  MAX_CARD_BULLET_CHARS,
  MAX_CARD_LOGO_WIDTH,
  MAX_CARD_SUBTITLE_CHARS,
  MAX_CARD_TITLE_CHARS,
  MIN_CARD_LOGO_WIDTH,
} from './cards.mjs';
import {
  ACCENT_PATTERN,
  CHECKLIST_DEFAULTS,
  LAYOUTS,
  MAX_CHECK_CHARS,
  MAX_ITEMS,
  MAX_PANEL_WIDTH,
  MAX_SUBTITLE_CHARS,
  MIN_PANEL_WIDTH,
  checklistItems,
  squash,
} from './checklist.mjs';
import { PANEL_TOKENS, presetNames, tokenValueProblem } from './theme.mjs';

/** Keys a plan may carry at the top level. */
const PLAN_KEYS = new Set([
  'tutorial',
  'description',
  'instance',
  'baseUrl',
  'locale',
  'timezoneId',
  'viewport',
  'colorScheme',
  'deviceScaleFactor',
  'pad',
  'maskColor',
  'themeStorage',
  'reducedMotion',
  'humanize',
  'video',
  'vars',
  'steps',
]);

/** Keys a step may carry. Each is one action; order within a step is fixed by the runner. */
const STEP_KEYS = new Set([
  'name',
  'caption',
  'say',
  'check',
  'when',
  'goto',
  'fill',
  'type',
  'press',
  'click',
  'clickIfPresent',
  'clickNewPage',
  'pause',
  'setVar',
  'waitFor',
  'waitHidden',
  'mask',
  'expect',
  'hold',
  'shot',
]);

/**
 * Keys that make a step outlast a blink: a hold, a wait, a figure's own beat.
 *
 * They matter to the caption rule below: a step that says nothing is a blank
 * subtitle for as long as the step lasts, and a deliberate silence is exactly
 * what `hold`/`waitFor`/`shot` describe. A guard (`expect`) is not — it is over
 * in milliseconds, which is a flicker rather than a pause.
 */
const LINGERING_KEYS = new Set(['hold', 'pause', 'waitFor', 'waitHidden', 'shot']);

/** Keys a plan's `humanize` block may carry — see lib/human.mjs for the meaning. */
const HUMANIZE_KEYS = new Set([
  'enabled',
  'speed',
  'seed',
  'cursor',
  'clickRipple',
  'moveMs',
  'dwellMs',
  'pressMs',
  'afterMs',
  'typing',
  'shotHoldMs',
  'loadMs',
  'loadFade',
]);

const TYPING_KEYS = new Set(['minMs', 'maxMs', 'maxChars', 'longValueLead']);

/** Keys a plan's `video` block may carry. It configures the recording, not the walkthrough. */
const VIDEO_KEYS = new Set(['checklist', 'intro', 'outro', 'cardMs', 'theme', 'tokens', 'narration']);

/** Keys a plan's `video.narration` block may carry — see lib/narration.mjs. */
const NARRATION_KEYS = new Set(['engine', 'model', 'voice', 'rate', 'tailMs', 'fit', 'stability', 'style', 'similarityBoost', 'speakerBoost']);

/** The delivery knobs, which only the ElevenLabs engine reads. */
const NARRATION_DELIVERY_KEYS = ['stability', 'style', 'similarityBoost', 'speakerBoost'];

/** Keys a plan's `video.checklist` block may carry — see lib/checklist.mjs. */
const CHECKLIST_KEYS = new Set(['title', 'subtitle', 'side', 'width', 'layout', 'accent', 'containFixed']);

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * The steps that are spoken but not shown.
 *
 * `validate` reports these when the plan declares `video.narration`; the runner
 * reports them again when `--narration` turned narration on for a plan that does
 * not, because validation cannot see a flag. Exported so the two cannot drift
 * into saying different things about the same step.
 */
export function narrationCaptionWarnings(steps = []) {
  const warnings = [];
  steps.forEach((step, i) => {
    if (!step?.say || step.caption) return;
    warnings.push(
      `step #${i + 1}${step.name ? ` (${step.name})` : ''} is narrated with no "caption", so the subtitle pill blanks ` +
        'for the whole line while the voice talks. Give it a short "caption" — the voice may say more than the pill shows',
    );
  });
  return warnings;
}

export class PlanError extends Error {}

const fail = (msg) => {
  throw new PlanError(msg);
};

/**
 * The `humanize` block is the difference between a video a viewer can follow and
 * a cut of teleporting clicks, so a mistyped knob here is worth refusing too:
 * `{"humanzie": {...}}` would otherwise render the whole block inert.
 */
function validateHumanize(humanize, fail) {
  if (!humanize || typeof humanize !== 'object' || Array.isArray(humanize)) fail('"humanize" must be an object');
  for (const key of Object.keys(humanize)) {
    if (!HUMANIZE_KEYS.has(key)) {
      fail(`unknown "humanize" key "${key}" (allowed: ${[...HUMANIZE_KEYS].join(', ')})`);
    }
  }
  if (humanize.enabled !== undefined && typeof humanize.enabled !== 'boolean') fail('"humanize.enabled" must be true or false');
  if (humanize.speed !== undefined && (!isNumber(humanize.speed) || humanize.speed <= 0)) {
    fail('"humanize.speed" must be a positive number (1 is a natural pace, 20 is a test)');
  }
  if (humanize.seed !== undefined && (typeof humanize.seed !== 'string' || !humanize.seed)) {
    fail('"humanize.seed" must be a non-empty string — the same seed replays the same movement');
  }
  if (humanize.cursor !== undefined && !['arrow', 'none'].includes(humanize.cursor)) {
    fail(`"humanize.cursor" must be "arrow" or "none" (got ${JSON.stringify(humanize.cursor)})`);
  }
  if (humanize.clickRipple !== undefined && typeof humanize.clickRipple !== 'boolean') {
    fail('"humanize.clickRipple" must be true or false');
  }
  for (const key of ['moveMs', 'dwellMs', 'pressMs', 'afterMs']) {
    const range = humanize[key];
    if (range === undefined) continue;
    if (!Array.isArray(range) || range.length !== 2 || !range.every(isNumber)) {
      fail(`"humanize.${key}" must be a [min, max] pair of milliseconds`);
    }
    if (range[0] < 0 || range[1] < range[0]) fail(`"humanize.${key}" must have 0 <= min <= max (got ${JSON.stringify(range)})`);
  }
  for (const key of ['shotHoldMs', 'loadMs', 'loadFade']) {
    if (humanize[key] === undefined) continue;
    if (!isNumber(humanize[key]) || humanize[key] < 0) fail(`"humanize.${key}" must be a number of milliseconds >= 0`);
  }
  if (humanize.typing !== undefined) {
    const typing = humanize.typing;
    if (!typing || typeof typing !== 'object' || Array.isArray(typing)) fail('"humanize.typing" must be an object');
    for (const key of Object.keys(typing)) {
      if (!TYPING_KEYS.has(key)) fail(`unknown "humanize.typing" key "${key}" (allowed: ${[...TYPING_KEYS].join(', ')})`);
      if (!isNumber(typing[key]) || typing[key] < 0) fail(`"humanize.typing.${key}" must be a number >= 0`);
    }
    if (typing.minMs !== undefined && typing.maxMs !== undefined && typing.maxMs < typing.minMs) {
      fail('"humanize.typing.maxMs" must be >= "humanize.typing.minMs"');
    }
  }
}

/**
 * The `video.narration` block: how the walkthrough is spoken.
 *
 * Its presence is the plan asking for narration, so an empty object is legal and
 * means "the defaults". Every other key is refused, because a mistyped `voice`
 * key is a run that records in the system default and gives no sign of it.
 */
function validateNarration(narration, fail) {
  if (!narration || typeof narration !== 'object' || Array.isArray(narration)) {
    fail('"video.narration" must be an object, e.g. { "voice": "Ava" }');
    return;
  }
  for (const key of Object.keys(narration)) {
    if (!NARRATION_KEYS.has(key)) {
      fail(`unknown "video.narration" key "${key}" (allowed: ${[...NARRATION_KEYS].join(', ')})`);
    }
  }
  if (narration.engine !== undefined && !ENGINES.includes(narration.engine)) {
    fail(`"video.narration.engine" must be one of ${ENGINES.join(', ')} (got ${JSON.stringify(narration.engine)})`);
  }
  if (narration.model !== undefined && (typeof narration.model !== 'string' || !narration.model.trim())) {
    fail('"video.narration.model" must be a model id, e.g. "eleven_multilingual_v2"');
  }
  if (narration.voice !== undefined && (typeof narration.voice !== 'string' || !narration.voice.trim())) {
    fail(
      '"video.narration.voice" must be a voice: a `say -v` name like "Ava" for the say engine, ' +
        'or an ElevenLabs name or id — omit it for the engine default',
    );
  }
  if (narration.rate !== undefined && (!isNumber(narration.rate) || narration.rate <= 0)) {
    fail(`"video.narration.rate" must be a number of words per minute > 0 (default ${DEFAULT_RATE})`);
  }
  if (narration.tailMs !== undefined && (!isNumber(narration.tailMs) || narration.tailMs < 0)) {
    fail(`"video.narration.tailMs" must be a number of milliseconds >= 0 (default ${DEFAULT_TAIL_MS})`);
  }
  if (narration.fit !== undefined && !FIT_MODES.includes(narration.fit)) {
    fail(
      `"video.narration.fit" must be one of ${FIT_MODES.join(', ')} (got ${JSON.stringify(narration.fit)})\n` +
        '  hold: a step lasts max(its hold, its line), so the plan keeps its beats\n' +
        '  line: a step waits only for the rest of its own line — the copy paces the video',
    );
  }
  for (const key of ['stability', 'style', 'similarityBoost']) {
    const value = narration[key];
    if (value === undefined) continue;
    if (!isNumber(value) || value < 0 || value > 1) {
      fail(`"video.narration.${key}" must be a number from 0 to 1 (got ${JSON.stringify(value)})`);
    }
  }
  if (narration.speakerBoost !== undefined && typeof narration.speakerBoost !== 'boolean') {
    fail('"video.narration.speakerBoost" must be true or false');
  }
}

/**
 * The `video` block is how the recording is drawn, not what the walkthrough
 * does: the checklist's title, side, width and tick colour. A mistyped key here
 * is a panel that silently ignores half its configuration, so it is refused the
 * same way a mistyped step key is.
 */
function validateVideo(video, fail) {
  if (!video || typeof video !== 'object' || Array.isArray(video)) fail('"video" must be an object');
  for (const key of Object.keys(video)) {
    if (!VIDEO_KEYS.has(key)) {
      fail(`unknown "video" key "${key}" (allowed: ${[...VIDEO_KEYS].join(', ')})`);
    }
  }
  if (video.cardMs !== undefined && (!isNumber(video.cardMs) || video.cardMs < 0)) {
    fail('"video.cardMs" must be a number of milliseconds >= 0');
  }
  // The chrome's palette. A preset is a name, so a typo is caught here rather
  // than drawing a default panel for a plan that believed it was themed; a token
  // is a closed name, because an unknown custom property is inherited silently
  // and does nothing.
  if (video.theme !== undefined) {
    if (typeof video.theme !== 'string' || !video.theme) {
      fail('"video.theme" must be the name of a preset in themes/');
    }
    const names = presetNames();
    if (!names.includes(video.theme)) {
      fail(
        `"video.theme" names ${JSON.stringify(video.theme)}, which is not a preset` +
          (names.length ? ` (available: ${names.join(', ')})` : ' — this install ships no themes/ directory') +
          '\n  set the palette directly with "video.tokens" instead',
      );
    }
  }
  if (video.tokens !== undefined) {
    if (!video.tokens || typeof video.tokens !== 'object' || Array.isArray(video.tokens)) {
      fail('"video.tokens" must be an object of CSS custom properties, e.g. { "--pc-accent": "var(--color-primary)" }');
    }
    for (const [token, value] of Object.entries(video.tokens)) {
      if (!PANEL_TOKENS.includes(token)) {
        fail(
          `"video.tokens" has ${JSON.stringify(token)}, which is not a chrome token\n  known: ${PANEL_TOKENS.join(', ')}`,
        );
      }
      const problem = tokenValueProblem(value);
      if (problem) fail(`"video.tokens" ${JSON.stringify(token)} ${problem}`);
    }
  }
  for (const kind of ['intro', 'outro']) {
    if (video[kind] !== undefined) validateCard(video[kind], `video.${kind}`, fail);
  }
  if (video.narration !== undefined) validateNarration(video.narration, fail);
  if (video.checklist === undefined) return;
  const block = video.checklist;
  if (!block || typeof block !== 'object' || Array.isArray(block)) fail('"video.checklist" must be an object');
  for (const key of Object.keys(block)) {
    if (!CHECKLIST_KEYS.has(key)) {
      fail(`unknown "video.checklist" key "${key}" (allowed: ${[...CHECKLIST_KEYS].join(', ')})`);
    }
  }
  if (block.title !== undefined && typeof block.title !== 'string') {
    fail('"video.checklist.title" must be a string (an empty one hides the heading)');
  }
  if (block.subtitle !== undefined) {
    if (typeof block.subtitle !== 'string') {
      fail('"video.checklist.subtitle" must be a string — the short line under the heading');
    }
    if (/[\r\n]/.test(block.subtitle)) {
      fail('"video.checklist.subtitle" must be a single line — the panel is a column, not a paragraph');
    }
    // `""` means "no subtitle" and is the default. Spaces mean it too, badly: an
    // empty paragraph that takes the heading's gap and says nothing.
    if (block.subtitle !== '' && !block.subtitle.trim()) {
      fail('"video.checklist.subtitle" is only spaces — leave the key out to have no second line');
    }
    if (block.subtitle.trim().length > MAX_SUBTITLE_CHARS) {
      fail(
        `"video.checklist.subtitle" is ${block.subtitle.trim().length} characters — keep it under ${MAX_SUBTITLE_CHARS}\n  it is the second line of a glance: what the list is for, not how the flow works`,
      );
    }
  }
  if (block.side !== undefined && !['left', 'right'].includes(block.side)) {
    fail(`"video.checklist.side" must be "left" or "right" (got ${JSON.stringify(block.side)})`);
  }
  if (block.width !== undefined) {
    if (!isNumber(block.width) || block.width < MIN_PANEL_WIDTH || block.width > MAX_PANEL_WIDTH) {
      fail(
        `"video.checklist.width" must be ${MIN_PANEL_WIDTH}–${MAX_PANEL_WIDTH} pixels (got ${JSON.stringify(block.width)})\n  in overlay it is capped at 30% of the viewport; in dock the page gives up exactly this column. Outside this range the rows crowd their labels or the panel takes a third of a 16:9 frame`,
      );
    }
  }
  if (block.layout !== undefined && !LAYOUTS.includes(block.layout)) {
    fail(`"video.checklist.layout" must be "overlay" or "dock" (got ${JSON.stringify(block.layout)})`);
  }
  if (block.containFixed !== undefined && typeof block.containFixed !== 'boolean') {
    fail('"video.checklist.containFixed" must be true or false');
  }
  if (block.containFixed && (block.layout ?? CHECKLIST_DEFAULTS.layout) !== 'dock') {
    fail(
      '"video.checklist.containFixed" needs "layout": "dock"\n' +
        '  an overlay covers the page, so there is no page column to contain fixed overlays in',
    );
  }
  if (block.accent !== undefined && !(typeof block.accent === 'string' && ACCENT_PATTERN.test(block.accent))) {
    fail(`"video.checklist.accent" must be a #rgb or #rrggbb colour (got ${JSON.stringify(block.accent)})`);
  }
  // `accent` is a shortcut for one token, so saying both is ambiguous rather
  // than an override: refuse it and let the plan pick one spelling.
  if (block.accent !== undefined && video.tokens && Object.hasOwn(video.tokens, '--pc-accent')) {
    fail(
      '"video.checklist.accent" and "video.tokens[\'--pc-accent\']" set the same colour — keep one\n' +
        '  accent is the shorthand for the tick colour; the token also accepts var(--color-primary) and friends',
    );
  }
}

/**
 * An intro or end card.
 *
 * A card is a whole screen, so it is a whole title: a title that needs a
 * paragraph is a subtitle, and a card with six bullets is a slide nobody reads.
 */
function validateCard(card, where, fail) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) fail(`"${where}" must be an object`);
  for (const key of Object.keys(card)) {
    if (!CARD_KEYS.has(key)) fail(`unknown "${where}" key "${key}" (allowed: ${[...CARD_KEYS].join(', ')})`);
  }
  if (typeof card.title !== 'string' || !card.title.trim()) {
    fail(`"${where}.title" must be a non-empty string — it is the line the card is built around`);
  }
  if (/\r|\n/.test(card.title)) fail(`"${where}.title" must be a single line`);
  if (card.title.trim().length > MAX_CARD_TITLE_CHARS) {
    fail(`"${where}.title" is ${card.title.trim().length} characters — keep it under ${MAX_CARD_TITLE_CHARS}, a card is a sign not a paragraph`);
  }
  if (card.subtitle !== undefined) {
    if (typeof card.subtitle !== 'string') fail(`"${where}.subtitle" must be a string`);
    if (/\r|\n/.test(card.subtitle)) fail(`"${where}.subtitle" must be a single line`);
    if (card.subtitle.trim().length > MAX_CARD_SUBTITLE_CHARS) {
      fail(`"${where}.subtitle" is ${card.subtitle.trim().length} characters — keep it under ${MAX_CARD_SUBTITLE_CHARS}`);
    }
  }
  if (card.bullets !== undefined) {
    if (!Array.isArray(card.bullets) || !card.bullets.length) {
      fail(`"${where}.bullets" must be a non-empty array of one-line strings, or left out`);
    }
    if (card.bullets.length > MAX_CARD_BULLETS) {
      fail(`"${where}.bullets" has ${card.bullets.length} lines — keep it to ${MAX_CARD_BULLETS}: a card is a glance`);
    }
    for (const bullet of card.bullets) {
      if (typeof bullet !== 'string' || !bullet.trim()) fail(`every "${where}.bullets" entry must be a non-empty string`);
      if (/\r|\n/.test(bullet)) fail(`every "${where}.bullets" entry must be a single line`);
      if (bullet.trim().length > MAX_CARD_BULLET_CHARS) {
        fail(`a "${where}.bullets" entry is ${bullet.trim().length} characters — keep each under ${MAX_CARD_BULLET_CHARS}`);
      }
    }
  }
  // The logo is a mark beside the title: one line naming an image, not markup.
  if (card.logo !== undefined) {
    if (typeof card.logo !== 'string' || !card.logo.trim()) {
      fail(`"${where}.logo" must be a path or URL to an image file`);
    }
    if (/\r|\n/.test(card.logo)) fail(`"${where}.logo" must be a single line`);
    if (card.logo.trim().length > 500) fail(`"${where}.logo" is ${card.logo.trim().length} characters — that is not a path or URL`);
  }
  if (card.logoAlt !== undefined) {
    if (typeof card.logoAlt !== 'string') fail(`"${where}.logoAlt" must be a string`);
    if (/\r|\n/.test(card.logoAlt)) fail(`"${where}.logoAlt" must be a single line`);
    if (card.logoAlt.trim().length > 120) fail(`"${where}.logoAlt" is ${card.logoAlt.trim().length} characters — keep it under 120`);
  }
  if (card.logoAlt !== undefined && card.logo === undefined) {
    fail(`"${where}.logoAlt" describes a logo, but "${where}.logo" is not set`);
  }
  if (card.logoWidth !== undefined) {
    const w = card.logoWidth;
    if (!isNumber(w) || w < MIN_CARD_LOGO_WIDTH || w > MAX_CARD_LOGO_WIDTH) {
      fail(`"${where}.logoWidth" must be a number between ${MIN_CARD_LOGO_WIDTH} and ${MAX_CARD_LOGO_WIDTH}`);
    }
  }
}

/** `${name}` in a plan string. */
const PLACEHOLDER = /\$\{(\w+)\}/g;

/**
 * `tutorial`, `instance` and shot ids become names inside the run directory. One
 * holding a separator would write somewhere else, over a file the operator owns.
 */
const FILE_NAME_RULE = 'must be a plain file name: no "/", "\\" or control characters, and not "." or ".."';
const isFileName = (name) => typeof name === 'string' && !/[/\\\u0000-\u001f]/.test(name) && name !== '.' && name !== '..';

/**
 * Validate a parsed plan. Throws PlanError naming the offending key.
 * @param {any} plan
 * @returns {{warnings: string[]}}
 */
export function validate(plan, { env = process.env } = {}) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) fail('a plan must be a JSON object');
  const warnings = [];

  for (const key of Object.keys(plan)) {
    if (!PLAN_KEYS.has(key)) fail(`unknown top-level key "${key}" (allowed: ${[...PLAN_KEYS].join(', ')})`);
  }
  for (const key of ['tutorial', 'instance']) {
    if (plan[key] !== undefined && !isFileName(plan[key])) fail(`"${key}" ${FILE_NAME_RULE}`);
  }
  if (!plan.baseUrl) fail('a plan needs "baseUrl" (an absolute URL, or "${SOME_ENV_VAR}")');
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) fail('a plan needs a non-empty "steps" array');

  if (plan.deviceScaleFactor !== undefined) {
    const s = plan.deviceScaleFactor;
    if (typeof s !== 'number' || s <= 0) fail('"deviceScaleFactor" must be a positive number');
    if (s < 2) warnings.push(`deviceScaleFactor ${s} — figures captured below 2x look soft when a page zooms in`);
  }
  if (plan.viewport) {
    for (const side of ['width', 'height']) {
      if (typeof plan.viewport[side] !== 'number') fail(`"viewport.${side}" must be a number`);
    }
  }
  if (plan.colorScheme && !['dark', 'light', 'no-preference'].includes(plan.colorScheme)) {
    fail(`"colorScheme" must be dark, light or no-preference (got ${JSON.stringify(plan.colorScheme)})`);
  }
  if (plan.reducedMotion !== undefined && !['reduce', 'no-preference'].includes(plan.reducedMotion)) {
    fail(`"reducedMotion" must be "reduce" or "no-preference" (got ${JSON.stringify(plan.reducedMotion)})`);
  }
  if (plan.humanize !== undefined) validateHumanize(plan.humanize, fail);
  if (plan.video !== undefined) validateVideo(plan.video, fail);

  const shotIds = new Set();
  plan.steps.forEach((step, i) => {
    const where = `step #${i + 1}${step?.name ? ` (${step.name})` : ''}`;
    if (!step || typeof step !== 'object' || Array.isArray(step)) fail(`${where} must be an object`);
    const keys = Object.keys(step);
    const unknown = keys.filter((k) => !STEP_KEYS.has(k));
    if (unknown.length) {
      fail(`${where}: unknown key${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${k}"`).join(', ')}\n  allowed: ${[...STEP_KEYS].join(', ')}`);
    }
    // A step exists to do something — or, when narrated, to say something. A
    // `say` with no action is a spoken beat: the previous screen stays up while
    // the voice finishes, which is a legitimate step in a narrated walkthrough,
    // so `say` counts as an action key here. (`caption` does not: a subtitle on
    // its own is a step that shows a sentence and nothing else.)
    if (!keys.some((k) => !['name', 'caption', 'check'].includes(k))) {
      fail(`${where} does nothing — it has no action key`);
    }

    // A caption is a subtitle: one line a viewer reads while watching, not a
    // paragraph. Refusing an over-long one here is cheaper than discovering it
    // as a pill covering the app in a finished recording.
    if (step.caption !== undefined) {
      if (typeof step.caption !== 'string' || !step.caption.trim()) {
        fail(`${where}: "caption" must be a non-empty string — it is the subtitle shown while the step runs`);
      }
      if (/\r|\n/.test(step.caption)) fail(`${where}: "caption" must be a single line`);
      const text = step.caption.replace(/\s+/g, ' ').trim();
      if (text.length > MAX_CAPTION_CHARS) {
        fail(
          `${where}: "caption" is ${text.length} characters — a subtitle is read while the step plays, not paged through\n  keep it under ${MAX_CAPTION_CHARS}: ${JSON.stringify(text.slice(0, 60))}…`,
        );
      }
    }

    // `say` is the spoken line: what narration reads out, and what the `.vtt`
    // transcribes when a step is narrated. It is longer than a caption on
    // purpose — a sentence is heard, not read off a screen — but not unbounded.
    if (step.say !== undefined) {
      if (typeof step.say !== 'string' || !step.say.trim()) {
        fail(`${where}: "say" must be a non-empty string — it is what the voice reads for this step`);
      }
      if (/\r|\n/.test(step.say)) fail(`${where}: "say" must be a single line — one spoken sentence per step`);
      const spoken = step.say.replace(/\s+/g, ' ').trim();
      if (spoken.length > MAX_SAY_CHARS) {
        fail(
          `${where}: "say" is ${spoken.length} characters — a step's line is one or two sentences\n  keep it under ${MAX_SAY_CHARS}: ${JSON.stringify(spoken.slice(0, 60))}…`,
        );
      }
    }

    if (step.hold !== undefined && (!isNumber(step.hold) || step.hold < 0)) {
      fail(`${where}: "hold" must be a number of milliseconds >= 0`);
    }

    // A check is one row of the checklist beside the video, ticked the moment
    // this step starts. It is not a caption: the caption says what the step
    // does, the check says what the viewer has now got done — and a row wide
    // enough to be a sentence crowds the app it is docked over.
    if (step.check !== undefined) {
      if (typeof step.check !== 'string' || !step.check.trim()) {
        fail(`${where}: "check" must be a non-empty string — it is the checklist item this step ticks`);
      }
      if (/\r|\n/.test(step.check)) fail(`${where}: "check" must be a single line`);
      const text = squash(step.check);
      if (text.length > MAX_CHECK_CHARS) {
        fail(
          `${where}: "check" is ${text.length} characters — a checklist row is glanced at, not read\n  keep it under ${MAX_CHECK_CHARS}: ${JSON.stringify(text.slice(0, 60))}…`,
        );
      }
    }

    if (step.shot !== undefined) {
      const spec = typeof step.shot === 'string' ? { id: step.shot } : step.shot;
      if (!spec || typeof spec.id !== 'string' || !spec.id) fail(`${where}: "shot" needs a string id`);
      if (!isFileName(spec.id)) fail(`${where}: shot id ${JSON.stringify(spec.id)} ${FILE_NAME_RULE}`);
      if (spec.holdMs !== undefined && (!isNumber(spec.holdMs) || spec.holdMs < 0)) {
        fail(`${where}: "shot.holdMs" must be a number of milliseconds >= 0`);
      }
      if (spec.clip !== undefined && typeof spec.clip !== 'string') {
        for (const side of ['x', 'y', 'width', 'height']) {
          if (typeof spec.clip[side] !== 'number') fail(`${where}: a rect clip needs a numeric "${side}"`);
        }
      }
      if (shotIds.has(spec.id)) fail(`${where}: duplicate shot id "${spec.id}" — ids are file names`);
      shotIds.add(spec.id);
    }

    // `expect` is one guard with two forms: page text, or elements that must be
    // on screen. A malformed guard is a plan that silently asserts nothing, so
    // it is refused here rather than at the screen it was meant to protect.
    if (step.expect !== undefined) {
      const guard = step.expect;
      if (guard && typeof guard === 'object' && !Array.isArray(guard)) {
        const unknown = Object.keys(guard).filter((k) => k !== 'selector');
        if (unknown.length) {
          fail(
            `${where}: "expect" has unknown key${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${k}"`).join(', ')}\n  allowed: "selector"`,
          );
        }
        const selectors = [].concat(guard.selector ?? []);
        if (!selectors.length || selectors.some((s) => typeof s !== 'string' || !s)) {
          fail(`${where}: "expect.selector" needs a selector or an array of selectors`);
        }
      } else if (typeof guard === 'string') {
        if (!guard) fail(`${where}: "expect" text must not be empty`);
      } else if (Array.isArray(guard)) {
        if (!guard.length || guard.some((n) => typeof n !== 'string' || !n)) {
          fail(`${where}: "expect" text must be a non-empty string or an array of them`);
        }
      } else {
        fail(`${where}: "expect" must be page text, an array of strings, or { "selector": "…" }`);
      }
    }
  });

  // A subtitle is drawn for its own step only — a caption never outlives the
  // screen it described — so a step that says nothing blanks the pill. That is
  // the right rule, but a guard sandwiched between two narrated steps blanks it
  // for a few milliseconds, which a viewer sees as a flicker rather than as
  // punctuation. Warn, because the fix is in the plan: fold the guard into a
  // neighbour, or give the step a line of its own.
  plan.steps.forEach((step, i) => {
    if (step.caption || i === 0 || i === plan.steps.length - 1) return;
    if (!plan.steps[i - 1].caption || !plan.steps[i + 1].caption) return;
    if (Object.keys(step).some((key) => LINGERING_KEYS.has(key))) return;
    warnings.push(
      `step #${i + 1}${step.name ? ` (${step.name})` : ''} says nothing between two captioned steps, with no "hold", ` +
        '"waitFor", "pause", "waitHidden" or "shot" to justify the silence — the subtitle blanks for the frames it runs, ' +
        'which reads as a flicker. Fold its guard into a neighbour or give it a caption',
    );
  });

  // A narrated step with no `caption` is the mismatch the split between the pill
  // and the voice makes possible: the plan is spoken for several seconds while
  // the bottom of the frame is empty. The `say` is deliberately allowed to be
  // longer than the caption, not to replace it.
  if (plan.video?.narration) warnings.push(...narrationCaptionWarnings(plan.steps));

  // The line is spoken as written, so this is advice and not a refusal: the two
  // shapes it names are what a caption looks like when it is read aloud
  // unchanged, which is exactly the default a narrated plan starts from.
  if (plan.video?.narration) warnings.push(...narrationCopyWarnings(plan.steps));

  // A delivery knob on a `say` plan is inert, and silence about it reads as a
  // setting that did nothing for a reason the plan cannot see.
  const narration = plan.video?.narration;
  if (narration && (narration.engine ?? 'say') === 'say') {
    const ignored = NARRATION_DELIVERY_KEYS.filter((key) => narration[key] !== undefined);
    if (ignored.length) {
      warnings.push(
        `"video.narration" sets ${ignored.join(', ')}, which only the elevenlabs engine reads — this plan speaks with ` +
          '`say` and will ignore them. Set "engine": "elevenlabs" above them',
      );
    }
  }

  // The panel's rows are the steps, so the list cannot drift from the path — but
  // that also means an oversized plan makes an oversized panel, and a panel
  // configured with nothing to tick draws an empty box.
  const items = checklistItems(plan);
  if (items.length > MAX_ITEMS) {
    fail(
      `the checklist has ${items.length} items — keep it to ${MAX_ITEMS}: beyond that a viewer reads the list instead of watching the walkthrough`,
    );
  }
  if (plan.video?.checklist && !items.length) {
    fail('"video.checklist" is set but no step carries "check" — the panel would draw an empty list');
  }

  // `${name}` resolves from the plan's vars; only `baseUrl` may name an
  // environment variable without declaring it. A name that resolves from neither is a warning here and a hard error at first use: a
  // step guarded by `when` may never need it, and a name a later `setVar` fills
  // in does not need to exist yet.
  const named = new Set(Object.keys(plan.vars ?? {}));
  for (const step of plan.steps) {
    if (step.setVar?.name) named.add(step.setVar.name);
  }
  const missing = new Set();
  const { baseUrl, ...rest } = plan;
  for (const [, name] of String(baseUrl).matchAll(PLACEHOLDER)) {
    if (!named.has(name) && env[name] === undefined) missing.add(name);
  }
  for (const [, name] of JSON.stringify(rest).matchAll(PLACEHOLDER)) {
    if (!named.has(name)) missing.add(name);
  }
  if (missing.size) {
    warnings.push(
      `unresolved \${...}: ${[...missing].join(', ')} — declare it in the plan's "vars" (env or literal); only "baseUrl" may read an exported name directly`,
    );
  }

  return { warnings };
}

/**
 * Build the variable map and the expander the runner uses.
 *
 * A name resolves from the plan's `vars` and whatever `setVar` has added since.
 * The environment is not a fallback: a plan that can name any variable can put
 * any secret on the machine into a URL, and nothing in it would say so. `vars` is
 * where a reviewer looks, so that is where a plan has to ask. `baseUrl` alone may
 * read an undeclared name, because it is how one plan serves several deployments.
 *
 * @returns {{vars: Record<string, string>, expand: Function, baseUrl: string,
 *   envNames: string[], secrets: Array<[string, string]>}} `envNames` is what was
 *   read from the environment; `secrets` are the declared values among them.
 */
export function createVars(plan, { env = process.env } = {}) {
  const vars = {};
  const envNames = new Set();
  const secrets = [];
  for (const [name, spec] of Object.entries(plan.vars ?? {})) {
    if (spec.literal !== undefined) {
      vars[name] = String(spec.literal);
      continue;
    }
    const value = env[spec.env ?? name];
    if (!value) fail(`plan var "${name}" needs env ${spec.env ?? name} to be set`);
    vars[name] = value;
    envNames.add(spec.env ?? name);
    secrets.push([name, value]);
  }

  const expand = (value) =>
    typeof value === 'string'
      ? value.replace(PLACEHOLDER, (_, name) => {
          if (Object.hasOwn(vars, name)) return vars[name];
          fail(`unknown plan var \${${name}} — declare it in "vars", e.g. "${name}": { "env": "${name}" }`);
        })
      : Array.isArray(value)
        ? value.map(expand)
        : value;

  const baseUrl = String(plan.baseUrl)
    .replace(PLACEHOLDER, (whole, name) => {
      if (Object.hasOwn(vars, name) || env[name] === undefined) return expand(whole);
      envNames.add(name);
      return env[name];
    })
    .replace(/\/$/, '');

  return { vars, expand, baseUrl, envNames: [...envNames], secrets };
}

/** Read, parse and validate a plan file. */
export async function loadPlan(file, { env = process.env } = {}) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    fail(`cannot read ${file}: ${error.message}`);
  }
  let plan;
  try {
    plan = JSON.parse(raw);
  } catch (error) {
    fail(`${file} is not valid JSON: ${error.message}`);
  }
  // Cards resolve a relative `logo` against the plan, and a non-enumerable key
  // keeps that path out of the "unknown top-level key" check above.
  Object.defineProperty(plan, '__dir', { value: dirname(resolve(file)), enumerable: false });
  return { plan, ...validate(plan, { env }) };
}

export { PLAN_KEYS, STEP_KEYS, HUMANIZE_KEYS };
