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
    if (typeof window === 'undefined') return;
    const root = document.documentElement;
    let rafId = 0;

    const updateViewportHeight = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        const vv = window.visualViewport;
        const height = vv ? vv.height : window.innerHeight;
        if (height > 0) {
          root.style.setProperty('--app-dvh', `${Math.round(height)}px`);
        }
      });
    };

    updateViewportHeight();
    window.addEventListener('resize', updateViewportHeight);
    window.addEventListener('orientationchange', updateViewportHeight);
    window.visualViewport?.addEventListener('resize', updateViewportHeight);
    window.visualViewport?.addEventListener('scroll', updateViewportHeight);

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', updateViewportHeight);
      window.removeEventListener('orientationchange', updateViewportHeight);
      window.visualViewport?.removeEventListener('resize', updateViewportHeight);
      window.visualViewport?.removeEventListener('scroll', updateViewportHeight);
    };
  }, []);

  useEffect(() => {
    if (!pathname || pathname === '/login' || pathname === '/home' || pathname === '/course') {
      return;
    }
    void syncMoodleCacheIfStale();
  }, [pathname]);

  return null;
}
