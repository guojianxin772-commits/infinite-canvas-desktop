/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Task template library for the command center.
 *
 * Each template is a ready-made dispatch sheet (objective, suggested member,
 * deliverable format, budget cap, stop-loss, acceptance checklist, forbidden
 * scope). Clicking one fills the goal input with the full sheet so SEV can
 * edit before dispatching. Template text lives in i18n
 * (`command.templates.<key>.name` / `.body`) so it follows the UI language.
 */

export type TaskTemplate = {
  key: string;
};

export const TASK_TEMPLATES: TaskTemplate[] = [
  { key: 'dailyReport' },
  { key: 'story' },
  { key: 'voiceCheck' },
  { key: 'publishPrep' },
  { key: 'commentDraft' },
  { key: 'accountPatrol' },
];
