import type { Metadata, Viewport } from 'next';
import { Geist } from 'next/font/google';
import './globals.css';
import { NotificationManager } from '@/app/components/ui/NotificationManager';
import { AuraBackground } from '@/app/components/ui/AuraBackground';
import { PointerGlow } from '@/app/components/ui/PointerGlow';
import { ErrorBoundary } from '@/app/components/ui/ErrorBoundary';
import { PuterProvider } from '@/app/components/providers/PuterProvider';
import { MoodleNavigationSync } from '@/app/components/providers/MoodleNavigationSync';

const geist = Geist({ variable: '--font-geist-sans', subsets: ['latin', 'latin-ext'] });


export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  interactiveWidget: 'resizes-content',
};

export const metadata: Metadata = {
  title: 'LMS Assistant — Không gian học tập thông minh',
  description: 'AI Helper và không gian học tập cá nhân đồng bộ với Moodle.',
  metadataBase: new URL(process.env.SITE_ORIGIN ?? 'http://localhost:3000'),
  openGraph: {
    title: 'LMS Assistant — Không gian học tập thông minh',
    description: 'AI Helper, quiz, mindmap và thư viện học tập đồng bộ Moodle.',
    images: [{ url: '/og.png', width: 1536, height: 1024, alt: 'LMS Assistant — Không gian học tập thông minh' }],
    type: 'website',
    locale: 'vi_VN',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'LMS Assistant — Không gian học tập thông minh',
    description: 'AI Helper, quiz, mindmap và thư viện học tập đồng bộ Moodle.',
    images: ['/lms-assistant-icon.png'],
  },
  icons: {
    icon: '/lms-assistant-icon.png',
    shortcut: '/lms-assistant-icon.png',
    apple: '/lms-assistant-icon.png',
  },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="vi" className="dark">
      <body className={geist.variable}>
        <PointerGlow />
        <MoodleNavigationSync />
        <NotificationManager />
        <AuraBackground>
          <ErrorBoundary fallbackTitle="Không thể tải giao diện">
            <PuterProvider>{children}</PuterProvider>
          </ErrorBoundary>
        </AuraBackground>
      </body>

    </html>
  );
}
