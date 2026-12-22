/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Button, Empty, Input, Message, Select, Tag } from '@arco-design/web-react';
import { ipcBridge } from '@/common';
import type { ITeamTaskItem } from '@/common/types/team/teamTypes';
import { useManagedAgentRuntimeCatalog } from '@renderer/hooks/agent/useManagedAgents';
import { useTeamList } from '@renderer/pages/team/hooks/useTeamList';
import { useTeamPendingPermissions } from '@renderer/pages/team/hooks/useTeamPendingPermissions';
import { useTeamActivityFeed } from '@renderer/pages/team/activity/useTeamActivityFeed';
import { formatActivityTime } from '@renderer/pages/team/activity/activityTime';
import MemberCard from './MemberCard';
import { LeaderChannelPanel, WorkBuddyPanel } from './ChannelPanels';
import { MEMBER_GROUPS, ROSTER } from './roster';
import { TASK_TEMPLATES } from './templates';

/** Map a raw backend task status onto the queue lanes shown in the UI. */
function taskLane(status: string): 'pending' | 'inProgress' | 'completed' | 'blocked' | 'other' {
  const s = status.toLowerCase();
  if (s.includes('progress') || s.includes('doing') || s.includes('active') || s.includes('running')) {
    return 'inProgress';
  }
  if (s.includes('complet') || s.includes('done')) return 'completed';
  if (s.includes('block')) return 'blocked';
  if (s.includes('pend') || s.includes('todo') || s.includes('queue')) return 'pending';
  return 'other';
}

const LANE_ORDER = ['inProgress', 'pending', 'blocked', 'completed', 'other'] as const;

/**
 * AI team command center: roster with real detection status (left), goal
 * dispatch + live team activity feed (center), approvals / task queue /
 * billing placeholder (right). All numbers shown come from real hooks;
 * unconnected channels are labeled as such instead of showing fake data.
 */
