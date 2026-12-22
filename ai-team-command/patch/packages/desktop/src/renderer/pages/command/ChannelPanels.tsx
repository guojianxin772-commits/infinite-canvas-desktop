/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Input, Tag } from '@arco-design/web-react';

type TestState =
  | { kind: 'idle' }
  | { kind: 'testing' }
  | { kind: 'ok'; status: number }
  | { kind: 'fail'; reason: string };

type ChannelConfigPanelProps = {
  /** localStorage key prefix, e.g. `command.leaderBridge`. */
  storagePrefix: string;
  title: string;
  description: string;
  /** i18n keys for the setup checklist steps. */
  stepKeys: string[];
  addressPlaceholder: string;
  /** Path appended to the configured address for the health probe ('' = probe the address itself). */
  healthPath: string;
};

/**
 * Shared connection panel: address + token stored in localStorage, and a
 * test button that really fetches the configured endpoint and reports the
 * actual outcome. Status only turns "connected" after a real successful
 * probe in this session — editing the config resets it to untested.
 */
const ChannelConfigPanel: React.FC<ChannelConfigPanelProps> = ({
  storagePrefix,
  title,
  description,
  stepKeys,
  addressPlaceholder,
  healthPath,
}) => {
  const { t } = useTranslation();
  const [address, setAddress] = useState(() => localStorage.getItem(`${storagePrefix}.address`) ?? '');
  const [token, setToken] = useState(() => localStorage.getItem(`${storagePrefix}.token`) ?? '');
  const [test, setTest] = useState<TestState>({ kind: 'idle' });

  const saveAddress = (value: string) => {
    setAddress(value);
    localStorage.setItem(`${storagePrefix}.address`, value);
    setTest({ kind: 'idle' });
  };
  const saveToken = (value: string) => {
    setToken(value);
    localStorage.setItem(`${storagePrefix}.token`, value);
    setTest({ kind: 'idle' });
  };

  const handleTest = async () => {
    const base = address.trim().replace(/\/+$/, '');
    if (!base || test.kind === 'testing') return;
    setTest({ kind: 'testing' });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(`${base}${healthPath}`, {
        method: 'GET',
        headers: token.trim() ? { Authorization: `Bearer ${token.trim()}` } : undefined,
        signal: controller.signal,
      });
      if (response.ok) {
        setTest({ kind: 'ok', status: response.status });
      } else {
        setTest({ kind: 'fail', reason: `HTTP ${response.status}` });
      }
    } catch (error) {
      const reason =
        error instanceof DOMException && error.name === 'AbortError'
          ? t('command.channelPanel.timeout')
          : error instanceof Error
            ? error.message
            : String(error);
      setTest({ kind: 'fail', reason });
    } finally {
      clearTimeout(timer);
    }
  };

  const statusTag =
    test.kind === 'ok' ? (
      <Tag size='small' color='green'>
        {t('command.channelPanel.connected', { status: test.status })}
      </Tag>
    ) : test.kind === 'fail' ? (
      <Tag size='small' color='red'>
        {t('command.channelPanel.failed', { reason: test.reason })}
      </Tag>
    ) : address.trim() ? (
      <Tag size='small' color='orange'>
        {t('command.channelPanel.configuredUntested')}
      </Tag>
    ) : (
      <Tag size='small'>{t('command.channelPanel.notConnected')}</Tag>
    );

  return (
    <div className='rd-12px border border-solid border-b-light bg-1 p-13px'>
      <div className='flex items-center gap-8px flex-wrap'>
        <span className='text-t-primary text-13px font-700'>{title}</span>
        {statusTag}
      </div>
      <div className='text-t-secondary text-12px mt-6px'>{description}</div>
      <ol className='text-t-secondary text-12px mt-8px pl-18px m-0'>
        {stepKeys.map((key) => (
          <li key={key} className='mb-3px'>
            {t(key)}
          </li>
        ))}
      </ol>
      <div className='flex flex-col gap-8px mt-10px'>
        <Input value={address} onChange={saveAddress} placeholder={addressPlaceholder} />
        <Input.Password value={token} onChange={saveToken} placeholder={t('command.channelPanel.tokenPlaceholder')} />
        <div>
          <Button loading={test.kind === 'testing'} disabled={!address.trim()} onClick={() => void handleTest()}>
            {t('command.channelPanel.test')}
          </Button>
        </div>
      </div>
    </div>
  );
};

/** Muse leader channel: dual entry (in-app goals + Muse main-chat remote dispatch via local bridge). */
export const LeaderChannelPanel: React.FC = () => {
  const { t } = useTranslation();
  return (
    <ChannelConfigPanel
      storagePrefix='command.leaderBridge'
      title={t('command.leader.title')}
      description={t('command.leader.desc')}
      stepKeys={['command.leader.step1', 'command.leader.step2', 'command.leader.step3']}
      addressPlaceholder={t('command.leader.addressPlaceholder')}
      healthPath='/health'
    />
  );
};

/** WorkBuddy first real channel: CodeBuddy CLI local serve onboarding checklist. */
export const WorkBuddyPanel: React.FC = () => {
  const { t } = useTranslation();
  return (
    <ChannelConfigPanel
      storagePrefix='command.workbuddy'
      title={t('command.workbuddyPanel.title')}
      description={t('command.workbuddyPanel.desc')}
      stepKeys={[
        'command.workbuddyPanel.step1',
        'command.workbuddyPanel.step2',
        'command.workbuddyPanel.step3',
        'command.workbuddyPanel.step4',
      ]}
      addressPlaceholder={t('command.workbuddyPanel.addressPlaceholder')}
      healthPath=''
    />
  );
};
