/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Static roster configuration for the AI team command center.
 *
 * This is configuration only: it declares who is on the team, their role and
 * intended channel. Live status is never stored here — the page overlays real
 * detection results from the managed-agent catalog, and members without a
 * real signal are shown as not connected (no fabricated state).
 */

export type MemberGroup = 'leader' | 'local' | 'advisor' | 'production';

export type MemberChannel = 'leader' | 'cli' | 'api' | 'web' | 'localAgent' | 'notConnected';

export type RosterMember = {
  key: string;
  name: string;
  group: MemberGroup;
  channel: MemberChannel;
  /** Avatar background color, carried over from the v2 prototype palette. */
  color: string;
  /**
   * Lowercase keywords matched against detected agents (id / name / backend)
   * to overlay real local detection status. Empty = no local detection path.
   */
  detectKeywords: string[];
};

export const ROSTER: RosterMember[] = [
  { key: 'muse', name: 'Muse', group: 'leader', channel: 'leader', color: '#e8b34b', detectKeywords: [] },
  {
    key: 'workbuddy',
    name: 'WorkBuddy',
    group: 'local',
    channel: 'localAgent',
    color: '#7ee0a3',
    detectKeywords: ['codebuddy', 'workbuddy'],
  },
  { key: 'dumate', name: 'DuMate', group: 'local', channel: 'notConnected', color: '#a3c8f0', detectKeywords: [] },
  {
    key: 'claude',
    name: 'Claude',
    group: 'advisor',
    channel: 'cli',
    color: '#f0a37e',
    detectKeywords: ['claude'],
  },
  {
    key: 'gemini',
    name: 'Gemini',
    group: 'advisor',
    channel: 'web',
    color: '#8ab4f8',
    detectKeywords: ['gemini'],
  },
  { key: 'chatgpt', name: 'ChatGPT', group: 'advisor', channel: 'web', color: '#9fe8d8', detectKeywords: [] },
  { key: 'deepseek', name: 'DeepSeek', group: 'advisor', channel: 'api', color: '#7ea8f0', detectKeywords: [] },
  { key: 'doubao', name: '豆包', group: 'advisor', channel: 'web', color: '#f0d87e', detectKeywords: [] },
  {
    key: 'qianwen',
    name: '千问',
    group: 'advisor',
    channel: 'cli',
    color: '#c39bf0',
    detectKeywords: ['qwen'],
  },
  { key: 'zzai', name: '真真 ZZAI', group: 'production', channel: 'api', color: '#f08c9b', detectKeywords: [] },
  {
    key: 'comfyui',
    name: 'ComfyUI',
    group: 'production',
    channel: 'notConnected',
    color: '#b8e07e',
    detectKeywords: [],
  },
  {
    key: 'moyin',
    name: '魔音工坊',
    group: 'production',
    channel: 'notConnected',
    color: '#e0b87e',
    detectKeywords: [],
  },
  {
    key: 'artcraft',
    name: 'ArtCraft',
    group: 'production',
    channel: 'notConnected',
    color: '#7ee0d8',
    detectKeywords: [],
  },
];

export const MEMBER_GROUPS: MemberGroup[] = ['leader', 'local', 'advisor', 'production'];