const CommandCenterPage: React.FC = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const catalog = useManagedAgentRuntimeCatalog();
  const { teams } = useTeamList();
  const [selectedTeamId, setSelectedTeamId] = useState<string | undefined>(undefined);
  const [goal, setGoal] = useState('');
  const [sending, setSending] = useState(false);
  const [workBuddyPanelOpen, setWorkBuddyPanelOpen] = useState(true);

  const team = useMemo(() => teams.find((item) => item.id === selectedTeamId) ?? teams[0], [teams, selectedTeamId]);
  const conversationIds = useMemo(
    () => (team?.assistants ?? []).map((assistant) => assistant.conversation_id).filter(Boolean),
    [team]
  );
  const { totalPending } = useTeamPendingPermissions(team?.id ?? '', conversationIds);
  const feed = useTeamActivityFeed(team?.id ?? '', Boolean(team), 'desc', 'all');

  const detectedByMember = useMemo(() => {
    const map = new Map<string, (typeof catalog)[number]>();
    for (const member of ROSTER) {
      if (member.detectKeywords.length === 0) continue;
      const hit = catalog.find((agent) => {
        const haystack = `${agent.id} ${agent.name} ${agent.backend ?? ''}`.toLowerCase();
        return member.detectKeywords.some((keyword) => haystack.includes(keyword));
      });
      if (hit) map.set(member.key, hit);
    }
    return map;
  }, [catalog]);

  const feedItems = useMemo(() => {
    const items = [
      ...feed.messages.map((message) => ({ kind: 'message' as const, at: message.created_at, message })),
      ...feed.tasks.map((task) => ({ kind: 'task' as const, at: task.updated_at, task })),
    ];
    return items.toSorted((a, b) => b.at - a.at).slice(0, 60);
  }, [feed.messages, feed.tasks]);

  const tasksByLane = useMemo(() => {
    const lanes = new Map<string, ITeamTaskItem[]>();
    for (const task of feed.tasks) {
      const lane = taskLane(task.status);
      lanes.set(lane, [...(lanes.get(lane) ?? []), task]);
    }
    return lanes;
  }, [feed.tasks]);

  const handleDispatch = async () => {
    const input = goal.trim();
    if (!input || !team || sending) return;
    setSending(true);
    try {
      await ipcBridge.team.sendMessage.invoke({ team_id: team.id, input });
      setGoal('');
      Message.success(t('command.dispatchOk'));
    } catch {
      Message.error(t('command.dispatchFail'));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className='size-full flex min-w-0 bg-base'>
      {/* Left: roster */}
      <section className='w-318px shrink-0 flex flex-col min-h-0 border-r border-r-solid border-b-light'>
        <div className='px-18px pt-16px pb-10px flex items-baseline gap-10px'>
          <span className='text-t-primary text-17px font-700'>{t('command.team')}</span>
          <span className='text-t-secondary text-11px'>{t('command.memberCount', { count: ROSTER.length })}</span>
        </div>
        <div className='flex-1 min-h-0 overflow-y-auto px-14px pb-14px'>
          {MEMBER_GROUPS.map((group) => (
            <div key={group}>
              <div className='text-t-secondary text-11px mt-12px mb-7px tracking-3px'>
                {t(`command.group.${group}`)}
              </div>
              {ROSTER.filter((member) => member.group === group).map((member) => (
                <MemberCard
                  key={member.key}
                  member={member}
                  detected={detectedByMember.get(member.key)}
                  onClick={
                    member.key === 'workbuddy' ? () => setWorkBuddyPanelOpen((open) => !open) : undefined
                  }
                />
              ))}
            </div>
          ))}
        </div>
        {workBuddyPanelOpen ? (
          <div className='shrink-0 max-h-46% overflow-y-auto border-t border-t-solid border-b-light p-14px'>
            <WorkBuddyPanel />
          </div>
        ) : null}
      </section>

      {/* Center: command bar + live feed */}
      <section className='flex-1 min-w-0 flex flex-col min-h-0 border-r border-r-solid border-b-light'>
        <div className='px-18px py-14px border-b border-b-solid border-b-light'>
          <div className='flex items-center gap-12px mb-11px'>
            <div
              className='size-44px rd-12px flex items-center justify-center text-18px font-800 shrink-0'
              style={{ backgroundColor: '#e8b34b', color: '#171106' }}
            >
              M
            </div>
            <div className='min-w-0 flex-1'>
              <div className='text-t-primary text-16px font-700'>{t('command.commander')}</div>
              <div className='text-t-secondary text-12px'>{t('command.commanderHint')}</div>
            </div>
            {teams.length > 1 ? (
              <Select
                value={team?.id}
                onChange={(value: string) => setSelectedTeamId(value)}
                placeholder={t('command.selectTeam')}
                style={{ width: 180 }}
              >
                {teams.map((item) => (
                  <Select.Option key={item.id} value={item.id}>
                    {item.name}
                  </Select.Option>
                ))}
              </Select>
            ) : null}
          </div>
          <div className='flex gap-9px items-start'>
            <Input.TextArea
              value={goal}
              onChange={setGoal}
              placeholder={t('command.goalPlaceholder')}
              autoSize={{ minRows: 1, maxRows: 8 }}
            />
            <Button
              type='primary'
              loading={sending}
              disabled={!team || !goal.trim()}
              onClick={() => void handleDispatch()}
            >
              {t('command.dispatch')}
            </Button>
          </div>
          <div className='flex items-center gap-8px flex-wrap mt-10px'>
            <span className='text-t-secondary text-11px'>{t('command.templatesTitle')}</span>
            {TASK_TEMPLATES.map((template) => (
              <Button
                key={template.key}
                size='small'
                onClick={() => setGoal(t(`command.templates.${template.key}.body`))}
              >
                {t(`command.templates.${template.key}.name`)}
              </Button>
            ))}
          </div>
        </div>
        <div className='px-18px pt-11px text-t-primary text-13px font-600'>{t('command.feed')}</div>
        <div className='flex-1 min-h-0 overflow-y-auto px-18px py-14px'>
          {!team ? (
            <Empty description={`${t('command.noTeamTitle')} — ${t('command.noTeamDesc')}`} />
          ) : feedItems.length === 0 ? (
            <Empty description={t('command.feedEmpty')} />
          ) : (
            feedItems.map((item) =>
              item.kind === 'message' ? (
                <div
                  key={`m-${item.message.id}`}
                  className='rd-12px border border-solid border-b-light bg-1 p-12px mb-9px'
                >
                  <div className='flex items-baseline gap-8px'>
                    <span className='text-t-primary text-13px font-600'>{item.message.from_agent_id}</span>
                    <Tag size='small'>{item.message.msg_type}</Tag>
                    <span className='flex-1' />
                    <span className='text-t-tertiary text-11px'>{formatActivityTime(item.at).label}</span>
                  </div>
                  <div className='text-t-secondary text-12px mt-4px whitespace-pre-wrap break-words'>
                    {item.message.summary || item.message.content}
                  </div>
                </div>
              ) : (
                <div
                  key={`t-${item.task.id}`}
                  className='rd-12px border border-solid border-b-light bg-1 p-12px mb-9px'
                >
                  <div className='flex items-baseline gap-8px'>
                    <span className='text-t-primary text-13px font-600'>{item.task.subject}</span>
                    <Tag size='small'>{t(`command.taskStatus.${taskLane(item.task.status)}`)}</Tag>
                    <span className='flex-1' />
                    <span className='text-t-tertiary text-11px'>{formatActivityTime(item.at).label}</span>
                  </div>
                  {item.task.description ? (
                    <div className='text-t-secondary text-12px mt-4px whitespace-pre-wrap break-words'>
                      {item.task.description}
                    </div>
                  ) : null}
                </div>
              )
            )
          )}
        </div>
      </section>

      {/* Right: approvals + leader channel + task queue + billing */}
      <section className='w-392px shrink-0 flex flex-col min-h-0 overflow-y-auto'>
        <div className='px-18px pt-16px pb-10px flex items-baseline gap-10px'>
          <span className='text-t-primary text-14px font-700'>{t('command.approvals')}</span>
          <span className='text-t-secondary text-11px'>{t('command.approvalsHint')}</span>
        </div>
        <div className='px-14px'>
          {team && totalPending > 0 ? (
            <div className='rd-12px border border-solid border-warning bg-1 p-13px'>
              <div className='text-warning text-13px font-700'>
                {t('command.pendingCount', { count: totalPending })}
              </div>
              <Button className='mt-10px' type='primary' onClick={() => void navigate(`/team/${team.id}`)}>
                {t('command.goApprove')}
              </Button>
            </div>
          ) : (
            <div className='rd-12px border border-solid border-b-light bg-1 p-13px text-t-secondary text-12px'>
              {t('command.approvalsEmpty')}
            </div>
          )}
        </div>

        <div className='px-14px pt-14px'>
          <LeaderChannelPanel />
        </div>

        <div className='px-18px pt-16px pb-10px'>
          <span className='text-t-primary text-14px font-700'>{t('command.tasks')}</span>
        </div>
        <div className='px-14px'>
          {feed.tasks.length === 0 ? (
            <div className='text-t-secondary text-12px'>{t('command.tasksEmpty')}</div>
          ) : (
            LANE_ORDER.flatMap((lane) =>
              (tasksByLane.get(lane) ?? []).map((task) => (
                <div key={task.id} className='rd-10px border border-solid border-b-light bg-1 p-11px mb-8px'>
                  <div className='flex items-baseline gap-8px'>
                    <span className='text-t-primary text-13px font-600 flex-1 min-w-0 truncate'>{task.subject}</span>
                    <Tag size='small'>{t(`command.taskStatus.${lane}`)}</Tag>
                  </div>
                  <div className='text-t-secondary text-11px mt-4px flex justify-between'>
                    <span>{task.owner ?? ''}</span>
                    <span>{formatActivityTime(task.updated_at).label}</span>
                  </div>
                </div>
              ))
            )
          )}
        </div>

        <div className='px-18px pt-16px pb-10px'>
          <span className='text-t-primary text-14px font-700'>{t('command.bill')}</span>
        </div>
        <div className='px-14px pb-14px'>
          <div className='rd-12px border border-solid border-b-light bg-1 p-13px'>
            <Tag>{t('command.billPending')}</Tag>
            <div className='text-t-secondary text-12px mt-8px'>{t('command.billPendingDesc')}</div>
          </div>
        </div>
      </section>
    </div>
  );
};

export default CommandCenterPage;
