import { Suspense, lazy } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { isNativeMobile } from './state/connection';

export type { DigPreset } from './DesktopShell';

const DesktopShell = lazy(() => import('./DesktopShell'));
const MobileShell = lazy(() =>
  import('./mobile/MobileShell').then((m) => ({ default: m.MobileShell })),
);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      gcTime: 30 * 60 * 1000,
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

/**
 * Strict Platform Split (PD1 Spec §10):
 * Switch between Desktop Shell and Mobile Shell strictly via `Capacitor.isNativePlatform()`.
 * Desktop NEVER morphs into MobileShell on window resize.
 */
function useShouldUseMobileShell(): boolean {
  if (isNativeMobile()) return true;
  if (import.meta.env.DEV && typeof window !== 'undefined') {
    return window.location.search.includes('mobile=1');
  }
  return false;
}

export default function App() {
  const useMobile = useShouldUseMobileShell();
  return (
    <QueryClientProvider client={queryClient}>
      <Suspense fallback={<div className="h-screen w-screen bg-[var(--pd-surface-0)]" />}>
        {useMobile ? <MobileShell /> : <DesktopShell />}
      </Suspense>
    </QueryClientProvider>
  );
}
