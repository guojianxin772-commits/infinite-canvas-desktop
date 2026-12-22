/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { Tag } from '@arco-design/web-react';
import type { ManagedAgent } from '@/renderer/utils/model/agentTypes';
import type { RosterMember } from './roster';

type MemberCardProps = {
  member: RosterMember;
  /** Real local detection result, when this member maps to a detected agent. */
  detected?: ManagedAgent;
  /** When set, the card is clickable (e.g. WorkBuddy opens its onboarding panel). */
  onClick?: () => void;
};

/**
 * One roster card. Status is derived only from real signals: local agent
 * detection when available, otherwise an honest channel-level label
 * (web dispatch / not connected). Never shows fabricated activity.
 */
const MemberCard: React.FC<MemberCardProps> = ({ member, detected, onClick }) => {
  const { t } = useTranslation();

  let statusKey: string;
  let dotClass: string;
  if (detected) {
    if (!detected.installed || detected.status === 'missing') {
      statusKey = 'command.status.notDetected';
      dotClass = 'bg-6';
    } else if (detected.status === 'online') {
      statusKey = 'command.status.detectedOnline';
      dotClass = 'bg-success';
    } else if (detected.status === 'offline') {
      statusKey = 'command.status.detectedOffline';
      dotClass = 'bg-warning';
    } else {
      statusKey = 'command.status.detectedUnchecked';
      dotClass = 'bg-6';
    }
  } else if (member.channel === 'web') {
    statusKey = 'command.status.webManual';
    dotClass = 'bg-info';
  } else if (member.channel === 'leader') {
    statusKey = 'command.status.leaderPending';
    dotClass = 'bg-warning';
  } else if (member.channel === 'api') {
    statusKey = 'command.status.apiPending';
    dotClass = 'bg-6';
  } else {
    statusKey = 'command.status.pending';
    dotClass = 'bg-6';
  }

  return (
    <div
      className={`rd-12px border border-solid border-b-light bg-1 p-12px mb-8px ${onClick ? 'cursor-pointer' : ''}`}
      onClick={onClick}
    >
      <div className='flex items-center gap-10px'>
        <div
          className='size-38px rd-10px flex items-center justify-center shrink-0 text-15px font-700'
          style={{ backgroundColor: member.color, color: '#10131a' }}
        >
          {member.name.charAt(0)}
        </div>
        <div className='min-w-0 flex-1'>
          <div className='flex items-center gap-6px'>
            <span className={`size-8px rd-full shrink-0 ${dotClass}`} />
            <span className='text-t-primary text-13px font-600 truncate'>{member.name}</span>
            <Tag size='small'>{t(`command.channel.${member.channel}`)}</Tag>
          </div>
          <div className='text-t-secondary text-11px truncate'>{t(`command.role.${member.key}`)}</div>
        </div>
      </div>
      <div className='mt-8px rd-8px bg-base px-10px py-6px text-12px text-t-secondary flex items-center justify-between gap-8px'>
        <span className='truncate'>{t(statusKey)}</span>
        {detected?.team_capable ? (
          <Tag size='small' color='green'>
            {t('command.teamCapable')}
          </Tag>
        ) : null}
      </div>
      {detected ? (
        <div className='mt-6px text-11px text-t-tertiary truncate'>
          {t('command.detectedAs', { name: detected.name })}
        </div>
      ) : null}
    </div>
  );
};

export default MemberCard;
