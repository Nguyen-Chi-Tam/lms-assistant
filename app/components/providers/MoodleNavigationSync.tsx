'use client';

import { useEffect } from 'react';
import { usePathname } from 'next/navigation';
import type { MoodleData } from '@/app/types';

const MOODLE_CACHE_MAX_AGE_MS = 5 * 60 * 1000;

let syncInFlight: Promise<void> | null = null;

function syncMoodleCacheIfStale() {
  if (syncInFlight) return syncInFlight;

  const token = localStorage.getItem('moodleToken');
  if (!token) return Promise.resolve();

  const cachedAt = Number(localStorage.getItem('moodleDataSyncedAt') || 0);
  if (
    localStorage.getItem('moodleData') &&
    Date.now() - cachedAt < MOODLE_CACHE_MAX_AGE_MS
  ) {
    return Promise.resolve();
  }

  syncInFlight = (async () => {
    try {
      const response = await fetch('/api/moodle', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = (await response.json()) as MoodleData & {
        error?: string;
        clientTokenExpired?: boolean;
      };

      if (response.status === 401 || data.clientTokenExpired) {
        localStorage.removeItem('moodleToken');
        localStorage.removeItem('moodleUser');
      }
      if (!response.ok) {
        throw new Error(data.error || `Moodle sync failed (${response.status})`);
      }

      localStorage.setItem('moodleData', JSON.stringify(data));
      localStorage.setItem('moodleDataSyncedAt', String(Date.now()));
      if (data.user) {
        localStorage.setItem(
          'moodleUser',
          JSON.stringify({
            id: data.user.id,
            fullname: data.user.name,
            username: data.user.username,
            avatarUrl: data.user.avatarUrl ||
              `/api/moodle/avatar?token=${encodeURIComponent(token)}&id=${data.user.id}`,
          })
        );
      }
    } catch (error) {
      console.warn('Moodle sync on page navigation failed:', error);
    } finally {
      syncInFlight = null;
    }
  })();

  return syncInFlight;
}

export function MoodleNavigationSync() {
  const pathname = usePathname();

  useEffect(() => {
    if (!pathname || pathname === '/login' || pathname === '/home' || pathname === '/course') {
      return;
    }
    void syncMoodleCacheIfStale();
  }, [pathname]);

  return null;
}
